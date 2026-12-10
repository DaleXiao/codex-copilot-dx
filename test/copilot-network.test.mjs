import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createCopilotNetwork } from "../src/copilot-network.mjs";
import { createApiNetwork } from "../src/providers/api-network.mjs";
import { fetchCopilotUpstream } from "../src/copilot.mjs";
import { proveUpstreamNotSent, upstreamProvenNotSent } from "../src/source-transport.mjs";

test("rechecking the same proxy route reuses its Copilot connection pool without blocking callers", async () => {
  let clock = 0, builds = 0, retires = 0, probes = 0, unchanged = true;
  let probeGate = null;
  const used = [];
  const fetch = createCopilotNetwork({ now: () => clock, env: {}, create: async () => {
    const id = ++builds;
    return {
      healthy: () => true,
      routeUnchanged: async () => {
        probes++;
        if (probeGate) await probeGate.promise;
        return unchanged;
      },
      fetch: async () => { used.push(id); return Response.json({ id }); },
      retire: () => { retires++; },
    };
  } });
  const request = () => fetch("https://example.test/chat/completions", { method: "POST", body: "fixture" });
  await request();
  assert.equal(builds, 1);

  // Expired route recheck runs singleflight in background without blocking foreground requests.
  probeGate = Promise.withResolvers();
  clock = 31000;
  await Promise.all([request(), request()]);
  assert.equal(probes, 1, "concurrent requests must share a single background route probe");
  assert.equal(builds, 1);
  assert.equal(retires, 0);
  probeGate.resolve();
  probeGate = null;
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(builds, 1);
  assert.equal(retires, 0);

  // When background probe detects a route change, it swaps in a fresh pool and retires the old one.
  unchanged = false;
  clock += 31000;
  await request();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(builds, 2);
  assert.equal(retires, 1);
  await request();
  assert.equal(used.at(-1), 2);
});

test("background route revalidation errors keep healthy pools with backoff and avoid unhandled rejections", async (t) => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let clock = 0, builds = 0, retires = 0, failCreate = false;
  const fetch = createCopilotNetwork({ now: () => clock, env: {}, create: async () => {
    if (failCreate) throw new Error("transient proxy failure");
    const id = ++builds;
    return {
      healthy: () => true,
      routeUnchanged: async () => false,
      fetch: async () => Response.json({ id }),
      retire: () => { retires++; },
    };
  } });
  const request = () => fetch("https://example.test/chat/completions", { method: "POST", body: "fixture" });
  await request();
  assert.equal(builds, 1);

  failCreate = true;
  clock = 31000;
  const res = await request();
  assert.equal(res.status, 200);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(builds, 1);
  assert.equal(retires, 0);
  assert.equal(unhandled.length, 0);

  // After backoff expires and create recovers, replacement succeeds cleanly.
  failCreate = false;
  clock += 6000;
  await request();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(builds, 2);
  assert.equal(retires, 1);
  assert.equal(unhandled.length, 0);
});

test("Windows Copilot pools keep an extended request deadline separate from the default", async () => {
  const timeouts = [];
  const fetch = createCopilotNetwork({ platform: "win32", now: () => 0, env: {}, create: async options => {
    timeouts.push(options.windowsRequestTimeoutMs);
    return { healthy: () => true, fetch: async () => Response.json({}), retire() {} };
  } });
  const url = "https://example.test/chat/completions";
  await fetch(url, {});
  await fetch(url, {}, { windowsRequestTimeoutMs: 300_000 });
  await fetch(url, {});
  await fetch(url, {}, { windowsRequestTimeoutMs: 300_000 });
  assert.deepEqual(timeouts, [undefined, 300_000]);
});

test("the HTTP dispatcher requires positive local evidence before repeating a Copilot POST", async () => {
  const method = { method: "POST", body: "synthetic input" };
  let calls = 0;
  const reset = () => Object.assign(new Error("synthetic transport"), { code: "UND_ERR_CONNECT_TIMEOUT" });
  await assert.rejects(() => fetchCopilotUpstream("https://example.test/chat/completions", method, {
    requireUnsent: true, retryDelayMs: 1, fetchImpl: async () => { calls++;throw reset(); },
  }));
  assert.equal(calls, 1, "an ambiguous connection error must not replay POST");
  calls = 0;
  const response = await fetchCopilotUpstream("https://example.test/chat/completions", method, {
    requireUnsent: true, retryDelayMs: 1, fetchImpl: async () => {
      if (++calls === 1) throw proveUpstreamNotSent(reset());
      return Response.json({ accepted: true });
    },
  });
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
});

test("a Copilot POST received before a pre-header reset is never dispatched again", async t => {
  const received = [];
  const server = http.createServer(async request => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(Buffer.concat(chunks).toString());
    request.socket.destroy();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/chat/completions`;
  await assert.rejects(() => fetchCopilotUpstream(url, { method: "POST", body: "fixture", signal: AbortSignal.timeout(2000) },
    { requireUnsent: true, retries: 2, retryDelayMs: 1 }), error => !upstreamProvenNotSent(error));
  assert.deepEqual(received, ["fixture"]);
});

test("a real CONNECT timeout retains evidence that Copilot inference was never sent", async t => {
  const sockets = new Set();
  let connects = 0, network;
  const proxy = net.createServer(socket => {
    sockets.add(socket);socket.once("close", () => sockets.delete(socket));
    socket.once("data", chunk => { if (String(chunk).startsWith("CONNECT ")) connects++; });
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    network?.close();
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => proxy.close(resolve));
  });
  const fetch = createCopilotNetwork({ env: { HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}` }, platform: "linux",
    create: async options => network = await createApiNetwork({ ...options, connectTimeoutMs: 50 }) });
  await assert.rejects(() => fetch("https://example.test/chat/completions", { method: "POST", body: "synthetic input" }),
    error => upstreamProvenNotSent(error) && error.cause?.code === "ETIMEDOUT");
  assert.equal(connects, 1);
});

test("Copilot network rebuilds when a freshly acquired transport is unhealthy before dispatch", async () => {
  let builds = 0, used = [];
  const fetch = createCopilotNetwork({ now: () => 0, env: {}, create: async () => {
    const id = ++builds;
    return { healthy: () => id > 1, fetch: async () => { used.push(id);return Response.json({ ok: true }); }, retire() {}, close() {} };
  } });
  const response = await fetch("https://example.test/chat/completions", { method: "POST", body: "fixture" });
  assert.equal(response.status, 200);
  assert.equal(builds, 2);
  assert.deepEqual(used, [2]);
});

test("Copilot network honours caller abort while waiting for transport initialization", async () => {
  const held = Promise.withResolvers();
  const fetch = createCopilotNetwork({ now: () => 0, env: {}, create: () => held.promise });
  const controller = new AbortController();
  const pending = fetch("https://example.test/chat/completions", { method: "POST", body: "fixture", signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  held.resolve({ healthy: () => true, fetch: async () => Response.json({ ok: true }), retire() {}, close() {} });
});

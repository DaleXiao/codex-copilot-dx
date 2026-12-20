import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createCopilotNetwork } from "../src/copilot-network.mjs";
import { createApiNetwork } from "../src/providers/api-network.mjs";
import { fetchCopilotUpstream } from "../src/copilot.mjs";
import { proveUpstreamNotSent, upstreamProvenNotSent } from "../src/source-transport.mjs";

test("rechecking the same proxy route reuses its Copilot connection pool", async () => {
  let clock = 0, builds = 0, retires = 0, unchanged = true;
  const fetch = createCopilotNetwork({ now: () => clock, env: {}, create: async () => {
    builds++;
    return { healthy: () => true, routeUnchanged: async () => unchanged,
      fetch: async () => Response.json({ reused: true }), retire: () => { retires++; } };
  } });
  const request = () => fetch("https://example.test/chat/completions", { method: "POST", body: "fixture" });
  await request();
  clock = 31000;
  await Promise.all([request(), request()]);
  assert.equal(builds, 1);
  assert.equal(retires, 0);
  unchanged = false;
  clock += 31000;
  await request();
  assert.equal(builds, 2);
  assert.equal(retires, 1);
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

test("proven-unsent TLS handshake resets retry POST while cert errors and unproven resets do not", async () => {
  const init = { method: "POST", body: "synthetic input" };

  // 1. Proven-unsent ECONNRESET during TLS read (syscall !== "connect") IS retried.
  let calls = 0;
  const response = await fetchCopilotUpstream("https://example.test/responses", init, {
    requireUnsent: true,
    retryDelayMs: 1,
    fetchImpl: async () => {
      if (++calls === 1) {
        const cause = Object.assign(new Error("TLS socket reset"), { code: "ECONNRESET", syscall: "read" });
        throw proveUpstreamNotSent(Object.assign(new TypeError("fetch failed"), { cause }));
      }
      return Response.json({ accepted: true });
    },
  });
  assert.equal(response.status, 200);
  assert.equal(calls, 2);

  // 2. Permanent TLS cert failure is NOT retried even when proven unsent.
  calls = 0;
  await assert.rejects(() => fetchCopilotUpstream("https://example.test/responses", init, {
    requireUnsent: true,
    retryDelayMs: 1,
    fetchImpl: async () => {
      calls++;
      const cause = Object.assign(new Error("certificate expired"), { code: "CERT_HAS_EXPIRED" });
      throw proveUpstreamNotSent(Object.assign(new TypeError("fetch failed"), { cause }));
    },
  }));
  assert.equal(calls, 1);

  // 3. Unproven ECONNRESET during read is NOT retried on POST.
  calls = 0;
  await assert.rejects(() => fetchCopilotUpstream("https://example.test/responses", init, {
    requireUnsent: true,
    retryDelayMs: 1,
    fetchImpl: async () => {
      calls++;
      const cause = Object.assign(new Error("socket reset"), { code: "ECONNRESET", syscall: "read" });
      throw Object.assign(new TypeError("fetch failed"), { cause });
    },
  }));
  assert.equal(calls, 1);
});

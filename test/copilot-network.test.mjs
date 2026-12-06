import test from "node:test";
import assert from "node:assert/strict";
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

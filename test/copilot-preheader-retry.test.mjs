import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { startAntigravityGateway } from "../src/antigravity-gateway.mjs";
import { testEnvironment } from "./helpers/environment.mjs";
import { fetchCopilotUpstream } from "../src/copilot.mjs";
import { createStreamPerformanceMetrics, markUpstreamStarted } from "../src/stream-performance.mjs";
import { runWithRequestContext } from "../src/request-context.mjs";
import { proveUpstreamNotSent, upstreamProvenNotSent } from "../src/source-transport.mjs";

async function fixture(t, respond) {
  const requests = [], sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8"); req.on("data", chunk => { body += chunk; });
    req.on("end", () => { requests.push({ body, id: req.headers["x-request-id"] }); respond(req, res, requests.length); });
  });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  return { requests, url: `http://127.0.0.1:${server.address().port}/chat/completions` };
}
const payload = JSON.stringify({ model: "fixture", stream: true, messages: [{ role: "user", content: "generate one tool call" }] });
const init = f => ({ method: "POST", body: payload,
  headers: { "content-type": "application/json", "X-Request-Id": "fixture-stable-id" } });
const options = { retries: 2, retryDelayMs: 1, observeBodyWrite: true, retryUnconfirmedInference: true };

test("pure inference reuses the full body after a pre-header reset and records both attempts", async t => {
  let released = 0;
  const f = await fixture(t, (_req, res, n) => {
    assert.equal(released, 0);
    if (n === 1) { res.destroy(); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] }).begin("antigravity");
  const response = await runWithRequestContext({ streamPerformance: metrics }, () => {
    markUpstreamStarted();
    return fetchCopilotUpstream(f.url, init(f), { ...options, onBodySent() { released++; } });
  });
  assert.equal(response.status, 200); assert.match(await response.text(), /recovered/);
  assert.equal(released, 1);
  assert.deepEqual(f.requests, [{ body: payload, id: "fixture-stable-id" }, { body: payload, id: "fixture-stable-id" }]);
  assert.equal(metrics.attemptTimings().length, 2);
});

test("repeated post-send resets are bounded and never classified as unsent", async t => {
  const f = await fixture(t, (_req, res) => res.destroy());
  await assert.rejects(fetchCopilotUpstream(f.url, init(f), options), error => {
    assert.equal(upstreamProvenNotSent(error), false); return true;
  });
  assert.equal(f.requests.length, 3);
  assert.ok(f.requests.every(request => request.body === payload));
});

test("later unsent failures cannot erase an earlier unconfirmed inference attempt", async () => {
  let calls = 0;
  const reset = Object.assign(new Error("unconfirmed inference"), { code: "ECONNRESET" });
  await assert.rejects(fetchCopilotUpstream("https://example.test/chat/completions", { method: "POST", body: payload }, {
    ...options, requireUnsent: true, fetchImpl: async () => {
      if (++calls === 1) throw reset;
      throw proveUpstreamNotSent(Object.assign(new Error("connect failed"), { code: "UND_ERR_CONNECT_TIMEOUT" }));
    },
  }), error => error === reset && !upstreamProvenNotSent(error));
  assert.equal(calls, 3);
});

test("a stream lost after response headers is not restarted", async t => {
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    setTimeout(() => res.destroy(), 25);
  });
  const response = await fetchCopilotUpstream(f.url, init(f), options);
  await assert.rejects(response.text());
  assert.equal(f.requests.length, 1);
});

test("HTTP 429 and 500 responses retain their original status without inference replay", async t => {
  for (const status of [429, 500]) {
    const f = await fixture(t, (_req, res) => { res.writeHead(status); res.end("refused"); });
    const response = await fetchCopilotUpstream(f.url, init(f), options);
    assert.equal(response.status, status); await response.text();
    assert.equal(f.requests.length, 1);
  }
});

test("the opt-in does not replay other POST endpoints", async t => {
  const f = await fixture(t, (_req, res) => res.destroy());
  await assert.rejects(fetchCopilotUpstream(f.url.replace("/chat/completions", "/responses"), init(f), options));
  assert.equal(f.requests.length, 1);
});

test("cancellation while waiting for inference headers never triggers a retry", async t => {
  const controller = new AbortController();
  const f = await fixture(t, () => controller.abort(new Error("cancelled fixture")));
  await assert.rejects(fetchCopilotUpstream(f.url, { ...init(f), signal: controller.signal }, options));
  assert.equal(f.requests.length, 1);
});

test("the managed HTTPS transport preserves a sent body through a reset", { timeout: 15000 }, async t => {
  const requests = [];
  const server = await startAntigravityGateway({ handle(req, res) {
    let body = "";
    req.setEncoding("utf8"); req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      requests.push(body);
      if (requests.length === 1) { res.destroy(); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"recovered":true}');
    });
  } });
  t.after(() => server.close());
  const url = server.environment.AGY_LLM_GATEWAY_URL + "/chat/completions";
  const program = `
    import assert from 'node:assert/strict';
    import {fetchCopilotUpstream} from ${JSON.stringify(new URL("../src/copilot.mjs", import.meta.url).href)};
    let released = 0;
    const response = await fetchCopilotUpstream(${JSON.stringify(url)}, {
      method:'POST', body:${JSON.stringify(payload)}, headers:{
        authorization:${JSON.stringify("Bearer " + server.environment.AGY_LLM_GATEWAY_API_KEY)},
        'content-type':'application/json'
      }
    }, {retries:2,retryDelayMs:1,requireUnsent:true,observeBodyWrite:true,retryUnconfirmedInference:true,
      onBodySent(){released++;}});
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{recovered:true});
    assert.equal(released,1);
    console.log('managed HTTPS retry passed');
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", program], {
    env: testEnvironment(path.dirname(server.environment.AGY_LLM_GATEWAY_CA_CERT), {
      NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", NODE_EXTRA_CA_CERTS: server.environment.AGY_LLM_GATEWAY_CA_CERT,
    }), timeout: 12000,
  });
  assert.match(stdout, /managed HTTPS retry passed/);
  assert.deepEqual(requests, [payload, payload]);
});

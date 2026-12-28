import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createApiNetwork } from "../src/providers/api-network.mjs";
import { privateHelperEnvironment } from "../src/private-helper-environment.mjs";
import { apiTargetAllowed } from "../src/api-target.mjs";
import { upstreamProvenNotSent } from "../src/source-transport.mjs";

function transport(calls) {
  return (options, reply) => {
    calls.push(options);const request = new EventEmitter();request.destroy = () => {};
    request.end = body => { calls.at(-1).body = body;queueMicrotask(() => { const response = new PassThrough();response.statusCode = 200;response.headers = { "content-type": "application/json" };reply(response);response.end('{"ok":true}'); }); };
    return request;
  };
}
test("catalog cursors preserve transport bounds and reach the request path", async t => {
  const targets = ["https://api.test:8443/v1/models", "https://api.test:8443/v1/messages"], calls = [];
  const network = await createApiNetwork({ targets, env: {}, platform: "linux", requestImpl: transport(calls) });t.after(() => network.close());
  const url = targets[0] + "?after_id=vendor%2Fmodel%2B1";
  assert.equal((await network.fetch(url)).status, 200);assert.equal(calls[0].path, "/v1/models?after_id=vendor%2Fmodel%2B1");
  for (const raw of [targets[0] + "?after_id=..", targets[0] + "?after_id=a&after_id=b", targets[0] + "?after_id=a&key=x", targets[1] + "?after_id=a", "https://other.test/v1/models?after_id=a", targets[0] + "?after_id=a#x"]) assert.equal(apiTargetAllowed(raw, targets), false);
  assert.equal(apiTargetAllowed(url, targets, "POST"), false);
});
test("API transport pins HTTPS targets and port, uses strict TLS and streams the response", async t => {
  const calls = [], network = await createApiNetwork({ targets: ["https://api.test:8443/v1/messages"], env: {}, platform: "linux", requestImpl: transport(calls) });t.after(() => network.close());
  const result = await network.fetch("https://api.test:8443/v1/messages", { method: "POST", headers: { Authorization: "Bearer synthetic" }, body: "{}" });assert.equal((await result.json()).ok, true);
  assert.equal(calls[0].port, 8443);assert.equal(calls[0].rejectUnauthorized, true);assert.equal(calls[0].headers["accept-encoding"], "identity");
  for (const url of ["http://api.test:8443/v1/messages", "https://other.test:8443/v1/messages", "https://api.test/v1/messages", "https://api.test:8443/v1/messages?key=bad", "https://api.test:8443/other"]) await assert.rejects(network.fetch(url), { code: "ccdx_api_url_invalid" });
  assert.equal(calls.length, 1);network.close();await assert.rejects(network.fetch("https://api.test:8443/v1/messages"), { code: "ccdx_api_url_invalid" });
});
test("Mac proxy exceptions keep the previous short-CIDR fix and unsupported PAC never falls back direct", async t => {
  const calls = [], network = await createApiNetwork({ targets: ["https://api.test/messages"], env: {}, platform: "darwin", requestImpl: transport(calls), exec: async () => ({ stdout: '<dictionary> {\n ExceptionsList : <array> {\n 0 : 169.254/16\n }\n}' }) });t.after(() => network.close());
  assert.equal((await network.fetch("https://api.test/messages")).status, 200);
  await assert.rejects(createApiNetwork({ targets: ["https://api.test/messages"], env: {}, platform: "darwin", exec: async () => ({ stdout: 'ProxyAutoConfigEnable : 1' }) }), { code: "proxy_dynamic_unsupported" });
});
test("Windows system-proxy API transport keeps its existing worker and request contract", async t => {
  const calls = [];let workerOptions, closes = 0;
  const network = await createApiNetwork({ targets: ["https://api.test/v1/messages"], env: {}, platform: "win32", startWindowsNetwork: async options => {
    workerOptions = options;return { requestImpl: transport(calls), healthy: () => true, close() { closes++; } };
  } });t.after(() => network.close());
  assert.equal(workerOptions.target, "api");
  assert.equal(workerOptions.timeoutMs, undefined);
  assert.equal(workerOptions.requestTimeoutMs, 120_000);
  assert.equal((await (await network.fetch("https://api.test/v1/messages", { method: "POST", body: "{}" })).json()).ok, true);
  assert.equal(calls[0].agent, undefined);
  network.close();assert.equal(closes, 1);
  let customOptions;
  const extended = await createApiNetwork({ targets: ["https://api.test/v1/messages"], env: {}, platform: "win32", windowsRequestTimeoutMs: 300_000,
    startWindowsNetwork: async options => { customOptions = options;return { requestImpl: transport(calls), healthy: () => true, close() {} }; } });
  extended.close();
  assert.equal(customOptions.timeoutMs, undefined);
  assert.equal(customOptions.requestTimeoutMs, 300_000);
});
test("private helper environments retain enterprise routing and omit unrelated keys and Node hooks", () => {
  const value = privateHelperEnvironment({ HOME: "/kept", HTTPS_PROXY: "http://company.test:8080", NODE_EXTRA_CA_CERTS: "/company.pem", DBUS_SESSION_BUS_ADDRESS: "unix:test",
    GH_TOKEN: "never-export", ANTHROPIC_API_KEY: "never-export", CCDX_COMPANY_API_KEY: "never-export", NODE_OPTIONS: "--require bad" });
  assert.deepEqual(Object.keys(value).sort(), ["DBUS_SESSION_BUS_ADDRESS", "HOME", "HTTPS_PROXY", "NODE_EXTRA_CA_CERTS"].sort());
});

test("a pre-response DNS failure retains bounded diagnostics and retires the failed transport", async () => {
  const socket = new EventEmitter();socket.connecting = true;
  const cause = Object.assign(new Error("private hostname and credential must not reach the diagnostic"), { code: "ENOTFOUND" });
  const network = await createApiNetwork({ targets: ["https://api.test/messages"], env: {}, platform: "linux", requestImpl: () => {
    const req = new EventEmitter();req.reusedSocket = false;req.destroy = () => {};
    req.end = () => queueMicrotask(() => { req.emit("socket", socket);socket.emit("lookup", cause);req.emit("error", cause); });return req;
  } });
  try {
    await assert.rejects(network.fetch("https://api.test/messages", { method: "POST", body: "{}" }), error => {
      assert.deepEqual(error.transport, { code: "ENOTFOUND", phase: "dns", reused_socket: false });
      assert.equal(error.cause, cause);assert.equal(JSON.stringify(error.transport).includes("credential"), false);return true;
    });
    assert.equal(network.healthy(), false);
    assert.equal(socket.listenerCount("lookup") + socket.listenerCount("connect") + socket.listenerCount("secureConnect"), 0);
    await network.retire();await network.retire();
  } finally { network.close(); }
});

test("retiring a failed transport lets an unrelated active response drain", async () => {
  let calls = 0, held;
  const network = await createApiNetwork({ targets: ["https://api.test/messages"], env: {}, platform: "linux", requestImpl: (_options, reply) => {
    const req = new EventEmitter();req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      if (++calls === 2) { req.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }));return; }
      held = new PassThrough();held.statusCode = 200;held.headers = {};reply(held);held.write("first");
    });return req;
  } });
  try {
    const active = await network.fetch("https://api.test/messages");
    await assert.rejects(network.fetch("https://api.test/messages"));assert.equal(network.healthy(), false);
    let drained = false;const retiring = network.retire().then(() => { drained = true; });
    await Promise.resolve();assert.equal(drained, false);assert.equal(held.destroyed, false);
    await assert.rejects(network.fetch("https://api.test/messages"), { code: "ccdx_api_url_invalid" });
    held.end(" last");assert.equal(await active.text(), "first last");await retiring;assert.equal(drained, true);
  } finally { held?.destroy();network.close(); }
});

test("an HTTP denial and deliberate response cancellation do not poison the transport", async () => {
  let response;
  const network = await createApiNetwork({ targets: ["https://api.test/messages"], env: {}, platform: "linux", requestImpl: (_options, reply) => {
    const req = new EventEmitter();req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      response = new PassThrough();response.statusCode = 403;response.headers = {};reply(response);response.write("denied");
    });return req;
  } });
  try {
    const denied = await network.fetch("https://api.test/messages");assert.equal(denied.status, 403);
    await denied.body.cancel();assert.equal(network.healthy(), true);
  } finally { response?.destroy();network.close(); }
});

test("mid-stream abort rejects the response reader with the caller abort reason", async () => {
  let response;
  const network = await createApiNetwork({ targets: ["https://api.test/messages"], env: {}, platform: "linux", requestImpl: (_options, reply) => {
    const req = new EventEmitter();req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      response = new PassThrough();response.statusCode = 200;response.headers = {};reply(response);response.write("first");
    });return req;
  } });
  try {
    const controller = new AbortController();
    const res = await network.fetch("https://api.test/messages", { signal: controller.signal });
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(Buffer.from(first.value).toString(), "first");
    const pending = reader.read();
    const reason = Object.assign(new Error("idle"), { name: "AbortError", code: "ccdx_stream_idle_timeout" });
    controller.abort(reason);
    await assert.rejects(pending, err => err === reason);
    assert.equal(network.healthy(), true);
  } finally { response?.destroy();network.close(); }
});

test("aborting during stalled HTTP CONNECT and tunneled TLS rejects promptly, proves unsent, and keeps transport healthy", { timeout: 5000 }, async t => {
  const openSockets = new Set();
  const receivedConnect = Promise.withResolvers();
  const connectClosed = Promise.withResolvers();
  let connections = 0;
  const connectProxy = net.createServer(socket => {
    connections++;
    openSockets.add(socket);
    socket.once("close", () => { openSockets.delete(socket); connectClosed.resolve(); });
    socket.on("data", chunk => { if (String(chunk).startsWith("CONNECT ")) receivedConnect.resolve(); });
  });
  await new Promise(resolve => connectProxy.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of openSockets) socket.destroy();
    return new Promise(resolve => connectProxy.close(resolve));
  });

  const target = "https://api.test/v1/messages";
  const connectNet = await createApiNetwork({
    targets: [target],
    env: { HTTPS_PROXY: `http://127.0.0.1:${connectProxy.address().port}` },
    platform: "linux",
    connectTimeoutMs: 30_000,
  });
  t.after(() => connectNet.close());

  // 1. Pre-aborted signal proves upstream not sent and never dials the proxy.
  const preReason = Object.assign(new Error("pre-aborted"), { name: "AbortError", code: "ccdx_pre_abort" });
  await assert.rejects(
    connectNet.fetch(target, { method: "POST", body: "{}", signal: AbortSignal.abort(preReason) }),
    error => error === preReason && upstreamProvenNotSent(error),
  );
  await delay(20);
  assert.equal(connections, 0);
  assert.equal(connectNet.healthy(), true);

  // 2. Abort while HTTP CONNECT proxy never replies.
  const controller = new AbortController();
  const reason = Object.assign(new Error("cancelled during CONNECT"), { name: "AbortError", code: "ccdx_connect_abort" });
  const pending = connectNet.fetch(target, { method: "POST", body: "{}", signal: controller.signal });
  await receivedConnect.promise;
  const started = Date.now();
  controller.abort(reason);
  await assert.rejects(pending, error =>
    error?.message === "API transport failed"
    && error?.cause === reason
    && upstreamProvenNotSent(error)
    && error?.transport?.reused_socket === false);
  assert.ok(Date.now() - started < 1000, "API network CONNECT abort must not wait for 30s timeout");
  await Promise.race([connectClosed.promise, delay(1000).then(() => assert.fail("CONNECT proxy socket did not close promptly"))]);
  assert.equal(openSockets.size, 0);
  assert.equal(connectNet.healthy(), true);
  await Promise.race([connectNet.retire(), delay(1000).then(() => assert.fail("retire hung after aborted CONNECT"))]);

  // 3. Abort while tunneled TLS handshake stalls after HTTP 200 Connection Established.
  const tlsSockets = new Set();
  const sawClientHello = Promise.withResolvers();
  const tlsClosed = Promise.withResolvers();
  const tlsProxy = http.createServer();
  tlsProxy.on("connect", (_req, socket, head) => {
    socket.allowHalfOpen = false;
    tlsSockets.add(socket);
    socket.once("close", () => { tlsSockets.delete(socket); tlsClosed.resolve(); });
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) sawClientHello.resolve();
    socket.on("data", chunk => { if (chunk.length) sawClientHello.resolve(); });
  });
  await new Promise(resolve => tlsProxy.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of tlsSockets) socket.destroy();
    return new Promise(resolve => tlsProxy.close(resolve));
  });

  const tlsNet = await createApiNetwork({
    targets: [target],
    env: { HTTPS_PROXY: `http://127.0.0.1:${tlsProxy.address().port}` },
    platform: "linux",
    connectTimeoutMs: 30_000,
  });
  t.after(() => tlsNet.close());

  const tlsController = new AbortController();
  const tlsReason = Object.assign(new Error("cancelled during TLS"), { name: "AbortError", code: "ccdx_tls_abort" });
  const tlsPending = tlsNet.fetch(target, { method: "POST", body: "{}", signal: tlsController.signal });
  await sawClientHello.promise;
  const tlsStarted = Date.now();
  tlsController.abort(tlsReason);
  await assert.rejects(tlsPending, error =>
    error?.message === "API transport failed"
    && error?.cause === tlsReason
    && upstreamProvenNotSent(error)
    && error?.transport?.reused_socket === false);
  assert.ok(Date.now() - tlsStarted < 1000, "API network tunneled TLS abort must not wait for 30s timeout");
  await Promise.race([tlsClosed.promise, delay(1000).then(() => assert.fail("tunneled TLS proxy socket did not close promptly"))]);
  assert.equal(tlsSockets.size, 0);
  assert.equal(tlsNet.healthy(), true);
  await Promise.race([tlsNet.retire(), delay(1000).then(() => assert.fail("retire hung after aborted tunneled TLS"))]);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { createCopilotClient } from "../src/copilot.mjs";
import { createAdapterHandler, requestPath } from "../src/adapter.mjs";
import {
  clearResponseHistoryForTests,
  configureResponseHistoryForTests,
  responseHistoryStats,
} from "../src/response-history.mjs";
import { prepareResponsesRequest, rememberResponseHistory } from "../src/responses-request.mjs";
import { createStreamPerformanceMetrics } from "../src/stream-performance.mjs";
import { invokeAdapterRequest, invokeAdapter } from "../test-support/adapter.mjs";

test("HTTP diagnostics distinguish upstream refusal and local validation without changing responses", async t => {
  const upstreamBody = JSON.stringify({ error: { code: "quota_exceeded", message: "private original error" } });
  const handler = createAdapterHandler({ getCachedModelEndpointsFn: () => ["/responses"], responsesFn: async () => new Response(upstreamBody,
    { status: 429, headers: { "content-type": "application/json", "x-request-id": "upstream-fixture" } }) });
  t.after(() => handler.cleanup?.());
  const call = (url, body, method = "POST") => {
    const req = jsonRequest(Buffer.from(body), undefined, { host: "127.0.0.1:2026", "content-type": "application/json" });
    req.method = method;req.url = url;req.socket = { remoteAddress: "127.0.0.1" };
    return invokeAdapterRequest({}, req, handler);
  };
  const refusal = await call("/v1/responses", JSON.stringify({ model: "gpt-6.1-sol", input: "secret prompt", stream: false }));
  assert.equal(refusal.status, 429);assert.equal(refusal.text, upstreamBody);
  const badJson = await call("/v1/responses", "invalid json");assert.equal(badJson.status, 400);
  const observed = JSON.parse((await call("/_ccdx/status", "", "GET")).text).http_errors.recent;
  assert.equal(observed[0].code, "quota_exceeded");assert.equal(observed[0].origin, "upstream_http");
  assert.equal(observed[0].model, "gpt-6.1-sol");assert.equal(observed[0].upstream_request_id, "upstream-fixture");
  assert.equal(observed[1].origin, "client_validation");
  for (let i = 0; i < 23; i++) assert.equal((await call("/missing?private=query", "{}")).status, 404);
  const status = JSON.parse((await call("/_ccdx/status", "", "GET")).text);
  assert.equal(status.http_errors.total, 25);assert.equal(status.http_errors.recent.length, 20);
  assert.equal(status.response_failures.total, 0);
  assert.doesNotMatch(JSON.stringify(status.http_errors), /secret prompt|private original error|private=query|invalid json/);
  assert.equal(status.http_errors.recent[0].http_status, 404);
  assert.equal(status.http_errors.actionable_recent.length, 2);
  assert.equal(status.http_errors.actionable_recent[0].code, "quota_exceeded");
  assert.deepEqual(status.http_errors.by_category, { inference: 2, capability: 0, protocol: 0, route: 23, other: 0 });
});

function jsonRequest(body, contentEncoding, headers = {}) {
  const req = Readable.from([body]);
  req.headers = { ...headers };
  if (contentEncoding) req.headers["content-encoding"] = contentEncoding;
  return req;
}

test("HTTP parameter diagnostics preserve upstream errors and opt into bounded prose only explicitly", async () => {
  const body = JSON.stringify({ error: { code: "unsupported_value", type: "invalid_request_error", param: "reasoning.effort", message: 'Wrong value. prompt="private prompt" Bearer private-token' } });
  for (const includeHttpErrorDetails of [false, true]) {
    const handler = createAdapterHandler({ includeHttpErrorDetails, getCachedModelEndpointsFn: () => ["/responses"], responsesFn: async () => new Response(body, { status: 400 }) });
    const request = jsonRequest(Buffer.from(JSON.stringify({ model: "gpt-5.6-luna", stream: false, input: "private input" })), undefined, { host: "127.0.0.1:2026" });
    Object.assign(request, { url: "/v1/responses", method: "POST", socket: { remoteAddress: "127.0.0.1" } });
    const result = await invokeAdapterRequest({}, request, handler);
    assert.equal(result.status, 400); assert.equal(result.text, body);
    const statusRequest = jsonRequest(Buffer.alloc(0), undefined, { host: "127.0.0.1:2026" });
    Object.assign(statusRequest, { url: "/_ccdx/status", method: "GET", socket: { remoteAddress: "127.0.0.1" } });
    const state = JSON.parse((await invokeAdapterRequest({}, statusRequest, handler)).text);
    const error = state.http_errors.actionable_recent[0];
    assert.equal(error.parameter, "reasoning.effort"); assert.equal(error.error_type, "invalid_request_error");
    assert.equal(error.error_body, "structured"); assert.equal(error.method, "POST");
    assert.equal(error.requested_model, "gpt-5.6-luna"); assert.equal(error.request_kind, "unknown");
    assert.equal(typeof error.diagnostic_message === "string", includeHttpErrorDetails);
    assert.doesNotMatch(JSON.stringify(state), /private prompt|private-token|private input/);
  }
});

test("retired image route cannot block the following inference or management request", async () => {
  const handler = createAdapterHandler({ getCachedModelEndpointsFn: () => ["/responses"], responsesFn: async () => Response.json({ id: "resp_healthy", status: "completed", output: [] }) });
  for (const [url, expected] of [["/mcp/image", 410], ["/v1/responses", 200], ["/_ccdx/status", 200]]) {
    const req = jsonRequest(Buffer.from(JSON.stringify({ model: "gpt-5.6-sol", input: "fixture", stream: false })), undefined, { host: "127.0.0.1:2026" });
    Object.assign(req, { url, method: url === "/_ccdx/status" ? "GET" : "POST", socket: { remoteAddress: "127.0.0.1" } });
    const result = await invokeAdapterRequest({}, req, handler);
    assert.equal(result.status, expected);
    assert.doesNotMatch(result.text, /optional fixture failed/);
  }
});

test("health accepts configured clients and rejects foreign Host values from the local listener", async () => {
  for (const [host, remoteAddress, expected] of [
    ["127.0.0.1:2026", "127.0.0.1", 200],
    ["foreign.invalid", "127.0.0.1", 403],
    ["192.168.2.1:2026", "192.168.2.2", 200],
  ]) {
    const req = Object.assign(Readable.from([]), {
      url: "/_ccdx/health", method: "GET", headers: { host }, socket: { remoteAddress },
    });
    const result = await invokeAdapterRequest({}, req);
    assert.equal(result.status, expected);
  }
});

test("inference rejects browser origins before reading bodies while native and LAN clients remain usable", async () => {
  for (const url of ["/v1/responses", "/v1/responses/compact"]) {
    for (const origin of ["https://untrusted.invalid", "null", "http://127.0.0.1:2026", ""]) {
      const req = Readable.from((async function* () { assert.fail("rejected browser body must not be read"); })());
      Object.assign(req, { method: "POST", url, headers: { host: "127.0.0.1:2026", origin, "content-type": "text/plain" }, socket: { remoteAddress: "127.0.0.1" } });
      const response = await invokeAdapterRequest({ responsesFn: () => assert.fail("must not dispatch") }, req);
      assert.equal(response.status, 403);
      assert.equal(JSON.parse(response.text).error.code, "ccdx_browser_origin_forbidden");
    }
    for (const remoteAddress of ["127.0.0.1", "::1", "192.168.1.2"]) {
      const req = jsonRequest(Buffer.from(JSON.stringify({ model: "gpt-5.6-sol", input: "native", stream: false })), undefined, {
        host: remoteAddress === "192.168.1.2" ? "192.168.1.1:2026" : "127.0.0.1:2026",
      });
      Object.assign(req, { method: "POST", url, socket: { remoteAddress } });
      const response = await invokeAdapterRequest({ responsesFn: async () => Response.json({ id: "resp_native", status: "completed", output: [] }),
        responsesCompactFn: async () => Response.json({ id: "resp_compact_native", object: "response.compaction", output: [{ type: "compaction", encrypted_content: "fixture" }] }) }, req);
      assert.equal(response.status, 200, response.text);
    }
  }
});

test("preparation metrics cover native, Chat fallback, and compact without altering payloads", async () => {
  const previousUsageDisabled = process.env.CCDX_DISABLE_USAGE;
  process.env.CCDX_DISABLE_USAGE = "1";
  try {
    for (const mode of ["native", "chat", "compact"]) {
      const metrics = createStreamPerformanceMetrics();
      const client = createCopilotClient({
        profile: "timing-test",
        allowTokenDiscovery: false,
        readGithubCredentials: async () => ({ token: "test-token", identity: { login: "test", id: 1 } }),
        tokenFetchImpl: async () => Response.json({ token: "test-service", expires_at: Date.now() / 1000 + 1800 }),
      });
      let sent;
      const fetchImpl = async (_url, options) => {
        sent = JSON.parse(options.body);
        return Response.json(mode === "chat"
          ? { id: "chat_timing", choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }
          : { id: `resp_timing_${mode}`, status: "completed", output: mode === "compact"
            ? [{ type: "compaction", id: "cmp_timing", encrypted_content: "opaque-test" }]
            : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }] });
      };
      const responses = (body, options) => client.responses(body, {
        ...options, fetchImpl, payloadOptions: { optimizeImage: async (url) => url },
      });
      const response = await invokeAdapter({
        streamPerformanceMetrics: metrics,
        responsesFn: responses,
        responsesCompactFn: responses,
        chatCompletionsFn: (body, options) => client.chatCompletions(body, { ...options, fetchImpl }),
      }, {
        url: mode === "compact" ? "/v1/responses/compact" : "/v1/responses",
        body: { model: mode === "chat" ? "gpt-4o" : "gpt-5.6-sol", input: "preserve this input", stream: false },
      });
      assert.equal(response.status, 200, response.text);
      assert.equal(sent.stream, false);
      assert.ok(JSON.stringify(sent).includes("preserve this input"));
      const route = metrics.snapshot().by_route[mode === "compact" ? "responses_compact" : "responses"];
      assert.equal(route.preparation_ms.admission.samples, 1);
      assert.equal(route.preparation_ms.body.samples, 1);
      assert.ok(route.preparation_ms.history.samples >= 1);
      assert.ok(route.preparation_ms.serialization.samples >= 1);
      assert.equal(route.request_ttft_ms.samples, 0);
      assert.equal(route.ttft_ms.samples, 0);
      const timeline = metrics.snapshot().recent_requests[0];
      assert.equal(timeline.request_id, response.headers["X-Request-Id"]);
      assert.equal(timeline.http_status, 200);
      assert.equal(timeline.outcome, "completed");
      assert.equal(timeline.upstream_attempts, 1);
      assert.ok(timeline.timings_ms.upstream_headers !== null);
      assert.equal(timeline.timings_ms.first_output, null);
      assert.doesNotMatch(JSON.stringify(timeline), /preserve this input|test-service|test-token/);
    }
  } finally {
    clearResponseHistoryForTests();
    if (previousUsageDisabled === undefined) delete process.env.CCDX_DISABLE_USAGE;
    else process.env.CCDX_DISABLE_USAGE = previousUsageDisabled;
  }
});

test("loopback cache control reports, resizes, and explicitly clears runtime history", async () => {
  clearResponseHistoryForTests();
  try {
    const context = prepareResponsesRequest({ model: "gpt-5.6-sol", input: "cache fixture" });
    rememberResponseHistory(context, { id: "resp_cache_control", output: [], status: "completed" });
    const before = await invokeAdapter({}, { method: "GET", url: "/_ccdx/cache" });
    assert.equal(before.status, 200);
    assert.equal(JSON.parse(before.text).response_history.entries, 1);

    const resized = await invokeAdapter({}, {
      url: "/_ccdx/cache", body: { action: "set_limit", max_bytes: 128 * 1024 * 1024 },
    });
    assert.equal(resized.status, 200, resized.text);
    assert.equal(JSON.parse(resized.text).response_history.maxBytes, 128 * 1024 * 1024);

    const defaultClean = await invokeAdapter({}, {
      url: "/_ccdx/cache", body: { action: "clean", history: false },
    });
    assert.equal(defaultClean.status, 200);
    assert.equal(responseHistoryStats().entries, 1);

    const historyClean = await invokeAdapter({}, {
      url: "/_ccdx/cache", body: { action: "clean", history: true },
    });
    assert.equal(historyClean.status, 200);
    assert.equal(JSON.parse(historyClean.text).cleaned.response_history.entries, 1);
    assert.equal(responseHistoryStats().entries, 0);
  } finally { clearResponseHistoryForTests(); }
});

test("cache control rejects browser and non-loopback mutation before reading a body", async () => {
  for (const [remoteAddress, headers] of [
    ["192.168.1.5", { host: "127.0.0.1:2026", "content-type": "application/json" }],
    ["127.0.0.1", { host: "127.0.0.1:2026", "content-type": "application/json", origin: "https://untrusted.example" }],
  ]) {
    const req = jsonRequest(Buffer.from(JSON.stringify({ action: "clean", history: true })), undefined, headers);
    req.method = "POST";
    req.url = "/_ccdx/cache";
    req.socket = { remoteAddress };
    const response = await invokeAdapterRequest({}, req);
    assert.equal(response.status, 403);
  }
});

test("requestPath: ignores query strings on API routes", () => {
  assert.equal(requestPath("/v1/responses?stream=true"), "/v1/responses");
  assert.equal(requestPath("/v1/responses/compact?stream=true"), "/v1/responses/compact");
  assert.equal(requestPath("/v1/models?foo=bar"), "/v1/models");
});

test("createAdapterHandler rejects a malformed request target without throwing", async () => {
  const response = await invokeAdapter({}, { method: "GET", url: "http://[" });

  assert.equal(response.status, 400);
  assert.equal(response.headers.Connection, "close");
  assert.deepEqual(JSON.parse(response.text), { error: "Invalid request target" });
});

test("createAdapterHandler: tracks terminal activity for one business request lifecycle", () => {
  let started = 0;
  let finished = 0;
  const terminalActivity = {
    beginRequest() {
      started += 1;
      return () => { finished += 1; };
    },
  };
  const req = Readable.from([]);
  req.method = "GET";
  req.url = "/mcp/image";
  req.headers = {};

  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.writeHead = (statusCode) => { res.statusCode = statusCode; };
  res.end = () => {
    res.writableEnded = true;
    res.writableFinished = true;
    res.emit("finish");
    res.emit("close");
  };

  createAdapterHandler({ terminalActivity, imageMcpHandler: (_req, response) => response.end() })(req, res);
  assert.equal(started, 0, "GET discovery must not animate model activity");
  assert.equal(finished, 0);
  req.method = "POST";
  createAdapterHandler({ terminalActivity, imageMcpHandler: (_req, response) => response.end() })(req, res);
  assert.equal(started, 1);assert.equal(finished, 1);
});

test("createAdapterHandler contains unexpected synchronous and asynchronous dispatch failures", async () => {
  for (const dispatchRequestForTests of [
    () => { throw new Error("secret synchronous detail"); },
    async () => { throw new Error("secret asynchronous detail"); },
  ]) {
    const response = await invokeAdapter({ dispatchRequestForTests }, { body: { input: "hello" } });
    assert.equal(response.status, 500);
    assert.deepEqual(JSON.parse(response.text), {
      error: {
        message: "Internal adapter error",
        type: "server_error",
        code: "ccdx_internal_error",
      },
    });
    assert.equal(response.text.includes("secret"), false);
  }
});

test("createAdapterHandler contains non-Error rejection and metric completion failures", async () => {
  for (const rejection of [null, "secret rejection value"]) {
    const response = await invokeAdapter({
      dispatchRequestForTests: () => Promise.reject(rejection),
      requestMetrics: {
        begin() { return () => { throw new Error("metrics failure"); }; },
      },
    }, { body: { input: "hello" } });
    assert.equal(response.status, 500);
    assert.equal(JSON.parse(response.text).error.code, "ccdx_internal_error");
    assert.equal(response.text.includes("secret"), false);
  }
});

test("HTTP retired Claude routes return 410 without reading the body or contacting upstream", async () => {
  const upstreamCalls = [];
  const unexpectedCall = (name) => () => {
    upstreamCalls.push(name);
    throw new Error(`${name} should not be called`);
  };
  const options = {
    acquireRequest: unexpectedCall("request admission"),
    chatCompletionsFn: unexpectedCall("Chat Completions"),
    responsesFn: unexpectedCall("Responses"),
    responsesCompactFn: unexpectedCall("Responses compact"),
    listModelsFn: unexpectedCall("models"),
  };

  for (const url of ["/v1/messages?beta=true", "/v1/messages/count_tokens?beta=true"]) {
    let bodyRead = false;
    const req = new Readable({
      read() {
        bodyRead = true;
        this.push(Buffer.from("{not valid json"));
        this.push(null);
      },
    });
    req.method = "POST";
    req.url = url;
    req.headers = { "content-type": "application/json" };
    req.socket = { remoteAddress: "127.0.0.1" };

    const result = await invokeAdapterRequest(options, req);
    assert.equal(result.status, 410);
    assert.equal(result.headers["Cache-Control"], "no-store");
    assert.equal(JSON.parse(result.text).error.code, "ccdx_claude_retired");
    assert.equal(bodyRead, false);
  }
  assert.deepEqual(upstreamCalls, []);
});

test("HTTP PM Studio namespace is not mounted", async () => {
  for (const [method, url] of [
    ["GET", "/pm-ccdx/models"],
    ["POST", "/pm-ccdx/chat/completions"],
    ["POST", "/pm-ccdx/responses"],
    ["POST", "/pm-ccdx/embeddings"],
  ]) {
    const result = await invokeAdapter({}, { method, url, body: { model: "gpt-5.6-sol" } });
    assert.equal(result.status, 404);
    assert.deepEqual(JSON.parse(result.text), { error: "Not found" });
  }
});

test("response history tree LRU preserves active image history for compaction", async () => {
  clearResponseHistoryForTests();
  configureResponseHistoryForTests({ maxBytes: 1_000_000, maxEntries: 4 });
  const imageUrl = "data:image/png;base64,aW1hZ2U=";

  const activeRoot = prepareResponsesRequest({
    model: "gpt-5.6-sol",
    input: [{
      type: "message",
      role: "user",
      content: [{ type: "input_image", image_url: imageUrl }],
    }],
  });
  rememberResponseHistory(activeRoot, { id: "resp_active_root", output: [] });
  rememberResponseHistory(
    prepareResponsesRequest({ model: "gpt-5.6-sol", input: "idle" }),
    { id: "resp_idle", output: [] },
  );
  const activeChild = prepareResponsesRequest({
    model: "gpt-5.6-sol",
    previous_response_id: "resp_active_root",
    input: "continue",
  });
  rememberResponseHistory(activeChild, { id: "resp_active_child", output: [] });
  rememberResponseHistory(
    prepareResponsesRequest({ model: "gpt-5.6-sol", input: "newer-a" }),
    { id: "resp_newer_a", output: [] },
  );
  rememberResponseHistory(
    prepareResponsesRequest({ model: "gpt-5.6-sol", input: "newer-b" }),
    { id: "resp_newer_b", output: [] },
  );

  let compactBody;
  const result = await invokeAdapter({
    responsesCompactFn: async (body) => {
      compactBody = body;
      return new Response(JSON.stringify({
        id: "resp_compacted",
        status: "completed",
        output: [{ type: "compaction", id: "cmp_image", encrypted_content: "image-state" }],
      }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  }, {
    url: "/v1/responses/compact",
    body: {
      model: "gpt-5.6-sol",
      previous_response_id: "resp_active_child",
      input: "compact",
    },
  });

  assert.equal(result.status, 200);
  assert.equal(compactBody.input[0].content[0].image_url, imageUrl);
  assert.deepEqual(compactBody.input.at(-1), { type: "compaction_trigger" });
  assert.throws(
    () => prepareResponsesRequest({ model: "gpt-5.6-sol", previous_response_id: "resp_idle", input: "next" }),
    /was evicted after reaching the local history limit/,
  );
  clearResponseHistoryForTests();
});

test("HTTP Codex routes preserve Responses fallback, compact, and model discovery", async () => {
  const calls = [];
  const codexClient = {
    getCachedModelEndpoints(model) {
      return model === "gpt-native" ? ["/responses"] : ["/chat/completions"];
    },
    async responses(body) {
      calls.push(["codex.responses", body.model]);
      return Response.json({ id: "resp_native", status: "completed", output: [] });
    },
    async responsesCompact(body) {
      calls.push(["codex.compact", body.model]);
      return Response.json({
        id: "resp_compact",
        status: "completed",
        output: [{ type: "compaction", encrypted_content: "snapshot" }],
      });
    },
    async chatCompletions(body) {
      calls.push(["codex.chat", body.model]);
      return Response.json({
        id: "chat_codex",
        model: body.model,
        choices: [{ message: { role: "assistant", content: "codex" } }],
      });
    },
    async listModels() {
      calls.push(["codex.models"]);
      return { status: 200, body: JSON.stringify({ data: [{ id: "gpt-native" }] }) };
    },
  };
  const options = {
    codexClient,
    codexModelRegistry: { models: { data: [{ id: "gpt-cached" }] } },
  };

  assert.equal((await invokeAdapter(options, {
    body: { model: "gpt-native", input: "native" },
  })).status, 200);
  assert.equal((await invokeAdapter(options, {
    body: { model: "gpt-chat", input: "fallback" },
  })).status, 200);
  assert.equal((await invokeAdapter(options, {
    url: "/v1/responses/compact",
    body: { model: "gpt-native", input: "compact" },
  })).status, 200);

  const codexModels = await invokeAdapter(options, { method: "GET", url: "/v1/models" });
  assert.deepEqual(JSON.parse(codexModels.text).data.map(({ id }) => id), ["gpt-native"]);

  assert.deepEqual(calls, [
    ["codex.responses", "gpt-native"],
    ["codex.chat", "gpt-chat"],
    ["codex.compact", "gpt-native"],
    ["codex.models"],
  ]);
});


test("accepted Codex evidence uses request completion once and excludes rejected requests", async t => {
  const observed = [];
  const handler = createAdapterHandler({ providerRuntime: { applicationEvidence: { accept: (...args) => observed.push(args) } },
    dispatchRequestForTests: (req, res) => { res.writeHead(req.headers["fixture-status"]);res.end("fixture"); } });
  t.after(() => handler.cleanup?.());
  for (const status of [200, 400]) {
    const req = jsonRequest(Buffer.alloc(0));
    Object.assign(req, { url: "/v1/responses", method: "POST", headers: { host: "127.0.0.1:2026", "fixture-status": status }, socket: { remoteAddress: "127.0.0.1", localPort: 2026, remotePort: 10000 } });
    assert.equal((await invokeAdapterRequest({}, req, handler)).status, status);
  }
  assert.equal(observed.length, 1);assert.equal(observed[0][1], "codex");assert.equal(observed[0][2], "inference");assert.ok(Number.isFinite(observed[0][3]));
});

test("a slow catalog read cannot replace a newer picker snapshot", async t => {
  const first = Promise.withResolvers(), entered = Promise.withResolvers();
  const catalog = id => ({ data: [{ id }] });
  const registry = { models: catalog("previous") };
  let reads = 0;
  const options = { codexModelRegistry: registry, listModelsFn: async () => {
    if (++reads === 1) { entered.resolve();await first.promise;return { status: 200, body: JSON.stringify(catalog("old")) }; }
    return { status: 200, body: JSON.stringify(catalog("new")) };
  } };
  const request = { method: "GET", url: "/v1/models" };
  const slow = invokeAdapter(options, request);
  t.after(() => first.resolve());
  await entered.promise;
  assert.equal((await invokeAdapter(options, request)).status, 200);
  first.resolve();
  assert.equal((await slow).status, 200);
  assert.deepEqual(registry.models.data.map(({ id }) => id), ["new"]);
});

test("pre-header client abort records status 0 and handler.busy reflects active requests", async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let providerBusy = false;
  const handler = createAdapterHandler({
    providerRuntime: { busy: () => providerBusy, snapshot: () => ({}) },
    dispatchRequestForTests: async (_req, _res) => { entered.resolve(); await release.promise; },
  });
  t.after(() => { release.resolve(); handler.cleanup?.(); });
  assert.equal(handler.busy(), false);
  providerBusy = true;
  assert.equal(handler.busy(), true);
  providerBusy = false;
  assert.equal(handler.busy(), false);

  const req = jsonRequest(Buffer.alloc(0), undefined, { host: "127.0.0.1:2026" });
  Object.assign(req, { url: "/v1/responses", method: "POST", socket: { remoteAddress: "127.0.0.1" } });
  const res = new EventEmitter();
  Object.assign(res, { destroyed: false, writableEnded: false, writableFinished: false, headersSent: false, statusCode: 200,
    writeHead() { res.headersSent = true; return res; }, write() { return true; }, end() { res.writableEnded = true; res.writableFinished = true; res.emit("finish"); return res; } });
  const pending = handler(req, res);
  await entered.promise;
  assert.equal(handler.busy(), true);
  res.emit("close");
  release.resolve();
  await pending;
  assert.equal(handler.busy(), false);
  const snap = handler.snapshot();
  assert.equal(snap.requests.status_2xx, 0);
  assert.equal(snap.requests.aborted, 1);
});

test("providerCatalog native catalog failure returns 503 without unhandled rejection", async () => {
  const providerCatalog = Object.assign(() => ({ data: [] }), { needsNativeCatalog: true });
  const target = {
    id: "openai",
    profileId: () => "p1",
    codexCatalog: providerCatalog,
    client: {
      listModels: async () => ({ status: 200, body: JSON.stringify({ data: [{ id: "m1" }] }) }),
    },
    registry: { generation: 1, models: null, setModels() {} },
  };
  const result = await invokeAdapter({
    providerRuntime: {
      current: () => target,
      snapshot: () => ({}),
    },
    codexModelCatalog: {
      load: async () => { throw new Error("catalog offline"); },
    },
  }, { method: "GET", url: "/v1/models?client_version=1.0.0" });
  assert.equal(result.status, 503);
  assert.equal(JSON.parse(result.text).error.code, "ccdx_codex_model_catalog_unavailable");
});

test("adapter honors options.env upstreamTimeoutMs when explicit timeout is omitted", async () => {
  let aborted = false;
  const result = await invokeAdapter({
    env: { CCDX_UPSTREAM_TIMEOUT_MS: "20" },
    responsesFn: (_body, { signal, onUpstreamStart }) => {
      onUpstreamStart();
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    },
  }, { body: { model: "gpt-5.6-sol", stream: false, input: "hello" } });
  assert.equal(aborted, true);
  assert.equal(result.status, 504);
});

test("adapter handler.busy prefers lightweight antigravity.busy() over antigravity.snapshot()", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-adapter-agy-busy-"));
  const handler = createAdapterHandler({
    env: {},
    dashboardOptions: { home },
  });
  t.after(() => {
    handler.cleanup?.();
    fs.rmSync(home, { recursive: true, force: true });
  });
  // Trigger lazy initialization of the Antigravity runtime via /antigravity/ route.
  const init = await invokeAdapterRequest({}, Object.assign(Readable.from([]), {
    method: "GET",
    url: "/antigravity/unknown",
    headers: { host: "127.0.0.1:2026" },
    socket: { remoteAddress: "127.0.0.1" },
  }), handler);
  assert.equal(init.status, 503);
  assert.equal(typeof handler.snapshot().gemini.activity?.active, "number");

  const readSpy = t.mock.method(fs, "readFileSync");
  const statSpy = t.mock.method(fs, "statSync");
  assert.equal(handler.busy(), false);
  assert.equal(handler.busy(), false);
  assert.equal(readSpy.mock.callCount(), 0);
  assert.equal(statSpy.mock.callCount(), 0);
});

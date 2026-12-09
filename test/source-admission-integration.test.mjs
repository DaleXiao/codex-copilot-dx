import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createSourceAdmission, admittedSource } from "../src/source-admission.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { createRequestAdmission } from "../src/request-admission.mjs";
import { readJsonBody } from "../src/http-transport.mjs";
import { summaryRequest } from "../src/context-compaction-wire.mjs";
import { cancelSourceResponse } from "../src/source-response.mjs";
import { readBoundedResponseText } from "../src/upstream-body.mjs";

test("an API's private limit evidence survives safe error projection without leaking vendor text", async () => {
  const scheduler = createSourceAdmission();
  let upstreamAttempts = 0;
  const raw = createApiProvider({ config: { id: "api_feedback", name: "synthetic", secret_ref: "a".repeat(32), auth_header: "bearer", base_url: "https://synthetic.test/v1",
    endpoints: { messages: "https://synthetic.test/v1/messages" }, models: [{ id: "model", protocols: ["messages"] }] }, secrets: { get: async () => "synthetic-key" },
    networkFactory: async () => ({ close() {}, fetch: async () => {
      upstreamAttempts++;
      return Response.json({ error: { code: "concurrency_limit", limit: 1, message: "vendor private sentence" } },
        { status: 429, headers: { "Retry-After": "1.25" } });
    } }) });
  const provider = admittedSource(raw, scheduler), response = await provider.client.messages({ model: "model", max_tokens: 4, messages: [{ role: "user", content: "synthetic" }] });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "2");
  assert.equal(upstreamAttempts, 1);
  assert.equal(scheduler.snapshot()[0].limit, 1);
  const text = await response.text();assert.doesNotMatch(text, /vendor private sentence|synthetic-key|source limit evidence/);
  assert.equal(JSON.parse(text).error.type, "rate_limit_error");
  assert.equal(JSON.parse(text).error.code, "ccdx_api_http_429");
  assert.equal(scheduler.snapshot()[0].active, 0);provider.close();scheduler.close();
});

test("typed raw source limits apply even when the caller discards the HTTP error body", async () => {
  const scheduler = createSourceAdmission();
  const response = await scheduler.run({ source: "github" }, async () => Response.json({ error: { code: "concurrency_limit", limit: 1 } }, { status: 429 }));
  assert.equal(scheduler.snapshot()[0].limit, 1);await response.body.cancel();assert.equal(scheduler.snapshot()[0].active, 0);scheduler.close();
});

test("HTTP admission reuses the final wire text while queued and starts timing only when sent", async () => {
  const scheduler = createSourceAdmission({ initialLimit: 1 }), sent = [];let serializations = 0, starts = 0;
  const raw = createApiProvider({ config: { id: "api_wire", name: "synthetic", secret_ref: "a".repeat(32), auth_header: "bearer", base_url: "https://wire.test/v1",
    endpoints: { chat: "https://wire.test/v1/chat/completions" }, models: [{ id: "m", protocols: ["chat"] }] }, secrets: { get: async () => "synthetic-key" },
    networkFactory: async () => ({ close() {}, fetch: async (_url, init) => { sent.push(init.body);return sent.length === 1 ? new Response(new ReadableStream()) : Response.json({ accepted: true }); } }) });
  const provider = admittedSource(raw, scheduler), body = { model: "m", messages: [], toJSON() { serializations++;return { model: "m", messages: [], final_value: "wire text" }; } }, options = { sourceBodyManaged: true, onUpstreamStart() { starts++; } };
  try {
    const first = await provider.client.chatCompletions(body, options), second = provider.client.chatCompletions(body, options);
    for (let i = 0; i < 10 && !scheduler.snapshot()[0].queued; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(scheduler.snapshot()[0].queued, 1);assert.equal(serializations, 2);assert.equal(starts, 1);assert.equal(sent.length, 1);
    await cancelSourceResponse(first);const response = await second;await readBoundedResponseText(response, { maxBytes: 1024 });
    assert.equal(serializations, 2);assert.equal(starts, 2);assert.equal(sent.length, 2);assert.equal(sent[1], sent[0]);assert.equal(scheduler.snapshot()[0].active, 0);
  } finally { provider.close();scheduler.close(); }
});

test("final-wire queue rejection stays local and does not create an upstream attempt", async () => {
  const scheduler = createSourceAdmission({ initialLimit: 1, maxQueuedBytes: 16 });let starts = 0;
  const raw = createApiProvider({ config: { id: "api_wire_limit", name: "synthetic", secret_ref: "b".repeat(32), auth_header: "bearer", base_url: "https://wire.test/v1",
    endpoints: { chat: "https://wire.test/v1/chat/completions" }, models: [{ id: "m", protocols: ["chat"] }] }, secrets: { get: async () => "synthetic-key" },
    networkFactory: async () => ({ close() {}, fetch: async () => new Response(new ReadableStream()) }) });
  const provider = admittedSource(raw, scheduler), options = { sourceBodyManaged: true, onUpstreamStart() { starts++; } };
  try {
    const first = await provider.client.chatCompletions({ model: "m", messages: [] }, options);
    await assert.rejects(provider.client.chatCompletions({ model: "m", messages: [{ role: "user", content: "large retained queue payload" }] }, options), { code: "ccdx_source_queue_full", statusCode: 503, origin: "source_admission" });
    assert.equal(starts, 1);assert.equal(scheduler.snapshot()[0].queued, 0);await cancelSourceResponse(first);
  } finally { provider.close();scheduler.close(); }
});

test("response policy markers survive source stream ownership without replacing native internals", async () => {
  const scheduler = createSourceAdmission(), marker = Symbol("guard"), value = {};
  const raw = Response.json({ original: true });Object.defineProperty(raw, marker, { value });
  const response = await scheduler.run({ source: "github" }, async () => raw);
  assert.equal(response[marker], value);assert.deepEqual(await response.json(), { original: true });
  assert.equal(scheduler.snapshot()[0].active, 0);scheduler.close();
});

test("stream metadata preserves JSON, cloning and body-consumption rules", async () => {
  const scheduler = createSourceAdmission();
  const original = Response.json({ value: "synthetic" }, { status: 201, headers: { "x-fixture": "retained" } });
  const response = await scheduler.run({ source: "github" }, async () => original);
  assert.ok(response instanceof Response);assert.equal(response.status, 201);assert.equal(response.headers.get("x-fixture"), "retained");assert.equal(response.bodyUsed, false);
  const copy = response.clone();assert.equal(response.bodyUsed, false);
  assert.deepEqual(await response.json(), { value: "synthetic" });assert.deepEqual(await copy.json(), { value: "synthetic" });
  assert.equal(response.bodyUsed, true);await assert.rejects(response.text(), TypeError);assert.equal(scheduler.snapshot()[0].active, 0);scheduler.close();
});

test("cloning leaves the original body available to streaming readers", async () => {
  const scheduler = createSourceAdmission(), response = await scheduler.run({ source: "github" }, async () => new Response("synthetic"));
  const copy = response.clone(), reader = response.body.getReader(), chunks = [];
  for (;;) { const { done, value } = await reader.read();if (done) break;chunks.push(value); }
  assert.equal(Buffer.concat(chunks).toString(), "synthetic");assert.equal(await copy.text(), "synthetic");assert.equal(response.bodyUsed, true);scheduler.close();
});

test("source readers release at EOF without invalidating the consumer's reader", async () => {
  const scheduler = createSourceAdmission(), bytes = new TextEncoder().encode("native");
  const response = await scheduler.run({ source: "github" }, async () => new Response(new ReadableStream({ start(c) { c.enqueue(bytes);c.close(); } })));
  const reader = response.body.getReader();assert.equal(response.body.locked, true);
  assert.equal((await reader.read()).value, bytes);assert.equal((await reader.read()).done, true);
  await new Promise(resolve => setImmediate(resolve));assert.equal(scheduler.snapshot()[0].active, 0);
  assert.equal((await reader.read()).done, true);reader.releaseLock();scheduler.close();
});

test("early reader unlock retains ownership; stale reader cancellation cannot release a new reader", async () => {
  const scheduler = createSourceAdmission();let controller;
  const response = await scheduler.run({ source: "github" }, async () => new Response(new ReadableStream({ start(c) { controller = c; } })));
  const first = response.body.getReader();first.releaseLock();await new Promise(resolve => setImmediate(resolve));
  assert.equal(scheduler.snapshot()[0].active, 1);const second = response.body.getReader();
  await assert.rejects(first.cancel(), TypeError);assert.equal(scheduler.snapshot()[0].active, 1);
  await assert.rejects(response.body.cancel(), TypeError);assert.equal(scheduler.snapshot()[0].active, 1);
  controller.close();await second.read();second.releaseLock();await new Promise(resolve => setImmediate(resolve));
  assert.equal(scheduler.snapshot()[0].active, 0);scheduler.close();
});

test("a source error remains observable when the caller's finally unlocks immediately", async () => {
  const scheduler = createSourceAdmission();let controller;
  const response = await scheduler.run({ source: "github" }, async () => new Response(new ReadableStream({ start(c) { controller = c; } })));
  const reader = response.body.getReader();controller.error(new Error("synthetic disconnect"));
  try { await assert.rejects(reader.read(), /synthetic disconnect/); } finally { reader.releaseLock(); }
  await new Promise(resolve => setImmediate(resolve));assert.equal(scheduler.snapshot()[0].active, 0);scheduler.close();
});

test("abort cancels a locked source reader and iteration keeps its semantics", async () => {
  const scheduler = createSourceAdmission(), abort = new AbortController();let cancelled = false;
  const response = await scheduler.run({ source: "github" }, async () => new Response(new ReadableStream({ cancel() { cancelled = true; } })), { signal: abort.signal });
  const reader = response.body.getReader();abort.abort();await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, true);assert.equal(scheduler.snapshot()[0].active, 0);reader.releaseLock();
  const iterated = await scheduler.run({ source: "github" }, async () => new Response("iterated")), chunks = [];
  for await (const chunk of iterated.body) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), "iterated");assert.equal(scheduler.snapshot()[0].active, 0);scheduler.close();
});

test("unknown bodies keep their full reservation while arriving, then shrink to held bytes", async () => {
  const gate = createRequestAdmission({ maxBytes: 4096 }), request = new PassThrough();request.headers = {};
  const release = await gate(request), parsed = readJsonBody(request, { admission: release });
  request.write('{"value":');await new Promise(resolve => setImmediate(resolve));assert.equal(gate.stats().activeBytes, 4096);
  request.end('"ok"}');assert.deepEqual(await parsed, { value: "ok" });
  assert.equal(gate.stats().activeBytes, Buffer.byteLength('{"value":"ok"}'));
  const other = await gate({ headers: { "content-length": "2" } });other();release();assert.equal(gate.stats().activeBytes, 0);
});

test("internal Chat summaries preserve one source-compatible output cap", () => {
  const both = summaryRequest({ model: "m", max_tokens: 10, max_completion_tokens: 20 }, "chat", "synthetic");
  assert.equal(both.max_completion_tokens, 20);assert.equal(both.max_tokens, undefined);
  const legacy = summaryRequest({ model: "m", max_tokens: 10 }, "chat", "synthetic");assert.equal(legacy.max_tokens, 10);assert.equal(legacy.max_completion_tokens, undefined);
});

test("M365 and Custom API openResponse manage source bodies and accepted cancel counts as success", async () => {
  const { createM365Provider } = await import("../src/providers/m365.mjs");
  const { createApiProvider } = await import("../src/providers/api.mjs");
  const { sourceResponseAccepted, sourceResponseReader, cancelSourceReader, releaseSourceReader } = await import("../src/source-response.mjs");
  const { proxyCopilotResponses } = await import("../src/responses-proxy.mjs");
  const { createRequestAbort } = await import("../src/http-transport.mjs");
  const { EventEmitter } = await import("node:events");
  const m365 = createM365Provider({ env: {}, auth: { snapshot: () => ({}), reset() {}, getToken: async () => ({}) } });
  const api = createApiProvider({
    config: { id: "api_test", name: "Test", base_url: "https://api.test", endpoints: { responses: "https://api.test/v1/responses" }, models: [{ id: "m", protocols: ["responses"] }] },
    secrets: { get: async () => "k" }, env: {},
  });
  try {
    const seen = [];
    for (const provider of [m365, api]) {
      await provider.compatibility.openResponse({ body: { model: "m" }, currentInputStart: 0 }, async (_body, opts) => {
        seen.push(opts.sourceBodyManaged);
        return new Response("", { status: 200 });
      }, {});
    }
    assert.deepEqual(seen, [true, true]);
  } finally { m365.close();api.close(); }

  // Both managed and non-managed observer paths count sourceResponseAccepted + cancel as success and recover limit after 429.
  for (const managed of [true, false]) {
    let time = 0;
    const scheduler = createSourceAdmission({ now: () => time, stableMs: 10 });
    try {
      const denied = await scheduler.run({ source: "api_test" }, async () => Response.json({ error: { code: "concurrency_limit", limit: 1 } }, { status: 429 }));
      await denied.text();
      assert.equal(scheduler.snapshot()[0].limit, 1);
      time = 1001;
      for (let i = 0; i < 8; i++) {
        const resp = await scheduler.run({ source: "api_test" }, async () => new Response(new ReadableStream({ start() {} })), { sourceBodyManaged: managed });
        sourceResponseAccepted(resp);
        const reader = sourceResponseReader(resp);
        await cancelSourceReader(reader);
        releaseSourceReader(reader);
        await new Promise(setImmediate);
      }
      time = 2000;
      const first = await scheduler.run({ source: "api_test" }, async () => new Response(new ReadableStream({ start() {} })), { sourceBodyManaged: managed });
      const second = scheduler.run({ source: "api_test" }, async () => new Response(new ReadableStream({ start() {} })), { sourceBodyManaged: managed });
      sourceResponseAccepted(first);
      const r1 = sourceResponseReader(first);await cancelSourceReader(r1);releaseSourceReader(r1);
      const res2 = await second;sourceResponseAccepted(res2);
      const r2 = sourceResponseReader(res2);await cancelSourceReader(r2);releaseSourceReader(r2);
      await new Promise(setImmediate);
      assert.equal(scheduler.snapshot()[0].limit, 2, `limit should recover to 2 when sourceBodyManaged=${managed}`);
    } finally { scheduler.close(); }
  }

  // Mid-stream abort on a managed response must report the abort reason rather than upstream_stream_incomplete.
  const scheduler2 = createSourceAdmission();
  try {
    const req = new EventEmitter();
    const chunks = [];
    const res = Object.assign(new EventEmitter(), {
      headersSent: false, writableEnded: false, destroyed: false,
      writeHead() { this.headersSent = true; },
      write(chunk) { chunks.push(String(chunk));return true; },
      end(chunk) { if (chunk) chunks.push(String(chunk));this.writableEnded = true; },
    });
    const abort = createRequestAbort(req, res);
    const upstream = async (_body, opts) => scheduler2.run({ source: "api_test" }, async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: response.created\ndata: {\"type\":\"response.created\",\"sequence_number\":0,\"response\":{\"id\":\"r1\",\"status\":\"in_progress\"}}\n\n"));
        setTimeout(() => abort.abort("stream_idle_timeout"), 15);
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }), { signal: opts.signal, sourceBodyManaged: true });
    await proxyCopilotResponses({ body: { model: "m", stream: true }, currentInputStart: 0 }, req, res, upstream, { signal: abort.signal, abort });
    const wire = chunks.join("");
    assert.match(wire, /stream_idle_timeout/);
    assert.doesNotMatch(wire, /upstream_stream_incomplete/);
    abort.cleanup();
  } finally { scheduler2.close(); }
});

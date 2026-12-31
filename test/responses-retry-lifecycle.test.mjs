import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import {
  clearResponseHistoryForTests,
  createAdapterHandler,
  createRequestAbort,
  createRequestAdmission,
  prepareResponsesRequest,
  rememberResponseHistory,
} from "../src/adapter.mjs";
import { materializeResponseHistory } from "../src/response-history.mjs";
import { proxyCopilotResponses } from "../src/responses-proxy.mjs";
import { isResponsesOutputCommitment } from "../src/responses-sse.mjs";
import { createResponseFailureDiagnostics } from "../src/response-failures.mjs";
import { createSourceAdmission } from "../src/source-admission.mjs";
import { isResponsesOutputEvent, responsesTimingSource } from "../src/stream-performance.mjs";

function failureEvent() {
  return {
    type: "response.failed",
    response: {
      id: "resp_retry_failed",
      status: "failed",
      output: [],
      error: { message: "Encrypted function output content could not be decrypted or decoded." },
    },
  };
}

function completedEvent() {
  return {
    type: "response.completed",
    response: { id: "resp_retry_completed", status: "completed", output: [] },
  };
}

function eventResponse(event, beforeBody = async () => {}) {
  return new Response(new ReadableStream({
    async start(controller) {
      // Deliver the body after openCopilotResponse has received the headers.
      await new Promise((resolve) => setImmediate(resolve));
      await beforeBody();
      controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

async function invoke(options, body, onRequest = () => {}) {
  const wire = Buffer.from(JSON.stringify(body));
  const req = Readable.from([wire]);
  Object.assign(req, {
    method: "POST",
    url: "/v1/responses",
    headers: { host: "127.0.0.1:2026", "content-type": "application/json", "content-length": String(wire.length) },
    socket: { remoteAddress: "127.0.0.1" },
  });
  const chunks = [];
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    statusCode: 200,
  });
  res.writeHead = (statusCode) => {
    res.statusCode = statusCode;
    res.headersSent = true;
    return res;
  };
  res.write = (chunk) => { chunks.push(Buffer.from(chunk)); return true; };
  res.end = (chunk) => {
    if (chunk !== undefined) chunks.push(Buffer.from(chunk));
    res.writableEnded = true;
  };
  onRequest(req, res);
  const handler = createAdapterHandler(options);
  try {
    await handler(req, res);
    return { status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") };
  } finally {
    handler.cleanup?.();
  }
}

function rememberParent() {
  const parent = prepareResponsesRequest({ model: "gpt-5.6-sol", input: "x".repeat(100_000) });
  rememberResponseHistory(parent, {
    id: "resp_retry_parent",
    status: "completed",
    output: [{ type: "reasoning", encrypted_content: "stale", summary: [] }],
  });
}

function continuation(stream = true) {
  return {
    model: "gpt-5.6-sol",
    stream,
    previous_response_id: "resp_retry_parent",
    input: "continue",
  };
}

test("an in-stream failure releases the only source slot before dispatching a retry", async t => {
  clearResponseHistoryForTests();
  const admission = createSourceAdmission({ initialLimit: 1, waitTimeoutMs: 100 });
  t.after(() => { admission.close();clearResponseHistoryForTests(); });
  rememberParent();
  let calls = 0, firstCancelled = false;
  const result = await invoke({ responsesFn: (_body, options) => admission.run({ source: "github", account: "test" }, async () => {
    if (++calls === 2) {
      assert.equal(firstCancelled, true);
      return eventResponse(completedEvent());
    }
    return new Response(new ReadableStream({
      start(controller) {
        const event = failureEvent();
        controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
      },
      cancel() { firstCancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } });
  }, options) }, continuation());
  assert.equal(calls, 2);
  assert.match(result.text, /resp_retry_completed/);
  assert.equal(admission.snapshot()[0].active, 0);
});

test("stream failure recovery starts a fresh preparation phase after the original handshake deadline", async () => {
  clearResponseHistoryForTests();
  try {
    rememberParent();
    let now = 0;
    let calls = 0;
    const result = await invoke({
      now: () => now,
      responsesFn: async (_body, options) => {
        options.onUpstreamStart();
        calls += 1;
        if (calls === 1) {
          // Handshake finishes within its 120s deadline; the stream then fails past
          // the original 120s handshake deadline while still within its fresh 120s prelude budget.
          now = 100_000;
          return eventResponse(failureEvent(), () => { now = 120_001; });
        }
        return eventResponse(completedEvent());
      },
    }, continuation());
    assert.equal(calls, 2);
    assert.match(result.text, /response\.completed/);
    assert.doesNotMatch(result.text, /stream_handshake_timeout|response\.failed/);
  } finally {
    clearResponseHistoryForTests();
  }
});

for (const stream of [true, false]) {
  test(`HTTP 200 failure recovery reserves restored history and releases it after headers (stream=${stream})`, async () => {
    clearResponseHistoryForTests();
    try {
      rememberParent();
      const acquireRequest = createRequestAdmission({ maxBytes: 131_072 });
      let calls = 0;
      const result = await invoke({
        acquireRequest,
        responsesFn: async (body) => {
          calls += 1;
          assert.ok(Buffer.byteLength(JSON.stringify(body.input)) > 100_000);
          const diagnostics = acquireRequest.diagnostics();
          assert.equal(diagnostics.activeRequests, 1);
          assert.equal(diagnostics.responseHistoriesActive, 1);
          assert.ok(diagnostics.responseHistoryBytes > 100_000);
          const event = calls === 1 ? failureEvent() : completedEvent();
          const afterHeaders = () => {
            assert.equal(acquireRequest.diagnostics().activeRequests, 0);
            assert.equal(acquireRequest.diagnostics().responseHistoriesActive, 0);
          };
          if (stream) return eventResponse(event, afterHeaders);
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            text: async () => { afterHeaders(); return JSON.stringify(event.response); },
          };
        },
      }, continuation(stream));
      assert.equal(calls, 2);
      assert.match(result.text, /resp_retry_completed/);
      assert.equal(acquireRequest.diagnostics().activeRequests, 0);
      assert.equal(acquireRequest.diagnostics().responseHistoriesActive, 0);
    } finally {
      clearResponseHistoryForTests();
    }
  });
}

test("a repeated encrypted stream failure stops after one recovery attempt and releases reservations", async () => {
  clearResponseHistoryForTests();
  try {
    rememberParent();
    const acquireRequest = createRequestAdmission({ maxBytes: 131_072 });
    let calls = 0;
    const result = await invoke({
      acquireRequest,
      responsesFn: async () => { calls += 1; return eventResponse(failureEvent()); },
    }, continuation());
    assert.equal(calls, 2);
    assert.match(result.text, /response\.failed/);
    assert.equal(acquireRequest.diagnostics().activeRequests, 0);
    assert.equal(acquireRequest.diagnostics().responseHistoriesActive, 0);
  } finally {
    clearResponseHistoryForTests();
  }
});

test("the first upstream handshake still rejects headers received after its deadline", async () => {
  let now = 0;
  let calls = 0;
  const result = await invoke({
    now: () => now,
    responsesFn: async (_body, options) => {
      calls += 1;
      options.onUpstreamStart();
      now = 120_001;
      return eventResponse(completedEvent());
    },
  }, { model: "gpt-5.6-sol", input: "hello", stream: true });
  assert.equal(calls, 1);
  assert.equal(result.status, 504);
  assert.doesNotMatch(result.text, /response\.completed/);
});

test("cancelling a retry queued for history admission releases its request and preserves failure diagnostics", async () => {
  clearResponseHistoryForTests();
  let releaseBlocker = () => {};
  try {
    rememberParent();
    const gate = createRequestAdmission({ maxBytes: 131_072 });
    const responseFailures = createResponseFailureDiagnostics();
    let request;
    let acquisitions = 0;
    let calls = 0;
    let queuedAtAbort = 0;
    const result = await invoke({
      responseFailures,
      acquireRequest: async (req, options) => {
        const release = await gate(req, options);
        acquisitions += 1;
        if (acquisitions === 2) {
          const reserve = release.reserveResponseHistory;
          release.reserveResponseHistory = (bytes, reservationOptions) => {
            const pending = reserve(bytes, reservationOptions);
            queuedAtAbort = gate.diagnostics().responseHistoriesQueued;
            queueMicrotask(() => request.emit("aborted"));
            return pending;
          };
        }
        return release;
      },
      responsesFn: async () => {
        calls += 1;
        assert.equal(calls, 1, "cancelled retry must not dispatch upstream");
        return eventResponse(failureEvent(), async () => {
          releaseBlocker = await gate({ headers: { "content-length": "1" } });
          await releaseBlocker.reserveResponseHistory(131_072);
        });
      },
    }, continuation(), (req) => { request = req; });
    assert.equal(acquisitions, 2);
    assert.equal(queuedAtAbort, 1);
    assert.equal(calls, 1);
    assert.match(result.text, /client_aborted/);
    assert.equal(responseFailures.snapshot().recent[0].retry_skipped, "retry_preparation_failed");
    releaseBlocker();
    assert.equal(gate.diagnostics().activeRequests, 0);
    assert.equal(gate.diagnostics().responseHistoriesActive, 0);
    assert.equal(gate.diagnostics().responseHistoriesQueued, 0);
  } finally {
    releaseBlocker();
    clearResponseHistoryForTests();
  }
});

test("the new retry preparation phase remains bounded and releases admission on expiry", async () => {
  clearResponseHistoryForTests();
  try {
    rememberParent();
    const gate = createRequestAdmission({ maxBytes: 131_072 });
    let now = 0;
    let acquisitions = 0;
    let calls = 0;
    const result = await invoke({
      now: () => now,
      acquireRequest: async (req, options) => {
        const release = await gate(req, options);
        acquisitions += 1;
        if (acquisitions === 2) now += 120_001;
        return release;
      },
      responsesFn: async (_body, options) => {
        options.onUpstreamStart();
        calls += 1;
        now = 100_000;
        return eventResponse(failureEvent(), () => { now = 120_001; });
      },
    }, continuation());
    assert.equal(acquisitions, 2);
    assert.equal(calls, 1);
    assert.match(result.text, /responses_prepare_timeout/);
    assert.equal((result.text.match(/event: response\.failed/g) || []).length, 1);
    assert.equal(gate.diagnostics().activeRequests, 0);
    assert.equal(gate.diagnostics().responseHistoriesActive, 0);
  } finally {
    clearResponseHistoryForTests();
  }
});

test("failed stream retry preparation emits only a single terminal response.failed event", async () => {
  clearResponseHistoryForTests();
  try {
    rememberParent();
    let acquisitions = 0;
    const result = await invoke({
      acquireRequest: async () => {
        acquisitions += 1;
        if (acquisitions === 2) {
          const err = new Error("Retry preparation queue saturated");
          err.statusCode = 503;
          throw err;
        }
        const release = () => {};
        release.reserveResponseHistory = async () => () => {};
        return release;
      },
      responsesFn: async () => eventResponse(failureEvent()),
    }, continuation());
    assert.equal(acquisitions, 2);
    assert.equal(result.status, 200);
    assert.equal((result.text.match(/event: response\.failed/g) || []).length, 1);
    const failedPayloads = [...result.text.matchAll(/^data: (.+)$/gm)].map(([, json]) => JSON.parse(json));
    assert.equal(failedPayloads.length, 1);
    assert.equal(failedPayloads[0].type, "response.failed");
    assert.equal(failedPayloads[0].sequence_number, 0);
  } finally {
    clearResponseHistoryForTests();
  }
});

test("failed stream retry preparation flushes buffered valid prefix and original upstream failure", async () => {
  clearResponseHistoryForTests();
  try {
    rememberParent();
    let acquisitions = 0;
    const created = {
      type: "response.created",
      sequence_number: 0,
      response: { id: "resp_retry_failed", object: "response", created_at: 1700000000, model: "gpt-5.6-sol", status: "in_progress", output: [] },
    };
    const failed = { ...failureEvent(), sequence_number: 1 };
    const result = await invoke({
      acquireRequest: async () => {
        acquisitions += 1;
        if (acquisitions === 2) {
          const err = new Error("Retry preparation queue saturated");
          err.statusCode = 503;
          throw err;
        }
        const release = () => {};
        release.reserveResponseHistory = async () => () => {};
        return release;
      },
      responsesFn: async () => new Response(new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setImmediate(resolve));
          controller.enqueue(new TextEncoder().encode(
            `event: ${created.type}\ndata: ${JSON.stringify(created)}\n\n`
            + `event: ${failed.type}\ndata: ${JSON.stringify(failed)}\n\n`,
          ));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } }),
    }, continuation());
    assert.equal(acquisitions, 2);
    assert.equal(result.status, 200);
    assert.equal((result.text.match(/event: response\.failed/g) || []).length, 1);
    const payloads = [...result.text.matchAll(/^data: (.+)$/gm)].map(([, json]) => JSON.parse(json));
    assert.deepEqual(payloads.map((event) => [event.type, event.sequence_number]), [
      ["response.created", 0],
      ["response.failed", 1],
    ]);
    assert.equal(payloads[1].response.id, "resp_retry_failed");
    assert.match(payloads[1].response.error.message, /Encrypted function output content/);
  } finally {
    clearResponseHistoryForTests();
  }
});

test("streaming proxy releases request body once retries close while preserving holdPrelude and rememberResponseHistory", async () => {
  clearResponseHistoryForTests();
  try {
    // 1. Non-retryable stream (no encrypted state): releases body immediately before first output chunk.
    const directContext = prepareResponsesRequest({
      model: "gpt-5.6-sol",
      stream: true,
      instructions: "system prompt payload",
      tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      input: "direct turn input",
    }, { copilotBoundary: false });
    directContext.surface = "responses";
    directContext.inputItems = [...directContext.body.input];
    directContext.historyRouteMetadata = [{ affinity: null }];

    let directController;
    const directStream = new ReadableStream({
      start(controller) { directController = controller; },
    });
    const directChunks = [];
    const directRes = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      write(chunk) { directChunks.push(Buffer.from(chunk)); return true; },
      end(chunk) { if (chunk !== undefined) directChunks.push(Buffer.from(chunk)); this.writableEnded = true; },
    });
    const directPending = proxyCopilotResponses(directContext, {}, directRes, async () => new Response(directStream, {
      headers: { "content-type": "text/event-stream" },
    }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(directContext.body, null, "non-retryable stream must release reqContext.body immediately");
    assert.equal(directContext.historyRouteMetadata, null);
    assert.equal(directContext.inputItems, null);
    assert.ok(Array.isArray(directContext.historyInputItems));

    directController.enqueue(new TextEncoder().encode(
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: "ok" })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_direct_released",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        },
      })}\n\n`,
    ));
    directController.close();
    assert.deepEqual(await directPending, { successful: true, compacted: false });
    const directHistory = materializeResponseHistory("resp_direct_released");
    assert.equal(directHistory.length, 2);
    assert.equal(directHistory[0].content[0].text, "direct turn input");
    assert.equal(directHistory[1].content[0].text, "ok");

    // 2. Retry-eligible stream (encrypted state): holds reqContext.body during prelude, releases upon first output.
    rememberParent();
    const retryableContext = prepareResponsesRequest({
      model: "gpt-5.6-sol",
      stream: true,
      previous_response_id: "resp_retry_parent",
      instructions: "system prompt for encrypted turn",
      tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      input: "encrypted continuation input",
    }, { copilotBoundary: false });
    retryableContext.surface = "responses";

    let retryController;
    const retryStream = new ReadableStream({
      start(controller) { retryController = controller; },
    });
    let firstWriteSeen;
    const firstWrite = new Promise((resolve) => { firstWriteSeen = resolve; });
    const retryRes = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      write() { firstWriteSeen(); return true; },
      end() { this.writableEnded = true; },
    });
    const retryPending = proxyCopilotResponses(retryableContext, {}, retryRes, async () => new Response(retryStream, {
      headers: { "content-type": "text/event-stream" },
    }));
    await new Promise((resolve) => setImmediate(resolve));

    // Prelude-only event keeps holdPrelude active so retry still has reqContext.body.
    retryController.enqueue(new TextEncoder().encode(
      `event: response.created\ndata: ${JSON.stringify({
        type: "response.created",
        sequence_number: 0,
        response: { id: "resp_retryable_released", status: "in_progress", output: [] },
      })}\n\n`,
    ));
    await new Promise((resolve) => setImmediate(resolve));
    assert.notEqual(retryableContext.body, null, "reqContext.body must remain pinned while holdPrelude is active");

    // First output event closes retries and flushes prelude -> reqContext.body must be released mid-stream.
    retryController.enqueue(new TextEncoder().encode(
      `event: response.output_text.delta\ndata: ${JSON.stringify({
        type: "response.output_text.delta",
        sequence_number: 1,
        output_index: 0,
        delta: "hello",
      })}\n\n`,
    ));
    await firstWrite;
    assert.equal(retryableContext.body, null, "reqContext.body must be released once first output closes retries");
    assert.equal(retryableContext.historyRouteMetadata, null);
    assert.equal(retryableContext.inputItems, null);
    assert.ok(Array.isArray(retryableContext.historyInputItems));

    retryController.enqueue(new TextEncoder().encode(
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        sequence_number: 2,
        response: {
          id: "resp_retryable_released",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }],
        },
      })}\n\n`,
    ));
    retryController.close();
    assert.deepEqual(await retryPending, { successful: true, compacted: false });
    const retryHistory = materializeResponseHistory("resp_retryable_released");
    assert.equal(retryHistory.at(-2).content[0].text, "encrypted continuation input");
    assert.equal(retryHistory.at(-1).content[0].text, "hello");
  } finally {
    clearResponseHistoryForTests();
  }
});

test("mid-stream GC collects released request body on both native Responses and Chat fallback streams", () => {
  const proxyUrl = new URL("../src/responses-proxy.mjs", import.meta.url).href;
  const requestUrl = new URL("../src/responses-request.mjs", import.meta.url).href;
  const historyUrl = new URL("../src/response-history.mjs", import.meta.url).href;
  const adapterUrl = new URL("../src/adapter.mjs", import.meta.url).href;
  execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { EventEmitter } from "node:events";
    import { Readable } from "node:stream";
    import { proxyCopilotResponses } from ${JSON.stringify(proxyUrl)};
    import { prepareResponsesRequest } from ${JSON.stringify(requestUrl)};
    import { clearResponseHistoryForTests, materializeResponseHistory } from ${JSON.stringify(historyUrl)};
    import { createAdapterHandler } from ${JSON.stringify(adapterUrl)};

    // Native Responses stream: release encrypted body right after first output while stream stays open.
    clearResponseHistoryForTests();
    let bodyRef, toolsRef, controller, firstWriteSeen;
    const firstWrite = new Promise((resolve) => { firstWriteSeen = resolve; });
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, writableEnded: false, headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      write() { firstWriteSeen(); return true; },
      end() { this.writableEnded = true; },
    });
    const pendingNative = (() => {
      const ctx = prepareResponsesRequest({
        model: "gpt-5.6-sol",
        stream: true,
        instructions: "I".repeat(2 * 1024 * 1024),
        tools: [{ type: "function", name: "big_tool", description: "T".repeat(2 * 1024 * 1024), parameters: { type: "object" } }],
        input: [
          { type: "reasoning", encrypted_content: "opaque", summary: [] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "gc check native" }] },
        ],
      }, { copilotBoundary: false });
      ctx.surface = "responses";
      bodyRef = new WeakRef(ctx.body);
      toolsRef = new WeakRef(ctx.body.tools);
      const stream = new ReadableStream({ start(c) { controller = c; } });
      return proxyCopilotResponses(ctx, {}, res, async () => new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      }));
    })();

    await new Promise((resolve) => setImmediate(resolve));
    controller.enqueue(new TextEncoder().encode(
      "event: response.output_text.delta\\ndata: " + JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: "hi" }) + "\\n\\n",
    ));
    await firstWrite;
    for (let i = 0; i < 30; i++) { await new Promise(setImmediate); global.gc(); }
    assert.equal(bodyRef.deref(), undefined, "native stream retained reqContext.body after first output");
    assert.equal(toolsRef.deref(), undefined, "native stream retained reqContext.body.tools after first output");

    controller.enqueue(new TextEncoder().encode(
      "event: response.completed\\ndata: " + JSON.stringify({
        type: "response.completed",
        response: { id: "resp_gc_native", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }] },
      }) + "\\n\\n",
    ));
    controller.close();
    assert.deepEqual(await pendingNative, { successful: true, compacted: false });
    assert.equal(materializeResponseHistory("resp_gc_native").at(-1).content[0].text, "hi");

    // Chat-fallback Responses stream (with CCUI enabled): release chatReq once upstream headers arrive while SSE stays open.
    clearResponseHistoryForTests();
    let chatController, chatReqRef, chatFirstWriteSeen;
    const chatFirstWrite = new Promise((resolve) => { chatFirstWriteSeen = resolve; });
    const handler = createAdapterHandler({
      dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
      chatCompletionsFn: async (chatReq) => {
        chatReqRef = new WeakRef(chatReq);
        const stream = new ReadableStream({ start(c) { chatController = c; } });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    try {
      const chatRes = Object.assign(new EventEmitter(), {
        destroyed: false, writableEnded: false, headersSent: false, statusCode: 200,
        writeHead(code) { this.statusCode = code; this.headersSent = true; return this; },
        write() { chatFirstWriteSeen(); return true; },
        end() { this.writableEnded = true; },
      });
      const pendingChat = (() => {
        const wire = Buffer.from(JSON.stringify({
          model: "gpt-4o",
          stream: true,
          instructions: "C".repeat(2 * 1024 * 1024),
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "gc check chat " + "U".repeat(2 * 1024 * 1024) }] }],
        }));
        const req = Readable.from([wire]);
        Object.assign(req, {
          method: "POST", url: "/v1/responses",
          headers: { host: "127.0.0.1:2026", "content-type": "application/json", "content-length": String(wire.length), originator: "codex_desktop", session_id: "chat-gc-session" },
          socket: { remoteAddress: "127.0.0.1" },
        });
        return handler(req, chatRes);
      })();

      await chatFirstWrite;
      for (let i = 0; i < 30; i++) { await new Promise(setImmediate); global.gc(); }
      assert.equal(chatReqRef.deref(), undefined, "chat-routed Responses stream retained chatReq while open");

      chatController.enqueue(new TextEncoder().encode(
        "data: " + JSON.stringify({ id: "chatcmpl_gc", model: "gpt-4o", choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] }) + "\\n\\n"
        + "data: " + JSON.stringify({ id: "chatcmpl_gc", model: "gpt-4o", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\\n\\n"
        + "data: [DONE]\\n\\n",
      ));
      chatController.close();
      await pendingChat;
      assert.equal(chatRes.writableEnded, true);
    } finally {
      handler.cleanup?.();
      clearResponseHistoryForTests();
    }
  `], { timeout: 20_000, stdio: "pipe" });
});

function encryptedBody() {
  return {
    model: "gpt-5.6-sol",
    stream: true,
    input: [
      { type: "reasoning", encrypted_content: "opaque-state", summary: [] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ],
  };
}

test("holdPrelude enforces an absolute deadline across repeated SSE keepalives and non-output lifecycle events", async () => {
  const encoder = new TextEncoder();
  const cases = [
    { name: "keepalive comments with signal-aware stream", frame: ": ping\n\n", wireSignal: true },
    { name: "keepalive comments with signal-ignoring stream", frame: ": ping\n\n", wireSignal: false },
    {
      name: "response.in_progress lifecycle events",
      frame: `event: response.in_progress\ndata: ${JSON.stringify({
        type: "response.in_progress",
        response: { id: "resp_prelude_stall", status: "in_progress", output: [] },
      })}\n\n`,
      wireSignal: false,
    },
  ];
  for (const item of cases) {
    let timer = null;
    let guard = null;
    let chunksSent = 0;
    let cancelled = false;
    let aborted = false;
    let upstreamBody = null;
    const startedAt = Date.now();
    try {
      const pending = invoke({
        streamIdleTimeoutMs: 120,
        responsesFn: async (_body, { signal }) => {
          const stream = new ReadableStream({
            start(controller) {
              const send = () => {
                chunksSent += 1;
                try { controller.enqueue(encoder.encode(item.frame)); } catch {}
              };
              send();
              timer = setInterval(send, 25);
              if (item.wireSignal) {
                signal.addEventListener("abort", () => {
                  aborted = true;
                  clearInterval(timer);
                  timer = null;
                  try { controller.error(new DOMException("This operation was aborted", "AbortError")); } catch {}
                }, { once: true });
              }
            },
            cancel() {
              cancelled = true;
              clearInterval(timer);
              timer = null;
            },
          });
          upstreamBody = stream;
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      }, encryptedBody());
      const result = await Promise.race([
        pending,
        new Promise((_, reject) => {
          guard = setTimeout(() => reject(new Error(`${item.name} hung past prelude deadline`)), 1500);
        }),
      ]);
      const elapsedMs = Date.now() - startedAt;
      assert.equal(result.status, 200, item.name);
      assert.match(result.text, /event: response\.failed/, item.name);
      assert.match(result.text, /stream_idle_timeout/, item.name);
      assert.ok(chunksSent >= 2, `${item.name} expected >=2 prelude chunks before timeout, got ${chunksSent}`);
      assert.ok(elapsedMs < 1000, `${item.name} took too long (${elapsedMs}ms)`);
      assert.equal(upstreamBody.locked, false, `${item.name} must release reader lock`);
      if (item.wireSignal) assert.equal(aborted, true, item.name);
      else assert.equal(cancelled, true, `${item.name} must cancel upstream stream`);
    } finally {
      clearInterval(timer);
      clearTimeout(guard);
    }
  }
});

for (const outputType of ["response.output_text.delta", "response.reasoning_summary_text.delta"]) {
  test(`semantic output (${outputType}) before prelude deadline resumes rolling streamIdleTimeoutMs`, async () => {
    const encoder = new TextEncoder();
    const timers = [];
    try {
      const result = await invoke({
        streamIdleTimeoutMs: 150,
        responsesFn: async (_body, { signal }) => {
          const stream = new ReadableStream({
            start(controller) {
              const schedule = (delayMs, payload) => {
                const handle = setTimeout(() => {
                  try {
                    if (payload === null) controller.close();
                    else controller.enqueue(encoder.encode(payload));
                  } catch {}
                }, delayMs);
                timers.push(handle);
              };
              const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
              schedule(15, ": ping\n\n");
              schedule(35, sse({
                type: "response.created",
                sequence_number: 0,
                response: { id: "resp_prelude_output", status: "in_progress", output: [] },
              }));
              schedule(55, sse({ type: outputType, sequence_number: 1, output_index: 0, delta: "part-1" }));
              schedule(125, sse({ type: outputType, sequence_number: 2, output_index: 0, delta: "part-2" }));
              schedule(195, sse({ type: outputType, sequence_number: 3, output_index: 0, delta: "part-3" }));
              schedule(250, sse({
                type: "response.completed",
                sequence_number: 4,
                response: { id: "resp_prelude_output", status: "completed", output: [] },
              }));
              schedule(255, null);
              signal.addEventListener("abort", () => {
                for (const handle of timers) clearTimeout(handle);
                try { controller.error(new DOMException("This operation was aborted", "AbortError")); } catch {}
              }, { once: true });
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      }, encryptedBody());
      assert.equal(result.status, 200);
      assert.match(result.text, /part-1/);
      assert.match(result.text, /part-3/);
      assert.match(result.text, /response\.completed/);
      assert.doesNotMatch(result.text, /stream_idle_timeout|response\.failed/);
    } finally {
      for (const handle of timers) clearTimeout(handle);
    }
  });
}

test("prelude byte-limit flush before deadline releases holdPrelude and resumes rolling streamIdleTimeoutMs", async () => {
  const encoder = new TextEncoder();
  const timers = [];
  const bigComment = `: ${"k".repeat(70 * 1024)}\n\n`;
  try {
    const result = await invoke({
      streamIdleTimeoutMs: 150,
      responsesFn: async (_body, { signal }) => {
        const stream = new ReadableStream({
          start(controller) {
            const schedule = (delayMs, payload) => {
              const handle = setTimeout(() => {
                try {
                  if (payload === null) controller.close();
                  else controller.enqueue(encoder.encode(payload));
                } catch {}
              }, delayMs);
              timers.push(handle);
            };
            // Exceed 256 KiB prelude cap within 20ms so holdPrelude flips to false.
            schedule(15, bigComment.repeat(4));
            schedule(90, ": still-alive-1\n\n");
            schedule(165, ": still-alive-2\n\n");
            schedule(230, `event: response.completed\ndata: ${JSON.stringify(completedEvent())}\n\n`);
            schedule(235, null);
            signal.addEventListener("abort", () => {
              for (const handle of timers) clearTimeout(handle);
              try { controller.error(new DOMException("This operation was aborted", "AbortError")); } catch {}
            }, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    }, encryptedBody());
    assert.equal(result.status, 200);
    assert.match(result.text, /response\.completed/);
    assert.doesNotMatch(result.text, /stream_idle_timeout|response\.failed/);
  } finally {
    for (const handle of timers) clearTimeout(handle);
  }
});

test("non-retryable stream (holdPrelude false) preserves normal rolling per-chunk streamIdleTimeoutMs", async () => {
  const encoder = new TextEncoder();
  const timers = [];
  try {
    const result = await invoke({
      streamIdleTimeoutMs: 150,
      responsesFn: async (_body, { signal }) => {
        const stream = new ReadableStream({
          start(controller) {
            const schedule = (delayMs, payload) => {
              const handle = setTimeout(() => {
                try {
                  if (payload === null) controller.close();
                  else controller.enqueue(encoder.encode(payload));
                } catch {}
              }, delayMs);
              timers.push(handle);
            };
            const inProgress = `event: response.in_progress\ndata: ${JSON.stringify({
              type: "response.in_progress",
              response: { id: "resp_direct_rolling", status: "in_progress", output: [] },
            })}\n\n`;
            schedule(55, ": ping\n\n");
            schedule(115, inProgress);
            schedule(175, ": ping\n\n");
            schedule(235, `event: response.completed\ndata: ${JSON.stringify(completedEvent())}\n\n`);
            schedule(240, null);
            signal.addEventListener("abort", () => {
              for (const handle of timers) clearTimeout(handle);
              try { controller.error(new DOMException("This operation was aborted", "AbortError")); } catch {}
            }, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    }, { model: "gpt-5.6-sol", stream: true, input: "hello" });
    assert.equal(result.status, 200);
    assert.match(result.text, /response\.completed/);
    assert.doesNotMatch(result.text, /stream_idle_timeout|response\.failed/);
  } finally {
    for (const handle of timers) clearTimeout(handle);
  }
});

test("stream retry computes a fresh prelude deadline, expired prelude aborts immediately, and disabled timeouts remain no-ops", async () => {
  const encoder = new TextEncoder();
  let clock = 1000;
  const timeoutCalls = [];
  const req = new EventEmitter();
  const chunks = [];
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead() { this.headersSent = true; return this; },
    write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
    end(chunk) { if (chunk !== undefined) chunks.push(Buffer.from(chunk)); this.writableEnded = true; },
  });
  const baseAbort = createRequestAbort(req, res);
  const abort = {
    ...baseAbort,
    get reason() { return baseAbort.reason; },
    setTimeout(ms, reason) {
      timeoutCalls.push({ clock, ms, reason });
      baseAbort.setTimeout(ms, reason);
    },
  };
  let attempt = 0;
  const reqContext = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
  reqContext.surface = "responses";
  try {
    const result = await proxyCopilotResponses(reqContext, req, res, async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(new ReadableStream({
          async start(controller) {
            await new Promise((resolve) => setImmediate(resolve));
            clock = 4500;
            controller.enqueue(encoder.encode(": ping-1\n\n"));
            await new Promise((resolve) => setImmediate(resolve));
            clock = 4600;
            controller.enqueue(encoder.encode(`event: response.failed\ndata: ${JSON.stringify(failureEvent())}\n\n`));
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      clock = 4700;
      return new Response(new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setImmediate(resolve));
          // Past attempt 1's 6000 deadline, but within attempt 2's fresh 9700 deadline.
          clock = 6200;
          controller.enqueue(encoder.encode(": ping-2\n\n"));
          await new Promise((resolve) => setImmediate(resolve));
          clock = 7000;
          controller.enqueue(encoder.encode(
            `event: response.output_text.delta\ndata: ${JSON.stringify({
              type: "response.output_text.delta",
              sequence_number: 1,
              output_index: 0,
              delta: "recovered",
            })}\n\n`,
          ));
          await new Promise((resolve) => setImmediate(resolve));
          clock = 15000;
          controller.enqueue(encoder.encode(`event: response.completed\ndata: ${JSON.stringify(completedEvent())}\n\n`));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }, {
      abort,
      signal: abort.signal,
      streamIdleTimeoutMs: 5000,
      now: () => clock,
      compatibility: {
        hasRetry: (_status, _text, used) => !used.has("test-keep-encrypted"),
        selectRetry: async (ctx, _status, _text, used) => {
          used.add("test-keep-encrypted");
          return {
            reqContext: { ...ctx, body: structuredClone(ctx.body) },
            policyId: "test-keep-encrypted",
            warning: "synthetic retry retaining encrypted state",
            usedPolicies: used,
          };
        },
      },
    });
    assert.deepEqual(result, { successful: true, compacted: false });
    assert.equal(attempt, 2);
    assert.match(Buffer.concat(chunks).toString("utf8"), /recovered/);
    assert.deepEqual(timeoutCalls, [
      { clock: 1000, ms: 5000, reason: "stream_idle_timeout" },
      { clock: 4500, ms: 1500, reason: "stream_idle_timeout" },
      { clock: 4700, ms: 5000, reason: "stream_idle_timeout" },
      { clock: 6200, ms: 3500, reason: "stream_idle_timeout" },
      { clock: 7000, ms: 5000, reason: "stream_idle_timeout" },
      { clock: 15000, ms: 5000, reason: "stream_idle_timeout" },
    ]);
  } finally {
    baseAbort.cleanup();
  }

  // Immediate synchronous abort when now() >= preludeDeadline while still in holdPrelude.
  {
    let expiredClock = 0;
    let cancelled = false;
    const expiredChunks = [];
    const expiredReq = new EventEmitter();
    const expiredRes = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      write(chunk) { expiredChunks.push(Buffer.from(chunk)); return true; },
      end(chunk) { if (chunk !== undefined) expiredChunks.push(Buffer.from(chunk)); this.writableEnded = true; },
    });
    const expiredAbort = createRequestAbort(expiredReq, expiredRes);
    const expiredCtx = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
    expiredCtx.surface = "responses";
    let bodyStream;
    try {
      const outcome = await proxyCopilotResponses(expiredCtx, expiredReq, expiredRes, async () => {
        bodyStream = new ReadableStream({
          async start(controller) {
            await new Promise((resolve) => setImmediate(resolve));
            expiredClock = 5000;
            controller.enqueue(encoder.encode(": ping-at-deadline\n\n"));
          },
          cancel() { cancelled = true; },
        });
        return new Response(bodyStream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }, {
        abort: expiredAbort,
        signal: expiredAbort.signal,
        streamIdleTimeoutMs: 5000,
        now: () => expiredClock,
      });
      assert.deepEqual(outcome, { successful: false, compacted: false });
      assert.equal(expiredAbort.reason, "stream_idle_timeout");
      assert.equal(cancelled, true);
      assert.equal(bodyStream.locked, false);
      assert.match(Buffer.concat(expiredChunks).toString("utf8"), /stream_idle_timeout/);
    } finally {
      expiredAbort.cleanup();
    }
  }

  // Disabled or non-finite streamIdleTimeoutMs preserves disabled-timeout behavior.
  for (const disabledValue of [0, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    let disabledClock = 0;
    const disabledCalls = [];
    const disabledReq = new EventEmitter();
    const disabledRes = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      write() { return true; },
      end() { this.writableEnded = true; },
    });
    const disabledAbort = createRequestAbort(disabledReq, disabledRes);
    const wrappedAbort = {
      ...disabledAbort,
      get reason() { return disabledAbort.reason; },
      setTimeout(ms, reason) {
        disabledCalls.push({ ms, reason });
        disabledAbort.setTimeout(ms, reason);
      },
    };
    const ctx = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
    ctx.surface = "responses";
    try {
      const outcome = await proxyCopilotResponses(ctx, disabledReq, disabledRes, async () => new Response(new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setImmediate(resolve));
          disabledClock = 10_000_000;
          controller.enqueue(encoder.encode(": ping\n\n"));
          await new Promise((resolve) => setImmediate(resolve));
          controller.enqueue(encoder.encode(`event: response.completed\ndata: ${JSON.stringify(completedEvent())}\n\n`));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }), {
        abort: wrappedAbort,
        signal: wrappedAbort.signal,
        streamIdleTimeoutMs: disabledValue,
        now: () => disabledClock,
      });
      assert.deepEqual(outcome, { successful: true, compacted: false }, `disabledValue=${String(disabledValue)}`);
      assert.deepEqual(disabledCalls, [{ ms: 0, reason: "stream_idle_timeout" }], `disabledValue=${String(disabledValue)}`);
    } finally {
      disabledAbort.cleanup();
    }
  }
});

test("proxyCopilotResponses rejects late first semantic output, late terminal frames, and mid-chunk deadline expiry during holdPrelude", async () => {
  const encoder = new TextEncoder();

  const makeMockRes = (chunks) => Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead() { this.headersSent = true; return this; },
    write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
    end(chunk) { if (chunk !== undefined) chunks.push(Buffer.from(chunk)); this.writableEnded = true; },
  });

  // 1. Late first semantic output arriving after preludeDeadline must abort with stream_idle_timeout.
  {
    let clock = 0;
    let cancelled = false;
    const chunks = [];
    const req = new EventEmitter();
    const res = makeMockRes(chunks);
    const abort = createRequestAbort(req, res);
    const ctx = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
    ctx.surface = "responses";
    let bodyStream;
    try {
      const outcome = await proxyCopilotResponses(ctx, req, res, async () => {
        bodyStream = new ReadableStream({
          async start(controller) {
            await new Promise((resolve) => setImmediate(resolve));
            clock = 5001;
            controller.enqueue(encoder.encode(
              `event: response.output_text.delta\ndata: ${JSON.stringify({
                type: "response.output_text.delta",
                sequence_number: 1,
                output_index: 0,
                delta: "late-semantic-output",
              })}\n\n`,
            ));
          },
          cancel() { cancelled = true; },
        });
        return new Response(bodyStream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }, {
        abort,
        signal: abort.signal,
        streamIdleTimeoutMs: 5000,
        now: () => clock,
      });
      const output = Buffer.concat(chunks).toString("utf8");
      assert.deepEqual(outcome, { successful: false, compacted: false });
      assert.equal(abort.reason, "stream_idle_timeout");
      assert.equal(cancelled, true);
      assert.equal(bodyStream.locked, false);
      assert.match(output, /stream_idle_timeout/);
      assert.doesNotMatch(output, /late-semantic-output/);
    } finally {
      abort.cleanup();
    }
  }

  // 2. Late first terminal frame (response.completed) arriving after preludeDeadline must abort, not return successful.
  {
    let clock = 0;
    let cancelled = false;
    const chunks = [];
    const req = new EventEmitter();
    const res = makeMockRes(chunks);
    const abort = createRequestAbort(req, res);
    const ctx = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
    ctx.surface = "responses";
    let bodyStream;
    try {
      const outcome = await proxyCopilotResponses(ctx, req, res, async () => {
        bodyStream = new ReadableStream({
          async start(controller) {
            await new Promise((resolve) => setImmediate(resolve));
            clock = 5001;
            controller.enqueue(encoder.encode(`event: response.completed\ndata: ${JSON.stringify(completedEvent())}\n\n`));
          },
          cancel() { cancelled = true; },
        });
        return new Response(bodyStream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }, {
        abort,
        signal: abort.signal,
        streamIdleTimeoutMs: 5000,
        now: () => clock,
      });
      const output = Buffer.concat(chunks).toString("utf8");
      assert.deepEqual(outcome, { successful: false, compacted: false });
      assert.equal(abort.reason, "stream_idle_timeout");
      assert.equal(cancelled, true);
      assert.equal(bodyStream.locked, false);
      assert.match(output, /stream_idle_timeout/);
      assert.doesNotMatch(output, /response\.completed/);
    } finally {
      abort.cleanup();
    }
  }

  // 3. Buffered terminal frame flushed on EOF (done: true) after preludeDeadline must abort before transformer.finish().
  {
    let clock = 0;
    const chunks = [];
    const req = new EventEmitter();
    const res = makeMockRes(chunks);
    const abort = createRequestAbort(req, res);
    const ctx = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
    ctx.surface = "responses";
    try {
      const outcome = await proxyCopilotResponses(ctx, req, res, async () => new Response(new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setImmediate(resolve));
          clock = 4000;
          // Omit trailing blank line so response.completed remains buffered until EOF.
          controller.enqueue(encoder.encode(`event: response.completed\ndata: ${JSON.stringify(completedEvent())}`));
          await new Promise((resolve) => setImmediate(resolve));
          clock = 5001;
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }), {
        abort,
        signal: abort.signal,
        streamIdleTimeoutMs: 5000,
        now: () => clock,
      });
      const output = Buffer.concat(chunks).toString("utf8");
      assert.deepEqual(outcome, { successful: false, compacted: false });
      assert.equal(abort.reason, "stream_idle_timeout");
      assert.match(output, /stream_idle_timeout/);
      assert.doesNotMatch(output, /response\.completed/);
    } finally {
      abort.cleanup();
    }
  }

  // 4. Multi-slice chunk (> 64 KiB) whose clock crosses preludeDeadline between slice 1 and slice 2 must abort before slice 2.
  {
    let nowCalls = 0;
    const chunks = [];
    const req = new EventEmitter();
    const res = makeMockRes(chunks);
    const abort = createRequestAbort(req, res);
    const ctx = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
    ctx.surface = "responses";
    // Build a > 64 KiB chunk: first 64 KiB is SSE comment padding, second slice holds semantic output + terminal event.
    const commentPad = `:${"p".repeat(65 * 1024)}\n\n`;
    const lateTail =
      `event: response.output_text.delta\ndata: ${JSON.stringify({
        type: "response.output_text.delta",
        sequence_number: 1,
        output_index: 0,
        delta: "late-second-slice",
      })}\n\n` +
      `event: response.completed\ndata: ${JSON.stringify(completedEvent())}\n\n`;
    try {
      const outcome = await proxyCopilotResponses(ctx, req, res, async () => new Response(new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setImmediate(resolve));
          controller.enqueue(encoder.encode(commentPad + lateTail));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }), {
        abort,
        signal: abort.signal,
        streamIdleTimeoutMs: 5000,
        // Calls: 1 = preludeDeadline init (0), 2 = pre-chunk (4900), 3 = slice 1 pre-push (4900),
        // 4 = slice 1 post-push (4900), 5+ = slice 2 pre-push (5001 >= 5000).
        now: () => {
          nowCalls += 1;
          if (nowCalls === 1) return 0;
          if (nowCalls <= 4) return 4900;
          return 5001;
        },
      });
      const output = Buffer.concat(chunks).toString("utf8");
      assert.deepEqual(outcome, { successful: false, compacted: false });
      assert.equal(abort.reason, "stream_idle_timeout");
      assert.match(output, /stream_idle_timeout/);
      assert.doesNotMatch(output, /late-second-slice/);
      assert.doesNotMatch(output, /response\.completed/);
    } finally {
      abort.cleanup();
    }
  }
});

test("CCUI panel finishes as interrupted when response.completed is parsed but never delivered, and complete/live only when delivered", async () => {
  const encoder = new TextEncoder();
  const makeMockRes = (chunks, { failWrite = false } = {}) => Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead() { this.headersSent = true; return this; },
    write(chunk) {
      if (failWrite) {
        this.destroyed = true;
        queueMicrotask(() => this.emit("close"));
        return false;
      }
      chunks.push(Buffer.from(chunk));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined && !failWrite) chunks.push(Buffer.from(chunk));
      this.writableEnded = true;
    },
  });
  const makeCcuiRecorder = () => {
    const finishes = [];
    return {
      finishes,
      projection: () => ({
        event(_type, event) { return event; },
        finish(status, continuation) { finishes.push({ status, continuation }); },
      }),
    };
  };

  // 1. response.completed parsed in transformer.push, then preludeDeadline expires before forwardFrame:
  // client receives response.failed (stream_idle_timeout) and CCUI must finish as "interrupted", not "complete".
  {
    let nowCalls = 0;
    const chunks = [];
    const req = new EventEmitter();
    const res = makeMockRes(chunks);
    const abort = createRequestAbort(req, res);
    const ccui = makeCcuiRecorder();
    const ctx = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
    ctx.surface = "responses";
    const completedSse = `event: response.completed\ndata: ${JSON.stringify(completedEvent())}\n\n`;
    try {
      const outcome = await proxyCopilotResponses(ctx, req, res, async () => new Response(new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setImmediate(resolve));
          controller.enqueue(encoder.encode(completedSse));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }), {
        abort,
        signal: abort.signal,
        streamIdleTimeoutMs: 5000,
        ccuiProjection: ccui.projection,
        // Calls: 1 = preludeDeadline init (0), 2 = pre-chunk (4900), 3 = pre-push (4900), 4+ = post-push (5001 >= 5000).
        now: () => {
          nowCalls += 1;
          return nowCalls === 1 ? 0 : nowCalls <= 3 ? 4900 : 5001;
        },
      });
      const output = Buffer.concat(chunks).toString("utf8");
      assert.deepEqual(outcome, { successful: false, compacted: false });
      assert.equal(abort.reason, "stream_idle_timeout");
      assert.match(output, /event: response\.failed/);
      assert.match(output, /stream_idle_timeout/);
      assert.doesNotMatch(output, /event: response\.completed/);
      assert.deepEqual(ccui.finishes, [{ status: "interrupted", continuation: null }]);
    } finally {
      abort.cleanup();
    }
  }

  // 2. response.completed parsed in transformer.finish() on EOF (no trailing blank line), then preludeDeadline expires before forwardFrame.
  {
    let nowCalls = 0;
    const chunks = [];
    const req = new EventEmitter();
    const res = makeMockRes(chunks);
    const abort = createRequestAbort(req, res);
    const ccui = makeCcuiRecorder();
    const ctx = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
    ctx.surface = "responses";
    const eofCompletedSse = `event: response.completed\ndata: ${JSON.stringify(completedEvent())}`;
    try {
      const outcome = await proxyCopilotResponses(ctx, req, res, async () => new Response(new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setImmediate(resolve));
          controller.enqueue(encoder.encode(eofCompletedSse));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }), {
        abort,
        signal: abort.signal,
        streamIdleTimeoutMs: 5000,
        ccuiProjection: ccui.projection,
        // Calls: 1 = init (0), 2..5 = first chunk + updatePreludeTimeout (4900), 6 = EOF pre-finish (4900), 7+ = EOF post-finish (5001).
        now: () => {
          nowCalls += 1;
          return nowCalls === 1 ? 0 : nowCalls <= 6 ? 4900 : 5001;
        },
      });
      const output = Buffer.concat(chunks).toString("utf8");
      assert.deepEqual(outcome, { successful: false, compacted: false });
      assert.equal(abort.reason, "stream_idle_timeout");
      assert.match(output, /event: response\.failed/);
      assert.doesNotMatch(output, /event: response\.completed/);
      assert.deepEqual(ccui.finishes, [{ status: "interrupted", continuation: null }]);
    } finally {
      abort.cleanup();
    }
  }

  // 3. response.completed parsed but client write fails before delivery -> CCUI must finish as "interrupted".
  {
    const chunks = [];
    const req = new EventEmitter();
    const res = makeMockRes(chunks, { failWrite: true });
    const abort = createRequestAbort(req, res);
    const ccui = makeCcuiRecorder();
    const ctx = prepareResponsesRequest({ model: "gpt-5.6-sol", stream: true, input: "hello" }, { copilotBoundary: false });
    ctx.surface = "responses";
    const completedSse = `event: response.completed\ndata: ${JSON.stringify(completedEvent())}\n\n`;
    try {
      const outcome = await proxyCopilotResponses(ctx, req, res, async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(completedSse));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }), {
        abort,
        signal: abort.signal,
        streamIdleTimeoutMs: 5000,
        ccuiProjection: ccui.projection,
      });
      assert.deepEqual(outcome, { successful: false, compacted: false });
      assert.deepEqual(ccui.finishes, [{ status: "interrupted", continuation: null }]);
    } finally {
      abort.cleanup();
    }
  }

  // 4. Normally delivered response.completed (both plain and client tool-call continuation) still finishes CCUI as "complete" / "live".
  for (const variant of [
    {
      name: "plain completed",
      event: completedEvent(),
      expectedStatus: "complete",
      expectContinuation: false,
    },
    {
      name: "completed with pending client tool call",
      event: {
        type: "response.completed",
        response: {
          id: "resp_tool_live",
          status: "completed",
          output: [{ type: "function_call", call_id: "call_ccui_1", name: "read", arguments: "{}" }],
        },
      },
      expectedStatus: "live",
      expectContinuation: true,
    },
  ]) {
    const chunks = [];
    const req = new EventEmitter();
    const res = makeMockRes(chunks);
    const abort = createRequestAbort(req, res);
    const ccui = makeCcuiRecorder();
    const ctx = prepareResponsesRequest(encryptedBody(), { copilotBoundary: false });
    ctx.surface = "responses";
    const completedSse = `event: response.completed\ndata: ${JSON.stringify(variant.event)}\n\n`;
    try {
      const outcome = await proxyCopilotResponses(ctx, req, res, async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(completedSse));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }), {
        abort,
        signal: abort.signal,
        streamIdleTimeoutMs: 5000,
        ccuiProjection: ccui.projection,
      });
      const output = Buffer.concat(chunks).toString("utf8");
      assert.deepEqual(outcome, { successful: true, compacted: false }, variant.name);
      assert.match(output, /event: response\.completed/, variant.name);
      assert.equal(ccui.finishes.length, 1, variant.name);
      assert.equal(ccui.finishes[0].status, variant.expectedStatus, variant.name);
      if (variant.expectContinuation) {
        assert.equal(ccui.finishes[0].continuation?.responseId, "resp_tool_live", variant.name);
        assert.deepEqual([...ccui.finishes[0].continuation.pendingCallIds], ["call_ccui_1"], variant.name);
      } else {
        assert.equal(ccui.finishes[0].continuation, null, variant.name);
      }
    } finally {
      abort.cleanup();
    }
  }
});

test("non-delta output_text/refusal/content_part/output_item done events commit output without reclassifying timing sources", async () => {
  const outputTextDone = { type: "response.output_text.done", sequence_number: 1, item_id: "msg_1", output_index: 0, content_index: 0, text: "committed text" };
  const refusalDone = { type: "response.refusal.done", sequence_number: 1, item_id: "msg_refusal_1", output_index: 0, content_index: 0, refusal: "cannot comply" };
  const contentPartDone = {
    type: "response.content_part.done", sequence_number: 1, item_id: "msg_1", output_index: 0, content_index: 0,
    part: { type: "output_text", text: "committed part", annotations: [] },
  };
  const refusalContentPartDone = {
    type: "response.content_part.done", sequence_number: 1, item_id: "msg_refusal_2", output_index: 0, content_index: 0,
    part: { type: "refusal", refusal: "refused part" },
  };
  const outputItemDone = {
    type: "response.output_item.done", sequence_number: 1, output_index: 0,
    item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "committed item", annotations: [] }] },
  };
  const refusalOutputItemDone = {
    type: "response.output_item.done", sequence_number: 1, output_index: 0,
    item: { id: "msg_refusal_3", type: "message", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "refused item" }] },
  };
  const nonEmptyDoneEvents = [
    { label: "output_text.done", event: outputTextDone },
    { label: "refusal.done", event: refusalDone },
    { label: "content_part.done (output_text)", event: contentPartDone },
    { label: "content_part.done (refusal)", event: refusalContentPartDone },
    { label: "output_item.done (output_text)", event: outputItemDone },
    { label: "output_item.done (refusal)", event: refusalOutputItemDone },
  ];

  // Output commitment matches non-empty done snapshots, while timing classification stays untouched (never "delta").
  for (const { label, event } of nonEmptyDoneEvents) {
    assert.equal(isResponsesOutputCommitment(event), true, label);
    assert.equal(isResponsesOutputEvent(event), false, label);
    assert.notEqual(responsesTimingSource(event), "delta", label);
  }
  assert.equal(isResponsesOutputCommitment({ refusal: "via eventType" }, "response.refusal.done"), true);
  assert.equal(isResponsesOutputCommitment({
    type: "response.output_item.done",
    item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "" }, { type: "refusal", refusal: "mixed refusal" }] },
  }), true);
  assert.equal(isResponsesOutputCommitment({ type: "response.refusal.delta", delta: "cannot" }), true);
  assert.equal(isResponsesOutputEvent({ type: "response.refusal.delta", delta: "cannot" }), true);
  assert.equal(responsesTimingSource({ type: "response.refusal.delta", delta: "cannot" }), "delta");
  assert.equal(responsesTimingSource(outputTextDone), null);
  assert.equal(responsesTimingSource(refusalDone), null);
  assert.equal(responsesTimingSource(contentPartDone), "snapshot");
  assert.equal(responsesTimingSource(refusalContentPartDone), "snapshot");
  assert.equal(responsesTimingSource(outputItemDone), "snapshot");
  assert.equal(responsesTimingSource(refusalOutputItemDone), "snapshot");

  // Empty done snapshots and non-assistant / non-message-content items do not commit output.
  for (const event of [
    { type: "response.output_text.done", text: "" },
    { type: "response.refusal.done", refusal: "" },
    { type: "response.refusal.done", text: "wrong field" },
    { type: "response.content_part.done", part: { type: "output_text", text: "" } },
    { type: "response.content_part.done", part: { type: "refusal", refusal: "" } },
    { type: "response.content_part.done", part: { type: "refusal", text: "wrong field" } },
    { type: "response.content_part.done", part: { type: "input_text", text: "not output" } },
    { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] } },
    { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "" }] } },
    { type: "response.output_item.done", item: { type: "message", role: "user", content: [{ type: "output_text", text: "user text" }] } },
    { type: "response.output_item.done", item: { type: "message", role: "user", content: [{ type: "refusal", refusal: "user refusal" }] } },
    { type: "response.output_item.done", item: { type: "function_call", arguments: "{}" } },
  ]) {
    assert.equal(isResponsesOutputCommitment(event), false, JSON.stringify(event));
  }
  assert.equal(responsesTimingSource({ type: "response.refusal.done", refusal: "" }), null);
  assert.equal(responsesTimingSource({ type: "response.content_part.done", part: { type: "refusal", refusal: "" } }), null);
  assert.equal(responsesTimingSource({ type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "" }] } }), null);

  const sseStream = events => new Response(new ReadableStream({
    async start(controller) {
      await new Promise(resolve => setImmediate(resolve));
      const encoder = new TextEncoder();
      for (const event of events) {
        controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });

  const created = {
    type: "response.created",
    sequence_number: 0,
    response: { id: "resp_retry_done", status: "in_progress", output: [] },
  };

  // Non-empty done events disable pre-output retry on subsequent retryable response.failed.
  for (const { label, event: doneEvent } of nonEmptyDoneEvents) {
    clearResponseHistoryForTests();
    try {
      rememberParent();
      const responseFailures = createResponseFailureDiagnostics();
      let calls = 0;
      const result = await invoke({
        responseFailures,
        responsesFn: async () => {
          calls += 1;
          return sseStream([created, doneEvent, { ...failureEvent(), sequence_number: 2 }]);
        },
      }, continuation());
      assert.equal(calls, 1, `${label} must block retry`);
      assert.equal(result.status, 200, label);
      assert.match(result.text, /event: response\.failed/, label);
      const payloads = [...result.text.matchAll(/^data: (.+)$/gm)].map(([, json]) => JSON.parse(json));
      assert.deepEqual(payloads.map(event => event.type), ["response.created", doneEvent.type, "response.failed"], label);
      assert.deepEqual(payloads[1], doneEvent, label);
      assert.equal(payloads[2].response.id, "resp_retry_failed", label);
      assert.match(payloads[2].response.error.message, /Encrypted function output content/, label);
      assert.equal(responseFailures.snapshot().recent[0].retry_skipped, "output_started", label);
    } finally {
      clearResponseHistoryForTests();
    }
  }

  // Empty done events and plain response.created keep pre-output retry working cleanly.
  for (const { label, event: preludeEvent } of [
    { label: "empty output_text.done", event: { type: "response.output_text.done", sequence_number: 1, item_id: "msg_empty", output_index: 0, content_index: 0, text: "" } },
    { label: "empty refusal.done", event: { type: "response.refusal.done", sequence_number: 1, item_id: "msg_empty_refusal", output_index: 0, content_index: 0, refusal: "" } },
    { label: "empty content_part.done (output_text)", event: { type: "response.content_part.done", sequence_number: 1, item_id: "msg_empty", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } } },
    { label: "empty content_part.done (refusal)", event: { type: "response.content_part.done", sequence_number: 1, item_id: "msg_empty_refusal", output_index: 0, content_index: 0, part: { type: "refusal", refusal: "" } } },
    { label: "empty output_item.done (output_text)", event: { type: "response.output_item.done", sequence_number: 1, output_index: 0, item: { id: "msg_empty", type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] } } },
    { label: "empty output_item.done (refusal)", event: { type: "response.output_item.done", sequence_number: 1, output_index: 0, item: { id: "msg_empty_refusal", type: "message", role: "assistant", content: [{ type: "refusal", refusal: "" }] } } },
    { label: "created-only", event: null },
  ]) {
    clearResponseHistoryForTests();
    try {
      rememberParent();
      let calls = 0;
      const result = await invoke({
        responsesFn: async () => {
          calls += 1;
          if (calls === 1) {
            const firstAttempt = preludeEvent
              ? [created, preludeEvent, { ...failureEvent(), sequence_number: 2 }]
              : [created, { ...failureEvent(), sequence_number: 1 }];
            return sseStream(firstAttempt);
          }
          return sseStream([completedEvent()]);
        },
      }, continuation());
      assert.equal(calls, 2, label);
      assert.equal(result.status, 200, label);
      assert.match(result.text, /resp_retry_completed/, label);
      assert.doesNotMatch(result.text, /response\.failed|msg_empty|msg_empty_refusal/, label);
    } finally {
      clearResponseHistoryForTests();
    }
  }
});

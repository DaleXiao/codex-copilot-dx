import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import {
  clearResponseHistoryForTests,
  createAdapterHandler,
  createRequestAdmission,
  prepareResponsesRequest,
  rememberResponseHistory,
} from "../src/adapter.mjs";
import { materializeResponseHistory } from "../src/response-history.mjs";
import { proxyCopilotResponses } from "../src/responses-proxy.mjs";
import { createResponseFailureDiagnostics } from "../src/response-failures.mjs";
import { createSourceAdmission } from "../src/source-admission.mjs";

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
        return calls === 1
          ? eventResponse(failureEvent(), () => { now = 120_001; })
          : eventResponse(completedEvent());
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

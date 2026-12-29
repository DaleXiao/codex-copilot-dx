import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createContextCompactionService } from "../src/context-compaction.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { proxyCopilotResponses } from "../src/responses-proxy.mjs";
import {
  normalizeResponsesContextOverflowError,
  normalizeResponsesUpstreamErrorBody,
} from "../src/responses-errors.mjs";
import { invokeAdapter, invokeAdapterRequest } from "../test-support/adapter.mjs";

function responsesSse(...events) {
  return new Response(events.map((event) => (
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
  )).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "X-Request-Id": "upstream-sse-req" },
  });
}

function invokeHandler(handler, method, url, body) {
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = Readable.from(bytes ? [bytes] : []);
  Object.assign(req, {
    method,
    url,
    headers: {
      host: "127.0.0.1:2026",
      "content-type": "application/json",
      ...(bytes ? { "content-length": String(bytes.length) } : {}),
    },
    socket: { remoteAddress: "127.0.0.1" },
  });
  return invokeAdapterRequest({}, req, handler);
}

test("normalizeResponsesUpstreamErrorBody normalizes context overflow variants without altering unrelated errors", () => {
  const copilotWindow = JSON.stringify({
    error: {
      message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
      code: "invalid_request_body",
    },
  });
  const normalizedWindow = normalizeResponsesUpstreamErrorBody(400, copilotWindow);
  assert.equal(normalizedWindow?.contentType, "application/json");
  assert.equal(normalizedWindow?.normalized, true);
  assert.deepEqual(JSON.parse(normalizedWindow.text), {
    error: {
      message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
      code: "context_length_exceeded",
      type: "invalid_request_error",
    },
  });

  const copilotPromptLimit = JSON.stringify({
    error: {
      message: "prompt token count of 1118193 exceeds the limit of 872000",
      code: "model_max_prompt_tokens_exceeded",
    },
  });
  const normalizedLimit = normalizeResponsesUpstreamErrorBody(400, copilotPromptLimit);
  assert.equal(normalizedLimit?.contentType, "application/json");
  assert.equal(JSON.parse(normalizedLimit.text).error.code, "context_length_exceeded");
  assert.equal(JSON.parse(normalizedLimit.text).error.type, "invalid_request_error");

  // Already canonical code/type still ensures application/json Content-Type without rewriting body.
  const canonical = JSON.stringify({
    error: {
      type: "invalid_request_error",
      code: "context_length_exceeded",
      message: "Your input exceeds the context window of this model.",
    },
  });
  const kept = normalizeResponsesUpstreamErrorBody(400, canonical);
  assert.equal(kept?.normalized, false);
  assert.equal(kept?.contentType, "application/json");
  assert.equal(kept?.text, canonical);

  // Plain-text overflow emits safe canonical JSON without echoing raw upstream prose.
  const plain = normalizeResponsesUpstreamErrorBody(400, "Your input exceeds the context window; private-secret-echo");
  assert.equal(plain?.contentType, "application/json");
  assert.equal(JSON.parse(plain.text).error.code, "context_length_exceeded");
  assert.doesNotMatch(plain.text, /private-secret-echo/);

  // Oversized message (>64 KiB) with structured prompt-limit code still normalizes cleanly.
  const oversized = JSON.stringify({
    error: {
      code: "model_max_prompt_tokens_exceeded",
      message: "x".repeat(70000),
    },
  });
  assert.equal(JSON.parse(normalizeResponsesUpstreamErrorBody(400, oversized).text).error.code, "context_length_exceeded");

  // HTTP 413 and 422 context overflow normalize; non-context errors and 500/429 stay untouched.
  assert.equal(
    JSON.parse(normalizeResponsesUpstreamErrorBody(413, JSON.stringify({ error: { code: "context_window_exceeded", message: "too long" } })).text).error.code,
    "context_length_exceeded",
  );
  assert.equal(
    JSON.parse(normalizeResponsesUpstreamErrorBody(422, JSON.stringify({ error: { code: "invalid_request_body", message: "Your input exceeds the context window of this model." } })).text).error.code,
    "context_length_exceeded",
  );
  assert.equal(normalizeResponsesUpstreamErrorBody(400, JSON.stringify({ error: { code: "invalid_request_body", message: "Missing required parameter 'model'" } })), null);
  assert.equal(normalizeResponsesUpstreamErrorBody(400, JSON.stringify({ error: { type: "invalid_request_error", message: "Range of input length should be [1, 128000]" } })), null);
  assert.equal(normalizeResponsesUpstreamErrorBody(500, copilotWindow), null);
  assert.equal(normalizeResponsesUpstreamErrorBody(429, copilotWindow), null);

  // Stream/failed object helper leaves non-context errors by reference.
  const nonContext = { code: "invalid_request_body", message: "Encrypted content could not be verified" };
  assert.equal(normalizeResponsesContextOverflowError(nonContext), nonContext);
  const contextObj = { code: "invalid_request_body", message: "Your input exceeds the context window of this model." };
  assert.deepEqual(normalizeResponsesContextOverflowError(contextObj), {
    code: "context_length_exceeded",
    message: "Your input exceeds the context window of this model.",
  });
});

test("Responses endpoints normalize Copilot text/plain context-window 400 to application/json context_length_exceeded while preserving raw diagnostics", async () => {
  const copilotBody = JSON.stringify({
    error: {
      message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
      code: "invalid_request_body",
    },
  });
  const makeCopilot400 = (requestId) => new Response(copilotBody, {
    status: 400,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-request-id": requestId,
      "set-cookie": "session=secret",
    },
  });

  const cases = [
    { name: "native streaming", url: "/v1/responses", model: "gpt-6.2-sol", stream: true, endpoints: ["/responses"] },
    { name: "native non-streaming", url: "/v1/responses", model: "gpt-6.2-sol", stream: false, endpoints: ["/responses"] },
    { name: "native compact", url: "/v1/responses/compact", model: "gpt-6.2-sol", stream: false, endpoints: ["/responses"] },
    { name: "chat-bridged streaming", url: "/v1/responses", model: "gpt-4o", stream: true, endpoints: ["/chat/completions"] },
    { name: "chat-bridged non-streaming", url: "/v1/responses", model: "gpt-4o", stream: false, endpoints: ["/chat/completions"] },
  ];

  for (const item of cases) {
    const handler = createAdapterHandler({
      privacy: { wrap: fn => fn, restoreResponse: (_res, value) => value, close() {} },
      ...(item.url === "/v1/responses/compact" ? { compaction: createContextCompactionService({ enabled: () => false }) } : {}),
      getCachedModelEndpointsFn: () => item.endpoints,
      responsesFn: async () => makeCopilot400(`req-${item.name}`),
      responsesCompactFn: async () => makeCopilot400(`req-${item.name}`),
      chatCompletionsFn: async () => makeCopilot400(`req-${item.name}`),
    });
    try {
      const reply = await invokeHandler(handler, "POST", item.url, {
        model: item.model,
        stream: item.stream,
        input: "hello",
      });
      assert.equal(reply.status, 400, item.name);
      assert.equal(reply.headers["Content-Type"], "application/json", item.name);
      assert.equal(reply.headers["X-Upstream-Request-Id"], `req-${item.name}`, item.name);
      assert.equal(Object.hasOwn(reply.headers, "Set-Cookie"), false, item.name);
      const wire = JSON.parse(reply.text);
      assert.equal(wire.error.code, "context_length_exceeded", item.name);
      assert.equal(wire.error.type, "invalid_request_error", item.name);
      assert.match(wire.error.message, /exceeds the context window/i, item.name);

      const statusReply = await invokeHandler(handler, "GET", "/_ccdx/status");
      const statusJson = JSON.parse(statusReply.text);
      const latest = statusJson.http_errors.actionable_recent.at(-1);
      assert.equal(latest.code, "invalid_request_body", item.name);
      assert.equal(latest.upstream_code, "context_length_exceeded", item.name);
      assert.equal(latest.diagnostic_message, undefined, item.name);
    } finally {
      handler.cleanup?.();
    }
  }
});

test("Responses endpoints normalize Copilot model_max_prompt_tokens_exceeded and preserve non-context invalid_request_body verbatim", async () => {
  const promptLimitBody = JSON.stringify({
    error: {
      message: "prompt token count of 1118193 exceeds the limit of 872000",
      code: "model_max_prompt_tokens_exceeded",
    },
  });
  for (const stream of [false, true]) {
    const reply = await invokeAdapter({
      getCachedModelEndpointsFn: () => ["/responses"],
      responsesFn: async () => new Response(promptLimitBody, {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    }, {
      body: { model: "gpt-6-luna", stream, input: "hello" },
    });
    assert.equal(reply.status, 400);
    assert.equal(reply.headers["Content-Type"], "application/json");
    const wire = JSON.parse(reply.text);
    assert.equal(wire.error.code, "context_length_exceeded");
    assert.equal(wire.error.type, "invalid_request_error");
    assert.match(wire.error.message, /1118193/);
  }

  const unrelatedBody = JSON.stringify({
    error: {
      message: "Missing required parameter 'tools[0].name'",
      code: "invalid_request_body",
    },
  });
  const unrelated = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => new Response(unrelatedBody, {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8" },
    }),
  }, {
    body: { model: "gpt-6.2-sol", stream: false, input: "hello" },
  });
  assert.equal(unrelated.status, 400);
  assert.equal(unrelated.headers["Content-Type"], "text/plain; charset=utf-8");
  assert.equal(unrelated.text, unrelatedBody);
});

test("Custom API Responses context overflow delivers context_length_exceeded to Codex without leaking vendor prose", async () => {
  for (const stream of [false, true]) {
    const provider = createApiProvider({
      config: {
        id: "api_ctx",
        name: "ContextAPI",
        enabled: true,
        base_url: "https://example.test/v1",
        endpoints: { responses: "https://example.test/v1/responses" },
        secret_ref: "a".repeat(64),
        auth_header: "bearer",
        models: [{ id: "gpt-5", protocols: ["responses"] }],
      },
      env: {},
      platform: "linux",
      secrets: { get: async () => "synthetic-private-key" },
      networkFactory: async () => ({
        close() {},
        fetch: async () => Response.json({
          error: {
            code: "invalid_request_body",
            message: "Your input exceeds the context window of this model. private-prompt-echo synthetic-private-key",
          },
        }, { status: 400 }),
      }),
    });
    const handler = createAdapterHandler({
      provider,
      codexClient: provider.client,
      modelRegistry: provider.registry,
      privacy: { wrap: fn => fn, restoreResponse: (_res, value) => value, close() {} },
    });
    try {
      const reply = await invokeHandler(handler, "POST", "/v1/responses", {
        model: "gpt-5",
        stream,
        input: "hello",
      });
      assert.equal(reply.status, 400);
      assert.equal(reply.headers["Content-Type"], "application/json");
      const wire = JSON.parse(reply.text);
      assert.equal(wire.error.code, "context_length_exceeded");
      assert.equal(wire.error.type, "invalid_request_error");
      assert.equal(wire.error.upstream_code, "context_length_exceeded");
      assert.doesNotMatch(reply.text, /private-prompt-echo|synthetic-private-key/);

      const statusReply = await invokeHandler(handler, "GET", "/_ccdx/status");
      const latest = JSON.parse(statusReply.text).http_errors.actionable_recent.at(-1);
      assert.equal(latest.code, "ccdx_api_http_400");
      assert.equal(latest.upstream_code, "context_length_exceeded");
    } finally {
      handler.cleanup?.();
      provider.close();
    }
  }
});

test("proxyCopilotResponses fallback non-streaming !resp.ok branch normalizes context overflow and records diagnostics", async () => {
  const res = {
    headersSent: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    end(text) { this.text = text; },
  };
  const result = await proxyCopilotResponses(
    { body: { model: "gpt-6.2-sol", stream: false, input: "hello" }, surface: "responses" },
    {},
    res,
    async () => new Response(JSON.stringify({
      error: {
        code: "invalid_request_body",
        message: "Your input exceeds the context window of this model.",
      },
    }), { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } }),
    {
      compatibility: {
        hasRetry: () => false,
        selectRetry: async () => null,
        async openResponse(context, upstream) {
          return { resp: await upstream(context.body), reqContext: context, errorText: undefined, usedRetryPolicies: new Set() };
        },
      },
    },
  );
  assert.equal(result.successful, false);
  assert.equal(result.upstreamStatus, 400);
  assert.equal(res.status, 400);
  assert.equal(res.headers["Content-Type"], "application/json");
  assert.equal(JSON.parse(res.text).error.code, "context_length_exceeded");
});

test("Responses SSE, HTTP 200 failed responses, and Chat SSE normalize context-overflow error codes to context_length_exceeded", async () => {
  // 1. Streaming Responses SSE response.failed
  const sseFailed = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => responsesSse({
      type: "response.failed",
      sequence_number: 1,
      response: {
        id: "resp_sse_ctx",
        object: "response",
        status: "failed",
        model: "gpt-6.2-sol",
        output: [],
        error: {
          code: "invalid_request_body",
          message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
        },
      },
    }),
  }, {
    body: { model: "gpt-6.2-sol", stream: true, input: "hello" },
  });
  assert.equal(sseFailed.status, 200);
  const sseEvents = sseFailed.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  assert.equal(sseEvents.at(-1).type, "response.failed");
  assert.equal(sseEvents.at(-1).response.error.code, "context_length_exceeded");

  // 2. Streaming Responses SSE bare error event with model_max_prompt_tokens_exceeded
  const sseError = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => responsesSse({
      type: "error",
      sequence_number: 1,
      code: "model_max_prompt_tokens_exceeded",
      message: "prompt token count of 1118193 exceeds the limit of 872000",
    }),
  }, {
    body: { model: "gpt-6-luna", stream: true, input: "hello" },
  });
  assert.equal(sseError.status, 200);
  const sseErrorEvents = sseError.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  assert.equal(sseErrorEvents.at(-1).type, "response.failed");
  assert.equal(sseErrorEvents.at(-1).response.error.code, "context_length_exceeded");

  // 3. Non-streaming HTTP 200 response with status: "failed"
  const jsonFailed = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => Response.json({
      id: "resp_json_ctx",
      object: "response",
      status: "failed",
      model: "gpt-6.2-sol",
      output: [],
      error: {
        code: "invalid_request_body",
        message: "Your input exceeds the context window of this model.",
      },
    }),
  }, {
    body: { model: "gpt-6.2-sol", stream: false, input: "hello" },
  });
  assert.equal(jsonFailed.status, 200);
  assert.equal(JSON.parse(jsonFailed.text).error.code, "context_length_exceeded");

  // 4. Non-context HTTP 200 status: "failed" keeps original code untouched
  const jsonOtherFailed = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => Response.json({
      id: "resp_json_other",
      object: "response",
      status: "failed",
      model: "gpt-6.2-sol",
      output: [],
      error: {
        code: "server_error",
        message: "Transient backend failure",
      },
    }),
  }, {
    body: { model: "gpt-6.2-sol", stream: false, input: "hello" },
  });
  assert.equal(jsonOtherFailed.status, 200);
  assert.equal(JSON.parse(jsonOtherFailed.text).error.code, "server_error");

  // 5. Chat-bridged streaming SSE error with context overflow
  const chatWire = 'data: {"error":{"code":"invalid_request_body","message":"Your input exceeds the context window of this model."}}\n\n';
  const chatSse = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    chatCompletionsFn: async () => new Response(chatWire, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
  }, {
    body: { model: "gpt-4o", stream: true, input: "hello" },
  });
  assert.equal(chatSse.status, 200);
  const chatEvents = chatSse.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  assert.equal(chatEvents.at(-1).type, "response.failed");
  assert.equal(chatEvents.at(-1).response.error.code, "context_length_exceeded");
});

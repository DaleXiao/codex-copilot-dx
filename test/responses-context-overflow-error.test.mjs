import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createContextCompactionService } from "../src/context-compaction.mjs";
import { createResponsesImagePressureController } from "../src/responses-image-pressure.mjs";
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

  // Plain-text overflow emits safe canonical JSON and sseError without echoing raw upstream prose.
  const plain = normalizeResponsesUpstreamErrorBody(400, "Your input exceeds the context window; private-secret-echo");
  assert.equal(plain?.contentType, "application/json");
  assert.equal(JSON.parse(plain.text).error.code, "context_length_exceeded");
  assert.equal(plain?.sseError?.code, "context_length_exceeded");
  assert.doesNotMatch(plain.text, /private-secret-echo/);
  assert.doesNotMatch(JSON.stringify(plain.sseError), /private-secret-echo/);

  // Malformed optional fields in upstream JSON are stripped from sseError so strict Codex deserializers succeed.
  const malformedExtra = JSON.stringify({
    error: {
      code: "invalid_request_body",
      message: "Your input exceeds the context window of this model.",
      type: 123,
      plan_type: 42,
      resets_at: "soon",
    },
  });
  const sanitizedSse = normalizeResponsesUpstreamErrorBody(400, malformedExtra)?.sseError;
  assert.deepEqual(sanitizedSse, {
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: "Your input exceeds the context window of this model.",
  });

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

  // Non-streaming JSON with canonical code still repairs malformed/event-level type while preserving valid fields.
  for (const badType of [123, "", "   ", "error", "api_error"]) {
    const raw = JSON.stringify({
      error: {
        type: badType,
        code: "context_length_exceeded",
        message: "Your input exceeds the context window of this model.",
        param: "input",
      },
    });
    const repaired = normalizeResponsesUpstreamErrorBody(400, raw);
    assert.equal(repaired?.normalized, true, `badType=${JSON.stringify(badType)}`);
    assert.equal(repaired?.contentType, "application/json");
    assert.deepEqual(JSON.parse(repaired.text), {
      error: {
        type: "invalid_request_error",
        code: "context_length_exceeded",
        message: "Your input exceeds the context window of this model.",
        param: "input",
      },
    });
    assert.deepEqual(repaired?.sseError, {
      type: "invalid_request_error",
      code: "context_length_exceeded",
      message: "Your input exceeds the context window of this model.",
    });
  }

  // Stream/failed object helper leaves non-context errors by reference and sanitizes confirmed overflows.
  const nonContext = { code: "invalid_request_body", message: "Encrypted content could not be verified" };
  assert.equal(normalizeResponsesContextOverflowError(nonContext), nonContext);
  const contextObj = { code: "invalid_request_body", message: "Your input exceeds the context window of this model." };
  assert.deepEqual(normalizeResponsesContextOverflowError(contextObj), {
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: "Your input exceeds the context window of this model.",
  });
  assert.deepEqual(normalizeResponsesContextOverflowError({
    type: "error",
    code: "model_max_prompt_tokens_exceeded",
    message: "prompt token count of 1118193 exceeds the limit of 872000",
    plan_type: 42,
    resets_at: "soon",
  }), {
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: "prompt token count of 1118193 exceeds the limit of 872000",
  });
  assert.deepEqual(normalizeResponsesContextOverflowError({
    type: 123,
    code: "context_length_exceeded",
    message: "Your input exceeds the context window of this model.",
    plan_type: 42,
    resets_at: "soon",
  }), {
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: "Your input exceeds the context window of this model.",
  });
});

function parseSseFrames(text) {
  return text
    .trim()
    .split(/\n\n+/)
    .filter(Boolean)
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() || null;
      const dataText = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      return { event, data: JSON.parse(dataText) };
    });
}

test("Responses endpoints translate streaming context-window 400 to HTTP 200 SSE response.failed and keep non-streaming JSON while preserving raw diagnostics", async () => {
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
      "x-reasoning-included": "true",
      "retry-after": "30",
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
      assert.equal(reply.headers["X-Upstream-Request-Id"], `req-${item.name}`, item.name);
      assert.equal(Object.hasOwn(reply.headers, "Set-Cookie"), false, item.name);
      assert.equal(Object.hasOwn(reply.headers, "X-Reasoning-Included"), false, item.name);

      if (item.stream) {
        assert.equal(reply.status, 200, item.name);
        assert.equal(reply.headers["Content-Type"], "text/event-stream", item.name);
        assert.equal(reply.headers["Cache-Control"], "no-cache", item.name);
        assert.equal(Object.hasOwn(reply.headers, "Retry-After"), false, item.name);
        const frames = parseSseFrames(reply.text);
        assert.equal(frames.length, 1, item.name);
        assert.equal(frames[0].event, "response.failed", item.name);
        assert.equal(frames[0].data.type, "response.failed", item.name);
        assert.equal(frames[0].data.response.status, "failed", item.name);
        assert.equal(frames[0].data.response.model, item.model, item.name);
        assert.equal(frames[0].data.response.error.code, "context_length_exceeded", item.name);
        assert.equal(frames[0].data.response.error.type, "invalid_request_error", item.name);
        assert.match(frames[0].data.response.error.message, /exceeds the context window/i, item.name);
      } else {
        assert.equal(reply.status, 400, item.name);
        assert.equal(reply.headers["Content-Type"], "application/json", item.name);
        const wire = JSON.parse(reply.text);
        assert.equal(wire.error.code, "context_length_exceeded", item.name);
        assert.equal(wire.error.type, "invalid_request_error", item.name);
        assert.match(wire.error.message, /exceeds the context window/i, item.name);
      }

      const statusReply = await invokeHandler(handler, "GET", "/_ccdx/status");
      const statusJson = JSON.parse(statusReply.text);
      const latest = statusJson.http_errors.actionable_recent.at(-1);
      assert.equal(latest.code, "invalid_request_body", item.name);
      assert.equal(latest.upstream_code, "context_length_exceeded", item.name);
      assert.equal(latest.origin, "upstream_http", item.name);
      assert.equal(latest.diagnostic_message, undefined, item.name);
      if (item.stream) {
        assert.equal(latest.http_status, 200, item.name);
        assert.equal(latest.upstream_http_status, 400, item.name);
        assert.equal(latest.event_type, "model.error", item.name);
        const perf = statusJson.stream_performance.recent_requests.at(-1);
        assert.equal(perf.failed, true, item.name);
        assert.equal(perf.outcome, "failed", item.name);
        assert.equal(perf.origin, "upstream_http", item.name);
      } else {
        assert.equal(latest.http_status, 400, item.name);
        assert.equal(latest.upstream_http_status, undefined, item.name);
      }
      const group = statusJson.http_errors.history.groups[0];
      assert.equal(group.phase, "upstream", item.name);
      assert.equal(group.last.status, 400, item.name);
      assert.equal(group.last.reason, "context_length_exceeded", item.name);
    } finally {
      handler.cleanup?.();
    }
  }
});

test("Responses endpoints translate streaming 400/413/422 context overflow to SSE response.failed and preserve non-context invalid_request_body verbatim", async () => {
  const overflowBodies = [
    {
      name: "Copilot model_max_prompt_tokens_exceeded 400",
      status: 400,
      model: "gpt-6-luna",
      rawCode: "model_max_prompt_tokens_exceeded",
      body: JSON.stringify({
        error: {
          message: "prompt token count of 1118193 exceeds the limit of 872000",
          code: "model_max_prompt_tokens_exceeded",
        },
      }),
      matchMessage: /1118193/,
    },
    {
      name: "already-canonical context_length_exceeded 400",
      status: 400,
      model: "gpt-6.2-sol",
      rawCode: "context_length_exceeded",
      body: JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "context_length_exceeded",
          message: "Your input exceeds the context window of this model.",
        },
      }),
      matchMessage: /exceeds the context window/i,
    },
    {
      name: "HTTP 413 context_window_exceeded",
      status: 413,
      model: "gpt-6.2-sol",
      rawCode: "context_window_exceeded",
      expectedUpstreamCode: "context_window_exceeded",
      body: JSON.stringify({
        error: {
          code: "context_window_exceeded",
          message: "Prompt exceeds maximum context length",
        },
      }),
      matchMessage: /maximum context length/i,
    },
    {
      name: "HTTP 422 invalid_request_body context window",
      status: 422,
      model: "gpt-6.2-sol",
      rawCode: "invalid_request_body",
      body: JSON.stringify({
        error: {
          code: "invalid_request_body",
          message: "Your input exceeds the context window of this model.",
        },
      }),
      matchMessage: /exceeds the context window/i,
    },
  ];

  for (const scenario of overflowBodies) {
    for (const stream of [false, true]) {
      const handler = createAdapterHandler({
        privacy: { wrap: fn => fn, restoreResponse: (_res, value) => value, close() {} },
        getCachedModelEndpointsFn: () => ["/responses"],
        responsesFn: async () => new Response(scenario.body, {
          status: scenario.status,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      });
      try {
        const reply = await invokeHandler(handler, "POST", "/v1/responses", {
          model: scenario.model,
          stream,
          input: "hello",
        });
        if (stream) {
          assert.equal(reply.status, 200, scenario.name);
          assert.equal(reply.headers["Content-Type"], "text/event-stream", scenario.name);
          const frames = parseSseFrames(reply.text);
          assert.equal(frames.length, 1, scenario.name);
          assert.equal(frames[0].event, "response.failed", scenario.name);
          assert.equal(frames[0].data.response.error.code, "context_length_exceeded", scenario.name);
          assert.equal(frames[0].data.response.error.type, "invalid_request_error", scenario.name);
          assert.match(frames[0].data.response.error.message, scenario.matchMessage, scenario.name);
        } else {
          assert.equal(reply.status, scenario.status, scenario.name);
          assert.equal(reply.headers["Content-Type"], "application/json", scenario.name);
          const wire = JSON.parse(reply.text);
          assert.equal(wire.error.code, "context_length_exceeded", scenario.name);
          assert.equal(wire.error.type, "invalid_request_error", scenario.name);
          assert.match(wire.error.message, scenario.matchMessage, scenario.name);
        }
        const statusJson = JSON.parse((await invokeHandler(handler, "GET", "/_ccdx/status")).text);
        const latest = statusJson.http_errors.actionable_recent.at(-1);
        assert.equal(latest.code, scenario.rawCode, `${scenario.name} stream=${stream}`);
        assert.equal(latest.upstream_code, scenario.expectedUpstreamCode || "context_length_exceeded", `${scenario.name} stream=${stream}`);
        if (stream) {
          assert.equal(latest.http_status, 200, scenario.name);
          assert.equal(latest.upstream_http_status, scenario.status, scenario.name);
        }
      } finally {
        handler.cleanup?.();
      }
    }
  }

  const unrelatedBody = JSON.stringify({
    error: {
      message: "Missing required parameter 'tools[0].name'",
      code: "invalid_request_body",
    },
  });
  for (const stream of [false, true]) {
    const unrelated = await invokeAdapter({
      getCachedModelEndpointsFn: () => ["/responses"],
      responsesFn: async () => new Response(unrelatedBody, {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    }, {
      body: { model: "gpt-6.2-sol", stream, input: "hello" },
    });
    assert.equal(unrelated.status, 400);
    assert.equal(unrelated.headers["Content-Type"], "text/plain; charset=utf-8");
    assert.equal(unrelated.text, unrelatedBody);
  }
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
      if (stream) {
        assert.equal(reply.status, 200);
        assert.equal(reply.headers["Content-Type"], "text/event-stream");
        const frames = parseSseFrames(reply.text);
        assert.equal(frames.length, 1);
        assert.equal(frames[0].event, "response.failed");
        assert.equal(frames[0].data.response.error.code, "context_length_exceeded");
        assert.equal(frames[0].data.response.error.type, "invalid_request_error");
        assert.equal(frames[0].data.response.error.upstream_code, "context_length_exceeded");
      } else {
        assert.equal(reply.status, 400);
        assert.equal(reply.headers["Content-Type"], "application/json");
        const wire = JSON.parse(reply.text);
        assert.equal(wire.error.code, "context_length_exceeded");
        assert.equal(wire.error.type, "invalid_request_error");
        assert.equal(wire.error.upstream_code, "context_length_exceeded");
      }
      assert.doesNotMatch(reply.text, /private-prompt-echo|synthetic-private-key/);

      const statusReply = await invokeHandler(handler, "GET", "/_ccdx/status");
      const latest = JSON.parse(statusReply.text).http_errors.actionable_recent.at(-1);
      assert.equal(latest.code, "ccdx_api_http_400");
      assert.equal(latest.upstream_code, "context_length_exceeded");
      if (stream) {
        assert.equal(latest.http_status, 200);
        assert.equal(latest.upstream_http_status, 400);
      }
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

  // 6. Malformed fields on SSE bare error, SSE response.failed, HTTP 200 JSON failed, and HTTP 400 non-streaming JSON
  const sseBareMalformed = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => responsesSse({
      type: "error",
      sequence_number: 1,
      code: "model_max_prompt_tokens_exceeded",
      message: "prompt token count of 1118193 exceeds the limit of 872000",
      plan_type: 42,
      resets_at: "soon",
    }),
  }, {
    body: { model: "gpt-6-luna", stream: true, input: "hello" },
  });
  assert.equal(sseBareMalformed.status, 200);
  const sseBareError = parseSseFrames(sseBareMalformed.text).at(-1).data.response.error;
  assert.deepEqual(sseBareError, {
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: "prompt token count of 1118193 exceeds the limit of 872000",
  });

  const sseFailedMalformed = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => responsesSse({
      type: "response.failed",
      sequence_number: 1,
      response: {
        id: "resp_sse_malformed",
        object: "response",
        status: "failed",
        model: "gpt-6.2-sol",
        output: [],
        error: {
          type: 123,
          code: "context_length_exceeded",
          message: "Your input exceeds the context window of this model.",
          plan_type: 42,
          resets_at: "soon",
        },
      },
    }),
  }, {
    body: { model: "gpt-6.2-sol", stream: true, input: "hello" },
  });
  assert.equal(sseFailedMalformed.status, 200);
  const sseFailedError = parseSseFrames(sseFailedMalformed.text).at(-1).data.response.error;
  assert.deepEqual(sseFailedError, {
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: "Your input exceeds the context window of this model.",
  });

  const jsonFailedMalformed = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => Response.json({
      id: "resp_json_malformed",
      object: "response",
      status: "failed",
      model: "gpt-6.2-sol",
      output: [],
      error: {
        type: 123,
        code: "context_length_exceeded",
        message: "Your input exceeds the context window of this model.",
        plan_type: 42,
        resets_at: "soon",
      },
    }),
  }, {
    body: { model: "gpt-6.2-sol", stream: false, input: "hello" },
  });
  assert.equal(jsonFailedMalformed.status, 200);
  assert.deepEqual(JSON.parse(jsonFailedMalformed.text).error, {
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: "Your input exceeds the context window of this model.",
  });

  const http400BadType = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => new Response(JSON.stringify({
      error: {
        type: 123,
        code: "context_length_exceeded",
        message: "Your input exceeds the context window of this model.",
      },
    }), {
      status: 400,
      headers: { "content-type": "application/json" },
    }),
  }, {
    body: { model: "gpt-6.2-sol", stream: false, input: "hello" },
  });
  assert.equal(http400BadType.status, 400);
  assert.deepEqual(JSON.parse(http400BadType.text), {
    error: {
      type: "invalid_request_error",
      code: "context_length_exceeded",
      message: "Your input exceeds the context window of this model.",
    },
  });
});

test("Chat-bridged HTTP 413 explicit context overflow skips image retries and ceiling pollution while byte-limit 413 still adapts", async () => {
  const imageHistoryInput = () => [
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "earlier screenshot 1" },
        { type: "input_image", image_url: `data:image/png;base64,${"a".repeat(2400)}` },
      ],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "noted" }],
    },
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "earlier screenshot 2" },
        { type: "input_image", image_url: `data:image/png;base64,${"b".repeat(2400)}` },
      ],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "noted 2" }],
    },
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "current screenshot" },
        { type: "input_image", image_url: `data:image/png;base64,${"c".repeat(2400)}` },
      ],
    },
  ];

  const overflowPayloads = [
    { error: { code: "context_window_exceeded", message: "Prompt exceeds maximum context length" } },
    { error: { code: "model_max_prompt_tokens_exceeded", message: "prompt token count of 1118193 exceeds the limit of 872000" } },
    { error: { code: "invalid_request_body", message: "Your input exceeds the context window of this model." } },
    { error: { code: "invalid_request_body", message: "Request exceeds the model context window of 128000 tokens." } },
    { error: { code: "invalid_request_body", message: "Request body exceeds 20 MB; prompt token count of 140000 exceeds the model context window of 128000 tokens." } },
    { error: { code: "invalid_request_body", message: "Request body exceeds 20 MB, and prompt token count of 140000 exceeds the model context window of 128000 tokens." } },
  ];

  for (const stream of [true, false]) {
    for (const payload of overflowPayloads) {
      let calls = 0;
      const imagePressure = createResponsesImagePressureController();
      const handler = createAdapterHandler({
        privacy: { wrap: fn => fn, restoreResponse: (_res, value) => value, close() {} },
        imagePressure,
        responsesPayloadOptions: { optimizeImage: async (url) => url },
        getCachedModelEndpointsFn: () => ["/chat/completions"],
        chatCompletionsFn: async () => {
          calls += 1;
          return new Response(JSON.stringify(payload), {
            status: 413,
            headers: { "content-type": "application/json", "x-request-id": "req-chat-413-ctx" },
          });
        },
      });
      try {
        const reply = await invokeHandler(handler, "POST", "/v1/responses", {
          model: "gpt-4o",
          stream,
          prompt_cache_key: "session-413-ctx",
          input: imageHistoryInput(),
        });
        assert.equal(calls, 1, `stream=${stream} ${JSON.stringify(payload)}`);
        assert.equal(imagePressure.snapshot().payload_413_recorded, 0, `must not pollute byte ceiling for ${JSON.stringify(payload)}`);
        if (stream) {
          assert.equal(reply.status, 200);
          const frames = parseSseFrames(reply.text);
          assert.equal(frames.length, 1);
          assert.equal(frames[0].event, "response.failed");
          assert.equal(frames[0].data.response.error.code, "context_length_exceeded");
          assert.equal(frames[0].data.response.error.type, "invalid_request_error");
        } else {
          assert.equal(reply.status, 413);
          assert.equal(JSON.parse(reply.text).error.code, "context_length_exceeded");
        }
      } finally {
        handler.cleanup?.();
      }
    }
  }

  // Final-attempt context overflow after genuine byte-limit 413 retries also avoids recording a false byte ceiling.
  const deepImageHistoryInput = () => [
    ...Array.from({ length: 6 }, (_, index) => ([
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: `earlier screenshot ${index + 1}` },
          { type: "input_image", image_url: `data:image/png;base64,${String.fromCharCode(97 + index).repeat(3200)}` },
        ],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: `noted ${index + 1}` }],
      },
    ])).flat(),
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "current screenshot" },
        { type: "input_image", image_url: `data:image/png;base64,${"z".repeat(3200)}` },
      ],
    },
  ];
  let mixedCalls = 0;
  const mixedPressure = createResponsesImagePressureController();
  const mixedHandler = createAdapterHandler({
    privacy: { wrap: fn => fn, restoreResponse: (_res, value) => value, close() {} },
    imagePressure: mixedPressure,
    responsesPayloadOptions: { optimizeImage: async (url) => url },
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    chatCompletionsFn: async () => {
      mixedCalls += 1;
      if (mixedCalls <= 2) {
        return new Response("Request Entity Too Large", {
          status: 413,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response(JSON.stringify({
        error: { code: "context_window_exceeded", message: "Prompt exceeds maximum context length" },
      }), {
        status: 413,
        headers: { "content-type": "application/json" },
      });
    },
  });
  try {
    const reply = await invokeHandler(mixedHandler, "POST", "/v1/responses", {
      model: "gpt-4o",
      stream: true,
      prompt_cache_key: "session-413-mixed",
      input: deepImageHistoryInput(),
    });
    assert.equal(mixedCalls, 3);
    assert.equal(mixedPressure.snapshot().payload_413_recorded, 0);
    assert.equal(reply.status, 200);
    assert.equal(parseSseFrames(reply.text)[0].data.response.error.code, "context_length_exceeded");
  } finally {
    mixedHandler.cleanup?.();
  }

  // Ordinary byte-limit 413 with historical images still adapts and learns the byte ceiling.
  for (const byte413 of [
    { label: "Request Entity Too Large", body: "Request Entity Too Large", contentType: "text/plain" },
    { label: "bare context in plain payload 413", body: "Payload size exceeded in request context", contentType: "text/plain" },
    {
      label: "bare context in JSON gateway payload 413",
      body: JSON.stringify({ error: { code: "payload_too_large", message: "Request body size exceeds limit in gateway context" } }),
      contentType: "application/json",
    },
    {
      label: "413 payload byte-unit context size rejection",
      body: JSON.stringify({ error: { message: "Payload exceeds maximum context size of 10 MB" } }),
      contentType: "application/json",
    },
    {
      label: "cross-clause 413 body size with informational context window (semicolon)",
      body: JSON.stringify({ error: { code: "request_too_large", message: "Request body exceeds 20 MB; context window is 128000 tokens." } }),
      contentType: "application/json",
    },
    {
      label: "cross-clause 413 body size with informational context window (comma and)",
      body: JSON.stringify({ error: { code: "request_too_large", message: "Request body exceeds 20 MB, and the context window is 128000 tokens." } }),
      contentType: "application/json",
    },
    {
      label: "cross-clause 413 body size with informational context window (comma splice)",
      body: JSON.stringify({ error: { code: "request_too_large", message: "Request body exceeds 20 MB, context window is 128000 tokens." } }),
      contentType: "application/json",
    },
    {
      label: "cross-clause 413 payload context limit with informational context window",
      body: JSON.stringify({ error: { message: "Payload exceeds context limit (4 MiB), and the context window is 128000 tokens." } }),
      contentType: "application/json",
    },
  ]) {
    assert.equal(normalizeResponsesUpstreamErrorBody(413, byte413.body), null, byte413.label);
    let byteCalls = 0;
    const bytePressure = createResponsesImagePressureController();
    const byteHandler = createAdapterHandler({
      privacy: { wrap: fn => fn, restoreResponse: (_res, value) => value, close() {} },
      imagePressure: bytePressure,
      responsesPayloadOptions: { optimizeImage: async (url) => url },
      getCachedModelEndpointsFn: () => ["/chat/completions"],
      chatCompletionsFn: async () => {
        byteCalls += 1;
        if (byteCalls === 1) {
          return new Response(byte413.body, {
            status: 413,
            headers: { "content-type": byte413.contentType },
          });
        }
        return Response.json({
          id: "chatcmpl_recovered",
          object: "chat.completion",
          created: 1,
          model: "gpt-4o",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        });
      },
    });
    try {
      const reply = await invokeHandler(byteHandler, "POST", "/v1/responses", {
        model: "gpt-4o",
        stream: false,
        prompt_cache_key: `session-413-byte-${byte413.label}`,
        input: imageHistoryInput(),
      });
      assert.equal(byteCalls, 2, byte413.label);
      assert.equal(reply.status, 200, byte413.label);
      assert.equal(bytePressure.snapshot().payload_413_recorded, 1, byte413.label);
    } finally {
      byteHandler.cleanup?.();
    }
  }

  // Streaming HTTP 413 payload errors mentioning bare "context" or an informational context-window clause are NOT rewritten to HTTP 200 SSE context_length_exceeded.
  for (const payload413Body of [
    JSON.stringify({
      error: { code: "payload_too_large", message: "Payload size exceeded in request context" },
    }),
    JSON.stringify({
      error: { code: "payload_too_large", message: "Request body exceeds 20 MB; context window is 128000 tokens." },
    }),
    JSON.stringify({
      error: { code: "request_too_large", message: "Request body exceeds 20 MB, and the context window is 128000 tokens." },
    }),
  ]) {
    const stream413 = await invokeAdapter({
      getCachedModelEndpointsFn: () => ["/responses"],
      responsesFn: async () => new Response(payload413Body, {
        status: 413,
        headers: { "content-type": "application/json" },
      }),
    }, {
      body: { model: "gpt-6.2-sol", stream: true, input: "hello" },
    });
    assert.equal(stream413.status, 413);
    assert.equal(stream413.text, payload413Body);
  }
});

test("content policy rejections take priority over prompt-too-long prose and conflicting aliases across Responses and compaction", async () => {
  const policyPromptTooLong = JSON.stringify({
    error: {
      type: "invalid_request_error",
      message: "Your request was rejected by the content policy. The prompt is too long to scan safely.",
    },
  });
  const conflictingFilterAlias = JSON.stringify({
    error: {
      code: "content_filter",
      upstream_code: "context_length_exceeded",
      message: "Your request was blocked by the content filter.",
    },
  });
  const reversedConflictAlias = JSON.stringify({
    error: {
      code: "context_length_exceeded",
      upstream_code: "content_filter",
      message: "Your request was blocked by the content filter.",
    },
  });
  const oversizedConflictAlias = JSON.stringify({
    error: {
      code: "content_filter",
      upstream_code: "context_length_exceeded",
      message: "x".repeat(70000),
    },
  });

  // Unit guard: none of the policy rejections normalize to context_length_exceeded.
  for (const body of [policyPromptTooLong, conflictingFilterAlias, reversedConflictAlias, oversizedConflictAlias]) {
    assert.equal(normalizeResponsesUpstreamErrorBody(400, body), null, body.slice(0, 120));
    const parsedError = JSON.parse(body).error;
    assert.equal(normalizeResponsesContextOverflowError(parsedError), parsedError);
  }

  // Ordinary prompt-too-long overflow still normalizes cleanly.
  const plainPromptOverflow = JSON.stringify({
    error: {
      type: "invalid_request_error",
      message: "prompt is too long: 210000 tokens > 200000 maximum",
    },
  });
  const normalizedPlain = normalizeResponsesUpstreamErrorBody(400, plainPromptOverflow);
  assert.equal(normalizedPlain?.contentType, "application/json");
  assert.equal(JSON.parse(normalizedPlain.text).error.code, "context_length_exceeded");

  // 1. /v1/responses preserves both policy rejections verbatim and classifies diagnostics as content_policy_violation.
  for (const rawBody of [policyPromptTooLong, conflictingFilterAlias]) {
    for (const stream of [false, true]) {
      const handler = createAdapterHandler({
        privacy: { wrap: fn => fn, restoreResponse: (_res, value) => value, close() {} },
        getCachedModelEndpointsFn: () => ["/responses"],
        responsesFn: async () => new Response(rawBody, {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      });
      try {
        const reply = await invokeHandler(handler, "POST", "/v1/responses", {
          model: "gpt-6.2-sol",
          stream,
          input: "hello",
        });
        assert.equal(reply.status, 400);
        assert.equal(reply.text, rawBody);
        assert.notEqual(JSON.parse(reply.text).error.code, "context_length_exceeded");

        const statusReply = await invokeHandler(handler, "GET", "/_ccdx/status");
        const latest = JSON.parse(statusReply.text).http_errors.actionable_recent.at(-1);
        assert.equal(latest.upstream_code, "content_policy_violation");
      } finally {
        handler.cleanup?.();
      }
    }
  }

  // 2. Real context compaction service calls summarize 0 times and returns HTTP 400 untouched for policy rejections.
  const compactionBody = {
    model: "gpt-6.2-sol",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "sensitive prompt history" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "prior reply" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "compact now" }] },
    ],
  };
  for (const rawBody of [policyPromptTooLong, conflictingFilterAlias]) {
    let summarizeCalls = 0;
    const compaction = createContextCompactionService({ enabled: () => true, recordUsageFn() {} });
    const result = await compaction.run({
      body: compactionBody,
      protocol: "responses",
      scope: "test-scope",
      source: "github",
      client: "codex",
      key: "k".repeat(64),
      inputLimit: 128000,
      native: async () => new Response(rawBody, {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
      summarize: async () => {
        summarizeCalls++;
        return { text: "unexpected summary", usage: { input_tokens: 10, output_tokens: 5 } };
      },
    });
    assert.equal(result.status, 400);
    assert.equal(summarizeCalls, 0);
    assert.equal(compaction.snapshot().summary_calls, 0);
    assert.equal(await result.text(), rawBody);

    // Also verify end-to-end /v1/responses/compact with enabled real compaction service.
    let upstreamResponsesCalls = 0;
    const compactCompaction = createContextCompactionService({ enabled: () => true, recordUsageFn() {} });
    const handler = createAdapterHandler({
      privacy: { wrap: fn => fn, restoreResponse: (_res, value) => value, close() {} },
      compaction: compactCompaction,
      compactionKey: () => "k".repeat(64),
      getCachedModelEndpointsFn: () => ["/responses"],
      getCachedModelsFn: () => [{
        id: "gpt-6.2-sol",
        supported_endpoints: ["/responses"],
        capabilities: { limits: { max_context_window_tokens: 128000, max_prompt_tokens: 100000 } },
      }],
      responsesCompactFn: async () => new Response(rawBody, {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
      responsesFn: async () => {
        upstreamResponsesCalls++;
        return Response.json({ id: "resp_summary", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "unexpected" }] }] });
      },
    });
    try {
      const compactReply = await invokeHandler(handler, "POST", "/v1/responses/compact", compactionBody);
      assert.equal(compactReply.status, 400);
      assert.equal(compactReply.text, rawBody);
      assert.equal(upstreamResponsesCalls, 0);
      assert.equal(compactCompaction.snapshot().summary_calls, 0);
    } finally {
      handler.cleanup?.();
    }
  }

  // 3. Ordinary prompt-too-long on /v1/responses normalizes to context_length_exceeded + application/json.
  const plainReply = await invokeAdapter({
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => new Response(plainPromptOverflow, {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8" },
    }),
  }, {
    body: { model: "gpt-6.2-sol", stream: false, input: "hello" },
  });
  assert.equal(plainReply.status, 400);
  assert.equal(plainReply.headers["Content-Type"], "application/json");
  assert.equal(JSON.parse(plainReply.text).error.code, "context_length_exceeded");

  // 4. Chat-bridged SSE policy rejections do not emit context_length_exceeded.
  for (const rawBody of [policyPromptTooLong, conflictingFilterAlias]) {
    const chatSse = await invokeAdapter({
      getCachedModelEndpointsFn: () => ["/chat/completions"],
      chatCompletionsFn: async () => new Response(`data: ${rawBody}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    }, {
      body: { model: "gpt-4o", stream: true, input: "hello" },
    });
    assert.equal(chatSse.status, 200);
    const events = chatSse.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    assert.equal(events.at(-1).type, "response.failed");
    assert.equal(events.at(-1).response.error.code, "upstream_chat_stream_error");
  }
});

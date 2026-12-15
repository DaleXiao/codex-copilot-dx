import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { clearResponseHistoryForTests } from "../src/response-history.mjs";
import { prepareResponsesRequest, rememberResponseHistory } from "../src/responses-request.mjs";
import { createResponsesImagePressureController } from "../src/responses-image-pressure.mjs";
import { createGithubProvider } from "../src/providers/github.mjs";
import { createStreamPerformanceMetrics } from "../src/stream-performance.mjs";
import { invokeAdapter } from "../test-support/adapter.mjs";

async function assertChatBridgeRejectsOversizedCurrentInput(stream) {
  let upstreamCalls = 0;
  const response = await invokeAdapter({
    responsesPayloadOptions: { maxBytes: 128, profiles: [] },
    chatCompletionsFn: async () => {
      upstreamCalls += 1;
      return new Response("{}", { status: 200 });
    },
  }, {
    body: {
      model: "gpt-4o",
      stream,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(1000) }] }],
    },
  });

  const error = JSON.parse(response.text).error;
  assert.equal(response.status, 413);
  assert.match(response.headers["Content-Type"], /^application\/json/);
  assert.equal(error.code, "ccdx_request_body_too_large");
  assert.equal(error.limit_bytes, 128);
  assert.ok(error.actual_bytes > error.limit_bytes);
  assert.equal(upstreamCalls, 0);
}

function jsonRequest(body, contentEncoding, headers = {}) {
  const req = Readable.from([body]);
  req.headers = { ...headers };
  if (contentEncoding) req.headers["content-encoding"] = contentEncoding;
  return req;
}

test("HTTP Chat fallback rejects unsupported content before upstream dispatch", async () => {
  let upstreamCalls = 0;
  const streamPerformanceMetrics = createStreamPerformanceMetrics();
  const response = await invokeAdapter({
    streamPerformanceMetrics,
    chatCompletionsFn: async () => { upstreamCalls += 1; throw new Error("unexpected Chat request"); },
  }, {
    body: {
      model: "gpt-4o",
      input: [{ type: "message", role: "user", content: [{ type: "input_audio", input_audio: { data: "YQ==", format: "wav" } }] }],
    },
  });
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(response.text).error.code, "ccdx_responses_chat_incompatible");
  assert.equal(upstreamCalls, 0);
  const outcomes = streamPerformanceMetrics.snapshot().by_route.responses.terminal_outcomes;
  assert.equal(outcomes.totals.unknown, 1);
  assert.equal(outcomes.by_origin.client_validation.unknown, 1);
  assert.equal(outcomes.by_model["gpt-4o"].unknown, 1);
});

test("HTTP Chat reasoning uses catalog efforts without adding a lookup or changing native routing", async () => {
  const codexModelRegistry = { models: { data: [{ id: "synthetic-chat", capabilities: { supports: { reasoning_effort: ["low"] } } }] } };
  let calls = 0;
  const chatCompletionsFn = async body => { calls++;assert.equal(body.reasoning_effort, "low");return Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }); };
  for (const effort of ["high", "low"]) {
    const response = await invokeAdapter({ codexModelRegistry, chatCompletionsFn }, { body: { model: "synthetic-chat", input: "test", reasoning: { effort }, stream: false } });
    assert.equal(response.status, effort === "low" ? 200 : 400);
  }
  assert.equal(calls, 1);
  const native = await invokeAdapter({ codexModelRegistry, getCachedModelEndpointsFn: () => ["/responses"], responsesFn: async body => {
    assert.equal(body.reasoning.effort, "high");return Response.json({ id: "resp_native_effort", status: "completed", output: [] });
  } }, { body: { model: "synthetic-chat", input: "test", reasoning: { effort: "high" }, stream: false } });
  assert.equal(native.status, 200);
});

test("HTTP Chat forwards explicitly advertised cache fields and does not inject defaults", async () => {
  const codexModelRegistry = { models: { data: [{ id: "synthetic-chat", capabilities: { supports: { prompt_cache_key: true, prompt_cache_retention: true } } }] } };
  const sent = [];
  const chatCompletionsFn = async body => { sent.push(body);return Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }); };
  for (const extra of [{}, { prompt_cache_key: "cache-key", prompt_cache_retention: "24h" }]) {
    const response = await invokeAdapter({ codexModelRegistry, chatCompletionsFn }, { body: { model: "synthetic-chat", input: "test", ...extra } });
    assert.equal(response.status, 200);
  }
  assert.equal(Object.hasOwn(sent[0], "prompt_cache_key"), false);assert.equal(Object.hasOwn(sent[0], "prompt_cache_retention"), false);
  assert.equal(sent[1].prompt_cache_key, "cache-key");assert.equal(sent[1].prompt_cache_retention, "24h");
});

test("HTTP Chat preserves marked cache blocks beside tools and reasoning only on its declared model", async () => {
  const codexModelRegistry = { models: { data: [{ id: "synthetic-chat", capabilities: { supports: { prompt_cache_breakpoint: true } } }] } };
  const sent = [], body = { model: "synthetic-chat", input: [{ role: "system", content: "keep first" }, { role: "user", content: [{ type: "input_text", text: "cached", cache_control: { type: "ephemeral" } }] }],
    tools: [{ type: "function", name: "read", parameters: { type: "object" } }], reasoning: { effort: "high" } };
  const chatCompletionsFn = async value => { sent.push(value);return Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }); };
  for (const model of ["synthetic-chat", "other-chat"]) {
    const result = await invokeAdapter({ codexModelRegistry, chatCompletionsFn }, { body: { ...body, model } });assert.equal(result.status, 200);
  }
  assert.deepEqual(sent[0].messages[0], { role: "system", content: "keep first" });
  assert.deepEqual(sent[0].messages[1].content[0].prompt_cache_breakpoint, { mode: "explicit" });
  assert.equal(sent[0].reasoning_effort, "high");assert.equal(sent[0].tools.length, 1);
  assert.equal(sent[1].messages[1].content, "cached");assert.equal(JSON.stringify(sent[1]).includes("prompt_cache_breakpoint"), false);
});

test("HTTP non-stream Responses conversion preserves upstream error status", async () => {
  const streamPerformanceMetrics = createStreamPerformanceMetrics();
  const response = await invokeAdapter({
    streamPerformanceMetrics,
    chatCompletionsFn: async () => new Response(JSON.stringify({ error: { message: "denied" } }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    }),
  }, {
    body: { model: "gpt-4o", input: "hello", stream: false },
  });

  assert.equal(response.status, 403);
  assert.deepEqual(JSON.parse(response.text), { error: { message: "denied" } });
  const outcomes = streamPerformanceMetrics.snapshot().by_route.responses.terminal_outcomes;
  assert.equal(outcomes.totals.unknown, 1);
  assert.equal(outcomes.by_origin.upstream_http.unknown, 1);
  assert.equal(outcomes.by_model["gpt-4o"].unknown, 1);
});

test("HTTP non-stream Responses conversion returns text, tools, and usage", async () => {
  let upstreamBody;
  const previousDisableUsage = process.env.CCDX_DISABLE_USAGE;
  process.env.CCDX_DISABLE_USAGE = "1";
  let response;
  try {
    response = await invokeAdapter({
      chatCompletionsFn: async (body) => {
        upstreamBody = body;
        return new Response(JSON.stringify({
          id: "chatcmpl_ok",
          model: "gpt-4o",
          choices: [{
            message: {
              role: "assistant",
              content: "done",
              tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }],
            },
          }],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
    }, {
      body: { model: "gpt-4o", input: "hello", stream: false },
    });
  } finally {
    if (previousDisableUsage === undefined) delete process.env.CCDX_DISABLE_USAGE;
    else process.env.CCDX_DISABLE_USAGE = previousDisableUsage;
  }

  const data = JSON.parse(response.text);
  assert.equal(response.status, 200);
  assert.equal(upstreamBody.stream, false);
  assert.deepEqual(data.output.map((item) => item.type), ["message", "function_call"]);
  assert.deepEqual(data.usage, { input_tokens: 11, output_tokens: 7, total_tokens: 18 });
});

test("HTTP non-stream Chat length finish reason returns incomplete without dropping partial text", async () => {
  const streamPerformanceMetrics = createStreamPerformanceMetrics();
  const response = await invokeAdapter({
    streamPerformanceMetrics,
    chatCompletionsFn: async () => Response.json({
      model: "gpt-4o",
      choices: [{ message: { role: "assistant", content: "partial" }, finish_reason: "length" }],
    }),
  }, { body: { model: "gpt-4o", input: "continue", stream: false } });
  const data = JSON.parse(response.text);
  assert.equal(response.status, 200);
  assert.equal(data.status, "incomplete");
  assert.deepEqual(data.incomplete_details, { reason: "max_output_tokens" });
  assert.equal(data.output[0].content[0].text, "partial");
  assert.equal(data.output[0].status, "incomplete");
  const outcomes = streamPerformanceMetrics.snapshot().by_route.responses.terminal_outcomes;
  assert.equal(outcomes.totals.incomplete, 1);
  assert.equal(outcomes.by_model["gpt-4o"].incomplete, 1);
});

test("HTTP Responses chat bridge applies q82, q75, and q65 before forwarding", async () => {
  const original = `data:image/png;base64,${Buffer.alloc(3000, 7).toString("base64")}`;
  const qualities = [];
  let upstreamBody;
  const response = await invokeAdapter({
    responsesPayloadOptions: {
      maxBytes: 1000,
      profiles: [
        { maxDim: 1600, quality: 75 },
        { maxDim: 1280, quality: 65 },
      ],
      optimizeImage: async (dataUrl, options) => {
        qualities.push(options.quality);
        const raw = Buffer.from(dataUrl.split(",", 2)[1], "base64");
        const ratio = options.quality === 82 ? 0.8 : options.quality === 75 ? 0.6 : 0.1;
        return `data:image/webp;base64,${Buffer.alloc(Math.floor(raw.length * ratio), 8).toString("base64")}`;
      },
    },
    chatCompletionsFn: async (body, { bodyText }) => {
      upstreamBody = body;
      assert.equal(bodyText, JSON.stringify(body));
      return new Response(JSON.stringify({
        id: "chatcmpl_budget_ok",
        model: "gpt-4o",
        choices: [{ message: { role: "assistant", content: "done" } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  }, {
    body: {
      model: "gpt-4o",
      stream: false,
      input: [{
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: original }],
      }],
    },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(qualities, [82, 75, 65]);
  assert.ok(Buffer.byteLength(JSON.stringify(upstreamBody)) <= 1000);
  assert.match(upstreamBody.messages[0].content[0].image_url.url, /^data:image\/webp;base64,/);
});

test("HTTP streaming Responses chat bridge reuses the exact prepared body text", async () => {
  let upstreamCalls = 0;
  const response = await invokeAdapter({
    chatCompletionsFn: async (body, { bodyText }) => {
      upstreamCalls += 1;
      assert.equal(body.stream, true);
      assert.equal(body.stream_options.include_usage, true);
      assert.equal(bodyText, JSON.stringify(body));
      return new Response("data: [DONE]\n\n", {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  }, {
    body: { model: "gpt-4o", stream: true, input: "hello stream" },
  });

  assert.equal(response.status, 200);
  assert.equal(upstreamCalls, 1);
  assert.match(response.text, /response\.completed/);
});

test("HTTP Responses chat bridge trims historical tool output before forwarding", async () => {
  clearResponseHistoryForTests();
  const history = prepareResponsesRequest({
    model: "gpt-4o",
    input: [
      { type: "function_call", call_id: "call_large", name: "lookup", arguments: "{}" },
      { type: "function_call_output", call_id: "call_large", output: "x".repeat(4000) },
    ],
  });
  rememberResponseHistory(history, { id: "resp_chat_budget_history", status: "completed", output: [] });

  let upstreamBody;
  const response = await invokeAdapter({
    responsesPayloadOptions: { maxBytes: 700, profiles: [] },
    chatCompletionsFn: async (body) => {
      upstreamBody = body;
      return new Response(JSON.stringify({
        id: "chatcmpl_trimmed_history",
        model: "gpt-4o",
        choices: [{ message: { role: "assistant", content: "done" } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  }, {
    body: {
      model: "gpt-4o",
      stream: false,
      previous_response_id: "resp_chat_budget_history",
      input: "continue",
    },
  });

  assert.equal(response.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(upstreamBody)) <= 700);
  assert.match(upstreamBody.messages.find((message) => message.role === "tool").content, /earlier tool output omitted/);
  clearResponseHistoryForTests();
});

test("HTTP Responses strips target-bound encrypted history before a streaming Chat route change", async () => {
  clearResponseHistoryForTests();
  try {
    const root = await invokeAdapter({
      responsesFn: async () => Response.json({
        id: "resp_http_affinity_root",
        status: "completed",
        output: [
          { type: "reasoning", id: "rs_http", encrypted_content: "http-cipher", summary: [] },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "visible history" }],
          },
        ],
      }),
    }, {
      body: { model: "gpt-5.6-sol", input: "start" },
    });
    assert.equal(root.status, 200);

    let chatRequest;
    const continuation = await invokeAdapter({
      chatCompletionsFn: async (body) => {
        chatRequest = structuredClone(body);
        return new Response([
          'data: {"model":"gpt-4o","choices":[{"delta":{"content":"continued"}}]}',
          "",
          "data: [DONE]",
          "",
        ].join("\n"), { headers: { "Content-Type": "text/event-stream" } });
      },
    }, {
      body: {
        model: "gpt-4o",
        stream: true,
        previous_response_id: "resp_http_affinity_root",
        input: "continue",
      },
    });

    assert.equal(continuation.status, 200);
    assert.match(continuation.text, /response\.completed/);
    assert.equal(JSON.stringify(chatRequest).includes("encrypted_content"), false);
    assert.equal(JSON.stringify(chatRequest).includes("visible history"), true);
    assert.equal(JSON.stringify(chatRequest).includes("continue"), true);
  } finally {
    clearResponseHistoryForTests();
  }
});

test("HTTP non-stream Responses chat bridge rejects an irreducible oversized body locally", async () => {
  await assertChatBridgeRejectsOversizedCurrentInput(false);
});

test("HTTP streaming Responses chat bridge rejects an irreducible oversized body locally", async () => {
  await assertChatBridgeRejectsOversizedCurrentInput(true);
});

test("HTTP non-stream Responses chat bridge returns structured 502 on invalid JSON payloads", async () => {
  for (const body of ["<html>bad gateway</html>", "[]", "\"text\"",
    JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: "call_missing_fn" }] } }] })]) {
    const result = await invokeAdapter({
      chatCompletionsFn: async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } }),
    }, {
      body: { model: "gpt-4o", stream: false, input: "hello" },
    });
    assert.equal(result.status, 502);
    assert.equal(JSON.parse(result.text).error.code, "ccdx_invalid_responses_response");
  }
});

test("resolveProvider maps providerPreference auto_review_model and auto_review_effort", async () => {
  const { createResponsesHandler } = await import("../src/responses-handler.mjs");
  const { createRoutePlan } = await import("../src/route-plan.mjs");
  const { EventEmitter } = await import("node:events");
  let upstreamBody;
  const customProvider = {
    id: "custom-test",
    compatibility: {},
    applyRequestPolicies() {},
    selectModel(_body, { upstreamModel }) {
      return { upstreamModel, forceResponses: true };
    },
    route(_body, { upstreamModel, surface }) {
      return createRoutePlan({ disposition: "relay", origin: "ccdx", profile: "custom", protocol: "openai-responses", model: upstreamModel, surface });
    },
    registry: {
      find: async (id) => ({ id, supported_endpoints: ["/responses"], model_picker_enabled: true, policy: { state: "enabled" } }),
    },
    client: {
      responses: async (body) => {
        upstreamBody = structuredClone(body);
        return Response.json({ id: "resp_review", status: "completed", output: [] });
      },
      responsesCompact: async () => Response.json({ id: "resp_compact", status: "completed", output: [] }),
      chatCompletions: async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
      getCachedModelEndpoints: () => ["/responses"],
    },
  };
  const handler = createResponsesHandler({
    acquireRequest: () => () => {},
    resolveProvider: () => customProvider,
    providerPreference: () => ({ auto_review_model: "gpt-review-custom", auto_review_effort: "medium" }),
    keepaliveIntervalMs: 5000,
    requestBodyTimeoutMs: 5000,
    streamHandshakeTimeoutMs: 5000,
    streamIdleTimeoutMs: 5000,
    upstreamTimeoutMs: 5000,
  });
  const req = Readable.from([Buffer.from(JSON.stringify({ model: "codex-auto-review", stream: false, input: "review this" }))]);
  req.method = "POST";
  req.url = "/v1/responses";
  req.headers = { "content-type": "application/json" };
  const res = new EventEmitter();
  res.destroyed = false; res.writableEnded = false; res.headersSent = false; res.statusCode = 200;
  res.setHeader = () => {};
  res.writeHead = (code) => { res.statusCode = code; res.headersSent = true; return res; };
  res.end = () => { res.writableEnded = true; res.emit("finish"); };
  await handler(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(upstreamBody.model, "gpt-review-custom");
  assert.equal(upstreamBody.reasoning?.effort, "medium");
});

function statelessScreenshotHistory(turns, payloadBytes = 500, { trailingTextOnly = false } = {}) {
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "inspect screenshots" }] },
  ];
  for (let turn = 1; turn <= turns; turn += 1) {
    input.push(
      { type: "function_call", call_id: `call_${turn}`, name: "cua_repl", arguments: JSON.stringify({ step: turn }) },
      {
        type: "function_call_output",
        call_id: `call_${turn}`,
        output: [{
          type: "input_image",
          image_url: `data:image/jpeg;base64,${Buffer.alloc(payloadBytes, turn).toString("base64")}`,
        }],
      },
    );
  }
  if (trailingTextOnly) {
    input.push(
      { type: "function_call", call_id: `call_${turns + 1}`, name: "cua_repl", arguments: "{}" },
      { type: "function_call_output", call_id: `call_${turns + 1}`, output: "latest text tool output" },
    );
  }
  return input;
}

function countChatImages(chatBody) {
  let count = 0;
  const countParts = (parts) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (part?.type === "image_url" || part?.type === "input_image" || part?.type === "image") count += 1;
    }
  };
  for (const message of chatBody?.messages || []) {
    if (Array.isArray(message?.content)) {
      countParts(message.content);
    } else if (typeof message?.content === "string" && message.content.startsWith("[")) {
      try { countParts(JSON.parse(message.content)); } catch {}
    }
  }
  return count;
}

test("HTTP Responses enforces model capabilities.limits.vision.max_prompt_images on Chat and native routes", async () => {
  const neonModel = {
    id: "gemini-4-neon",
    supported_endpoints: ["/chat/completions"],
    capabilities: {
      supports: { vision: true },
      limits: { vision: { max_prompt_images: 10 } },
    },
  };
  let chatUpstreamBody;
  const chatResponse = await invokeAdapter({
    modelRegistry: { models: { data: [neonModel] } },
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    responsesPayloadOptions: { optimizeImage: async (url) => url },
    chatCompletionsFn: async (body) => {
      chatUpstreamBody = structuredClone(body);
      return Response.json({
        id: "chatcmpl_neon_cap",
        model: "gemini-4-neon",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      });
    },
  }, {
    body: {
      model: "gemini-4-neon",
      stream: false,
      input: statelessScreenshotHistory(12, 64),
    },
  });

  assert.equal(chatResponse.status, 200);
  assert.equal(countChatImages(chatUpstreamBody), 10);
  const newestImage = `data:image/jpeg;base64,${Buffer.alloc(64, 12).toString("base64")}`;
  const oldestImage = `data:image/jpeg;base64,${Buffer.alloc(64, 1).toString("base64")}`;
  assert.equal(JSON.stringify(chatUpstreamBody).includes(newestImage), true);
  assert.equal(JSON.stringify(chatUpstreamBody).includes(oldestImage), false);

  const nativeModel = {
    id: "gpt-5.6-sol",
    supported_endpoints: ["/responses"],
    capabilities: {
      supports: { vision: true },
      limits: { vision: { max_prompt_images: 4 } },
    },
  };
  let nativeUpstreamBody;
  const nativeResponse = await invokeAdapter({
    modelRegistry: { models: { data: [nativeModel] } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async (body) => {
      nativeUpstreamBody = structuredClone(body);
      return Response.json({ id: "resp_cap_ok", status: "completed", output: [] });
    },
  }, {
    body: {
      model: "gpt-5.6-sol",
      stream: false,
      input: statelessScreenshotHistory(7, 48),
    },
  });

  assert.equal(nativeResponse.status, 200);
  const keptNativeImages = nativeUpstreamBody.input
    .flatMap((item) => Array.isArray(item.output) ? item.output : [])
    .filter((part) => part?.type === "input_image");
  assert.equal(keptNativeImages.length, 4);
  assert.equal(keptNativeImages.at(-1).image_url, `data:image/jpeg;base64,${Buffer.alloc(48, 7).toString("base64")}`);
});

test("HTTP streaming Responses -> Chat recovers in-place from upstream HTTP 413 on stateless visual history and remembers ceiling", async () => {
  const imagePressure = createResponsesImagePressureController();
  const neonModel = {
    id: "gemini-4-neon",
    supported_endpoints: ["/chat/completions"],
    capabilities: { supports: { vision: true } },
  };
  const gatewayLimitBytes = 7500;
  const attempts = [];
  const adapterOptions = {
    imagePressure,
    modelRegistry: { models: { data: [neonModel] } },
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    responsesPayloadOptions: {
      optimizeImage: async (url, { quality }) => {
        if (quality === 82) return url;
        const shrinkBytes = quality === 75 ? 360 : 280;
        const tag = url.slice(-4);
        return `data:image/webp;base64,${Buffer.from(`${tag}:${"w".repeat(shrinkBytes)}`).toString("base64")}`;
      },
    },
    chatCompletionsFn: async (body, { bodyText }) => {
      const bytes = Buffer.byteLength(bodyText || JSON.stringify(body));
      attempts.push({ bytes, images: countChatImages(body), body: structuredClone(body) });
      if (bytes > gatewayLimitBytes) {
        return new Response("Request Entity Too Large", {
          status: 413,
          headers: { "Content-Type": "text/plain" },
        });
      }
      return new Response([
        'data: {"id":"chatcmpl_413_ok","model":"gemini-4-neon","choices":[{"delta":{"content":"recovered"}}]}',
        "",
        "data: [DONE]",
        "",
      ].join("\n"), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  };

  const first = await invokeAdapter(adapterOptions, {
    headers: { session_id: "codex-cua-thread-1" },
    body: {
      model: "gemini-4-neon",
      stream: true,
      input: statelessScreenshotHistory(11, 500, { trailingTextOnly: true }),
    },
  });

  assert.equal(first.status, 200);
  assert.match(first.text, /response\.completed/);
  assert.match(first.text, /recovered/);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].bytes > gatewayLimitBytes);
  assert.ok(attempts[1].bytes <= gatewayLimitBytes);
  assert.ok(attempts[1].images < attempts[0].images);
  assert.ok(attempts[1].images >= 1);
  assert.equal(JSON.stringify(attempts[1].body).includes("latest text tool output"), true);
  assert.equal(imagePressure.snapshot().active_payload_ceilings, 1);
  assert.equal(imagePressure.snapshot().payload_413_recorded, 1);
  assert.equal(imagePressure.snapshot().payload_413_adaptations, 1);

  // Follow-up turn on the same stateless session proactively fits under the learned ceiling without hitting 413.
  const second = await invokeAdapter(adapterOptions, {
    headers: { session_id: "codex-cua-thread-1" },
    body: {
      model: "gemini-4-neon",
      stream: true,
      input: statelessScreenshotHistory(12, 500),
    },
  });

  assert.equal(second.status, 200);
  assert.match(second.text, /response\.completed/);
  assert.equal(attempts.length, 3);
  assert.ok(attempts[2].bytes <= gatewayLimitBytes);
  assert.equal(imagePressure.snapshot().payload_413_recorded, 1);
  assert.equal(imagePressure.snapshot().payload_413_adaptations, 2);
});

test("HTTP streaming Responses -> Chat steps down across two 413 retries when gateway ceiling is far below initial payload", async () => {
  const attempts = [];
  const strictLimitBytes = 4200;
  const response = await invokeAdapter({
    responsesPayloadOptions: {
      optimizeImage: async (url) => url,
    },
    chatCompletionsFn: async (body, { bodyText }) => {
      const bytes = Buffer.byteLength(bodyText || JSON.stringify(body));
      attempts.push({ bytes, images: countChatImages(body) });
      if (bytes > strictLimitBytes) {
        return new Response("Request Entity Too Large", {
          status: 413,
          headers: { "Content-Type": "text/plain" },
        });
      }
      return new Response('data: {"id":"chatcmpl_step2","model":"gpt-4o","choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  }, {
    body: {
      model: "gpt-4o",
      stream: true,
      input: statelessScreenshotHistory(11, 500, { trailingTextOnly: true }),
    },
  });

  assert.equal(response.status, 200);
  assert.match(response.text, /response\.completed/);
  assert.equal(attempts.length, 3);
  assert.ok(attempts[0].bytes > strictLimitBytes);
  assert.ok(attempts[1].bytes < attempts[0].bytes && attempts[1].bytes > strictLimitBytes);
  assert.ok(attempts[2].bytes <= strictLimitBytes);
  assert.ok(attempts[2].images < attempts[1].images);
});

test("HTTP non-streaming Responses -> Chat recovers from upstream HTTP 413 via oversize image profiles without repeating base q82", async () => {
  const qualities = [];
  const sentBytes = [];
  const response = await invokeAdapter({
    responsesPayloadOptions: {
      optimizeImage: async (url, { quality }) => {
        qualities.push(quality);
        if (quality === 82) return url;
        if (quality === 75) return `data:image/webp;base64,${"b".repeat(1200)}`;
        return `data:image/webp;base64,${"c".repeat(600)}`;
      },
    },
    chatCompletionsFn: async (body, { bodyText }) => {
      const bytes = Buffer.byteLength(bodyText || JSON.stringify(body));
      sentBytes.push(bytes);
      if (bytes > 1800) {
        return new Response("Request Entity Too Large", {
          status: 413,
          headers: { "Content-Type": "text/plain" },
        });
      }
      return Response.json({
        id: "chatcmpl_413_nonstream",
        model: "gpt-4o",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "shrunk" } }],
      });
    },
  }, {
    body: {
      model: "gpt-4o",
      stream: false,
      input: [{
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: `data:image/png;base64,${"a".repeat(2400)}` }],
      }],
    },
  });

  assert.equal(response.status, 200);
  assert.equal(sentBytes.length, 2);
  assert.ok(sentBytes[0] > 1800);
  assert.ok(sentBytes[1] <= 1800);
  assert.deepEqual(qualities, [82, 75]);
});

test("HTTP Responses -> Chat forwards unshrinkable or non-image upstream HTTP 413 without useless retries", async () => {
  let textCalls = 0;
  const text413 = await invokeAdapter({
    chatCompletionsFn: async () => {
      textCalls += 1;
      return new Response("Request Entity Too Large", {
        status: 413,
        headers: { "Content-Type": "text/plain" },
      });
    },
  }, {
    body: { model: "gpt-4o", stream: false, input: "single turn text" },
  });
  assert.equal(text413.status, 413);
  assert.equal(text413.text, "Request Entity Too Large");
  assert.equal(textCalls, 1);

  let imageCalls = 0;
  const unshrinkableImage413 = await invokeAdapter({
    responsesPayloadOptions: {
      optimizeImage: async (url) => url,
    },
    chatCompletionsFn: async () => {
      imageCalls += 1;
      return new Response("Upstream 413 unchanged", {
        status: 413,
        headers: { "Content-Type": "text/plain" },
      });
    },
  }, {
    body: {
      model: "gpt-4o",
      stream: true,
      input: [{
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: `data:image/png;base64,${"z".repeat(400)}` }],
      }],
    },
  });
  assert.equal(unshrinkableImage413.status, 413);
  assert.equal(unshrinkableImage413.text, "Upstream 413 unchanged");
  assert.equal(imageCalls, 1);
});

test("HTTP Responses -> Chat scopes learned 413 byte ceilings by provider, deployment profile, and upstream model", async () => {
  const imagePressure = createResponsesImagePressureController();
  const seen = [];
  const makeChatClient = (sourceLabel, limitBytesForModel = () => 0) => ({
    getCachedModelEndpoints: () => ["/chat/completions"],
    responses: async () => { throw new Error("unexpected responses call"); },
    responsesCompact: async () => { throw new Error("unexpected compact call"); },
    chatCompletions: async (body, { bodyText } = {}) => {
      const bytes = Buffer.byteLength(bodyText || JSON.stringify(body));
      const images = countChatImages(body);
      seen.push({ sourceLabel, model: body.model, bytes, images });
      const limitBytes = limitBytesForModel(body.model);
      if (limitBytes && bytes > limitBytes) {
        return new Response("Request Entity Too Large", {
          status: 413,
          headers: { "Content-Type": "text/plain" },
        });
      }
      return Response.json({
        id: `chatcmpl_${sourceLabel}_${body.model}`,
        model: body.model,
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      });
    },
  });

  const providerA = createGithubProvider({
    client: makeChatClient("github-a", (model) => (model === "gpt-4o" ? 6000 : 0)),
    profileId: "github-profile-a",
  });
  const providerADeployB = createGithubProvider({
    client: makeChatClient("github-b"),
    profileId: "github-profile-b",
  });
  const providerCustom = {
    ...createGithubProvider({
      client: makeChatClient("api-custom"),
      profileId: "api-profile-1",
    }),
    id: "api_custom",
  };
  let activeProvider = providerA;
  const adapterOptions = {
    imagePressure,
    providerRuntime: {
      current: () => activeProvider,
      resolveCodex: () => activeProvider,
    },
    responsesPayloadOptions: {
      optimizeImage: async (url) => url,
    },
  };
  const sharedHeaders = { session_id: "shared-stateless-session" };

  // 1. gpt-4o on providerA hits 413 with 10 screenshots and recovers by dropping historical images.
  const r1 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o", stream: false, input: statelessScreenshotHistory(10, 500) },
  });
  assert.equal(r1.status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].images, 10);
  assert.ok(seen[1].images < 10 && seen[1].bytes <= 6000);

  // 2. Switching upstream model to gpt-4o-mini with the SAME session_id must NOT inherit gpt-4o's ceiling.
  const r2 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o-mini", stream: false, input: statelessScreenshotHistory(10, 500) },
  });
  assert.equal(r2.status, 200);
  assert.equal(seen.length, 3);
  assert.equal(seen[2].sourceLabel, "github-a");
  assert.equal(seen[2].model, "gpt-4o-mini");
  assert.equal(seen[2].images, 10);

  // 3. Switching deployment profile (same provider id & model & session_id) must NOT inherit profile-a's ceiling.
  activeProvider = providerADeployB;
  const r3 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o", stream: false, input: statelessScreenshotHistory(10, 500) },
  });
  assert.equal(r3.status, 200);
  assert.equal(seen.length, 4);
  assert.equal(seen[3].sourceLabel, "github-b");
  assert.equal(seen[3].images, 10);

  // 4. Switching provider source (same model & session_id) must NOT inherit github-a's ceiling.
  activeProvider = providerCustom;
  const r4 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o", stream: false, input: statelessScreenshotHistory(10, 500) },
  });
  assert.equal(r4.status, 200);
  assert.equal(seen.length, 5);
  assert.equal(seen[4].sourceLabel, "api-custom");
  assert.equal(seen[4].images, 10);

  // 5. Returning to the original providerA + gpt-4o + same session_id proactively applies its learned ceiling on attempt 1.
  activeProvider = providerA;
  const r5 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o", stream: false, input: statelessScreenshotHistory(10, 500) },
  });
  assert.equal(r5.status, 200);
  assert.equal(seen.length, 6);
  assert.equal(seen[5].sourceLabel, "github-a");
  assert.equal(seen[5].model, "gpt-4o");
  assert.ok(seen[5].images < 10 && seen[5].bytes <= 6000);
});

test("HTTP Responses -> Chat scopes stateless visual timeout recovery by provider, deployment profile, and upstream model", async () => {
  const imagePressure = createResponsesImagePressureController();
  const seen = [];
  let fail408OnProviderAGpt4o = true;
  const makeClient = (sourceLabel) => ({
    getCachedModelEndpoints: () => ["/chat/completions"],
    responses: async () => { throw new Error("unexpected responses call"); },
    responsesCompact: async (body) => Response.json({
      id: "cmp_route_scoped",
      object: "response.compaction",
      status: "completed",
      model: body.model,
      output: [{ type: "compaction", encrypted_content: "compact-token" }],
    }),
    chatCompletions: async (body) => {
      const images = countChatImages(body);
      seen.push({ sourceLabel, model: body.model, images });
      if (sourceLabel === "github-a" && body.model === "gpt-4o" && fail408OnProviderAGpt4o) {
        fail408OnProviderAGpt4o = false;
        return Response.json({ error: { message: "request timed out" } }, { status: 408 });
      }
      return Response.json({
        id: `chatcmpl_408_${sourceLabel}_${body.model}`,
        model: body.model,
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      });
    },
  });

  const providerA = createGithubProvider({
    client: makeClient("github-a"),
    profileId: "github-profile-a",
  });
  const providerADeployB = createGithubProvider({
    client: makeClient("github-b"),
    profileId: "github-profile-b",
  });
  const providerCustom = {
    ...createGithubProvider({
      client: makeClient("api-custom"),
      profileId: "api-profile-1",
    }),
    id: "api_custom",
  };
  let activeProvider = providerA;
  const adapterOptions = {
    imagePressure,
    providerRuntime: {
      current: () => activeProvider,
      resolveCodex: () => activeProvider,
    },
    responsesPayloadOptions: {
      optimizeImage: async (url) => url,
    },
  };
  const sharedHeaders = { session_id: "timeout-route-session" };
  const build30Screenshots = () => statelessScreenshotHistory(30, 128, { trailingTextOnly: true });

  // 1. gpt-4o on providerA receives normal pressure window (16 screenshots) and returns HTTP 408.
  const r1 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o", stream: false, input: build30Screenshots() },
  });
  assert.equal(r1.status, 408);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].images, 16);
  assert.equal(imagePressure.snapshot().active_recovery_trees, 1);

  // 2. Same session_id on gpt-4o-mini must stay in normal pressure mode (16 screenshots), NOT recovery mode (8).
  const r2 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o-mini", stream: false, input: build30Screenshots() },
  });
  assert.equal(r2.status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].sourceLabel, "github-a");
  assert.equal(seen[1].model, "gpt-4o-mini");
  assert.equal(seen[1].images, 16);

  // 3. Same session_id + model on a different deployment profile must stay in normal pressure mode (16 screenshots).
  activeProvider = providerADeployB;
  const r3 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o", stream: false, input: build30Screenshots() },
  });
  assert.equal(r3.status, 200);
  assert.equal(seen.length, 3);
  assert.equal(seen[2].sourceLabel, "github-b");
  assert.equal(seen[2].images, 16);

  // 4. Same session_id + model on a different provider must stay in normal pressure mode (16 screenshots).
  activeProvider = providerCustom;
  const r4 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o", stream: false, input: build30Screenshots() },
  });
  assert.equal(r4.status, 200);
  assert.equal(seen.length, 4);
  assert.equal(seen[3].sourceLabel, "api-custom");
  assert.equal(seen[3].images, 16);

  // 5. Returning to the original providerA + gpt-4o route with the same session_id applies recovery mode (8 screenshots).
  activeProvider = providerA;
  const r5 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o", stream: false, input: build30Screenshots() },
  });
  assert.equal(r5.status, 200);
  assert.equal(seen.length, 5);
  assert.equal(seen[4].sourceLabel, "github-a");
  assert.equal(seen[4].model, "gpt-4o");
  assert.equal(seen[4].images, 8);

  // 6. Compaction on the same session_id clears route-scoped recovery state so the next gpt-4o turn returns to 16.
  const compacted = await invokeAdapter(adapterOptions, {
    url: "/v1/responses/compact",
    headers: sharedHeaders,
    body: { model: "gpt-4o", input: build30Screenshots() },
  });
  assert.equal(compacted.status, 200);
  assert.equal(imagePressure.snapshot().active_recovery_trees, 0);

  const r6 = await invokeAdapter(adapterOptions, {
    headers: sharedHeaders,
    body: { model: "gpt-4o", stream: false, input: build30Screenshots() },
  });
  assert.equal(r6.status, 200);
  assert.equal(seen.length, 6);
  assert.equal(seen[5].images, 16);
});

test("HTTP Responses -> Chat keeps multi-turn non-image 413s out of visual recovery and preserves historical text under visual ceilings", async () => {
  const imagePressure = createResponsesImagePressureController();
  const largeHistoricalText = `PRIOR_TOOL_TEXT:${"x".repeat(4500)}`;
  const buildTextOnlyMultiTurnInput = () => [
    { type: "message", role: "user", content: [{ type: "input_text", text: "inspect logs" }] },
    { type: "function_call", call_id: "call_text_1", name: "read_logs", arguments: "{}" },
    { type: "function_call_output", call_id: "call_text_1", output: largeHistoricalText },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checked the logs." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "summarize the error" }] },
  ];

  // 1. Multi-turn stateless text-only 413 passes through untouched without retrying or omitting text.
  const textAttempts = [];
  const text413 = await invokeAdapter({
    imagePressure,
    chatCompletionsFn: async (body, { bodyText }) => {
      textAttempts.push(bodyText || JSON.stringify(body));
      return new Response("Text payload too large", {
        status: 413,
        headers: { "Content-Type": "text/plain" },
      });
    },
  }, {
    headers: { session_id: "text-only-session" },
    body: { model: "gpt-4o", stream: false, input: buildTextOnlyMultiTurnInput() },
  });
  assert.equal(text413.status, 413);
  assert.equal(text413.text, "Text payload too large");
  assert.equal(textAttempts.length, 1);
  assert.equal(textAttempts[0].includes(largeHistoricalText), true);
  assert.equal(textAttempts[0].includes("earlier tool output omitted"), false);
  assert.equal(imagePressure.snapshot().payload_413_recorded, 0);

  // 2. Mixed request (historical image + large historical text tool output) hitting 413 drops ONLY the image, never the text.
  const mixedAttempts = [];
  const mixedSessionHeaders = { session_id: "mixed-visual-session" };
  const mixedInput = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "inspect screenshot and logs" }] },
    { type: "function_call", call_id: "call_img_1", name: "screenshot", arguments: "{}" },
    {
      type: "function_call_output",
      call_id: "call_img_1",
      output: [{ type: "input_image", image_url: `data:image/png;base64,${"i".repeat(1200)}` }],
    },
    { type: "function_call", call_id: "call_text_1", name: "read_logs", arguments: "{}" },
    { type: "function_call_output", call_id: "call_text_1", output: largeHistoricalText },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reviewed both." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "what failed?" }] },
  ];
  const mixedAdapterOptions = {
    imagePressure,
    responsesPayloadOptions: {
      optimizeImage: async (url) => url,
    },
    chatCompletionsFn: async (body, { bodyText }) => {
      const text = bodyText || JSON.stringify(body);
      mixedAttempts.push({ bytes: Buffer.byteLength(text), images: countChatImages(body), text });
      if (countChatImages(body) > 0) {
        return new Response("Too large with image", { status: 413, headers: { "Content-Type": "text/plain" } });
      }
      return Response.json({
        id: "chatcmpl_mixed_ok",
        model: "gpt-4o",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "recovered" } }],
      });
    },
  };
  const mixedResult = await invokeAdapter(mixedAdapterOptions, {
    headers: mixedSessionHeaders,
    body: { model: "gpt-4o", stream: false, input: mixedInput },
  });
  assert.equal(mixedResult.status, 200);
  assert.equal(mixedAttempts.length, 2);
  assert.equal(mixedAttempts[0].images, 1);
  assert.equal(mixedAttempts[1].images, 0);
  assert.equal(mixedAttempts[1].text.includes(largeHistoricalText), true);
  assert.equal(mixedAttempts[1].text.includes("earlier tool output omitted"), false);

  // 3. A subsequent text-only multi-turn request on the SAME session and route ignores the learned visual ceiling.
  const followUpTextAttempts = [];
  const followUpResult = await invokeAdapter({
    imagePressure,
    chatCompletionsFn: async (body, { bodyText }) => {
      followUpTextAttempts.push(bodyText || JSON.stringify(body));
      return Response.json({
        id: "chatcmpl_text_followup",
        model: "gpt-4o",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      });
    },
  }, {
    headers: mixedSessionHeaders,
    body: {
      model: "gpt-4o",
      stream: false,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "inspect bigger logs" }] },
        { type: "function_call", call_id: "call_text_2", name: "read_logs", arguments: "{}" },
        { type: "function_call_output", call_id: "call_text_2", output: `BIGGER_TEXT:${"y".repeat(9000)}` },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Read." }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "next?" }] },
      ],
    },
  });
  assert.equal(followUpResult.status, 200);
  assert.equal(followUpTextAttempts.length, 1);
  assert.equal(followUpTextAttempts[0].includes(`BIGGER_TEXT:${"y".repeat(9000)}`), true);
  assert.equal(followUpTextAttempts[0].includes("earlier tool output omitted"), false);
});

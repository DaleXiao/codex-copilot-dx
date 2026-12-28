import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { createGithubProvider } from "../src/providers/github.mjs";
import { createContextCompactionService } from "../src/context-compaction.mjs";
import { createSourceAdmission } from "../src/source-admission.mjs";
import { clearResponseHistoryForTests } from "../src/response-history.mjs";
import { classifyUpstreamError, safeUpstreamReason } from "../src/safe-upstream-error.mjs";

const serviceInput = () => ({
  body: {
    model: "gpt-99",
    input: [
      { type: "message", role: "user", content: "keep requirements" },
      { type: "message", role: "assistant", content: "verified old work" },
      { type: "message", role: "user", content: "continue" },
    ],
  },
  protocol: "responses",
  scope: "client:source:revision:gpt-99",
  source: "api_test",
  client: "codex",
  key: "k".repeat(64),
  inputLimit: 16000,
});

test("Responses compaction passes through 404 model_not_found verbatim without summarizing or caching unavailable", async () => {
  const service = createContextCompactionService({ recordUsageFn() {} });
  const payload = { error: { code: "model_not_found", message: "The model 'gpt-99' does not exist" } };
  const upstream = Response.json(payload, { status: 404 });
  const forwarded = [];
  let summaries = 0;
  let nativeCalls = 0;

  const result = await service.run({
    ...serviceInput(),
    native: async (_body, options) => {
      nativeCalls++;
      options.onUpstreamErrorHeaders?.(404);
      return upstream;
    },
    summarize: async () => {
      summaries++;
      return { text: "must not run" };
    },
    options: { onUpstreamErrorHeaders: status => forwarded.push(status) },
  });

  assert.strictEqual(result, upstream);
  assert.equal(result.status, 404);
  assert.equal(result.bodyUsed, false);
  assert.deepEqual(await result.json(), payload);
  assert.equal(nativeCalls, 1);
  assert.equal(summaries, 0);
  assert.deepEqual(forwarded, [404]);
  assert.equal(service.snapshot().failed_operations, 1);
  assert.equal(service.snapshot().summary_calls, 0);
  assert.deepEqual(service.snapshot().sources, []);

  // Subsequent request must still attempt native compaction (not cached as unavailable).
  const okResponse = Response.json({
    id: "resp_native_ok",
    object: "response.compaction",
    output: [{ type: "compaction", id: "cmp_native", encrypted_content: "vendor-ok" }],
  });
  const second = await service.run({
    ...serviceInput(),
    native: async () => {
      nativeCalls++;
      return okResponse;
    },
    summarize: async () => assert.fail("unexpected summary call"),
  });
  assert.strictEqual(second, okResponse);
  assert.equal(nativeCalls, 2);
});

test("Responses compaction 404 model_not_found does not poison existing http_accepted capability", async () => {
  const service = createContextCompactionService({ recordUsageFn() {} });
  const okResponse = Response.json({
    id: "resp_native_ok",
    object: "response.compaction",
    output: [{ type: "compaction", id: "cmp_native", encrypted_content: "vendor-ok" }],
  });

  assert.strictEqual(await service.run({
    ...serviceInput(),
    native: async () => okResponse,
    summarize: async () => assert.fail("unexpected summary call on native accept"),
  }), okResponse);

  const beforeSources = structuredClone(service.snapshot().sources);
  assert.equal(beforeSources.length, 1);
  assert.equal(beforeSources[0].native, "http_accepted");

  const payload = { error: { code: "model_not_found", message: "The model 'gpt-99' does not exist" } };
  const rejected = Response.json(payload, { status: 404 });
  const forwarded = [];
  let summaries = 0;

  const second = await service.run({
    ...serviceInput(),
    native: async (_body, options) => {
      options.onUpstreamErrorHeaders?.(404);
      return rejected;
    },
    summarize: async () => {
      summaries++;
      return { text: "must not run" };
    },
    options: { onUpstreamErrorHeaders: status => forwarded.push(status) },
  });

  assert.strictEqual(second, rejected);
  assert.equal(second.status, 404);
  assert.deepEqual(await second.json(), payload);
  assert.equal(summaries, 0);
  assert.deepEqual(forwarded, [404]);
  assert.equal(service.snapshot().failed_operations, 1);
  assert.equal(service.snapshot().summary_calls, 0);
  assert.deepEqual(service.snapshot().sources, beforeSources);
});

test("Responses compaction passes through explicit model, deployment, auth, and permission 404 JSON errors", async () => {
  const cases = [
    {
      label: "not_found_error with model not found message",
      payload: { error: { type: "not_found_error", message: "model: nonexistent-model not found" } },
    },
    {
      label: "deployment_not_found code and message",
      payload: { error: { code: "deployment_not_found", message: "The API deployment for this resource does not exist." } },
    },
    {
      label: "permission_denied code",
      payload: { error: { code: "permission_denied", message: "Access denied for model" } },
    },
    {
      label: "invalid_model upstream_code",
      payload: { error: { code: "ccdx_api_http_404", upstream_code: "invalid_model", message: "The source rejected the request." } },
    },
    {
      label: "authentication_error type",
      payload: { error: { type: "authentication_error", message: "Invalid credentials" } },
    },
    {
      label: "invalid_api_key code",
      payload: { error: { code: "invalid_api_key", message: "API key rejected" } },
    },
    {
      label: "unauthorized code",
      payload: { error: { code: "unauthorized", message: "Unauthorized" } },
    },
    {
      label: "access_denied code",
      payload: { error: { code: "access_denied", message: "Forbidden" } },
    },
    {
      label: "top-level error object with reversed not-found model message",
      payload: { message: "Does not exist: model gpt-99" },
    },
    {
      label: "problem+json content type with deployment_not_found",
      payload: { error: { code: "deployment_not_found", message: "Missing deployment" } },
      make: payload => new Response(JSON.stringify(payload), { status: 404, headers: { "content-type": "application/problem+json; charset=utf-8" } }),
    },
    {
      label: "structured model_not_found takes priority over /v1/responses/compact path diagnostic",
      payload: { error: { code: "model_not_found", message: "POST /v1/responses/compact: model 'gpt-99' does not exist" } },
    },
    {
      label: "structured model_not_found takes priority even when message mentions endpoint path",
      payload: { error: { code: "model_not_found", message: "Endpoint not found for /v1/responses/compact" } },
    },
    {
      label: "not_found_error with /v1/responses/compact path prefix and model not found message",
      payload: { error: { type: "not_found_error", message: "POST /v1/responses/compact: model 'nonexistent-model' not found" } },
    },
    {
      label: "deployment missing message mentioning /v1/responses/compact path",
      payload: { error: { type: "not_found_error", message: "The API deployment for POST /v1/responses/compact does not exist." } },
    },
    {
      label: "text/plain content type carrying JSON model_not_found",
      payload: { error: { code: "model_not_found", message: "The model 'gpt-99' does not exist" } },
      make: payload => new Response(JSON.stringify(payload), { status: 404 }),
    },
    {
      label: "compaction_unavailable paired with upstream_code model_not_found",
      payload: { error: { code: "compaction_unavailable", upstream_code: "model_not_found", message: "The model 'gpt-99' does not exist" } },
    },
    {
      label: "compaction_unavailable paired with type model_not_found",
      payload: { error: { code: "compaction_unavailable", type: "model_not_found", message: "Model not found" } },
    },
    {
      label: "compaction_unavailable paired with type deployment_not_found",
      payload: { error: { code: "compaction_unavailable", type: "deployment_not_found", message: "Deployment missing" } },
    },
    {
      label: "compaction_unavailable paired with type authentication_error",
      payload: { error: { code: "compaction_unavailable", type: "authentication_error", message: "Auth failed" } },
    },
    {
      label: "compaction_unavailable paired with type permission_denied",
      payload: { error: { code: "compaction_unavailable", type: "permission_denied", message: "Denied" } },
    },
    {
      label: "compaction_unavailable paired with type permission_error",
      payload: { error: { code: "compaction_unavailable", type: "permission_error", message: "Denied" } },
    },
    {
      label: "not_found_error with Invalid API key message",
      payload: { error: { type: "not_found_error", message: "Invalid API key" } },
    },
    {
      label: "not_found_error with Incorrect API key message",
      payload: { error: { type: "not_found_error", message: "Incorrect API key provided" } },
    },
    {
      label: "not_found_error with Authentication failed message",
      payload: { error: { type: "not_found_error", message: "Authentication failed" } },
    },
    {
      label: "not_found_error with Unauthorized message",
      payload: { error: { type: "not_found_error", message: "Unauthorized" } },
    },
    {
      label: "not_found_error with Unauthenticated message",
      payload: { error: { type: "not_found_error", message: "Unauthenticated" } },
    },
    {
      label: "not_found_error with Access denied message",
      payload: { error: { type: "not_found_error", message: "Access denied" } },
    },
    {
      label: "not_found_error with Permission denied message",
      payload: { error: { type: "not_found_error", message: "Permission denied" } },
    },
    {
      label: "not_found_error with Insufficient permissions message",
      payload: { error: { type: "not_found_error", message: "Insufficient permissions for this resource" } },
    },
    {
      label: "not_found_error with Forbidden message",
      payload: { error: { type: "not_found_error", message: "Forbidden" } },
    },
  ];

  for (const entry of cases) {
    const service = createContextCompactionService({ recordUsageFn() {} });
    const upstream = entry.make ? entry.make(entry.payload) : Response.json(entry.payload, { status: 404 });
    const forwarded = [];
    let summaries = 0;

    const result = await service.run({
      ...serviceInput(),
      native: async (_body, options) => {
        options.onUpstreamErrorHeaders?.(404);
        return upstream;
      },
      summarize: async () => {
        summaries++;
        return { text: "must not run" };
      },
      options: { onUpstreamErrorHeaders: status => forwarded.push(status) },
    });

    assert.strictEqual(result, upstream, entry.label);
    assert.equal(result.status, 404, entry.label);
    assert.deepEqual(await result.json(), entry.payload, entry.label);
    assert.equal(summaries, 0, entry.label);
    assert.deepEqual(forwarded, [404], entry.label);
    assert.equal(service.snapshot().failed_operations, 1, entry.label);
    assert.deepEqual(service.snapshot().sources, [], entry.label);
  }
});

test("Responses compaction falls back to summary and caches unavailable for route, plain, HTML, empty, and non-matching 404s", async () => {
  const cases = [
    {
      label: "plain text Not Found",
      make: () => new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } }),
    },
    {
      label: "HTML 404 page",
      make: () => new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } }),
    },
    {
      label: "empty string body",
      make: () => new Response("", { status: 404 }),
    },
    {
      label: "null body",
      make: () => new Response(null, { status: 404 }),
    },
    {
      label: "JSON Invalid URL (/v1/responses/compact)",
      make: () => Response.json({ error: { message: "Invalid URL (POST /v1/responses/compact)" } }, { status: 404 }),
    },
    {
      label: "JSON Unknown endpoint /v1/responses/compact",
      make: () => Response.json({ error: { type: "not_found_error", message: "Unknown endpoint /v1/responses/compact" } }, { status: 404 }),
    },
    {
      label: "JSON Route not found",
      make: () => Response.json({ error: { type: "not_found_error", message: "Route not found" } }, { status: 404 }),
    },
    {
      label: "model compaction endpoint not found still falls back",
      make: () => Response.json({ error: { type: "not_found_error", message: "Model compaction endpoint not found" } }, { status: 404 }),
    },
    {
      label: "JSON Not found still falls back",
      make: () => Response.json({ error: { type: "not_found_error", message: "Not found" } }, { status: 404 }),
    },
    {
      label: "route not found mentioning unauthorized still falls back",
      make: () => Response.json({ error: { type: "not_found_error", message: "Route not found: unauthorized" } }, { status: 404 }),
    },
    {
      label: "invalid URL mentioning access denied still falls back",
      make: () => Response.json({ error: { type: "not_found_error", message: "Invalid URL (POST /v1/responses/compact): access denied" } }, { status: 404 }),
    },
    {
      label: "sanitized ccdx_api_http_404 without non-fallback upstream_code falls back even if source name says Not Found",
      make: () => Response.json({
        type: "error",
        error: {
          type: "api_error",
          code: "ccdx_api_http_404",
          message: "The source rejected the request (HTTP 404); no recognised technical reason was returned. Source: Not Found Proxy. Model: gpt-99. API: responses.",
        },
      }, { status: 404 }),
    },
    {
      label: "compaction unsupported message for model still falls back",
      make: () => Response.json({ error: { message: "Compaction is not available for this model" } }, { status: 404 }),
    },
    {
      label: "custom mock response without .clone()",
      make: () => ({ status: 404, ok: false, headers: new Headers() }),
    },
  ];

  for (const entry of cases) {
    const service = createContextCompactionService({ recordUsageFn() {} });
    let nativeCalls = 0;
    let summaryCalls = 0;

    const first = await service.run({
      ...serviceInput(),
      native: async () => {
        nativeCalls++;
        return entry.make();
      },
      summarize: async () => {
        summaryCalls++;
        return { text: "fallback summary", usage: { input_tokens: 8, output_tokens: 3, input_tokens_details: { cached_tokens: 0 } } };
      },
    });

    assert.equal(first.status, 200, entry.label);
    const data = await first.json();
    assert.ok(data.output.some(item => item.type === "compaction" && item.encrypted_content.startsWith("ccdx-compaction-v1:")), entry.label);
    assert.equal(nativeCalls, 1, entry.label);
    assert.equal(summaryCalls, 1, entry.label);
    assert.equal(service.snapshot().sources.some(source => source.native === "unavailable"), true, entry.label);

    // Second run within 60s uses cached unavailable state without calling native again.
    const second = await service.run({
      ...serviceInput(),
      native: async () => {
        nativeCalls++;
        return entry.make();
      },
      summarize: async () => {
        summaryCalls++;
        return { text: "cached fallback summary", usage: { input_tokens: 8, output_tokens: 3, input_tokens_details: { cached_tokens: 0 } } };
      },
    });
    assert.equal(second.status, 200, entry.label);
    assert.equal(nativeCalls, 1, entry.label);
    assert.equal(summaryCalls, 2, entry.label);
  }
});

test("Responses compaction 404 with stalled never-ending stream body times out quickly and falls back without hanging", async () => {
  for (const mode of ["empty-stalled", "partial-json-stalled", "non-json-stalled"]) {
    const service = createContextCompactionService({ recordUsageFn() {} });
    let summaryCalls = 0;
    let cancelCalled = false;
    const started = performance.now();

    const response = await service.run({
      ...serviceInput(),
      native: async () => new Response(new ReadableStream({
        start(controller) {
          if (mode === "partial-json-stalled") controller.enqueue(Buffer.from('{"error":{"code":'));
          if (mode === "non-json-stalled") controller.enqueue(Buffer.from("Not Found"));
        },
        cancel() {
          cancelCalled = true;
          return new Promise(() => {});
        },
      }), { status: 404, headers: { "content-type": mode === "non-json-stalled" ? "text/plain" : "application/json" } }),
      summarize: async () => {
        summaryCalls++;
        return { text: "stalled fallback summary", usage: { input_tokens: 5, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } } };
      },
    });

    const elapsedMs = performance.now() - started;
    assert.equal(response.status, 200, mode);
    assert.equal(summaryCalls, 1, mode);
    assert.equal(cancelCalled, true, mode);
    assert.ok(elapsedMs < 1500, `expected bounded timeout for ${mode}, took ${elapsedMs}ms`);
    if (mode === "non-json-stalled") assert.ok(elapsedMs < 150, `expected immediate non-JSON bailout, took ${elapsedMs}ms`);
    assert.equal(service.snapshot().sources.some(source => source.native === "unavailable"), true, mode);
  }
});

test("Responses compaction 404 bounded inspection releases source admission slot cleanly and enforces 64 KiB cap", async () => {
  const scheduler = createSourceAdmission({ initialLimit: 1 });
  const source = { source: "api_test" };
  try {
    // 1. Passthrough 404 model_not_found releases source admission slot cleanly while keeping body readable.
    const payload = { error: { code: "model_not_found", message: "The model 'gpt-99' does not exist" } };
    const passthroughClient = scheduler.wrap({
      responses: async () => Response.json(payload, { status: 404 }),
    }, () => source);
    const service = createContextCompactionService({ recordUsageFn() {} });
    const res = await service.run({
      ...serviceInput(),
      options: { sourceBodyManaged: true },
      native: passthroughClient.responses,
      summarize: async () => assert.fail("unexpected summary on model_not_found"),
    });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), payload);
    assert.equal(scheduler.snapshot()[0].active, 0);

    // 2. Oversized > 64 KiB chunked 404 JSON body stops early and falls back cleanly without exhausting admission.
    const oversized = JSON.stringify({ error: { code: "model_not_found", message: "x".repeat(70 * 1024) } });
    const oversizedClient = scheduler.wrap({
      responses: async () => new Response(new ReadableStream({
        start(controller) {
          const buf = Buffer.from(oversized);
          for (let i = 0; i < buf.length; i += 16384) controller.enqueue(buf.subarray(i, i + 16384));
          controller.close();
        },
      }), { status: 404, headers: { "content-type": "application/json" } }),
    }, () => source);
    let summaries = 0;
    const fallbackRes = await service.run({
      ...serviceInput(),
      options: { sourceBodyManaged: true },
      native: oversizedClient.responses,
      summarize: async () => {
        summaries++;
        return { text: "oversized fallback summary", usage: { input_tokens: 4, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } } };
      },
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(summaries, 1);
    assert.equal(scheduler.snapshot()[0].active, 0);

    // 3. Oversized Content-Length header skips cloning entirely and falls back cleanly.
    const service2 = createContextCompactionService({ recordUsageFn() {} });
    let cloned = false;
    const headerOversizedRes = new Response(JSON.stringify(payload), {
      status: 404,
      headers: { "content-type": "application/json", "content-length": String(70 * 1024) },
    });
    const origClone = headerOversizedRes.clone.bind(headerOversizedRes);
    headerOversizedRes.clone = () => { cloned = true; return origClone(); };
    const headerFallbackRes = await service2.run({
      ...serviceInput(),
      native: async () => headerOversizedRes,
      summarize: async () => ({ text: "content-length fallback summary", usage: { input_tokens: 4, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } } }),
    });
    assert.equal(headerFallbackRes.status, 200);
    assert.equal(cloned, false);
  } finally {
    scheduler.close();
  }
});

test("Responses compaction 404 inspection honors caller AbortSignal without caching unavailable", async () => {
  const service = createContextCompactionService({ recordUsageFn() {} });
  const controller = new AbortController();
  let summaries = 0;
  const started = performance.now();

  const pending = service.run({
    ...serviceInput(),
    options: { signal: controller.signal },
    native: async () => new Response(new ReadableStream({
      start() {},
      cancel() {},
    }), { status: 404, headers: { "content-type": "application/json" } }),
    summarize: async () => {
      summaries++;
      return { text: "must not run" };
    },
  });

  setTimeout(() => controller.abort(Object.assign(new Error("caller cancelled"), { name: "AbortError" })), 25);
  await assert.rejects(pending, { name: "AbortError" });
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 150, `expected early abort before 200ms timeout, took ${elapsedMs}ms`);
  assert.equal(summaries, 0);
  assert.deepEqual(service.snapshot().sources, []);
});

test("safeUpstreamReason and classifyUpstreamError retain explicit 404 model/deployment/auth/permission categories without affecting 422", () => {
  assert.equal(safeUpstreamReason("model_not_found", 404)?.code, "model_not_found");
  assert.equal(safeUpstreamReason("invalid_model", 404)?.code, "model_not_found");
  assert.equal(safeUpstreamReason("deployment_not_found", 404)?.code, "deployment_not_found");
  assert.equal(safeUpstreamReason("DeploymentNotFound", 404)?.code, "deployment_not_found");
  assert.equal(safeUpstreamReason("authentication_error", 404)?.code, "authentication_error");
  assert.equal(safeUpstreamReason("invalid_api_key", 404)?.code, "authentication_error");
  assert.equal(safeUpstreamReason("permission_denied", 404)?.code, "permission_denied");
  assert.equal(safeUpstreamReason("access_denied", 404)?.code, "permission_denied");
  // Non-404 statuses preserve existing behavior (422 model_not_found remains null).
  assert.equal(safeUpstreamReason("model_not_found", 422), null);
  assert.equal(classifyUpstreamError({ error: { code: "model_not_found", message: "compaction is not supported on this model" } }, 422), null);
  // Explicit 404 structured code takes priority over path diagnostics in message.
  assert.equal(
    classifyUpstreamError({ error: { code: "model_not_found", message: "POST /v1/responses/compact: model 'gpt-99' not found" } }, 404)?.code,
    "model_not_found",
  );
  assert.equal(
    classifyUpstreamError({ error: { type: "not_found_error", message: "POST /v1/responses/compact: model 'gpt-99' not found" } }, 404)?.code,
    "model_not_found",
  );
  assert.equal(
    classifyUpstreamError({ error: { message: "Invalid URL (POST /v1/responses/compact)" } }, 404)?.code,
    "compaction_unavailable",
  );
});

test("real Custom API adapter /v1/responses/compact preserves explicit 404 model/deployment/auth/permission rejections without summary fallback", async t => {
  const model = "gpt-5-compact-test";
  const key = "a".repeat(64);
  const sseCompleted = text => new Response(
    `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "summary_unexpected",
        object: "response",
        status: "completed",
        model,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 9, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
      },
    })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
  const compactInput = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "keep requirements" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "verified state" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
  ];

  const passthroughCases = [
    {
      label: "structured model_not_found with /v1/responses/compact path diagnostic",
      upstreamBody: { error: { code: "model_not_found", message: "POST /v1/responses/compact: model 'gpt-5-compact-test' does not exist; secret-leak-check" } },
      expectedCode: "model_not_found",
    },
    {
      label: "not_found_error with path prefix and model not found text",
      upstreamBody: { error: { type: "not_found_error", message: "POST /v1/responses/compact: model 'gpt-5-compact-test' not found; secret-leak-check" } },
      expectedCode: "model_not_found",
    },
    {
      label: "deployment_not_found with path diagnostic",
      upstreamBody: { error: { code: "deployment_not_found", message: "POST /v1/responses/compact: The API deployment for this resource does not exist; secret-leak-check" } },
      expectedCode: "deployment_not_found",
    },
    {
      label: "permission_denied on 404 with path diagnostic",
      upstreamBody: { error: { code: "permission_denied", message: "POST /v1/responses/compact: access denied; secret-leak-check" } },
      expectedCode: "permission_denied",
    },
    {
      label: "invalid_api_key on 404 with path diagnostic",
      upstreamBody: { error: { code: "invalid_api_key", message: "POST /v1/responses/compact: invalid key; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "compaction_unavailable paired with upstream_code model_not_found",
      upstreamBody: { error: { code: "compaction_unavailable", upstream_code: "model_not_found", message: "secret-leak-check" } },
      expectedCode: "model_not_found",
    },
    {
      label: "compaction_unavailable paired with type model_not_found",
      upstreamBody: { error: { code: "compaction_unavailable", type: "model_not_found", message: "secret-leak-check" } },
      expectedCode: "model_not_found",
    },
    {
      label: "compaction_unavailable paired with upstream_code deployment_not_found",
      upstreamBody: { error: { code: "compaction_unavailable", upstream_code: "deployment_not_found", message: "secret-leak-check" } },
      expectedCode: "deployment_not_found",
    },
    {
      label: "compaction_unavailable paired with type deployment_not_found",
      upstreamBody: { error: { code: "compaction_unavailable", type: "deployment_not_found", message: "secret-leak-check" } },
      expectedCode: "deployment_not_found",
    },
    {
      label: "compaction_unavailable paired with upstream_code authentication_error",
      upstreamBody: { error: { code: "compaction_unavailable", upstream_code: "authentication_error", message: "secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "compaction_unavailable paired with type authentication_error",
      upstreamBody: { error: { code: "compaction_unavailable", type: "authentication_error", message: "secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "compaction_unavailable paired with upstream_code permission_denied",
      upstreamBody: { error: { code: "compaction_unavailable", upstream_code: "permission_denied", message: "secret-leak-check" } },
      expectedCode: "permission_denied",
    },
    {
      label: "compaction_unavailable paired with type permission_denied",
      upstreamBody: { error: { code: "compaction_unavailable", type: "permission_denied", message: "secret-leak-check" } },
      expectedCode: "permission_denied",
    },
    {
      label: "not_found_error with Invalid API key prose",
      upstreamBody: { error: { type: "not_found_error", message: "Invalid API key; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "not_found_error with Access denied prose",
      upstreamBody: { error: { type: "not_found_error", message: "Access denied; secret-leak-check" } },
      expectedCode: "permission_denied",
    },
    {
      label: "not_found_error with Incorrect API key prose",
      upstreamBody: { error: { type: "not_found_error", message: "Incorrect API key provided; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "not_found_error with Insufficient permissions prose",
      upstreamBody: { error: { type: "not_found_error", message: "Insufficient permissions; secret-leak-check" } },
      expectedCode: "permission_denied",
    },
    {
      label: "compaction_unavailable with Invalid API key prose",
      upstreamBody: { error: { code: "compaction_unavailable", message: "Invalid API key; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "compaction_unavailable with Access denied prose",
      upstreamBody: { error: { code: "compaction_unavailable", message: "Access denied; secret-leak-check" } },
      expectedCode: "permission_denied",
    },
    {
      label: "compaction_unavailable with missing model prose",
      upstreamBody: { error: { code: "compaction_unavailable", message: "The model 'gpt-5-compact-test' does not exist; secret-leak-check" } },
      expectedCode: "model_not_found",
    },
    {
      label: "compaction_unavailable with missing deployment prose",
      upstreamBody: { error: { code: "compaction_unavailable", message: "Deployment 'gpt-5-compact-test' not found; secret-leak-check" } },
      expectedCode: "deployment_not_found",
    },
    {
      label: "unsupported_compaction with reversed API key is invalid prose",
      upstreamBody: { error: { code: "unsupported_compaction", message: "API key is invalid; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "not_found_error with API key is invalid prose",
      upstreamBody: { error: { type: "not_found_error", message: "API key is invalid; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "not_found_error with API key is missing prose",
      upstreamBody: { error: { type: "not_found_error", message: "API key is missing; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "not_found_error with Missing API key prose",
      upstreamBody: { error: { type: "not_found_error", message: "Missing API key; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "not_found_error with revoked x-api-key prose",
      upstreamBody: { error: { type: "not_found_error", message: "The x-api-key was revoked; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "not_found_error with API key not found prose",
      upstreamBody: { error: { type: "not_found_error", message: "API key not found; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "compaction_unavailable with route diagnostic and explicit API key is invalid rejection",
      upstreamBody: { error: { code: "compaction_unavailable", message: "Route not found: API key is invalid; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "not_found_error with Invalid URL diagnostic and explicit Invalid API key rejection",
      upstreamBody: { error: { type: "not_found_error", message: "Invalid URL (POST /v1/responses/compact): Invalid API key; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "not_found_error with compaction endpoint unavailable diagnostic and explicit authentication failed rejection",
      upstreamBody: { error: { type: "not_found_error", message: "Compaction endpoint unavailable: authentication failed; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "unsupported_compaction with endpoint not found diagnostic and explicit Missing API key rejection",
      upstreamBody: { error: { code: "unsupported_compaction", message: "Endpoint not found: Missing API key; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
    {
      label: "compaction_unavailable with path not found diagnostic and explicit invalid credentials rejection",
      upstreamBody: { error: { code: "compaction_unavailable", message: "Path not found: invalid credentials; secret-leak-check" } },
      expectedCode: "authentication_error",
    },
  ];

  for (const entry of passthroughCases) {
    let phase = "ok";
    const upstreamUrls = [];
    const provider = createApiProvider({
      config: {
        id: "api_custom_404",
        name: "Custom Proxy",
        base_url: "https://api.test",
        endpoints: { responses: "https://api.test/v1/responses" },
        models: [{ id: model, protocols: ["responses"], capabilities: { context_window: 16000 } }],
      },
      secrets: { get: async () => "synthetic-provider-key" },
      env: {},
      networkFactory: async () => ({
        healthy: () => true,
        close() {},
        retire: async () => {},
        async fetch(url) {
          upstreamUrls.push(url);
          if (url.endsWith("/responses/compact")) {
            if (phase === "ok") {
              return Response.json({
                id: "resp_native_ok",
                object: "response.compaction",
                output: [{ type: "compaction", id: "cmp_ok", encrypted_content: "vendor-ok" }],
              });
            }
            return Response.json(entry.upstreamBody, { status: 404 });
          }
          return sseCompleted("must not summarize");
        },
      }),
    });
    const compaction = createContextCompactionService({ recordUsageFn() {} });
    const handler = createAdapterHandler({
      codexClient: provider.client,
      provider,
      compaction,
      compactionKey: () => key,
      modelRegistry: { models: { data: [{ id: model, capabilities: { limits: { max_context_window_tokens: 16000 } } }] } },
    });
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const closeServer = async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      handler.cleanup?.();
      provider.close();
      clearResponseHistoryForTests();
    };
    try {
      const postCompact = () => fetch(`http://127.0.0.1:${server.address().port}/v1/responses/compact`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: compactInput, max_output_tokens: 1024 }),
      });

      // Establish http_accepted first to prove the 404 rejection does not poison capability state.
      const accepted = await postCompact();
      assert.equal(accepted.status, 200, entry.label);
      await accepted.text();
      const beforeSources = structuredClone(compaction.snapshot().sources);
      assert.equal(beforeSources.length, 1, entry.label);
      assert.equal(beforeSources[0].native, "http_accepted", entry.label);

      phase = "fail";
      const rejected = await postCompact();
      assert.equal(rejected.status, 404, entry.label);
      const rawText = await rejected.text();
      assert.doesNotMatch(rawText, /secret-leak-check|synthetic-provider-key/, entry.label);
      const parsed = JSON.parse(rawText);
      assert.equal(parsed.error.code, "ccdx_api_http_404", entry.label);
      assert.equal(parsed.error.upstream_code, entry.expectedCode, entry.label);
      assert.deepEqual(upstreamUrls, ["https://api.test/v1/responses/compact", "https://api.test/v1/responses/compact"], entry.label);
      assert.equal(compaction.snapshot().summary_calls, 0, entry.label);
      assert.deepEqual(compaction.snapshot().sources, beforeSources, entry.label);
    } finally {
      await closeServer();
    }
  }

  // Real Custom API adapter STILL falls back on route/plain/HTML 404s even when the source name contains "Not Found".
  for (const routeFailure of [
    () => Response.json({ error: { message: "Invalid URL (POST /v1/responses/compact)" } }, { status: 404 }),
    () => Response.json({ error: { code: "compaction_unavailable", message: "Invalid URL (POST /v1/responses/compact)" } }, { status: 404 }),
    () => Response.json({ error: { code: "compaction_unavailable", message: "Compaction endpoint unavailable" } }, { status: 404 }),
    () => Response.json({ error: { type: "not_found_error", message: "Not found" } }, { status: 404 }),
    () => Response.json({ error: { type: "not_found_error", message: "Route not found: unauthorized" } }, { status: 404 }),
    () => new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } }),
    () => new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } }),
  ]) {
    const provider = createApiProvider({
      config: {
        id: "api_not_found_name",
        name: "Not Found Proxy",
        base_url: "https://api.test",
        endpoints: { responses: "https://api.test/v1/responses" },
        models: [{ id: model, protocols: ["responses"], capabilities: { context_window: 16000 } }],
      },
      secrets: { get: async () => "synthetic-provider-key" },
      env: {},
      networkFactory: async () => ({
        healthy: () => true,
        close() {},
        retire: async () => {},
        async fetch(url) {
          if (url.endsWith("/responses/compact")) return routeFailure();
          return sseCompleted("custom api fallback summary");
        },
      }),
    });
    const compaction = createContextCompactionService({ recordUsageFn() {} });
    const handler = createAdapterHandler({
      codexClient: provider.client,
      provider,
      compaction,
      compactionKey: () => key,
      modelRegistry: { models: { data: [{ id: model, capabilities: { limits: { max_context_window_tokens: 16000 } } }] } },
    });
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/responses/compact`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: compactInput, max_output_tokens: 1024 }),
      });
      assert.equal(response.status, 200);
      const compacted = await response.json();
      assert.ok(compacted.output.some(item => item.type === "compaction" && item.encrypted_content.startsWith("ccdx-compaction-v1:")));
      assert.equal(compaction.snapshot().summary_calls, 1);
      assert.equal(compaction.snapshot().sources.some(source => source.native === "unavailable"), true);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      handler.cleanup?.();
      provider.close();
      clearResponseHistoryForTests();
    }
  }

  // Real direct/Copilot adapter entrypoint with raw 404 model_not_found, compaction_unavailable priority, and auth/permission prose.
  for (const rawPayload of [
    { error: { code: "model_not_found", message: "POST /v1/responses/compact: model 'gpt-5-compact-test' does not exist" } },
    { error: { code: "compaction_unavailable", upstream_code: "model_not_found", message: "Model not found" } },
    { error: { code: "compaction_unavailable", type: "deployment_not_found", message: "Deployment not found" } },
    { error: { code: "compaction_unavailable", type: "authentication_error", message: "Authentication error" } },
    { error: { code: "compaction_unavailable", type: "permission_denied", message: "Permission denied" } },
    { error: { code: "compaction_unavailable", message: "Invalid API key" } },
    { error: { code: "compaction_unavailable", message: "Route not found: API key is invalid" } },
    { error: { type: "not_found_error", message: "Compaction endpoint unavailable: authentication failed" } },
    { error: { type: "not_found_error", message: "Invalid API key" } },
    { error: { type: "not_found_error", message: "API key is invalid" } },
    { error: { type: "not_found_error", message: "API key is missing" } },
    { error: { type: "not_found_error", message: "Missing API key" } },
    { error: { type: "not_found_error", message: "Access denied" } },
  ]) {
    let summaryHits = 0;
    const client = {
      getCachedModelEndpoints: () => ["/responses"],
      async responsesCompact() { return Response.json(rawPayload, { status: 404 }); },
      async responses() { summaryHits++; return sseCompleted("must not summarize"); },
    };
    const provider = createGithubProvider({ client, profileId: "test-owner" });
    const compaction = createContextCompactionService({ recordUsageFn() {} });
    const handler = createAdapterHandler({
      codexClient: client,
      provider,
      compaction,
      compactionKey: () => key,
      modelRegistry: { models: { data: [{ id: model, capabilities: { limits: { max_context_window_tokens: 16000 } } }] } },
    });
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const direct = await fetch(`http://127.0.0.1:${server.address().port}/v1/responses/compact`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: compactInput, max_output_tokens: 1024 }),
      });
      assert.equal(direct.status, 404, JSON.stringify(rawPayload));
      assert.deepEqual(await direct.json(), rawPayload, JSON.stringify(rawPayload));
      assert.equal(summaryHits, 0, JSON.stringify(rawPayload));
      assert.equal(compaction.snapshot().summary_calls, 0, JSON.stringify(rawPayload));
      assert.deepEqual(compaction.snapshot().sources, [], JSON.stringify(rawPayload));
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      handler.cleanup?.();
      clearResponseHistoryForTests();
    }
  }
});

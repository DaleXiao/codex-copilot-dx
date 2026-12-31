import test from "node:test";
import assert from "node:assert/strict";
import {
  readSafeUpstreamReason,
  classifyUpstreamError,
  safeUpstreamReason,
  isResponsesCompactionInputRejection,
  UPSTREAM_LIMIT_KIND,
} from "../src/safe-upstream-error.mjs";

test("explicit diagnostic consent retains a bounded message without changing the default reason", async () => {
  const body = { error: { type: "invalid_request_error", message: "field invalid; key is private-literal; authorization=Bearer token-value; content: user echo" } };
  const normal = await readSafeUpstreamReason(Response.json(body, { status: 400 }));
  assert.equal(normal.diagnostic_message, undefined);
  const detailed = await readSafeUpstreamReason(Response.json(body, { status: 400 }), { diagnosticRedact: text => text.replaceAll("private-literal", "[redacted]") });
  assert.equal(detailed.code, normal.code);assert.equal(detailed.message, normal.message);
  assert.ok(detailed.diagnostic_message.length <= 512);assert.doesNotMatch(detailed.diagnostic_message, /private-literal|token-value|user echo/);
});

test("specific failures retain only a safe field and bounded technical maximum", () => {
  const output = classifyUpstreamError({ error: { type: "invalid_request_error", message: "max_output_tokens invalid; at most 32,768. Private prompt: fixture-private", param: "max_output_tokens" } }, 400);
  assert.equal(output.code, "output_limit_invalid");assert.equal(output.parameter, "max_output_tokens");assert.equal(output.maximum, 32768);
  assert.doesNotMatch(JSON.stringify(output), /Private prompt|fixture-private/);
  assert.equal(classifyUpstreamError({ error: { message: "Too many tools; maximum number of tools is 128" } }, 400).maximum, 128);
  assert.equal(classifyUpstreamError({ error: { message: "thinking is not supported" } }, 400)?.code, "reasoning_parameter_unsupported");
  assert.equal(classifyUpstreamError({ error: { code: "invalid_request_error", message: "private data", param: "private_field" } }, 400).parameter, undefined);
  assert.equal(classifyUpstreamError({ error: { message: "max_tokens invalid: maximum 123456789123456" } }, 400).maximum, undefined);
  assert.equal(classifyUpstreamError({ error: { message: "input tokens exceed context window" } }, 400).code, "context_length_exceeded");
});

test("the Copilot prompt-limit code identifies context overflow without relying on prose", () => {
  const body = { error: { code: "model_max_prompt_tokens_exceeded", message: "fixture private", maximum: 128000 } };
  assert.deepEqual(classifyUpstreamError(body, 400), {
    code: "context_length_exceeded", message: "The source reports that the context is too long. Reported maximum: 128000.", maximum: 128000,
  });
  assert.equal(classifyUpstreamError(body, 429), null);
});

test("input-range failures retain only a validated range and client-recognizable wording", () => {
  for (const maximum of [1048576, 262144, 128000]) {
    const reason = classifyUpstreamError({ error: { type: "invalid_request_error", message: `Range of input length should be [1, ${maximum}]` } }, 400);
    assert.equal(reason.code, "input_length_invalid");assert.equal(reason.maximum, maximum);
    assert.equal(reason.message, `Range of input length should be [1, ${maximum}].`);
  }
  for (const message of ["Range of input length should be [1, 0]", "Range of input length should be [1, 9999999999]", "Range of max_tokens should be [1, 128000]",
    "policy_blocked: Range of input length should be [1, 1048576]", "content: Range of input length should be [1, 1048576]"])
    assert.notEqual(classifyUpstreamError({ error: { type: "invalid_request_error", message } }, 400)?.code, "input_length_invalid");
  assert.equal(classifyUpstreamError({ error: { message: "Range of input length should be [1, 1048576]" } }, 429), null);
});

test("only known structured error codes and compatible statuses become safe reasons", async () => {
  for (const [status, code, recognized] of [[429, "credit_balance_exhausted", true], [429, "insufficient_quota", true],
    [429, "rate_limit_exceeded", true], [400, "context_length_exceeded", true], [422, "context_window_exceeded", true],
    [502, "context_length_exceeded", false], [401, "insufficient_quota", false], [429, "private secret", false]]) {
    const response = Response.json({ error: { code, message: "private prompt and credential" } }, { status });
    const reason = await readSafeUpstreamReason(response);
    assert.equal(Boolean(reason), recognized);if (recognized) assert.equal(reason.code, code);
    assert.doesNotMatch(JSON.stringify(reason), /private prompt|credential/);assert.equal(response.bodyUsed, true);
  }
  assert.equal(await readSafeUpstreamReason(new Response("broken", { status: 422 })), null);
});

test("slow, oversized and stalled-cancellation bodies fall back within a bounded wait", async () => {
  let cancelled = 0;
  const slow = new Response(new ReadableStream({ cancel() { cancelled++;return new Promise(() => {}); } }), { status: 429 });
  let watchdog;const expiry = new Promise((_, reject) => { watchdog = setTimeout(() => reject(Error("deadline did not finish")), 1000); });
  const outcome = await Promise.race([readSafeUpstreamReason(slow, { timeoutMs: 200 }), expiry]).finally(() => clearTimeout(watchdog));
  assert.equal(outcome, null);assert.equal(cancelled, 1);
  const over = new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(65537)); }, cancel() { cancelled++; } }), { status: 422 });
  assert.equal(await readSafeUpstreamReason(over), null);assert.equal(cancelled, 2);
});

test("request cancellation stops reading and cancels the upstream body", async () => {
  let cancelled = 0;const controller = new AbortController();
  const response = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 429 });
  const result = readSafeUpstreamReason(response, { signal: controller.signal });
  controller.abort(new Error("user cancelled"));await assert.rejects(result, /user cancelled/);
  assert.equal(cancelled, 1);
});

test("concurrent error bodies are bounded; excess failures fall back immediately", async () => {
  const controllers = [], jobs = [];let cancelled = 0;
  for (let i = 0; i < 4; i++) {
    const controller = new AbortController();controllers.push(controller);
    const response = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 429 });
    jobs.push(readSafeUpstreamReason(response, { signal: controller.signal }).catch(() => null));
  }
  const extra = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 429 });
  assert.equal(await readSafeUpstreamReason(extra), null);assert.equal(cancelled, 1);
  controllers.forEach(controller => controller.abort());await Promise.all(jobs);assert.equal(cancelled, 5);
});

test("context_window_exceeded extracts text maximum without overwriting structured error.maximum", () => {
  const fromText = classifyUpstreamError({ error: { code: "context_window_exceeded", message: "Maximum context length is 128000 tokens." } }, 400);
  assert.equal(fromText?.code, "context_window_exceeded");
  assert.equal(fromText?.maximum, 128000);
  const structured = classifyUpstreamError({ error: { code: "context_window_exceeded", maximum: 200000, message: "Maximum context length is 128000 tokens." } }, 400);
  assert.equal(structured?.maximum, 200000);
});

test("thinking_binding_mismatch requires thinking or signature context and does not misclassify compaction errors", () => {
  const compaction = { error: { type: "invalid_request_error", message: "The compaction block is bound to a different conversation." } };
  assert.notEqual(classifyUpstreamError(compaction, 400)?.code, "thinking_binding_mismatch");
  assert.equal(classifyUpstreamError(compaction, 400)?.code, "invalid_request_error");

  const thinking = { error: { type: "invalid_request_error", message: "A redacted_thinking block is bound to a different conversation." } };
  assert.equal(classifyUpstreamError(thinking, 400)?.code, "thinking_binding_mismatch");

  const signature = { error: { message: "Block signature is bound to a different conversation." } };
  assert.equal(classifyUpstreamError(signature, 422)?.code, "thinking_binding_mismatch");
});

test("Responses compaction input rejection matches vague param:input and Codex item schema 400/422 errors without loosening general classification", async () => {
  const vagueInput = { error: { type: "invalid_request_error", param: "input", message: "Invalid input" } };
  // General non-compaction classification must NOT treat vague param:input as compaction_unavailable.
  assert.equal(classifyUpstreamError(vagueInput, 400)?.code, "invalid_request_error");
  assert.equal(classifyUpstreamError(vagueInput, 400)?.parameter, "input");
  assert.equal(classifyUpstreamError({ error: { param: "input", message: "Invalid input" } }, 400), null);
  const withoutOptIn = await readSafeUpstreamReason(Response.json(vagueInput, { status: 400 }));
  assert.equal(withoutOptIn?.code, "invalid_request_error");

  // With opt-in compactionFallback, vague param:input and Codex item type rejections map to ccdx_compaction_input_rejected.
  const withOptIn = await readSafeUpstreamReason(Response.json(vagueInput, { status: 400 }), { compactionFallback: true });
  assert.equal(withOptIn?.code, "ccdx_compaction_input_rejected");
  assert.equal(withOptIn?.parameter, "input");

  const positiveCases = [
    [400, vagueInput],
    [422, { error: { code: "invalid_value", param: "input[1]", message: "Invalid value" } }],
    [400, { error: { param: "input[3].type", message: "Invalid value: 'agent_message'" } }],
    [422, { error: { param: "input.3.type", message: "Input should be 'message'" } }],
    [400, { error: { message: "input[2].type must be one of 'message', 'function_call', 'function_call_output'" } }],
    [422, { error: { message: "input.2.type\n  Input should be 'message', 'function_call'" } }],
    [400, { error: { message: "Invalid value: 'agent_message'" } }],
    [422, { error: { message: "Unknown variant 'agent_message', expected one of 'message', 'function_call'" } }],
    [400, { error: { message: "Invalid value: 'custom_tool_call'" } }],
    [422, { error: { message: "Invalid value: 'custom_tool_call_output'" } }],
    [400, { error: { message: "Invalid value: 'compaction'" } }],
    [400, { error: { message: "Unsupported input item type" } }],
    [422, { detail: [{ loc: ["body", "input", 2, "type"], msg: "Input should be 'message'" }] }],
    [400, {
      type: "error",
      error: {
        type: "api_error",
        code: "ccdx_api_http_400",
        upstream_code: "invalid_request_error",
        param: "input",
        message: "The source rejected the request parameters. Parameter: input. Source: Billing Proxy. Model: gpt-5. API: responses.",
      },
    }],
  ];
  for (const [status, body] of positiveCases) {
    const text = JSON.stringify(body);
    assert.equal(isResponsesCompactionInputRejection(status, text), true, `expected match for ${status} ${text}`);
    const reason = await readSafeUpstreamReason(Response.json(body, { status }), { compactionFallback: true });
    assert.equal(reason?.code, "ccdx_compaction_input_rejected", `expected ccdx_compaction_input_rejected for ${status} ${text}`);
    // General classifyUpstreamError must never misclassify these as compaction_unavailable.
    assert.notEqual(classifyUpstreamError(body, status)?.code, "compaction_unavailable");
  }

  // Explicit compaction_trigger / endpoint unsupported still classify as endpoint-level compaction_unavailable (including 422).
  for (const [status, body] of [
    [400, { error: { message: "Invalid value: 'compaction_trigger'" } }],
    [422, { error: { message: "Unsupported input item type: compaction_trigger" } }],
    [400, { error: { message: "Invalid URL (POST /v1/responses/compact)" } }],
  ]) {
    assert.equal(classifyUpstreamError(body, status)?.code, "compaction_unavailable");
    const reason = await readSafeUpstreamReason(Response.json(body, { status }), { compactionFallback: true });
    assert.equal(reason?.code, "compaction_unavailable");
  }

  // Non-matching statuses and error categories must NEVER trigger compaction input rejection.
  const negativeCases = [
    [401, vagueInput],
    [403, vagueInput],
    [429, vagueInput],
    [500, vagueInput],
    [400, { error: { type: "invalid_request_error", param: "model", message: "The model 'gpt-99' does not exist" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Output blocked by content filtering policy" } }],
    [400, { error: { code: "content_policy_violation", param: "input", message: "Blocked" } }],
    [400, { error: { type: "authentication_error", param: "input", message: "Invalid API key" } }],
    [400, { error: { type: "permission_denied", param: "input", message: "Access denied" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Range of input length should be [1, 16000]" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Input tokens exceed maximum context window of 128000" } }],
    [400, { error: { type: "invalid_request_error", param: "max_output_tokens", message: "max_output_tokens invalid; at most 4096" } }],
    [400, { error: { type: "invalid_request_error", message: "Too many tools; maximum number of tools is 128" } }],
    [400, { error: { type: "invalid_request_error", message: "The compaction block is bound to a different conversation." } }],
    [400, { error: { type: "invalid_request_error", message: "Unknown error occurred during compaction" } }],
    [422, { detail: [{ loc: ["body", "model"], msg: "Field required" }] }],
  ];
  for (const [status, body] of negativeCases) {
    const text = JSON.stringify(body);
    assert.equal(isResponsesCompactionInputRejection(status, text), false, `expected no match for ${status} ${text}`);
    const reason = await readSafeUpstreamReason(Response.json(body, { status }), { compactionFallback: true });
    assert.notEqual(reason?.code, "ccdx_compaction_input_rejected", `must not emit ccdx_compaction_input_rejected for ${status} ${text}`);
  }
});

test("explicit structured rejection categories take priority over compaction-compatibility text inference on HTTP 400/422", async () => {
  const structuredRejections = [
    [422, { error: { type: "content_policy_violation", message: "Unsupported parameter: compaction_trigger" } }, "content_policy_violation"],
    [422, { error: { type: "content_policy_violation", param: "input[0].type", message: "Invalid value: 'compaction_trigger'" } }, "content_policy_violation"],
    [422, { error: { code: "content_policy_violation", type: "invalid_request_error", message: "/responses/compact is not supported" } }, "content_policy_violation"],
    [422, { error: { code: "invalid_request_error", type: "content_policy_violation", message: "compaction is unavailable for restricted content" } }, "content_policy_violation"],
    [400, { error: { code: "ccdx_api_http_400", upstream_code: "content_policy_violation", message: "Unsupported input item type: compaction_trigger" } }, "content_policy_violation"],
    [422, { error: { code: "context_length_exceeded", message: "compaction is not supported beyond context limit" } }, "context_length_exceeded"],
    [422, { error: { code: "policy_violation", type: "invalid_request_error", message: "/responses/compact is not supported" } }, "content_policy_violation"],
    [422, { error: { code: "model_not_found", message: "compaction is not supported on this model" } }, null],
    [422, { error: { type: "invalid_request_error", message: "Output blocked by content filtering policy: /responses/compact is unavailable" } }, "content_policy_violation"],
  ];

  for (const [status, body, expectedCode] of structuredRejections) {
    const label = `${status} ${JSON.stringify(body)}`;
    const classified = classifyUpstreamError(body, status);
    assert.equal(classified?.code ?? null, expectedCode, label);
    assert.notEqual(classified?.code, "compaction_unavailable", label);
    assert.equal(isResponsesCompactionInputRejection(status, JSON.stringify(body)), false, label);
    const reason = await readSafeUpstreamReason(Response.json(body, { status }), { compactionFallback: true });
    assert.equal(reason?.code ?? null, expectedCode, label);
    assert.notEqual(reason?.code, "compaction_unavailable", label);
    assert.notEqual(reason?.code, "ccdx_compaction_input_rejected", label);
  }
});

test("filter-first and bidirectional content-filter rejection phrasings classify as content_policy_violation without matching bare parameter names", async () => {
  const filterRejections = [
    [400, { error: { type: "invalid_request_error", param: "input", message: "Content filter: blocked" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "content_filter: blocked" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Input validation failed: content filter blocked this request" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "content-filter: rejected" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Content filtering triggered on prompt" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Safety filter: flagged" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Moderation: blocked" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Request rejected by content_filter" } }],
    [422, { error: { type: "invalid_request_error", param: "input", message: "Prompt flagged by moderation" } }],
    [403, { error: { type: "invalid_request_error", param: "input", message: "Content filter violation detected" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Response filtered by safety filter" } }],
    [400, { error: { type: "invalid_request_error", param: "input", message: "Request violated content_filter" } }],
  ];

  for (const [status, body] of filterRejections) {
    const text = JSON.stringify(body);
    const label = `${status} ${text}`;
    assert.equal(classifyUpstreamError(body, status)?.code, "content_policy_violation", label);
    assert.equal(isResponsesCompactionInputRejection(status, text), false, label);
    // Verify NON_FALLBACK_ERROR_TEXT blocks fallback even independently of classifyUpstreamError.
    assert.equal(isResponsesCompactionInputRejection(status, text, { classified: null }), false, label);
    const reason = await readSafeUpstreamReason(Response.json(body, { status }), { compactionFallback: true });
    assert.equal(reason?.code, "content_policy_violation", label);
    assert.notEqual(reason?.code, "ccdx_compaction_input_rejected", label);
  }

  // Negative guard: bare filter parameter names without block/rejection context must NOT classify as content_policy_violation.
  const bareParameterCases = [
    [400, { error: { type: "invalid_request_error", message: "Unknown parameter: content_filter" } }, "invalid_request_error"],
    [400, { error: { type: "invalid_request_error", message: "Invalid parameter: content_filter" } }, "invalid_request_error"],
    [400, { error: { message: "Unknown parameter: content_filter" } }, null],
    [400, { error: { type: "invalid_request_error", message: "Invalid value for content_filter" } }, "invalid_request_error"],
    [400, { error: { type: "invalid_request_error", message: "Unknown parameter: moderation" } }, "invalid_request_error"],
  ];

  for (const [status, body, expectedCode] of bareParameterCases) {
    const label = `${status} ${JSON.stringify(body)}`;
    const classified = classifyUpstreamError(body, status);
    assert.equal(classified?.code ?? null, expectedCode, label);
    assert.notEqual(classified?.code, "content_policy_violation", label);
    const reason = await readSafeUpstreamReason(Response.json(body, { status }), { compactionFallback: true });
    assert.notEqual(reason?.code, "content_policy_violation", label);
  }
});

test("structured content-filter aliases and non-fallback codes are never downgraded to generic invalid_request_error", async () => {
  // Alias checks across compatible and incompatible HTTP statuses.
  for (const alias of ["content_filter", "policy_violation", "safety"]) {
    for (const status of [400, 403, 422]) {
      assert.equal(safeUpstreamReason(alias, status)?.code, "content_policy_violation", `${alias} ${status}`);
    }
    assert.equal(safeUpstreamReason(alias, 429), null, `${alias} 429`);
    assert.equal(safeUpstreamReason(alias, 500), null, `${alias} 500`);
  }
  assert.equal(safeUpstreamReason("permission_error", 403)?.code, "permission_denied");
  assert.equal(safeUpstreamReason("permission_error", 404)?.code, "permission_denied");
  assert.equal(safeUpstreamReason("permission_error", 400), null);
  assert.equal(safeUpstreamReason("billing_hard_limit_reached", 429)?.code, "enforced_spend_limit_reached");
  assert.equal(safeUpstreamReason("billing_hard_limit_reached", 400), null);

  // Structured content-filter rejections with generic type and param:"input" classify as content_policy_violation.
  const structuredFilterCases = [
    [400, { error: { code: "content_filter", type: "invalid_request_error", param: "input", message: "Input validation failed" } }],
    [422, { error: { code: "content_filter", type: "invalid_request_error", param: "input", message: "Input validation failed" } }],
    [400, { error: { code: "invalid_request_error", type: "content_filter", param: "input", message: "Input validation failed" } }],
    [422, { error: { code: "invalid_request_error", type: "content_filter", param: "input", message: "Input validation failed" } }],
    [400, { error: { code: "policy_violation", type: "invalid_request_error", param: "input", message: "Input validation failed" } }],
    [422, { error: { code: "invalid_request_error", type: "policy_violation", param: "input", message: "Input validation failed" } }],
    [400, { error: { code: "safety", type: "invalid_request_error", param: "input", message: "Input validation failed" } }],
    [422, { error: { code: "invalid_request_error", type: "safety", param: "input", message: "Input validation failed" } }],
    [400, { error: { code: "compaction_unavailable", type: "content_filter", param: "input", message: "Input validation failed" } }],
  ];
  for (const [status, body] of structuredFilterCases) {
    const label = `${status} ${JSON.stringify(body)}`;
    const classified = classifyUpstreamError(body, status);
    assert.equal(classified?.code, "content_policy_violation", label);
    assert.equal(classified?.parameter, "input", label);
    assert.equal(isResponsesCompactionInputRejection(status, JSON.stringify(body)), false, label);
    const reason = await readSafeUpstreamReason(Response.json(body, { status }), { compactionFallback: true });
    assert.equal(reason?.code, "content_policy_violation", label);
  }

  // Non-fallback codes with mismatched status never downgrade to generic invalid_request_error + param:"input".
  const statusMismatchNonFallback = [
    [400, { error: { code: "billing_hard_limit_reached", type: "invalid_request_error", param: "input", message: "Input validation failed" } }],
    [400, { error: { code: "permission_error", type: "invalid_request_error", param: "input", message: "Input validation failed" } }],
    [422, { error: { code: "model_not_found", type: "invalid_request_error", param: "input", message: "Input validation failed" } }],
    [400, { error: { code: "authentication_error", type: "invalid_request_error", param: "input", message: "Input validation failed" } }],
  ];
  for (const [status, body] of statusMismatchNonFallback) {
    const label = `${status} ${JSON.stringify(body)}`;
    assert.equal(classifyUpstreamError(body, status), null, label);
    assert.equal(isResponsesCompactionInputRejection(status, JSON.stringify(body)), false, label);
    const reason = await readSafeUpstreamReason(Response.json(body, { status }), { compactionFallback: true });
    assert.equal(reason, null, label);
  }
});

test("explicit non-generic reasons take precedence over compaction_unavailable and 404 auth/permission prose is classified", () => {
  // Non-compaction explicit reasons override compaction_unavailable regardless of field position.
  for (const [body, expected] of [
    [{ error: { code: "compaction_unavailable", upstream_code: "model_not_found" } }, "model_not_found"],
    [{ error: { code: "compaction_unavailable", type: "model_not_found" } }, "model_not_found"],
    [{ error: { code: "compaction_unavailable", upstream_code: "deployment_not_found" } }, "deployment_not_found"],
    [{ error: { code: "compaction_unavailable", type: "deployment_not_found" } }, "deployment_not_found"],
    [{ error: { code: "compaction_unavailable", upstream_code: "authentication_error" } }, "authentication_error"],
    [{ error: { code: "compaction_unavailable", type: "authentication_error" } }, "authentication_error"],
    [{ error: { code: "compaction_unavailable", upstream_code: "permission_denied" } }, "permission_denied"],
    [{ error: { code: "compaction_unavailable", type: "permission_denied" } }, "permission_denied"],
    [{ error: { code: "compaction_unavailable", type: "permission_error" } }, "permission_denied"],
  ]) {
    assert.equal(classifyUpstreamError(body, 404)?.code, expected, JSON.stringify(body));
  }

  // compaction_unavailable still takes precedence over generic structured codes.
  assert.equal(classifyUpstreamError({ error: { code: "invalid_request_error", type: "compaction_unavailable" } }, 400)?.code, "compaction_unavailable");
  assert.equal(classifyUpstreamError({ error: { code: "compaction_unavailable", type: "invalid_request_error" } }, 422)?.code, "compaction_unavailable");

  // 404 not_found_error with explicit auth/permission text classifies cleanly.
  for (const [message, expected] of [
    ["Invalid API key", "authentication_error"],
    ["Incorrect API key provided", "authentication_error"],
    ["Authentication failed", "authentication_error"],
    ["Unauthorized", "authentication_error"],
    ["Unauthenticated", "authentication_error"],
    ["Access denied", "permission_denied"],
    ["Permission denied", "permission_denied"],
    ["Insufficient permissions", "permission_denied"],
    ["Forbidden", "permission_denied"],
  ]) {
    assert.equal(
      classifyUpstreamError({ error: { type: "not_found_error", message } }, 404)?.code,
      expected,
      message,
    );
  }

  // Route-unsupported 404 text still wins over auth/permission keywords.
  assert.equal(
    classifyUpstreamError({ error: { type: "not_found_error", message: "Invalid URL (POST /v1/responses/compact)" } }, 404)?.code,
    "compaction_unavailable",
  );
  assert.equal(
    classifyUpstreamError({ error: { type: "not_found_error", message: "Route not found: unauthorized" } }, 404),
    null,
  );
  assert.equal(
    classifyUpstreamError({ error: { type: "not_found_error", message: "Endpoint not found: access denied" } }, 404),
    null,
  );
  assert.equal(
    classifyUpstreamError({ error: { type: "not_found_error", message: "Not found" } }, 404),
    null,
  );
});

test("context overflow prose recognizes prompt token counts, Anthropic prompt-too-long, and OpenAI maximum-context-length wording", () => {
  for (const body of [
    { error: { code: "invalid_request_body", message: "Your input exceeds the context window of this model. Please adjust your input and try again." } },
    { error: { code: "invalid_request_body", message: "prompt token count of 1118193 exceeds the limit of 872000" } },
    { error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } },
    { error: { type: "invalid_request_error", message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens." } },
  ]) {
    assert.equal(classifyUpstreamError(body, 400)?.code, "context_length_exceeded", JSON.stringify(body));
  }
  assert.notEqual(
    classifyUpstreamError({ error: { message: "max_output_tokens exceeds maximum 16384" } }, 400)?.code,
    "context_length_exceeded",
  );
  assert.notEqual(
    classifyUpstreamError({ error: { message: "Prompt rejected by safety policy" } }, 400)?.code,
    "context_length_exceeded",
  );
});

test("explicit content policy rejections take priority over overflow prose and conflicting aliases", async () => {
  const cases = [
    [400, { error: { type: "invalid_request_error", message: "Your request was rejected by the content policy. The prompt is too long to scan safely." } }],
    [422, { error: { type: "invalid_request_error", message: "Your request was rejected by the content policy. The prompt is too long to scan safely." } }],
    [400, { error: { code: "invalid_request_body", message: "Request blocked by safety filter because input tokens exceed scan limit." } }],
    [400, { error: { code: "content_filter", upstream_code: "context_length_exceeded", message: "prompt is too long" } }],
    [400, { error: { code: "context_length_exceeded", upstream_code: "content_filter", message: "prompt is too long" } }],
    [400, { error: { code: "model_max_prompt_tokens_exceeded", type: "policy_violation", message: "prompt token count of 200000 exceeds the limit of 128000" } }],
    [422, { error: { code: "context_window_exceeded", type: "safety", message: "Your input exceeds the context window of this model." } }],
  ];

  for (const [status, body] of cases) {
    const label = `${status} ${JSON.stringify(body)}`;
    assert.equal(classifyUpstreamError(body, status)?.code, "content_policy_violation", label);
    const reason = await readSafeUpstreamReason(Response.json(body, { status }), { compactionFallback: true });
    assert.equal(reason?.code, "content_policy_violation", label);
  }

  // Ordinary prompt-too-long overflow without content-policy wording still classifies as context_length_exceeded.
  const plainOverflow = { error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } };
  assert.equal(classifyUpstreamError(plainOverflow, 400)?.code, "context_length_exceeded");
});

test("Copilot exceeds-the-limit wording extracts the positive limit and separates prompt vs context kinds", () => {
  for (const body of [
    { error: { code: "model_max_prompt_tokens_exceeded", message: "prompt token count of 1118193 exceeds the limit of 872000" } },
    { error: { code: "model_max_prompt_tokens_exceeded", message: "prompt token count of 1,118,193 exceeds the limit of 872,000" } },
    { error: { code: "invalid_request_body", message: "prompt token count of 1118193 exceeds the limit of 872000" } },
    { error: { code: "invalid_request_body", message: "input token count exceeds the model's prompt token limit of 872000." } },
  ]) {
    const classified = classifyUpstreamError(body, 400);
    assert.equal(classified?.code, "context_length_exceeded", JSON.stringify(body));
    assert.equal(classified?.maximum, 872000, JSON.stringify(body));
    assert.equal(classified?.[UPSTREAM_LIMIT_KIND], "prompt", JSON.stringify(body));
  }

  // Context-window phrasing keeps total context kind (not prompt-only).
  const contextLimit = classifyUpstreamError({
    error: { code: "context_window_exceeded", message: "Your request exceeds the context window limit of 200000 tokens." },
  }, 400);
  assert.equal(contextLimit?.code, "context_window_exceeded");
  assert.equal(contextLimit?.maximum, 200000);
  assert.equal(contextLimit?.[UPSTREAM_LIMIT_KIND], undefined);

  // Guard against byte units, decimals, zero, overflowed integers, and missing limit numbers.
  for (const message of [
    "prompt token count of 1118193 exceeds the limit of 10485760 bytes",
    "prompt token count of 1118193 exceeds the limit of 10 MiB",
    "prompt token count of 1118193 exceeds the limit of 10.5",
    "prompt token count of 1118193 exceeds the limit of 0",
    "prompt token count of 1118193 exceeds the limit of 9999999999",
    "prompt token count of 1118193 exceeds the limit",
  ]) {
    const classified = classifyUpstreamError({ error: { code: "model_max_prompt_tokens_exceeded", message } }, 400);
    assert.equal(classified?.code, "context_length_exceeded", message);
    assert.equal(classified?.maximum, undefined, message);
    assert.equal(classified?.[UPSTREAM_LIMIT_KIND], undefined, message);
  }
});

test("HTTP 413 payload/byte rejections and bare context prose never false-positive as context_length_exceeded", () => {
  // Bare "context" nouns do not trigger context_length_exceeded across 400, 413, or 422.
  for (const status of [400, 413, 422]) {
    for (const payload of [
      "Payload size exceeded in request context",
      { error: { message: "Payload size exceeded in request context" } },
      { error: { code: "payload_too_large", message: "Request body size exceeds limit in gateway context" } },
      { error: { message: "Request exceeded timeout in execution context" } },
    ]) {
      assert.notEqual(
        classifyUpstreamError(payload, status)?.code,
        "context_length_exceeded",
        `status=${status} payload=${JSON.stringify(payload)}`,
      );
    }
  }

  // HTTP 413 byte/payload/entity/Content-Length size rejections stay non-context unless explicit token/context-window wording is present in the overflow clause.
  for (const message of [
    "Payload exceeds maximum context size of 10 MB",
    "Request body exceeds context limit (4 MiB)",
    "Request entity too large: exceeds context size",
    "Content-Length exceeds context budget (10485760 bytes)",
    "Request exceeds 512 KiB context capacity",
    "Request exceeds 2 GB context limit",
    "Request exceeds 100 KB context size",
    "Request exceeds 1 GiB context size",
    "请求体超过上下文限制",
    "Request body exceeds 20 MB; context window is 128000 tokens.",
    "Request body exceeds 20 MB, and the context window is 128000 tokens.",
    "Request body exceeds 20 MB, while the context window is 128000 tokens.",
    "Request body exceeds 20 MB, context window is 128000 tokens.",
    "Request body exceeds 20 MB (context window is 128000 tokens).",
    "Request body exceeds 20 MB: context window is 128000 tokens.",
    "Request body exceeds 20 MB — context window is 128000 tokens.",
    "Request body exceeds 20 MB and the context window is 128000 tokens.",
    "Request body exceeds maximum size, and the context window is 128000 tokens.",
    "Request body exceeds maximum size and the context window is 128000 tokens.",
    "Maximum context length is 128000 tokens; request body exceeds 20 MB.",
    "The context window is 128000 tokens, and the request body exceeds 20 MB.",
    "The context window is 128000 tokens, request body exceeds 20 MB.",
    "The context window is 128000 tokens and the request body exceeds 20 MB.",
    "Request body exceeds 20 MB. Context window is 128000 tokens.",
    "Request body exceeds 20 MB\nContext window is 128000 tokens.",
    "Payload exceeds context limit (4 MiB); context window is 128000 tokens.",
    "Payload exceeds context limit (4 MiB), and the context window is 128000 tokens.",
    "Payload exceeds context limit (4 MiB), context window is 128000 tokens.",
    "Payload exceeds context limit (4 MiB), with context window of 128000 tokens.",
    "Payload exceeds context limit (4 MiB), even though the context window is 128000 tokens.",
    "Payload exceeds context limit (4 MiB) (context window is 128000 tokens).",
    "Payload exceeds context limit (4 MiB) (context window: 128000 tokens).",
    "Payload exceeds context limit (4 MiB) and the context window is 128000 tokens.",
    "The context window is 128000 tokens, despite that the request is too large (20 MB).",
    "请求体超过 20 MB；上下文窗口为 128000 tokens。",
    "请求体超过 20 MB，上下文窗口为 128000 tokens。",
    "请求体超过 20 MB（上下文窗口为 128000 tokens）。",
    "上下文窗口为 128000 tokens，请求体超过 20 MB。",
    "请求体超过 20 MB 且上下文窗口为 128000 tokens。",
    "Context window is 128000 tokens.",
  ]) {
    assert.equal(classifyUpstreamError({ error: { message } }, 413), null, message);
    assert.equal(classifyUpstreamError({ error: { code: "request_too_large", message } }, 413), null, `request_too_large: ${message}`);
  }

  // Informational background clauses and cross-clause payload errors do not classify as context_length_exceeded on 400/422 either.
  for (const status of [400, 422]) {
    for (const message of [
      "Request body exceeds 20 MB; context window is 128000 tokens.",
      "Request body exceeds 20 MB, and the context window is 128000 tokens.",
      "The context window is 128000 tokens, and the request body exceeds 20 MB.",
      "Request body exceeds 20 MB (context window is 128000 tokens).",
      "Context window is 128000 tokens.",
    ]) {
      assert.equal(classifyUpstreamError({ error: { message } }, status), null, `${status} ${message}`);
    }
  }

  // Structured 413 codes and legitimate context-window/prompt-token overflow messages remain intact.
  assert.equal(
    classifyUpstreamError({ error: { code: "context_window_exceeded", message: "too long" } }, 413)?.code,
    "context_window_exceeded",
  );
  assert.equal(
    classifyUpstreamError({ error: { code: "context_length_exceeded", message: "Payload too large" } }, 413)?.code,
    "context_length_exceeded",
  );
  const structuredPrompt413 = classifyUpstreamError({
    error: { code: "model_max_prompt_tokens_exceeded", message: "prompt token count of 1118193 exceeds the limit of 872000" },
  }, 413);
  assert.equal(structuredPrompt413?.code, "context_length_exceeded");
  assert.equal(structuredPrompt413?.maximum, 872000);
  assert.equal(structuredPrompt413?.[UPSTREAM_LIMIT_KIND], "prompt");

  for (const message of [
    "Your input exceeds the context window of this model.",
    "Prompt exceeds maximum context length",
    "prompt token count of 1118193 exceeds the limit of 872000",
    "Request payload exceeds the model's context window of 128000 tokens.",
    "Request exceeds the model context window of 128000 tokens.",
    "Request body exceeds 20 MB; prompt token count of 140000 exceeds the model context window of 128000 tokens.",
    "Request body exceeds 20 MB, and prompt token count of 140000 exceeds the model context window of 128000 tokens.",
    "Request body exceeds 20 MB (prompt token count of 140000 exceeds the model context window of 128000 tokens).",
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.",
    "This model's maximum context length is 128000 tokens, however your messages resulted in 140000 tokens.",
    "Context length (128000 tokens) exceeded",
    "Input token count: 140000 exceeds the limit of 128000.",
    "Your input tokens, including tools, exceed the limit of 128000.",
    "Your input tokens, system prompt, and tools exceed the limit of 128000.",
    "Your request (prompt token count: 140000) exceeds the limit of 128000.",
    "Your input exceeds the 128,000-token context window.",
  ]) {
    assert.equal(
      classifyUpstreamError({ error: { code: "invalid_request_body", message } }, 413)?.code,
      "context_length_exceeded",
      message,
    );
  }

  // Qualified Chinese and English context nouns still classify on 400.
  for (const message of [
    "Your request exceeds context limit",
    "超过上下文窗口",
    "超过上下文长度",
  ]) {
    assert.equal(classifyUpstreamError({ error: { message } }, 400)?.code, "context_length_exceeded", message);
  }
});

test("maximum extraction refuses to truncate unit suffixes, percentages, or decimals while preserving exact integers", () => {
  for (const [body, expectedCode] of [
    [{ error: { code: "context_length_exceeded", message: "exceeds the limit of 128k" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "exceeds the limit of 128K" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "maximum context length is 128k tokens" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "maximum context length is 128K tokens" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "at most 1m tokens" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "at most 1M tokens" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "at most 1 M tokens" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "exceeds the limit of 128 k tokens" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "exceeds the limit of 128,000k" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "exceeds the limit of 10s" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "exceeds the limit of 10ms" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "exceeds the limit of 10 ms" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "exceeds the limit of 50%" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "exceeds the limit of 50 %" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "maximum context length is 128.5 tokens" } }, "context_length_exceeded"],
    [{ error: { code: "context_length_exceeded", message: "maximum number of tokens allowed (128k)" } }, "context_length_exceeded"],
    [{ error: { message: "max_output_tokens invalid; at most 16k" } }, "output_limit_invalid"],
  ]) {
    const classified = classifyUpstreamError(body, 400);
    assert.equal(classified?.code, expectedCode, JSON.stringify(body));
    assert.equal(classified?.maximum, undefined, JSON.stringify(body));
    assert.equal(classified?.[UPSTREAM_LIMIT_KIND], undefined, JSON.stringify(body));
  }

  // Exact integers, comma-separated integers, and parenthesized integers remain intact.
  assert.equal(
    classifyUpstreamError({ error: { code: "context_length_exceeded", message: "exceeds the limit of 872,000, please shorten input" } }, 400)?.maximum,
    872000,
  );
  assert.equal(
    classifyUpstreamError({ error: { message: "max_output_tokens invalid; at most 32,768." } }, 400)?.maximum,
    32768,
  );
  const allowedParen = classifyUpstreamError({
    error: { message: "The input token count (20000) exceeds the maximum number of tokens allowed (16000)." },
  }, 400);
  assert.equal(allowedParen?.maximum, 16000);
  assert.equal(allowedParen?.[UPSTREAM_LIMIT_KIND], "prompt");
});

test("UPSTREAM_LIMIT_KIND tracks the clause that produced bounds.maximum in mixed context/prompt messages", () => {
  // Explicit rejection limits win over generic descriptive maximum bounds and label prompt clauses as "prompt".
  for (const body of [
    { error: { code: "invalid_request_body", message: "The model context window is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "context_length_exceeded", message: "The model context window is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "context_window_exceeded", message: "The model context window is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "invalid_request_body", message: "The model context window is 128000. Prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "invalid_request_body", message: "The model context window is 128000 tokens, but prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "invalid_request_body", message: "Context window exceeded: prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "invalid_request_body", message: "Maximum context length is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "context_length_exceeded", message: "Maximum context length is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "context_window_exceeded", message: "Maximum context length is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "invalid_request_body", message: "Maximum context length is 128000 tokens. Prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "invalid_request_body", message: "Maximum context length is 128000 tokens, and prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "invalid_request_body", message: "Maximum context length is 128000 tokens, but prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "invalid_request_body", message: "Maximum context length is 128000 tokens, prompt token count of 140000 exceeds the limit of 16000." } },
    { error: { code: "invalid_request_body", message: "Prompt token count of 140000 exceeds the limit of 16000, and the model context window is 128000 tokens." } },
    { error: { code: "invalid_request_body", message: "Prompt token count of 140000 exceeds the limit of 16000, model context window is 128000 tokens." } },
    { error: { code: "invalid_request_body", message: "Prompt token count of 140000 exceeds the limit of 16000 (model context window is 128000 tokens)." } },
    { error: { code: "invalid_request_body", message: "Maximum context length is 128000 tokens; the input token count (20000) exceeds the maximum number of tokens allowed (16000)." } },
    { error: { code: "invalid_request_body", message: "Maximum context length is 128000 tokens, and the input token count (20000) exceeds the maximum number of tokens allowed (16000)." } },
    { error: { code: "invalid_request_body", message: "The input token count (20000) exceeds the maximum number of tokens allowed (16000), and the model context window is 128000 tokens." } },
  ]) {
    const classified = classifyUpstreamError(body, 400);
    assert.equal(classified?.maximum, 16000, JSON.stringify(body));
    assert.equal(classified?.[UPSTREAM_LIMIT_KIND], "prompt", JSON.stringify(body));
  }

  // Structured error.maximum retains highest priority over all prose bound patterns.
  const structuredOverridesMixed = classifyUpstreamError({
    error: {
      code: "context_length_exceeded",
      maximum: 200000,
      message: "Maximum context length is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000.",
    },
  }, 400);
  assert.equal(structuredOverridesMixed?.maximum, 200000);
  assert.equal(structuredOverridesMixed?.[UPSTREAM_LIMIT_KIND], undefined);

  const structuredPromptOverridesMixed = classifyUpstreamError({
    error: {
      code: "model_max_prompt_tokens_exceeded",
      maximum: 64000,
      message: "Maximum context length is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000.",
    },
  }, 400);
  assert.equal(structuredPromptOverridesMixed?.maximum, 64000);
  assert.equal(structuredPromptOverridesMixed?.[UPSTREAM_LIMIT_KIND], "prompt");

  // Context-only and context-window rejection bounds retain total-context semantics (UPSTREAM_LIMIT_KIND === undefined).
  for (const [body, expectedMaximum] of [
    [{ error: { code: "context_length_exceeded", message: "Maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens." } }, 128000],
    [{ error: { type: "invalid_request_error", message: "Maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens." } }, 128000],
    [{ error: { code: "context_window_exceeded", message: "Your request exceeds the context window limit of 16000 tokens." } }, 16000],
    [{ error: { code: "invalid_request_body", message: "Your input exceeds the context window limit of 16000 tokens." } }, 16000],
    [{ error: { code: "context_length_exceeded", message: "The input token count of 140000 exceeds the context window limit of 16000." } }, 16000],
    [{ error: { code: "context_length_exceeded", message: "The model context window is 128000 tokens; prompt token count exceeds the context length limit of 16000." } }, 16000],
    [{ error: { code: "context_length_exceeded", message: "Maximum context length is 128000 tokens; prompt token count exceeds the context length limit of 16000." } }, 16000],
  ]) {
    const classified = classifyUpstreamError(body, 400);
    assert.equal(classified?.maximum, expectedMaximum, JSON.stringify(body));
    assert.equal(classified?.[UPSTREAM_LIMIT_KIND], undefined, JSON.stringify(body));
  }
});

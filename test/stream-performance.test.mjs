import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { githubTokenPath } from "../src/auth.mjs";
import { chatCompletions, getCopilotToken, resetCopilotTokenForTests } from "../src/copilot.mjs";
import { forwardToChat } from "../src/responses-bridge.mjs";
import { proxyCopilotResponses } from "../src/responses-proxy.mjs";
import { runWithRequestContext } from "../src/request-context.mjs";
import {
  createStreamPerformanceMetrics,
  isChatOutputDelta,
  isResponsesOutputEvent,
  responsesTimingSource,
  measureRequestStage,
  measureRequestStageAsync,
} from "../src/stream-performance.mjs";

test("active metadata is bounded, independent and removed on every completion path", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });
  const first = metrics.begin("responses", { requestId: "safe", application: "codex_app", prompt: "PRIVATE" });
  first.setProvider("github");first.setModel("gpt-test");first.upstreamStarted();
  time = 12;first.upstreamHeaders(429);first.upstreamStarted();time = 20;first.firstOutput();
  const state = metrics.snapshot();
  assert.equal(state.active_total, 1);assert.equal(state.active_requests[0].upstream_attempts, 2);
  assert.equal(state.active_requests[0].application, "codex_app");
  assert.equal(state.active_requests[0].first_output_ms, 20);
  state.active_requests[0].attempts[0].http_status = 999;
  assert.equal(metrics.snapshot().active_requests[0].attempts[0].http_status, 429);
  first.terminal("failed", { origin: "transport" });
  assert.equal(metrics.snapshot().active_requests[0].terminal_outcome, "failed");
  const rest = Array.from({ length: 100 }, () => metrics.begin("responses_compact", { requestId: "not safe PRIVATE", application: "PRIVATE" }));
  const bounded = metrics.snapshot();
  assert.equal(bounded.active_total, 101);assert.equal(bounded.active_requests.length, 64);assert.equal(bounded.active_omitted, 37);
  assert.doesNotMatch(JSON.stringify(bounded), /PRIVATE/);
  first.finish({ failed: true });first.finish();
  for (const [index, request] of rest.entries()) request.finish(index % 2 ? { aborted: true } : { statusCode: 400 });
  assert.equal(metrics.snapshot().active_total, 0);assert.equal(metrics.snapshot().active_omitted, 0);
  assert.deepEqual(metrics.snapshot().active_requests, []);
  assert.equal(metrics.snapshot().by_route.responses.errors_with_output, 1);
});

test("histogram percentile estimates retain samples, partial failures and overflow without raw samples", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });
  assert.equal(metrics.snapshot().by_route.responses.ttft_ms.p50, null);
  for (const wait of [20, 150, 350_000]) {
    const request = metrics.begin("responses");request.upstreamStarted();time += wait;request.firstOutput();request.finish({ failed: true });
  }
  const metric = metrics.snapshot().by_route.responses.ttft_ms;
  assert.equal(metric.samples, 3);assert.equal(metric.p50, 200);assert.equal(metric.p95, 350_000);
  assert.equal(metric.percentiles_estimated, true);assert.equal(metric.max, 350_000);
  assert.equal(metrics.snapshot().by_route.responses.errors_with_output, 3);
});

test("the recent latency window separates headers and usable output, then rotates", () => {
  let time=0;
  const metrics=createStreamPerformanceMetrics({routeNames:["antigravity"],now:()=>time});
  const request=metrics.begin("antigravity",{application:"gemini_app"});
  request.setProvider("github");request.upstreamStarted();
  time=4500;request.upstreamHeaders(200);
  time=77200;request.antigravityProgress("downstream_first_content");request.firstOutput();
  request.finish({statusCode:200});
  assert.deepEqual(metrics.snapshot().recent_latency,[{application:"gemini_app",provider:"github",
    headers:{samples:1,p50:4500,p95:4500},content:{samples:1,p50:72700,p95:72700}}]);
  assert.equal(metrics.activitySnapshot().recent_latency,undefined);
  time=61*60000;
  assert.equal(metrics.snapshot().recent_latency,undefined);
});

test("slow Antigravity requests retain their delivery stages after the recent request ring rolls over",()=>{
  let time=0;
  const metrics=createStreamPerformanceMetrics({routeNames:["antigravity","responses"],now:()=>time});
  const slow=metrics.begin("antigravity",{requestId:"slow-request",application:"gemini_app"});
  slow.upstreamStarted();
  time=4500;slow.upstreamHeaders(200);slow.antigravityProgress("downstream_headers");
  time=5600;slow.antigravityProgress("upstream_first_bytes");slow.upstreamActivity();
  time=76000;slow.antigravityProgress("upstream_first_content");
  time=77200;slow.antigravityProgress("downstream_first_content");slow.firstOutput();slow.finish({statusCode:200});
  const retry=metrics.begin("antigravity",{requestId:"retry"});
  retry.observeContext({reconnect_request_id:"slow-request"});
  retry.finish({failed:true,statusCode:504});
  for(let n=0;n<25;n++)metrics.begin("responses",{requestId:"response-"+n}).finish({statusCode:200});
  const snapshot=metrics.snapshot();
  assert.equal(snapshot.recent_requests.some(row=>row.request_id==="slow-request"),false);
  const [original,linked]=snapshot.antigravity_incidents;
  assert.equal(original.timings_ms.upstream_first_bytes,5600);
  assert.equal(original.timings_ms.upstream_first_content,76000);
  assert.equal(original.timings_ms.downstream_first_content,77200);
  assert.equal(linked.context.reconnect_request_id,original.request_id);
});

test("output speed sums token intervals and durations instead of inverting average TPOT", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });
  for (const [tokens, milliseconds] of [[11, 1000], [101, 100]]) {
    const request = metrics.begin("responses");
    request.upstreamStarted(); request.firstOutput(); request.setOutputTokens(tokens);
    time += milliseconds; request.finish(); request.finish();
  }
  const result = metrics.snapshot().by_route.responses;
  assert.equal(result.tpot_us.avg, 50500); // Original per-request TPOT remains unchanged.
  assert.deepEqual(result.output_tokens_per_second, {
    avg: 100, samples: 2, unit: "token/s", aggregation: "time_weighted_per_request", estimated: true,
  });
});

test("output speed excludes missing usage, zero duration and invalid counts without inventing data", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });
  for (const tokens of [undefined, 0, 1, NaN, Infinity, -1, 2.5]) {
    const request = metrics.begin("responses");
    request.upstreamStarted(); request.firstOutput();
    if (tokens !== undefined) request.setOutputTokens(tokens);
    time += 10; request.finish();
  }
  const request = metrics.begin("responses");
  request.upstreamStarted(); request.firstOutput(); request.setOutputTokens(10); request.finish();
  assert.deepEqual(metrics.snapshot().by_route.responses.output_tokens_per_second, {
    avg: null, samples: 0, unit: "token/s", aggregation: "time_weighted_per_request", estimated: true,
  });
});

test("output speed excludes failed, incomplete and cancelled streams even when they report usage", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });
  for (const [outcome, options] of [["completed", {statusCode:200}], ["incomplete", {statusCode:200}],
    ["failed", {statusCode:200}], [null, {aborted:true}], [null, {statusCode:500}]]) {
    const request = metrics.begin("responses");
    request.upstreamStarted(); request.firstOutput(); request.setOutputTokens(outcome === "completed" ? 11 : 101);
    time += 100;
    if (outcome) request.terminal(outcome);
    request.finish(options);
  }
  const route = metrics.snapshot().by_route.responses;
  assert.equal(route.output_tokens_per_second.samples, 1);
  assert.equal(route.output_tokens_per_second.avg, 100);
  assert.equal(route.tpot_us.samples, 5);
});

test("attempt timing retains the first and last two attempts as isolated technical metadata", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });
  const request = metrics.begin("responses");
  for (let i = 0; i < 6; i++) {
    request.upstreamStarted(); time += 5; request.upstreamHeaders(i < 5 ? 400 : 200); time += 5;
  }
  request.finish();
  const attempts = metrics.snapshot().recent_requests[0].attempts;
  assert.deepEqual(attempts.map(a => [a.attempt, a.http_status]), [[1, 400], [5, 400], [6, 200]]);
  attempts[0].http_status = 999;
  assert.equal(metrics.snapshot().recent_requests[0].attempts[0].http_status, 400);
});

test("request timings include preparation without changing upstream TTFT and TPOT", async () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });
  const sample = metrics.begin("responses");
  await runWithRequestContext({ streamPerformance: sample }, async () => {
    await measureRequestStageAsync("admission", async () => { time += 10; });
    await measureRequestStageAsync("body", async () => { time += 25; });
    assert.equal(measureRequestStage("history", () => { time += 5; return 42; }), 42);
    await measureRequestStageAsync("images", async () => { time += 35; });
    measureRequestStage("serialization", () => { time += 5; });
    time = 100;
    sample.upstreamStarted();
    time = 350;
    sample.firstOutput();
    time = 400;
    sample.firstOutput();
    sample.setOutputTokens(6);
    time = 450;
    sample.finish();
    sample.finish();
  });
  const route = metrics.snapshot().by_route.responses;
  assert.equal(route.request_ttft_ms.avg, 350);
  assert.equal(route.request_ttft_ms.samples, 1);
  assert.equal(route.ttft_ms.avg, 250);
  assert.equal(route.tpot_us.avg, 20_000);
  assert.deepEqual(Object.fromEntries(Object.entries(route.preparation_ms).map(([stage, data]) => [stage, [data.samples, data.avg]])), {
    admission: [1, 10], body: [1, 25], history: [1, 5], images: [1, 35], serialization: [1, 5],
  });
});

test("timing evidence includes hidden reasoning and tools without changing output commitment", () => {
  for (const type of ["reasoning", "function_call", "custom_tool_call", "web_search_call", "multi_agent_call"]) {
    const event = { type: "response.output_item.added", item: { type, content: [], summary: [] } };
    assert.equal(responsesTimingSource(event), "announcement");
    assert.equal(isResponsesOutputEvent(event), false);
  }
  assert.equal(responsesTimingSource({ type: "response.output_item.added", item: { type: "message", content: [] } }), null);
  for (const type of ["function_call_output", "additional_tools", "compaction"]) {
    assert.equal(responsesTimingSource({ type: "response.output_item.added", item: { type, input: "not model output" } }), null);
  }
  assert.equal(responsesTimingSource({ type: "response.content_part.done", part: { text: "complete text" } }), "snapshot");
  assert.equal(responsesTimingSource({ type: "response.completed", response: { output: [{ type: "message", content: [{ text: "snapshot" }] }] } }), "snapshot");
  assert.equal(responsesTimingSource({ type: "response.output_item.added", item: { type: "program_output" } }), "runtime");
  assert.equal(responsesTimingSource({ type: "response.output_item.added", item: { type: "function_call", caller: { type: "program" } } }), "runtime");
  assert.equal(responsesTimingSource({ type: "response.output_text.delta", delta: "visible" }), "delta");
});

test("timing source is counted once and remains scalar metadata with isolated samples", () => {
  let now = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => now });
  const tracker = metrics.begin("responses");
  tracker.upstreamStarted();
  now = 20; tracker.firstOutput("announcement");
  now = 30; tracker.firstOutput("delta");
  tracker.setOutputTokens(3); now = 40; tracker.finish();
  const state = metrics.snapshot();
  assert.equal(state.by_route.responses.ttft_ms.avg, 20);
  assert.deepEqual(state.by_route.responses.first_output_sources, { delta: 0, announcement: 1, snapshot: 0, runtime: 0 });
  assert.equal(state.by_route.responses.tpot_us.samples, 1);
  assert.equal(state.by_route.responses.tpot_estimated, true);
  assert.equal(state.recent_requests[0].first_output_source, "announcement");
});

test("preparation timings retain original failures, count retries, and isolate concurrent request contexts", async () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });
  const first = metrics.begin("responses");
  const second = metrics.begin("responses_compact");
  const failure = new Error("preparation aborted");
  let resume;
  const gate = new Promise((resolve) => { resume = resolve; });
  const pending = runWithRequestContext({ streamPerformance: first }, () => measureRequestStageAsync("images", async () => {
    await gate;
    time += 7;
    throw failure;
  }));
  await runWithRequestContext({ streamPerformance: second }, async () => {
    assert.throws(() => measureRequestStage("serialization", () => { time += 3; throw failure; }), (error) => error === failure);
    assert.equal(await measureRequestStageAsync("images", async () => { time += 5; return "ready"; }), "ready");
  });
  resume();
  await assert.rejects(pending, (error) => error === failure);
  runWithRequestContext({ streamPerformance: first }, () => measureRequestStage("images", () => { time += 2; }));
  first.finish({ failed: true });
  second.finish();
  const routes = metrics.snapshot().by_route;
  assert.equal(routes.responses.preparation_ms.images.samples, 2);
  assert.equal(routes.responses.preparation_ms.images.avg, 8.5);
  assert.equal(routes.responses.preparation_ms.serialization.samples, 0);
  assert.equal(routes.responses_compact.preparation_ms.images.avg, 5);
  assert.equal(routes.responses_compact.preparation_ms.serialization.avg, 3);
  assert.equal(routes.responses.request_ttft_ms.samples, 0);
  assert.equal(measureRequestStage("history", () => 42), 42);
  assert.equal(await measureRequestStageAsync("body", async () => 43), 43);
});

function trackerSpy() {
  const calls = { firstOutput: 0, outputTokens: [], upstreamStarted: 0 };
  return {
    calls,
    tracker: {
      fail() {},
      firstOutput() { calls.firstOutput += 1; },
      setOutputTokens(value) { calls.outputTokens.push(value); },
      upstreamStarted() { calls.upstreamStarted += 1; },
    },
  };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("stream performance records exact aggregate TTFT and TPOT without retaining samples", () => {
  let time = 100;
  const metrics = createStreamPerformanceMetrics({ now: () => time });
  const sample = metrics.begin("responses");
  sample.upstreamStarted();
  time = 350;
  sample.firstOutput();
  sample.setOutputTokens(6);
  time = 450;
  sample.finish();

  const route = metrics.snapshot().by_route.responses;
  assert.equal(route.success_with_output, 1);
  assert.equal(route.ttft_ms.samples, 1);
  assert.equal(route.ttft_ms.avg, 250);
  assert.equal(route.tpot_us.avg, 20_000);
  assert.equal(route.tpot_us.samples, 1);
  assert.deepEqual(route.ttft_ms.buckets.at(-1), { lower: 300_000, upper: null, count: 0 });
  assert.equal(route.tpot_us.buckets[0].upper, 500);
});

test("first-output classifiers include generated content and exclude envelope frames", () => {
  assert.equal(isResponsesOutputEvent({ type: "response.reasoning_summary_text.delta", delta: "thinking" }), true);
  assert.equal(isResponsesOutputEvent({ type: "response.output_item.added", delta: "not output" }), false);
  assert.equal(isResponsesOutputEvent({ delta: "refused" }, "response.refusal.delta"), true);
  assert.equal(isChatOutputDelta({ reasoning_content: "thinking" }), true);
  assert.equal(isChatOutputDelta({ refusal: "no" }), true);
  assert.equal(isChatOutputDelta({ tool_calls: [{}] }), true);
  assert.equal(isChatOutputDelta({ role: "assistant", content: "" }), false);
});

test("stream performance distinguishes neutral, zero-output, and partial-output failures", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });

  metrics.begin("responses").finish();
  metrics.begin("responses").finish({ failed: true });
  const zero = metrics.begin("responses");
  zero.upstreamStarted();
  zero.finish({ failed: true });
  const partial = metrics.begin("responses");
  partial.upstreamStarted();
  time = 25;
  partial.firstOutput();
  partial.fail();
  partial.finish();

  const route = metrics.snapshot().by_route.responses;
  assert.equal(route.neutral, 2);
  assert.equal(route.zero_output_errors, 1);
  assert.equal(route.errors_with_output, 1);
  assert.equal(route.ttft_ms.samples, 1);
  assert.equal(route.tpot_us.samples, 0);
});

test("stream performance separates model terminal outcomes from HTTP status", () => {
  const metrics = createStreamPerformanceMetrics({ now: () => 10 });
  const incomplete = metrics.begin("responses");
  incomplete.upstreamStarted();
  incomplete.firstOutput();
  incomplete.terminal("incomplete", { model: "gpt-5.6-sol", origin: "upstream_response", reason: "max_output_tokens" });
  incomplete.finish({ statusCode: 200 });

  const upstreamFailed = metrics.begin("responses");
  upstreamFailed.upstreamStarted();
  upstreamFailed.terminal("failed", { model: "gpt-6-astra", origin: "upstream_event" });
  upstreamFailed.finish({ statusCode: 200 });

  const cancelled = metrics.begin("responses");
  cancelled.upstreamStarted();
  cancelled.finish({ aborted: true });

  const invalid = metrics.begin("responses");
  invalid.setModel("gpt-4o");
  invalid.setErrorOrigin("client_validation");
  invalid.finish({ failed: true, statusCode: 400 });

  const route = metrics.snapshot().by_route.responses;
  assert.equal(route.errors_with_output, 1);
  assert.equal(route.success_with_output, 0);
  assert.deepEqual(route.terminal_outcomes.totals, {
    completed: 0, incomplete: 1, failed: 1, cancelled: 1, unknown: 1,
  });
  assert.equal(route.terminal_outcomes.by_model["gpt-5.6-sol"].incomplete, 1);
  assert.equal(route.terminal_outcomes.by_model["gpt-4o"].unknown, 1);
  assert.equal(route.terminal_outcomes.by_origin.upstream_response.incomplete, 1);
  assert.equal(route.terminal_outcomes.by_origin.upstream_event.failed, 1);
  assert.equal(route.terminal_outcomes.incomplete_reasons.max_output_tokens, 1);
  assert.equal(route.terminal_outcomes.by_origin.client_validation.unknown, 1);
  assert.equal(route.terminal_outcomes.by_origin.client_disconnect.cancelled, 1);
});

test("model outcome labels remain bounded for arbitrary request models", () => {
  const metrics = createStreamPerformanceMetrics();
  for (let index = 0; index < 40; index += 1) {
    const request = metrics.begin("responses");
    request.terminal("completed", { model: `gpt-fixture-${index}`, origin: "upstream_response" });
    request.finish();
  }
  const models = metrics.snapshot().by_route.responses.terminal_outcomes.by_model;
  assert.ok(Object.keys(models).length <= 33);
  assert.ok(models.other.completed > 0);
});

test("request timeline records stages, retry attempts and activity without changing TTFT", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time, wallNow: () => "2026-10-05T00:00:00Z" });
  const request = metrics.begin("responses", { requestId: "request-1", prompt: "private-prompt" });
  const admission = request.beginStage("admission");
  time = 5; admission(); admission();
  request.setModel("gpt-6-astra");
  time = 10; request.upstreamStarted();
  time = 20; request.upstreamHeaders();
  time = 30; request.upstreamActivity();
  time = 40; request.upstreamStarted();
  time = 45; request.upstreamHeaders();
  time = 50; request.firstOutput();
  time = 80; request.upstreamActivity();
  time = 90; request.terminal("completed", { origin: "upstream_response" });
  time = 95; request.finish({ statusCode: 200 }); request.finish();
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.by_route.responses.ttft_ms.avg, 40);
  assert.equal(snapshot.recent_requests.length, 1);
  assert.deepEqual(snapshot.recent_requests[0], {
    request_id: "request-1", application: "api", purpose: "conversation", provider: "unknown", at: "2026-10-05T00:00:00Z", route: "responses", model: "gpt-6-astra",
    outcome: "completed", origin: "upstream_response", phase: "upstream_stream", failed: false, empty_stream_completion: false,
    http_status: 200, upstream_attempts: 2, first_output_source: "delta", timings_ms: { admission: 5, body: 0, history: 0,
      images: 0, serialization: 0, upstream_start: 10, upstream_headers: 45, first_output: 50,
      last_activity: 80, terminal: 90, finished: 95 },
    context: { payload_bytes: null, images: null, input_tokens: null, context_window_tokens: null, output_tokens: null, max_output_tokens_requested: null, max_output_tokens_sent: null },
    attempts: [{ attempt: 1, started_ms: 10, headers_ms: 20, http_status: null },
      { attempt: 2, started_ms: 40, headers_ms: 45, http_status: null }],
  });
  snapshot.recent_requests[0].timings_ms.finished = 12345;
  assert.equal(metrics.snapshot().recent_requests[0].timings_ms.finished, 95);
  assert.doesNotMatch(JSON.stringify(metrics.snapshot()), /private-prompt/);
});

test("request context retains only bounded numeric observations and isolated snapshots", () => {
  const metrics = createStreamPerformanceMetrics();
  const tracker = metrics.begin("responses");
  tracker.observeContext({ payload_bytes: 2048, images: 2, input_tokens: 100, context_window_tokens: 1000,
    prompt: "private-prompt", image: "private-image", token: "secret" });
  tracker.observeContext({ payload_bytes: NaN, images: -1, input_tokens: null, context_window_tokens: 0 });
  tracker.finish({ statusCode: 200 });
  const first = metrics.snapshot();
  assert.deepEqual(first.recent_requests[0].context, { payload_bytes: 2048, images: 2, input_tokens: 100, context_window_tokens: 1000, output_tokens: null, max_output_tokens_requested: null, max_output_tokens_sent: null });
  first.recent_requests[0].context.input_tokens = 999;
  assert.equal(metrics.snapshot().recent_requests[0].context.input_tokens, 100);
  assert.doesNotMatch(JSON.stringify(metrics.snapshot()), /private-prompt|private-image|secret/);
});

test("timeline bounds retention and covers JSON, validation, disconnect and partial stream failures", () => {
  const metrics = createStreamPerformanceMetrics({ now: () => 1 });
  assert.equal(metrics.begin("models"), null);
  const json = metrics.begin("responses", { requestId: "json" });
  json.upstreamStarted(false); json.upstreamHeaders();
  json.terminal("completed", { origin: "upstream_response" }); json.finish({ statusCode: 200 });
  assert.equal(metrics.snapshot().by_route.responses.ttft_ms.samples, 0);
  assert.equal(metrics.snapshot().recent_requests[0].upstream_attempts, 1);
  for (let index = 0; index < 25; index += 1) {
    const request = metrics.begin("responses", { requestId: `request-${index}` });
    request.beginStage("body")();
    request.setErrorOrigin("client_validation");
    request.finish({ statusCode: 400, failed: true });
  }
  const partial = metrics.begin("responses", { requestId: "partial" });
  partial.upstreamStarted(); partial.upstreamHeaders(); partial.firstOutput(); partial.upstreamActivity();
  partial.setErrorOrigin("transport"); partial.fail(); partial.finish({ statusCode: 200 });
  const cancelled = metrics.begin("responses_compact", { requestId: "cancelled" });
  cancelled.finish({ aborted: true });
  const recent = metrics.snapshot().recent_requests;
  assert.equal(recent.length, 20);
  assert.equal(recent[0].request_id, "request-7");
  assert.equal(recent.at(-2).outcome, "unknown");
  assert.equal(recent.at(-2).phase, "upstream_stream");
  assert.equal(recent.at(-2).origin, "transport");
  assert.equal(recent.at(-2).failed, true);
  assert.equal(recent.at(-1).outcome, "cancelled");
  assert.equal(recent.at(-1).origin, "client_disconnect");
});

test("Copilot transport starts TTFT immediately before a streaming upstream request", async () => {
  resetCopilotTokenForTests();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-stream-performance-"));
  const tokenPath = githubTokenPath(home);
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, "ghu_test");
  const originalLog = console.log;
  console.log = () => {};
  try {
    await getCopilotToken({
      home,
      fetchImpl: async () => jsonResponse(200, {
        token: "copilot_test",
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      }),
    });
    const { calls, tracker } = trackerSpy();
    await runWithRequestContext({ streamPerformance: tracker }, () => chatCompletions({
      model: "gpt-4o",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    }, {
      fetchImpl: async (_url, options) => {
        assert.equal(JSON.parse(options.body).stream_options.include_usage, true);
        return new Response("data: [DONE]\n\n", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    }));
    assert.equal(calls.upstreamStarted, 1);
  } finally {
    console.log = originalLog;
    resetCopilotTokenForTests();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Chat fallback and native Responses streams record first output once and capture final output tokens", async () => {
  const chat = trackerSpy();
  const chatBody = [
    'data: {"choices":[{"delta":{"content":"a"}}]}',
    'data: {"choices":[{"delta":{"content":"b"}}]}',
    'data: {"choices":[],"usage":{"completion_tokens":4}}',
    "data: [DONE]",
    "",
  ].join("\n\n");
  await runWithRequestContext({ streamPerformance: chat.tracker }, () => forwardToChat(
    { model: "gpt-4o", messages: [], stream: true },
    async () => {},
    () => {},
    () => assert.fail("valid Chat stream should not fail"),
    { chatCompletionsFn: async () => new Response(chatBody, { headers: { "Content-Type": "text/event-stream" } }) },
  ));
  assert.equal(chat.calls.firstOutput, 1);
  assert.deepEqual(chat.calls.outputTokens, [4]);

  const native = trackerSpy();
  const nativeBody = [
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"a"}',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"b"}',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_metrics","status":"completed","output":[]},"usage":{"output_tokens":6}}',
    "",
  ].join("\n\n");
  const res = {
    destroyed: false,
    headersSent: false,
    writableEnded: false,
    writeHead() { this.headersSent = true; },
    write() { return true; },
    end() { this.writableEnded = true; },
  };
  await runWithRequestContext({ streamPerformance: native.tracker }, () => proxyCopilotResponses({
    body: { model: "gpt-5.6-sol", stream: true, input: [] },
    historyInputItems: [],
    inputItems: [],
    surface: "responses",
  }, {}, res, async () => new Response(nativeBody, {
    headers: { "Content-Type": "text/event-stream" },
  })));
  assert.equal(native.calls.firstOutput, 1);
  assert.deepEqual(native.calls.outputTokens, [6]);
});

test("native response.incomplete is not a successful stream despite HTTP 200 and partial output", async () => {
  const metrics = createStreamPerformanceMetrics();
  const tracker = metrics.begin("responses");
  const res = {
    destroyed: false, headersSent: false, writableEnded: false, statusCode: 200,
    writeHead(statusCode) { this.statusCode = statusCode; this.headersSent = true; },
    write() { return true; },
    end() { this.writableEnded = true; },
  };
  const events = [
    { type: "response.output_text.delta", output_index: 0, delta: "partial" },
    { type: "response.incomplete", response: { id: "resp_partial", status: "incomplete", model: "gpt-5.6-sol", incomplete_details: { reason: "max_output_tokens" }, output: [] } },
  ];
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const result = await runWithRequestContext({ streamPerformance: tracker }, async () => {
    tracker.upstreamStarted();
    const value = await proxyCopilotResponses({
      body: { model: "gpt-5.6-sol", stream: true, input: [] }, surface: "responses",
    }, {}, res, async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
    tracker.finish({ statusCode: res.statusCode });
    return value;
  });
  const route = metrics.snapshot().by_route.responses;
  assert.equal(res.statusCode, 200);
  assert.deepEqual(result, { successful: false, compacted: false });
  assert.equal(route.errors_with_output, 1);
  assert.equal(route.success_with_output, 0);
  assert.equal(route.terminal_outcomes.totals.incomplete, 1);
  assert.equal(route.terminal_outcomes.by_model["gpt-5.6-sol"].incomplete, 1);
  assert.equal(route.terminal_outcomes.incomplete_reasons.max_output_tokens, 1);
});

test("source metrics pin request identity, separate same-model outcomes and bound label growth", () => {
  const metrics = createStreamPerformanceMetrics();
  const github = metrics.begin("responses"), m365 = metrics.begin("responses");
  github.setProvider("github");github.setModel("gpt-shared");m365.setProvider("m365");m365.setModel("gpt-shared");
  assert.equal(metrics.snapshot().by_route.responses.by_provider.github.active, 1);
  github.setProvider("m365");github.terminal("completed");github.finish();github.finish();
  m365.terminal("cancelled", { origin: "client_disconnect" });m365.finish({ aborted: true });
  let sources = metrics.snapshot().by_route.responses.by_provider;
  assert.equal(sources.github.terminal_outcomes.by_model["gpt-shared"].completed, 1);
  assert.equal(sources.m365.terminal_outcomes.by_model["gpt-shared"].cancelled, 1);
  assert.equal(sources.github.active, 0);assert.equal(sources.m365.finished, 1);
  sources.github.terminal_outcomes.totals.completed = 99;
  assert.equal(metrics.snapshot().by_route.responses.by_provider.github.terminal_outcomes.totals.completed, 1);
  for (let i = 0; i < 100; i++) { const request = metrics.begin("responses");request.setProvider(`fixture_${i}`);request.setModel(`gpt-fixture-${i}`);request.finish(); }
  sources = metrics.snapshot().by_route.responses.by_provider;
  assert.ok(Object.keys(sources).length <= 19);assert.ok(Object.keys(sources.other.terminal_outcomes.by_model).length <= 33);
  const unknown = createStreamPerformanceMetrics();unknown.begin("responses").finish();
  assert.equal(unknown.snapshot().by_route.responses.by_provider.unknown.terminal_outcomes.totals.unknown, 1);
});

test("same-session follow-up identifies the previous tool request without joining another session", () => {
  const metrics = createStreamPerformanceMetrics();
  const first = metrics.begin("responses", { requestId: "first", application: "codex" });
  first.setProvider("github");first.observeSession("a".repeat(64));first.terminal("completed", { origin: "upstream_event" });first.finish();
  const next = metrics.begin("responses", { requestId: "next", application: "codex" });next.setProvider("github");next.observeSession("a".repeat(64));
  const other = metrics.begin("responses", { requestId: "other", application: "codex" });other.setProvider("github");other.observeSession("b".repeat(64));
  const rows = metrics.snapshot().active_requests;
  assert.equal(rows.find(row => row.request_id === "next").previous_request.request_id, "first");
  assert.equal(rows.find(row => row.request_id === "other").previous_request, null);
  next.finish();other.finish();
});

test("stream performance backfills context.output_tokens, fixes buffered gateway tool throughput, and isolates local replays from TTFT", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"], now: () => time });

  // Bug #6 & #8: buffered tool tail (firstOutputAt >= lastActivityAt) uses [upstreamFirstContentAt, lastActivityAt]
  const buffered = metrics.begin("antigravity", { requestId: "buffered-tool", application: "gemini_app" });
  buffered.setProvider("github");
  buffered.setModel("gemini-4-carbon");
  buffered.upstreamStarted();
  time = 1000; buffered.upstreamHeaders(200);
  time = 10_000; buffered.antigravityProgress("upstream_first_content"); buffered.upstreamActivity();
  time = 12_500; buffered.upstreamActivity();
  time = 12_505; buffered.firstOutput("delta");
  buffered.setOutputTokens(101);
  buffered.terminal("completed", { origin: "chat_completion", stopReason: "tool_use" });
  time = 12_506; buffered.finish({ statusCode: 200 });

  // Single-chunk buffered tail where upstream_first_content === last_activity must not emit fake ultra-high rate
  const singleChunk = metrics.begin("antigravity", { requestId: "single-chunk-tool", application: "gemini_app" });
  singleChunk.setProvider("github");
  singleChunk.setModel("gemini-4-carbon");
  singleChunk.upstreamStarted();
  time = 20_000; singleChunk.upstreamHeaders(200);
  time = 25_000; singleChunk.antigravityProgress("upstream_first_content"); singleChunk.upstreamActivity();
  time = 25_002; singleChunk.firstOutput("delta");
  singleChunk.setOutputTokens(501);
  singleChunk.terminal("completed", { origin: "chat_completion", stopReason: "tool_use" });
  time = 25_003; singleChunk.finish({ statusCode: 200 });

  // Bug #9: local serial tool-batch replay (attempts === 0) must not inflate model outcomes, provider completions, or TTFT
  const replay = metrics.begin("antigravity", { requestId: "local-replay", application: "gemini_app" });
  replay.setProvider("github");
  replay.setModel("gemini-4-carbon");
  replay.setPhase("local_replay");
  replay.observeContext({ gateway_tool_batch_replay: 1 });
  time = 30_005; replay.firstOutput("delta");
  replay.terminal("completed", { origin: "local_replay", stopReason: "tool_use" });
  time = 30_006; replay.finish({ statusCode: 200 });

  const snapshot = metrics.snapshot();
  const route = snapshot.by_route.antigravity;
  assert.equal(route.output_tokens_per_second.samples, 1);
  assert.equal(route.output_tokens_per_second.avg, 40);
  assert.equal(route.tpot_us.samples, 1);
  assert.equal(route.tpot_us.avg, 25_000);
  assert.equal(route.ttft_ms.samples, 2);
  assert.equal(route.request_ttft_ms.samples, 2);
  assert.equal(route.by_provider.github.request_ttft_ms.samples, 2);
  assert.equal(route.terminal_outcomes.totals.completed, 2);
  assert.equal(route.by_provider.github.requests, 2);
  assert.equal(route.by_provider.github.finished, 2);
  assert.equal(route.by_provider.github.terminal_outcomes.totals.completed, 2);
  const bufferedRecord = snapshot.recent_requests.find(row => row.request_id === "buffered-tool");
  assert.equal(bufferedRecord.context.output_tokens, 101);
  assert.equal(bufferedRecord.stop_reason, "tool_use");
  assert.equal(bufferedRecord.origin, "chat_completion");
  const replayRecord = snapshot.recent_requests.find(row => row.request_id === "local-replay");
  assert.equal(replayRecord.phase, "local_replay");
  assert.equal(replayRecord.stop_reason, "tool_use");
  assert.equal(replayRecord.origin, "local_replay");
  assert.equal(replayRecord.context.gateway_tool_batch_replay, 1);
  assert.equal(replayRecord.upstream_attempts, 0);
});

test("client cancellations count as neutral rather than stream errors before or after first output", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ now: () => time });

  const zeroOutputCancel = metrics.begin("responses", { requestId: "cancel-before-output" });
  zeroOutputCancel.upstreamStarted();
  time = 25;
  zeroOutputCancel.terminal("cancelled", { model: "gpt-5.4", origin: "client_disconnect" });
  zeroOutputCancel.finish({ aborted: true, statusCode: 499 });

  const partialCancel = metrics.begin("responses", { requestId: "cancel-after-output" });
  partialCancel.upstreamStarted();
  time = 50;
  partialCancel.firstOutput();
  time = 150;
  partialCancel.setOutputTokens(11);
  partialCancel.terminal("cancelled", { model: "gpt-5.4", origin: "client_disconnect" });
  partialCancel.finish({ aborted: true, statusCode: 200 });

  const abortedWithoutTerminal = metrics.begin("responses", { requestId: "aborted-after-output" });
  abortedWithoutTerminal.upstreamStarted();
  time = 200;
  abortedWithoutTerminal.firstOutput();
  time = 300;
  abortedWithoutTerminal.setOutputTokens(11);
  abortedWithoutTerminal.finish({ aborted: true, statusCode: 200 });

  const serverErrorWhileAborted = metrics.begin("responses", { requestId: "error-500-aborted" });
  serverErrorWhileAborted.upstreamStarted();
  serverErrorWhileAborted.terminal("failed", { origin: "upstream_http" });
  serverErrorWhileAborted.finish({ failed: true, aborted: true, statusCode: 500 });

  const snapshot = metrics.snapshot();
  const route = snapshot.by_route.responses;
  assert.equal(route.neutral, 3);
  assert.equal(route.zero_output_errors, 1);
  assert.equal(route.errors_with_output, 0);
  assert.equal(route.success_with_output, 0);
  assert.equal(route.output_tokens_per_second.samples, 0);
  assert.equal(route.terminal_outcomes.totals.cancelled, 3);
  for (const id of ["cancel-before-output", "cancel-after-output", "aborted-after-output"]) {
    const rec = snapshot.recent_requests.find(row => row.request_id === id);
    assert.equal(rec.outcome, "cancelled");
    assert.equal(rec.failed, false);
  }
  assert.equal(snapshot.recent_requests.find(row => row.request_id === "error-500-aborted").failed, true);
});

test("upstreamHeaders preserves captured provider status on an attempt while recording fresh statuses on retries", () => {
  let time = 0;
  const metrics = createStreamPerformanceMetrics({ routeNames: ["messages"], now: () => time });
  const req = metrics.begin("messages", { requestId: "translated-status" });
  time = 10; req.upstreamStarted(false);
  time = 25; req.upstreamHeaders(200);
  // A subsequent bridge-translated status must not overwrite the captured provider status or timing.
  time = 40; req.upstreamHeaders(429);
  // A new retry attempt gets its own header status and timing.
  time = 50; req.upstreamStarted(false);
  time = 65; req.upstreamHeaders(503);
  time = 70; req.terminal("failed", { origin: "upstream_http" });
  req.finish({ failed: true, statusCode: 503 });
  const rec = metrics.snapshot().recent_requests[0];
  assert.equal(rec.attempts.length, 2);
  assert.equal(rec.attempts[0].http_status, 200);
  assert.equal(rec.attempts[0].headers_ms, 25);
  assert.equal(rec.attempts[1].http_status, 503);
  assert.equal(rec.attempts[1].headers_ms, 65);
});

test("stream performance preserves CCDX Claude aliases, ignores synthetic connections provider, and avoids poisoning unknown on pre-resolve rejection", () => {
  const metrics = createStreamPerformanceMetrics({ routeNames: ["messages"] });
  for (const [raw, expected] of [
    ["ccdx/claude-compatible-1234567890", "ccdx/claude-compatible-1234567890"],
    ["mythos-ccdx-42", "mythos-ccdx-42"],
    ["ccdx-99.anthropic.claude-opus-4-6", "ccdx-99.anthropic.claude-opus-4-6"],
    ["ccdx/model-777", "ccdx/model-777"],
    ["ccdx/claude-compatible-notdigits", "other"],
    ["ccdx-1.anthropic.bad/slash", "other"],
    ["sk-ant-secret-token", "other"],
  ]) {
    const req = metrics.begin("messages", { application: "claude_app" });
    req.setProvider("connections");
    req.setModel(raw, { configured: false });
    req.terminal("failed", { origin: "client_validation" });
    req.finish({ failed: true, statusCode: 400, rejectionReason: "ccdx_model_not_selected" });
    const latest = metrics.snapshot().recent_requests.at(-1);
    assert.equal(latest.model, expected, raw);
    assert.equal(latest.provider, undefined, raw);
  }
  const byProvider = metrics.snapshot().by_route.messages.by_provider;
  assert.equal(byProvider.connections, undefined);
  assert.equal(byProvider.unknown, undefined);
});

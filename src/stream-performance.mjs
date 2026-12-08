import { performance } from "node:perf_hooks";
import { currentRequestContext, requestPurpose } from "./request-context.mjs";
import { isProviderId } from "./provider-metadata.mjs";
import { applicationLabel } from "./request-application.mjs";
import { createContextMetrics } from "./context-metrics.mjs";
import { createChangeSignal } from "./activity-events.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";
import { createToolActivity, isToolActivityOutput } from "./tool-activity.mjs";

const PERFORMANCE_ROUTES = Object.freeze(["responses", "responses_compact"]);
const PREPARATION_STAGES = Object.freeze(["admission", "body", "history", "images", "serialization"]);
const TERMINAL_OUTCOMES = Object.freeze(["completed", "incomplete", "failed", "cancelled", "unknown"]);
const INCOMPLETE_REASONS = new Set(["max_output_tokens", "max_messages", "content_filter", "steered", "invalid_tool_call"]);
const TERMINAL_ORIGINS = new Set([
  "upstream_response", "upstream_event", "chat_completion", "local_replay", "client_validation",
  "upstream_http", "transport", "privacy", "source_admission", "client_disconnect", "carbon_tool_validation", "unclassified",
]);
const MAX_MODEL_OUTCOME_LABELS = 32;
const MAX_RECENT_REQUESTS = 20;
const MAX_ANTIGRAVITY_INCIDENTS = 12;
const ANTIGRAVITY_PROGRESS = ["downstream_headers", "upstream_first_bytes", "upstream_first_content", "downstream_first_content"];
const MAX_ACTIVE_REQUESTS = 64;
const MAX_PROVIDER_LABELS = 18;
const PREPARATION_EDGES_MS = Object.freeze([1, 2, 5, 10, 20, 50, 100, 250, 500, 1_000, 5_000, 30_000, 120_000]);
const TTFT_EDGES_MS = Object.freeze([
  100, 200, 300, 500, 700, 1_000, 1_400, 2_000, 2_800, 4_000,
  5_500, 8_000, 12_000, 16_000, 24_000, 36_000, 60_000, 120_000, 300_000,
]);
const TPOT_EDGES_US = Object.freeze([
  500, 1_000, 2_000, 3_333, 5_000, 6_667, 8_333, 10_000, 12_500, 14_286,
  16_667, 20_000, 25_000, 33_333, 40_000, 50_000, 66_667, 100_000,
  150_000, 250_000, 500_000, 1_000_000, 2_500_000, 10_000_000,
]);

const RESPONSES_OUTPUT_EVENT_TYPES = new Set([
  "response.output_text.delta",
  "response.function_call_arguments.delta",
  "response.custom_tool_call_input.delta",
  "response.refusal.delta",
  "response.reasoning_text.delta",
  "response.reasoning_summary_text.delta",
]);

const IGNORED_TIMING_ITEM_TYPES = new Set([
  "function_call_output", "custom_tool_call_output", "computer_call_output",
  "additional_tools", "compaction", "compaction_summary", "mcp_approval_response",
]);
const RUNTIME_TIMING_ITEM_TYPES = new Set(["program_output", "shell_call_output", "tool_search_output"]);
const ANNOUNCED_TIMING_ITEM_TYPES = new Set([
  "reasoning", "function_call", "custom_tool_call", "web_search_call", "file_search_call",
  "computer_call", "tool_search_call", "mcp_call", "program", "multi_agent_call", "image_generation_call",
]);
const SNAPSHOT_PART_EVENT_TYPES = new Set([
  "response.content_part.added", "response.content_part.done",
  "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
]);
const TERMINAL_TIMING_EVENT_TYPES = new Set(["response.completed", "response.incomplete", "response.failed"]);
const HEALTH_PROBE_STATES = new Set(["recognized", "stored", "not_stored", "reused_recent", "reused_inflight"]);
const HEALTH_PROBE_SHAPES = new Set(["text", "empty", "thinking_only", "other_content", "invalid_message", "too_large", "http_status"]);
const VERIFIED_APPLICATIONS = new Set(["codex", "claude_app", "claude_code"]);
const REASONING_EFFORT_VALUES = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const USAGE_STATE_VALUES = new Set(["pending", "reported", "partial", "missing", "unavailable"]);
const PRIVACY_STATE_VALUES = new Set(["checked", "partial", "rules_only", "failed", "cancelled"]);
const STOP_REASON_VALUES = new Set([
  "end_turn", "max_tokens", "tool_use", "stop_sequence",
  "pause_turn", "refusal", "model_context_window_exceeded", "content_filter",
]);
const CONTEXT_INTEGER_KEYS = new Set([
  "payload_bytes", "images", "input_tokens", "context_window_tokens", "output_tokens",
  "max_output_tokens_requested", "max_output_tokens_sent", "compaction", "routing_reason",
  "privacy_count", "privacy_ms", "privacy_queue_ms", "privacy_engine_ms",
  "privacy_checked_texts", "privacy_fallback_texts", "privacy_pending_bytes", "privacy_new_bytes",
  "privacy_pending_windows", "privacy_wait_budget_ms", "privacy_buffered_bytes", "privacy_terminal_seen",
  "client_tool_errors_received", "gateway_tool_batch_replay",
]);
const SAFE_REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const HEALTH_PROBE_GROUP_PATTERN = /^[a-f0-9]{16}$/;
const REQUESTED_MODEL_PATTERN = /^[\w][\w./:@+-]{0,159}$/;
const PRIVACY_TOKEN_PATTERN = /^[a-z0-9_.]{1,80}$/;
const CAPABILITY_TOKEN_PATTERN = /^[a-z0-9_,]{1,80}$/;

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

export function isResponsesOutputEvent(event, eventType = event?.type) {
  return RESPONSES_OUTPUT_EVENT_TYPES.has(eventType) && nonEmptyString(event?.delta);
}

function timingItemSource(item, announced = false) {
  if (!item || typeof item !== "object") return null;
  if (IGNORED_TIMING_ITEM_TYPES.has(item.type)) return null;
  if (RUNTIME_TIMING_ITEM_TYPES.has(item.type)) return "runtime";
  if (item.caller?.type === "program") return "runtime";
  if (announced && ANNOUNCED_TIMING_ITEM_TYPES.has(item.type)) return "announcement";
  const content = item.content || item.summary;
  if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i++) {
      const part = content[i];
      if (nonEmptyString(part?.text) || nonEmptyString(part?.refusal)) return "snapshot";
    }
  }
  if (nonEmptyString(item.arguments) || nonEmptyString(item.input)) return "snapshot";
  return null;
}

// Timing evidence is separate from the output/compatibility-retry commitment.
export function responsesTimingSource(event, eventType = event?.type) {
  if (isResponsesOutputEvent(event, eventType)) return "delta";
  if (eventType === "response.output_item.added" || eventType === "response.output_item.done") {
    return timingItemSource(event.item, eventType === "response.output_item.added");
  }
  if (SNAPSHOT_PART_EVENT_TYPES.has(eventType)
    && (nonEmptyString(event.part?.text) || nonEmptyString(event.part?.refusal))) return "snapshot";
  if (eventType === "response.shell_call_output_content.delta"
    && (nonEmptyString(event.delta?.stdout) || nonEmptyString(event.delta?.stderr))) return "runtime";
  if (TERMINAL_TIMING_EVENT_TYPES.has(eventType)) {
    const output = event.response?.output;
    if (!Array.isArray(output)) return null;
    let runtime = null;
    for (let i = 0; i < output.length; i++) {
      const source = timingItemSource(output[i]);
      if (source && source !== "runtime") return source;
      runtime ||= source;
    }
    return runtime;
  }
  return null;
}

export function isChatOutputDelta(delta) {
  if (!delta || typeof delta !== "object") return false;
  return nonEmptyString(delta.content)
    || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
    || nonEmptyString(delta.refusal)
    || nonEmptyString(delta.reasoning)
    || nonEmptyString(delta.reasoning_content)
    || nonEmptyString(delta.reasoning_text);
}

export function isMessagesOutputDelta(delta) {
  if (!delta || typeof delta !== "object") return false;
  return delta.type === "text_delta" && nonEmptyString(delta.text)
    || delta.type === "thinking_delta" && nonEmptyString(delta.thinking)
    || delta.type === "input_json_delta" && nonEmptyString(delta.partial_json);
}

function createHistogram(edges) {
  return {
    edges,
    counts: new Uint32Array(edges.length + 1),
    samples: 0,
    total: 0,
    max: 0,
  };
}

function observe(histogram, value) {
  if (!Number.isFinite(value) || value < 0) return;
  let index = 0;
  while (index < histogram.edges.length && value > histogram.edges[index]) index += 1;
  histogram.counts[index] += 1;
  histogram.samples += 1;
  histogram.total += value;
  histogram.max = Math.max(histogram.max, value);
}

function histogramSnapshot(histogram, unit) {
  if (!histogram.samples) return { unit, samples: 0, avg: 0, max: 0, p50: null, p95: null,
    percentiles_estimated: true, buckets: [] };
  let lower = 0;
  const buckets = histogram.edges.map((upper, index) => {
    const bucket = { lower, upper, count: histogram.counts[index] };
    lower = upper;
    return bucket;
  });
  buckets.push({ lower, upper: null, count: histogram.counts.at(-1) });
  const percentile = fraction => {
    const rank = Math.ceil(histogram.samples * fraction);
    let count = 0;
    for (const bucket of buckets) {
      count += bucket.count;
      if (count >= rank) return Math.min(bucket.upper ?? histogram.max, histogram.max);
    }
    return null;
  };
  return {
    unit,
    samples: histogram.samples,
    avg: Number((histogram.total / histogram.samples).toFixed(1)),
    max: histogram.max,
    p50: percentile(0.5),
    p95: percentile(0.95),
    percentiles_estimated: true,
    buckets,
  };
}

function recentLatencyWindow(now) {
  const minutes = 60, buckets = [];
  const pair = (application, provider) => ({ application, provider, headers: createHistogram(TTFT_EDGES_MS), content: createHistogram(TTFT_EDGES_MS) });
  const merge = (sum, part) => {
    sum.samples += part.samples;sum.total += part.total;sum.max = Math.max(sum.max, part.max);
    for (let i = 0; i < sum.counts.length; i++) sum.counts[i] += part.counts[i];
  };
  const summary = histogram => {
    const { samples, p50, p95 } = histogramSnapshot(histogram, "ms");
    return { samples, p50, p95 };
  };
  return {
    record(at, application, provider, started, headers, first) {
      if (started === null || headers === null) return;
      const minute = Math.floor(at / 60_000), slot = minute % minutes;
      if (buckets[slot]?.minute !== minute) buckets[slot] = { minute, groups: new Map() };
      const { groups } = buckets[slot];
      let key = application + "/" + provider;
      if (!groups.has(key) && groups.size >= 64) { key = application + "/other";provider = "other"; }
      if (!groups.has(key)) groups.set(key, pair(application, provider));
      const group = groups.get(key);
      observe(group.headers, headers - started);
      if (first !== null) observe(group.content, first - headers);
    },
    snapshot() {
      const current = Math.floor(now() / 60_000), aggregate = new Map();
      for (const bucket of buckets) if (bucket && bucket.minute > current - minutes && bucket.minute <= current)
        for (const [key, record] of bucket.groups) {
          if (!aggregate.has(key)) aggregate.set(key, pair(record.application, record.provider));
          const sum = aggregate.get(key);merge(sum.headers, record.headers);merge(sum.content, record.content);
        }
      return [...aggregate.values()].map(({ application, provider, headers, content }) => ({
        application, provider, headers: summary(headers), content: summary(content),
      }));
    },
  };
}

function emptyOutcomes() {
  return Object.fromEntries(TERMINAL_OUTCOMES.map((outcome) => [outcome, 0]));
}

function modelLabel(value, configured = false) {
  const model = String(value || "").trim();
  if (configured && /^[\w][\w./:@+-]{0,159}$/.test(model)) return model;
  return model === "codex-auto-review" || /^(?:gpt|claude|gemini)-[A-Za-z0-9._-]{1,72}$/.test(model)
    ? model : "other";
}

function createRoutePerformance() {
  return {
    ttft: createHistogram(TTFT_EDGES_MS),
    tpot: createHistogram(TPOT_EDGES_US),
    outputRate: { intervals: 0, milliseconds: 0, samples: 0 },
    requestTtft: createHistogram(TTFT_EDGES_MS),
    outputSources: { delta: 0, announcement: 0, snapshot: 0, runtime: 0 },
    preparation: Object.fromEntries(PREPARATION_STAGES.map((stage) => [stage, createHistogram(PREPARATION_EDGES_MS)])),
    success_with_output: 0,
    errors_with_output: 0,
    zero_output_errors: 0,
    empty_stream_completions: 0,
    neutral: 0,
    terminalTotals: emptyOutcomes(),
    incompleteReasons: Object.create(null),
    terminalByModel: new Map(),
    terminalByOrigin: Object.create(null),
    providers: new Map(),
  };
}

function routeSnapshot(route) {
  return {
    success_with_output: route.success_with_output,
    errors_with_output: route.errors_with_output,
    zero_output_errors: route.zero_output_errors,
    empty_stream_completions: route.empty_stream_completions,
    neutral: route.neutral,
    terminal_outcomes: {
      totals: { ...route.terminalTotals },
      incomplete_reasons: { ...route.incompleteReasons },
      by_model: Object.fromEntries([...route.terminalByModel].map(([model, counts]) => [model, { ...counts }])),
      by_origin: Object.fromEntries(Object.entries(route.terminalByOrigin).map(([origin, counts]) => [origin, { ...counts }])),
    },
    by_provider: Object.fromEntries([...route.providers].map(([id, source]) => [id, {
      requests: source.requests, active: source.active, finished: source.finished,
      terminal_outcomes: { totals: { ...source.totals }, by_model: Object.fromEntries([...source.models].map(([model, counts]) => [model, { ...counts }])) },
      request_ttft_ms: histogramSnapshot(source.ttft, "ms"),
      preparation_ms: Object.fromEntries(PREPARATION_STAGES.map(stage => [stage, histogramSnapshot(source.preparation[stage], "ms")])),
    }])),
    ttft_ms: histogramSnapshot(route.ttft, "ms"),
    tpot_us: histogramSnapshot(route.tpot, "us"),
    output_tokens_per_second: {
      avg: route.outputRate.milliseconds > 0
        ? Number((route.outputRate.intervals * 1000 / route.outputRate.milliseconds).toFixed(1)) : null,
      samples: route.outputRate.samples,
      unit: "token/s",
      aggregation: "time_weighted_per_request",
      estimated: true,
    },
    request_ttft_ms: histogramSnapshot(route.requestTtft, "ms"),
    first_output_sources: { ...route.outputSources },
    timing_boundary: "gateway_observed",
    tpot_estimated: true,
    preparation_ms: Object.fromEntries(PREPARATION_STAGES.map((stage) => [stage, histogramSnapshot(route.preparation[stage], "ms")])),
  };
}

export function createStreamPerformanceMetrics({ now = () => performance.now(), wallNow = () => new Date().toISOString(), routeNames = PERFORMANCE_ROUTES } = {}) {
  const changes = createChangeSignal();
  const toolActivity = createToolActivity({ now, changed: changes.changed });
  const routes = Object.fromEntries(routeNames.map((name) => [name, createRoutePerformance()]));
  const recentRequests = [];
  const recentLatency = recentLatencyWindow(now);
  const antigravityIncidents = [];
  const contexts = createContextMetrics();
  const activeRequests = new Map();
  let activeTotal = 0, activeSequence = 0;

  return {
    subscribe: changes.subscribe,
    begin(routeName, { requestId, application, purpose, attribution } = {}) {
      const route = routes[routeName];
      if (!route) return null;
      const requestStartedAt = now();
      const activeId = ++activeSequence;
      const safeRequestId = typeof requestId === "string" && SAFE_REQUEST_ID_PATTERN.test(requestId) ? requestId : null;
      const client = applicationLabel(application);
      let purposeLabel = requestPurpose(purpose);
      activeTotal++;
      let upstreamStartedAt = null;
      let firstOutputAt = null;
      let firstOutputSource = null;
      let outputTokens = null;
      let failed = false;
      let finished = false;
      let model = "other";
      let session = null;
      let cachedInput = null;
      let provider = null;
      let sourceStats = null;
      let terminalOutcome = null;
      let terminalOrigin = null;
      let incompleteReason = null;
      let errorOrigin = null;
      const at = wallNow();
      const preparationMs = { admission: 0, body: 0, history: 0, images: 0, serialization: 0 };
      let phase = "received";
      let attempts = 0;
      const attemptTimings = [];
      let firstAttemptAt = null;
      let headersAt = null;
      let lastActivityAt = null;
      let upstreamFirstContentAt = null;
      let terminalAt = null;
      const context = { payload_bytes: null, images: null, input_tokens: null, context_window_tokens: null, output_tokens: null, max_output_tokens_requested: null, max_output_tokens_sent: null };
      let stopReason = null;
      let toolObserver = null;
      const progress = routeName === "antigravity" ? {} : null;
      const tools = () => toolObserver ||= toolActivity.request(() => ({ application: client, session,
        provider: provider || currentRequestContext()?.provider, model: model === "other" ? currentRequestContext()?.requestedModel || model : model }));
      const elapsed = (time) => time === null ? null : Number(Math.max(0, time - requestStartedAt).toFixed(1));
      if (activeRequests.size < MAX_ACTIVE_REQUESTS) activeRequests.set(activeId, () => ({
        ...attribution,
        request_id: safeRequestId, session_id: session ? session.slice(0, 16) : null, application: client, purpose: purposeLabel, route: routeName, provider, model, phase,
        started_at: at, elapsed_ms: elapsed(now()), first_output_ms: elapsed(firstOutputAt),
        upstream_attempts: attempts, terminal_outcome: terminalOutcome,
        previous_request: session ? (() => {
          const previous = recentRequests.findLast(row => row.session_id === session.slice(0, 16) && row.application === client && row.provider === provider);
          return previous ? { request_id: previous.request_id, stop_reason: previous.stop_reason || null, outcome: previous.outcome, elapsed_ms: previous.timings_ms.finished } : null;
        })() : null,
        attempts: attemptTimings.map(attempt => ({ ...attempt })),
      }));
      changes.changed();
      const assignProvider = value => {
        if (finished || sourceStats || !isProviderId(value)) return;
        provider = value;
        const label = route.providers.has(value) || route.providers.size < MAX_PROVIDER_LABELS ? value : "other";
        if (!route.providers.has(label)) route.providers.set(label, { requests: 0, active: 0, finished: 0, totals: emptyOutcomes(), models: new Map(),
          ttft: createHistogram(TTFT_EDGES_MS), preparation: Object.fromEntries(PREPARATION_STAGES.map(stage => [stage, createHistogram(PREPARATION_EDGES_MS)])) });
        sourceStats = route.providers.get(label);sourceStats.requests++;sourceStats.active++;
        changes.changed();
      };

      const tracker = {
        beginStage(stage) {
          const histogram = route.preparation[stage];
          if (!histogram || finished) return null;
          phase = stage;
          const startedAt = now();
          let ended = false;
          return () => {
            if (ended) return;
            ended = true;
            const duration = Math.max(0, now() - startedAt);
            preparationMs[stage] += duration;
            observe(histogram, duration);
          };
        },
        upstreamStarted(streaming = true) {
          if (finished) return;
          if (attempts && toolObserver) { toolObserver.finish("unknown");toolObserver = null; }
          const time = now();
          attempts += 1;
          if (attemptTimings.length === 3) attemptTimings.splice(1, 1);
          attemptTimings.push({ attempt: attempts, started_ms: elapsed(time), headers_ms: null, http_status: null });
          firstAttemptAt ??= time;
          phase = "upstream_connection";
          changes.changed();
          if (streaming && upstreamStartedAt === null) upstreamStartedAt = time;
        },
        upstreamHeaders(statusCode) {
          if (finished) return;
          headersAt = now();
          lastActivityAt = headersAt;
          phase = "upstream_response";
          changes.changed();
          const attempt = attemptTimings.at(-1);
          if (attempt) {
            attempt.headers_ms = elapsed(headersAt);
            attempt.http_status = Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : null;
          }
        },
        upstreamActivity() {
          if (finished) return;
          toolObserver?.activity();
          lastActivityAt = now();
          if (phase !== "upstream_stream") { phase = "upstream_stream";changes.changed(); }
        },
        antigravityProgress(stage) {
          if (!finished && progress && ANTIGRAVITY_PROGRESS.includes(stage) && progress[stage] === undefined) {
            const time = now();
            progress[stage] = elapsed(time);
            if (stage === "upstream_first_content") upstreamFirstContentAt = time;
          }
        },
        firstOutput(source = "delta") {
          if (firstOutputAt === null) {
            firstOutputAt = now();
            firstOutputSource = Object.hasOwn(route.outputSources, source) ? source : "delta";
            changes.changed();
          }
        },
        setOutputTokens(value) {
          if (value === null || value === undefined) return;
          const tokens = Number(value);
          if (Number.isFinite(tokens) && tokens >= 0) outputTokens = tokens;
        },
        setModel(value, { configured = false } = {}) {
          const next = modelLabel(value, configured);
          if (next !== model) { model = next;changes.changed(); }
        },
        setPhase(value) {
          if (!finished && (value === "privacy" || value === "local_replay") && phase !== value) { phase = value;changes.changed(); }
        },
        setProvider: assignProvider,
        setPurpose(value) { if (!finished) { purposeLabel = requestPurpose(value);changes.changed(); } },
        observeSession(key) { if (!finished && typeof key === "string" && /^[a-f0-9]{64}$/.test(key)) session = key; },
        observeToolInput(body, protocol) { if (!finished && purposeLabel === "conversation" && toolActivity.size) tools().input(body, protocol); },
        observeToolOutput(value, protocol) { if (!finished && purposeLabel === "conversation" && isToolActivityOutput(value, protocol)) tools().output(value, protocol); },
        attemptCount() { return attempts; },
        attemptTimings() { return attemptTimings.map(attempt => ({ ...attempt })); },
        observeContext(values) {
          if (finished || !values || typeof values !== "object") return;
          if (values.body_queue) context.body_queue = values.body_queue;
          if (Number.isSafeInteger(values.source_queue_ms) && values.source_queue_ms >= 0) context.source_queue_ms = values.source_queue_ms;
          if (values.delivery_cancelled === 1) context.delivery_cancelled = 1;
          if (Number.isSafeInteger(values.privacy_restored) && values.privacy_restored >= 0) context.privacy_restored = values.privacy_restored;
          if (Number.isSafeInteger(values.privacy_unresolved) && values.privacy_unresolved >= 0) context.privacy_unresolved = values.privacy_unresolved;
          if (progress && typeof values.reconnect_request_id === "string" && SAFE_REQUEST_ID_PATTERN.test(values.reconnect_request_id))
            context.reconnect_request_id = values.reconnect_request_id;
          if (values.health_probe_reused === 1) context.health_probe_reused = 1;
          if (values.health_probe_state && HEALTH_PROBE_STATES.has(values.health_probe_state)) {
            context.health_probe_state = values.health_probe_state;
            if (HEALTH_PROBE_SHAPES.has(values.health_probe_shape)) context.health_probe_shape = values.health_probe_shape;
            if (typeof values.health_probe_group === "string" && HEALTH_PROBE_GROUP_PATTERN.test(values.health_probe_group)) context.health_probe_group = values.health_probe_group;
          }
          if (VERIFIED_APPLICATIONS.has(values.verified_application)) context.verified_application = values.verified_application;
          if (Number.isSafeInteger(values.cached_input_tokens) && values.cached_input_tokens >= 0) cachedInput = values.cached_input_tokens;
          for (const key in values) {
            if (!Object.hasOwn(values, key)) continue;
            const value = values[key];
            if (key === "reasoning_effort_requested" || key === "reasoning_effort_sent") {
              if (REASONING_EFFORT_VALUES.has(value)) context[key] = value;
              continue;
            }
            if (key === "requested_model") {
              if (typeof value === "string" && REQUESTED_MODEL_PATTERN.test(value) && redactDiagnosticText(value) === value) context[key] = value;
              continue;
            }
            if (key === "usage_state") {
              if (USAGE_STATE_VALUES.has(value)) context[key] = value;
              continue;
            }
            if (key === "privacy_state") {
              if (PRIVACY_STATE_VALUES.has(value)) context[key] = value;
              continue;
            }
            if (key === "privacy_error" || key === "privacy_event_type" || key === "privacy_channel_type") {
              if (typeof value === "string" && PRIVACY_TOKEN_PATTERN.test(value)) context[key] = value;
              continue;
            }
            if (key === "capability_revision" || key === "capability_constraints") {
              if (typeof value === "string" && CAPABILITY_TOKEN_PATTERN.test(value)) context[key] = value;
              continue;
            }
            if ((CONTEXT_INTEGER_KEYS.has(key) || Object.hasOwn(context, key))
              && Number.isSafeInteger(value) && value >= 0 && (!context.health_probe_state || !key.startsWith("health_probe_"))
              && (key !== "context_window_tokens" || value > 0)) {
              context[key] = value;
            }
          }
        },
        setErrorOrigin(value) {
          if (TERMINAL_ORIGINS.has(value)) errorOrigin = value;
        },
        terminal(outcome, { model: terminalModel, origin, reason, stopReason: stopped } = {}) {
          if (finished || !TERMINAL_OUTCOMES.includes(outcome)
            || terminalOutcome && !(terminalOutcome === "completed" && outcome === "failed" && origin === "privacy")) return;
          terminalOutcome = outcome;
          terminalAt = now();
          if (terminalModel !== undefined) model = modelLabel(terminalModel);
          if (TERMINAL_ORIGINS.has(origin)) terminalOrigin = origin;
          if (outcome === "incomplete") incompleteReason = INCOMPLETE_REASONS.has(reason) ? reason : "other";
          if (STOP_REASON_VALUES.has(stopped)) stopReason = stopped;
          if (outcome !== "completed") failed = true;
        },
        fail() {
          failed = true;
        },
        finish({ failed: finishFailed = false, aborted = false, statusCode = 0, rejectionReason } = {}) {
          if (finished) return;
          if (context.usage_state === "pending") context.usage_state = "missing";
          if (context.output_tokens === null && Number.isSafeInteger(outputTokens) && outputTokens >= 0) context.output_tokens = outputTokens;
          if (!sourceStats) assignProvider("unknown");
          finished = true;
          activeTotal--;activeRequests.delete(activeId);
          changes.changed();
          failed ||= finishFailed;
          const outcome = terminalOutcome || (aborted ? "cancelled" : "unknown");
          toolObserver?.finish(aborted ? "cancelled" : statusCode >= 400 ? "failed" : outcome);
          const emptyStreamCompletion = outcome === "completed" && upstreamStartedAt !== null
            && firstOutputAt === null && outputTokens === 0;
          if (emptyStreamCompletion) route.empty_stream_completions += 1;
          const origin = terminalOrigin || errorOrigin || (aborted ? "client_disconnect" : "unclassified");
          const localReplay = context.gateway_tool_batch_replay === 1 || origin === "local_replay";
          if (!localReplay) {
            route.terminalTotals[outcome] += 1;
            if (incompleteReason) route.incompleteReasons[incompleteReason] = (route.incompleteReasons[incompleteReason] || 0) + 1;
            const label = route.terminalByModel.has(model) || route.terminalByModel.size < MAX_MODEL_OUTCOME_LABELS
              ? model : "other";
            if (!route.terminalByModel.has(label)) route.terminalByModel.set(label, emptyOutcomes());
            route.terminalByModel.get(label)[outcome] += 1;
            route.terminalByOrigin[origin] ||= emptyOutcomes();
            route.terminalByOrigin[origin][outcome] += 1;
          }
          if (sourceStats) {
            sourceStats.active--;
            if (localReplay) {
              if (sourceStats.requests > 0) sourceStats.requests--;
            } else {
              sourceStats.finished++;sourceStats.totals[outcome]++;
              const sourceModel = sourceStats.models.has(model) || sourceStats.models.size < MAX_MODEL_OUTCOME_LABELS ? model : "other";
              if (!sourceStats.models.has(sourceModel)) sourceStats.models.set(sourceModel, emptyOutcomes());
              sourceStats.models.get(sourceModel)[outcome]++;
              if (firstOutputAt !== null) observe(sourceStats.ttft, Math.max(0, firstOutputAt - requestStartedAt));
              for (const stage of PREPARATION_STAGES) observe(sourceStats.preparation[stage], preparationMs[stage]);
            }
          }
          const finishedAt = now();
          const usableAt = progress?.downstream_first_content !== undefined ? requestStartedAt + progress.downstream_first_content : firstOutputAt;
          if (!localReplay) {
            recentLatency.record(finishedAt, client, provider || "unknown", firstAttemptAt, headersAt, usableAt);
            contexts.record({ session, application: client, provider, model, route: routeName, at, started: requestStartedAt,
              finished: finishedAt, request_id: safeRequestId, outcome, context, cached_input_tokens: cachedInput });
          }
          // Only scalar, allowlisted metadata survives the request; never retain payloads.
          const record = {
            ...attribution,
            request_id: safeRequestId, ...(session ? { session_id: session.slice(0, 16) } : {}), application: client,
            at, route: routeName, purpose: purposeLabel, model, outcome, origin, phase,
            ...(["ccdx_model_not_selected", "ccdx_client_source_disabled"].includes(rejectionReason) ? { rejection_reason: rejectionReason } : {}),
            ...(stopReason ? { stop_reason: stopReason } : {}),
            ...(provider ? { provider } : {}),
            empty_stream_completion: emptyStreamCompletion,
            failed: failed || aborted || (terminalOutcome !== null && terminalOutcome !== "completed"),
            http_status: Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : null,
            upstream_attempts: attempts,
            attempts: attemptTimings.map(attempt => ({ ...attempt })),
            first_output_source: firstOutputSource,
            context: { ...context },
            timings_ms: {
              ...Object.fromEntries(PREPARATION_STAGES.map((stage) => [stage, Number(preparationMs[stage].toFixed(1))])),
              upstream_start: elapsed(firstAttemptAt), upstream_headers: elapsed(headersAt),
              ...progress,
              first_output: elapsed(firstOutputAt), last_activity: elapsed(lastActivityAt),
              terminal: elapsed(terminalAt), finished: elapsed(finishedAt),
            },
          };
          recentRequests.push(record);
          if (progress && (failed || aborted || statusCode >= 400 || elapsed(firstOutputAt) >= 60_000
            || progress.downstream_first_content >= 60_000)) {
            antigravityIncidents.push(record);
            if (antigravityIncidents.length > MAX_ANTIGRAVITY_INCIDENTS) antigravityIncidents.shift();
          }
          if (recentRequests.length > MAX_RECENT_REQUESTS) recentRequests.shift();
          if (!localReplay && firstOutputAt !== null) observe(route.requestTtft, Math.max(0, firstOutputAt - requestStartedAt));
          if (!localReplay && firstOutputSource) route.outputSources[firstOutputSource] += 1;
          if (upstreamStartedAt === null) {
            route.neutral += 1;
            return;
          }
          if (firstOutputAt === null) {
            if (failed) route.zero_output_errors += 1;
            else route.neutral += 1;
            return;
          }
          observe(route.ttft, Math.max(0, firstOutputAt - upstreamStartedAt));
          if (outputTokens !== null && outputTokens >= 2) {
            const bufferedToolTail = upstreamFirstContentAt !== null && lastActivityAt !== null && firstOutputAt >= lastActivityAt;
            const milliseconds = bufferedToolTail ? lastActivityAt - upstreamFirstContentAt : finishedAt - firstOutputAt;
            if (!bufferedToolTail || milliseconds > 0) {
              observe(route.tpot, Math.max(0, (milliseconds * 1_000) / (outputTokens - 1)));
            }
            if (!failed && !aborted && statusCode < 400 && Number.isSafeInteger(outputTokens) && milliseconds > 0) {
              route.outputRate.intervals += outputTokens - 1;
              route.outputRate.milliseconds += milliseconds;
              route.outputRate.samples += 1;
            }
          }
          if (failed) route.errors_with_output += 1;
          else route.success_with_output += 1;
        },
      };
      if (routeName === "antigravity") tracker.observeUpstreamBodyWrite = clientRequestId => {
        const attempt = attemptTimings.at(-1);
        if (!attempt || finished) return;
        return (kind, value) => {
          if (finished) return;
          if (kind === "start") {
            attempt.body_written_bytes ??= 0;
            if (typeof clientRequestId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientRequestId)) attempt.client_request_id = clientRequestId;
          }
          if (kind === "chunk") attempt.body_written_bytes = (attempt.body_written_bytes || 0) + value;
          if (kind === "sent") attempt.body_sent_ms ??= elapsed(now());
          if (kind === "error") attempt.transport_error ??= value;
        };
      };
      return tracker;
    },
    contextSnapshot: () => contexts.snapshot(),
    activitySnapshot() {
      return {
        tool_activity: toolActivity.snapshot(),
        by_route: Object.fromEntries(routeNames.map(name => [name, {
          terminal_outcomes: { totals: { ...routes[name].terminalTotals } },
          by_provider: Object.fromEntries([...routes[name].providers].map(([id, value]) => [id, {
            active: value.active, terminal_outcomes: { totals: { ...value.totals } },
          }])),
        }])),
        active_requests: [...activeRequests.values()].map(read => read()), active_total: activeTotal,
        active_omitted: Math.max(0, activeTotal - activeRequests.size),
        recent_requests: recentRequests.map(entry => ({ ...entry, context: { ...entry.context }, timings_ms: { ...entry.timings_ms } })),
      };
    },
    snapshot() {
      const recent_latency = recentLatency.snapshot();
      return {
        tool_activity: toolActivity.snapshot(),
        by_route: Object.fromEntries(routeNames.map((name) => [name, routeSnapshot(routes[name])])),
        active_requests: [...activeRequests.values()].map(snapshot => snapshot()),
        active_total: activeTotal,
        active_omitted: Math.max(0, activeTotal - activeRequests.size),
        ...(recent_latency.length ? { recent_latency } : {}),
        ...(antigravityIncidents.length ? { antigravity_incidents: antigravityIncidents.map(entry => ({
          ...entry, attempts: entry.attempts.map(attempt => ({ ...attempt })), context: { ...entry.context }, timings_ms: { ...entry.timings_ms },
        })) } : {}),
        recent_requests: recentRequests.map((entry) => ({ ...entry, attempts: entry.attempts.map(attempt => ({ ...attempt })), context: { ...entry.context }, timings_ms: { ...entry.timings_ms } })),
      };
    },
  };
}

function tracker() {
  return currentRequestContext()?.streamPerformance || null;
}

export function measureRequestStage(stage, operation) {
  const finish = tracker()?.beginStage?.(stage);
  try {
    return operation();
  } finally {
    finish?.();
  }
}

export async function measureRequestStageAsync(stage, operation) {
  const finish = tracker()?.beginStage?.(stage);
  try {
    return await operation();
  } finally {
    finish?.();
  }
}

export function markUpstreamStarted(streaming = true) {
  const context = currentRequestContext();
  if (context) context.upstreamAttempts = (context.upstreamAttempts || 0) + 1;
  tracker()?.upstreamStarted(streaming);
}

export function observeUpstreamBodyWrite(clientRequestId) {
  return tracker()?.observeUpstreamBodyWrite?.(clientRequestId);
}

export function markUpstreamHeaders(statusCode) {
  tracker()?.upstreamHeaders?.(statusCode);
}

export function markUpstreamActivity() {
  tracker()?.upstreamActivity?.();
}

export function markAntigravityProgress(stage) {
  tracker()?.antigravityProgress?.(stage);
}

export function markFirstOutput(source) {
  tracker()?.firstOutput(source);
}

export function markOutputTokens(value) {
  tracker()?.setOutputTokens(value);
}

export function markRequestObservation(values) {
  tracker()?.observeContext?.(values);
}

export function markRequestPhase(value) {
  tracker()?.setPhase?.(value);
}

export function markStreamFailure() {
  tracker()?.fail();
}

export function markResponseModel(model, { requestedModel, configuredModel = false } = {}) {
  const context = currentRequestContext();
  if (context) {
    context.model = model;
    if (requestedModel !== undefined && context.requestedModel === undefined) context.requestedModel = modelLabel(requestedModel);
  }
  tracker()?.setModel?.(model, { configured: configuredModel });
}

export function markResponseErrorOrigin(origin) {
  const context = currentRequestContext();
  if (context) context.errorOrigin = origin;
  tracker()?.setErrorOrigin?.(origin);
}

export function markResponseTerminal(outcome, options) {
  tracker()?.terminal?.(outcome, options);
}

export function markToolActivity(value, protocol = "responses") {
  tracker()?.observeToolOutput?.(value, protocol);
}

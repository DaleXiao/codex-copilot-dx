export const PREPARATION_STAGES = Object.freeze(["admission", "body", "history", "images", "serialization"]);
export const TERMINAL_OUTCOMES = Object.freeze(["completed", "incomplete", "failed", "cancelled", "unknown"]);
export const PREPARATION_EDGES_MS = Object.freeze([1, 2, 5, 10, 20, 50, 100, 250, 500, 1_000, 5_000, 30_000, 120_000]);
export const TTFT_EDGES_MS = Object.freeze([
  100, 200, 300, 500, 700, 1_000, 1_400, 2_000, 2_800, 4_000,
  5_500, 8_000, 12_000, 16_000, 24_000, 36_000, 60_000, 120_000, 300_000,
]);
export const TPOT_EDGES_US = Object.freeze([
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

export function createHistogram(edges) {
  return {
    edges,
    counts: new Uint32Array(edges.length + 1),
    samples: 0,
    total: 0,
    max: 0,
  };
}

export function observeHistogram(histogram, value) {
  if (!Number.isFinite(value) || value < 0) return;
  let index = 0;
  while (index < histogram.edges.length && value > histogram.edges[index]) index += 1;
  histogram.counts[index] += 1;
  histogram.samples += 1;
  histogram.total += value;
  histogram.max = Math.max(histogram.max, value);
}

export function histogramSnapshot(histogram, unit) {
  if (!histogram.samples) {
    return {
      unit, samples: 0, avg: 0, max: 0, p50: null, p95: null,
      percentiles_estimated: true, buckets: [],
    };
  }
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

export function createRecentLatencyWindow(now) {
  const minutes = 60, buckets = [];
  const pair = (application, provider) => ({
    application,
    provider,
    headers: createHistogram(TTFT_EDGES_MS),
    content: createHistogram(TTFT_EDGES_MS),
  });
  const merge = (sum, part) => {
    sum.samples += part.samples;
    sum.total += part.total;
    sum.max = Math.max(sum.max, part.max);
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
      if (!groups.has(key) && groups.size >= 64) { key = application + "/other"; provider = "other"; }
      if (!groups.has(key)) groups.set(key, pair(application, provider));
      const group = groups.get(key);
      observeHistogram(group.headers, headers - started);
      if (first !== null) observeHistogram(group.content, first - headers);
    },
    snapshot() {
      const current = Math.floor(now() / 60_000), aggregate = new Map();
      for (const bucket of buckets) {
        if (bucket && bucket.minute > current - minutes && bucket.minute <= current) {
          for (const [key, record] of bucket.groups) {
            if (!aggregate.has(key)) aggregate.set(key, pair(record.application, record.provider));
            const sum = aggregate.get(key);
            merge(sum.headers, record.headers);
            merge(sum.content, record.content);
          }
        }
      }
      return [...aggregate.values()].map(({ application, provider, headers, content }) => ({
        application, provider, headers: summary(headers), content: summary(content),
      }));
    },
  };
}

export function emptyOutcomes() {
  return Object.fromEntries(TERMINAL_OUTCOMES.map(outcome => [outcome, 0]));
}

const RECOGNIZED_UNCONFIGURED_MODEL = /^(?:(?:gpt|claude|gemini|mai)-[A-Za-z0-9._-]{1,72}|ccdx\/(?:claude-compatible|model)-\d{1,40}|mythos-ccdx-\d{1,40}|ccdx-\d{1,40}\.anthropic\.[A-Za-z0-9._-]{1,72})$/;

export function modelLabel(value, configured = false) {
  const model = String(value || "").trim();
  if (configured && /^[\w][\w./:@+-]{0,159}$/.test(model)) return model;
  return model === "codex-auto-review" || RECOGNIZED_UNCONFIGURED_MODEL.test(model)
    ? model : "other";
}

export function createRoutePerformance() {
  return {
    ttft: createHistogram(TTFT_EDGES_MS),
    tpot: createHistogram(TPOT_EDGES_US),
    outputRate: { intervals: 0, milliseconds: 0, samples: 0 },
    requestTtft: createHistogram(TTFT_EDGES_MS),
    outputSources: { delta: 0, announcement: 0, snapshot: 0, runtime: 0 },
    preparation: Object.fromEntries(PREPARATION_STAGES.map(stage => [stage, createHistogram(PREPARATION_EDGES_MS)])),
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

export function routeSnapshot(route) {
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
    preparation_ms: Object.fromEntries(PREPARATION_STAGES.map(stage => [stage, histogramSnapshot(route.preparation[stage], "ms")])),
  };
}

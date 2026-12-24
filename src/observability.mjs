import { ADAPTER_STATUS_PATH, adapterHealthPayload } from "./running-adapter.mjs";
import { copilotRuntimeStatus } from "./copilot.mjs";
import { imageOptimizationStats } from "./image-optimization.mjs";
import { responseHistoryStats } from "./response-history.mjs";
import { loadRuntimeConfig } from "./runtime-config.mjs";
import { codexRawBodyLimitPreference, decodedBodyLimitPreference, upstreamBodyLimitPreference } from "./user-settings.mjs";
import { profileRouting } from "./auth-profile.mjs";
import { usageLoggingStats, runtimeUsageSnapshot } from "./usage-store.mjs";
import { debugLoggingStats } from "./log.mjs";
import { createChangeSignal } from "./activity-events.mjs";

export { ADAPTER_STATUS_PATH };
export { isLoopbackAddress, isLoopbackHostHeader } from "./security.mjs";
const OBSERVABILITY_RUNTIME_CONFIG = loadRuntimeConfig();
const OBSERVABILITY_DECODED_BODY_BYTES = decodedBodyLimitPreference().bytes;

const ROUTE_NAMES = Object.freeze([
  "antigravity",
  "antigravity_control",
  "responses",
  "responses_compact",
  "search",
  "models",
  "messages",
  "messages_count_tokens",
  "claude_models",
  "image_mcp",
  "images",
  "not_found",
]);

function emptyCounter() {
  return {
    total: 0,
    active: 0,
    completed: 0,
    errors: 0,
    aborted: 0,
    duration_ms_total: 0,
    duration_ms_max: 0,
    status_2xx: 0,
    status_3xx: 0,
    status_4xx: 0,
    status_5xx: 0,
  };
}

function statusBucket(statusCode) {
  if (statusCode >= 200 && statusCode < 300) return "status_2xx";
  if (statusCode >= 300 && statusCode < 400) return "status_3xx";
  if (statusCode >= 400 && statusCode < 500) return "status_4xx";
  if (statusCode >= 500) return "status_5xx";
  return null;
}

function counterSnapshot(counter) {
  return {
    ...counter,
    duration_ms_avg: counter.completed > 0
      ? Number((counter.duration_ms_total / counter.completed).toFixed(1))
      : 0,
  };
}

export function createRequestMetrics({ now = Date.now } = {}) {
  const changes = createChangeSignal();
  const total = emptyCounter();
  const routes = Object.fromEntries(ROUTE_NAMES.map((name) => [name, emptyCounter()]));

  const begin = (routeName) => {
    const route = routes[routeName] || routes.not_found;
    const startedAt = now();
    total.total += 1;
    total.active += 1;
    route.total += 1;
    route.active += 1;
    changes.changed();
    let completed = false;

    return ({ statusCode = 0, aborted = false, modelError = false } = {}) => {
      if (completed) return;
      completed = true;
      const durationMs = Math.max(0, now() - startedAt);
      for (const counter of [total, route]) {
        counter.active = Math.max(0, counter.active - 1);
        counter.completed += 1;
        counter.duration_ms_total += durationMs;
        counter.duration_ms_max = Math.max(counter.duration_ms_max, durationMs);
        if (aborted) counter.aborted += 1;
        if (statusCode >= 400 || modelError) counter.errors += 1;
        const bucket = statusBucket(statusCode);
        if (bucket) counter[bucket] += 1;
      }
      changes.changed();
    };
  };

  return {
    begin,
    subscribe: changes.subscribe,
    snapshot() {
      return {
        ...counterSnapshot(total),
        by_route: Object.fromEntries(ROUTE_NAMES.map((name) => [name, counterSnapshot(routes[name])])),
      };
    },
  };
}

export function classifyAdapterRoute(method, pathname) {
  if (pathname === "/anthropic/v1/messages") return "messages";
  if (pathname === "/anthropic/v1/messages/count_tokens") return "messages_count_tokens";
  if (pathname === "/anthropic/v1/models") return "claude_models";
  if (method === "POST" && pathname === "/v1/responses") return "responses";
  if (method === "POST" && pathname === "/v1/responses/compact") return "responses_compact";
  if (method === "POST" && pathname === "/v1/alpha/search") return "search";
  if (method === "GET" && pathname === "/v1/models") return "models";
  if (["/v1/images/generations", "/v1/images/edits"].includes(pathname)) return "images";
  if (pathname === "/mcp/image") return "image_mcp";
  if (pathname.startsWith("/antigravity/")) {
    const codeAssist = /^\/antigravity\/v1internal[:/](?:streamGenerateContent|generateContent)$/.test(pathname);
    const gateway = method === "POST" && (pathname === "/antigravity/gateway/v1/chat/completions"
      || /^\/antigravity\/gateway\/v1beta1?\/.+:(?:streamGenerateContent|generateContent)$/.test(pathname));
    return codeAssist || gateway ? "antigravity" : "antigravity_control";
  }
  return "not_found";
}

function modelRegistryStatus(modelRegistry) {
  const modelData = Array.isArray(modelRegistry?.models)
    ? modelRegistry.models
    : modelRegistry?.models?.data;
  const result = {
    source: String(modelRegistry?.source || "built-in"),
    models: Array.isArray(modelData) ? modelData.length : 0,
  };
  if (typeof modelRegistry?.cacheState === "string") {
    const savedAtMs = Number(modelRegistry.cacheSavedAtMs);
    result.cache_state = modelRegistry.cacheState;
    result.cache_age_ms = Number.isFinite(savedAtMs) ? Math.max(0, Date.now() - savedAtMs) : null;
    result.refresh_in_flight = modelRegistry.refreshInFlight === true;
    result.generation = finiteRuntimeNumber(modelRegistry.generation);
    result.last_error = typeof modelRegistry.lastError === "string" ? modelRegistry.lastError : null;
    result.last_error_at_ms = Number.isFinite(modelRegistry.lastErrorAtMs)
      ? modelRegistry.lastErrorAtMs
      : null;
  }
  return result;
}

function finiteRuntimeNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function safeClientRuntimeStatus(client) {
  const runtime = typeof client?.runtimeStatus === "function"
    ? client.runtimeStatus()
    : copilotRuntimeStatus();
  return {
    token_cached: runtime?.token_cached === true,
    token_expires_in_ms: runtime?.token_expires_in_ms === null
      ? null
      : finiteRuntimeNumber(runtime?.token_expires_in_ms, null),
    token_refresh_in_flight: runtime?.token_refresh_in_flight === true,
    token_refresh_backoff_ms: finiteRuntimeNumber(runtime?.token_refresh_backoff_ms),
    account_bound: runtime?.account_bound === true,
    upstream_host: typeof runtime?.upstream_host === "string" ? runtime.upstream_host : "unknown",
    model_endpoint_cache_entries: finiteRuntimeNumber(runtime?.model_endpoint_cache_entries),
    model_list_flights: finiteRuntimeNumber(runtime?.model_list_flights),
  };
}

export function activeModels(requests, activeImages) {
  const activityCounts = ["responses", "responses_compact", "messages", "search", "antigravity"].map(route => requests.by_route[route]?.active || 0);
  activityCounts.push(activeImages);
  const active = activityCounts.every(value => Number.isSafeInteger(value) && value >= 0)
    && Number.isSafeInteger(activityCounts.reduce((sum, value) => sum + value, 0)) ? activityCounts.reduce((sum, value) => sum + value, 0) : null;
  return active;
}

export function runtimeStatusPayload({
  metrics,
  streamPerformance,
  admission,
  imagePressure,
  responseFailures,
  imageGeneration,
  modelRegistry,
  codexClient,
  codexModelRegistry,
  codexModelCatalog,
  clientIntegrations,
  env,
  home,
} = {}) {
  const memory = process.memoryUsage();
  const codexRuntime = safeClientRuntimeStatus(codexClient);
  const codexModels = modelRegistryStatus(codexModelRegistry || modelRegistry);
  if (typeof codexModelCatalog?.snapshot === "function") {
    const snapshot = codexModelCatalog.snapshot();
    const observed = snapshot?.last_request;
    const version = (value) => /^\d+\.\d+\.\d+$/.test(value || "") ? value : null;
    codexModels.client_catalog = {
      last_request: observed ? {
        client_version: version(observed.client_version),
        application: ["ChatGPT.app", "Codex.app", "custom binary"].includes(observed.application) ? observed.application : null,
        source: ["bundled", "cached_bundled"].includes(observed.source) ? observed.source : "unavailable",
        matched: observed.matched === true,
        match_precision: ["exact", "core_only"].includes(observed.match_precision) ? observed.match_precision : null,
        observed_at: typeof observed.observed_at === "string" && /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/.test(observed.observed_at) ? observed.observed_at : null,
      } : null,
      observed_versions: (Array.isArray(snapshot?.observed_versions) ? snapshot.observed_versions : []).filter(version).slice(0, 8),
      client_cache_verified: false,
    };
  }
  const history = responseHistoryStats();
  const requests = metrics?.snapshot?.() || createRequestMetrics().snapshot();
  const active = activeModels(requests, imageGeneration?.active ?? 0);
  return {
    ...adapterHealthPayload(),
    uptime_ms: Math.round(process.uptime() * 1000),
    process: {
      rss_bytes: memory.rss,
      heap_used_bytes: memory.heapUsed,
      heap_total_bytes: memory.heapTotal,
      external_bytes: memory.external,
      array_buffers_bytes: memory.arrayBuffers,
    },
    requests,
    model_activity: { active },
    stream_performance: streamPerformance?.snapshot?.() || null,
    admission: admission?.diagnostics?.() || admission?.stats?.() || null,
    response_history: history,
    image_optimization: imageOptimizationStats(),
    image_generation: imageGeneration || null,
    client_integrations: clientIntegrations || null,
    logging: { usage: usageLoggingStats(), debug: debugLoggingStats() },
    runtime_usage: runtimeUsageSnapshot(),
    image_history_pressure: imagePressure?.snapshot?.() || null,
    response_failures: responseFailures?.snapshot?.() || null,
    copilot: codexRuntime,
    models: codexModels,
    profiles: {
      codex: { mode: "legacy", client: codexRuntime, models: codexModels },
    },
    routing: profileRouting(),
    limits: {
      max_body_bytes: OBSERVABILITY_RUNTIME_CONFIG.maxBodyBytes,
      max_decoded_body_bytes: OBSERVABILITY_DECODED_BODY_BYTES,
      max_upstream_body_bytes: upstreamBodyLimitPreference({
        ...(env === undefined ? {} : { env }),
        ...(home === undefined ? {} : { home }),
      }).bytes,
      max_codex_raw_body_bytes: codexRawBodyLimitPreference({
        ...(env === undefined ? {} : { env }),
        ...(home === undefined ? {} : { home }),
      }).bytes,
      max_sse_buffer_bytes: OBSERVABILITY_RUNTIME_CONFIG.maxSseBufferBytes,
      response_history_max_bytes: history.maxBytes,
      response_history_max_entries: history.maxEntries,
    },
  };
}

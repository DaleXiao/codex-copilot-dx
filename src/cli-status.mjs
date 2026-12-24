import { ADAPTER_STATUS_PATH, adapterBaseUrl } from "./running-adapter.mjs";
import { status } from "./status.mjs";
import { terminalCell } from "./cli-table.mjs";
import { formatPredictionEnvironment } from "./native-prediction-state.mjs";

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function count(value) {
  const number = finiteNumber(value);
  return number === null ? "n/a" : String(Math.max(0, Math.round(number)));
}

function duration(value) {
  const milliseconds = finiteNumber(value);
  if (milliseconds === null) return "n/a";
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${remainder}s`;
  return `${remainder}s`;
}

function latency(value) {
  const milliseconds = finiteNumber(value);
  if (milliseconds === null) return "n/a";
  if (milliseconds >= 1000) return `${(milliseconds / 1000).toFixed(2)}s`;
  return `${milliseconds.toFixed(1)}ms`;
}

function mebibytes(value) {
  const bytes = finiteNumber(value);
  return bytes === null ? "n/a" : `${(bytes / (1024 * 1024)).toFixed(1)}MiB`;
}

function outputRate(metric) {
  const average = metric?.avg === null ? null : finiteNumber(metric?.avg);
  return metric?.samples > 0 && average !== null ? `${average.toFixed(1)}token/s` : "n/a";
}

function firstOutputLatency(metric) {
  const average = metric?.avg === null ? null : finiteNumber(metric?.avg);
  return metric?.samples > 0 && average !== null ? `${average.toFixed(1)}ms` : "n/a";
}

function cacheHitRate(cache = {}) {
  const hits = finiteNumber(cache.cache_hits);
  const misses = finiteNumber(cache.cache_misses);
  if (hits === null || misses === null || hits + misses <= 0) return "n/a";
  return `${((hits / (hits + misses)) * 100).toFixed(1)}%`;
}

function profileSummary(label, profile = {}) {
  const client = profile.client || {};
  const models = profile.models || {};
  const mode = ["legacy", "inherited", "isolated"].includes(profile.mode)
    ? profile.mode
    : "unknown";
  const source = typeof models.source === "string" && models.source ? models.source : "unknown";
  const token = client.token_cached
    ? `token cached (${duration(client.token_expires_in_ms)} remaining)`
    : "token not cached";
  return `${label} ${mode}: ${token}, ${count(models.models)} models (${source})`;
}

function routingTarget(value) {
  if (value === "codex") return "Codex";
  if (value === "m365") return "Codex (Microsoft 365 backup)";
  return "unknown";
}

function errorCode(error) {
  const seen = new Set();
  const pending = [error];
  while (pending.length) {
    const current = pending.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (typeof current.code === "string") return current.code;
    pending.push(current.cause, ...(Array.isArray(current.errors) ? current.errors : []));
  }
  return "";
}

export async function readAdapterStatus({
  host = "127.0.0.1",
  port = 2026,
  timeoutMs = 500,
  fetchImpl = fetch,
} = {}) {
  const baseUrl = adapterBaseUrl(host, port);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}${ADAPTER_STATUS_PATH}`, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: ctrl.signal,
    });
    if (!response.ok) throw new Error(`returned HTTP ${response.status}`);

    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("returned invalid JSON");
    }
    if (data?.ok !== true
      || data?.name !== "codex-copilot-dx"
      || typeof data.version !== "string"
      || !Number.isInteger(data.pid)) {
      throw new Error("returned an incompatible status payload");
    }
    return { baseUrl, data };
  } catch (error) {
    const code = errorCode(error);
    const reason = ctrl.signal.aborted
      ? `timed out after ${timeoutMs}ms`
      : code === "ECONNREFUSED" || code === "ENETUNREACH"
        ? "adapter is not running"
        : error?.message || String(error);
    const nextStep = reason === "adapter is not running"
      ? `. Run ccdx start, then retry ccdx status`
      : "";
    throw new Error(`Could not read adapter status at ${baseUrl}: ${reason}${nextStep}`);
  } finally {
    clearTimeout(timer);
  }
}

export function formatAdapterStatus({ baseUrl, data }, { commandName = "ccdx", cliVersion = data.version, scoped = false } = {}) {
  const requests = data.requests || {};
  const sourceRoutes = { ...data.stream_performance?.by_route, ...(data.providers?.claude || data.providers?.m365?.claude)?.requests?.performance?.by_route };
  const performance = data.stream_performance?.by_route?.responses || {};
  const antigravityPerformance = data.stream_performance?.by_route?.antigravity;
  const outcomeRows = Object.values(sourceRoutes).map((route) => route?.terminal_outcomes?.totals).filter(Boolean);
  const terminalOutcomes = outcomeRows.length ? Object.fromEntries(["completed", "incomplete", "failed", "cancelled", "unknown"].map((key) => [
    key,
    outcomeRows.reduce((sum, row) => sum + (Number.isSafeInteger(row[key]) && row[key] >= 0 ? row[key] : 0), 0),
  ])) : null;
  const admission = data.admission || {};
  const history = data.response_history || {};
  const images = data.image_optimization || {};
  const imageHistory = data.image_history_pressure;
  const responseFailures = data.response_failures;
  const models = data.models || {};
  const copilot = data.copilot || {};
  const limits = data.limits || {};
  const processStats = data.process || {};
  const adapterLine = data.version === cliVersion
    ? status("ok", `Adapter ${data.version} is running at ${baseUrl} (PID ${data.pid}, uptime ${duration(data.uptime_ms)})`)
    : status("warn", `Adapter ${data.version} is running at ${baseUrl}, but this CLI is ${cliVersion}; stop the running adapter before switching versions`);

  const lines = [
    `${commandName} status`,
    adapterLine,
    status("info", `${scoped ? "HTTP requests" : "Requests"}: ${count(requests.completed)}/${count(requests.total)} completed, ${count(requests.active)} active, ${count(requests.status_4xx)} 4xx, ${count(requests.status_5xx)} 5xx, ${count(requests.aborted)} aborted`),
    status("info", `Responses stream: TTFT avg ${firstOutputLatency(performance.ttft_ms)} (${count(performance.ttft_ms?.samples)} samples), output avg ${outputRate(performance.output_tokens_per_second)} (${count(performance.output_tokens_per_second?.samples)} samples; gateway estimate)`),
    ...((antigravityPerformance?.ttft_ms?.samples > 0 || antigravityPerformance?.output_tokens_per_second?.samples > 0)
      ? [status("info", `Antigravity stream: TTFT avg ${firstOutputLatency(antigravityPerformance.ttft_ms)} (${count(antigravityPerformance.ttft_ms?.samples)} samples), output avg ${outputRate(antigravityPerformance.output_tokens_per_second)} (${count(antigravityPerformance.output_tokens_per_second?.samples)} samples; gateway estimate)`)]
      : []),
    ...(terminalOutcomes ? [status("info", `Model outcomes: ${count(terminalOutcomes.completed)} completed, ${count(terminalOutcomes.incomplete)} incomplete, ${count(terminalOutcomes.failed)} failed, ${count(terminalOutcomes.cancelled)} cancelled, ${count(terminalOutcomes.unknown)} without terminal`)] : []),
    status("info", `Admission: ${count(admission.activeRequests)} active, ${count(admission.queued)} queued, ${count(admission.rejected)} rejected, ${count(admission.timedOut)} timed out, wait avg ${latency(admission.waitMsAvg)}`),
    status("info", `Memory: RSS ${mebibytes(processStats.rss_bytes)}, heap ${mebibytes(processStats.heap_used_bytes)}`),
    status("info", `Conversation buffer: ${mebibytes(history.bytes)} / ${mebibytes(limits.response_history_max_bytes)}, ${count(history.entries)} entries, ${count(history.evicted)} evicted ID markers`),
    status("info", `Image cache: ${count(images.cache_entries)} entries, ${cacheHitRate(images)} hits, ${mebibytes(images.cache_bytes)} / ${mebibytes(images.cache_max_bytes)}`),
  ];
  const longest = admission.longestWait;
  if (longest) {
    const reason = longest.reason === "exclusive_waiter" ? "exclusive request ahead" : "request-body memory budget";
    lines.push(status("info", `Longest local queue: ${latency(longest.wait_ms)} · ${longest.route} · ${reason} · needs ${mebibytes(longest.requested_bytes)}, used ${mebibytes(longest.active_bytes)}/${mebibytes(longest.limit_bytes)}${longest.request_id ? ` · ${longest.request_id}` : ""}`));
  }
  for (const [route, metrics] of Object.entries(sourceRoutes)) for (const [source, stats] of Object.entries(metrics.by_provider || {})) {
    const totals = stats.terminal_outcomes.totals;
    lines.push(status("info", `Source ${source} / ${route}: ${count(stats.active)} active, ${count(totals.completed)} completed, ${count(totals.incomplete)} incomplete, ${count(totals.failed)} failed, ${count(totals.cancelled)} cancelled, ${count(totals.unknown)} unknown`));
  }
  if (Number.isFinite(history.tree_count)) {
    const limit = Number(limits.response_history_max_bytes || history.maxBytes);
    const nearLimit = Number.isFinite(limit) && limit > 0 && history.bytes / limit >= 0.9;
    lines.push(status(nearLimit ? "warn" : "info",
      `${nearLimit ? "History near limit" : "History diagnostics"}: largest tree ${mebibytes(history.largest_tree_bytes)} across ${count(history.tree_count)} trees; ${count(history.lookup_misses)} lookup misses, ${count(history.evicted_lookup_misses)} for evicted IDs`));
  }
  if (imageHistory && typeof imageHistory === "object") {
    lines.push(status("info", `Visual history: ${count(imageHistory.active_recovery_trees)} recovery trees, ${count(imageHistory.adapted_requests)} adapted requests, ${count(imageHistory.historical_images_omitted)} older images omitted, ${count(imageHistory.timeouts_recorded)} timeouts`));
  }
  if (data.image_generation) {
    const generation = data.image_generation;
    lines.push(status("info", `Image generation: ${count(generation.active)} active, ${count(generation.succeeded)} succeeded, ${count(generation.failed)} failed (${count(generation.busy)} busy), ${count(generation.cancelled)} cancelled, ${count(generation.delivery_failures)} delivery failures`));
  }
  if (data.logging) {
    for (const [name, logging] of Object.entries(data.logging)) {
      if (logging?.enabled === false) continue;
      lines.push(status(logging.dropped_records || logging.write_failures ? "warn" : "info",
        `${name === "usage" ? "Usage" : "Debug"} logging: ${count(logging.pending_records)} pending (${mebibytes(logging.pending_bytes)}), ${count(logging.dropped_records)} dropped, ${count(logging.write_failures)} write failures`));
      if (name === "usage" && logging.archive_days) {
        lines.push(status("info", `Usage archive: up to ${count(logging.archive_days)} days, ${mebibytes(logging.archive_max_bytes)}`));
        if (logging.unconfirmed_records) lines.push(status("warn", `Usage records with unconfirmed writes: ${count(logging.unconfirmed_records)}`));
      }
    }
  }
  if (responseFailures && typeof responseFailures === "object") {
    lines.push(status("info", `Response failures: ${count(responseFailures.total)} observed, ${count(responseFailures.retried)} compatibility retries`));
    for (const failure of Array.isArray(responseFailures.recent) ? responseFailures.recent.slice(-3).reverse() : []) {
      const model = terminalCell(failure.model, { fallback: "unknown" });
      const code = terminalCell(failure.code, { fallback: "unknown_error" });
      const message = terminalCell(failure.message, { fallback: "unknown failure" }).slice(0, 160);
      const retryPolicy = terminalCell(failure.retry_policy, { fallback: "yes" });
      lines.push(status("warn", `  ${model} ${code}: ${message}${failure.retried ? ` [retried:${retryPolicy}]` : ""}`));
    }
  }
  if (data.http_errors) {
    lines.push(status("info", `HTTP failures: ${count(data.http_errors.total)} observed (separate from model terminal events)`));
    const categories = data.http_errors.by_category;
    if (categories) lines.push(status("info", `HTTP categories: ${count(categories.inference)} generation, ${count(categories.capability)} capability/access, ${count(categories.protocol)} unsupported MCP methods, ${count(categories.route)} unmatched routes, ${count(categories.other)} other`));
    for (const failure of (data.http_errors.actionable_recent || []).slice(-3).reverse()) {
      lines.push(status("warn", `HTTP ${count(failure.http_status)} ${terminalCell(failure.model)} ${terminalCell(failure.code)}${failure.reason ? ` reason=${terminalCell(failure.reason)}` : ""}${failure.parameter ? ` param=${terminalCell(failure.parameter)}` : ""}; ${terminalCell(failure.origin)}; ${count(failure.upstream_attempts)} attempts`));
    }
  }
  lines.push(status("info", `${scoped ? "Codex models" : "Models"}: ${count(models.models)} total; Copilot token ${copilot.token_cached ? `cached (${duration(copilot.token_expires_in_ms)} remaining)` : "not cached"}`));
  const prediction = data.client_integrations?.prediction;
  if (prediction) {
    lines.push(status("info", `${scoped ? "Codex predictions" : "Native predictions"}: ${prediction.configured ? "on" : "off"}; bridge ${prediction.bridge}; client route ${prediction.client_route}; visible candidate unknown`));
    if (prediction.launch_route) lines.push(status("info", `${scoped ? "Codex prediction route" : "Prediction self-check"}: App route ${prediction.launch_route}; persistent route ${prediction.persistence || "unknown"}; ${count(prediction.recovery?.recovered)} bridge recoveries, ${count(prediction.recovery?.attempts)}/3 attempts used`));
    if (prediction.reason) lines.push(status("warn", terminalCell(prediction.reason).slice(0, 400)));
    if (prediction.environment) lines.push(status("info", formatPredictionEnvironment(prediction.environment)));
  }
  if (data.profiles?.codex) {
    lines.push(status("info", `${scoped ? "GitHub profile for Codex" : "Profile"}: ${profileSummary("Codex", data.profiles.codex)}`));
  }
  if (data.routing?.responses) {
    lines.push(status("info", `${scoped ? "Codex routing" : "Routing"}: /v1/responses -> ${routingTarget(data.routing.responses)}`));
  }
  if (data.providers?.m365) {
    const m365 = data.providers.m365;
    lines.push(status("info", `Microsoft 365: ${terminalCell(m365.state)}; ${count(m365.models?.claude)} Claude, ${count(m365.models?.gpt)} GPT; gateway ${terminalCell(m365.claude?.gateway || "unavailable")}`));
    if (m365.reason) lines.push(status("info", `Microsoft 365 detail: ${terminalCell(m365.reason)}`));
  }
  const upstreamLimit = Number(limits.max_upstream_body_bytes);
  const codexRawLimit = Number(limits.max_codex_raw_body_bytes);
  lines.push(status("info", `Limits: request body ${mebibytes(limits.max_body_bytes)}, decoded body ${mebibytes(limits.max_decoded_body_bytes)}${Number.isFinite(upstreamLimit) && upstreamLimit > 0 ? `, Copilot outbound ${mebibytes(upstreamLimit)}` : ""}${Number.isFinite(codexRawLimit) && codexRawLimit > 0 ? `, Codex compressed ${mebibytes(codexRawLimit)}` : ""}`));
  const recentContext = data.stream_performance?.recent_requests?.at(-1)?.context;
  const contextValue = (value, format) => value === null || value === undefined ? "n/a" : format(value);
  if (recentContext) lines.push(status("info", `Latest request context: wire ${contextValue(recentContext.payload_bytes, mebibytes)}, ${contextValue(recentContext.images, count)} images, input ${contextValue(recentContext.input_tokens, count)} tokens / window ${contextValue(recentContext.context_window_tokens, count)} (reported metadata, not live session occupancy)`));
  return lines.join("\n");
}

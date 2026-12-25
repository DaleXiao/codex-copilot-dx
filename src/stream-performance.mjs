import { performance } from "node:perf_hooks";
import { currentRequestContext, requestPurpose } from "./request-context.mjs";
import { isProviderId } from "./provider-metadata.mjs";
import { applicationLabel } from "./request-application.mjs";
import { createContextMetrics } from "./context-metrics.mjs";
import { createChangeSignal } from "./activity-events.mjs";
import { createToolActivity, isToolActivityOutput } from "./tool-activity.mjs";
import {
  PREPARATION_EDGES_MS,
  PREPARATION_STAGES,
  TERMINAL_OUTCOMES,
  TTFT_EDGES_MS,
  createHistogram,
  createRecentLatencyWindow,
  createRoutePerformance,
  emptyOutcomes,
  isChatOutputDelta,
  isMessagesOutputDelta,
  isResponsesOutputEvent,
  modelLabel,
  observeHistogram,
  responsesTimingSource,
  routeSnapshot,
} from "./stream-performance-buckets.mjs";
import {
  ANTIGRAVITY_PROGRESS,
  INCOMPLETE_REASONS,
  MAX_ACTIVE_REQUESTS,
  MAX_ANTIGRAVITY_INCIDENTS,
  MAX_MODEL_OUTCOME_LABELS,
  MAX_PROVIDER_LABELS,
  MAX_RECENT_REQUESTS,
  SAFE_REQUEST_ID_PATTERN,
  STOP_REASON_VALUES,
  TERMINAL_ORIGINS,
  applyRequestObservation,
  createInitialRequestContext,
} from "./stream-performance-context.mjs";

export { isChatOutputDelta, isMessagesOutputDelta, isResponsesOutputEvent, responsesTimingSource };

const PERFORMANCE_ROUTES = Object.freeze(["responses", "responses_compact"]);

function cloneRecentEntry(entry) {
  return {
    ...entry,
    attempts: entry.attempts.map(attempt => ({ ...attempt })),
    context: { ...entry.context },
    timings_ms: { ...entry.timings_ms },
  };
}

export function createStreamPerformanceMetrics({ now = () => performance.now(), wallNow = () => new Date().toISOString(), routeNames = PERFORMANCE_ROUTES } = {}) {
  const changes = createChangeSignal();
  const toolActivity = createToolActivity({ now, changed: changes.changed });
  const routes = Object.fromEntries(routeNames.map(name => [name, createRoutePerformance()]));
  const recentRequests = [];
  const recentLatency = createRecentLatencyWindow(now);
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
      const context = createInitialRequestContext();
      let stopReason = null;
      let toolObserver = null;
      const progress = routeName === "antigravity" ? {} : null;
      const tools = () => toolObserver ||= toolActivity.request(() => ({
        application: client,
        session,
        provider: provider || currentRequestContext()?.provider,
        model: model === "other" ? currentRequestContext()?.requestedModel || model : model,
      }));
      const elapsed = time => time === null ? null : Number(Math.max(0, time - requestStartedAt).toFixed(1));
      if (activeRequests.size < MAX_ACTIVE_REQUESTS) {
        activeRequests.set(activeId, () => ({
          ...attribution,
          request_id: safeRequestId,
          session_id: session ? session.slice(0, 16) : null,
          application: client,
          purpose: purposeLabel,
          route: routeName,
          provider,
          model,
          phase,
          started_at: at,
          elapsed_ms: elapsed(now()),
          first_output_ms: elapsed(firstOutputAt),
          upstream_attempts: attempts,
          terminal_outcome: terminalOutcome,
          previous_request: session ? (() => {
            const previous = recentRequests.findLast(row => row.session_id === session.slice(0, 16) && row.application === client && row.provider === provider);
            return previous ? { request_id: previous.request_id, stop_reason: previous.stop_reason || null, outcome: previous.outcome, elapsed_ms: previous.timings_ms.finished } : null;
          })() : null,
          attempts: attemptTimings.map(attempt => ({ ...attempt })),
        }));
      }
      changes.changed();
      const assignProvider = value => {
        if (finished || sourceStats || !isProviderId(value) || value === "connections") return;
        provider = value;
        const label = route.providers.has(value) || route.providers.size < MAX_PROVIDER_LABELS ? value : "other";
        if (!route.providers.has(label)) {
          route.providers.set(label, {
            requests: 0,
            active: 0,
            finished: 0,
            totals: emptyOutcomes(),
            models: new Map(),
            ttft: createHistogram(TTFT_EDGES_MS),
            preparation: Object.fromEntries(PREPARATION_STAGES.map(stage => [stage, createHistogram(PREPARATION_EDGES_MS)])),
          });
        }
        sourceStats = route.providers.get(label);
        sourceStats.requests++;
        sourceStats.active++;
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
            observeHistogram(histogram, duration);
          };
        },
        upstreamStarted(streaming = true) {
          if (finished) return;
          if (attempts && toolObserver) { toolObserver.finish("unknown"); toolObserver = null; }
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
          const attempt = attemptTimings.at(-1);
          const validStatus = Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : null;
          if (attempt) {
            if (attempt.headers_ms !== null) {
              if (attempt.http_status === null && validStatus !== null) attempt.http_status = validStatus;
              return;
            }
          } else if (headersAt !== null) {
            return;
          }
          headersAt = now();
          lastActivityAt = headersAt;
          phase = "upstream_response";
          changes.changed();
          if (attempt) {
            attempt.headers_ms = elapsed(headersAt);
            attempt.http_status = validStatus;
          }
        },
        upstreamActivity() {
          if (finished) return;
          toolObserver?.activity();
          lastActivityAt = now();
          if (phase !== "upstream_stream") { phase = "upstream_stream"; changes.changed(); }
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
          if (next !== model) { model = next; changes.changed(); }
        },
        setPhase(value) {
          if (!finished && (value === "privacy" || value === "local_replay") && phase !== value) { phase = value; changes.changed(); }
        },
        setProvider: assignProvider,
        setPurpose(value) { if (!finished) { purposeLabel = requestPurpose(value); changes.changed(); } },
        observeSession(key) { if (!finished && typeof key === "string" && /^[a-f0-9]{64}$/.test(key)) session = key; },
        observeToolInput(body, protocol) { if (!finished && purposeLabel === "conversation" && toolActivity.size) tools().input(body, protocol); },
        observeToolOutput(value, protocol) { if (!finished && purposeLabel === "conversation" && isToolActivityOutput(value, protocol)) tools().output(value, protocol); },
        attemptCount() { return attempts; },
        attemptTimings() { return attemptTimings.map(attempt => ({ ...attempt })); },
        observeContext(values) {
          if (finished) return;
          applyRequestObservation(context, values, {
            allowReconnectId: Boolean(progress),
            onCachedInput: value => { cachedInput = value; },
          });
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
          if (outcome !== "completed" && outcome !== "cancelled") failed = true;
        },
        fail() {
          failed = true;
        },
        finish({ failed: finishFailed = false, aborted = false, statusCode = 0, rejectionReason, preResolve = false } = {}) {
          if (finished) return;
          if (context.usage_state === "pending") context.usage_state = "missing";
          if (context.output_tokens === null && Number.isSafeInteger(outputTokens) && outputTokens >= 0) context.output_tokens = outputTokens;
          const origin = terminalOrigin || errorOrigin || (aborted ? "client_disconnect" : "unclassified");
          const preResolveRejected = preResolve
            || (!sourceStats && attempts === 0 && (origin === "client_validation" || Boolean(rejectionReason)));
          if (!sourceStats && !preResolveRejected) assignProvider("unknown");
          finished = true;
          activeTotal--;
          activeRequests.delete(activeId);
          changes.changed();
          failed ||= finishFailed;
          const outcome = terminalOutcome || (aborted ? "cancelled" : "unknown");
          toolObserver?.finish(aborted ? "cancelled" : statusCode >= 400 ? "failed" : outcome);
          const emptyStreamCompletion = outcome === "completed" && upstreamStartedAt !== null
            && firstOutputAt === null && outputTokens === 0;
          if (emptyStreamCompletion) route.empty_stream_completions += 1;
          const localReplay = context.gateway_tool_batch_replay === 1 || origin === "local_replay";
          if (!localReplay) {
            route.terminalTotals[outcome] += 1;
            if (incompleteReason) route.incompleteReasons[incompleteReason] = (route.incompleteReasons[incompleteReason] || 0) + 1;
            const label = route.terminalByModel.has(model) || route.terminalByModel.size < MAX_MODEL_OUTCOME_LABELS ? model : "other";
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
              sourceStats.finished++;
              sourceStats.totals[outcome]++;
              const sourceModel = sourceStats.models.has(model) || sourceStats.models.size < MAX_MODEL_OUTCOME_LABELS ? model : "other";
              if (!sourceStats.models.has(sourceModel)) sourceStats.models.set(sourceModel, emptyOutcomes());
              sourceStats.models.get(sourceModel)[outcome]++;
              if (firstOutputAt !== null) observeHistogram(sourceStats.ttft, Math.max(0, firstOutputAt - requestStartedAt));
              for (const stage of PREPARATION_STAGES) observeHistogram(sourceStats.preparation[stage], preparationMs[stage]);
            }
          }
          const finishedAt = now();
          const usableAt = progress?.downstream_first_content !== undefined ? requestStartedAt + progress.downstream_first_content : firstOutputAt;
          if (!localReplay) {
            recentLatency.record(finishedAt, client, provider || "unknown", firstAttemptAt, headersAt, usableAt);
            contexts.record({
              session, application: client, provider, model, route: routeName, at,
              started: requestStartedAt, finished: finishedAt, request_id: safeRequestId,
              outcome, context, cached_input_tokens: cachedInput,
            });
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
            failed: failed || (terminalOutcome !== null && terminalOutcome !== "completed" && terminalOutcome !== "cancelled"),
            http_status: Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : null,
            upstream_attempts: attempts,
            attempts: attemptTimings.map(attempt => ({ ...attempt })),
            first_output_source: firstOutputSource,
            context: { ...context },
            timings_ms: {
              ...Object.fromEntries(PREPARATION_STAGES.map(stage => [stage, Number(preparationMs[stage].toFixed(1))])),
              upstream_start: elapsed(firstAttemptAt), upstream_headers: elapsed(headersAt),
              ...progress,
              first_output: elapsed(firstOutputAt), last_activity: elapsed(lastActivityAt),
              terminal: elapsed(terminalAt), finished: elapsed(finishedAt),
            },
          };
          recentRequests.push(record);
          if (progress && (failed || aborted || outcome === "cancelled" || statusCode >= 400 || elapsed(firstOutputAt) >= 60_000
            || progress.downstream_first_content >= 60_000)) {
            antigravityIncidents.push(record);
            if (antigravityIncidents.length > MAX_ANTIGRAVITY_INCIDENTS) antigravityIncidents.shift();
          }
          if (recentRequests.length > MAX_RECENT_REQUESTS) recentRequests.shift();
          if (!localReplay && firstOutputAt !== null) observeHistogram(route.requestTtft, Math.max(0, firstOutputAt - requestStartedAt));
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
          observeHistogram(route.ttft, Math.max(0, firstOutputAt - upstreamStartedAt));
          const cancelled = !failed && (aborted || outcome === "cancelled");
          if (outputTokens !== null && outputTokens >= 2) {
            const bufferedToolTail = upstreamFirstContentAt !== null && lastActivityAt !== null && firstOutputAt >= lastActivityAt;
            const milliseconds = bufferedToolTail ? lastActivityAt - upstreamFirstContentAt : finishedAt - firstOutputAt;
            if (!bufferedToolTail || milliseconds > 0) {
              observeHistogram(route.tpot, Math.max(0, (milliseconds * 1_000) / (outputTokens - 1)));
            }
            if (!failed && !cancelled && statusCode < 400 && Number.isSafeInteger(outputTokens) && milliseconds > 0) {
              route.outputRate.intervals += outputTokens - 1;
              route.outputRate.milliseconds += milliseconds;
              route.outputRate.samples += 1;
            }
          }
          if (failed) route.errors_with_output += 1;
          else if (cancelled) route.neutral += 1;
          else route.success_with_output += 1;
        },
      };
      if (routeName === "antigravity") {
        tracker.observeUpstreamBodyWrite = clientRequestId => {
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
      }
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
        active_requests: [...activeRequests.values()].map(read => read()),
        active_total: activeTotal,
        active_omitted: Math.max(0, activeTotal - activeRequests.size),
        recent_requests: recentRequests.map(entry => ({ ...entry, context: { ...entry.context }, timings_ms: { ...entry.timings_ms } })),
      };
    },
    snapshot() {
      const recent_latency = recentLatency.snapshot();
      return {
        tool_activity: toolActivity.snapshot(),
        by_route: Object.fromEntries(routeNames.map(name => [name, routeSnapshot(routes[name])])),
        active_requests: [...activeRequests.values()].map(snapshot => snapshot()),
        active_total: activeTotal,
        active_omitted: Math.max(0, activeTotal - activeRequests.size),
        ...(recent_latency.length ? { recent_latency } : {}),
        ...(antigravityIncidents.length ? { antigravity_incidents: antigravityIncidents.map(cloneRecentEntry) } : {}),
        recent_requests: recentRequests.map(cloneRecentEntry),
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

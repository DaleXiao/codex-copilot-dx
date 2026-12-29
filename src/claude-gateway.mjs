import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { isProviderId } from "./provider-metadata.mjs";
import { claudeModelEntries, resolveClaudeModel } from "./claude-models.mjs";
import { createRequestAbort, abortErrorStatusCode, readJsonBody, readBoundedErrorBodyText, readBoundedResponseText, writeOrDrain, MAX_UPSTREAM_ERROR_BODY_BYTES, isUpstreamErrorBodyTimedOut } from "./http-transport.mjs";
import { createRequestAdmission } from "./request-admission.mjs";
import { loadRuntimeConfig } from "./runtime-config.mjs";
import { isLoopbackAddress, isLoopbackHostHeader } from "./security.mjs";
import { safeUpstreamResponseHeaders } from "./upstream-headers.mjs";
import { runWithRequestContext, currentRequestContext, observeRequestedModel, requestPurpose } from "./request-context.mjs";
import { upstreamErrorEvidence, requestOptionsEvidence } from "./response-failures.mjs";
import { createStreamPerformanceMetrics, isMessagesOutputDelta, markRequestObservation, markToolActivity } from "./stream-performance.mjs";
import { buildMessagesUsageRecord, recordUsage } from "./usage-store.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";
import { decodedBodyLimitPreference, inflightBodyLimitPreference } from "./user-settings.mjs";
import { operationErrorDetails, transportErrorDetails } from "./operation-error.mjs";
import { observeSourceStreamFailure } from "./source-admission.mjs";
import { requestApplication } from "./request-application.mjs";
import { observeContextSession } from "./context-metrics.mjs";
import { catalogCapabilities, effectiveInputTokenLimit } from "./model-capabilities.mjs";
import { createApiTokenCounter } from "./providers/api-token-count.mjs";
import { MESSAGES_TOOL_GUARD } from "./messages-tool-schema.mjs";
import { isCompactionRequest, compactionScope } from "./context-compaction.mjs";
import { compactionSummarizer } from "./context-compaction-wire.mjs";
import { messagesWithEffortDefault } from "./client-effort.mjs";
import { isClaudeHealthProbe } from "./providers/claude-health-probes.mjs";
import { createMessagesObserver, createGuardedMessagesObserver } from "./claude-messages-observer.mjs";
import { bridgedUpstreamResponseInfo } from "./copilot-messages-errors.mjs";
import { createSseKeepalive } from "./sse-keepalive.mjs";
import {
  sourceResponseReader,
  observeSourceRead,
  failSourceRead,
  cancelSourceReader,
  releaseSourceReader,
  cancelSourceResponse,
  sourceResponseAccepted,
} from "./source-response.mjs";

export { createMessagesObserver } from "./claude-messages-observer.mjs";

const invalidSystemPolicy = () => Object.assign(new Error("System instructions must contain text"), { code: "ccdx_messages_system_invalid", statusCode: 400 });
const systemTextBlocks = content => {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content) && content.every(block => block?.type === "text" && typeof block.text === "string")) return content;
  throw invalidSystemPolicy();
};

function sanitizeSystemBlocks(blocks) {
  let hasBlank = false;
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string" && !block.text.trim()) {
      hasBlank = true;
      break;
    }
  }
  if (!hasBlank) return blocks;
  const kept = [];
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string" && !block.text.trim()) {
      if (block.cache_control !== undefined && kept.length > 0 && kept.at(-1).cache_control === undefined) {
        kept[kept.length - 1] = { ...kept.at(-1), cache_control: block.cache_control };
      }
      continue;
    }
    kept.push(block);
  }
  return kept;
}

function sanitizeBodySystem(body) {
  if (typeof body.system === "string") {
    if (body.system.trim()) return body;
    const next = { ...body };
    delete next.system;
    return next;
  }
  if (Array.isArray(body.system)) {
    const cleaned = sanitizeSystemBlocks(body.system);
    if (cleaned === body.system) return body;
    if (!cleaned.length) {
      const next = { ...body };
      delete next.system;
      return next;
    }
    return { ...body, system: cleaned };
  }
  return body;
}

// Alias mapping never selects a content transformation. The resolved endpoint's
// protocol policy owns it; a model can explicitly override inline-role support.
export function applyMessagesSystemPolicy(body, mode = "passthrough") {
  if (mode === "passthrough") return sanitizeBodySystem(body);
  if (!["native", "legacy"].includes(mode)) throw invalidSystemPolicy();
  const messages = [], instructions = [];
  let leading = true;
  for (const message of body.messages) {
    if (message?.role === "system" && (mode === "legacy" || leading)) instructions.push(...systemTextBlocks(message.content));
    else {
      messages.push(message);
      leading = false;
    }
  }
  if (!instructions.length) return sanitizeBodySystem(body);
  const combined = sanitizeSystemBlocks([...(body.system === undefined ? [] : systemTextBlocks(body.system)), ...instructions]);
  if (!combined.length) {
    const next = { ...body, messages };
    delete next.system;
    return next;
  }
  return { ...body, system: combined, messages };
}

function claudeClientLabel(headers, application) {
  if (application === "claude_app" || application === "claude_code") return application;
  const value = headers["x-ccdx-client"];
  return value === "claude-app" ? "claude_app" : value === "claude-code" ? "claude_code" : "claude";
}

function observeMessagesWindow(provider, model, capability, entry) {
  try {
    if (capability == null) {
      entry ||= resolveClaudeModel(provider.models("claude"), model);
      capability = entry?.protocol_capabilities?.messages ?? entry?.capability;
    }
    if (capability == null && !entry) return;
    const values = capability == null ? catalogCapabilities(entry) : capability.values;
    markRequestObservation({ context_window_tokens: values?.context_window });
  } catch { /* Optional catalog metadata must not change inference availability. */ }
}

function send(res, code, value) {
  if (res.destroyed || res.writableEnded) return;
  const context = currentRequestContext();
  if (code >= 400) context?.onHttpError?.({ code: value?.error?.code, origin: context.errorOrigin || "client_validation" });
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

const apiError = (code, message, { type = "api_error", param } = {}) => ({
  type: "error",
  error: { type, code, ...(param ? { param } : {}), message },
});
const MAX_TERMINAL_DRAIN_BYTES = 64 * 1024;
const TERMINAL_DRAIN_TIMEOUT_MS = 1000;
const CLAUDE_SSE_WRITE_BATCH_BYTES = 64 * 1024;

async function drainAfterMessageStop(reader) {
  let bytes = 0, ended = false;
  const cancel = () => { try { void cancelSourceReader(reader).catch(() => {}); } catch {} };
  const timer = setTimeout(cancel, TERMINAL_DRAIN_TIMEOUT_MS);
  timer.unref?.();
  try {
    while (true) {
      let next;
      try { next = await reader.read(); } catch (error) { failSourceRead(reader); throw error; }
      observeSourceRead(reader, next);
      const { done, value } = next;
      if (done) { ended = true; break; }
      bytes += value.byteLength;
      if (bytes > MAX_TERMINAL_DRAIN_BYTES) break;
    }
  } catch { /* The response has already ended for the client. */ }
  finally {
    clearTimeout(timer);
    if (!ended) cancel();
    try { releaseSourceReader(reader); } catch {}
  }
}

const hasMessageState = block => Boolean(block && (block.id || block.signature || block.data
  || typeof block.text === "string" && block.text.length || typeof block.thinking === "string" && block.thinking.length));

function authenticated(headers, key) {
  const candidates = [headers["x-api-key"], typeof headers.authorization === "string" ? /^Bearer (.+)$/i.exec(headers.authorization)?.[1] : null];
  const expected = Buffer.from(key);
  return candidates.some(value => typeof value === "string" && Buffer.byteLength(value) === expected.length && timingSafeEqual(Buffer.from(value), expected));
}

async function writeFrameBatches(res, frames, signal) {
  if (!frames.length) return true;
  if (frames.length === 1) return writeOrDrain(res, frames[0], { signal });
  let batch = [];
  let batchBytes = 0;
  for (let i = 0; i < frames.length; i++) {
    const chunk = frames[i];
    if (batch.length > 0 && batchBytes + chunk.byteLength > CLAUDE_SSE_WRITE_BATCH_BYTES) {
      const merged = batch.length === 1 ? batch[0] : Buffer.concat(batch, batchBytes);
      if (!await writeOrDrain(res, merged, { signal })) return false;
      batch = [];
      batchBytes = 0;
    }
    batch.push(chunk);
    batchBytes += chunk.byteLength;
  }
  if (batch.length > 0) {
    const merged = batch.length === 1 ? batch[0] : Buffer.concat(batch, batchBytes);
    if (!await writeOrDrain(res, merged, { signal })) return false;
  }
  return true;
}

// --- HTTP Gateway Orchestration ---

function malformedTextBlock(body) {
  const invalidIndex = content => Array.isArray(content)
    ? content.findIndex(block => block?.type === "text" && typeof block.text !== "string") : -1;
  const system = invalidIndex(body.system);
  if (system >= 0) return `system[${system}].text`;
  for (const [index, message] of body.messages.entries()) {
    if (message?.role !== "user" && message?.role !== "system") continue;
    const block = invalidIndex(message.content);
    if (block >= 0) return `messages[${index}].content[${block}].text`;
  }
  return null;
}

function validateMessagesRequest(req, res, body, turn) {
  if (!body || typeof body.model !== "string" || !Array.isArray(body.messages)) {
    send(res, 400, apiError("ccdx_messages_invalid", "Expected a model and messages array"));
    return false;
  }
  const invalidText = malformedTextBlock(body);
  if (invalidText) {
    turn.failureStatus = 400;
    send(res, 400, {
      type: "error",
      error: { type: "invalid_request_error", code: "ccdx_messages_text_invalid", param: invalidText, message: `${invalidText} must be a string.` },
    });
    return false;
  }
  const apiVersion = req.headers["anthropic-version"];
  if (typeof apiVersion === "string" && apiVersion.trim() === "2026-10-21") {
    const parameter = ["temperature", "top_p", "top_k"].find(name => Object.hasOwn(body, name));
    if (parameter) {
      turn.failureStatus = 400;
      send(res, 400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          code: "ccdx_messages_sampling_removed",
          param: parameter,
          message: `${parameter} is unsupported in Anthropic API version 2026-10-21. Remove this parameter before retrying.`,
        },
      });
      return false;
    }
  }
  return true;
}

function anthropicErrorTypeForStatus(statusCode) {
  if (statusCode === 429) return "rate_limit_error";
  if (statusCode === 503 || statusCode === 529) return "overloaded_error";
  if (statusCode === 401) return "authentication_error";
  if (statusCode === 403) return "permission_error";
  if (statusCode === 404) return "not_found_error";
  if (statusCode === 413) return "request_too_large";
  if (statusCode >= 400 && statusCode < 500) return "invalid_request_error";
  return "api_error";
}

async function prepareClaudeJsonResponse(upstream, { config, context, abort, countTokens, toolGuard, restoreToolInput, turn, providerStatus = upstream.status, translatedSuccessError = false, headers = null, errorBodyTimeoutMs }) {
  let errorBodyTimedOut = isUpstreamErrorBodyTimedOut(upstream);
  const raw = upstream.ok
    ? await readBoundedResponseText(upstream, {
      maxBytes: config.maxUpstreamResponsesResponseBytes,
      label: "Claude gateway response",
      signal: abort.signal,
    })
    : await readBoundedErrorBodyText(upstream, {
      maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES,
      label: "Claude gateway response",
      signal: abort.signal,
      ...(Number.isFinite(errorBodyTimeoutMs) && errorBodyTimeoutMs > 0 ? { timeoutMs: errorBodyTimeoutMs } : {}),
      onTimeout() { errorBodyTimedOut = true; },
    });
  let value;
  if (toolGuard && upstream.ok && !countTokens) value = toolGuard.validateMessage(raw, restoreToolInput);
  else try { value = JSON.parse(raw); } catch {}
  const modelFailure = upstream.ok && (!value?.type || value.type === "error") && value?.error && typeof value.error === "object" && !Array.isArray(value.error)
    && ["code", "type", "message"].some(key => typeof value.error[key] === "string" && value.error[key].trim())
    && !["content", "output", "choices", "candidates"].some(key => Array.isArray(value[key]) && value[key].length);
  if (modelFailure) {
    observeSourceStreamFailure(upstream, value.error);
    const evidence = upstreamErrorEvidence(raw);
    context.onHttpError?.({ ...evidence, code: evidence.code || evidence.error_type || "upstream_error", model_error: true, origin: "upstream_response", headers: upstream.headers });
  }
  if (!upstream.ok) {
    const emptyBody = !raw.trim();
    const timedOutWithoutBody = errorBodyTimedOut && emptyBody;
    const emptyErrorBody = !errorBodyTimedOut && emptyBody;
    const syntheticCode = timedOutWithoutBody
      ? "ccdx_upstream_error_body_timeout"
      : emptyErrorBody
        ? "ccdx_upstream_empty_error_body"
        : undefined;
    if (translatedSuccessError) {
      const evidence = upstreamErrorEvidence(raw, { status: upstream.status });
      context.onHttpError?.({
        ...evidence,
        code: syntheticCode || (evidence.code || evidence.error_type || "upstream_error"),
        model_error: true,
        origin: "upstream_response",
        upstream_http_status: providerStatus,
        headers: upstream.headers,
      });
    } else {
      context.onHttpError?.({
        ...upstreamErrorEvidence(raw, { status: upstream.status }),
        ...(syntheticCode ? { code: syntheticCode } : {}),
        origin: context.countObservation?.cached ? "capability_cache" : "upstream_http",
        ...(providerStatus !== upstream.status ? { upstream_http_status: providerStatus } : {}),
        headers: upstream.headers,
      });
    }
    if (timedOutWithoutBody || emptyErrorBody) {
      const statusCode = upstream.status || 502;
      if (headers) {
        for (const name of Object.keys(headers)) {
          const lower = name.toLowerCase();
          if (lower === "content-type" || lower === "content-length" || lower === "content-encoding") delete headers[name];
        }
        headers["Content-Type"] = "application/json";
      }
      return JSON.stringify({
        type: "error",
        error: {
          type: anthropicErrorTypeForStatus(statusCode),
          code: syntheticCode,
          message: timedOutWithoutBody
            ? `Upstream returned HTTP ${statusCode} and timed out while sending the error body.`
            : `Upstream returned HTTP ${statusCode} with an empty error body.`,
        },
      });
    }
  }
  if (!countTokens && upstream.ok && value?.type === "message" && Array.isArray(value.content)) {
    markToolActivity(value, "messages");
    const toolIds = value.content
      .filter(block => block?.type === "tool_use" && typeof block.id === "string" && block.id.length > 0)
      .map(block => block.id);
    if (value.content.some(hasMessageState)) await turn.conversation?.commit?.({ tool: toolIds.length > 0 });
    if (toolIds.length > 0) await turn.conversation?.noteToolCalls?.(toolIds);
    abort.signal.throwIfAborted();
    turn.model = value.model || turn.model;
    turn.responseId = value.id;
    turn.usage = value.usage;
    turn.stopReason = value.stop_reason;
    turn.sawStop = typeof turn.stopReason === "string";
    turn.outcome = turn.stopReason === "max_tokens" ? "incomplete" : turn.sawStop ? "completed" : "failed";
  } else if (countTokens && upstream.ok && !modelFailure) {
    turn.outcome = "completed";
  }
  return turn.clientModel && !countTokens && upstream.ok && value?.type === "message" ? JSON.stringify({ ...value, model: turn.clientModel }) : raw;
}

async function pumpClaudeStreamResponse(res, upstream, headers, { config, context, tracker, abort, toolGuard, restoreToolInput, turn, keepaliveIntervalMs }) {
  if (!/^text\/event-stream(?:\s*;|$)/i.test(upstream.headers.get("content-type") || "")) {
    await cancelSourceResponse(upstream).catch(() => {});
    throw new Error("Expected a Claude event stream");
  }
  abort.setTimeout(config.streamIdleTimeoutMs, "stream_idle_timeout");
  res.writeHead(upstream.status, { ...headers, "Cache-Control": "no-cache" });
  let commitState = null, pendingToolIds = [], conversationCommitted = false, firstOutputRecorded = false, writingFrames = false;
  const keepalive = createSseKeepalive({
    res,
    signal: abort.signal,
    intervalMs: keepaliveIntervalMs,
    canWrite: () => !writingFrames && !turn.sawStop && !turn.failedEvent,
  });
  const writeFrames = async frames => {
    if (!frames.length) return true;
    keepalive.activity();
    writingFrames = true;
    try {
      return await writeFrameBatches(res, frames, abort.signal);
    } finally {
      writingFrames = false;
    }
  };
  const commitOutput = async () => {
    if (commitState && !conversationCommitted && turn.conversation?.commit) {
      conversationCommitted = await turn.conversation.commit(commitState) === true;
      abort.signal.throwIfAborted();
    }
    commitState = null;
    if (pendingToolIds.length > 0 && turn.conversation?.noteToolCalls) {
      const ids = pendingToolIds;
      pendingToolIds = [];
      await turn.conversation.noteToolCalls(ids);
      abort.signal.throwIfAborted();
    }
  };
  const observe = event => {
    if (turn.sawStop || turn.failedEvent) return;
    if (event.type === "error") {
      observeSourceStreamFailure(upstream, event.error);
      turn.failedEvent = true;
      turn.outcome = "failed";
      const evidence = upstreamErrorEvidence(JSON.stringify(event));
      context.onHttpError?.({ ...evidence, code: evidence.code || evidence.error_type || "upstream_error", model_error: true, origin: "upstream_event", headers: upstream.headers });
      return;
    }
    if (event.type === "content_block_start") {
      markToolActivity(event, "messages");
      if (event.content_block?.type === "tool_use" && typeof event.content_block.id === "string" && event.content_block.id.length > 0) {
        pendingToolIds.push(event.content_block.id);
      }
    }
    if (event.type === "content_block_start" && hasMessageState(event.content_block)
      || event.type === "content_block_delta" && (isMessagesOutputDelta(event.delta) || event.delta?.type === "signature_delta" && event.delta.signature)) {
      if (!conversationCommitted) commitState = { tool: commitState?.tool === true || event.content_block?.type === "tool_use" };
    }
    if (event.type === "message_start") { turn.responseId = event.message?.id; turn.model = event.message?.model || turn.model; turn.usage = event.message?.usage || {}; }
    if (event.type === "content_block_delta" && isMessagesOutputDelta(event.delta)) { firstOutputRecorded = true; tracker?.firstOutput(); }
    if (event.type === "message_delta") {
      turn.usage = { ...turn.usage, ...Object.fromEntries(Object.entries(event.usage || {}).filter(([, value]) => value != null)) };
      turn.stopReason = event.delta?.stop_reason || turn.stopReason;
    }
    if (event.type === "message_stop") { turn.sawStop = true; sourceResponseAccepted(upstream); turn.outcome = turn.stopReason === "max_tokens" ? "incomplete" : "completed"; }
  };
  const observer = toolGuard
    ? createGuardedMessagesObserver(observe, config.maxSseBufferBytes, turn.clientModel, toolGuard, restoreToolInput, {
      shouldStop: () => turn.sawStop || turn.failedEvent,
    })
    : createMessagesObserver(observe, config.maxSseBufferBytes, turn.clientModel, {
      canSkipDelta: () => firstOutputRecorded && (conversationCommitted || !turn.conversation?.commit),
      shouldStop: () => turn.sawStop || turn.failedEvent,
    });
  const reader = sourceResponseReader(upstream);
  let handedOff = false, downstreamClosed = false;
  try {
    while (true) {
      let next;
      try { next = await reader.read(); } catch (error) { failSourceRead(reader); throw error; }
      observeSourceRead(reader, next);
      const { value, done } = next;
      if (done) { abort.signal.throwIfAborted(); break; }
      tracker?.upstreamActivity();
      abort.setTimeout(config.streamIdleTimeoutMs, "stream_idle_timeout");
      let frames;
      try {
        frames = observer.write(value);
      } catch (error) {
        if (Array.isArray(error?.partialFrames) && error.partialFrames.length) {
          if (commitState || pendingToolIds.length > 0) await commitOutput();
          await writeFrames(error.partialFrames).catch(() => {});
        }
        throw error;
      }
      if (commitState || pendingToolIds.length > 0) await commitOutput();
      if (!await writeFrames(frames)) { downstreamClosed = true; break; }
      if (turn.sawStop || turn.failedEvent) break;
    }
    if (!downstreamClosed && !turn.sawStop && !turn.failedEvent) {
      let tail;
      try {
        tail = observer.finish();
      } catch (error) {
        if (Array.isArray(error?.partialFrames) && error.partialFrames.length) {
          if (commitState || pendingToolIds.length > 0) await commitOutput();
          await writeFrames(error.partialFrames).catch(() => {});
        }
        throw error;
      }
      if (commitState || pendingToolIds.length > 0) await commitOutput();
      if (!await writeFrames(tail)) downstreamClosed = true;
    }
    if (downstreamClosed) {
      if (!turn.sawStop && !turn.failedEvent) {
        turn.deliveryCancelled = true;
        turn.outcome = "cancelled";
        turn.terminalOrigin = "client_disconnect";
        markRequestObservation({ delivery_cancelled: 1 });
      }
      return null;
    }
    if (!turn.sawStop && !turn.failedEvent) throw new Error("Claude stream ended before message_stop");
    if (turn.sawStop && !turn.failedEvent && !abort.signal.aborted && !res.destroyed) {
      handedOff = true;
      return { reader, drain: true };
    }
    return { reader: null, drain: false };
  } finally {
    keepalive.stop();
    if (!handedOff) { await cancelSourceReader(reader).catch(() => {}); releaseSourceReader(reader); }
  }
}

function handleClaudeGatewayError(res, error, { apiKey, requestId, abort, context, tracker, log, turn }) {
  turn.rejectionReason = error.jsonBody?.error?.reason || (error.code === "ccdx_client_source_disabled" ? error.code : undefined);
  const detail = operationErrorDetails(error, { reason: abort.reason });
  turn.deliveryCancelled = detail.source === "cancelled";
  if (turn.deliveryCancelled) markRequestObservation({ delivery_cancelled: 1 });
  if (!turn.deliveryCancelled || !turn.sawStop || turn.failedEvent) turn.outcome = turn.deliveryCancelled ? "cancelled" : "failed";
  const statusCode = detail.status || (abort.reason ? abortErrorStatusCode(abort.reason) : 502);
  turn.failureStatus = statusCode;
  turn.terminalOrigin = turn.outcome === "cancelled"
    ? "client_disconnect"
    : ["privacy", "source_admission"].includes(error.origin)
      ? error.origin
      : statusCode < 500 && statusCode !== 429 ? "client_validation" : "transport";
  context.errorOrigin = turn.terminalOrigin;
  const message = redactDiagnosticText(error.message).split(apiKey).join("[redacted]").slice(0, 240);
  const diagnostic = error.code === "ccdx_api_network_unavailable" || error.transport ? transportErrorDetails(error) : null;
  const errorCode = abort.reason || error.code || (error.transport ? "ccdx_api_network_unavailable" : "ccdx_gateway_error");
  const safeParam = typeof error.param === "string" && /^[a-z0-9_.\[\]-]{1,80}$/i.test(error.param) ? error.param : undefined;
  log(turn.outcome === "cancelled" ? "info" : "warn", `Claude request ${requestId}: ${detail.code}${diagnostic ? ` (${diagnostic.code}, ${diagnostic.phase})` : ""}`);
  tracker?.setErrorOrigin(turn.terminalOrigin);
  context.onHttpError?.({
    code: detail.code !== "unknown" ? detail.code : errorCode,
    origin: turn.terminalOrigin,
    ...(safeParam ? { parameter: safeParam } : {}),
    ...(turn.rejectionReason ? { reason: turn.rejectionReason } : {}),
    ...(diagnostic ? { transport: diagnostic } : {}),
  });
  if (turn.deliveryCancelled) return;
  if (!res.headersSent) {
    if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) res.setHeader("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
    if (typeof error.code === "string" && (error.code.startsWith("ccdx_compaction_")
      || (error.code.startsWith("ccdx_history_transfer_") && error.code !== "ccdx_history_transfer_busy"))) {
      res.setHeader("x-should-retry", "false");
    }
    if (error.origin === "privacy" && Number.isInteger(error.retryAfter) && error.retryAfter > 0) res.setHeader("Retry-After", String(error.retryAfter));
    const value = apiError(errorCode, message, { type: error.errorType || "api_error", param: safeParam });
    if (turn.rejectionReason) value.error.reason = turn.rejectionReason;
    if (diagnostic) value.error.diagnostic = diagnostic;
    send(res, statusCode, value);
  } else if (!res.destroyed && !res.writableEnded) {
    const value = apiError(errorCode, message);
    if (diagnostic) value.error.diagnostic = diagnostic;
    res.end(`event: error\ndata: ${JSON.stringify(value)}\n\n`);
  }
}

export function createClaudeGatewayHandler({
  provider, apiKey, desktopAliases = false, appContract, messagesSystemMode = "passthrough",
  log = () => {}, onRequest = () => {}, env = process.env, home, performance: sharedPerformance, validateConversation,
  resolveRequest, privacy, compaction, privacyClient = "claude", record = recordUsage, keepaliveIntervalMs,
  upstreamErrorBodyTimeoutMs,
  acquireRequest,
} = {}) {
  if (!provider || !isProviderId(provider.id) || typeof apiKey !== "string" || apiKey.length < 32) {
    throw new Error("Claude gateway requires a provider and private local key");
  }
  const config = loadRuntimeConfig(env);
  const requestAdmission = acquireRequest || createRequestAdmission({
    maxBytes: inflightBodyLimitPreference({ env, ...(home ? { home } : {}) }).bytes,
    maxSupplementalBytes: config.maxInflightBodyBytes,
    maxQueued: config.maxQueuedRequests,
    waitTimeoutMs: config.requestQueueTimeoutMs,
  });
  const performance = sharedPerformance || createStreamPerformanceMetrics({ routeNames: ["messages"] });
  const decodedLimit = decodedBodyLimitPreference({ env, ...(home ? { home } : {}) }).bytes;
  const stats = { total: 0, active: 0, completed: 0, incomplete: 0, failed: 0, cancelled: 0, last_request_at: null, last_model: null };
  const countCoordinators = new WeakMap();

  async function dispatch(req, res) {
    let selectedProvider = provider, finishProvider = () => {};
    const parent = currentRequestContext();
    const application = parent?.verifiedApplication || requestApplication(req.headers, "claude");
    if (parent) parent.application = application;
    if (!isLoopbackAddress(req.socket?.remoteAddress) || req.headers.host === undefined || !isLoopbackHostHeader(req.headers.host)
      || Object.hasOwn(req.headers, "origin")) {
      send(res, 403, apiError("ccdx_local_only", "The Claude gateway accepts native local clients only"));
      return;
    }
    if (!authenticated(req.headers, apiKey)) { send(res, 401, apiError("ccdx_gateway_auth", "Invalid local gateway credential")); return; }
    let pathname;
    try { pathname = new URL(req.url, "http://localhost").pathname; }
    catch { send(res, 400, apiError("ccdx_invalid_path", "Invalid request path")); return; }
    if (req.method === "GET" && pathname === "/v1/models") {
      try {
        const entries = provider.models("claude");
        const models = claudeModelEntries(entries, { desktopAliases, appContract }).map((entry, index) => ({
          id: entry.name, type: "model",
          ...(entry.supports1m ? { supports_1m: true } : {}),
          ...(entry.behavesAs ? { behaves_as: entry.behavesAs, max_effort_level: entry.maxEffort } : {}),
          display_name: entry.labelOverride || typeof entries[index].name === "string" && entries[index].name || entry.name,
        }));
        send(res, 200, { data: models, has_more: false, first_id: models[0]?.id || null, last_id: models.at(-1)?.id || null });
      } catch (error) {
        send(res, 503, apiError(error.code || "ccdx_catalog_unavailable", "Claude model discovery is unavailable; refresh the provider catalog."));
      }
      return;
    }
    if (!["/v1/messages", "/v1/messages/count_tokens"].includes(pathname)) { send(res, 404, apiError("ccdx_not_found", "Not found")); return; }
    if (req.method !== "POST") { send(res, 405, apiError("ccdx_method", "Use POST")); return; }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) { send(res, 415, apiError("ccdx_media_type", "Expected application/json")); return; }
    const initialProvider = !resolveRequest && provider?.id && provider.id !== "connections" ? provider.id : undefined;
    if (parent && initialProvider) parent.provider = initialProvider;
    const countTokens = pathname.endsWith("/count_tokens");
    const requestId = parent?.requestId || randomUUID();
    const compacting = !countTokens && isCompactionRequest("messages", null, req.headers);
    const purpose = requestPurpose(req.headers["x-ccdx-purpose"], compacting ? "compaction" : "conversation");
    const tracker = countTokens ? parent?.streamPerformance : performance.begin("messages", { requestId, purpose, application });
    if (initialProvider) tracker?.setProvider(initialProvider);
    const abort = createRequestAbort(req, res);
    let release = () => {}, countDeadline = null;
    const turn = {
      conversation: undefined, outcome: "failed", model: null, configuredModel: null, clientModel: null,
      responseId: null, usage: null, stopReason: null, streamed: false, sawStop: false, failedEvent: false,
      deliveryCancelled: false, terminalOrigin: "client_validation", failureStatus: null, rejectionReason: undefined,
    };
    let selectedModel, selectedCapability, selectedEffortDefault;
    if (!countTokens) { stats.total++; stats.active++; stats.last_request_at = new Date().toISOString(); }
    const context = parent || { requestId, purpose: req.headers["x-ccdx-purpose"] };
    if (!countTokens) context.purpose = purpose;
    if (initialProvider) context.provider = initialProvider;
    else if (context.provider === "connections") delete context.provider;
    context.application = application;
    context.streamPerformance = tracker;
    context.route = countTokens ? "messages_count_tokens" : "messages";
    if (context.verifiedApplication) tracker?.observeContext({ verified_application: context.verifiedApplication });
    await runWithRequestContext(context, async () => {
      try {
        release = await requestAdmission(req, { signal: abort.signal, streamingBody: true });
        abort.setTimeout(config.requestBodyTimeoutMs, "request_body_timeout");
        let body = await readJsonBody(req, { admission: release, signal: abort.signal, maxBodyBytes: config.maxBodyBytes, maxDecodedBodyBytes: decodedLimit });
        abort.setTimeout(config.upstreamTimeoutMs, "messages_prepare_timeout");
        observeRequestedModel(body);
        if (!countTokens && body?.stream === true) turn.streamed = true;
        if (compacting) markRequestObservation({ compaction: 1 });
        context.requestOptions = requestOptionsEvidence(body);
        if (context.requestOptions.client_tool_errors_received) markRequestObservation({ client_tool_errors_received: context.requestOptions.client_tool_errors_received });
        if (!validateMessagesRequest(req, res, body, turn)) return;
        const healthProbe = Boolean(resolveRequest && privacyClient === "claude_app" && !countTokens && !compacting && isClaudeHealthProbe(body, req.headers));
        if (healthProbe) {
          context.purpose = "diagnostic";
          tracker?.setPurpose("diagnostic");
          markRequestObservation({ health_probe_state: "recognized" });
        }
        if (resolveRequest) {
          const resolved = await resolveRequest(body, req);
          selectedProvider = resolved.provider;
          finishProvider = resolved.finish || finishProvider;
          turn.configuredModel = resolved.model;
          turn.clientModel = body.model === turn.configuredModel ? null : body.model;
          selectedCapability = resolved.capability;
          selectedEffortDefault = resolved.effortDefault;
          body = { ...body, model: turn.configuredModel };
          if (selectedProvider?.id && selectedProvider.id !== "connections") {
            tracker?.setProvider(selectedProvider.id);
            const activeContext = currentRequestContext();
            if (activeContext) activeContext.provider = selectedProvider.id;
          }
        }
        const inlineSystem = selectedCapability?.values?.mid_conversation_system;
        body = applyMessagesSystemPolicy(body, inlineSystem === true ? "native" : inlineSystem === false ? "legacy" : selectedProvider.messagesSystemMode ?? messagesSystemMode);
        turn.model = body.model;
        turn.streamed = !countTokens && body.stream === true;
        if (!resolveRequest && (provider.configuredModels || desktopAliases)) {
          selectedModel = resolveClaudeModel(provider.models("claude"), turn.model, { desktopAliases });
          turn.configuredModel = selectedModel?.id;
        }
        if (desktopAliases && !turn.configuredModel) throw Object.assign(new Error("The selected model is unavailable"), { code: "ccdx_api_model_unavailable", statusCode: 400 });
        if (desktopAliases && turn.configuredModel !== turn.model) { turn.clientModel = turn.model; turn.model = turn.configuredModel; body = { ...body, model: turn.model }; }
        const requestedEffort = body.output_config?.effort;
        if (!countTokens && !healthProbe) body = messagesWithEffortDefault(body, selectedEffortDefault, selectedCapability);
        stats.last_model = turn.model;
        context.model = turn.configuredModel || turn.model;
        if (!countTokens) {
          markRequestObservation({ max_output_tokens_requested: body.max_tokens, reasoning_effort_requested: requestedEffort });
          observeMessagesWindow(selectedProvider, turn.configuredModel || turn.model, selectedCapability, selectedModel);
        }
        tracker?.setModel(turn.configuredModel || turn.model, { configured: Boolean(turn.configuredModel) });
        turn.conversation = await validateConversation?.(body, req.headers, selectedProvider, abort.signal);
        if (!countTokens) observeContextSession(body, req.headers, selectedProvider, "messages");
        turn.terminalOrigin = "transport";
        const sourceCall = compacting && compaction ? (value, options) => {
          let limits = selectedCapability?.values;
          if (!limits) {
            try {
              const entry = selectedModel || resolveClaudeModel(selectedProvider.models("claude"), value.model);
              limits = entry?.protocol_capabilities?.messages?.values || entry?.capability?.values || catalogCapabilities(entry || {});
            } catch { limits = {}; }
          }
          return compaction.run({
            body: value, protocol: "messages", scope: compactionScope(selectedProvider, privacyClient, "messages"), source: selectedProvider.id,
            client: privacyClient, inputLimit: effectiveInputTokenLimit(limits), outputAllowance: value.max_tokens || 0,
            native: selectedProvider.client.messages, options, summarize: compactionSummarizer(value, "messages", selectedProvider.client.messages),
            onActivity: () => abort.setTimeout(config.streamIdleTimeoutMs, "compaction_idle_timeout"),
          });
        } : selectedProvider.client.messages;
        const call = privacy?.wrap(sourceCall, { res, protocol: "messages", client: privacyClient }) || sourceCall;
        let upstreamHeadersObserved = false;
        const callOptions = {
          headers: req.headers, countTokens, signal: abort.signal, sourceBodyManaged: true,
          ...(Number.isFinite(upstreamErrorBodyTimeoutMs) && upstreamErrorBodyTimeoutMs > 0 ? { errorBodyTimeoutMs: upstreamErrorBodyTimeoutMs } : {}),
          ...(healthProbe ? {
            onClaudeHealthProbe(result) {
              context.claudeHealthProbe = result;
              markRequestObservation({
                health_probe_state: result.state, health_probe_shape: result.shape,
                health_probe_group: result.group, ...(result.reused ? { health_probe_reused: 1 } : {}),
              });
            },
          } : {}),
          onUpstreamErrorHeaders(status) { upstreamHeadersObserved = true; tracker?.upstreamHeaders(status); body = null; release(); release = () => {}; },
          onCountObservation(value) {
            context.countObservation = { ...context.countObservation, ...value };
            if (value.upstream) { context.upstreamAttempts = (context.upstreamAttempts || 0) + 1; tracker?.upstreamStarted(false); }
          },
          onUpstreamStart() {
            if (abort.signal.aborted) throw abort.signal.reason;
            const timeout = turn.streamed ? config.streamHandshakeTimeoutMs : config.upstreamTimeoutMs;
            if (countTokens) countDeadline ??= Date.now() + timeout;
            abort.setTimeout(countTokens ? Math.max(1, countDeadline - Date.now()) : timeout, "upstream_timeout");
          },
        };
        let upstream;
        if (countTokens && selectedProvider.coordinateMessagesCounts) {
          let counter = countCoordinators.get(selectedProvider);
          if (!counter) {
            counter = createApiTokenCounter({ request: (value, options) => options.perform(value, options) });
            countCoordinators.set(selectedProvider, counter);
          }
          upstream = await counter.count(body, { ...callOptions, perform: call });
        } else {
          upstream = await call(body, callOptions);
        }
        const toolGuard = upstream[MESSAGES_TOOL_GUARD];
        const restoreToolInput = toolGuard && (privacy?.restoreToolValue || privacy?.restoreResponse)
          ? value => (privacy.restoreToolValue ? privacy.restoreToolValue(res, value) : privacy.restoreResponse(res, value))
          : null;
        body = null;
        const bridged = bridgedUpstreamResponseInfo(upstream);
        const trackedAttemptStatus = tracker?.attemptTimings?.().at(-1)?.http_status ?? null;
        const providerStatus = bridged?.upstreamStatus ?? trackedAttemptStatus ?? upstream.status;
        const translatedSuccessError = !upstream.ok
          && (bridged?.origin === "upstream_response" || (providerStatus >= 200 && providerStatus < 300));
        turn.terminalOrigin = upstream.ok || translatedSuccessError ? "upstream_response" : "upstream_http";
        if (!upstreamHeadersObserved && trackedAttemptStatus === null) tracker?.upstreamHeaders(providerStatus);
        release();
        release = () => {};
        try { onRequest({ client: claudeClientLabel(req.headers, application) }, req); } catch {}
        const headers = safeUpstreamResponseHeaders(upstream.headers);
        for (const [name, value] of upstream.headers) if (/^anthropic-ratelimit-[a-z0-9-]+$/.test(name)) headers[name] = value;
        if (!upstream.ok || !turn.streamed) {
          const outgoing = await prepareClaudeJsonResponse(upstream, {
            config, context, abort, countTokens, toolGuard, restoreToolInput, turn, providerStatus, translatedSuccessError, headers,
            errorBodyTimeoutMs: upstreamErrorBodyTimeoutMs,
          });
          if (!res.destroyed && !res.writableEnded) { res.writeHead(upstream.status, headers); res.end(outgoing); }
        } else {
          const streamResult = await pumpClaudeStreamResponse(res, upstream, headers, { config, context, tracker, abort, toolGuard, restoreToolInput, turn, keepaliveIntervalMs });
          if (streamResult) {
            if (!res.writableEnded) res.end();
            if (streamResult.drain && streamResult.reader) void drainAfterMessageStop(streamResult.reader);
          }
        }
      } catch (error) {
        handleClaudeGatewayError(res, error, { apiKey, requestId, abort, context, tracker, log, turn });
      } finally {
        turn.conversation?.release?.();
        release();
        abort.cleanup();
        finishProvider();
        if (!countTokens) {
          stats.active--;
          stats[turn.outcome]++;
          const reportedModel = turn.configuredModel || turn.model || context.requestedModel;
          const resolvedProvider = selectedProvider?.id && selectedProvider.id !== "connections" && (!resolveRequest || selectedProvider !== provider)
            ? selectedProvider.id
            : undefined;
          const usageRecord = buildMessagesUsageRecord({
            model: reportedModel, responseId: turn.responseId, usage: turn.usage,
            mode: turn.streamed ? "stream" : "json", client: claudeClientLabel(req.headers, application), provider: resolvedProvider,
          });
          markRequestObservation({
            input_tokens: usageRecord?.usage?.input_tokens,
            output_tokens: usageRecord?.usage?.output_tokens,
            cached_input_tokens: usageRecord?.usage?.cached_input_tokens,
          });
          if (reportedModel) tracker?.setModel(reportedModel, { configured: Boolean(turn.configuredModel) });
          tracker?.setOutputTokens(turn.usage?.output_tokens);
          tracker?.terminal(turn.outcome, {
            origin: turn.failedEvent ? "upstream_event" : turn.terminalOrigin,
            stopReason: turn.stopReason,
            reason: turn.stopReason === "max_tokens" ? "max_output_tokens" : undefined,
          });
          tracker?.finish({
            failed: turn.outcome === "failed",
            aborted: turn.deliveryCancelled || turn.outcome === "cancelled",
            statusCode: turn.failureStatus || res.statusCode,
            rejectionReason: turn.rejectionReason,
            preResolve: !resolvedProvider,
          });
          if (!context.claudeHealthProbe || usageRecord && context.claudeHealthProbe.claimUsage()) {
            try { void Promise.resolve(record(usageRecord)).catch(() => {}); } catch {}
          }
        }
      }
    });
  }
  const handler = (req, res) => dispatch(req, res).catch(() => send(res, 500, apiError("ccdx_gateway_error", "Claude gateway request failed")));
  handler.snapshot = () => ({ ...stats, admission: requestAdmission.stats(), performance: performance.snapshot() });
  return handler;
}

// Mounted by the main dispatcher. Own only Claude responses, never the shared listener.
export function createClaudeGateway(options = {}) {
  const handler = createClaudeGatewayHandler(options), responses = new Set();
  let closed = false;
  return {
    port: options.port,
    snapshot: handler.snapshot,
    handle(req, res) {
      if (closed) { send(res, 503, apiError("ccdx_gateway_closed", "Claude is stopping")); return; }
      responses.add(res);
      return Promise.resolve(handler(req, res)).finally(() => responses.delete(res));
    },
    async close() { closed = true; for (const res of responses) res.destroy?.(); responses.clear(); },
  };
}

export async function startClaudeGateway(options = {}) {
  const handler = createClaudeGatewayHandler(options), server = http.createServer(handler);
  server.headersTimeout = 15000;
  server.requestTimeout = 120000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 2027, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  server.on("error", () => options.log?.("warn", "Claude gateway listener error"));
  return {
    port: server.address().port,
    snapshot: handler.snapshot,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}

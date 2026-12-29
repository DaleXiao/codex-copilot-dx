import { createHash } from "node:crypto";
import { readBoundedResponseText, writeOrDrain, httpError, sendUpstreamError } from "./http-transport.mjs";
import { safeUpstreamResponseHeaders, upstreamRejectionHeaders } from "./upstream-headers.mjs";
import { antigravityProtocolNumber, parseAntigravityJSON } from "./antigravity-chat-bridge.mjs";
import { isAntigravitySourceRejection } from "./antigravity-continuation.mjs";
import { antigravityReconnectKey, antigravityReconnectBusy } from "./antigravity-header-reconnect.mjs";
import { createSseKeepalive } from "./sse-keepalive.mjs";
import { createPrivacyTextFragments } from "./privacy-stream.mjs";
import {
  ANTIGRAVITY_MODEL_PREFIX,
  ANTIGRAVITY_NATIVE_PREFIX,
  groupedAntigravityRoutes,
  hasAntigravityAgentDefault,
  mergeAntigravityModels,
} from "./antigravity-models.mjs";
import { createGoogleResponseObserver, googleStreamErrorEvent, googleUsageEvent } from "./antigravity-usage.mjs";
import { currentRequestContext } from "./request-context.mjs";
import { classifyUpstreamError, safeUpstreamReason } from "./safe-upstream-error.mjs";
import {
  markUpstreamStarted,
  markUpstreamHeaders,
  markUpstreamActivity,
  markAntigravityProgress,
  markFirstOutput,
  markRequestObservation,
  markResponseModel,
  markResponseErrorOrigin,
  markToolActivity,
  measureRequestStage,
} from "./stream-performance.mjs";
import { compactionSummarizer } from "./context-compaction-wire.mjs";
import { observeContextSession } from "./context-metrics.mjs";
import {
  sourceResponseReader,
  observeSourceRead,
  failSourceRead,
  cancelSourceReader,
  releaseSourceReader,
  cancelSourceResponse,
  sourceResponseAccepted,
  sourceResponseFailed,
} from "./source-response.mjs";
import {
  MAX_REPLY,
  NATIVE_USAGE_TRAILER_MS,
  carriesGeminiState,
  emptyNativeReply,
  geminiFinish,
  geminiPromptBlocked,
  geminiStreamFailureDetails,
  geminiTerminalDetails,
  nativeHeaders,
  passthroughPrivacySession,
  rejectionRetryAt,
  visibleGeminiPart,
  writeInformationalFrame,
} from "./antigravity-handler-helpers.mjs";

function googleStreamErrorUpstreamCode(streamError) {
  if (!streamError) return undefined;
  const httpStatus = streamError.code >= 400 && streamError.code <= 599 ? streamError.code : undefined;
  const direct = safeUpstreamReason(streamError.status, httpStatus ?? 200, { stream: true })
    || safeUpstreamReason(streamError.status?.toLowerCase(), httpStatus ?? 200, { stream: true });
  if (direct) return direct.code;
  if (httpStatus && streamError.message) {
    const classified = classifyUpstreamError({ error: { code: streamError.status, message: streamError.message } }, httpStatus);
    if (classified) return classified.code;
  }
  const normalizedStatus = streamError.status?.toUpperCase();
  if (normalizedStatus === "RESOURCE_EXHAUSTED") {
    return streamError.message && /\bquota\b/i.test(streamError.message) ? "quota_exhausted" : "rate_limit_exceeded";
  }
  if (normalizedStatus === "PERMISSION_DENIED") return "permission_denied";
  if (normalizedStatus === "UNAUTHENTICATED") return "authentication_error";
  if (normalizedStatus === "INVALID_ARGUMENT") return "invalid_request_error";
  if (streamError.code === 429 || streamError.code === 8) return "rate_limit_exceeded";
  if (streamError.code === 401 || streamError.code === 16) return "authentication_error";
  if (streamError.code === 403 || streamError.code === 7) return "permission_denied";
  if (streamError.code === 400 || streamError.code === 3) return "invalid_request_error";
  return undefined;
}

function reportGoogleStreamError(context, upstream, streamError) {
  const requestContext = context || currentRequestContext();
  if (!requestContext?.onHttpError) return;
  const httpStatus = streamError?.code >= 400 && streamError?.code <= 599 ? streamError.code : undefined;
  const upstreamCode = googleStreamErrorUpstreamCode(streamError);
  requestContext.onHttpError({
    code: "ccdx_antigravity_stream_failed",
    origin: "upstream_event",
    model_error: true,
    error_body: "structured",
    headers: upstream.headers,
    ...(httpStatus !== undefined ? { upstream_http_status: httpStatus } : {}),
    ...(streamError?.status ? { error_type: streamError.status } : {}),
    ...(upstreamCode ? { upstream_code: upstreamCode } : {}),
    ...(requestContext.includeHttpErrorDetails === true && streamError?.message ? { diagnostic_message: streamError.message } : {}),
  });
}

function createGoogleStreamFailureError(streamError, baseMessage) {
  const suffix = [
    streamError?.code !== undefined ? String(streamError.code) : null,
    streamError?.status || null,
  ].filter(Boolean).join(" ");
  return Object.assign(
    httpError(suffix ? `${baseMessage} (${suffix})` : baseMessage, 502),
    {
      code: "ccdx_antigravity_stream_failed",
      origin: "upstream_event",
      ...(streamError?.code !== undefined ? { upstreamCode: streamError.code } : {}),
      ...(streamError?.status ? { upstreamStatus: streamError.status } : {}),
    },
  );
}

async function publishGoogleCatalog(runtime, turn, upstream) {
  const { counts, catalog, nativeWindows, configDeps } = runtime;
  const { req, res, abort, catalogSequence } = turn;
  const value = JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 8 * 1024 * 1024, signal: abort.signal, label: "Google model catalog" }));
  const omitted = [];
  const merged = await configDeps.withCatalogIdentifiers(identifiers => {
    const latest = configDeps.requestSettings?.();
    if (!configDeps.enabled(latest)) throw httpError("Antigravity integration is disabled", 503);
    const grouped = configDeps.groupCapable(req.headers["user-agent"]);
    const merge = (saved, unavailable) => mergeAntigravityModels(
      value,
      configDeps.models(saved),
      configDeps.selectedModels(saved),
      configDeps.defaultModel(saved),
      configDeps.nativeModels(saved),
      grouped,
      identifiers,
      unavailable,
    );
    // A user can sync before an already running App reads its first
    // catalog from the upgraded service. Reserve its previous choices first.
    if (!identifiers.size && latest?.catalog_seed) merge({ ...latest, ...latest.catalog_seed });
    return merge(latest, omitted);
  }, abort.signal);
  counts.catalog++;
  if (catalogSequence > catalog.published) {
    catalog.published = catalogSequence;
    catalog.omitted = omitted;
    nativeWindows.clear();
    for (const [id, entry] of Object.entries(value.models || {}).slice(0, 256)) {
      if (Number.isSafeInteger(entry?.maxTokens) && entry.maxTokens > 0) {
        nativeWindows.set(id, entry.maxTokens);
        if (typeof entry.model === "string") nativeWindows.set(entry.model, entry.maxTokens);
      }
    }
    const defaults = new Map();
    for (const [id, group] of Object.entries(merged.groupedModels || {})) {
      if (!id.startsWith(ANTIGRAVITY_MODEL_PREFIX) || Object.hasOwn(value.groupedModels ?? {}, id)) continue;
      const routes = groupedAntigravityRoutes(id, group, merged.models);
      if (routes.defaultAlias) defaults.set(id, routes.defaultAlias);
    }
    catalog.groupCount = defaults.size;
    if (defaults.size) catalog.groupedDefaults = defaults;
    catalog.defaultSupported = hasAntigravityAgentDefault(value);
    catalog.defaultModel = catalog.defaultSupported && merged.defaultAgentModelId.startsWith(ANTIGRAVITY_MODEL_PREFIX)
      ? merged.defaultAgentModelId
      : null;
    catalog.models = Object.keys(merged.models).filter(id => !defaults.has(id)
      && (id.startsWith(ANTIGRAVITY_MODEL_PREFIX) || id.startsWith(ANTIGRAVITY_NATIVE_PREFIX)));
  }
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(merged));
}

// Google native passthrough intentionally never invokes local privacy.
export async function executeGooglePassthrough(runtime, turn) {
  const {
    counts, nativeWindows, compaction, sourceAdmission, applicationEvidence,
    fetchGoogle, googleOrigin, upstreamTimeoutMs, streamIdleTimeoutMs,
  } = runtime;
  const {
    req, res, state, method, generation, compacting, context, sessionHint,
    route, local, abort, releaseInput, captureUsage, confirmBinding, recordTerminal,
  } = turn;
  counts.google++;
  if (generation) {
    state.usageModel = turn.body.model;
    state.usageProvider = "google";
    state.usageMode = method === "streamGenerateContent" ? "sse" : "json";
    if (context) {
      context.provider = "google";
      context.streamPerformance?.setProvider?.("google");
    }
    observeContextSession(null, { session_id: sessionHint }, { profileId: () => "google:gemini-native" }, "gemini");
    context?.streamPerformance?.observeToolInput?.(turn.body.request, "gemini");
    markRequestObservation({ usage_state: "pending" });
  }
  const open = async (value, options = {}) => {
    const internal = options.internal === true;
    const path = internal ? "/v1internal:streamGenerateContent?alt=sse" : route + local.search;
    const serialized = value
      ? (generation ? measureRequestStage("serialization", () => JSON.stringify(value)) : JSON.stringify(value))
      : undefined;
    const signal = options.signal || abort.signal;
    const perform = () => {
      if (generation) {
        counts.google_generation++;
        abort.setTimeout(upstreamTimeoutMs, "upstream_timeout");
        markUpstreamStarted(internal || method === "streamGenerateContent");
      }
      return fetchGoogle(googleOrigin + path, {
        method: internal ? "POST" : req.method,
        headers: {
          ...nativeHeaders(req),
          ...(value ? { "content-type": "application/json" } : {}),
          ...(internal ? { accept: "text/event-stream" } : {}),
        },
        ...(serialized ? { body: serialized } : {}),
        signal,
        redirect: "error",
      });
    };
    const result = generation && sourceAdmission
      ? await sourceAdmission.run(
        { source: "google", account: createHash("sha256").update(req.headers.authorization || "").digest("hex") },
        perform,
        { signal, sourceBodyManaged: true, model: value?.model, client: "gemini_app", bytes: () => Buffer.byteLength(serialized || "") },
      )
      : await perform();
    if (generation) {
      markUpstreamHeaders(result.status);
      applicationEvidence?.accept(req, "antigravity", "inference");
    }
    return result;
  };
  const rawCandidateCount = antigravityProtocolNumber(turn.body?.request?.generationConfig?.candidateCount);
  state.phase = "upstream";
  const upstream = compacting && compaction
    ? await compaction.run({
      body: turn.body,
      protocol: "gemini",
      scope: JSON.stringify(["gemini", "google", createHash("sha256").update(req.headers.authorization || "").update(String(turn.body.project || "")).digest("hex")]),
      source: "google",
      client: "gemini",
      model: turn.body.model,
      inputLimit: nativeWindows.get(turn.body.model),
      outputAllowance: antigravityProtocolNumber(turn.body.request?.generationConfig?.maxOutputTokens) || 0,
      native: open,
      options: { signal: abort.signal },
      summarize: compactionSummarizer(turn.body, "gemini", (value, options) => open(value, { ...options, internal: true })),
      onActivity: () => abort.setTimeout(streamIdleTimeoutMs, "compaction_idle_timeout"),
    })
    : await open(turn.body);
  releaseInput();
  if (!upstream.ok) markResponseErrorOrigin("upstream_http");
  if (method === "fetchAvailableModels" && upstream.ok) {
    await publishGoogleCatalog(runtime, turn, upstream);
    return;
  }
  const nativeStreaming = /text\/event-stream/i.test(upstream.headers.get("content-type") || "");
  if (generation) state.usageMode = nativeStreaming ? "sse" : "json";
  const expectedCandidateCount = nativeStreaming && Number.isSafeInteger(rawCandidateCount) && rawCandidateCount > 1
    ? rawCandidateCount
    : 0;
  let nativeHasToolCalls = false;
  let nativeEmittedState = false;
  let nativeTerminalObserved = false;
  let nativePromptBlocked = false;
  let nativeStreamError = null;
  let reportedStreamError = false;
  const seenCandidates = new Set();
  const finishedCandidates = new Map();
  const observer = generation && upstream.ok
    ? createGoogleResponseObserver({
      streaming: nativeStreaming,
      onEvent: value => {
        markToolActivity(value, "gemini");
        const response = value?.response || value;
        const event = googleUsageEvent(value);
        if (event) captureUsage(event);
        const streamError = googleStreamErrorEvent(value);
        const candidates = response?.candidates || [];
        if (candidates.some(carriesGeminiState)) nativeEmittedState = true;
        if (candidates.some(candidate => candidate.content?.parts?.some(part => part.functionCall))) nativeHasToolCalls = true;
        if (candidates.some(candidate => candidate.content?.parts?.some(part => part.functionCall || !part.thought && typeof part.text === "string" && part.text))) {
          markFirstOutput("delta");
        }
        if (streamError) {
          state.outcome = "failed";
          nativeStreamError ??= streamError;
          markResponseErrorOrigin("upstream_event");
          sourceResponseFailed(upstream);
          if (!reportedStreamError) {
            reportedStreamError = true;
            reportGoogleStreamError(context, upstream, streamError);
          }
        } else if (state.outcome !== "failed" && geminiPromptBlocked(response)) {
          sourceResponseAccepted(upstream);
          nativePromptBlocked = true;
          nativeTerminalObserved = true;
          state.finish = "content_filter";
          state.outcome = "incomplete";
        } else if (state.outcome !== "failed" && !nativePromptBlocked && candidates.length > 0) {
          for (let position = 0; position < candidates.length; position++) {
            const candidate = candidates[position];
            const index = candidate?.index ?? position;
            if (!Number.isSafeInteger(index) || index < 0) continue;
            if (carriesGeminiState(candidate)) seenCandidates.add(index);
            if (candidate?.finishReason) finishedCandidates.set(index, candidate.finishReason);
          }
          const expectedTerminalsReached = expectedCandidateCount > 1
            ? [...finishedCandidates.keys()].filter(index => index < expectedCandidateCount).length === expectedCandidateCount
            : finishedCandidates.size > 0;
          const allSeenFinished = [...seenCandidates].every(index => finishedCandidates.has(index));
          if (expectedTerminalsReached && allSeenFinished) {
            sourceResponseAccepted(upstream);
            nativeTerminalObserved = true;
            const reasons = [...finishedCandidates.values()];
            state.finish = reasons.find(reason => reason !== "STOP") || "STOP";
            state.outcome = state.finish === "STOP" ? "completed" : "incomplete";
          } else {
            nativeTerminalObserved = false;
            state.finish = null;
            state.outcome = null;
          }
        }
      },
    })
    : null;
  res.writeHead(upstream.status, safeUpstreamResponseHeaders(upstream.headers));
  if (nativeStreaming && generation && upstream.ok && compacting) state.interruptedGatewayStream = true;
  let observedEof = false, unavailable = false, observationOverflow = false;
  const finishObservation = () => {
    const result = observer?.finish();
    unavailable = result?.unavailable === true;
    observationOverflow = result?.overflow === true;
    if (!generation || state.usageEvent) return;
    if (unavailable) markRequestObservation({ usage_state: "unavailable" });
    else if (observedEof) markRequestObservation({ usage_state: "missing" });
  };
  try {
    if (upstream.body) {
      const reader = sourceResponseReader(upstream);
      try {
        while (true) {
          let next;
          try {
            next = await reader.read();
          } catch (error) {
            failSourceRead(reader);
            throw error;
          }
          if (next.done) {
            observedEof = true;
            finishObservation();
            observeSourceRead(reader, next);
            break;
          }
          observeSourceRead(reader, next);
          abort.setTimeout(streamIdleTimeoutMs, "stream_idle_timeout");
          observer?.push(next.value);
          if (!await writeOrDrain(res, next.value, { signal: abort.signal })) {
            throw httpError("Antigravity client disconnected", 499);
          }
          if (nativeStreaming && generation && upstream.ok && next.value?.byteLength) state.interruptedGatewayStream = true;
        }
      } finally {
        await cancelSourceReader(reader).catch(() => {});
        releaseSourceReader(reader);
      }
    }
  } finally {
    if (!observedEof) finishObservation();
  }
  if (nativeStreaming && generation && upstream.ok) {
    if (state.outcome === "failed" && (nativeEmittedState || compacting)) {
      state.interruptedGatewayStream = true;
      recordTerminal("failed", geminiStreamFailureDetails(nativeStreamError, { origin: "upstream_event" }));
      throw createGoogleStreamFailureError(nativeStreamError, "Upstream Gemini stream failed");
    }
    if (!nativeTerminalObserved && !observationOverflow && (nativeEmittedState || compacting)) {
      state.interruptedGatewayStream = true;
      sourceResponseFailed(upstream);
      throw Object.assign(httpError("Upstream Gemini stream ended without a terminal result", 502), { origin: "upstream_event" });
    }
  }
  if (generation && !upstream.ok) state.outcome = "failed";
  if (observedEof && !unavailable && state.outcome !== "failed" && state.commitBinding) await confirmBinding();
  if (state.outcome === "failed") counts.failed++;
  if (state.outcome) {
    recordTerminal(
      state.outcome,
      state.outcome === "failed"
        ? geminiStreamFailureDetails(nativeStreamError, { origin: upstream.ok ? "upstream_event" : "upstream_http" })
        : geminiTerminalDetails(state.finish, { hasToolCalls: nativeHasToolCalls, origin: "upstream_response" }),
    );
  }
  res.end();
}

export async function executeNativeCountTokens(runtime, turn) {
  const { resolveNativeModel, guardSource, privacy, upstreamTimeoutMs } = runtime;
  const { res, state, config, gatewayIds, cascadeId, abort, onPrivacyWarmCancel, releaseInput } = turn;
  const selected = resolveNativeModel(turn.body.model, config);
  if (!selected) throw httpError("The selected Gemini source is unavailable", 503);
  if (!turn.body.request) throw httpError("Invalid Gemini token count request", 400);
  if (gatewayIds?.length) await guardSource?.(turn.body, selected.source, abort.signal, gatewayIds, { checkOnly: true });
  else if (cascadeId) await guardSource?.(turn.body, selected.source, abort.signal);
  const input = { model: selected.model, request: turn.body.request };
  state.session = privacy?.prepareSession
    ? await privacy.prepareSession(input, { protocol: "gemini", client: "gemini", signal: abort.signal, onPrivacyWarmCancel })
    : passthroughPrivacySession(input);
  state.phase = "upstream";
  const reply = await selected.transport.client.gemini(state.session.body, {
    countTokens: true,
    signal: abort.signal,
    onUpstreamStart: () => abort.setTimeout(upstreamTimeoutMs, "upstream_timeout"),
  });
  releaseInput();
  if (!reply.ok) {
    const { status, headers } = reply;
    await cancelSourceResponse(reply).catch(() => {});
    sendUpstreamError(res, { status, headers: upstreamRejectionHeaders(status, headers) }, JSON.stringify({ error: "Gemini token count was refused" }));
    return;
  }
  const value = JSON.parse(await readBoundedResponseText(reply, { maxBytes: 65536, signal: abort.signal, label: "Gemini token count" }));
  if (!Number.isSafeInteger(value.totalTokens) || value.totalTokens < 0) throw httpError("Invalid Gemini token count response", 502);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ totalTokens: value.totalTokens }));
}

function createNativeStreamRestorer(session, stream) {
  const candidateText = stream && session.count ? new Map() : null;
  const textFragments = index => {
    let restorer = candidateText.get(index);
    if (!restorer) {
      if (candidateText.size >= 32) throw httpError("Too many active Gemini candidates for privacy restoration", 502);
      restorer = createPrivacyTextFragments(session);
      candidateText.set(index, restorer);
    }
    return restorer;
  };
  return value => {
    if (!candidateText || !Array.isArray(value?.candidates)) return session.restoreValue(value);
    let anyChanged = false;
    const candidates = value.candidates.map((candidate, position) => {
      const index = candidate?.index ?? position;
      if (!Number.isSafeInteger(index) || index < 0) throw httpError("Invalid Gemini candidate index", 502);
      const rawParts = candidate?.content?.parts;
      if (!Array.isArray(rawParts) && !candidate?.finishReason) return session.restoreValue(candidate);
      let partsChanged = false;
      const parts = [];
      if (Array.isArray(rawParts)) {
        for (const part of rawParts) {
          if (part && typeof part.text === "string" && !part.thought) {
            const nextText = textFragments(index).push(part.text);
            if (nextText !== part.text) partsChanged = true;
            parts.push(nextText === part.text ? part : { ...part, text: nextText });
          } else {
            if (part?.functionCall) {
              const tail = candidateText.get(index)?.finish();
              if (tail) { parts.push({ text: tail }); partsChanged = true; }
            }
            const restoredPart = session.restoreValue(part);
            if (restoredPart !== part) partsChanged = true;
            parts.push(restoredPart);
          }
        }
      }
      if (candidate?.finishReason) {
        const tail = candidateText.get(index)?.finish();
        candidateText.delete(index);
        if (tail) { parts.push({ text: tail }); partsChanged = true; }
      }
      const { content, ...candidateMeta } = candidate;
      const restoredMeta = session.restoreValue(candidateMeta);
      if (!partsChanged && restoredMeta === candidateMeta) return candidate;
      anyChanged = true;
      return {
        ...restoredMeta,
        ...(partsChanged ? { content: { role: "model", ...content, parts } } : content !== undefined ? { content } : {}),
      };
    });
    const { candidates: _candidates, ...envelopeMeta } = value;
    const restoredEnvelope = session.restoreValue(envelopeMeta);
    return anyChanged || restoredEnvelope !== envelopeMeta ? { ...restoredEnvelope, candidates } : value;
  };
}

function createNativeReplyEmitter(runtime, turn, {
  stream, upstream, nativeKey, nativeTurn, boundedTrailer, candidateCount, candidateTerminals, observeUnavailable,
}) {
  const { streamIdleTimeoutMs } = runtime;
  const { res, state, context, handoff, abort, generationReply, captureUsage, confirmBinding, recordTerminal } = turn;
  const restoreStreamReply = createNativeStreamRestorer(state.session, stream);
  const progress = {
    nativeOutputStarted: false,
    hasOutput: false,
    hasToolCalls: false,
    deliveredContent: false,
    emittedState: false,
    terminalDelivered: false,
  };
  const emit = async value => {
    if (!progress.terminalDelivered) abort.signal.throwIfAborted();
    const event = googleUsageEvent(value);
    if (event) captureUsage(event);
    const streamError = googleStreamErrorEvent(value);
    if (progress.terminalDelivered) {
      // Optional usage after the delivered terminal must not keep the
      // client blocked on a second write or extend the trailer deadline.
      if (event && !streamError && !value.candidates?.length && !res.writableNeedDrain && !res.writableEnded && !res.destroyed) {
        res.write("data: " + JSON.stringify(generationReply(state.session.restoreValue(value))) + "\n\n");
      }
      return;
    }
    if (streamError) {
      if (!state.usageEvent) markRequestObservation({ usage_state: observeUnavailable?.() ? "unavailable" : "missing" });
      reportGoogleStreamError(context, upstream, streamError);
      recordTerminal("failed", geminiStreamFailureDetails(streamError, { origin: "upstream_event" }));
      throw createGoogleStreamFailureError(streamError, "Gemini stream ended with an upstream error");
    }
    if (!stream && !state.usageEvent) markRequestObservation({ usage_state: "missing" });
    const reply = restoreStreamReply(value);
    const candidates = reply?.candidates || [];
    if (candidates.some(candidate => candidate.content?.parts?.some(part => part?.functionCall))) progress.hasToolCalls = true;
    const visible = candidates.some(candidate => candidate.content?.parts?.some(visibleGeminiPart));
    const blocked = geminiPromptBlocked(reply);
    const terminal = geminiFinish(candidates);
    if (terminal && candidateTerminals) {
      for (let position = 0; position < candidates.length; position++) {
        const candidate = candidates[position];
        const index = candidate.index ?? position;
        if (candidate.finishReason && Number.isInteger(index) && index >= 0 && index < candidateCount) {
          candidateTerminals.set(index, candidate.finishReason);
        }
      }
    }
    const allCandidatesFinished = candidateTerminals?.size === candidateCount;
    const hasTerminal = blocked || terminal && (!candidateTerminals || allCandidatesFinished);
    // A frame containing native parts may carry a thought signature even
    // if the App has no text to show yet. Preserve its delivery fence.
    const commits = blocked || candidates.some(carriesGeminiState);
    if (stream && commits) abort.setTimeout(streamIdleTimeoutMs, "stream_idle_timeout");
    if (visible && !progress.hasOutput) {
      progress.hasOutput = true;
      markAntigravityProgress("upstream_first_content");
      markFirstOutput("delta");
    }
    if (blocked) {
      state.finish = "content_filter";
      state.outcome = "incomplete";
      sourceResponseAccepted(upstream);
    } else if (hasTerminal) {
      state.finish = allCandidatesFinished ? [...candidateTerminals.values()].find(reason => reason !== "STOP") || "STOP" : terminal;
      state.outcome = (allCandidatesFinished ? state.finish === "STOP" : candidates.every(candidate => candidate.finishReason === "STOP"))
        ? "completed"
        : "incomplete";
      if (state.outcome === "completed" && !progress.hasOutput) throw emptyNativeReply();
      sourceResponseAccepted(upstream);
    }
    const wrapped = JSON.stringify(generationReply(reply));
    if (stream) {
      if (nativeKey && !progress.nativeOutputStarted) {
        if (!commits) {
          await writeInformationalFrame(handoff, "data: " + wrapped + "\n\n", state.keepalive, abort.signal);
          return;
        }
        if (!await handoff.deliver(abort.signal)) {
          nativeTurn?.headersReceived?.({ replyNotDelivered: true });
          throw httpError("The Antigravity reply delivery window ended", 499);
        }
        progress.nativeOutputStarted = true;
      }
      if (hasTerminal && state.commitBinding) {
        await confirmBinding(boundedTrailer ? undefined : streamIdleTimeoutMs);
        state.commitBinding = null;
      }
      state.keepalive?.activity();
      if (!await writeOrDrain(res, "data: " + wrapped + "\n\n", { signal: abort.signal })) {
        throw httpError("Antigravity client disconnected", 499);
      }
      if (commits) progress.emittedState = true;
      if (candidates.some(candidate => candidate.content?.parts?.some(part => part?.thought && typeof part.text === "string" && part.text.length > 0))) {
        state.deliveredReasoning = true;
      }
      if (visible || hasTerminal || candidates.some(candidate => candidate.content?.parts?.some(part => part?.thoughtSignature || part?.thought_signature))) {
        state.deliveredStreamOutput = true;
      }
      if (boundedTrailer && hasTerminal) {
        nativeTurn?.finish();
        progress.terminalDelivered = true;
        abort.clearTimeout();
        state.keepalive?.stop();
      }
    } else {
      if (nativeKey && !await handoff.deliver(abort.signal)) {
        nativeTurn?.headersReceived({ replyNotDelivered: true });
        throw httpError("The Antigravity reply delivery window ended", 499);
      }
      if (state.commitBinding) await confirmBinding();
      markToolActivity(reply, "gemini");
      if (visible && !progress.deliveredContent) {
        progress.deliveredContent = true;
        markAntigravityProgress("downstream_first_content");
      }
      recordTerminal(state.outcome, geminiTerminalDetails(state.finish, { hasToolCalls: progress.hasToolCalls, origin: "upstream_response" }));
      res.writeHead(200, safeUpstreamResponseHeaders(upstream.headers, { contentType: "application/json" }));
      markAntigravityProgress("downstream_headers");
      res.end(wrapped);
      return;
    }
    markToolActivity(reply, "gemini");
    if (visible && !progress.deliveredContent) {
      progress.deliveredContent = true;
      markAntigravityProgress("downstream_first_content");
    }
  };
  return { emit, progress };
}

export async function executeCustomNativeGemini(runtime, turn) {
  const {
    counts, reconnect, continuation, continuationStore, resolveNativeModel,
    prepareConversationBinding, privacy, compaction, applicationEvidence,
    upstreamTimeoutMs, streamIdleTimeoutMs, keepaliveIntervalMs,
  } = runtime;
  const {
    req, res, state, config, method, gateway, handoff, compacting, context,
    sessionHint, gatewayIds, hasConversation, deferredBinding, startedAt, abort,
    checkSource, takeOverGateway, bindAndDispatch, onPrivacyWarmCancel,
    releaseInput, confirmBinding, recordTerminal,
  } = turn;
  const selected = resolveNativeModel(turn.body.model, config);
  if (!selected) throw httpError("The selected Gemini source is unavailable", 503);
  if (!["agent", "checkpoint", "summarization", "title"].includes(turn.body.requestType)) {
    throw httpError("Unsupported native Gemini request type", 400);
  }
  const profile = !gateway || hasConversation ? await checkSource(selected.source) : undefined;
  if (turn.body.requestType === "agent" && (!gateway || hasConversation)) {
    state.commitBinding = prepareConversationBinding(turn.body, selected.source, profile, startedAt);
  }
  const stream = method === "streamGenerateContent";
  const source = selected.transport;
  const candidateCount = antigravityProtocolNumber(turn.body.request.generationConfig?.candidateCount) ?? 1;
  const boundedTrailer = gateway && stream && Number.isSafeInteger(candidateCount) && candidateCount > 0;
  const candidateTerminals = stream && Number.isSafeInteger(candidateCount) && candidateCount > 1 ? new Map() : null;
  const maxOutputTokens = antigravityProtocolNumber(turn.body.request.generationConfig?.maxOutputTokens) || 0;
  state.usageProvider = selected.source;
  state.usageModel = selected.model;
  state.usageMode = stream ? "sse" : "json";
  if (context) {
    context.provider = selected.source;
    context.streamPerformance?.setProvider?.(selected.source);
  }
  observeContextSession(null, { session_id: sessionHint }, source, "gemini");
  context?.streamPerformance?.observeToolInput?.(turn.body.request, "gemini");
  markResponseModel(selected.model, { configuredModel: true });
  markRequestObservation({ usage_state: "pending", context_window_tokens: selected.contextWindow ?? selected.maxTokens });
  const owner = profile || source.profileId?.("gemini");
  const nativeIdentity = handoff && !compacting && owner && gatewayIds?.length && continuationStore.conversation(owner, turn.body.model, gatewayIds);
  const nativeKey = nativeIdentity && method + ":" + antigravityReconnectKey(owner, owner, nativeIdentity.scope, turn.body.model, turn.body.request);
  const nativeFlight = nativeKey && { owner, ids: gatewayIds, scope: nativeIdentity.scope, requestId: context?.requestId };
  if (nativeKey && await takeOverGateway(
    nativeKey,
    nativeFlight,
    turn.body.request,
    nativeIdentity.aliases,
    deferredBinding ? () => bindAndDispatch(selected.source, profile, () => {}) : undefined,
  )) {
    return;
  }
  const nativeTurn = nativeKey
    ? measureRequestStage("history", () => continuation.prepareNative(nativeIdentity.scope, owner, turn.body.request, nativeIdentity.aliases, nativeFlight.requestId, nativeKey))
    : undefined;
  if (nativeTurn) state.continued = nativeTurn;
  let original = {
    model: selected.model,
    request: nativeTurn?.recovering
      ? { ...turn.body.request, tools: [], toolConfig: { functionCallingConfig: { mode: "NONE" } } }
      : turn.body.request,
  };
  const open = (value, options = {}) => source.client.gemini(value, {
    ...options,
    stream: options.internal === true || stream,
    sourceBodyManaged: true,
    onUpstreamStart: () => bindAndDispatch(selected.source, profile, () => {
      abort.signal.throwIfAborted();
      nativeTurn?.begin?.();
      if (nativeKey) handoff.dispatched();
      counts.custom_generation++;
      abort.setTimeout(upstreamTimeoutMs, "upstream_timeout");
    }),
  });
  state.phase = "privacy";
  state.session = privacy?.prepareSession
    ? await privacy.prepareSession(original, { protocol: "gemini", client: "gemini", signal: abort.signal, onPrivacyWarmCancel })
    : passthroughPrivacySession(original);
  original = null;
  state.phase = "upstream";
  if (nativeKey && !handoff.start(gateway.launch, nativeKey, { ...nativeFlight, turn: nativeTurn?.turn })) {
    throw antigravityReconnectBusy(
      reconnect.find(gateway.launch, nativeKey)?.requestId
      ?? reconnect.predecessor(gateway.launch, nativeFlight)?.requestId,
    );
  }
  const upstream = compacting && compaction
    ? await compaction.run({
      body: state.session.body,
      protocol: "gemini",
      scope: source.profileId("gemini"),
      source: selected.source,
      model: selected.model,
      client: "gemini",
      promptLimit: selected.promptLimit ?? (selected.contextWindow !== undefined ? selected.maxTokens : undefined),
      contextWindow: selected.contextWindow,
      inputLimit: selected.maxTokens,
      outputAllowance: maxOutputTokens,
      native: open,
      summarize: compactionSummarizer(state.session.body, "gemini", (value, options) => open(value, { ...options, internal: true })),
      options: { signal: abort.signal },
      onActivity: () => abort.setTimeout(streamIdleTimeoutMs, "compaction_idle_timeout"),
    })
    : await open(state.session.body, { signal: abort.signal });
  releaseInput();
  markUpstreamHeaders(upstream.status);
  if (!upstream.ok) await cancelSourceResponse(upstream).catch(() => {});
  if (nativeKey) {
    abort.clearTimeout();
    try {
      if (isAntigravitySourceRejection(upstream.status)) nativeTurn?.rejected(upstream.status, rejectionRetryAt(upstream));
      else if (!upstream.ok) nativeTurn?.headersReceived();
      if (!await handoff.deliver(abort.signal, upstream.ok)) {
        if (upstream.ok) nativeTurn?.headersReceived?.({ replyNotDelivered: true });
        throw httpError("The Antigravity reply delivery window ended", 499);
      }
      nativeTurn?.headersReceived?.();
    } catch (error) {
      await cancelSourceResponse(upstream).catch(() => {});
      throw error;
    }
  }
  applicationEvidence?.accept(req, "antigravity", "inference");
  if (!upstream.ok) {
    const { status, headers } = upstream;
    abort.signal.throwIfAborted();
    state.outcome = "failed";
    counts.failed++;
    markResponseErrorOrigin("upstream_http");
    recordTerminal(state.outcome, { origin: "upstream_http" });
    sendUpstreamError(res, { status, headers: upstreamRejectionHeaders(status, headers) }, JSON.stringify({ error: "Gemini generation was refused (HTTP " + status + ")" }), { noRetry: Boolean(nativeTurn?.recoveryCode?.()) });
    try {
      nativeTurn?.rejectionDelivered();
    } catch {
      /* The recorded refusal remains available to a retry. */
    }
    return;
  }
  const events = [];
  let receivedBytes = false;
  const observeBytes = () => {
    if (!receivedBytes) {
      receivedBytes = true;
      markAntigravityProgress("upstream_first_bytes");
    }
  };
  if (nativeTurn) state.recordDeliveryLoss = () => nativeTurn.headersReceived({ replyNotDelivered: true });
  const observe = createGoogleResponseObserver({ streaming: stream, onEvent: value => events.push(value), parseJSON: parseAntigravityJSON });
  const { emit, progress } = createNativeReplyEmitter(runtime, turn, {
    stream, upstream, nativeKey, nativeTurn, boundedTrailer, candidateCount, candidateTerminals,
    observeUnavailable: () => observe.unavailable,
  });
  try {
    if (!upstream.body || stream && !/^text\/event-stream/i.test(upstream.headers.get("content-type") || "")) {
      throw httpError("Expected a Gemini response stream", 502);
    }
    if (stream) {
      const headers = safeUpstreamResponseHeaders(upstream.headers, { contentType: "text/event-stream" });
      res.writeHead(200, headers);
      if (gateway) {
        if (nativeKey) handoff.saveHeaders(200, headers);
        res.flushHeaders();
        markAntigravityProgress("downstream_headers");
        state.keepalive = createSseKeepalive({ res, signal: abort.signal, intervalMs: keepaliveIntervalMs, frame: "\n\n" });
      }
      abort.setTimeout(streamIdleTimeoutMs, "stream_idle_timeout");
      const reader = sourceResponseReader(upstream);
      const stopReading = () => { void cancelSourceReader(reader, abort.signal.reason).catch(() => {}); };
      abort.signal.addEventListener("abort", stopReading, { once: true });
      let trailerTimer, streamObservedEof = false, streamUnavailable = false;
      try {
        abort.signal.throwIfAborted();
        while (true) {
          let next;
          try {
            next = await reader.read();
          } catch (error) {
            if (progress.terminalDelivered) break;
            throw error;
          }
          if (next.done) {
            streamObservedEof = true;
            const observed = observe.finish();
            streamUnavailable = observed.unavailable === true;
            if (streamUnavailable && !progress.terminalDelivered) {
              if (!state.usageEvent) markRequestObservation({ usage_state: "unavailable" });
              throw httpError("Invalid Gemini stream", 502);
            }
            try {
              for (const value of events.splice(0)) await emit(value);
            } finally {
              if (!state.usageEvent) markRequestObservation({ usage_state: streamUnavailable ? "unavailable" : "missing" });
            }
            if (candidateTerminals && !state.outcome) sourceResponseFailed(upstream);
            observeSourceRead(reader, next);
            break;
          }
          observeSourceRead(reader, next);
          if (next.value?.byteLength) observeBytes();
          markUpstreamActivity();
          observe.push(next.value);
          for (const value of events.splice(0)) await emit(value);
          if (progress.terminalDelivered && !trailerTimer) trailerTimer = setTimeout(stopReading, NATIVE_USAGE_TRAILER_MS);
        }
        if (!streamObservedEof && progress.terminalDelivered) {
          const observed = observe.finish();
          streamUnavailable = observed.unavailable === true;
          if (!state.usageEvent) markRequestObservation({ usage_state: streamUnavailable ? "unavailable" : "missing" });
        }
        if (!progress.terminalDelivered) abort.signal.throwIfAborted();
      } finally {
        clearTimeout(trailerTimer);
        abort.signal.removeEventListener("abort", stopReading);
        await cancelSourceReader(reader).catch(() => {});
        releaseSourceReader(reader);
      }
    } else {
      abort.setTimeout(upstreamTimeoutMs, "upstream_timeout");
      let value;
      try {
        value = parseAntigravityJSON(await readBoundedResponseText(upstream, {
          maxBytes: MAX_REPLY,
          signal: abort.signal,
          label: "Gemini response",
          onFirstChunk: observeBytes,
        }));
      } catch (error) {
        if ((error instanceof SyntaxError || error?.code === "ccdx_upstream_response_too_large") && !state.usageEvent) {
          markRequestObservation({ usage_state: "unavailable" });
        }
        throw error;
      }
      const streamError = googleStreamErrorEvent(value);
      if (streamError) {
        const event = googleUsageEvent(value);
        if (event) captureUsage(event);
        if (!state.usageEvent) markRequestObservation({ usage_state: "missing" });
        reportGoogleStreamError(context, upstream, streamError);
        recordTerminal("failed", geminiStreamFailureDetails(streamError, { origin: "upstream_event" }));
        throw createGoogleStreamFailureError(streamError, "Invalid Gemini response");
      }
      if (!geminiPromptBlocked(value) && (!Array.isArray(value?.candidates) || !value.candidates.some(candidate => candidate.finishReason))) {
        if (!state.usageEvent) markRequestObservation({ usage_state: "missing" });
        throw httpError("Invalid Gemini response", 502);
      }
      await emit(value);
    }
    if (candidateTerminals && !state.outcome) throw httpError("Gemini response ended before all candidates finished", 502);
    if (!state.outcome) throw httpError("Gemini response ended without a terminal result", 502);
    if (state.outcome === "completed" && !progress.hasOutput) throw emptyNativeReply();
    if (!progress.terminalDelivered) nativeTurn?.finish();
    if (stream) {
      if (state.commitBinding) await confirmBinding();
      recordTerminal(state.outcome, geminiTerminalDetails(state.finish, { hasToolCalls: progress.hasToolCalls, origin: "upstream_response" }));
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  } catch (error) {
    state.interruptedGatewayStream = Boolean((gateway || compacting || progress.emittedState) && stream && !progress.terminalDelivered);
    if (!progress.terminalDelivered) sourceResponseFailed(upstream);
    await cancelSourceResponse(upstream).catch(() => {});
    markResponseErrorOrigin("upstream_event");
    throw error;
  }
}

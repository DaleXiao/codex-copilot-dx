import { applySelectedRoute, resolveRequestModel } from "./responses-route-preparation.mjs";
import { defaultGithubProvider } from "./providers/github.mjs";
import { observeContextSession } from "./context-metrics.mjs";
import {
  abortErrorStatusCode,
  createRequestAbort,
  isAbortLikeError,
  logRequestFailure,
  MAX_DECODED_BODY_BYTES,
  MAX_UPSTREAM_CHAT_SUCCESS_BODY_BYTES,
  MAX_UPSTREAM_ERROR_BODY_BYTES,
  readJsonBody,
  readBoundedErrorBodyText,
  readBoundedResponseText,
  sendJsonError,
  writeOrDrain,
} from "./http-transport.mjs";
import { normalizeResponsesUpstreamErrorBody, sendResponsesUpstreamError } from "./responses-errors.mjs";
import {
  CODEX_AUTO_REVIEW_MODEL,
  isGeminiModelId,
  modelContextWindowTokens,
  modelMaxPromptImages,
} from "./models.mjs";
import { hasRootCombinatorTool, prepareChatToolSchemaEnvelope } from "./gemini-compat.mjs";
import { chatToResponses, forwardToChat, invalidChatResponsesResponse, omitOptionalHostedSearch, responsesBodyUsesCustomTools } from "./responses-bridge.mjs";
import { prepareResponsesChatPayload } from "./responses-chat-payload.mjs";
import { prepareResponsesCompactionRequest } from "./responses-compaction.mjs";
import { clearResponsesToolOutputPartsCache } from "./responses-content.mjs";
import { adaptivePayloadTargetBytes } from "./responses-image-pressure.mjs";
import { proxyCopilotResponses } from "./responses-proxy.mjs";
import { ccuiResponseOutcome } from "./ccui/protocol.mjs";
import { requestApplication } from "./request-application.mjs";
import { withCodexVisualizeRule } from "./responses-visualize.mjs";
import { resolveReasoningIncludedScope } from "./reasoning-included.mjs";
import { acquireResponseHistorySnapshot } from "./response-history.mjs";
import {
  dropMaterializedResponseHistory,
  enforcePreparedResponsesImageLimit,
  prepareResponsesRequest,
  rememberResponseHistory,
  responseHistoryPressureRootId,
  setResponseHistoryPressureRoot,
} from "./responses-request.mjs";
import { status } from "./status.mjs";
import { codexRawBodyLimitPreference } from "./user-settings.mjs";
import { currentRequestContext, observeRequestedModel, requestPurpose } from "./request-context.mjs";
import { endStreamWithError } from "./stream-errors.mjs";
import { createSseKeepalive } from "./sse-keepalive.mjs";
import { safeUpstreamResponseHeaders } from "./upstream-headers.mjs";
import { recordResponsesUsage } from "./usage-store.mjs";
import { compactionScope, resolveGatewayCompactionItem, protectNativeCompactionResult, COMPACTION_USAGE_RECORDED } from "./context-compaction-seal.mjs";
import { catalogCapabilities, compactionWindowLimits } from "./model-capabilities.mjs";
import {
  markResponseErrorOrigin,
  markResponseModel,
  markRequestObservation,
  markResponseTerminal,
  markStreamFailure,
  markToolActivity,
  markUpstreamHeaders,
  measureRequestStage,
  measureRequestStageAsync,
} from "./stream-performance.mjs";

function gatewayCompactionContext(options, provider, res) {
  let key, inherited, wrappedNative;
  const loadKey = () => key ||= options.compactionKey?.();
  const scope = compactionScope(provider, "codex", "responses");
  return {
    scope, key: loadKey,
    resolve: item => resolveGatewayCompactionItem(item, { scope, key: loadKey, onMappings(entries) {
      inherited ||= new Map();for (const entry of entries) inherited.set(...entry);
    } }),
    async importMappings() { if (inherited?.size) {
      if (!options.privacy?.importResponseMappings) throw Object.assign(new Error("Private compression mappings cannot be restored by this gateway."), { code: "ccdx_compaction_privacy_unavailable", statusCode: 409 });
      await options.privacy.importResponseMappings(res, [...inherited]);inherited = null;
    } },
    protect(value) {
      if (wrappedNative) {
        if (!value.output?.some(item => item?.encrypted_content === wrappedNative.original)) return value;
        return { ...value, output: value.output.map(item => item?.encrypted_content === wrappedNative.original ? { ...item, encrypted_content: wrappedNative.sealed } : item) };
      }
      const next = protectNativeCompactionResult(value, { scope, key: loadKey, mappings: () => options.privacy?.responseMappings?.(res) || [] });
      if (next !== value) { const index = next.output.findIndex((item, index) => item !== value.output[index]);wrappedNative = { original: value.output[index].encrypted_content, sealed: next.output[index].encrypted_content }; }
      return next;
    },
    restoreText: text => options.privacy?.restoreResponse(res, { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] })?.output[0].content[0].text || text,
  };
}

function adaptiveResponsesCompaction(options, state) {
  return async (value, callOptions) => {
    const raw = state.modelRegistry?.models, entries = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
    const entry = entries.find(model => model.id === value.model), limits = entry?.protocol_capabilities?.responses?.values || entry?.capability?.values || catalogCapabilities(entry || {});
    const endpoints = state.getCachedModelEndpoints?.(value.model), carriesResponses = !Array.isArray(endpoints) || !endpoints.length || endpoints.some(path => ["/responses", "/v1/responses"].includes(path));
    let summarize;
    const result = await options.compaction.run({ body: value, protocol: "responses", scope: state.context.scope, key: state.context.key, source: state.provider.id, client: "codex",
      nativeKind: state.kind, ...compactionWindowLimits(limits), outputAllowance: value.max_output_tokens || 0,
      native: !carriesResponses && (state.kind === "inline" || state.provider.configuredModels === true) ? undefined : state.native, options: callOptions,
      async summarize(text, summaryOptions) {
        if (!summarize) {
          const { compactionSummarizer } = await import("./context-compaction-wire.mjs");
          const route = state.provider.route({ model: value.model, input: [], reasoning: value.reasoning }, { requestedModel: value.model, upstreamModel: value.model, forceResponses: state.forceResponses,
            surface: "responses", getCachedModelEndpoints: state.getCachedModelEndpoints });
          const chat = route.protocol === "openai-chat-completions", template = chat ? { model: value.model, max_completion_tokens: value.max_output_tokens, reasoning_effort: value.reasoning?.effort, service_tier: value.service_tier } : value;
          summarize = compactionSummarizer(template, chat ? "chat" : "responses", chat ? state.chat : state.responses);
        }
        return summarize(text, summaryOptions);
      }, restoreText: state.context.restoreText, onActivity: state.onActivity });
    if (result[COMPACTION_USAGE_RECORDED]) state.prepared.compactionUsageRecorded = true;return result;
  };
}

const VISUAL_TIMEOUT_REASONS = new Set(["responses_prepare_timeout", "stream_handshake_timeout", "upstream_timeout"]);
const COMPACT_TIMEOUT_REASONS = new Set(["responses_prepare_timeout", "upstream_timeout"]);
const MAX_CHAT_413_RECOVERY_ATTEMPTS = 2;

function statelessSessionPressureRoot(req, body) {
  const candidates = [
    req?.headers?.session_id,
    req?.headers?.["session-id"],
    req?.headers?.["x-conversation-id"],
    body?.prompt_cache_key,
    body?.metadata?.session_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed && trimmed.length <= 256) return `session:${trimmed}`;
  }
  return null;
}

// Explicit session credentials only: request cache grouping keys (prompt_cache_key)
// are shared across conversations for caching and must never authorize CCUI continuation.
function ccuiContinuationSession(req, body) {
  const candidates = [
    req?.headers?.session_id,
    req?.headers?.["session-id"],
    req?.headers?.["x-conversation-id"],
    body?.metadata?.session_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed && trimmed.length <= 256 && !/[\u0000-\u001f\u007f]/.test(trimmed)) return `session:${trimmed}`;
  }
  return null;
}

function formatVisualTimeoutError(error, surfaceLabel) {
  error.statusCode = 504;
  error.jsonBody = {
    error: {
      message: `${surfaceLabel} timed out while processing a large visual history. Retry the request; ccdx will keep fewer earlier images automatically. Restart is not required.`,
      type: "timeout_error",
      code: "ccdx_visual_history_timeout",
      retryable: true,
    },
  };
  return error;
}

function resolveActiveProvider(options, parsed, req) {
  const baseProvider = options.provider || defaultGithubProvider;
  const selectedProvider = options.resolveProvider?.(parsed, req);
  if (selectedProvider) {
    return {
      provider: selectedProvider,
      modelRegistry: selectedProvider.registry,
      responsesFn: selectedProvider.client.responses,
      responsesCompactFn: selectedProvider.client.responsesCompact,
      chatCompletionsFn: selectedProvider.client.chatCompletions,
      getCachedModelEndpointsFn: selectedProvider.client.getCachedModelEndpoints,
      autoReviewModelResolver: () => {
        const preference = options.providerPreference?.(selectedProvider.id);
        if (!preference || typeof preference === "string") return preference;
        if (Object.hasOwn(preference, "model") || Object.hasOwn(preference, "reasoningEffort")) return preference;
        return {
          model: preference.auto_review_model,
          reasoningEffort: preference.auto_review_effort === undefined
            ? (Object.hasOwn(selectedProvider, "defaultReviewEffort") ? selectedProvider.defaultReviewEffort : "low")
            : preference.auto_review_effort,
        };
      },
      openAIModelEnv: selectedProvider.id !== "github"
        ? { ...options.openAIModelEnv, CCDX_AUTO_REVIEW_MODEL: "" }
        : options.openAIModelEnv,
    };
  }
  return {
    provider: baseProvider,
    modelRegistry: options.modelRegistry,
    responsesFn: options.responsesFn,
    responsesCompactFn: options.responsesCompactFn,
    chatCompletionsFn: options.chatCompletionsFn,
    getCachedModelEndpointsFn: options.getCachedModelEndpointsFn || baseProvider.client.getCachedModelEndpoints,
    autoReviewModelResolver: options.autoReviewModelResolver,
    openAIModelEnv: options.openAIModelEnv,
  };
}

function clearPreparedPayloadCaches(prepared, finalContext) {
  clearResponsesToolOutputPartsCache(prepared?.body?.input);
  clearResponsesToolOutputPartsCache(prepared?.historyInputItems);
  if (finalContext && finalContext !== prepared) {
    clearResponsesToolOutputPartsCache(finalContext.body?.input);
    clearResponsesToolOutputPartsCache(finalContext.historyInputItems);
  }
}

async function prepareResponsesWithHistory(parsed, {
  abort,
  assertPrepareActive,
  compactionContext,
  releaseRequest,
  setHistorySnapshot,
}) {
  let historySnapshot = null;
  if (parsed.previous_response_id !== undefined && parsed.previous_response_id !== null) {
    historySnapshot = measureRequestStage("history", () => acquireResponseHistorySnapshot(parsed.previous_response_id, {
      assertActive: assertPrepareActive,
      signal: abort.signal,
    }));
    setHistorySnapshot(historySnapshot);
    if (historySnapshot.bytes > 0) {
      await measureRequestStageAsync("admission", () => releaseRequest.reserveResponseHistory?.(historySnapshot.bytes, { signal: abort.signal }));
    }
    assertPrepareActive();
  }
  const prepared = measureRequestStage("history", () => prepareResponsesRequest(parsed, {
    assertActive: assertPrepareActive,
    copilotBoundary: false,
    historySnapshot,
    mutate: true,
    resolveCompaction: compactionContext?.resolve,
  }));
  await compactionContext?.importMappings();
  return prepared;
}

function selectNormalizedModel(prepared, active, model) {
  const resolvedModel = resolveRequestModel(model, active.openAIModelEnv, active.autoReviewModelResolver);
  const { requestedModel } = resolvedModel;
  const { upstreamModel, forceResponses } = active.provider.selectModel(prepared.body, resolvedModel, active.modelRegistry?.models);
  if (requestedModel === CODEX_AUTO_REVIEW_MODEL) {
    delete prepared.body.service_tier;
    if (resolvedModel.reasoningEffort || active.provider.defaultReviewEffort !== null && prepared.body.reasoning?.effort === undefined) {
      prepared.body.reasoning = { ...prepared.body.reasoning, effort: resolvedModel.reasoningEffort || "low" };
    }
  }
  if (upstreamModel !== requestedModel) prepared.body.model = upstreamModel;
  const upstreamLog = upstreamModel === requestedModel ? "" : ` upstream_model=${upstreamModel}`;
  return { requestedModel, upstreamModel, forceResponses, upstreamLog };
}

function createResponsesLifecycle(req, res, now) {
  const abort = createRequestAbort(req, res);
  let historySnapshot = null;
  let activeDeadline = Number.POSITIVE_INFINITY;
  let activeTimeoutReason = "responses_prepare_timeout";
  const assertPrepareActive = () => {
    if (abort.signal.aborted) throw abort.signal.reason;
    if (now() < activeDeadline) return;
    abort.abort(activeTimeoutReason);
    throw abort.signal.reason;
  };
  return {
    abort,
    assertPrepareActive,
    setDeadline(ms, reason) {
      activeTimeoutReason = reason;
      activeDeadline = now() + ms;
      abort.setTimeout(ms, reason);
    },
    clearDeadline() {
      activeDeadline = Number.POSITIVE_INFINITY;
    },
    setHistorySnapshot(snapshot) {
      historySnapshot = snapshot;
    },
    releaseHistorySnapshot() {
      historySnapshot?.release();
      historySnapshot = null;
    },
  };
}

function markCompactionPurpose(req) {
  const context = currentRequestContext();
  if (context) {
    context.purpose = requestPurpose(req.headers["x-ccdx-purpose"], "compaction");
    context.streamPerformance?.setPurpose(context.purpose);
  }
  markRequestObservation({ compaction: 1 });
}

function logVisualHistoryAdaptation(prefix, mode, result) {
  if (!result?.adapted) return;
  console.warn(status("warn", `${prefix} visual history mode=${mode} historical_images=${result.initialHistoricalImages}->${result.historicalImages} omitted=${result.imagesOmitted} bytes=${result.initialBodyBytes}->${result.bodyBytes}`));
}

async function prepareIncomingResponsesRequest(req, res, options, lifecycle, { compaction = false, onReleaseRequest }) {
  const { abort, assertPrepareActive } = lifecycle;
  const releaseRequest = await measureRequestStageAsync("admission", () => options.acquireRequest(req, { signal: abort.signal, streamingBody: true }));
  onReleaseRequest(releaseRequest);
  abort.setTimeout(options.requestBodyTimeoutMs, "request_body_timeout");
  const codexRawBodyLimit = codexRawBodyLimitPreference(options.responsesPayloadOptions).bytes;
  let parsed = await measureRequestStageAsync("body", () => readJsonBody(req, {
    admission: releaseRequest,
    maxCompressedBodyBytes: codexRawBodyLimit,
    signal: abort.signal,
  }));
  if (compaction) markCompactionPurpose(req);
  observeRequestedModel(parsed);
  markRequestObservation({ max_output_tokens_requested: parsed?.max_output_tokens });
  const active = resolveActiveProvider(options, parsed, req);
  const { provider } = active;
  const validation = options.validateConversation?.(parsed, req.headers, provider, abort.signal);
  if (validation?.then) await validation;
  observeContextSession(parsed, req.headers, provider);
  const compactionContext = options.compaction ? gatewayCompactionContext(options, provider, res) : null;
  const parsedModel = parsed.model || "unknown";
  lifecycle.setDeadline(options.upstreamTimeoutMs, "responses_prepare_timeout");
  const prepared = await prepareResponsesWithHistory(parsed, {
    abort,
    assertPrepareActive,
    compactionContext,
    releaseRequest,
    setHistorySnapshot: lifecycle.setHistorySnapshot,
  });
  const statelessSessionRoot = !prepared.historyRootId ? statelessSessionPressureRoot(req, prepared.body) : null;
  parsed = null;
  return { active, compactionContext, parsedModel, prepared, releaseRequest, statelessSessionRoot };
}

function wrapCompactionAndPrivacy(options, res, lifecycle, active, prepared, compactionContext, {
  compactKind, forceResponses, idleTimeoutMs, primaryFn, wrapChat = false,
}) {
  let chatFn = active.chatCompletionsFn;
  if (compactKind) {
    primaryFn = adaptiveResponsesCompaction(options, {
      provider: active.provider, modelRegistry: active.modelRegistry, prepared, context: compactionContext,
      kind: compactKind, native: primaryFn, responses: active.responsesFn, chat: chatFn, forceResponses,
      getCachedModelEndpoints: active.getCachedModelEndpointsFn,
      onActivity() { lifecycle.clearDeadline(); lifecycle.abort.setTimeout(idleTimeoutMs, "compaction_idle_timeout"); },
    });
    prepared.protectCompactionResult = compactionContext.protect;
  }
  if (options.privacy) {
    prepared.privacyRestore = value => options.privacy.restoreResponse(res, value);
    primaryFn = options.privacy.wrap(primaryFn, { res, protocol: "responses", client: "codex" });
    if (wrapChat) chatFn = options.privacy.wrap(chatFn, { res, protocol: "chat", client: "codex" });
  }
  return { primaryFn, chatFn };
}

function reportResponsesFailure(res, abort, error, applyAdaptiveTimeout, label = "Responses") {
  const responseError = applyAdaptiveTimeout(error);
  markResponseErrorOrigin(responseError?.origin === "privacy" ? "privacy" : responseError?.statusCode >= 400 && responseError.statusCode < 500
    ? "client_validation" : "transport");
  logRequestFailure(label, responseError, abort);
  sendJsonError(res, responseError, 502);
}

function responsesRouteScope({ provider, routePlan, upstreamModel, protocol }) {
  const resolvedProtocol = protocol || (routePlan?.protocol === "openai-chat-completions" ? "chat" : "responses");
  const providerId = typeof provider?.id === "string" && provider.id ? provider.id : "unknown";
  const deploymentProfile = (typeof routePlan?.profile === "string" && routePlan.profile)
    || (typeof provider?.profileId === "function" && provider.profileId(resolvedProtocol))
    || "";
  return JSON.stringify([resolvedProtocol, providerId, deploymentProfile, upstreamModel || ""]);
}

function routeScopedPressureRoot({ provider, routePlan, upstreamModel, rootId, protocol }) {
  if (!rootId) return null;
  return `${responsesRouteScope({ provider, routePlan, upstreamModel, protocol })}\0${rootId}`;
}

function chatPayloadCeilingKey({ provider, routePlan, upstreamModel, pressureRootId }) {
  const routeScope = responsesRouteScope({ provider, routePlan, upstreamModel, protocol: "chat" });
  return pressureRootId ? `${routeScope}\0${pressureRootId}` : `route:${routeScope}`;
}

async function handleResponsesChatRoute(res, options, ctx) {
  const {
    lifecycle: { abort, assertPrepareActive }, active: { provider, modelRegistry },
    prepared, routePlan, upstreamModel, streaming, chatCompletionsFn, pressureRootBaseId, ccuiProjection, ccuiObserveResponse,
    startUpstreamTimeout, releaseUpstreamPayload, applyAdaptiveTimeout, markAdaptiveHttpTimeout,
  } = ctx;
  const { imagePressure, keepaliveIntervalMs, responsesPayloadOptions, streamIdleTimeoutMs } = options;
  let ccui = ccuiProjection?.() || null;
  try {
  const chatModel = (Array.isArray(modelRegistry?.models) ? modelRegistry.models : modelRegistry?.models?.data)
    ?.find(model => model?.id === upstreamModel);
  const rawSupport = chatModel?.capabilities?.supports;
  const chatAudio = provider.id !== "github"
    && (chatModel?.protocol_capabilities?.chat?.values?.input_modalities
      || chatModel?.capability?.values?.input_modalities)?.includes("audio") === true;
  const chatSupport = chatAudio ? { ...rawSupport, audio: true }
    : rawSupport?.audio ? { ...rawSupport, audio: false } : rawSupport;
  const geminiTools = provider.id === "github" && isGeminiModelId(upstreamModel);
  let chatBody = geminiTools ? omitOptionalHostedSearch(prepared.body) : prepared.body;
  let carbonBridge = null, carbonStream = null;
  if (geminiTools && responsesBodyUsesCustomTools(chatBody)) {
    const { prepareCarbonToolBridge, createCarbonStreamAdapter } = await import("./carbon-tool-bridge.mjs");
    carbonBridge = prepareCarbonToolBridge(chatBody, prepared.currentInputStart);
    if (streaming) carbonStream = createCarbonStreamAdapter(carbonBridge);
  }
  const usedCarbonBridge = Boolean(carbonBridge);
  let chatContext = carbonBridge
    ? { ...prepared, body: carbonBridge.body, currentInputStart: carbonBridge.currentInputStart }
    : chatBody === prepared.body ? prepared : { ...prepared, body: chatBody };
  if (carbonBridge && Object.hasOwn(carbonBridge, "body")) carbonBridge.body = null;
  chatBody = undefined;
  if (hasRootCombinatorTool(chatContext.body)) {
    const enveloped = prepareChatToolSchemaEnvelope(chatContext.body, carbonBridge, carbonStream);
    if (enveloped) {
      chatContext = { ...chatContext, body: enveloped.body };
      carbonBridge = enveloped.bridge;
      if (streaming) carbonStream = enveloped.streamAdapter;
    }
  }
  if (geminiTools || usedCarbonBridge) {
    const { normalizeCarbonToolSchemas } = await import("./carbon-tool-schema.mjs");
    chatContext = { ...chatContext, body: normalizeCarbonToolSchemas(chatContext.body) };
  }
  const ceilingRootId = pressureRootBaseId || responseHistoryPressureRootId(prepared);
  const payloadCeilingKey = chatPayloadCeilingKey({ provider, routePlan, upstreamModel, pressureRootId: ceilingRootId });
  const learnedCeiling = imagePressure?.payloadCeiling?.(payloadCeilingKey) || null;
  let prepareChatAttempt = ({ adaptiveTargetBytes, skipBaseOptimization = false } = {}) => prepareResponsesChatPayload(chatContext, {
    adaptiveTargetBytes,
    assertActive: assertPrepareActive,
    onHistoryMutate: (snapshotInput) => {
      if (prepared.historyInputItems === prepared.body?.input || prepared.historyInputItems === chatContext.body?.input) {
        prepared.historyInputItems = snapshotInput;
      }
    },
    payloadOptions: responsesPayloadOptions,
    skipBaseOptimization,
    useSavedLimit: provider.id === "github",
    reasoningEfforts: chatSupport?.reasoning_effort,
    cacheSupport: chatSupport,
    flattenSystemText: provider.id === "github",
    signal: abort.signal,
    stream: streaming,
  });
  let payload = await prepareChatAttempt({ adaptiveTargetBytes: learnedCeiling });
  if (learnedCeiling && payload.adapted) {
    imagePressure?.recordPayloadAdaptation?.({ imagesOmitted: payload.imagesOmitted });
  }
  let { chatReq, bodyText } = payload;
  const releaseChatPayload = () => {
    payload = undefined;
    chatReq = undefined;
    bodyText = undefined;
    chatContext = undefined;
    prepareChatAttempt = undefined;
    if (streaming) carbonBridge = null;
    releaseUpstreamPayload();
    if (prepared) {
      prepared.body = null;
      prepared.historyRouteMetadata = null;
      if (Array.isArray(prepared.historyInputItems)) prepared.inputItems = null;
    }
  };
  const openChatUpstream = async () => {
    let lastRejectedBytes = 0;
    let totalRecoveredImagesOmitted = 0;
    for (let attempt = 0; ; attempt += 1) {
      const canRetry413 = attempt < MAX_CHAT_413_RECOVERY_ATTEMPTS && payload.hasInlineImage;
      startUpstreamTimeout();
      const upstream = await chatCompletionsFn(chatReq, {
        sourceBodyManaged: true,
        signal: abort.signal,
        bodyText,
        onUpstreamStart: startUpstreamTimeout,
      });
      if (upstream.status === 413 && canRetry413 && !abort.signal.aborted) {
        const rejectedBytes = payload.bodyBytes;
        const rejectedErrorText = await readBoundedErrorBodyText(upstream, {
          maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES,
          label: "Copilot Chat error body",
          signal: abort.signal,
        });
        if (normalizeResponsesUpstreamErrorBody(413, rejectedErrorText)) {
          markUpstreamHeaders(upstream.status);
          return { upstream, errorText: rejectedErrorText, chatReq };
        }
        const nextTargetBytes = adaptivePayloadTargetBytes(rejectedBytes, attempt);
        ctx.lifecycle.setDeadline(options.upstreamTimeoutMs, "responses_prepare_timeout");
        const candidate = await prepareChatAttempt({
          adaptiveTargetBytes: nextTargetBytes,
          skipBaseOptimization: true,
        });
        if (candidate.bodyBytes < rejectedBytes) {
          console.warn(status("warn", `responses chat upstream 413 at ${rejectedBytes}b; retrying with ${candidate.bodyBytes}b target=${nextTargetBytes}b attempt=${attempt + 1}/${MAX_CHAT_413_RECOVERY_ATTEMPTS}`));
          lastRejectedBytes = rejectedBytes;
          totalRecoveredImagesOmitted += candidate.imagesOmitted;
          payload = candidate;
          chatReq = candidate.chatReq;
          bodyText = candidate.bodyText;
          continue;
        }
        markUpstreamHeaders(upstream.status);
        imagePressure?.recordPayloadTooLarge?.(payloadCeilingKey, { rejectedBytes, rootId: ceilingRootId });
        return { upstream, errorText: rejectedErrorText, chatReq };
      }
      markUpstreamHeaders(upstream.status);
      if (upstream.ok && lastRejectedBytes > 0) {
        imagePressure?.recordPayloadTooLarge?.(payloadCeilingKey, {
          rejectedBytes: lastRejectedBytes,
          succeededBytes: payload.bodyBytes,
          imagesOmitted: totalRecoveredImagesOmitted,
          rootId: ceilingRootId,
        });
      } else if (upstream.status === 413 && payload.hasInlineImage && !abort.signal.aborted) {
        const rejectedErrorText = await readBoundedErrorBodyText(upstream, {
          maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES,
          label: "Copilot Chat error body",
          signal: abort.signal,
        });
        if (!normalizeResponsesUpstreamErrorBody(413, rejectedErrorText)) {
          imagePressure?.recordPayloadTooLarge?.(payloadCeilingKey, { rejectedBytes: payload.bodyBytes, rootId: ceilingRootId });
        }
        return { upstream, errorText: rejectedErrorText, chatReq };
      }
      return { upstream, errorText: undefined, chatReq };
    }
  };
  if (streaming) {
    let streamResponseHeaders = null;
    const streamMetadata = { response: {}, model: upstreamModel, sequenceNumber: 0 };
    const keepalive = createSseKeepalive({ res, signal: abort.signal, intervalMs: keepaliveIntervalMs });
    const onStreamError = async (statusCode, errMsg, error, upstreamResponse) => {
      if (!res.headersSent) {
        if (upstreamResponse) {
          markResponseErrorOrigin("upstream_http");
          markAdaptiveHttpTimeout(upstreamResponse.status);
          sendResponsesUpstreamError(res, upstreamResponse, errMsg, {
            stream: true,
            model: upstreamModel,
          });
          return;
        }
        const responseError = applyAdaptiveTimeout(error || Object.assign(new Error(errMsg), { statusCode }));
        const origin = ["privacy", "source_admission", "upstream_http", "upstream_event"].includes(responseError?.origin)
          ? responseError.origin : "transport";
        markResponseErrorOrigin(origin);
        logRequestFailure("Responses", responseError, abort);
        sendJsonError(res, responseError, responseError?.statusCode || statusCode || 500);
        return;
      }
      if (geminiTools && error?.code === "ccdx_carbon_invalid_tool_call") {
        const incomplete = { type: "response.incomplete", sequence_number: streamMetadata.sequenceNumber,
          response: { ...streamMetadata.response, object: "response", status: "incomplete", previous_response_id: prepared.historyParentId ?? null, output: [], incomplete_details: { reason: "invalid_tool_call" } } };
        await writeOrDrain(res, `event: response.incomplete\ndata: ${JSON.stringify(incomplete)}\n\n`, { signal: AbortSignal.timeout(1000) }).catch(() => false);
        markResponseTerminal("incomplete", { model: upstreamModel, origin: "carbon_tool_validation", reason: "invalid_tool_call" });
        if (!res.destroyed && !res.writableEnded) res.end();
        return;
      }
      await endStreamWithError(res, error || new Error(errMsg), abort, streamMetadata);
    };
    let successful = false;
    let completedResponse = null;
    try {
      let opened;
      try {
        opened = await openChatUpstream();
      } catch (error) {
        releaseChatPayload();
        const origin = ["privacy", "source_admission", "upstream_http", "upstream_event"].includes(error?.origin)
          ? error.origin : "transport";
        markResponseErrorOrigin(origin);
        markStreamFailure();
        const statusCode = isAbortLikeError(error) ? abortErrorStatusCode(abort?.reason) : (error?.statusCode || 502);
        await onStreamError(statusCode, error?.message || "Upstream request failed", error);
        return;
      }
      ccui ||= ccuiProjection?.() || null;
      let { upstream, errorText, chatReq: openedChatReq } = opened;
      opened = undefined;
      // Pass only stream metadata into forwardToChat when the upstream Response is
      // already open so V8 does not pin chatReq.messages / schemas in its async frame.
      const streamChatReq = upstream ? {
        model: openedChatReq.model,
        ...(Array.isArray(openedChatReq.tools)
          ? { tools: openedChatReq.tools.map((tool) => tool?.function?.name ? { function: { name: tool.function.name } } : null).filter(Boolean) }
          : {}),
        ...(openedChatReq.tool_choice !== undefined ? { tool_choice: openedChatReq.tool_choice } : {}),
        stream: true,
        ...(openedChatReq.stream_options ? { stream_options: openedChatReq.stream_options } : {}),
      } : openedChatReq;
      openedChatReq = undefined;
      if (upstream) releaseChatPayload();
      const forwarding = forwardToChat(streamChatReq, async (event, data) => {
        if (!res.headersSent) res.writeHead(200, { ...streamResponseHeaders, "Cache-Control": "no-cache", Connection: "keep-alive" });
        keepalive.activity();
        let wireData = { type: event, sequence_number: streamMetadata.sequenceNumber, ...data };
        if (ccui) {
          const prepended = [];
          const visible = ccui.event(event, wireData, delta => { prepended.push(delta); });
          for (const delta of prepended) {
            const extra = { ...delta, sequence_number: streamMetadata.sequenceNumber++ };
            if (!await writeOrDrain(res, `event: ${extra.type}\ndata: ${JSON.stringify(extra)}\n\n`, { signal: abort.signal })) return false;
          }
          if (!visible) return true;
          wireData = { ...visible, sequence_number: streamMetadata.sequenceNumber };
        }
        if (event === "response.completed" && wireData.response?.status === "completed") {
          ccuiObserveResponse?.(prepared.privacyRestore?.(wireData.response) || wireData.response);
        }
        if (!await writeOrDrain(res, `event: ${event}\ndata: ${JSON.stringify(wireData)}\n\n`, { signal: abort.signal })) return false;
        if (wireData.response && typeof wireData.response === "object") {
          for (const key of ["id", "created_at", "model"]) if (wireData.response[key] !== undefined) streamMetadata.response[key] = wireData.response[key];
        }
        streamMetadata.sequenceNumber = Number.isSafeInteger(wireData.sequence_number) && wireData.sequence_number >= streamMetadata.sequenceNumber
          ? wireData.sequence_number + 1 : streamMetadata.sequenceNumber + 1;
        if (event === "response.completed" || event === "response.incomplete") {
          if (event === "response.completed") {
            completedResponse = wireData.response;
            rememberResponseHistory(prepared, prepared.privacyRestore?.(wireData.response) || wireData.response);
          }
          recordResponsesUsage({ surface: prepared.surface, mode: "stream", model: upstreamModel, response: wireData.response, event: wireData });
        }
        return true;
      }, () => { if (!res.writableEnded) res.end(); }, onStreamError, {
        signal: abort.signal, abort, onUpstreamStart: startUpstreamTimeout, streamIdleTimeoutMs,
        chatCompletionsFn, releaseRequest: releaseChatPayload, bodyText,
        upstreamResponse: upstream, upstreamErrorText: errorText,
        previousResponseId: prepared.historyParentId ?? null,
        ...(carbonStream ? { toolAdapter: carbonStream } : {}),
        onUpstreamResponse: (upstreamResponse) => {
          streamResponseHeaders = safeUpstreamResponseHeaders(upstreamResponse.headers, { contentType: "text/event-stream" });
        },
      });
      upstream = undefined;
      errorText = undefined;
      successful = await forwarding;
    } finally {
      if (ccui) {
        const outcome = ccuiResponseOutcome(completedResponse);
        ccui.finish(outcome.status, outcome.continuation);
        ccui = null;
      }
      keepalive.stop();
    }
    if (successful) imagePressure?.markSuccess?.(responseHistoryPressureRootId(prepared));
    return;
  }

  let opened = await openChatUpstream();
  const { upstream, errorText } = opened;
  const toolChoice = opened.chatReq.tool_choice;
  opened = undefined;
  releaseChatPayload();
  const data = errorText ?? (upstream.ok
    ? await readBoundedResponseText(upstream, { maxBytes: MAX_UPSTREAM_CHAT_SUCCESS_BODY_BYTES, label: "Copilot Chat success body", signal: abort.signal })
    : await readBoundedErrorBodyText(upstream, { maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES, label: "Copilot Chat error body", signal: abort.signal }));
  if (!upstream.ok) {
    markResponseErrorOrigin("upstream_http");
    markAdaptiveHttpTimeout(upstream.status);
    sendResponsesUpstreamError(res, upstream, data);
    return;
  }
  let parsedChat;
  try { parsedChat = JSON.parse(data); } catch { throw invalidChatResponsesResponse("Upstream Chat returned invalid JSON"); }
  if (!parsedChat || typeof parsedChat !== "object" || Array.isArray(parsedChat)) {
    throw invalidChatResponsesResponse("Upstream Chat returned an invalid JSON payload");
  }
  let response = chatToResponses(parsedChat, upstreamModel, {
    toolChoice,
    previousResponseId: prepared.historyParentId ?? null,
    ...(carbonBridge ? { toolAdapter: carbonBridge } : {}),
  });
  ccui ||= ccuiProjection?.() || null;
  if (ccui) {
    const applyCcuiUpdates = response.status === "completed" || response.status === "incomplete";
    response = ccui.response(response, applyCcuiUpdates);
    const outcome = applyCcuiUpdates
      ? ccuiResponseOutcome(response)
      : { status: "interrupted", continuation: null };
    ccui.finish(outcome.status, outcome.continuation);
    ccui = null;
  }
  markToolActivity(response);
  markResponseTerminal(response.status, { model: response.model || upstreamModel, origin: "chat_completion", reason: response.incomplete_details?.reason });
  const restoredResponse = prepared.privacyRestore?.(response) || response;
  if (restoredResponse?.status === "completed") ccuiObserveResponse?.(restoredResponse);
  rememberResponseHistory(prepared, restoredResponse);
  if (response.status === "completed") imagePressure?.markSuccess?.(responseHistoryPressureRootId(prepared));
  recordResponsesUsage({ surface: prepared.surface, mode: "json", model: upstreamModel, response, event: response });
  res.writeHead(200, safeUpstreamResponseHeaders(upstream.headers, { contentType: "application/json" }));
  res.end(JSON.stringify(response));
  } finally {
    if (ccui) {
      ccui.finish("interrupted");
      ccui = null;
    }
  }
}

export function createResponsesHandler(options) {
  const { acquireRequest, imagePressure, keepaliveIntervalMs, responseFailures, streamHandshakeTimeoutMs, streamIdleTimeoutMs, upstreamTimeoutMs } = options;
  const now = options.now || Date.now;

  return async function handleResponses(req, res) {
    const lifecycle = createResponsesLifecycle(req, res, now);
    const { abort, assertPrepareActive, releaseHistorySnapshot } = lifecycle;
    let releaseRequest = () => {};
    let prepared = null;
    let requestStreaming = false;
    let statelessSessionRoot = null;
    let imagePressureResult = null;
    let upstreamPayloadReleased = false;
    const pressureRootBaseId = () => statelessSessionRoot || prepared?.historyRootId || null;
    const startUpstreamTimeout = () => {
      assertPrepareActive();
      const streaming = requestStreaming || prepared?.body?.stream === true;
      lifecycle.setDeadline(streaming ? streamHandshakeTimeoutMs : upstreamTimeoutMs, streaming ? "stream_handshake_timeout" : "upstream_timeout");
    };
    const startStream = () => {
      assertPrepareActive();
      // Headers completed this phase. Stream liveness is now governed by its
      // idle timer, not the original handshake deadline.
      lifecycle.clearDeadline();
    };
    const acquireRetryPreparation = async (reqContext) => {
      assertPrepareActive();
      lifecycle.setDeadline(upstreamTimeoutMs, "responses_prepare_timeout");
      let releaseRetryRequest = () => {}, retrySnapshot = null;
      const release = () => { retrySnapshot?.release(); releaseRetryRequest(); };
      try {
        releaseRetryRequest = await measureRequestStageAsync("admission", () => acquireRequest(req, { signal: abort.signal }));
        assertPrepareActive();
        if (reqContext.historyParentId) {
          retrySnapshot = measureRequestStage("history", () => acquireResponseHistorySnapshot(reqContext.historyParentId, { assertActive: assertPrepareActive, signal: abort.signal }));
          if (retrySnapshot.bytes > 0) {
            await measureRequestStageAsync("admission", () => releaseRetryRequest.reserveResponseHistory?.(retrySnapshot.bytes, { signal: abort.signal }));
          }
        }
        assertPrepareActive();
        return { historySnapshot: retrySnapshot, reserveHistory: releaseRetryRequest.reserveResponseHistory, release };
      } catch (error) { release(); throw error; }
    };
    const applyAdaptiveTimeout = (error) => {
      if (error.sourceQueue || !VISUAL_TIMEOUT_REASONS.has(abort.reason)) return error;
      const activated = imagePressure?.markTimeout?.(responseHistoryPressureRootId(prepared), {
        eligible: imagePressureResult?.pressureEligible === true,
        rootId: pressureRootBaseId(),
      });
      return activated ? formatVisualTimeoutError(error, "Responses") : error;
    };
    const markAdaptiveHttpTimeout = (statusCode) => statusCode === 408
      && (imagePressure?.markTimeout?.(responseHistoryPressureRootId(prepared), {
        eligible: imagePressureResult?.pressureEligible === true,
        rootId: pressureRootBaseId(),
      }) || false);
    const releaseUpstreamPayload = (finalContext) => {
      if (upstreamPayloadReleased) return;
      upstreamPayloadReleased = true;
      if (finalContext?.historyParentId === null) releaseHistorySnapshot();
      clearPreparedPayloadCaches(prepared, finalContext);
      if (finalContext && finalContext !== prepared) {
        dropMaterializedResponseHistory(finalContext);
        if (prepared) {
          prepared.body = null;
          prepared.inputItems = null;
          prepared.historyInputItems = null;
          prepared.historyRouteMetadata = null;
        }
      }
      dropMaterializedResponseHistory(prepared);
      releaseRequest();
    };
    try {
      let incoming = await prepareIncomingResponsesRequest(req, res, options, lifecycle, { onReleaseRequest(fn) { releaseRequest = fn; } });
      const { active, compactionContext } = incoming;
      const { provider, modelRegistry, getCachedModelEndpointsFn, openAIModelEnv } = active;
      prepared = incoming.prepared;
      statelessSessionRoot = incoming.statelessSessionRoot;
      incoming = null;
      assertPrepareActive();
      prepared.surface = "responses";
      const streaming = prepared.body.stream === true;
      requestStreaming = streaming;
      const { requestedModel, upstreamModel, forceResponses, upstreamLog } = selectNormalizedModel(prepared, active, prepared.body.model || "unknown");
      const inlineCompacting = options.compaction && prepared.body.input?.at(-1)?.type === "compaction_trigger";
      if (inlineCompacting) markCompactionPurpose(req);
      markResponseModel(upstreamModel, { requestedModel, configuredModel: provider.configuredModels === true });
      markRequestObservation({ context_window_tokens: modelContextWindowTokens(modelRegistry?.models, upstreamModel) });
      console.log(status("info", `responses model=${requestedModel}${upstreamLog} stream=${streaming}`));
      const routePlan = provider.route(prepared.body, {
        requestedModel, upstreamModel, forceResponses: forceResponses || inlineCompacting,
        surface: "responses", getCachedModelEndpoints: getCachedModelEndpointsFn,
      });
      if (!prepared.historyRootId && statelessSessionRoot) {
        setResponseHistoryPressureRoot(prepared, routeScopedPressureRoot({
          provider, routePlan, upstreamModel, rootId: statelessSessionRoot,
        }));
      }
      imagePressureResult = imagePressure?.apply?.(prepared, { assertActive: assertPrepareActive }) || null;
      assertPrepareActive();
      logVisualHistoryAdaptation("responses", imagePressureResult?.mode, imagePressureResult);
      let selected = applySelectedRoute(prepared, routePlan, {
        req, env: openAIModelEnv, signal: abort.signal,
        assertActive: assertPrepareActive, reserveHistory: releaseRequest.reserveResponseHistory,
      });
      prepared = selected instanceof Promise ? await selected : selected;
      selected = null;
      if (prepared.historyParentId === null) releaseHistorySnapshot();
      const modelImageLimit = modelMaxPromptImages(modelRegistry?.models, upstreamModel);
      if (modelImageLimit) {
        enforcePreparedResponsesImageLimit(prepared, {
          assertActive: assertPrepareActive,
          maxImages: modelImageLimit,
        });
      }
      provider.applyRequestPolicies(prepared.body);
      const upstreamResponses = active.responsesFn;
      const useVisualize = options.codexVisualizeEnabled?.() && routePlan.protocol === "openai-responses"
        && !inlineCompacting && requestedModel !== CODEX_AUTO_REVIEW_MODEL
        && currentRequestContext()?.purpose === "conversation" && requestApplication(req.headers) === "codex_app";
      const { primaryFn: responsesFn, chatFn: chatCompletionsFn } = wrapCompactionAndPrivacy(options, res, lifecycle, active, prepared, compactionContext, {
        compactKind: inlineCompacting ? "inline" : null, forceResponses, idleTimeoutMs: streamIdleTimeoutMs,
        primaryFn: useVisualize ? (body, requestOptions) => upstreamResponses(withCodexVisualizeRule(body, { ccuiEnabled: Boolean(options.codexCcuiEnabled?.()) }), requestOptions) : upstreamResponses,
        wrapChat: true,
      });
      const ccuiContext = currentRequestContext();
      const ccuiConversationEligible = !inlineCompacting && ccuiContext?.purpose === "conversation"
        && requestApplication(req.headers) === "codex_app"
        && (!prepared.body.text?.format || prepared.body.text.format.type === "text");
      let ccuiProjection, ccuiObserveResponse;
      if (ccuiConversationEligible && (options.prepareCcui || options.ccuiProjection || options.ccuiObserveResponse)) {
        const preparedCcui = options.prepareCcui ? await options.prepareCcui(req) : null;
        if (preparedCcui || !options.prepareCcui) {
          const extractContinuation = preparedCcui?.extractContinuation
            || (await import("./ccui/panels.mjs")).extractCcuiRequestContinuation;
          assertPrepareActive();
          const resolvedCcuiProtocol = routePlan.protocol === "openai-chat-completions" ? "chat" : "responses";
          const ccuiSourceScope = JSON.stringify([
            ccuiContext?.verifiedApplication || "",
            active.provider?.id || "unknown",
            (typeof routePlan?.profile === "string" && routePlan.profile)
              || (typeof active.provider?.profileId === "function" && active.provider.profileId(resolvedCcuiProtocol))
              || "",
            ccuiContext?.historyNamespace || "",
          ]);
          const requestContinuation = extractContinuation({
            sourceScope: ccuiSourceScope,
            sessionId: ccuiContinuationSession(req, prepared.body),
            previousResponseId: prepared.historyParentId || prepared.body?.previous_response_id,
            input: Array.isArray(prepared.body?.input)
              && Number.isSafeInteger(prepared.currentInputStart) && prepared.currentInputStart > 0
              ? prepared.body.input.slice(prepared.currentInputStart)
              : prepared.body?.input,
            assetInput: prepared.body?.input,
          });
          if (preparedCcui) {
            ccuiProjection = () => preparedCcui.projection(requestContinuation);
            ccuiObserveResponse = response => preparedCcui.observeResponse(requestContinuation, response);
          } else {
            ccuiProjection = options.ccuiProjection ? () => options.ccuiProjection(req, requestContinuation) : undefined;
            ccuiObserveResponse = options.ccuiObserveResponse ? response => options.ccuiObserveResponse(req, requestContinuation, response) : undefined;
          }
        }
      }
      if (routePlan.protocol === "openai-responses") {
        const restorePlaintextHistory = async (context, { reserveHistory } = {}) => {
          assertPrepareActive();
          const { recoverLocalCompaction } = await import("./local-compaction-recovery.mjs");
          return recoverLocalCompaction(context, { request: req, env: openAIModelEnv,
            signal: abort.signal, assertActive: assertPrepareActive, reserveHistory, maxBytes: MAX_DECODED_BODY_BYTES });
        };
        const result = await proxyCopilotResponses(prepared, req, res, responsesFn, {
          ccuiProjection, ccuiObserveResponse,
          compatibility: provider.compatibility, acquireRetryPreparation, assertPrepareActive, signal: abort.signal, abort,
          onUpstreamStart: startUpstreamTimeout, onStreamStart: startStream, releaseRequest: releaseUpstreamPayload,
          responseFailures, restorePlaintextHistory, resolveCompaction: compactionContext?.resolve,
          importCompactionMappings: compactionContext?.importMappings, reserveHistory: releaseRequest.reserveResponseHistory,
          streamIdleTimeoutMs, keepaliveIntervalMs, now,
          reasoningIncluded: resolveReasoningIncludedScope(provider, routePlan, upstreamModel, req.headers, prepared.body),
          ...(options.reasoningIncludedCache ? { reasoningIncludedCache: options.reasoningIncludedCache } : {}),
          ...(options.responsesPayloadOptions ? { payloadOptions: options.responsesPayloadOptions } : {}),
        });
        if (result?.successful) imagePressure?.markSuccess?.(responseHistoryPressureRootId(prepared));
        else markAdaptiveHttpTimeout(result?.upstreamStatus);
      } else if (routePlan.protocol === "openai-chat-completions") {
        await handleResponsesChatRoute(res, options, {
          lifecycle, active, prepared, routePlan, upstreamModel, streaming, chatCompletionsFn, ccuiProjection, ccuiObserveResponse,
          pressureRootBaseId: pressureRootBaseId(),
          startUpstreamTimeout, releaseUpstreamPayload, applyAdaptiveTimeout, markAdaptiveHttpTimeout,
        });
      } else {
        throw new Error(`Unsupported Responses target protocol: ${routePlan.protocol}`);
      }
    } catch (error) {
      reportResponsesFailure(res, abort, error, applyAdaptiveTimeout);
    } finally {
      releaseUpstreamPayload();
      releaseHistorySnapshot();
      abort.cleanup();
    }
  };
}

export function createResponsesCompactHandler(options) {
  const { imagePressure, upstreamTimeoutMs } = options;
  const now = options.now || Date.now;

  return async function handleResponsesCompact(req, res) {
    const lifecycle = createResponsesLifecycle(req, res, now);
    const { abort, assertPrepareActive, releaseHistorySnapshot } = lifecycle;
    let releaseRequest = () => {};
    let prepared = null;
    let statelessSessionRoot = null;
    let upstreamPayloadReleased = false;
    const pressureRootBaseId = () => statelessSessionRoot || prepared?.historyRootId || null;
    const startUpstreamTimeout = () => { assertPrepareActive(); lifecycle.setDeadline(upstreamTimeoutMs, "upstream_timeout"); };
    const markCompactTimeout = () => imagePressure?.markTimeout?.(responseHistoryPressureRootId(prepared), {
      eligible: imagePressure?.isEligible?.(prepared) === true,
      rootId: pressureRootBaseId(),
    }) || false;
    const applyAdaptiveTimeout = (error) => COMPACT_TIMEOUT_REASONS.has(abort.reason) && markCompactTimeout()
      ? formatVisualTimeoutError(error, "Responses compact") : error;
    const releaseUpstreamPayload = (finalContext) => {
      if (upstreamPayloadReleased) return;
      upstreamPayloadReleased = true;
      clearPreparedPayloadCaches(prepared, finalContext);
      releaseRequest();
    };
    try {
      const incoming = await prepareIncomingResponsesRequest(req, res, options, lifecycle, { compaction: true, onReleaseRequest(fn) { releaseRequest = fn; } });
      const { active, compactionContext, parsedModel } = incoming;
      const { provider, modelRegistry, openAIModelEnv } = active;
      prepared = incoming.prepared;
      statelessSessionRoot = incoming.statelessSessionRoot;
      prepared.surface = "responses_compact";
      const { requestedModel, upstreamModel, forceResponses, upstreamLog } = selectNormalizedModel(prepared, active, parsedModel);
      markRequestObservation({ context_window_tokens: modelContextWindowTokens(modelRegistry?.models, upstreamModel) });
      console.log(status("info", `responses compact model=${requestedModel}${upstreamLog} stream=false`));
      markResponseModel(upstreamModel, { requestedModel, configuredModel: provider.configuredModels === true });
      const routePlan = provider.route(prepared.body, {
        requestedModel, upstreamModel, forceResponses, surface: "responses-compact",
      });
      if (!prepared.historyRootId && statelessSessionRoot) {
        setResponseHistoryPressureRoot(prepared, routeScopedPressureRoot({
          provider, routePlan, upstreamModel, rootId: statelessSessionRoot,
        }));
      }
      logVisualHistoryAdaptation("responses compact", "recovery", imagePressure?.applyRecovery?.(prepared, { assertActive: assertPrepareActive }) || null);
      prepared = measureRequestStage("history", () => prepareResponsesCompactionRequest(prepared));
      assertPrepareActive();
      const selected = applySelectedRoute(prepared, routePlan, { req, env: openAIModelEnv, signal: abort.signal, assertActive: assertPrepareActive, reserveHistory: releaseRequest.reserveResponseHistory });
      prepared = selected instanceof Promise ? await selected : selected;
      releaseHistorySnapshot();
      const modelImageLimit = modelMaxPromptImages(modelRegistry?.models, upstreamModel);
      if (modelImageLimit) {
        enforcePreparedResponsesImageLimit(prepared, {
          assertActive: assertPrepareActive,
          maxImages: modelImageLimit,
        });
      }
      provider.applyRequestPolicies(prepared.body);
      const { primaryFn: responsesCompactFn } = wrapCompactionAndPrivacy(options, res, lifecycle, active, prepared, compactionContext, {
        compactKind: options.compaction ? "compact" : null, forceResponses, idleTimeoutMs: options.streamIdleTimeoutMs || upstreamTimeoutMs,
        primaryFn: active.responsesCompactFn,
      });
      const result = await proxyCopilotResponses(prepared, req, res, responsesCompactFn, {
        compatibility: provider.compatibility, assertPrepareActive, signal: abort.signal, abort,
        onUpstreamStart: startUpstreamTimeout, releaseRequest: releaseUpstreamPayload,
        ...(options.responsesPayloadOptions ? { payloadOptions: options.responsesPayloadOptions } : {}),
      });
      if (result?.compacted) imagePressure?.clear?.(pressureRootBaseId() || responseHistoryPressureRootId(prepared));
      else if (result?.upstreamStatus === 408) markCompactTimeout();
    } catch (error) {
      reportResponsesFailure(res, abort, error, applyAdaptiveTimeout, "Responses compact");
    } finally {
      releaseUpstreamPayload();
      releaseHistorySnapshot();
      abort.cleanup();
    }
  };
}

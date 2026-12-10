import { applySelectedRoute, resolveRequestModel } from "./responses-route-preparation.mjs";
import { defaultGithubProvider } from "./providers/github.mjs";
import { observeContextSession } from "./context-metrics.mjs";
import {
  createRequestAbort,
  httpError,
  logRequestFailure,
  MAX_DECODED_BODY_BYTES,
  MAX_UPSTREAM_CHAT_SUCCESS_BODY_BYTES,
  MAX_UPSTREAM_ERROR_BODY_BYTES,
  readJsonBody,
  readBoundedResponseText,
  sendJsonError,
  sendUpstreamError,
  writeOrDrain,
} from "./http-transport.mjs";
import {
  CODEX_AUTO_REVIEW_MODEL,
  isGeminiModelId,
  modelContextWindowTokens,
} from "./models.mjs";
import { chatToResponses, forwardToChat, omitOptionalHostedSearch, responsesBodyUsesCustomTools } from "./responses-bridge.mjs";
import { prepareResponsesChatPayload } from "./responses-chat-payload.mjs";
import { prepareResponsesCompactionRequest } from "./responses-compaction.mjs";
import { clearResponsesToolOutputPartsCache } from "./responses-content.mjs";
import { proxyCopilotResponses } from "./responses-proxy.mjs";
import { acquireResponseHistorySnapshot } from "./response-history.mjs";
import {
  dropMaterializedResponseHistory,
  prepareResponsesRequest,
  rememberResponseHistory,
  responseHistoryPressureRootId,
} from "./responses-request.mjs";
import { status } from "./status.mjs";
import { currentRequestContext, observeRequestedModel, requestPurpose } from "./request-context.mjs";
import { endStreamWithError } from "./stream-errors.mjs";
import { createSseKeepalive } from "./sse-keepalive.mjs";
import { safeUpstreamResponseHeaders } from "./upstream-headers.mjs";
import { recordResponsesUsage } from "./usage-store.mjs";
import { compactionScope, resolveGatewayCompactionItem, protectNativeCompactionResult, COMPACTION_USAGE_RECORDED } from "./context-compaction.mjs";
import { compactionSummarizer } from "./context-compaction-wire.mjs";
import { catalogCapabilities } from "./model-capabilities.mjs";
import {
  markResponseErrorOrigin,
  markResponseModel,
  markRequestObservation,
  markResponseTerminal,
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
      nativeKind: state.kind, inputLimit: limits.max_input_tokens || limits.context_window, outputAllowance: value.max_output_tokens || 0,
      native: !carriesResponses && (state.kind === "inline" || state.provider.configuredModels === true) ? undefined : state.native, options: callOptions,
      summarize(text, summaryOptions) {
        if (!summarize) {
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
        if (!preference) return undefined;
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

function invalidChatResponsesResponse(message) {
  const error = httpError(message, 502);
  error.code = "ccdx_invalid_responses_response";
  error.jsonBody = {
    error: {
      message,
      type: "upstream_error",
      code: error.code,
    },
  };
  return error;
}

function reportResponsesFailure(res, abort, error, applyAdaptiveTimeout, label = "Responses") {
  const responseError = applyAdaptiveTimeout(error);
  markResponseErrorOrigin(responseError?.origin === "privacy" ? "privacy" : responseError?.statusCode >= 400 && responseError.statusCode < 500
    ? "client_validation" : "transport");
  logRequestFailure(label, responseError, abort);
  sendJsonError(res, responseError, 502);
}

export function createResponsesHandler(options) {
  const {
    acquireRequest,
    imagePressure,
    keepaliveIntervalMs,
    requestBodyTimeoutMs,
    responsesPayloadOptions,
    responseFailures,
    streamHandshakeTimeoutMs,
    streamIdleTimeoutMs,
    upstreamTimeoutMs,
  } = options;
  const now = options.now || Date.now;

  return async function handleResponses(req, res) {
    const lifecycle = createResponsesLifecycle(req, res, now);
    const { abort, assertPrepareActive, releaseHistorySnapshot } = lifecycle;
    let releaseRequest = () => {};
    let prepared = null;
    let imagePressureResult = null;
    let parsed = null;
    let upstreamPayloadReleased = false;
    const startUpstreamTimeout = () => {
      assertPrepareActive();
      const streaming = prepared?.body?.stream === true;
      lifecycle.setDeadline(
        streaming ? streamHandshakeTimeoutMs : upstreamTimeoutMs,
        streaming ? "stream_handshake_timeout" : "upstream_timeout",
      );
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
      let releaseRetryRequest = () => {};
      let retrySnapshot = null;
      const release = () => {
        retrySnapshot?.release();
        releaseRetryRequest();
      };
      try {
        releaseRetryRequest = await measureRequestStageAsync("admission", () => acquireRequest(req, { signal: abort.signal }));
        assertPrepareActive();
        if (reqContext.historyParentId) {
          retrySnapshot = measureRequestStage("history", () => acquireResponseHistorySnapshot(reqContext.historyParentId, {
            assertActive: assertPrepareActive,
            signal: abort.signal,
          }));
          if (retrySnapshot.bytes > 0) {
            await measureRequestStageAsync("admission", () => releaseRetryRequest.reserveResponseHistory?.(retrySnapshot.bytes, { signal: abort.signal }));
          }
        }
        assertPrepareActive();
        return { historySnapshot: retrySnapshot, reserveHistory: releaseRetryRequest.reserveResponseHistory, release };
      } catch (error) {
        release();
        throw error;
      }
    };
    const applyAdaptiveTimeout = (error) => {
      if (error.sourceQueue) return error;
      if (!VISUAL_TIMEOUT_REASONS.has(abort.reason)) return error;
      const activated = imagePressure?.markTimeout?.(responseHistoryPressureRootId(prepared), {
        eligible: imagePressureResult?.pressureEligible === true,
      });
      return activated ? formatVisualTimeoutError(error, "Responses") : error;
    };
    const markAdaptiveHttpTimeout = (statusCode) => {
      if (statusCode !== 408) return false;
      return imagePressure?.markTimeout?.(responseHistoryPressureRootId(prepared), {
        eligible: imagePressureResult?.pressureEligible === true,
      }) || false;
    };
    const releaseUpstreamPayload = (finalContext) => {
      if (upstreamPayloadReleased) return;
      upstreamPayloadReleased = true;
      if (finalContext?.historyParentId === null) releaseHistorySnapshot();
      clearPreparedPayloadCaches(prepared, finalContext);
      if (finalContext && finalContext !== prepared) dropMaterializedResponseHistory(finalContext);
      dropMaterializedResponseHistory(prepared);
      releaseRequest();
    };
    try {
      releaseRequest = await measureRequestStageAsync("admission", () => acquireRequest(req, { signal: abort.signal, streamingBody: true }));
      abort.setTimeout(requestBodyTimeoutMs, "request_body_timeout");
      parsed = await measureRequestStageAsync("body", () => readJsonBody(req, { admission: releaseRequest, signal: abort.signal }));
      observeRequestedModel(parsed);
      markRequestObservation({ max_output_tokens_requested: parsed?.max_output_tokens });
      const active = resolveActiveProvider(options, parsed, req);
      const { provider, modelRegistry, getCachedModelEndpointsFn, openAIModelEnv } = active;
      let { responsesFn, chatCompletionsFn } = active;
      const validation = options.validateConversation?.(parsed, req.headers, provider, abort.signal);
      if (validation?.then) await validation;
      observeContextSession(parsed, req.headers, provider);
      const compactionContext = options.compaction ? gatewayCompactionContext(options, provider, res) : null;
      lifecycle.setDeadline(upstreamTimeoutMs, "responses_prepare_timeout");
      prepared = await prepareResponsesWithHistory(parsed, {
        abort,
        assertPrepareActive,
        compactionContext,
        releaseRequest,
        setHistorySnapshot: lifecycle.setHistorySnapshot,
      });
      parsed = null;
      assertPrepareActive();
      imagePressureResult = imagePressure?.apply?.(prepared, { assertActive: assertPrepareActive }) || null;
      assertPrepareActive();
      if (imagePressureResult?.adapted) {
        console.warn(status("warn", `responses visual history mode=${imagePressureResult.mode} historical_images=${imagePressureResult.initialHistoricalImages}->${imagePressureResult.historicalImages} omitted=${imagePressureResult.imagesOmitted} bytes=${imagePressureResult.initialBodyBytes}->${imagePressureResult.bodyBytes}`));
      }
      prepared.surface = "responses";
      const model = prepared.body.model || "unknown";
      const streaming = prepared.body.stream === true;
      const { requestedModel, upstreamModel, forceResponses, upstreamLog } = selectNormalizedModel(prepared, active, model);
      const inlineCompacting = options.compaction && prepared.body.input?.at(-1)?.type === "compaction_trigger";
      if (inlineCompacting) {
        const context = currentRequestContext();if (context) { context.purpose = requestPurpose(req.headers["x-ccdx-purpose"], "compaction");context.streamPerformance?.setPurpose(context.purpose); }
        markRequestObservation({ compaction: 1 });
      }
      markResponseModel(upstreamModel, { requestedModel, configuredModel: provider.configuredModels === true });
      markRequestObservation({ context_window_tokens: modelContextWindowTokens(modelRegistry?.models, upstreamModel) });
      console.log(status("info", `responses model=${requestedModel}${upstreamLog} stream=${streaming}`));
      const routePlan = provider.route(prepared.body, { requestedModel, upstreamModel, forceResponses: forceResponses || inlineCompacting,
        surface: "responses", getCachedModelEndpoints: getCachedModelEndpointsFn });
      const selected = applySelectedRoute(prepared, routePlan, { req, env: openAIModelEnv, signal: abort.signal,
        assertActive: assertPrepareActive, reserveHistory: releaseRequest.reserveResponseHistory });
      prepared = selected instanceof Promise ? await selected : selected;
      if (prepared.historyParentId === null) releaseHistorySnapshot();
      provider.applyRequestPolicies(prepared.body);
      if (inlineCompacting) {
        const source = responsesFn;
        responsesFn = adaptiveResponsesCompaction(options, { provider, modelRegistry, prepared, context: compactionContext, kind: "inline", native: source, responses: source,
          chat: chatCompletionsFn, forceResponses, getCachedModelEndpoints: getCachedModelEndpointsFn,
          onActivity() { lifecycle.clearDeadline();abort.setTimeout(streamIdleTimeoutMs, "compaction_idle_timeout"); } });
        prepared.protectCompactionResult = compactionContext.protect;
      }
      if (options.privacy) {
        prepared.privacyRestore = value => options.privacy.restoreResponse(res, value);
        responsesFn = options.privacy.wrap(responsesFn, { res, protocol: "responses", client: "codex" });
        chatCompletionsFn = options.privacy.wrap(chatCompletionsFn, { res, protocol: "chat", client: "codex" });
      }
      if (routePlan.protocol === "openai-responses") {
        const restorePlaintextHistory = async (context, { reserveHistory } = {}) => {
          assertPrepareActive();
          const { recoverLocalCompaction } = await import("./local-compaction-recovery.mjs");
          return recoverLocalCompaction(context, { request: req, env: openAIModelEnv,
            signal: abort.signal, assertActive: assertPrepareActive, reserveHistory, maxBytes: MAX_DECODED_BODY_BYTES });
        };
        const result = await proxyCopilotResponses(prepared, req, res, responsesFn, {
          compatibility: provider.compatibility,
          acquireRetryPreparation,
          assertPrepareActive,
          signal: abort.signal,
          abort,
          onUpstreamStart: startUpstreamTimeout,
          onStreamStart: startStream,
          releaseRequest: releaseUpstreamPayload,
          responseFailures,
          restorePlaintextHistory,
          resolveCompaction: compactionContext?.resolve,
          importCompactionMappings: compactionContext?.importMappings,
          reserveHistory: releaseRequest.reserveResponseHistory,
          streamIdleTimeoutMs,
          keepaliveIntervalMs,
        });
        if (result?.successful) imagePressure?.markSuccess?.(responseHistoryPressureRootId(prepared));
        else markAdaptiveHttpTimeout(result?.upstreamStatus);
      } else if (routePlan.protocol === "openai-chat-completions") {
        const chatSupport = (Array.isArray(modelRegistry?.models) ? modelRegistry.models : modelRegistry?.models?.data)
          ?.find(model => model?.id === upstreamModel)?.capabilities?.supports;
        const carbonRoute = provider.id === "github" && upstreamModel === "gemini-4-carbon";
        const geminiTools = provider.id === "github" && isGeminiModelId(upstreamModel);
        const chatBody = geminiTools ? omitOptionalHostedSearch(prepared.body) : prepared.body;
        let carbonBridge = null, carbonStream = null;
        if (geminiTools && responsesBodyUsesCustomTools(chatBody)) {
          const { prepareCarbonToolBridge, createCarbonStreamAdapter } = await import("./carbon-tool-bridge.mjs");
          carbonBridge = prepareCarbonToolBridge(chatBody, prepared.currentInputStart);
          if (streaming) carbonStream = createCarbonStreamAdapter(carbonBridge);
        }
        let chatContext = carbonBridge
          ? { ...prepared, body: carbonBridge.body, currentInputStart: carbonBridge.currentInputStart }
          : chatBody === prepared.body ? prepared : { ...prepared, body: chatBody };
        if (carbonRoute || carbonBridge) {
          const { normalizeCarbonToolSchemas } = await import("./carbon-tool-schema.mjs");
          chatContext = { ...chatContext, body: normalizeCarbonToolSchemas(chatContext.body) };
        }
        let { chatReq, bodyText } = await prepareResponsesChatPayload(chatContext, {
          assertActive: assertPrepareActive,
          payloadOptions: responsesPayloadOptions,
          reasoningEfforts: chatSupport?.reasoning_effort,
          cacheSupport: chatSupport,
          flattenSystemText: provider.id === "github",
          signal: abort.signal,
          stream: streaming,
        });
        const releaseChatPayload = () => {
          chatReq = undefined;
          bodyText = undefined;
          releaseUpstreamPayload();
        };
        if (streaming) {
          let streamResponseHeaders = null;
          const streamMetadata = { response: {}, model: upstreamModel, sequenceNumber: 0 };
          const keepalive = createSseKeepalive({ res, signal: abort.signal, intervalMs: keepaliveIntervalMs });
          let successful;
          try { successful = await forwardToChat(chatReq, async (event, data) => {
            if (!res.headersSent) res.writeHead(200, {
              ...streamResponseHeaders,
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            });
            keepalive.activity();
            const wireData = { type: event, sequence_number: streamMetadata.sequenceNumber, ...data };
            const written = await writeOrDrain(res, `event: ${event}\ndata: ${JSON.stringify(wireData)}\n\n`, { signal: abort.signal });
            if (!written) return false;
            if (data.response && typeof data.response === "object") {
              for (const key of ["id", "created_at", "model"]) if (data.response[key] !== undefined) streamMetadata.response[key] = data.response[key];
            }
            streamMetadata.sequenceNumber = Number.isSafeInteger(data.sequence_number) && data.sequence_number >= streamMetadata.sequenceNumber
              ? data.sequence_number + 1 : streamMetadata.sequenceNumber + 1;
            if (event === "response.completed" || event === "response.incomplete") {
              if (event === "response.completed") rememberResponseHistory(prepared, prepared.privacyRestore?.(data.response) || data.response);
              recordResponsesUsage({ surface: prepared.surface, mode: "stream", model: upstreamModel, response: data.response, event: data });
            }
            return true;
          }, () => { if (!res.writableEnded) res.end(); }, async (statusCode, errMsg, error, upstreamResponse) => {
            if (!res.headersSent) {
              if (upstreamResponse) {
                markResponseErrorOrigin("upstream_http");
                markAdaptiveHttpTimeout(upstreamResponse.status);
                sendUpstreamError(res, upstreamResponse, errMsg);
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
                response: { ...streamMetadata.response, object: "response", status: "incomplete", output: [],
                  incomplete_details: { reason: "invalid_tool_call" } } };
              await writeOrDrain(res, `event: response.incomplete\ndata: ${JSON.stringify(incomplete)}\n\n`, { signal: AbortSignal.timeout(1000) }).catch(() => false);
              markResponseTerminal("incomplete", { model: upstreamModel, origin: "carbon_tool_validation", reason: "invalid_tool_call" });
              if (!res.destroyed && !res.writableEnded) res.end();
              return;
            }
            await endStreamWithError(res, error || new Error(errMsg), abort, streamMetadata);
          }, {
            signal: abort.signal,
            abort,
            onUpstreamStart: startUpstreamTimeout,
            streamIdleTimeoutMs,
            chatCompletionsFn,
            releaseRequest: releaseChatPayload,
            bodyText,
            ...(carbonStream ? { toolAdapter: carbonStream } : {}),
            onUpstreamResponse: (upstreamResponse) => {
              streamResponseHeaders = safeUpstreamResponseHeaders(upstreamResponse.headers, {
                contentType: "text/event-stream",
              });
            },
          }); } finally { keepalive.stop(); }
          if (successful) imagePressure?.markSuccess?.(responseHistoryPressureRootId(prepared));
        } else {
          try {
            const toolChoice = chatReq.tool_choice;
            startUpstreamTimeout();
            const upstream = await chatCompletionsFn(chatReq, {
              sourceBodyManaged: true,
              signal: abort.signal,
              bodyText,
              onUpstreamStart: startUpstreamTimeout,
            });
            markUpstreamHeaders(upstream.status);
            releaseChatPayload();
            const data = upstream.ok
              ? await readBoundedResponseText(upstream, {
                maxBytes: MAX_UPSTREAM_CHAT_SUCCESS_BODY_BYTES,
                label: "Copilot Chat success body",
                signal: abort.signal,
              })
              : await readBoundedResponseText(upstream, {
                maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES,
                label: "Copilot Chat error body",
                signal: abort.signal,
              });
            if (!upstream.ok) {
              markResponseErrorOrigin("upstream_http");
              markAdaptiveHttpTimeout(upstream.status);
              sendUpstreamError(res, upstream, data);
              return;
            }
            let parsedChat;
            try {
              parsedChat = JSON.parse(data);
            } catch {
              throw invalidChatResponsesResponse("Copilot Chat returned invalid JSON");
            }
            if (!parsedChat || typeof parsedChat !== "object" || Array.isArray(parsedChat)) {
              throw invalidChatResponsesResponse("Copilot Chat returned an invalid JSON payload");
            }
            const response = chatToResponses(parsedChat, upstreamModel, { toolChoice, ...(carbonBridge ? { toolAdapter: carbonBridge } : {}) });
            markToolActivity(response);
            markResponseTerminal(response.status, {
              model: response.model || upstreamModel, origin: "chat_completion", reason: response.incomplete_details?.reason,
            });
            rememberResponseHistory(prepared, prepared.privacyRestore?.(response) || response);
            if (response.status === "completed") imagePressure?.markSuccess?.(responseHistoryPressureRootId(prepared));
            recordResponsesUsage({ surface: prepared.surface, mode: "json", model: upstreamModel, response, event: response });
            res.writeHead(200, safeUpstreamResponseHeaders(upstream.headers, {
              contentType: "application/json",
            }));
            res.end(JSON.stringify(response));
          } catch (error) {
            reportResponsesFailure(res, abort, error, applyAdaptiveTimeout);
          }
        }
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
  const {
    acquireRequest,
    imagePressure,
    requestBodyTimeoutMs,
    upstreamTimeoutMs,
  } = options;
  const now = options.now || Date.now;

  return async function handleResponsesCompact(req, res) {
    const lifecycle = createResponsesLifecycle(req, res, now);
    const { abort, assertPrepareActive, releaseHistorySnapshot } = lifecycle;
    let releaseRequest = () => {};
    let prepared = null;
    let imagePressureResult = null;
    let upstreamPayloadReleased = false;
    const startUpstreamTimeout = () => {
      assertPrepareActive();
      lifecycle.setDeadline(upstreamTimeoutMs, "upstream_timeout");
    };
    const pressureRootId = () => responseHistoryPressureRootId(prepared);
    const markCompactTimeout = () => {
      const eligible = imagePressure?.isEligible?.(prepared) === true;
      return imagePressure?.markTimeout?.(pressureRootId(), { eligible }) || false;
    };
    const applyAdaptiveTimeout = (error) => {
      if (!COMPACT_TIMEOUT_REASONS.has(abort.reason)) return error;
      return markCompactTimeout() ? formatVisualTimeoutError(error, "Responses compact") : error;
    };
    const releaseUpstreamPayload = (finalContext) => {
      if (upstreamPayloadReleased) return;
      upstreamPayloadReleased = true;
      clearPreparedPayloadCaches(prepared, finalContext);
      releaseRequest();
    };
    try {
      releaseRequest = await measureRequestStageAsync("admission", () => acquireRequest(req, { signal: abort.signal, streamingBody: true }));
      abort.setTimeout(requestBodyTimeoutMs, "request_body_timeout");
      const parsed = await measureRequestStageAsync("body", () => readJsonBody(req, { admission: releaseRequest, signal: abort.signal }));
      const context = currentRequestContext();if (context) { context.purpose = requestPurpose(req.headers["x-ccdx-purpose"], "compaction");context.streamPerformance?.setPurpose(context.purpose); }
      markRequestObservation({ compaction: 1 });
      observeRequestedModel(parsed);
      markRequestObservation({ max_output_tokens_requested: parsed?.max_output_tokens });
      const active = resolveActiveProvider(options, parsed, req);
      const { provider, modelRegistry, responsesFn, chatCompletionsFn, getCachedModelEndpointsFn, openAIModelEnv } = active;
      let { responsesCompactFn } = active;
      const validation = options.validateConversation?.(parsed, req.headers, provider, abort.signal);
      if (validation?.then) await validation;
      observeContextSession(parsed, req.headers, provider);
      const compactionContext = options.compaction ? gatewayCompactionContext(options, provider, res) : null;
      lifecycle.setDeadline(upstreamTimeoutMs, "responses_prepare_timeout");
      prepared = await prepareResponsesWithHistory(parsed, {
        abort,
        assertPrepareActive,
        compactionContext,
        releaseRequest,
        setHistorySnapshot: lifecycle.setHistorySnapshot,
      });
      imagePressureResult = imagePressure?.applyRecovery?.(prepared, { assertActive: assertPrepareActive }) || null;
      if (imagePressureResult?.adapted) {
        console.warn(status("warn", `responses compact visual history mode=recovery historical_images=${imagePressureResult.initialHistoricalImages}->${imagePressureResult.historicalImages} omitted=${imagePressureResult.imagesOmitted} bytes=${imagePressureResult.initialBodyBytes}->${imagePressureResult.bodyBytes}`));
      }
      prepared = measureRequestStage("history", () => prepareResponsesCompactionRequest(prepared));
      assertPrepareActive();
      prepared.surface = "responses_compact";
      const model = parsed.model || "unknown";
      const { requestedModel, upstreamModel, forceResponses, upstreamLog } = selectNormalizedModel(prepared, active, model);
      markRequestObservation({ context_window_tokens: modelContextWindowTokens(modelRegistry?.models, upstreamModel) });
      console.log(status("info", `responses compact model=${requestedModel}${upstreamLog} stream=false`));
      markResponseModel(upstreamModel, { requestedModel, configuredModel: provider.configuredModels === true });
      const selected = applySelectedRoute(prepared, provider.route(prepared.body, {
        requestedModel, upstreamModel, forceResponses, surface: "responses-compact" }), { req, env: openAIModelEnv,
        signal: abort.signal, assertActive: assertPrepareActive, reserveHistory: releaseRequest.reserveResponseHistory });
      prepared = selected instanceof Promise ? await selected : selected;
      releaseHistorySnapshot();
      provider.applyRequestPolicies(prepared.body);
      if (options.compaction) {
        responsesCompactFn = adaptiveResponsesCompaction(options, { provider, modelRegistry, prepared, context: compactionContext, kind: "compact", native: responsesCompactFn,
          responses: responsesFn, chat: chatCompletionsFn, forceResponses, getCachedModelEndpoints: getCachedModelEndpointsFn,
          onActivity() { lifecycle.clearDeadline();abort.setTimeout(options.streamIdleTimeoutMs || upstreamTimeoutMs, "compaction_idle_timeout"); } });
        prepared.protectCompactionResult = compactionContext.protect;
      }
      if (options.privacy) {
        prepared.privacyRestore = value => options.privacy.restoreResponse(res, value);
        responsesCompactFn = options.privacy.wrap(responsesCompactFn, { res, protocol: "responses", client: "codex" });
      }
      const result = await proxyCopilotResponses(prepared, req, res, responsesCompactFn, {
        compatibility: provider.compatibility,
        assertPrepareActive,
        signal: abort.signal,
        abort,
        onUpstreamStart: startUpstreamTimeout,
        releaseRequest: releaseUpstreamPayload,
      });
      if (result?.compacted) imagePressure?.clear?.(responseHistoryPressureRootId(prepared));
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

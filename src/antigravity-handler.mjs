import { createRequestAdmission } from "./request-admission.mjs";
import { buildResponsesUsageRecord, recordUsage } from "./usage-store.mjs";
import {
  createRequestAbort,
  abortErrorStatusCode,
  readJsonBody,
  httpError,
  sendJsonError,
} from "./http-transport.mjs";
import { isLoopbackAddress, isLoopbackHostHeader } from "./security.mjs";
import {
  antigravityChatRequest,
  chatCheckpoint,
} from "./antigravity-chat-request.mjs";
import { mergeChatUsage } from "./antigravity-chat-bridge.mjs";
import { normalizeChatUsage } from "./usage-normalization.mjs";
import { createAntigravityOpaqueReasoning } from "./antigravity-opaque-reasoning.mjs";
import {
  antigravityCascadeId,
  createAntigravityToolBatches,
  gatewayConversationIds,
} from "./antigravity-tool-batches.mjs";
import {
  DEFAULT_ANTIGRAVITY_ZERO_DELIVERY_RETRIES,
  appendsAntigravityUserMessage,
  createAntigravityContinuation,
  parseAntigravityZeroDeliveryRetries,
} from "./antigravity-continuation.mjs";
import {
  antigravityReconnectBusy,
  createAntigravityHeaderReconnect,
} from "./antigravity-header-reconnect.mjs";
import { continuationError } from "./antigravity-continuation-store.mjs";
import {
  ANTIGRAVITY_MODEL_PREFIX,
  ANTIGRAVITY_NATIVE_PREFIX,
  antigravityCopilotModels,
} from "./antigravity-models.mjs";
import { currentRequestContext, observeRequestedModel, requestPurpose } from "./request-context.mjs";
import {
  measureRequestStageAsync,
  markOutputTokens,
  markRequestObservation,
  markResponseModel,
  markResponseErrorOrigin,
  markResponseTerminal,
} from "./stream-performance.mjs";
import { isCompactionRequest } from "./context-compaction.mjs";
import { upstreamProvenNotSent } from "./source-transport.mjs";
import {
  CONTROL_BODY_BYTES,
  COPILOT_CONTINUATION_CHANNEL,
  GOOGLE_ORIGIN,
  PREFIX,
  controlMethods,
  controlSlot,
  isGatewayPlaceholder,
  parseBody,
  recoverableToolErrors,
  restoreChatGatewayFrame,
  smallReadControls,
  terminalContinuationErrors,
} from "./antigravity-handler-helpers.mjs";
import {
  executeCustomNativeGemini,
  executeGooglePassthrough,
  executeNativeCountTokens,
} from "./antigravity-native-execution.mjs";
import { executeCopilotGeneration } from "./antigravity-copilot-turn.mjs";

export { restoreChatGatewayFrame };

function createPrivacyWarmCancel(req, physicalResponse) {
  return cancel => {
    // A finished 503 leaves work available for the retry. A dropped socket
    // before that response finishes has no client to receive Retry-After.
    const onClose = () => { if (!physicalResponse.writableFinished) cancel(); };
    const unsubscribe = () => {
      req.off("aborted", cancel);
      physicalResponse.off("close", onClose);
      physicalResponse.off("finish", unsubscribe);
    };
    req.once("aborted", cancel);
    physicalResponse.once("close", onClose);
    physicalResponse.once("finish", unsubscribe);
    if (req.aborted || physicalResponse.destroyed && !physicalResponse.writableFinished) cancel();
    else if (physicalResponse.writableFinished) unsubscribe();
    return unsubscribe;
  };
}

function createTurnContext(runtime, req, res, gateway) {
  const physicalResponse = res;
  const handoff = gateway && runtime.continuation ? runtime.reconnect.channel(res) : null;
  if (handoff) {
    res = handoff.response;
    currentRequestContext()?.trackResponse?.(res);
  }
  const abort = createRequestAbort(req, res);
  const state = {
    commitBinding: undefined,
    session: undefined,
    finish: undefined,
    continued: undefined,
    keepalive: undefined,
    recordDeliveryLoss: undefined,
    phase: "validation",
    usageEvent: null,
    usageModel: null,
    outcome: null,
    usageMode: undefined,
    usageProvider: undefined,
    interruptedGatewayStream: false,
    deliveredChatContent: false,
    deliveredStreamOutput: false,
    deliveredReasoning: false,
    preHeaderFailure: undefined,
  };
  const turn = {
    req,
    res,
    physicalResponse,
    gateway,
    chatGateway: gateway?.method === "chat-completions",
    handoff,
    startedAt: performance.timeOrigin + performance.now(),
    abort,
    state,
    release: () => {},
    releaseControl: undefined,
    body: null,
    request: null,
    preparedHistory: null,
    converted: null,
    chatInput: null,
    chatIdentity: null,
    failedStreamResponse: undefined,
    copilotResponseHeaders: undefined,
    detachedStatusCode: 0,
    generationReply: reply => gateway ? reply : { response: reply },
    onPrivacyWarmCancel: createPrivacyWarmCancel(req, physicalResponse),
  };
  turn.releaseInput = () => {
    turn.body = null;
    turn.request = null;
    turn.preparedHistory = null;
    turn.chatInput = null;
    if (turn.converted) turn.converted.chat = null;
    if (state.session) state.session.body = null;
    const done = turn.release;
    turn.release = () => {};
    done();
  };
  turn.recordTerminal = (value, details) => {
    markResponseTerminal(value, details);
    handoff?.notifyTerminal?.(value, details);
  };
  turn.confirmBinding = async restoreTimeoutMs => {
    if (state.outcome === "completed" && state.commitBinding && !abort.signal.aborted) {
      abort.clearTimeout();
      try {
        return await state.commitBinding(abort.signal);
      } finally {
        if (restoreTimeoutMs && !abort.signal.aborted) abort.setTimeout(restoreTimeoutMs, "stream_idle_timeout");
      }
    }
  };
  turn.captureUsage = (event, usage = mergeChatUsage(null, event?.usage)) => {
    if (!event?.usage && !event?.copilot_usage) return;
    const known = value => Number.isSafeInteger(value) && value >= 0;
    const u = usage || {};
    const billing = Array.isArray(event.copilot_usage?.token_details) ? event.copilot_usage : undefined;
    state.usageEvent = {
      ...state.usageEvent,
      ...(Object.keys(u).length ? { usage: u } : {}),
      ...(billing ? { copilot_usage: billing } : {}),
      ...(typeof event.id === "string" ? { id: event.id } : {}),
      ...(typeof event.model === "string" ? { model: event.model } : {}),
    };
    markOutputTokens(u.completion_tokens);
    if (typeof event.model === "string") markResponseModel(event.model);
    const hasBilling = state.usageEvent.copilot_usage?.token_details.some(item => known(item?.token_count) && item.token_count > 0);
    markRequestObservation({
      input_tokens: u.prompt_tokens,
      cached_input_tokens: u.prompt_tokens_details?.cached_tokens,
      output_tokens: u.completion_tokens,
      usage_state: known(u.prompt_tokens) && known(u.completion_tokens) && known(u.prompt_tokens_details?.cached_tokens)
        ? "reported"
        : Object.keys(u).length || hasBilling ? "partial" : "missing",
    });
  };
  turn.checkSource = source => runtime.guardSource?.(
    turn.body, source, abort.signal, turn.gatewayIds,
    turn.deferredBinding ? { checkOnly: true, deferBind: true } : undefined,
  );
  turn.bindAndDispatch = (source, expected, dispatch, ids = turn.gatewayIds) => {
    if (!runtime.bindGatewaySource || !ids?.length) return dispatch();
    return runtime.bindGatewaySource(turn.body, source, abort.signal, ids, { expectedProfile: expected }).then(profile => {
      abort.signal.throwIfAborted();
      if (profile !== expected) throw httpError("The Antigravity conversation source changed before dispatch", 409);
      return dispatch();
    });
  };
  turn.takeOverGateway = async (key, identity, value, aliases, authorize, alternateKey) => {
    let waiting = runtime.reconnect.find(gateway.launch, key), predecessor;
    if (!waiting && alternateKey) {
      predecessor = runtime.reconnect.predecessor(gateway.launch, identity);
      if (predecessor) waiting = runtime.reconnect.find(gateway.launch, alternateKey());
    }
    if (waiting) {
      if (!waiting.detached) throw antigravityReconnectBusy(waiting.requestId);
      await authorize?.();
      abort.signal.throwIfAborted();
      markRequestObservation({ reconnect_request_id: waiting.requestId });
      const targetContext = currentRequestContext();
      const attached = waiting.reconnect(
        physicalResponse,
        gateway.launch,
        aliases?.length
          ? () => runtime.continuationStore.change(identity.scope, identity.journalOwner ?? identity.owner, db => db.bindAliases(aliases, { createScope: true }))
          : undefined,
        (terminalOutcome, details) => {
          if (details?.origin) {
            if (targetContext) targetContext.errorOrigin = details.origin;
            targetContext?.streamPerformance?.setErrorOrigin?.(details.origin);
          }
          targetContext?.streamPerformance?.terminal?.(terminalOutcome, details);
        },
      );
      if (!attached) throw antigravityReconnectBusy(waiting.requestId);
      if (targetContext) targetContext.suppressHttpErrorRecord = true;
      abort.clearTimeout();
      turn.releaseInput();
      await attached;
      return true;
    }
    predecessor ??= runtime.reconnect.predecessor(gateway.launch, identity);
    if (predecessor) {
      markRequestObservation({ reconnect_request_id: predecessor.requestId });
      const superseded = predecessor.retireDetached(identity, prev => appendsAntigravityUserMessage(value, prev));
      if (!superseded) throw antigravityReconnectBusy(predecessor.requestId);
      abort.signal.throwIfAborted();
      let onAbort;
      const abortWait = new Promise((_, reject) => {
        onAbort = () => reject(abort.signal.reason || Object.assign(new Error("Aborted"), { name: "AbortError" }));
        abort.signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([superseded, abortWait]);
      } finally {
        abort.signal.removeEventListener("abort", onAbort);
      }
      abort.signal.throwIfAborted();
    }
    return false;
  };
  return turn;
}

function resolveChatGatewayIdentity(runtime, turn) {
  const { chatInput, config } = turn;
  const checkpointRef = chatInput && chatCheckpoint(chatInput.body.messages);
  if (chatInput && runtime.continuationStore && (chatInput.anchor || chatInput.groups.length || checkpointRef)) {
    const { owner, previousOwner } = runtime.continuationIdentity();
    if (!owner) throw httpError("The Copilot account is unavailable for the Chat gateway", 503);
    const chatCopilot = typeof turn.body.model === "string" && turn.body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX);
    const channel = chatCopilot ? COPILOT_CONTINUATION_CHANNEL : undefined;
    let legacyModels;
    const chatConversation = id => {
      const current = runtime.continuationStore.conversation(owner, turn.body.model, [id], previousOwner, { channel });
      if (current.matched || !channel) return current;
      legacyModels ??= antigravityCopilotModels(runtime.configDeps.models(config)).map(model => model.id);
      return runtime.continuationStore.conversation(owner, turn.body.model, [id], previousOwner, { channel, legacyModels });
    };
    const fromCheckpoint = checkpointRef && chatConversation("chat-checkpoint:" + checkpointRef);
    if (fromCheckpoint && !fromCheckpoint.matched) throw continuationError("history_unverified", "Antigravity could not verify this Chat checkpoint.");
    const anchorId = chatInput.anchor ? "chat:" + runtime.continuationStore.fingerprint("chat-conversation-anchor", chatInput.anchor) : null;
    const anchoredByAnchor = anchorId ? chatConversation(anchorId) : null;
    const fromTools = runtime.continuation.scopeForChat(owner, turn.body.model, chatInput.groups, { acceptCopilotModel: chatCopilot });
    const chatId = anchorId || "chat:" + runtime.continuationStore.fingerprint("chat-tool-scope", fromTools || fromCheckpoint.scope);
    const anchored = anchoredByAnchor || chatConversation(chatId);
    const known = [fromTools, fromCheckpoint?.scope, anchored.matched ? anchored.scope : null].filter(Boolean);
    if (new Set(known).size > 1) throw continuationError("conversation_conflict", "The Chat history contains conflicting conversation evidence.");
    turn.chatIdentity = { scope: known[0] ?? anchored.scope, aliases: [...anchored.aliases, ...(fromCheckpoint?.aliases ?? [])], owner };
    turn.body.request.sessionId = chatId;
  } else if (chatInput?.groups.length) {
    throw continuationError("conversation_missing", "Antigravity could not verify the conversation of these Chat tool results.");
  }
}

const ZERO_DELIVERY_TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNABORTED",
  "ENETRESET",
  "UND_ERR_SOCKET",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_HTTP2_STREAM_ERROR",
  "ERR_HTTP2_SESSION_ERROR",
  "ERR_SOCKET_CLOSED",
]);
const ZERO_DELIVERY_TRANSPORT_MESSAGE = /\b(?:ECONNRESET|EPIPE|ECONNABORTED|socket hang up|terminated|premature close|other side closed)\b/i;

function isZeroDeliveryStreamTransportFailure(error) {
  if (!error || typeof error !== "object") return false;
  if (error.statusCode !== undefined || error.origin === "upstream_event" || error.jsonBody !== undefined) return false;
  let current = error;
  for (let depth = 0; current && depth < 5; depth++) {
    if (typeof current.code === "string") {
      if (ZERO_DELIVERY_TRANSPORT_ERROR_CODES.has(current.code)) return true;
      if (current.code.startsWith("ccdx_") || current.code.startsWith("upstream_")) return false;
    }
    if (typeof current.message === "string" && ZERO_DELIVERY_TRANSPORT_MESSAGE.test(current.message)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

async function handleTurnFailure(runtime, turn, error) {
  const { counts } = runtime;
  const { res, physicalResponse, handoff, abort, state, recordTerminal } = turn;
  state.keepalive?.stop();
  state.preHeaderFailure = abort.reason === "upstream_timeout" ? "timeout" : "disconnected";
  if (upstreamProvenNotSent(error)) {
    try {
      state.continued?.notSent?.();
    } catch {
      /* Retain the prior replay fence if storage is unavailable. */
    }
  }
  let generationFailedRecorded = false;
  if (error.code === "ccdx_antigravity_upstream_finish_error" && !state.deliveredChatContent && !abort.signal.aborted) {
    try {
      generationFailedRecorded = state.continued?.generationFailed?.() === true;
    } catch {
      /* Leave the outcome unknown if the ledger cannot be updated. */
    }
  }
  const retryableEmptyReply = error.completeEmptyReply === true
    && (state.phase === "upstream_event" || state.phase === "upstream");
  let zeroDeliveryRetryAllowed = false;
  if (
    !state.deliveredChatContent
    && !state.deliveredStreamOutput
    && !abort.signal.aborted
    && error.code !== "ccdx_antigravity_upstream_finish_error"
    && !(error.statusCode >= 400 && error.statusCode < 500)
    && (
      (state.phase === "upstream_event" && !state.deliveredReasoning && isZeroDeliveryStreamTransportFailure(error))
      || retryableEmptyReply
    )
  ) {
    try {
      if (state.continued?.zeroDeliveryTransportFailed?.() === true) {
        zeroDeliveryRetryAllowed = true;
        markRequestObservation({ zero_delivery_retry_allowed: 1 });
      }
    } catch {
      /* Leave the outcome unknown if the ledger cannot be updated. */
    }
  }
  if (error.reconnectRequestId) markRequestObservation({ reconnect_request_id: error.reconnectRequestId });
  if (handoff) {
    handoff.clearSavedHeaders();
    if (!(zeroDeliveryRetryAllowed && handoff.detached)) await handoff.deliver(abort.signal);
  }
  const zeroOutputTimeout = !state.deliveredStreamOutput && error.code !== "ccdx_antigravity_upstream_finish_error"
    && ["stream_idle_timeout", "upstream_timeout"].includes(abort.reason);
  if (state.recordDeliveryLoss && (error.statusCode === 499 || ["client_closed", "client_aborted"].includes(abort.reason) || zeroOutputTimeout)) {
    try {
      state.recordDeliveryLoss();
    } catch {
      /* Preserve the original transport error and the prior replay fence. */
    }
  }
  if (abort.reason) error = Object.assign(httpError(error.message, abortErrorStatusCode(abort.reason)), { code: abort.reason });
  else if (state.phase === "admission") error = Object.assign(
    httpError(error.message, error.statusCode || 503),
    {
      code: "ccdx_request_admission_unavailable",
      ...(Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0 ? { retryAfterMs: error.retryAfterMs } : {}),
    },
  );
  counts.failed++;
  const cancelled = abort.signal.aborted && ["client_closed", "client_aborted"].includes(abort.reason);
  if (cancelled) markRequestObservation({ delivery_cancelled: 1 });
  if (!cancelled || !["completed", "incomplete"].includes(state.outcome)) state.outcome = cancelled ? "cancelled" : "failed";
  const origin = state.outcome === "cancelled"
    ? "client_disconnect"
    : currentRequestContext()?.errorOrigin
      || (abort.reason || state.phase === "admission"
        ? "transport"
        : ["privacy", "source_admission", "upstream_http", "upstream_event", "transport"].includes(error.origin)
          ? error.origin
          : error.statusCode < 500 ? "client_validation" : state.phase === "upstream_event" ? "upstream_event" : "transport");
  markResponseErrorOrigin(origin);
  recordTerminal(state.outcome, { origin });
  const sourceHeaders = origin === "upstream_event" ? turn.copilotResponseHeaders : undefined;
  if ((res.headersSent || sourceHeaders) && state.outcome === "failed") {
    currentRequestContext()?.onHttpError?.({
      code: error.code || (origin === "upstream_event" ? "ccdx_antigravity_stream_failed" : undefined),
      origin,
      model_error: state.interruptedGatewayStream || origin === "upstream_event" || Boolean(abort.reason),
      ...(sourceHeaders ? { headers: sourceHeaders } : {}),
    });
  }
  const waitingToolRecovery = recoverableToolErrors.has(error.code) ? state.continued?.waitingRecoveryCode : null;
  if (waitingToolRecovery || error.code === "ccdx_antigravity_continuation_outcome_unknown" && state.continued?.waitingRecoveryCode) {
    try {
      state.continued?.markToolRecoveryNeeded?.();
    } catch {
      /* Keep existing waiting turn if storage is unavailable. */
    }
  }
  const recoveryCode = state.continued?.recoveryCode?.() || waitingToolRecovery;
  if (recoveryCode) {
    error.message += ". CCDX recovery " + recoveryCode + ": run ccdx app antigravity recover --id " + recoveryCode + ", then send a new message in the original conversation.";
  }
  if (res.headersSent && !res.writableEnded && !res.destroyed) {
    // Antigravity (both standalone gateway and Google launch mode) can treat a
    // normally ended HTTP 200 SSE response as success even when its last event
    // reports an error, committing partial replies or truncated compactions.
    if (state.interruptedGatewayStream && state.outcome === "failed") turn.failedStreamResponse = handoff?.recipient ?? physicalResponse;
    else res.end("data: " + JSON.stringify({ error: { code: error.statusCode || 502, message: error.message } }) + "\n\n");
  } else {
    turn.detachedStatusCode = error.statusCode || 502;
    const noRetry = error.noRetry === true
      || Boolean(recoveryCode)
      || generationFailedRecorded
      || typeof error.code === "string" && (terminalContinuationErrors.has(error.code) || error.code.startsWith("ccdx_compaction_"));
    sendJsonError(res, error, turn.detachedStatusCode, { noRetry });
  }
}

function finalizeTurn(runtime, turn) {
  const { handoff, abort, state } = turn;
  const detached = Boolean(handoff && !handoff.recipient);
  try {
    state.continued?.end?.({ preHeaderFailure: state.preHeaderFailure });
  } catch {
    /* A durable sent marker still prevents another dispatch. */
  }
  state.keepalive?.stop();
  turn.releaseInput();
  turn.releaseControl?.();
  state.session?.release();
  abort.cleanup();
  handoff?.close();
  runtime.active--;
  // Make the transport failure visible only after settling the replay fence.
  turn.failedStreamResponse?.destroy();
  if (state.usageEvent) {
    const record = buildResponsesUsageRecord({
      surface: "antigravity",
      mode: state.usageMode,
      model: state.usageModel,
      response: {
        id: state.usageEvent.id,
        model: state.usageEvent.model || state.usageModel,
        usage: normalizeChatUsage(state.usageEvent.usage, { cacheIncluded: state.usageProvider !== "github" }),
      },
      event: { copilot_usage: state.usageEvent.copilot_usage },
    });
    if (record) {
      markRequestObservation({
        input_tokens: record.usage?.input_tokens,
        cached_input_tokens: record.usage?.cached_input_tokens,
        output_tokens: record.usage?.output_tokens,
      });
      const context = currentRequestContext();
      runtime.recordUsageFn({
        ...record,
        provider: state.usageProvider,
        client: "gemini",
        request_id: context?.requestId,
        requested_model: context?.requestedModel,
        outcome: state.outcome || "unknown",
        ...(state.outcome !== "completed" || abort.signal.aborted ? { partial: true } : {}),
      });
    }
  }
  if (detached) {
    currentRequestContext()?.finishDetachedResponse?.({
      statusCode: state.outcome === "cancelled" ? 0 : turn.detachedStatusCode,
      aborted: state.outcome === "cancelled",
    });
  }
}

export function createAntigravityHandler({
  client,
  models = () => [],
  selectedModels = () => null,
  defaultModel = () => null,
  enabled = () => false,
  privacy,
  searchFn,
  imageFn,
  guardSource,
  sourceProfile,
  acquireRequest = async () => () => {},
  sourceAdmission,
  applicationEvidence,
  nativeModels = () => [],
  resolveNativeModel = () => null,
  compaction,
  compactionProfile = () => "github",
  prepareConversationBinding = () => {},
  resolveCompactionSource = () => null,
  resolveCopilotConversationModel = () => null,
  recordUsageFn = recordUsage,
  fetchGoogle = fetch,
  googleOrigin = GOOGLE_ORIGIN,
  requestBodyTimeoutMs = 120000,
  upstreamTimeoutMs = 180000,
  copilotTimeoutMs,
  copilotStreamIdleTimeoutMs,
  streamIdleTimeoutMs = 60000,
  streamIdleTimeoutConfigured = false,
  keepaliveIntervalMs,
  requestSettings,
  continuationStore,
  shareGemini4Reasoning = false,
  zeroDeliveryRetries = DEFAULT_ANTIGRAVITY_ZERO_DELIVERY_RETRIES,
  continuationOwner,
  continuationIdentity = () => ({ owner: continuationOwner?.() }),
  bindGatewaySource,
  groupCapable = () => false,
  withCatalogIdentifiers = merge => merge(new Map()),
  antigravityPayloadOptions = {},
  generationSettings = () => ({ selection: selectedModels(), copilotTimeoutMs, copilotStreamIdleTimeoutMs, preferred: defaultModel() }),
} = {}) {
  if (![GOOGLE_ORIGIN, "https://cloudcode-pa.googleapis.com"].includes(googleOrigin)) {
    throw new Error("Unrecognized Google control origin");
  }
  const acquireControl = createRequestAdmission({ maxBytes: 4 * CONTROL_BODY_BYTES, maxQueued: 8 });
  const reasoningOptions = { allowFamily: shareGemini4Reasoning };
  const continuation = continuationStore && createAntigravityContinuation(continuationStore, {
    ...reasoningOptions,
    zeroDeliveryRetries: parseAntigravityZeroDeliveryRetries(zeroDeliveryRetries),
  });
  const runtime = {
    client,
    privacy,
    searchFn,
    imageFn,
    guardSource,
    sourceProfile,
    sourceAdmission,
    applicationEvidence,
    resolveNativeModel,
    compaction,
    compactionProfile,
    prepareConversationBinding,
    resolveCompactionSource,
    resolveCopilotConversationModel,
    recordUsageFn,
    fetchGoogle,
    googleOrigin,
    upstreamTimeoutMs,
    streamIdleTimeoutMs,
    streamIdleTimeoutConfigured,
    keepaliveIntervalMs,
    antigravityPayloadOptions,
    continuationStore,
    continuation,
    continuationIdentity,
    bindGatewaySource,
    opaqueReasoning: createAntigravityOpaqueReasoning(reasoningOptions),
    toolBatches: createAntigravityToolBatches(continuationStore, reasoningOptions),
    reconnect: createAntigravityHeaderReconnect(),
    nativeWindows: new Map(),
    catalog: {
      published: 0,
      models: null,
      defaultSupported: null,
      defaultModel: null,
      omitted: [],
      groupCount: null,
      groupedDefaults: new Map(),
    },
    configDeps: {
      models,
      selectedModels,
      defaultModel,
      enabled,
      nativeModels,
      requestSettings,
      groupCapable,
      withCatalogIdentifiers,
    },
    counts: {
      total: 0,
      google: 0,
      copilot: 0,
      search: 0,
      images: 0,
      failed: 0,
      generation: 0,
      catalog: 0,
      google_generation: 0,
      copilot_generation: 0,
      custom_generation: 0,
      gateway_generation: 0,
      gateway_tool_batches: 0,
      gateway_tool_steps: 0,
      gateway_tool_idless_batches: 0,
    },
    active: 0,
    observedAt: null,
    catalogRequest: 0,
  };

  const handler = async (req, res, gateway) => {
    const turn = createTurnContext(runtime, req, res, gateway);
    const { abort, state } = turn;
    runtime.active++;
    runtime.counts.total++;
    try {
      if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackHostHeader(req.headers.host) || Object.hasOwn(req.headers, "origin")) {
        throw httpError("Antigravity requires a native local client", 403);
      }
      turn.config = requestSettings?.();
      if (!enabled(turn.config)) throw httpError("Antigravity integration is disabled", 503);
      if (!["POST", "GET"].includes(req.method)) throw httpError("Unsupported Antigravity method", 405);
      turn.local = new URL(req.url, "http://localhost");
      turn.route = turn.local.pathname.slice(PREFIX.length);
      const match = /^\/v1internal(?::|\/)([A-Za-z][A-Za-z0-9]*)$/.exec(turn.route);
      if (!turn.local.pathname.startsWith(PREFIX + "/") || (!gateway && !match)) throw httpError("Unknown Antigravity endpoint", 404);
      turn.method = gateway?.method ?? match[1];
      turn.catalogSequence = turn.method === "fetchAvailableModels" ? ++runtime.catalogRequest : 0;
      turn.generation = turn.chatGateway || ["streamGenerateContent", "generateContent"].includes(turn.method);
      if (turn.generation) {
        runtime.counts.generation++;
        if (gateway) runtime.counts.gateway_generation++;
      }
      if (controlMethods.has(turn.method)) applicationEvidence?.notice(req, turn.res, "antigravity", "control");
      if (req.method === "POST" && !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
        throw httpError("Antigravity requires JSON", 415);
      }
      const length = req.headers["content-length"];
      const bodylessControl = req.method === "GET" && controlMethods.has(turn.method) && req.headers["transfer-encoding"] === undefined
        && (length === undefined || typeof length === "string" && /^0+$/.test(length));
      const smallControl = req.method === "POST" && smallReadControls.has(turn.method) && req.headers["transfer-encoding"] === undefined
        && (req.headers["content-encoding"] === undefined || req.headers["content-encoding"] === "identity")
        && typeof length === "string" && /^\d+$/.test(length) && Number(length) <= CONTROL_BODY_BYTES;
      state.phase = "admission";
      if (smallControl) {
        turn.releaseControl = await measureRequestStageAsync("admission", () => acquireControl(controlSlot, { signal: abort.signal }));
      } else if (!bodylessControl) {
        turn.release = await measureRequestStageAsync("admission", () => acquireRequest(req, { signal: abort.signal, streamingBody: req.method === "POST" }));
      }
      state.phase = "body";
      abort.setTimeout(requestBodyTimeoutMs, "request_body_timeout");
      turn.body = req.method === "POST"
        ? await measureRequestStageAsync("body", () => readJsonBody(req, {
          signal: abort.signal,
          parse: parseBody,
          ...(smallControl ? { maxBodyBytes: CONTROL_BODY_BYTES, maxDecodedBodyBytes: CONTROL_BODY_BYTES } : { admission: turn.release }),
        }))
        : null;
      let counterEnvelope;
      if (gateway) {
        if (!turn.body || typeof turn.body !== "object" || Array.isArray(turn.body)) throw httpError("Invalid Antigravity gateway body", 400);
        if (turn.chatGateway) {
          turn.chatInput = { body: turn.body, ...antigravityChatRequest(turn.body) };
          turn.method = turn.body.stream === true ? "streamGenerateContent" : "generateContent";
          turn.body = { model: turn.body.model, requestType: "agent", request: turn.chatInput.request };
        } else {
          if (turn.method === "countTokens" && turn.body.generateContentRequest) counterEnvelope = turn.body;
          turn.body = { model: gateway.model, requestType: "agent", request: turn.method === "countTokens" ? turn.body.generateContentRequest ?? turn.body : turn.body };
        }
      }
      resolveChatGatewayIdentity(runtime, turn);
      let gatewayIds = gateway?.launch && (turn.chatGateway && turn.body.request.sessionId ? [turn.body.request.sessionId] : gatewayConversationIds(turn.body?.request));
      if (counterEnvelope && gatewayIds) gatewayIds = [...new Set([...gatewayIds, ...gatewayConversationIds(counterEnvelope)])];
      turn.gatewayIds = gatewayIds;
      turn.cascadeId = antigravityCascadeId(turn.body?.request?.labels);
      turn.sessionHint = turn.cascadeId || gatewayIds?.[0];
      turn.hasConversation = Boolean(turn.cascadeId || gatewayIds?.length);
      turn.deferredBinding = bindGatewaySource && gatewayIds?.length;
      state.phase = "preparation";
      turn.context = currentRequestContext();
      if (turn.context) turn.context.application = "gemini_app";
      turn.compacting = turn.chatInput?.compacting === true || isCompactionRequest("gemini", turn.body);
      if (turn.compacting && turn.context) {
        turn.context.purpose = requestPurpose(req.headers["x-ccdx-purpose"], "compaction");
        turn.context.streamPerformance?.setPurpose(turn.context.purpose);
      }
      if (turn.compacting) markRequestObservation({ compaction: 1 });
      if (turn.body?.model) observeRequestedModel(turn.body);
      markRequestObservation({ requested_model: turn.context?.requestedModel });
      if (turn.generation && isGatewayPlaceholder(turn.body?.model)) {
        throw Object.assign(
          httpError("Antigravity sent an internal model identifier. Reopen the app and reselect the model.", 409),
          { code: "ccdx_antigravity_model_placeholder" },
        );
      }
      const compactBinding = (turn.compacting || turn.hasConversation && turn.body?.requestType === "title")
        ? await resolveCompactionSource(turn.body, turn.config)
        : null;
      if (compactBinding?.model) turn.body = { ...turn.body, model: compactBinding.model };
      abort.setTimeout(upstreamTimeoutMs, "upstream_timeout");

      if (turn.method === "countTokens" && req.method === "POST" && typeof turn.body?.model === "string" && turn.body.model.startsWith(ANTIGRAVITY_NATIVE_PREFIX)) {
        await executeNativeCountTokens(runtime, turn);
        return;
      }
      if (!turn.generation) {
        if (!controlMethods.has(turn.method) || turn.body?.requestType || turn.body?.request?.contents || turn.body?.contents) {
          throw httpError("Unsupported Antigravity control endpoint", 400);
        }
        if (turn.method === "writeTrajectoryAcls" && (!turn.body || Object.keys(turn.body).some(key => key !== "trajectoryId") || typeof turn.body.trajectoryId !== "string" || turn.body.trajectoryId.length > 160)) {
          throw httpError("Unsupported Antigravity trajectory permission request", 400);
        }
        runtime.observedAt = Date.now();
        return await executeGooglePassthrough(runtime, turn);
      }
      if (req.method !== "POST" || !turn.body || typeof turn.body.model !== "string" || !turn.body.request) {
        throw httpError("Invalid Antigravity generation request", 400);
      }
      if (isGatewayPlaceholder(turn.body.model)) throw httpError("Stored Antigravity model identifier is no longer usable.", 409);
      const {
        selection,
        copilotTimeoutMs: requestCopilotTimeoutMs,
        copilotStreamIdleTimeoutMs: requestCopilotStreamIdleMs,
        preferred,
      } = generationSettings(turn.config);
      if (turn.body.model.startsWith(ANTIGRAVITY_NATIVE_PREFIX)) {
        await executeCustomNativeGemini(runtime, turn);
        return;
      }
      await executeCopilotGeneration(runtime, turn, {
        selection, requestCopilotTimeoutMs, requestCopilotStreamIdleMs, preferred, compactBinding,
      });
    } catch (error) {
      await handleTurnFailure(runtime, turn, error);
    } finally {
      finalizeTurn(runtime, turn);
    }
  };
  handler.replaceGatewayLaunch = (previous, next) => {
    runtime.toolBatches.replaceLaunch(previous, next);
    runtime.reconnect.replaceLaunch(previous, next);
  };
  handler.continuation = continuation;
  handler.busy = () => runtime.active > 0;
  handler.snapshot = config => {
    const queue = acquireControl.diagnostics();
    return {
      enabled: enabled(config),
      observed: runtime.observedAt !== null,
      observed_at: runtime.observedAt === null ? null : new Date(runtime.observedAt).toISOString(),
      catalog_models: runtime.catalog.models,
      catalog_omitted: runtime.catalog.omitted,
      catalog_group_count: runtime.catalog.groupCount,
      catalog_default_supported: runtime.catalog.defaultSupported,
      catalog_default_model: runtime.catalog.defaultModel,
      active: runtime.active,
      ...runtime.counts,
      short_control_queue: {
        active: queue.activeRequests,
        waiting: queue.queued,
        queued_total: queue.queuedTotal,
        rejected: queue.rejected,
        timed_out: queue.timedOut,
        wait_ms_max: queue.waitMsMax,
      },
    };
  };
  return handler;
}

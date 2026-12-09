import { randomUUID } from "node:crypto";
import { createRequestAdmission } from "./request-admission.mjs";
import { buildResponsesUsageRecord, recordUsage } from "./usage-store.mjs";
import {
  createRequestAbort,
  abortErrorStatusCode,
  readJsonBody,
  readBoundedResponseText,
  httpError,
  sendJsonError,
  sendUpstreamError,
} from "./http-transport.mjs";
import { upstreamRejectionHeaders } from "./upstream-headers.mjs";
import { isLoopbackAddress, isLoopbackHostHeader } from "./security.mjs";
import {
  antigravityChatRequest,
  chatCheckpoint,
  chatCheckpointPattern,
  retainAntigravityChatMessages,
} from "./antigravity-chat-request.mjs";
import {
  antigravityProtocolNumber,
  antigravityToChat,
  gemini4SmallOutputEffort,
  mergeChatUsage,
  validateAntigravityChatHistory,
} from "./antigravity-chat-bridge.mjs";
import { normalizeCarbonToolSchemas } from "./carbon-tool-schema.mjs";
import { normalizeChatUsage } from "./usage-normalization.mjs";
import { createAntigravityOpaqueReasoning } from "./antigravity-opaque-reasoning.mjs";
import {
  antigravityCascadeId,
  createAntigravityToolBatches,
  gatewayConversationIds,
  gatewayToolBatchAnchor,
} from "./antigravity-tool-batches.mjs";
import {
  appendsAntigravityUserMessage,
  createAntigravityContinuation,
  isAntigravitySourceRejection,
  prepareAntigravityCopilotHistory,
} from "./antigravity-continuation.mjs";
import {
  antigravityReconnectKey,
  antigravityReconnectBusy,
  createAntigravityHeaderReconnect,
} from "./antigravity-header-reconnect.mjs";
import { copilotGatewayHistory } from "./antigravity-history.mjs";
import { continuationError } from "./antigravity-continuation-store.mjs";
import {
  ANTIGRAVITY_MODEL_PREFIX,
  ANTIGRAVITY_NATIVE_PREFIX,
  antigravityCopilotModels,
  copilotPickerGroups,
  isAntigravityGroupVariant,
} from "./antigravity-models.mjs";
import { RUNTIME_DEFAULTS } from "./runtime-config.mjs";
import { currentRequestContext, observeRequestedModel, requestPurpose } from "./request-context.mjs";
import {
  measureRequestStageAsync,
  markUpstreamHeaders,
  markFirstOutput,
  markOutputTokens,
  markRequestObservation,
  markRequestPhase,
  markResponseModel,
  markResponseErrorOrigin,
  markResponseTerminal,
  markToolActivity,
} from "./stream-performance.mjs";
import { isCompactionRequest } from "./context-compaction.mjs";
import { compactionSummarizer } from "./context-compaction-wire.mjs";
import { upstreamProvenNotSent } from "./source-transport.mjs";
import { observeContextSession } from "./context-metrics.mjs";
import { cancelSourceResponse } from "./source-response.mjs";
import {
  CONTROL_BODY_BYTES,
  COPILOT_CONTINUATION_CHANNEL,
  GOOGLE_ORIGIN,
  NEON_TOOL_STREAM_IDLE_MS,
  PREFIX,
  controlMethods,
  controlSlot,
  geminiTerminalDetails,
  groundedSearch,
  isGatewayPlaceholder,
  parseBody,
  passthroughPrivacySession,
  recoverableToolErrors,
  rejectionRetryAt,
  restoreChatGatewayFrame,
  searchQuery,
  smallReadControls,
  terminalContinuationErrors,
} from "./antigravity-handler-helpers.mjs";
import {
  executeCustomNativeGemini,
  executeGooglePassthrough,
  executeNativeCountTokens,
} from "./antigravity-native-execution.mjs";
import {
  deliverCopilotJsonReply,
  deliverCopilotStreamReply,
} from "./antigravity-copilot-stream.mjs";

export { restoreChatGatewayFrame };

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
  continuationOwner,
  continuationIdentity = () => ({ owner: continuationOwner?.() }),
  bindGatewaySource,
  groupCapable = () => false,
  withCatalogIdentifiers = merge => merge(new Map()),
  generationSettings = () => ({ selection: selectedModels(), copilotTimeoutMs, copilotStreamIdleTimeoutMs, preferred: defaultModel() }),
} = {}) {
  if (![GOOGLE_ORIGIN, "https://cloudcode-pa.googleapis.com"].includes(googleOrigin)) {
    throw new Error("Unrecognized Google control origin");
  }
  const acquireControl = createRequestAdmission({ maxBytes: 4 * CONTROL_BODY_BYTES, maxQueued: 8 });
  const reasoningOptions = { allowFamily: shareGemini4Reasoning };
  const opaqueReasoning = createAntigravityOpaqueReasoning(reasoningOptions);
  const toolBatches = createAntigravityToolBatches(continuationStore, reasoningOptions);
  const continuation = continuationStore && createAntigravityContinuation(continuationStore, reasoningOptions);
  const reconnect = createAntigravityHeaderReconnect();
  let active = 0, observedAt = null, catalogRequest = 0;
  const nativeWindows = new Map();
  const catalog = {
    published: 0,
    models: null,
    defaultSupported: null,
    defaultModel: null,
    omitted: [],
    groupCount: null,
    groupedDefaults: new Map(),
  };
  const configDeps = {
    models,
    selectedModels,
    defaultModel,
    enabled,
    nativeModels,
    requestSettings,
    groupCapable,
    withCatalogIdentifiers,
  };
  const counts = {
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
  };

  const handler = async (req, res, gateway) => {
    const chatGateway = gateway?.method === "chat-completions";
    const physicalResponse = res;
    const onPrivacyWarmCancel = cancel => {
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
    const handoff = gateway && continuation ? reconnect.channel(res) : null;
    if (handoff) {
      res = handoff.response;
      currentRequestContext()?.trackResponse?.(res);
    }
    const startedAt = performance.timeOrigin + performance.now();
    const abort = createRequestAbort(req, res);
    let release = () => {}, releaseControl, body, request, preparedHistory, converted, failedStreamResponse, copilotResponseHeaders, detachedStatusCode = 0;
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
    };
    const releaseInput = () => {
      body = null;
      request = null;
      preparedHistory = null;
      if (converted) converted.chat = null;
      if (state.session) state.session.body = null;
      const done = release;
      release = () => {};
      done();
    };
    const recordTerminal = (value, details) => {
      markResponseTerminal(value, details);
      handoff?.notifyTerminal?.(value, details);
    };
    const confirmBinding = async restoreTimeoutMs => {
      if (state.outcome === "completed" && state.commitBinding && !abort.signal.aborted) {
        abort.clearTimeout();
        try {
          return await state.commitBinding(abort.signal);
        } finally {
          if (restoreTimeoutMs && !abort.signal.aborted) abort.setTimeout(restoreTimeoutMs, "stream_idle_timeout");
        }
      }
    };
    const captureUsage = (event, usage = mergeChatUsage(null, event?.usage)) => {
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
    active++;
    counts.total++;
    try {
      if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackHostHeader(req.headers.host) || Object.hasOwn(req.headers, "origin")) {
        throw httpError("Antigravity requires a native local client", 403);
      }
      const config = requestSettings?.();
      if (!enabled(config)) throw httpError("Antigravity integration is disabled", 503);
      if (!["POST", "GET"].includes(req.method)) throw httpError("Unsupported Antigravity method", 405);
      const local = new URL(req.url, "http://localhost");
      const route = local.pathname.slice(PREFIX.length);
      const match = /^\/v1internal(?::|\/)([A-Za-z][A-Za-z0-9]*)$/.exec(route);
      if (!local.pathname.startsWith(PREFIX + "/") || (!gateway && !match)) throw httpError("Unknown Antigravity endpoint", 404);
      let method = gateway?.method ?? match[1];
      const catalogSequence = method === "fetchAvailableModels" ? ++catalogRequest : 0;
      const generation = chatGateway || ["streamGenerateContent", "generateContent"].includes(method);
      if (generation) {
        counts.generation++;
        if (gateway) counts.gateway_generation++;
      }
      if (controlMethods.has(method)) applicationEvidence?.notice(req, res, "antigravity", "control");
      if (req.method === "POST" && !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
        throw httpError("Antigravity requires JSON", 415);
      }
      const length = req.headers["content-length"];
      const bodylessControl = req.method === "GET" && controlMethods.has(method) && req.headers["transfer-encoding"] === undefined
        && (length === undefined || typeof length === "string" && /^0+$/.test(length));
      const smallControl = req.method === "POST" && smallReadControls.has(method) && req.headers["transfer-encoding"] === undefined
        && (req.headers["content-encoding"] === undefined || req.headers["content-encoding"] === "identity")
        && typeof length === "string" && /^\d+$/.test(length) && Number(length) <= CONTROL_BODY_BYTES;
      state.phase = "admission";
      if (smallControl) {
        releaseControl = await measureRequestStageAsync("admission", () => acquireControl(controlSlot, { signal: abort.signal }));
      } else if (!bodylessControl) {
        release = await measureRequestStageAsync("admission", () => acquireRequest(req, { signal: abort.signal, streamingBody: req.method === "POST" }));
      }
      state.phase = "body";
      abort.setTimeout(requestBodyTimeoutMs, "request_body_timeout");
      body = req.method === "POST"
        ? await measureRequestStageAsync("body", () => readJsonBody(req, {
          signal: abort.signal,
          parse: parseBody,
          ...(smallControl ? { maxBodyBytes: CONTROL_BODY_BYTES, maxDecodedBodyBytes: CONTROL_BODY_BYTES } : { admission: release }),
        }))
        : null;
      let counterEnvelope, chatInput, chatIdentity;
      if (gateway) {
        if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError("Invalid Antigravity gateway body", 400);
        if (chatGateway) {
          chatInput = { body, ...antigravityChatRequest(body) };
          method = body.stream === true ? "streamGenerateContent" : "generateContent";
          body = { model: body.model, requestType: "agent", request: chatInput.request };
        } else {
          if (method === "countTokens" && body.generateContentRequest) counterEnvelope = body;
          body = { model: gateway.model, requestType: "agent", request: method === "countTokens" ? body.generateContentRequest ?? body : body };
        }
      }
      const generationReply = reply => gateway ? reply : { response: reply };
      const checkpointRef = chatInput && chatCheckpoint(chatInput.body.messages);
      if (chatInput && continuationStore && (chatInput.anchor || chatInput.groups.length || checkpointRef)) {
        const { owner, previousOwner } = continuationIdentity();
        if (!owner) throw httpError("The Copilot account is unavailable for the Chat gateway", 503);
        const chatCopilot = typeof body.model === "string" && body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX);
        const channel = chatCopilot ? COPILOT_CONTINUATION_CHANNEL : undefined;
        let legacyModels;
        const chatConversation = id => {
          const current = continuationStore.conversation(owner, body.model, [id], previousOwner, { channel });
          if (current.matched || !channel) return current;
          legacyModels ??= antigravityCopilotModels(models(config)).map(model => model.id);
          return continuationStore.conversation(owner, body.model, [id], previousOwner, { channel, legacyModels });
        };
        const fromCheckpoint = checkpointRef && chatConversation("chat-checkpoint:" + checkpointRef);
        if (fromCheckpoint && !fromCheckpoint.matched) throw continuationError("history_unverified", "Antigravity could not verify this Chat checkpoint.");
        const anchorId = chatInput.anchor ? "chat:" + continuationStore.fingerprint("chat-conversation-anchor", chatInput.anchor) : null;
        const anchoredByAnchor = anchorId ? chatConversation(anchorId) : null;
        const fromTools = continuation.scopeForChat(owner, body.model, chatInput.groups, { acceptCopilotModel: chatCopilot });
        const chatId = anchorId || "chat:" + continuationStore.fingerprint("chat-tool-scope", fromTools || fromCheckpoint.scope);
        const anchored = anchoredByAnchor || chatConversation(chatId);
        const known = [fromTools, fromCheckpoint?.scope, anchored.matched ? anchored.scope : null].filter(Boolean);
        if (new Set(known).size > 1) throw continuationError("conversation_conflict", "The Chat history contains conflicting conversation evidence.");
        chatIdentity = { scope: known[0] ?? anchored.scope, aliases: [...anchored.aliases, ...(fromCheckpoint?.aliases ?? [])], owner };
        body.request.sessionId = chatId;
      } else if (chatInput?.groups.length) {
        throw continuationError("conversation_missing", "Antigravity could not verify the conversation of these Chat tool results.");
      }
      let gatewayIds = gateway?.launch && (chatGateway && body.request.sessionId ? [body.request.sessionId] : gatewayConversationIds(body?.request));
      if (counterEnvelope && gatewayIds) gatewayIds = [...new Set([...gatewayIds, ...gatewayConversationIds(counterEnvelope)])];
      const cascadeId = antigravityCascadeId(body?.request?.labels);
      const sessionHint = cascadeId || gatewayIds?.[0];
      const hasConversation = Boolean(cascadeId || gatewayIds?.length);
      const deferredBinding = bindGatewaySource && gatewayIds?.length;
      const checkSource = source => guardSource?.(body, source, abort.signal, gatewayIds, deferredBinding ? { checkOnly: true, deferBind: true } : undefined);
      const bindAndDispatch = (source, expected, dispatch, ids = gatewayIds) => {
        if (!bindGatewaySource || !ids?.length) return dispatch();
        return bindGatewaySource(body, source, abort.signal, ids, { expectedProfile: expected }).then(profile => {
          abort.signal.throwIfAborted();
          if (profile !== expected) throw httpError("The Antigravity conversation source changed before dispatch", 409);
          return dispatch();
        });
      };
      const takeOverGateway = async (key, identity, value, aliases, authorize, alternateKey) => {
        let waiting = reconnect.find(gateway.launch, key), predecessor;
        if (!waiting && alternateKey) {
          predecessor = reconnect.predecessor(gateway.launch, identity);
          if (predecessor) waiting = reconnect.find(gateway.launch, alternateKey());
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
              ? () => continuationStore.change(identity.scope, identity.journalOwner ?? identity.owner, db => db.bindAliases(aliases, { createScope: true }))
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
          releaseInput();
          await attached;
          return true;
        }
        predecessor ??= reconnect.predecessor(gateway.launch, identity);
        if (predecessor) {
          markRequestObservation({ reconnect_request_id: predecessor.requestId });
          const superseded = predecessor.retireDetached(identity, turn => appendsAntigravityUserMessage(value, turn));
          if (!superseded) throw antigravityReconnectBusy(predecessor.requestId);
          await superseded;
          abort.signal.throwIfAborted();
        }
        return false;
      };
      state.phase = "preparation";
      const context = currentRequestContext();
      if (context) context.application = "gemini_app";
      const compacting = chatInput?.compacting === true || isCompactionRequest("gemini", body);
      if (compacting && context) {
        context.purpose = requestPurpose(req.headers["x-ccdx-purpose"], "compaction");
        context.streamPerformance?.setPurpose(context.purpose);
      }
      if (compacting) markRequestObservation({ compaction: 1 });
      if (body?.model) observeRequestedModel(body);
      markRequestObservation({ requested_model: context?.requestedModel });
      if (generation && isGatewayPlaceholder(body?.model)) {
        throw Object.assign(
          httpError("Antigravity sent an internal model identifier. Reopen the app and reselect the model.", 409),
          { code: "ccdx_antigravity_model_placeholder" },
        );
      }
      const compactBinding = (compacting || hasConversation && body?.requestType === "title")
        ? await resolveCompactionSource(body, config)
        : null;
      if (compactBinding?.model) body = { ...body, model: compactBinding.model };
      abort.setTimeout(upstreamTimeoutMs, "upstream_timeout");

      const runGooglePassthrough = () => executeGooglePassthrough({
        req,
        res,
        state,
        body,
        method,
        generation,
        compacting,
        context,
        sessionHint,
        route,
        local,
        catalogSequence,
        abort,
        counts,
        catalog,
        nativeWindows,
        configDeps,
        compaction,
        sourceAdmission,
        applicationEvidence,
        fetchGoogle,
        googleOrigin,
        upstreamTimeoutMs,
        streamIdleTimeoutMs,
        releaseInput,
        captureUsage,
        confirmBinding,
        recordTerminal,
      });

      if (method === "countTokens" && req.method === "POST" && typeof body?.model === "string" && body.model.startsWith(ANTIGRAVITY_NATIVE_PREFIX)) {
        await executeNativeCountTokens({
          res,
          state,
          body,
          config,
          gatewayIds,
          cascadeId,
          abort,
          resolveNativeModel,
          guardSource,
          privacy,
          onPrivacyWarmCancel,
          upstreamTimeoutMs,
          releaseInput,
        });
        return;
      }
      if (!generation) {
        if (!controlMethods.has(method) || body?.requestType || body?.request?.contents || body?.contents) {
          throw httpError("Unsupported Antigravity control endpoint", 400);
        }
        if (method === "writeTrajectoryAcls" && (!body || Object.keys(body).some(key => key !== "trajectoryId") || typeof body.trajectoryId !== "string" || body.trajectoryId.length > 160)) {
          throw httpError("Unsupported Antigravity trajectory permission request", 400);
        }
        observedAt = Date.now();
        return await runGooglePassthrough();
      }
      if (req.method !== "POST" || !body || typeof body.model !== "string" || !body.request) {
        throw httpError("Invalid Antigravity generation request", 400);
      }
      if (isGatewayPlaceholder(body.model)) throw httpError("Stored Antigravity model identifier is no longer usable.", 409);
      const {
        selection,
        copilotTimeoutMs: requestCopilotTimeoutMs,
        copilotStreamIdleTimeoutMs: requestCopilotStreamIdleMs,
        preferred,
      } = generationSettings(config);
      if (body.model.startsWith(ANTIGRAVITY_NATIVE_PREFIX)) {
        await executeCustomNativeGemini({
          req,
          res,
          state,
          body,
          config,
          method,
          gateway,
          handoff,
          compacting,
          context,
          sessionHint,
          gatewayIds,
          hasConversation,
          deferredBinding,
          startedAt,
          abort,
          counts,
          reconnect,
          continuation,
          continuationStore,
          resolveNativeModel,
          checkSource,
          prepareConversationBinding,
          takeOverGateway,
          bindAndDispatch,
          privacy,
          onPrivacyWarmCancel,
          compaction,
          applicationEvidence,
          upstreamTimeoutMs,
          streamIdleTimeoutMs,
          keepaliveIntervalMs,
          generationReply,
          releaseInput,
          captureUsage,
          confirmBinding,
          recordTerminal,
        });
        return;
      }

      const copilotCatalog = models(config);
      const copilotModels = antigravityCopilotModels(copilotCatalog);
      const direct = copilotModels.find(model => model.id === body.model);
      let previousModelPromise;
      const previousCopilotModel = () => hasConversation
        ? (previousModelPromise ??= Promise.resolve(resolveCopilotConversationModel(body)))
        : Promise.resolve(null);
      let selectedId = body.model;
      if (!direct && body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX)) {
        const effort = body.request?.generationConfig?.thinkingConfig?.thinkingLevel;
        if (effort === undefined) {
          const previous = !gateway && hasConversation && body.requestType === "agent" ? await previousCopilotModel() : null;
          if (isAntigravityGroupVariant(body.model, previous)) {
            if (!copilotModels.some(row => row.id === previous) || (selection !== null && !selection.includes(previous))) {
              throw httpError("This conversation's previous Copilot reasoning level is unavailable. Select an available reasoning level in the original Antigravity conversation.", 503);
            }
            selectedId = previous;
          } else {
            selectedId = catalog.groupedDefaults.get(body.model) ?? selectedId;
          }
        } else {
          const group = copilotPickerGroups(copilotModels, copilotCatalog).find(group => group.id === body.model);
          if (group) {
            const level = typeof effort === "string" ? effort.toLowerCase() : null;
            selectedId = group.rows.find(row => row.effort === level)?.id;
            if (!selectedId) throw httpError("Unsupported Antigravity reasoning level", 400);
          }
        }
      }
      const candidate = direct ?? (selectedId === body.model ? null : copilotModels.find(model => model.id === selectedId));
      const selected = candidate && (selection === null || selection.includes(candidate.id)) ? candidate : null;
      if ((body.requestType === "agent" || compactBinding?.source === "google") && !selected) {
        if (gateway) throw httpError("The selected Antigravity gateway model is unavailable", 503);
        if (body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX)) throw httpError("The selected Copilot model is unavailable", 503);
        const hasSession = body.requestType === "agent" || cascadeId;
        const profile = hasSession ? await guardSource?.(body, "google", abort.signal) : undefined;
        if (body.requestType === "agent") state.commitBinding = prepareConversationBinding(body, "google", profile, startedAt);
        return await runGooglePassthrough();
      }
      if (!copilotModels.length) throw httpError("Copilot access for Antigravity is paused or unavailable", 503);
      observedAt = Date.now();
      counts.copilot++;
      if (context) {
        context.provider = "github";
        context.streamPerformance?.setProvider?.("github");
      }
      observeContextSession(null, { session_id: sessionHint }, { profileId: () => "github:codex" }, "chat");
      context?.streamPerformance?.observeToolInput?.(chatInput ? chatInput.body : body.request, chatInput ? "chat" : "gemini");
      request = body.request;
      if (body.requestType === "web_search") {
        counts.search++;
        if (!searchFn) throw httpError("Copilot search is unavailable", 503);
        const query = searchQuery(request);
        const input = { id: randomUUID(), commands: { search_query: [{ q: query }] } };
        state.session = privacy?.prepareSession
          ? await privacy.prepareSession(input, { protocol: "search", client: "gemini", signal: abort.signal, onPrivacyWarmCancel })
          : passthroughPrivacySession(input);
        const response = await searchFn(state.session.body, { signal: abort.signal });
        if (!response.ok) {
          await cancelSourceResponse(response).catch(() => {});
          throw httpError("Copilot search was refused (HTTP " + response.status + ")", response.status);
        }
        const result = state.session.restoreValue(JSON.parse(await readBoundedResponseText(response, { maxBytes: 8 * 1024 * 1024, signal: abort.signal, label: "Copilot search" })));
        recordTerminal("completed", { origin: "upstream_response" });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ response: groundedSearch(result, query) }));
        return;
      }
      if (body.requestType === "image_gen") {
        counts.images++;
        if (!imageFn) throw httpError("Copilot image generation is unavailable", 503);
        const response = await imageFn(request, { signal: abort.signal });
        recordTerminal("completed", { origin: "upstream_response" });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ response }));
        return;
      }
      if (!["agent", "checkpoint", "summarization", "title"].includes(body.requestType)) {
        throw httpError("Unsupported Antigravity inference type", 400);
      }
      const bound = body.requestType === "agent" || compactBinding && !compactBinding.background;
      let target = selected;
      if (!bound) {
        target = copilotModels.find(model => model.model === "gemini-4-carbon" && model.effort === "low");
        if (!target) {
          const eligible = copilotModels.filter(model => selection === null || selection.includes(model.id));
          const preferredEntry = eligible.find(model => model.id === preferred);
          target = (preferredEntry && eligible.find(model => model.model === preferredEntry.model && model.effort === "low"))
            || preferredEntry || eligible.find(model => model.effort === "low") || eligible[0];
        }
      }
      if (!target) {
        throw httpError(
          bound ? "The conversation model is unavailable for Antigravity" : "No eligible Copilot model is available for Antigravity background tasks",
          503,
        );
      }
      const stream = method === "streamGenerateContent";
      state.usageModel = target.model;
      state.usageMode = stream ? "sse" : "json";
      state.usageProvider = "github";
      markResponseModel(target.model);
      if (gateway && !Array.isArray(request.contents)) throw httpError("Invalid Antigravity conversation history", 400);
      const gatewaySession = gatewayIds?.[0];
      const agent = body.requestType === "agent" && !(chatGateway && compacting);
      const readOnly = !agent && (chatGateway && compacting || compactBinding?.source === "github");
      const bindingIds = gatewayIds?.length
        ? gatewayIds
        : !gateway && hasConversation ? gatewayConversationIds(request).filter(id => id.startsWith("cascade:")) : [];
      const journalIds = gateway || /^Bearer \S+$/i.test(req.headers.authorization || "") ? bindingIds : [];
      const profile = agent && (!gateway || hasConversation) || readOnly
        ? await guardSource?.(body, "github", abort.signal, bindingIds, bindGatewaySource && bindingIds.length ? { checkOnly: true, deferBind: agent } : undefined)
        : undefined;
      const verifiedProfile = profile || (gatewaySession && sourceProfile?.("github"));
      const gatewayProfile = (agent || readOnly) && journalIds.length && sourceProfile?.("github");
      const ownerInfo = gatewayProfile && continuation ? continuationIdentity() : null;
      const owner = ownerInfo ? ownerInfo.owner : gatewayProfile;
      const ownsCopilotTurn = () => {
        const current = continuationIdentity();
        return current.owner === owner || current.previousOwner === owner;
      };
      const previousModel = owner && !chatIdentity && journalIds.length && continuationStore ? await previousCopilotModel() : null;
      const legacyModels = previousModel && previousModel !== target.id ? [previousModel] : [];
      let identity = owner && (chatIdentity ?? continuationStore?.conversation(owner, target.id, journalIds, ownerInfo?.previousOwner, {
        channel: COPILOT_CONTINUATION_CHANNEL,
        legacyModels,
      }));
      if (!chatGateway && gateway && identity && !identity.existing) {
        const groups = request.contents.flatMap(item => {
          const calls = item?.parts?.flatMap(part => part?.functionCall ? [part.functionCall] : []) ?? [];
          return calls.length && calls.every(call => typeof call.id === "string" && call.id) ? [calls] : [];
        });
        if (groups.length) {
          const shared = continuation.scopeForChat(owner, target.id, groups, { missingAllowed: true, acceptCopilotModel: true });
          if (shared) identity = { ...identity, scope: shared };
        }
      }
      if (chatIdentity && chatIdentity.owner !== owner) {
        throw httpError("The Copilot account changed during Antigravity continuation", 409);
      }
      const batchScope = agent && (identity?.scope || (gatewaySession && owner && gatewayProfile !== "codex:"
        ? JSON.stringify([owner, COPILOT_CONTINUATION_CHANNEL, gatewaySession])
        : null));
      const allowInterruption = agent;
      const reconnectable = handoff && allowInterruption && batchScope;
      if (Array.isArray(request.contents)) {
        preparedHistory = copilotGatewayHistory(request.contents);
        if (continuation && (batchScope || readOnly && identity)) {
          preparedHistory = prepareAntigravityCopilotHistory(request.contents, preparedHistory);
        }
      }
      const keyForOwner = identityOwner => (stream ? "" : "generateContent:") + antigravityReconnectKey(
        identityOwner,
        gatewayProfile,
        batchScope,
        target.id,
        preparedHistory?.digest ? { ...request, contents: preparedHistory.digest } : request,
      );
      const reconnectKey = reconnectable ? keyForOwner(owner) : null;
      const previousDispatchKey = reconnectKey && ownerInfo?.previousOwner ? () => keyForOwner(ownerInfo.previousOwner) : undefined;
      const reconnectIdentity = reconnectKey && {
        owner: gatewayProfile,
        journalOwner: owner,
        ids: gatewayIds,
        scope: batchScope,
        requestId: currentRequestContext()?.requestId,
      };
      if (reconnectKey && await takeOverGateway(reconnectKey, reconnectIdentity, request, identity?.aliases, async () => {
        const currentProfile = await guardSource?.(body, "github", abort.signal, gatewayIds);
        if (currentProfile && currentProfile !== gatewayProfile) {
          throw httpError("The Copilot account changed during Antigravity continuation", 409);
        }
      }, previousDispatchKey)) {
        return;
      }
      const resolvedPreviousModel = previousModel ?? (identity && preparedHistory ? await previousCopilotModel() : null);
      const legacyRecovery = Boolean(identity && preparedHistory && resolvedPreviousModel);
      state.continued = batchScope && continuation?.prepare(batchScope, owner, request, identity?.aliases, allowInterruption, reconnectKey, {
        trackResponseHeaders: stream,
        history: preparedHistory,
        previousDispatchKey,
        legacyRecovery,
        codeAssist: true,
        allowUnframedRecoveryTools: Boolean(gateway && !chatGateway),
        model: target.id,
        upstreamModel: target.model,
        previousModel: resolvedPreviousModel,
      });
      const continued = state.continued;
      const inspection = readOnly && identity && continuation.prepare(identity.scope, owner, request, undefined, false, undefined, {
        history: preparedHistory,
        inspectOnly: true,
        legacyRecovery,
        codeAssist: true,
        model: target.id,
        upstreamModel: target.model,
        previousModel: resolvedPreviousModel,
      });
      const toolHistory = continued || inspection;
      if (toolHistory) {
        request = toolHistory.request;
        toolHistory.request = null;
      } else if (preparedHistory) {
        request = { ...request, contents: preparedHistory.contents };
      }
      preparedHistory = null;
      if (readOnly || compacting) request = { ...request, tools: [], toolConfig: { functionCallingConfig: { mode: "NONE" } } };
      const batchModel = { model: target.id, upstreamModel: target.model, previousModel: resolvedPreviousModel };
      let batch = chatGateway
        ? { request }
        : toolBatches.resume(gateway?.launch, batchScope, request, continued && owner, continued?.recovering, continued?.legacyHistory, allowInterruption, batchModel);
      if (batch.interruption) {
        request = continued.interruptSerialBatch(batch.interruption);
        batch = toolBatches.resume(gateway.launch, batchScope, request, owner, continued.recovering, undefined, false, batchModel);
      }
      continued?.releaseHistory?.();
      const batchAnchor = batchScope && request.tools?.length ? (continued?.anchor || gatewayToolBatchAnchor(request)) : null;
      const startToolBatch = (calls, opaque, records, id) => {
        const first = toolBatches.stage(handoff?.launch ?? gateway.launch, batchScope, batchAnchor, calls, opaque, records && { records, id });
        counts.gateway_tool_batches++;
        return first;
      };
      if (batch.call) {
        const currentProfile = (hasConversation ? await guardSource?.(body, "github", abort.signal, gatewayIds) : undefined) ?? sourceProfile?.("github");
        if (currentProfile !== gatewayProfile || continued && !ownsCopilotTurn()) {
          throw httpError("The Copilot account changed during Antigravity continuation", 409);
        }
        abort.signal.throwIfAborted();
        batch.claim?.();
        releaseInput();
        counts.generation--;
        if (gateway) counts.gateway_generation--;
        counts.copilot--;
        counts.gateway_tool_steps++;
        markRequestPhase("local_replay");
        markRequestObservation({ gateway_tool_batch_replay: 1 });
        const content = { candidates: [{ index: 0, content: { role: "model", parts: [{ functionCall: batch.call }] } }] };
        markToolActivity(content, "gemini");
        markFirstOutput("delta");
        state.outcome = "completed";
        recordTerminal(state.outcome, geminiTerminalDetails("STOP", { hasToolCalls: true, origin: "local_replay" }));
        const terminal = { candidates: [{ index: 0, finishReason: "STOP" }] };
        if (stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          res.end("data: " + JSON.stringify(content) + "\n\ndata: " + JSON.stringify(terminal) + "\n\n");
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ candidates: [{ ...content.candidates[0], finishReason: "STOP" }] }));
        }
        return;
      }
      request = chatGateway ? batch.request : toolHistory?.restoreSettledHistory?.(batch.request) || batch.request;
      const neonTextRecovery = gateway && !chatGateway && !compacting && target.model === "gemini-4-neon" && continued?.recovering
        && request.toolConfig?.functionCallingConfig?.mode === "NONE" && body.request.tools?.length;
      if (neonTextRecovery) request = { ...request, tools: body.request.tools };
      const { verifies, attachReasoning, claim } = batch;
      batch = null;
      const conversation = gatewaySession || cascadeId;
      const scope = !toolHistory && !gateway && agent && typeof verifiedProfile === "string" && verifiedProfile
        && typeof conversation === "string" && conversation.length > 0 && conversation.length <= 160
        ? [verifiedProfile, conversation]
        : null;
      const opaqueTurns = new Map();
      const opaqueKey = ids => JSON.stringify(ids.sort());
      const verifyTools = parts => {
        const verifiedBatch = verifies?.(parts) === true;
        if (toolHistory) return toolHistory.verifyTools?.(parts, verifiedBatch) || verifiedBatch;
        if (!scope || !opaqueReasoning.hasToolTurns()) return verifiedBatch;
        const calls = parts.flatMap(part => part?.functionCall ? [part.functionCall] : []);
        const matched = opaqueReasoning.recoverToolTurn(scope, calls);
        if (matched) opaqueTurns.set(opaqueKey(calls.map(call => call.id || matched.get(call))), true);
        return matched;
      };
      const modelEfforts = [...new Set(copilotModels.filter(model => model.model === target.model && model.effort).map(model => model.effort))];
      const bridgeEfforts = (!bound || !target.effort) && modelEfforts.includes("low")
        ? [...new Set([...(target.effort ? [target.effort] : []), "low"])]
        : target.effort ? [target.effort] : [];
      if (chatInput) {
        validateAntigravityChatHistory(request, { verifyTools, allowsUnansweredTool: inspection?.allowsUnansweredTool });
        const retained = retainAntigravityChatMessages(chatInput.body, chatInput.request.contents, request.contents);
        const { messages, model: _model, reasoning_effort: _effort, user: _user, metadata: _metadata, ...wire } = retained;
        const neonChatTextRecovery = gateway && chatGateway && !compacting && target.model === "gemini-4-neon" && continued?.recovering
          && request.toolConfig?.functionCallingConfig?.mode === "NONE" && Array.isArray(wire.tools) && wire.tools.length > 0;
        const permitted = request.tools?.length !== 0 ? wire.tools : undefined;
        if (permitted !== undefined && !Array.isArray(permitted)) throw httpError("Invalid Chat tool list", 400);
        const originalNames = new Map((permitted || []).map(tool => [tool.function?.name, tool.function?.name]).filter(([name]) => typeof name === "string"));
        if (permitted?.some(tool => !originalNames.has(tool.function?.name))) throw httpError("Invalid Chat tools", 400);
        const chatMaxTokens = antigravityProtocolNumber(wire.max_completion_tokens ?? wire.max_tokens);
        const chatEffort = gemini4SmallOutputEffort(target.model, chatMaxTokens, {
          effort: target.effort,
          explicitThinking: typeof _effort === "string" && _effort.length > 0,
          background: !bound,
          reasoningEfforts: modelEfforts,
        });
        converted = {
          originalNames,
          chat: {
            ...wire,
            messages: messages.map(message => {
              const marker = typeof message.content === "string" && message.content.includes("<!--ccdx-chat:");
              if (!marker && !Object.hasOwn(message, "reasoning_opaque")) return message;
              const { reasoning_opaque, ...value } = message;
              if (marker) value.content = value.content.replace(chatCheckpointPattern, "");
              return value;
            }),
            model: target.model,
            ...(chatEffort ? { reasoning_effort: chatEffort } : {}),
          },
        };
        if (neonChatTextRecovery) {
          converted.chat.tools = wire.tools;
          converted.chat.tool_choice = "none";
        } else if (!permitted?.length) {
          delete converted.chat.tools;
          delete converted.chat.tool_choice;
        }
        chatInput = null;
      } else {
        converted = antigravityToChat(request, {
          model: target.model,
          effort: target.effort,
          reasoningEfforts: bridgeEfforts,
          stream,
          verifyTools,
          allowsUnansweredTool: inspection?.allowsUnansweredTool,
          background: !bound,
        });
      }
      if (target.model === "gemini-4-carbon" && Array.isArray(converted.chat?.tools) && converted.chat.tools.length) {
        converted.chat = normalizeCarbonToolSchemas(converted.chat);
      }
      const checkpoint = inspection?.checkpointChat?.(converted.chat, compacting);
      if (checkpoint) converted.chat = checkpoint.chat;
      if (continued?.resumeCheckpoint) converted.chat = continued.resumeCheckpoint(converted.chat);
      if (toolHistory?.legacyProjection) {
        converted.chat.messages.unshift({
          role: "system",
          content: "Some older tool calls and results could not be verified and were omitted. Continue from the remaining conversation. Do not assume the omitted actions were completed or repeat them unless the user explicitly requests them.",
        });
      }
      if (continued?.recovering) {
        converted.chat.messages.unshift({
          role: "system",
          content: continued.recovering.toolMayHaveRun === false
            ? "Continue from the confirmed history and answer the user's new message."
            : "Continue from the confirmed history and answer the user's new message. Explain any missing result only if it affects the answer. Do not assume an unconfirmed tool ran or repeat its action.",
        });
      }
      if ((continued?.recovering || toolHistory?.legacyProjection) && (!converted.chat.tools?.length || converted.chat.tool_choice === "none")) {
        const prompt = converted.chat.messages.findLastIndex(message => message.role === "system" && typeof message.content === "string");
        if (prompt !== -1) {
          const current = converted.chat.messages[prompt];
          converted.chat.messages[prompt] = {
            ...current,
            content: current.content + "\n\nFor this recovery turn, answer in text using the confirmed history because no tools are available.",
          };
        }
      }
      if ((batchScope || inspection) && gatewayProfile !== verifiedProfile || toolHistory && !ownsCopilotTurn()) {
        throw httpError("The Copilot account changed during Antigravity continuation", 409);
      }
      if (body.requestType === "agent" && (!gateway || hasConversation)) {
        state.commitBinding = prepareConversationBinding(body.model === target.id ? body : { ...body, model: target.id }, "github", profile, startedAt);
      }
      const chatCompletions = (input, options) => {
        const restored = attachReasoning?.(input) ?? input;
        const approved = ids => opaqueTurns.get(opaqueKey(ids)) === true;
        return client.chatCompletions(
          toolHistory ? toolHistory.attachReasoning(restored) : scope ? opaqueReasoning.attach(scope, restored, approved) : restored,
          options,
        );
      };
      const finishContinuation = (calls, opaque, serial) => {
        if (gateway && continuation && !batchScope && calls.length) {
          throw continuationError("conversation_missing", "Antigravity did not provide a stable conversation identifier for this tool batch.");
        }
        if (!continued?.finish) return serial ? startToolBatch(calls, opaque) : undefined;
        abort.signal.throwIfAborted();
        if (sourceProfile?.("github") !== gatewayProfile || !ownsCopilotTurn()) {
          throw httpError("The Copilot account changed during Antigravity continuation", 409);
        }
        return continued.finish(calls, opaque, serial ? (db, id, issued, reasoning) => startToolBatch(issued, reasoning, db, id) : undefined);
      };
      const savePendingCheckpoint = () => {
        if (sourceProfile?.("github") !== gatewayProfile || !ownsCopilotTurn()) {
          throw httpError("The Copilot account changed during Antigravity continuation", 409);
        }
        return inspection.saveCheckpoint(checkpoint.pending);
      };
      const saveChatCheckpoint = completion => {
        if (!chatGateway || !compacting || !identity || !ownsCopilotTurn() || typeof completion !== "string" || !completion) return "";
        const marker = continuationStore.fingerprint("chat-checkpoint", JSON.stringify([identity.scope, completion]));
        const proof = continuationStore.conversation(owner, target.id, ["chat-checkpoint:" + marker], undefined, { channel: COPILOT_CONTINUATION_CHANNEL });
        if (proof.existing && proof.scope !== identity.scope) {
          throw continuationError("conversation_conflict", "This summary belongs to another conversation.");
        }
        continuationStore.change(identity.scope, owner, db => db.bindAliases(proof.aliases, { createScope: true }));
        return "\n<!--ccdx-chat:" + marker + "-->";
      };
      const reasoningEffort = converted.chat.reasoning_effort;
      const toolsAllowed = converted.originalNames.size > 0 && converted.chat.tool_choice !== "none";
      const baseCopilotStreamIdleMs = compacting ? streamIdleTimeoutMs : requestCopilotStreamIdleMs ?? streamIdleTimeoutMs;
      // Neon can return all arguments for a large tool call in one late frame.
      const copilotStreamIdleMs = !compacting && gateway && toolsAllowed && target.model === "gemini-4-neon" && !streamIdleTimeoutConfigured
        && requestCopilotStreamIdleMs === undefined && streamIdleTimeoutMs === RUNTIME_DEFAULTS.streamIdleTimeoutMs
        ? NEON_TOOL_STREAM_IDLE_MS
        : baseCopilotStreamIdleMs;
      markRequestObservation({
        usage_state: "pending",
        context_window_tokens: target.maxTokens,
        max_output_tokens_requested: request.generationConfig?.maxOutputTokens,
        max_output_tokens_sent: converted.chat.max_completion_tokens ?? converted.chat.max_tokens,
        routing_reason: bound ? "conversation_model" : target.model === "gemini-4-carbon" && target.effort === "low" ? "background_default" : "background_available",
      });
      state.phase = "privacy";
      state.session = privacy?.prepareSession
        ? await privacy.prepareSession(converted.chat, { protocol: "chat", client: "gemini", signal: abort.signal, onPrivacyWarmCancel })
        : passthroughPrivacySession(converted.chat);
      let dispatchStarted = false;
      const callOptions = {
        signal: abort.signal,
        sourceBodyManaged: true,
        observeBodyWrite: true,
        retryOptions: {
          retries: 2,
          requireUnsent: true,
          ...(stream && !compacting && copilotStreamIdleMs > Math.min(streamIdleTimeoutMs, RUNTIME_DEFAULTS.streamIdleTimeoutMs)
            ? { windowsRequestTimeoutMs: Math.max(copilotStreamIdleMs, requestCopilotTimeoutMs ?? upstreamTimeoutMs) }
            : {}),
        },
        ...(compacting ? {} : { onBodySent: releaseInput }),
        onUpstreamStart: () => bindAndDispatch("github", profile, () => {
          abort.signal.throwIfAborted();
          if (verifiedProfile && sourceProfile && sourceProfile("github") !== verifiedProfile || inspection && !ownsCopilotTurn()) {
            throw httpError("The Copilot account changed during Antigravity continuation", 409);
          }
          if (continued?.begin && !dispatchStarted) {
            if (!ownsCopilotTurn()) throw httpError("The Copilot account changed during Antigravity continuation", 409);
            if (continued.begin(converted.chat, claim, { atDispatch: true, requestId: currentRequestContext()?.requestId })) {
              counts.gateway_tool_idless_batches++;
            }
            dispatchStarted = true;
          }
          if (reconnectKey) handoff.dispatched();
          counts.copilot_generation++;
          abort.setTimeout(requestCopilotTimeoutMs ?? upstreamTimeoutMs, "upstream_timeout");
          markRequestObservation({ reasoning_effort_sent: reasoningEffort });
        }, agent ? bindingIds : undefined),
      };
      state.phase = "upstream";
      abort.signal.throwIfAborted();
      if (continued?.begin && !ownsCopilotTurn()) throw httpError("The Copilot account changed during Antigravity continuation", 409);
      if (reconnectKey && !handoff.start(gateway.launch, reconnectKey, { ...reconnectIdentity, turn: continued?.turn })) {
        throw antigravityReconnectBusy(
          reconnect.find(gateway.launch, reconnectKey)?.requestId
          ?? reconnect.predecessor(gateway.launch, reconnectIdentity)?.requestId,
        );
      }
      if (!continued?.begin && claim?.()) counts.gateway_tool_idless_batches++;
      const upstream = compacting && compaction
        ? await compaction.run({
          body: state.session.body,
          protocol: "chat",
          scope: JSON.stringify(["gemini", "github", compactionProfile()]),
          source: "github",
          client: "gemini",
          inputLimit: target.maxTokens,
          outputAllowance: state.session.body.max_completion_tokens || state.session.body.max_tokens || 0,
          native: chatCompletions,
          options: callOptions,
          summarize: compactionSummarizer(state.session.body, "chat", client.chatCompletions, { requireChatDone: true }),
          onActivity: () => abort.setTimeout(streamIdleTimeoutMs, "compaction_idle_timeout"),
        })
        : await chatCompletions(state.session.body, callOptions);
      copilotResponseHeaders = upstream.headers;
      releaseInput();
      markUpstreamHeaders(upstream.status);
      if (reconnectKey) abort.clearTimeout();
      if (!upstream.ok) await cancelSourceResponse(upstream).catch(() => {});
      const sourceRejected = isAntigravitySourceRejection(upstream.status);
      if (continued) {
        try {
          if (sourceRejected) continued.rejected?.(upstream.status, rejectionRetryAt(upstream));
          else if (reconnectKey && stream && !upstream.ok) continued.headersReceived?.();
        } catch (error) {
          await cancelSourceResponse(upstream).catch(() => {});
          throw error;
        }
      }
      // Successful JSON has no downstream headers to deliver yet. Read the
      // bounded body while its flight stays attachable, then deliver once.
      const handoffAtHeaders = reconnectKey && (stream || !upstream.ok);
      if (handoffAtHeaders && !await handoff.deliver(abort.signal, upstream.ok)) {
        await cancelSourceResponse(upstream).catch(() => {});
        if (upstream.ok) continued?.headersReceived?.({ replyNotDelivered: true });
        throw httpError("The Antigravity reply delivery window ended", 499);
      }
      if (handoffAtHeaders && (sourceProfile?.("github") !== gatewayProfile || !ownsCopilotTurn())) {
        await cancelSourceResponse(upstream).catch(() => {});
        throw httpError("The Copilot account changed during Antigravity continuation", 409);
      }
      if (reconnectKey && stream && upstream.ok) {
        try {
          continued?.headersReceived?.();
        } catch (error) {
          await cancelSourceResponse(upstream).catch(() => {});
          throw error;
        }
      }
      applicationEvidence?.accept(req, "antigravity", "inference");
      if (!upstream.ok) {
        const status = upstream.status;
        const headers = upstreamRejectionHeaders(status, upstream.headers);
        markResponseErrorOrigin("upstream_http");
        abort.signal.throwIfAborted();
        counts.failed++;
        state.outcome = "failed";
        recordTerminal(state.outcome, { origin: "upstream_http" });
        const code = continued?.recoveryCode?.();
        sendUpstreamError(res, { status, headers }, JSON.stringify({ error: "Copilot generation was refused (HTTP " + status + ")" + (code ? ". CCDX recovery " + code : "") }));
        try {
          continued?.rejectionDelivered?.();
        } catch {
          /* The recorded refusal remains available to a retry. */
        }
        return;
      }
      abort.setTimeout(stream ? copilotStreamIdleMs : upstreamTimeoutMs, stream ? "stream_idle_timeout" : "upstream_timeout");
      if (reconnectKey) state.recordDeliveryLoss = () => continued?.deliveryLost?.();
      if (!stream) {
        await deliverCopilotJsonReply({
          res,
          state,
          upstream,
          converted,
          target,
          gateway,
          chatGateway,
          compacting,
          handoff,
          reconnectKey,
          continued,
          scope,
          checkpoint,
          abort,
          opaqueReasoning,
          generationReply,
          captureUsage,
          finishContinuation,
          savePendingCheckpoint,
          saveChatCheckpoint,
          confirmBinding,
          recordTerminal,
        });
        return;
      }
      await deliverCopilotStreamReply({
        res,
        state,
        upstream,
        converted,
        target,
        toolsAllowed,
        gateway,
        chatGateway,
        compacting,
        handoff,
        reconnectKey,
        continuation,
        continued,
        batchScope,
        scope,
        checkpoint,
        abort,
        opaqueReasoning,
        copilotStreamIdleMs,
        keepaliveIntervalMs,
        captureUsage,
        finishContinuation,
        savePendingCheckpoint,
        saveChatCheckpoint,
        confirmBinding,
        recordTerminal,
      });
    } catch (error) {
      state.keepalive?.stop();
      if (upstreamProvenNotSent(error)) {
        try {
          state.continued?.notSent?.();
        } catch {
          /* Retain the prior replay fence if storage is unavailable. */
        }
      }
      if (error.code === "ccdx_antigravity_upstream_finish_error" && !state.deliveredChatContent && !abort.signal.aborted) {
        try {
          state.continued?.generationFailed?.();
        } catch {
          /* Leave the outcome unknown if the ledger cannot be updated. */
        }
      }
      if (error.reconnectRequestId) markRequestObservation({ reconnect_request_id: error.reconnectRequestId });
      if (handoff) {
        handoff.clearSavedHeaders();
        await handoff.deliver(abort.signal);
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
      else if (state.phase === "admission") error = Object.assign(httpError(error.message, error.statusCode || 503), { code: "ccdx_request_admission_unavailable" });
      counts.failed++;
      const cancelled = abort.signal.aborted && ["client_closed", "client_aborted"].includes(abort.reason);
      if (cancelled) markRequestObservation({ delivery_cancelled: 1 });
      if (!cancelled || !["completed", "incomplete"].includes(state.outcome)) state.outcome = cancelled ? "cancelled" : "failed";
      const origin = state.outcome === "cancelled"
        ? "client_disconnect"
        : currentRequestContext()?.errorOrigin
          || (abort.reason || state.phase === "admission"
            ? "transport"
            : ["privacy", "source_admission", "upstream_http", "upstream_event"].includes(error.origin)
              ? error.origin
              : error.statusCode < 500 ? "client_validation" : state.phase === "upstream_event" ? "upstream_event" : "transport");
      markResponseErrorOrigin(origin);
      recordTerminal(state.outcome, { origin });
      const sourceHeaders = origin === "upstream_event" ? copilotResponseHeaders : undefined;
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
        // The standalone App can treat a normally ended HTTP 200 response
        // as success even when its last SSE event reports a failure.
        if (state.interruptedGatewayStream && state.outcome === "failed") failedStreamResponse = handoff?.recipient ?? physicalResponse;
        else res.end("data: " + JSON.stringify({ error: { code: error.statusCode || 502, message: error.message } }) + "\n\n");
      } else {
        detachedStatusCode = error.statusCode || 502;
        const noRetry = error.noRetry === true
          || typeof error.code === "string" && (terminalContinuationErrors.has(error.code) || error.code.startsWith("ccdx_compaction_"));
        sendJsonError(res, error, detachedStatusCode, { noRetry });
      }
    } finally {
      const detached = Boolean(handoff && !handoff.recipient);
      try {
        state.continued?.end?.();
      } catch {
        /* A durable sent marker still prevents another dispatch. */
      }
      state.keepalive?.stop();
      releaseInput();
      releaseControl?.();
      state.session?.release();
      abort.cleanup();
      handoff?.close();
      active--;
      // Make the transport failure visible only after settling the replay fence.
      failedStreamResponse?.destroy();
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
          recordUsageFn({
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
          statusCode: state.outcome === "cancelled" ? 0 : detachedStatusCode,
          aborted: state.outcome === "cancelled",
        });
      }
    }
  };
  handler.replaceGatewayLaunch = (previous, next) => {
    toolBatches.replaceLaunch(previous, next);
    reconnect.replaceLaunch(previous, next);
  };
  handler.continuation = continuation;
  handler.snapshot = config => {
    const queue = acquireControl.diagnostics();
    return {
      enabled: enabled(config),
      observed: observedAt !== null,
      observed_at: observedAt === null ? null : new Date(observedAt).toISOString(),
      catalog_models: catalog.models,
      catalog_omitted: catalog.omitted,
      catalog_group_count: catalog.groupCount,
      catalog_default_supported: catalog.defaultSupported,
      catalog_default_model: catalog.defaultModel,
      active,
      ...counts,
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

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
      await superseded;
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

async function executeCopilotAuxiliaryRequest(runtime, turn) {
  const { counts, searchFn, imageFn, privacy } = runtime;
  const { res, state, abort, onPrivacyWarmCancel, recordTerminal } = turn;
  if (turn.body.requestType === "web_search") {
    counts.search++;
    if (!searchFn) throw httpError("Copilot search is unavailable", 503);
    const query = searchQuery(turn.request);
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
    return true;
  }
  if (turn.body.requestType === "image_gen") {
    counts.images++;
    if (!imageFn) throw httpError("Copilot image generation is unavailable", 503);
    const response = await imageFn(turn.request, { signal: abort.signal });
    recordTerminal("completed", { origin: "upstream_response" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ response }));
    return true;
  }
  return false;
}

function buildCopilotChatPayload(turn, {
  target, copilotModels, bound, stream, verifyTools, continued, inspection, toolHistory,
}) {
  const { gateway, chatGateway, compacting } = turn;
  const modelEfforts = [...new Set(copilotModels.filter(model => model.model === target.model && model.effort).map(model => model.effort))];
  const bridgeEfforts = (!bound || !target.effort) && modelEfforts.includes("low")
    ? [...new Set([...(target.effort ? [target.effort] : []), "low"])]
    : target.effort ? [target.effort] : [];
  if (turn.chatInput) {
    validateAntigravityChatHistory(turn.request, { verifyTools, allowsUnansweredTool: inspection?.allowsUnansweredTool });
    const retained = retainAntigravityChatMessages(turn.chatInput.body, turn.chatInput.request.contents, turn.request.contents);
    const { messages, model: _model, reasoning_effort: _effort, user: _user, metadata: _metadata, ...wire } = retained;
    const neonChatTextRecovery = gateway && chatGateway && !compacting && target.model === "gemini-4-neon" && continued?.recovering
      && turn.request.toolConfig?.functionCallingConfig?.mode === "NONE" && Array.isArray(wire.tools) && wire.tools.length > 0;
    const permitted = turn.request.tools?.length !== 0 ? wire.tools : undefined;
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
    turn.converted = {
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
      turn.converted.chat.tools = wire.tools;
      turn.converted.chat.tool_choice = "none";
    } else if (!permitted?.length) {
      delete turn.converted.chat.tools;
      delete turn.converted.chat.tool_choice;
    }
    turn.chatInput = null;
  } else {
    turn.converted = antigravityToChat(turn.request, {
      model: target.model,
      effort: target.effort,
      reasoningEfforts: bridgeEfforts,
      stream,
      verifyTools,
      allowsUnansweredTool: inspection?.allowsUnansweredTool,
      background: !bound,
    });
  }
  if (target.model === "gemini-4-carbon" && Array.isArray(turn.converted.chat?.tools) && turn.converted.chat.tools.length) {
    turn.converted.chat = normalizeCarbonToolSchemas(turn.converted.chat);
  }
  const checkpoint = inspection?.checkpointChat?.(turn.converted.chat, compacting);
  if (checkpoint) turn.converted.chat = checkpoint.chat;
  if (continued?.resumeCheckpoint) turn.converted.chat = continued.resumeCheckpoint(turn.converted.chat);
  if (toolHistory?.legacyProjection) {
    turn.converted.chat.messages.unshift({
      role: "system",
      content: "Some older tool calls and results could not be verified and were omitted. Continue from the remaining conversation. Do not assume the omitted actions were completed or repeat them unless the user explicitly requests them.",
    });
  }
  if (continued?.recovering) {
    turn.converted.chat.messages.unshift({
      role: "system",
      content: continued.recovering.toolMayHaveRun === false
        ? "Continue from the confirmed history and answer the user's new message."
        : "Continue from the confirmed history and answer the user's new message. Explain any missing result only if it affects the answer. Do not assume an unconfirmed tool ran or repeat its action.",
    });
  }
  if ((continued?.recovering || toolHistory?.legacyProjection) && (!turn.converted.chat.tools?.length || turn.converted.chat.tool_choice === "none")) {
    const prompt = turn.converted.chat.messages.findLastIndex(message => message.role === "system" && typeof message.content === "string");
    if (prompt !== -1) {
      const current = turn.converted.chat.messages[prompt];
      turn.converted.chat.messages[prompt] = {
        ...current,
        content: current.content + "\n\nFor this recovery turn, answer in text using the confirmed history because no tools are available.",
      };
    }
  }
  return checkpoint;
}

async function executeCopilotGeneration(runtime, turn, {
  selection, requestCopilotTimeoutMs, requestCopilotStreamIdleMs, preferred, compactBinding,
}) {
  const {
    client, privacy, guardSource, sourceProfile, compaction, compactionProfile,
    prepareConversationBinding, resolveCopilotConversationModel, applicationEvidence,
    upstreamTimeoutMs, streamIdleTimeoutMs, streamIdleTimeoutConfigured,
    continuationStore, continuation, continuationIdentity, bindGatewaySource,
    opaqueReasoning, toolBatches, reconnect, catalog, configDeps, counts,
  } = runtime;
  const {
    req, res, state, config, method, gateway, chatGateway, handoff, compacting,
    context, sessionHint, gatewayIds, cascadeId, hasConversation, startedAt, abort,
    onPrivacyWarmCancel, releaseInput, bindAndDispatch, takeOverGateway, recordTerminal,
  } = turn;
  const copilotCatalog = configDeps.models(config);
  const copilotModels = antigravityCopilotModels(copilotCatalog);
  const direct = copilotModels.find(model => model.id === turn.body.model);
  let previousModelPromise;
  const previousCopilotModel = () => hasConversation
    ? (previousModelPromise ??= Promise.resolve(resolveCopilotConversationModel(turn.body)))
    : Promise.resolve(null);
  let selectedId = turn.body.model;
  if (!direct && turn.body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX)) {
    const effort = turn.body.request?.generationConfig?.thinkingConfig?.thinkingLevel;
    if (effort === undefined) {
      const previous = !gateway && hasConversation && turn.body.requestType === "agent" ? await previousCopilotModel() : null;
      if (isAntigravityGroupVariant(turn.body.model, previous)) {
        if (!copilotModels.some(row => row.id === previous) || (selection !== null && !selection.includes(previous))) {
          throw httpError("This conversation's previous Copilot reasoning level is unavailable. Select an available reasoning level in the original Antigravity conversation.", 503);
        }
        selectedId = previous;
      } else {
        selectedId = catalog.groupedDefaults.get(turn.body.model) ?? selectedId;
      }
    } else {
      const group = copilotPickerGroups(copilotModels, copilotCatalog).find(group => group.id === turn.body.model);
      if (group) {
        const level = typeof effort === "string" ? effort.toLowerCase() : null;
        selectedId = group.rows.find(row => row.effort === level)?.id;
        if (!selectedId) throw httpError("Unsupported Antigravity reasoning level", 400);
      }
    }
  }
  const candidate = direct ?? (selectedId === turn.body.model ? null : copilotModels.find(model => model.id === selectedId));
  const selected = candidate && (selection === null || selection.includes(candidate.id)) ? candidate : null;
  if ((turn.body.requestType === "agent" || compactBinding?.source === "google") && !selected) {
    if (gateway) throw httpError("The selected Antigravity gateway model is unavailable", 503);
    if (turn.body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX)) throw httpError("The selected Copilot model is unavailable", 503);
    const hasSession = turn.body.requestType === "agent" || cascadeId;
    const profile = hasSession ? await guardSource?.(turn.body, "google", abort.signal) : undefined;
    if (turn.body.requestType === "agent") state.commitBinding = prepareConversationBinding(turn.body, "google", profile, startedAt);
    return await executeGooglePassthrough(runtime, turn);
  }
  if (!copilotModels.length) throw httpError("Copilot access for Antigravity is paused or unavailable", 503);
  runtime.observedAt = Date.now();
  counts.copilot++;
  if (context) {
    context.provider = "github";
    context.streamPerformance?.setProvider?.("github");
  }
  observeContextSession(null, { session_id: sessionHint }, { profileId: () => "github:codex" }, "chat");
  context?.streamPerformance?.observeToolInput?.(turn.chatInput ? turn.chatInput.body : turn.body.request, turn.chatInput ? "chat" : "gemini");
  turn.request = turn.body.request;
  if (await executeCopilotAuxiliaryRequest(runtime, turn)) return;
  if (!["agent", "checkpoint", "summarization", "title"].includes(turn.body.requestType)) {
    throw httpError("Unsupported Antigravity inference type", 400);
  }
  const bound = turn.body.requestType === "agent" || compactBinding && !compactBinding.background;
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
  if (gateway && !Array.isArray(turn.request.contents)) throw httpError("Invalid Antigravity conversation history", 400);
  const gatewaySession = gatewayIds?.[0];
  const agent = turn.body.requestType === "agent" && !(chatGateway && compacting);
  const readOnly = !agent && (chatGateway && compacting || compactBinding?.source === "github");
  const bindingIds = gatewayIds?.length
    ? gatewayIds
    : !gateway && hasConversation ? gatewayConversationIds(turn.request).filter(id => id.startsWith("cascade:")) : [];
  const journalIds = gateway || /^Bearer \S+$/i.test(req.headers.authorization || "") ? bindingIds : [];
  const profile = agent && (!gateway || hasConversation) || readOnly
    ? await guardSource?.(turn.body, "github", abort.signal, bindingIds, bindGatewaySource && bindingIds.length ? { checkOnly: true, deferBind: agent } : undefined)
    : undefined;
  const verifiedProfile = profile || (gatewaySession && sourceProfile?.("github"));
  const gatewayProfile = (agent || readOnly) && journalIds.length && sourceProfile?.("github");
  const ownerInfo = gatewayProfile && continuation ? continuationIdentity() : null;
  const owner = ownerInfo ? ownerInfo.owner : gatewayProfile;
  const ownsCopilotTurn = () => {
    const current = continuationIdentity();
    return current.owner === owner || current.previousOwner === owner;
  };
  const copilotAccountChangedError = () => httpError("The Copilot account changed during Antigravity continuation", 409);
  const assertCopilotAccount = valid => { if (!valid) throw copilotAccountChangedError(); };
  const assertCopilotContinuationOwner = () => assertCopilotAccount(sourceProfile?.("github") === gatewayProfile && ownsCopilotTurn());
  const previousModel = owner && !turn.chatIdentity && journalIds.length && continuationStore ? await previousCopilotModel() : null;
  const legacyModels = previousModel && previousModel !== target.id ? [previousModel] : [];
  let identity = owner && (turn.chatIdentity ?? continuationStore?.conversation(owner, target.id, journalIds, ownerInfo?.previousOwner, {
    channel: COPILOT_CONTINUATION_CHANNEL,
    legacyModels,
  }));
  if (!chatGateway && gateway && identity && !identity.existing) {
    const groups = turn.request.contents.flatMap(item => {
      const calls = item?.parts?.flatMap(part => part?.functionCall ? [part.functionCall] : []) ?? [];
      return calls.length && calls.every(call => typeof call.id === "string" && call.id) ? [calls] : [];
    });
    if (groups.length) {
      const shared = continuation.scopeForChat(owner, target.id, groups, { missingAllowed: true, acceptCopilotModel: true });
      if (shared) identity = { ...identity, scope: shared };
    }
  }
  assertCopilotAccount(!turn.chatIdentity || turn.chatIdentity.owner === owner);
  const batchScope = agent && (identity?.scope || (gatewaySession && owner && gatewayProfile !== "codex:"
    ? JSON.stringify([owner, COPILOT_CONTINUATION_CHANNEL, gatewaySession])
    : null));
  const allowInterruption = agent;
  const reconnectable = handoff && allowInterruption && batchScope;
  if (Array.isArray(turn.request.contents)) {
    turn.preparedHistory = copilotGatewayHistory(turn.request.contents);
    if (continuation && (batchScope || readOnly && identity)) {
      turn.preparedHistory = prepareAntigravityCopilotHistory(turn.request.contents, turn.preparedHistory);
    }
  }
  const keyForOwner = identityOwner => (stream ? "" : "generateContent:") + antigravityReconnectKey(
    identityOwner,
    gatewayProfile,
    batchScope,
    target.id,
    turn.preparedHistory?.digest ? { ...turn.request, contents: turn.preparedHistory.digest } : turn.request,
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
  if (reconnectKey && await takeOverGateway(reconnectKey, reconnectIdentity, turn.request, identity?.aliases, async () => {
    const currentProfile = await guardSource?.(turn.body, "github", abort.signal, gatewayIds);
    assertCopilotAccount(!currentProfile || currentProfile === gatewayProfile);
  }, previousDispatchKey)) {
    return;
  }
  const resolvedPreviousModel = previousModel ?? (identity && turn.preparedHistory ? await previousCopilotModel() : null);
  const legacyRecovery = Boolean(identity && turn.preparedHistory && resolvedPreviousModel);
  state.continued = batchScope && continuation?.prepare(batchScope, owner, turn.request, identity?.aliases, allowInterruption, reconnectKey, {
    trackResponseHeaders: stream,
    history: turn.preparedHistory,
    previousDispatchKey,
    legacyRecovery,
    codeAssist: true,
    allowUnframedRecoveryTools: Boolean(gateway && !chatGateway),
    model: target.id,
    upstreamModel: target.model,
    previousModel: resolvedPreviousModel,
  });
  const continued = state.continued;
  const inspection = readOnly && identity && continuation.prepare(identity.scope, owner, turn.request, undefined, false, undefined, {
    history: turn.preparedHistory,
    inspectOnly: true,
    legacyRecovery,
    codeAssist: true,
    model: target.id,
    upstreamModel: target.model,
    previousModel: resolvedPreviousModel,
  });
  const toolHistory = continued || inspection;
  if (toolHistory) {
    turn.request = toolHistory.request;
    toolHistory.request = null;
  } else if (turn.preparedHistory) {
    turn.request = { ...turn.request, contents: turn.preparedHistory.contents };
  }
  turn.preparedHistory = null;
  if (readOnly || compacting) turn.request = { ...turn.request, tools: [], toolConfig: { functionCallingConfig: { mode: "NONE" } } };
  const batchModel = { model: target.id, upstreamModel: target.model, previousModel: resolvedPreviousModel };
  let batch = chatGateway
    ? { request: turn.request }
    : toolBatches.resume(gateway?.launch, batchScope, turn.request, continued && owner, continued?.recovering, continued?.legacyHistory, allowInterruption, batchModel);
  if (batch.interruption) {
    turn.request = continued.interruptSerialBatch(batch.interruption);
    batch = toolBatches.resume(gateway.launch, batchScope, turn.request, owner, continued.recovering, undefined, false, batchModel);
  }
  continued?.releaseHistory?.();
  const batchAnchor = batchScope && turn.request.tools?.length ? (continued?.anchor || gatewayToolBatchAnchor(turn.request)) : null;
  const startToolBatch = (calls, opaque, records, id) => {
    const first = toolBatches.stage(handoff?.launch ?? gateway.launch, batchScope, batchAnchor, calls, opaque, records && { records, id });
    counts.gateway_tool_batches++;
    return first;
  };
  if (batch.call) {
    const currentProfile = (hasConversation ? await guardSource?.(turn.body, "github", abort.signal, gatewayIds) : undefined) ?? sourceProfile?.("github");
    assertCopilotAccount(currentProfile === gatewayProfile && (!continued || ownsCopilotTurn()));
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
  turn.request = chatGateway ? batch.request : toolHistory?.restoreSettledHistory?.(batch.request) || batch.request;
  const neonTextRecovery = gateway && !chatGateway && !compacting && target.model === "gemini-4-neon" && continued?.recovering
    && turn.request.toolConfig?.functionCallingConfig?.mode === "NONE" && turn.body.request.tools?.length;
  if (neonTextRecovery) turn.request = { ...turn.request, tools: turn.body.request.tools };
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
  const checkpoint = buildCopilotChatPayload(turn, {
    target, copilotModels, bound, stream, verifyTools, continued, inspection, toolHistory,
  });
  assertCopilotAccount(!((batchScope || inspection) && gatewayProfile !== verifiedProfile) && (!toolHistory || ownsCopilotTurn()));
  if (turn.body.requestType === "agent" && (!gateway || hasConversation)) {
    state.commitBinding = prepareConversationBinding(turn.body.model === target.id ? turn.body : { ...turn.body, model: target.id }, "github", profile, startedAt);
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
    assertCopilotContinuationOwner();
    return continued.finish(calls, opaque, serial ? (db, id, issued, reasoning) => startToolBatch(issued, reasoning, db, id) : undefined);
  };
  const savePendingCheckpoint = () => {
    assertCopilotContinuationOwner();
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
  const reasoningEffort = turn.converted.chat.reasoning_effort;
  const toolsAllowed = turn.converted.originalNames.size > 0 && turn.converted.chat.tool_choice !== "none";
  const baseCopilotStreamIdleMs = compacting ? streamIdleTimeoutMs : requestCopilotStreamIdleMs ?? streamIdleTimeoutMs;
  // Neon can return all arguments for a large tool call in one late frame.
  const copilotStreamIdleMs = !compacting && gateway && toolsAllowed && target.model === "gemini-4-neon" && !streamIdleTimeoutConfigured
    && requestCopilotStreamIdleMs === undefined && streamIdleTimeoutMs === RUNTIME_DEFAULTS.streamIdleTimeoutMs
    ? NEON_TOOL_STREAM_IDLE_MS
    : baseCopilotStreamIdleMs;
  markRequestObservation({
    usage_state: "pending",
    context_window_tokens: target.maxTokens,
    max_output_tokens_requested: turn.request.generationConfig?.maxOutputTokens,
    max_output_tokens_sent: turn.converted.chat.max_completion_tokens ?? turn.converted.chat.max_tokens,
    routing_reason: bound ? "conversation_model" : target.model === "gemini-4-carbon" && target.effort === "low" ? "background_default" : "background_available",
  });
  state.phase = "privacy";
  state.session = privacy?.prepareSession
    ? await privacy.prepareSession(turn.converted.chat, { protocol: "chat", client: "gemini", signal: abort.signal, onPrivacyWarmCancel })
    : passthroughPrivacySession(turn.converted.chat);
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
      assertCopilotAccount(!(verifiedProfile && sourceProfile && sourceProfile("github") !== verifiedProfile) && (!inspection || ownsCopilotTurn()));
      if (continued?.begin && !dispatchStarted) {
        assertCopilotAccount(ownsCopilotTurn());
        if (continued.begin(turn.converted.chat, claim, { atDispatch: true, requestId: currentRequestContext()?.requestId })) {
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
  assertCopilotAccount(!continued?.begin || ownsCopilotTurn());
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
  turn.copilotResponseHeaders = upstream.headers;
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
    throw copilotAccountChangedError();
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
  const reply = {
    upstream, converted: turn.converted, target, toolsAllowed, reconnectKey, continued,
    batchScope, scope, checkpoint, copilotStreamIdleMs, finishContinuation, savePendingCheckpoint, saveChatCheckpoint,
  };
  if (!stream) {
    await deliverCopilotJsonReply(runtime, turn, reply);
    return;
  }
  await deliverCopilotStreamReply(runtime, turn, reply);
}

async function handleTurnFailure(runtime, turn, error) {
  const { counts } = runtime;
  const { res, physicalResponse, handoff, abort, state, recordTerminal } = turn;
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
    // The standalone App can treat a normally ended HTTP 200 response
    // as success even when its last SSE event reports a failure.
    if (state.interruptedGatewayStream && state.outcome === "failed") turn.failedStreamResponse = handoff?.recipient ?? physicalResponse;
    else res.end("data: " + JSON.stringify({ error: { code: error.statusCode || 502, message: error.message } }) + "\n\n");
  } else {
    turn.detachedStatusCode = error.statusCode || 502;
    const noRetry = error.noRetry === true
      || typeof error.code === "string" && (terminalContinuationErrors.has(error.code) || error.code.startsWith("ccdx_compaction_"));
    sendJsonError(res, error, turn.detachedStatusCode, { noRetry });
  }
}

function finalizeTurn(runtime, turn) {
  const { handoff, abort, state } = turn;
  const detached = Boolean(handoff && !handoff.recipient);
  try {
    state.continued?.end?.();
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
  const continuation = continuationStore && createAntigravityContinuation(continuationStore, reasoningOptions);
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

import { randomUUID } from "node:crypto";
import {
  readBoundedResponseText,
  httpError,
  sendUpstreamError,
} from "./http-transport.mjs";
import { upstreamRejectionHeaders } from "./upstream-headers.mjs";
import {
  chatCheckpointPattern,
  retainAntigravityChatMessages,
} from "./antigravity-chat-request.mjs";
import {
  antigravityProtocolNumber,
  antigravityToChat,
  gemini4SmallOutputEffort,
  validateAntigravityChatHistory,
} from "./antigravity-chat-bridge.mjs";
import { normalizeGeminiThinkingLevel } from "./gemini-compat.mjs";
import { normalizeCarbonToolSchemas } from "./carbon-tool-schema.mjs";
import {
  antigravityForkSourceId,
  gatewayConversationIds,
  gatewayToolBatchAnchor,
} from "./antigravity-tool-batches.mjs";
import {
  isAntigravitySourceRejection,
  prepareAntigravityCopilotHistory,
} from "./antigravity-continuation.mjs";
import {
  antigravityReconnectKey,
  antigravityReconnectBusy,
} from "./antigravity-header-reconnect.mjs";
import { copilotGatewayHistory } from "./antigravity-history.mjs";
import { continuationError } from "./antigravity-continuation-store.mjs";
import {
  ANTIGRAVITY_MODEL_PREFIX,
  antigravityCopilotModels,
  copilotPickerGroups,
  isAntigravityGroupVariant,
} from "./antigravity-models.mjs";
import { RUNTIME_DEFAULTS } from "./runtime-config.mjs";
import { currentRequestContext } from "./request-context.mjs";
import {
  markUpstreamHeaders,
  markFirstOutput,
  markRequestObservation,
  markRequestPhase,
  markResponseModel,
  markResponseErrorOrigin,
  markToolActivity,
  measureRequestStage,
} from "./stream-performance.mjs";
import { antigravityInteractionId } from "./copilot-interaction.mjs";
import { compactionSummarizer } from "./context-compaction-wire.mjs";
import { observeContextSession } from "./context-metrics.mjs";
import { splitGeminiToolCallContent, withChatStreamUsage } from "./stream-contract.mjs";
import { cancelSourceResponse } from "./source-response.mjs";
import {
  COPILOT_CONTINUATION_CHANNEL,
  NEON_TOOL_STREAM_IDLE_MS,
  geminiTerminalDetails,
  groundedSearch,
  passthroughPrivacySession,
  rejectionRetryAt,
  searchQuery,
} from "./antigravity-handler-helpers.mjs";
import { executeGooglePassthrough } from "./antigravity-native-execution.mjs";
import {
  deliverCopilotJsonReply,
  deliverCopilotStreamReply,
} from "./antigravity-copilot-stream.mjs";
import {
  computeAntigravityReasoningOverhead,
  enforceAntigravityChatByteBudget,
  prepareAntigravityChatPayload,
} from "./antigravity-chat-payload.mjs";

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
  turn.converted.chat = splitGeminiToolCallContent(turn.converted.chat);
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

export async function executeCopilotGeneration(runtime, turn, {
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
    const rawEffort = turn.body.request?.generationConfig?.thinkingConfig?.thinkingLevel;
    const unspecifiedEffort = rawEffort === undefined
      || (typeof rawEffort === "string" && rawEffort.trim().toLowerCase() === "thinking_level_unspecified");
    if (unspecifiedEffort) {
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
        const level = normalizeGeminiThinkingLevel(rawEffort);
        selectedId = level ? group.rows.find(row => row.effort === level)?.id : undefined;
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
  const forkSource = !chatGateway && agent && antigravityForkSourceId(turn.request.labels);
  const forkParent = forkSource && identity && !identity.existing && continuationStore.conversation(owner, target.id,
    ["cascade:" + forkSource], undefined, { channel: COPILOT_CONTINUATION_CHANNEL });
  const forkHistory = Boolean(forkParent?.matched && forkParent.scope !== identity.scope);
  if (!chatGateway && !forkSource && gateway && identity && !identity.existing) {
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
  const historyCacheKey = batchScope || identity?.scope || null;
  if (Array.isArray(turn.request.contents)) {
    measureRequestStage("history", () => {
      turn.preparedHistory = copilotGatewayHistory(turn.request.contents);
      if (continuation && (batchScope || readOnly && identity)) {
        turn.preparedHistory = prepareAntigravityCopilotHistory(
          turn.request.contents,
          turn.preparedHistory,
          historyCacheKey ? { cacheKey: historyCacheKey } : undefined,
        );
      }
    });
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
  // The fork starts its own journal. Its copied tool calls cannot count as
  // issued calls in the child, so resume from the projected text history.
  const legacyRecovery = Boolean(identity && turn.preparedHistory && (resolvedPreviousModel || forkHistory));
  const { continued, inspection, toolHistory, batch: resumedBatch } = measureRequestStage("history", () => {
    const nextContinued = batchScope && continuation?.prepare(batchScope, owner, turn.request, identity?.aliases, allowInterruption, reconnectKey, {
      trackResponseHeaders: true,
      history: turn.preparedHistory,
      previousDispatchKey,
      legacyRecovery,
      codeAssist: true,
      allowUnframedRecoveryTools: Boolean(gateway && !chatGateway),
      model: target.id,
      upstreamModel: target.model,
      previousModel: resolvedPreviousModel,
    });
    state.continued = nextContinued;
    const nextInspection = readOnly && identity && continuation.prepare(identity.scope, owner, turn.request, undefined, false, undefined, {
      history: turn.preparedHistory,
      inspectOnly: true,
      legacyRecovery,
      codeAssist: true,
      model: target.id,
      upstreamModel: target.model,
      previousModel: resolvedPreviousModel,
    });
    const nextToolHistory = nextContinued || nextInspection;
    if (nextToolHistory) {
      turn.request = nextToolHistory.request;
      nextToolHistory.request = null;
    } else if (turn.preparedHistory) {
      turn.request = { ...turn.request, contents: turn.preparedHistory.contents };
    }
    turn.preparedHistory = null;
    if (readOnly || compacting) turn.request = { ...turn.request, tools: [], toolConfig: { functionCallingConfig: { mode: "NONE" } } };
    const batchModel = { model: target.id, upstreamModel: target.model, previousModel: resolvedPreviousModel };
    let nextBatch = chatGateway
      ? { request: turn.request }
      : toolBatches.resume(gateway?.launch, batchScope, turn.request, nextContinued && owner, nextContinued?.recovering, nextContinued?.legacyHistory, allowInterruption, batchModel);
    if (nextBatch.interruption) {
      turn.request = nextContinued.interruptSerialBatch(nextBatch.interruption);
      nextBatch = toolBatches.resume(gateway.launch, batchScope, turn.request, owner, nextContinued.recovering, undefined, false, batchModel);
    }
    nextContinued?.releaseHistory?.();
    return { continued: nextContinued, inspection: nextInspection, toolHistory: nextToolHistory, batch: nextBatch };
  });
  let batch = resumedBatch;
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
  const checkpoint = measureRequestStage("serialization", () => buildCopilotChatPayload(turn, {
    target, copilotModels, bound, stream, verifyTools, continued, inspection, toolHistory,
  }));
  assertCopilotAccount(!((batchScope || inspection) && gatewayProfile !== verifiedProfile) && (!toolHistory || ownsCopilotTurn()));
  if (turn.body.requestType === "agent" && (!gateway || hasConversation)) {
    state.commitBinding = prepareConversationBinding(turn.body.model === target.id ? turn.body : { ...turn.body, model: target.id }, "github", profile, startedAt);
  }
  const withReasoning = input => {
    const restored = attachReasoning?.(input) ?? input;
    const approved = ids => opaqueTurns.get(opaqueKey(ids)) === true;
    return toolHistory ? toolHistory.attachReasoning(restored) : scope ? opaqueReasoning.attach(scope, restored, approved) : restored;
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
    context_window_tokens: target.contextWindow ?? target.maxTokens,
    max_output_tokens_requested: turn.request.generationConfig?.maxOutputTokens,
    max_output_tokens_sent: turn.converted.chat.max_completion_tokens ?? turn.converted.chat.max_tokens,
    routing_reason: bound ? "conversation_model" : target.model === "gemini-4-carbon" && target.effort === "low" ? "background_default" : "background_available",
  });
  const assertPrepareActive = () => abort.signal.throwIfAborted();
  const withStreamUsage = input => input.stream === true ? withChatStreamUsage(input) : input;
  const payloadInput = withStreamUsage(turn.converted.chat);
  const maskBeforeOptimize = Boolean(privacy?.prepareSession && privacy?.imagesEnabled?.());
  let preMaskedSession = null;
  if (maskBeforeOptimize) {
    state.phase = "privacy";
    preMaskedSession = await privacy.prepareSession(payloadInput, { protocol: "chat", client: "gemini", signal: abort.signal, onPrivacyWarmCancel });
    state.session = preMaskedSession;
  }
  const optimizationInput = preMaskedSession ? preMaskedSession.body : payloadInput;
  const reasoningOverheadBytes = computeAntigravityReasoningOverhead(optimizationInput, withReasoning);
  let preparedPayload = await prepareAntigravityChatPayload(optimizationInput, {
    ...runtime.antigravityPayloadOptions,
    assertActive: assertPrepareActive,
    signal: abort.signal,
    extraOverheadBytes: reasoningOverheadBytes,
    enforceByteBudget: !(compacting && compaction),
  });
  const payloadTargetBytes = preparedPayload.targetBytes;
  const payloadStage = preparedPayload.stage;
  let outboundPayload = null;
  const releaseTurnInput = () => {
    preparedPayload = null;
    outboundPayload = null;
    releaseInput();
  };
  const prepareWirePayload = input => {
    const wire = withStreamUsage(withReasoning(input));
    let bodyText;
    let bodyBytes;
    if (wire === preparedPayload?.chat && typeof preparedPayload.bodyText === "string") {
      bodyText = preparedPayload.bodyText;
      bodyBytes = preparedPayload.bodyBytes;
    } else {
      const serialized = measureRequestStage("serialization", () => {
        assertPrepareActive();
        const text = JSON.stringify(wire);
        assertPrepareActive();
        return { text, bytes: Buffer.byteLength(text) };
      });
      bodyText = serialized.text;
      bodyBytes = serialized.bytes;
    }
    if (bodyBytes > payloadTargetBytes) {
      const enforced = enforceAntigravityChatByteBudget(wire, {
        assertActive: assertPrepareActive,
        targetBytes: payloadTargetBytes,
        initialBodyText: bodyText,
        initialBodyBytes: bodyBytes,
        stage: payloadStage,
      });
      return { wire: enforced.chat, bodyText: enforced.bodyText, bodyBytes: enforced.bodyBytes };
    }
    return { wire, bodyText, bodyBytes };
  };
  const chatCompletions = (input, options) => {
    const prepared = prepareWirePayload(input);
    markRequestObservation({ payload_bytes: prepared.bodyBytes });
    return client.chatCompletions(prepared.wire, { ...options, bodyText: prepared.bodyText });
  };
  if (preMaskedSession) {
    state.session = { ...preMaskedSession, body: preparedPayload.chat };
  } else {
    state.phase = "privacy";
    state.session = privacy?.prepareSession
      ? await privacy.prepareSession(preparedPayload.chat, { protocol: "chat", client: "gemini", signal: abort.signal, onPrivacyWarmCancel })
      : passthroughPrivacySession(preparedPayload.chat);
  }
  if (!(compacting && compaction)) {
    outboundPayload = prepareWirePayload(state.session.body);
  }
  const interactionId = bound && turn.body.requestType !== "title"
    ? antigravityInteractionId({
      owner: owner || verifiedProfile || "",
      conversationKey: identity?.scope || sessionHint,
      model: target.model,
      contents: turn.request.contents,
      compacting,
    })
    : undefined;
  let dispatchStarted = false;
  const callOptions = {
    signal: abort.signal,
    sourceBodyManaged: true,
    observeBodyWrite: true,
    ...(interactionId ? { interactionId } : {}),
    retryOptions: {
      retries: 2,
      requireUnsent: true,
      ...(stream && !compacting && copilotStreamIdleMs > Math.min(streamIdleTimeoutMs, RUNTIME_DEFAULTS.streamIdleTimeoutMs)
        ? { windowsRequestTimeoutMs: Math.max(copilotStreamIdleMs, requestCopilotTimeoutMs ?? upstreamTimeoutMs) }
        : {}),
    },
    ...(compacting ? {} : { onBodySent: releaseTurnInput }),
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
  let upstream;
  if (compacting && compaction) {
    upstream = await compaction.run({
      body: state.session.body,
      protocol: "chat",
      scope: JSON.stringify(["gemini", "github", compactionProfile()]),
      source: "github",
      client: "gemini",
      promptLimit: target.promptLimit ?? (target.contextWindow !== undefined ? target.maxTokens : undefined),
      contextWindow: target.contextWindow,
      inputLimit: target.maxTokens,
      outputAllowance: state.session.body.max_completion_tokens || state.session.body.max_tokens || 0,
      native: chatCompletions,
      options: callOptions,
      summarize: compactionSummarizer(state.session.body, "chat", client.chatCompletions, { requireChatDone: true }),
      onActivity: () => abort.setTimeout(streamIdleTimeoutMs, "compaction_idle_timeout"),
    });
  } else {
    markRequestObservation({ payload_bytes: outboundPayload.bodyBytes });
    upstream = await client.chatCompletions(outboundPayload.wire, { ...callOptions, bodyText: outboundPayload.bodyText });
  }
  turn.copilotResponseHeaders = upstream.headers;
  releaseTurnInput();
  markUpstreamHeaders(upstream.status);
  if (reconnectKey) abort.clearTimeout();
  if (!upstream.ok) await cancelSourceResponse(upstream).catch(() => {});
  const sourceRejected = isAntigravitySourceRejection(upstream.status);
  if (continued) {
    try {
      if (sourceRejected) continued.rejected?.(upstream.status, rejectionRetryAt(upstream));
      else if (!upstream.ok) continued.headersReceived?.();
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
  if (upstream.ok && continued) {
    try {
      continued.headersReceived?.();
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
    sendUpstreamError(res, { status, headers }, JSON.stringify({ error: "Copilot generation was refused (HTTP " + status + ")" + (code ? ". CCDX recovery " + code : "") }), { noRetry: Boolean(code) });
    try {
      continued?.rejectionDelivered?.();
    } catch {
      /* The recorded refusal remains available to a retry. */
    }
    return;
  }
  abort.setTimeout(stream ? copilotStreamIdleMs : upstreamTimeoutMs, stream ? "stream_idle_timeout" : "upstream_timeout");
  if (continued) state.recordDeliveryLoss = () => continued.deliveryLost?.();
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

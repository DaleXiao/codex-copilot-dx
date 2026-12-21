import { randomUUID } from "node:crypto";
import { readBoundedResponseText, writeOrDrain, httpError } from "./http-transport.mjs";
import { nativeChatReply } from "./antigravity-chat-request.mjs";
import { chatToAntigravity, chatStreamToAntigravity, mergeChatUsage } from "./antigravity-chat-bridge.mjs";
import { hasRepeatedToolName } from "./antigravity-tool-batches.mjs";
import { createSseKeepalive } from "./sse-keepalive.mjs";
import { createPrivacyTextFragments } from "./privacy-stream.mjs";
import { currentRequestContext } from "./request-context.mjs";
import {
  markUpstreamActivity,
  markAntigravityProgress,
  markFirstOutput,
  markResponseErrorOrigin,
  markToolActivity,
} from "./stream-performance.mjs";
import { safeUpstreamReason } from "./safe-upstream-error.mjs";
import { sourceResponseFailed } from "./source-response.mjs";
import { isZeroTotalChatUsage } from "./usage-normalization.mjs";
import {
  MAX_REPLY,
  carriesGeminiState,
  geminiTerminalDetails,
  restoreChatGatewayFrame,
  writeInformationalFrame,
} from "./antigravity-handler-helpers.mjs";

async function flushPrivacyPartTails(thoughtText, text, emit, includeText = true) {
  const thoughtTail = thoughtText?.finish();
  if (thoughtTail && !await emit({ response: { candidates: [{ index: 0, content: { role: "model", parts: [{ text: thoughtTail, thought: true }] } }] } })) {
    throw httpError("Antigravity client disconnected", 499);
  }
  if (!includeText) return;
  const tail = text.finish();
  if (tail && !await emit({ response: { candidates: [{ index: 0, content: { role: "model", parts: [{ text: tail }] } }] } })) {
    throw httpError("Antigravity client disconnected", 499);
  }
}

export async function deliverCopilotJsonReply(runtime, turn, reply) {
  const { opaqueReasoning } = runtime;
  const { res, state, gateway, chatGateway, compacting, handoff, abort, generationReply, captureUsage, confirmBinding, recordTerminal } = turn || runtime;
  const { upstream, converted, target, reconnectKey, continued, scope, checkpoint, finishContinuation, savePendingCheckpoint, saveChatCheckpoint } = reply || runtime;
  const data = JSON.parse(await readBoundedResponseText(upstream, { maxBytes: MAX_REPLY, signal: abort.signal, label: "Copilot response" }));
  const usage = mergeChatUsage(null, data.usage);
  captureUsage(data, usage);
  const result = chatToAntigravity(data, converted.originalNames, usage);
  const restored = state.session.restoreValue(result);
  const choice = data.choices[0];
  const parts = restored.candidates[0].content.parts;
  for (const part of parts) {
    if (part.functionCall) Object.assign(part, state.session.restoreToolValue(part));
    else if (part.thought && typeof part.text === "string" && state.session.count) part.text = state.session.restoreText(part.text);
  }
  const calls = parts.flatMap(part => part.functionCall ? [part.functionCall] : []);
  const opaque = choice.finish_reason === "tool_calls" && calls.length && Array.isArray(choice.message.tool_calls)
    ? { value: choice.message.reasoning_opaque, ids: choice.message.tool_calls.map(call => call.id), model: target.model }
    : undefined;
  if (reconnectKey && !await handoff.deliver(abort.signal)) {
    throw httpError("The Antigravity reply delivery window ended", 499);
  }
  const first = finishContinuation(calls, opaque, gateway && !chatGateway && hasRepeatedToolName(calls));
  if (first) {
    restored.candidates[0].content.parts = parts.filter(part => !part.functionCall || part.functionCall.id === first.id);
  }
  state.outcome = result.candidates[0].finishReason === "STOP" ? "completed" : "incomplete";
  recordTerminal(state.outcome, geminiTerminalDetails(result.candidates[0].finishReason, { hasToolCalls: calls.length > 0, origin: "chat_completion" }));
  if (!chatGateway && checkpoint?.pending && state.outcome === "completed") parts.push({ text: savePendingCheckpoint() });
  markToolActivity(restored, "gemini");
  const chatReply = chatGateway && state.session.restoreValue(data);
  if (chatReply && choice.finish_reason === "stop" && compacting && typeof chatReply.choices[0].message.content === "string") {
    chatReply.choices[0].message.content += saveChatCheckpoint(chatReply.choices[0].message.content)
      + (checkpoint?.pending ? savePendingCheckpoint() : "");
  }
  if (chatReply && calls.length) {
    chatReply.choices[0].message.tool_calls = nativeChatReply(chatReply.id, target.id, calls, null).choices[0].delta.tool_calls
      .map(({ index, ...call }) => call);
  }
  const response = JSON.stringify(chatGateway ? { ...chatReply, model: target.id } : generationReply(restored));
  if (state.commitBinding) await confirmBinding();
  if (!continued && scope && opaque && !abort.signal.aborted) opaqueReasoning.remember(scope, calls, opaque);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(response);
}

async function finishChatGatewayStream(ctx) {
  const {
    res, state, target, compacting, reconnectKey, checkpoint, abort, copilotStreamIdleMs,
    finishContinuation, savePendingCheckpoint, saveChatCheckpoint, confirmBinding, recordTerminal,
    candidate, chatFinish, chatId, summaryText, emittedCalls, opaque, text, refusal, reasoningFragments,
    ensureOutputStarted,
  } = ctx;
  await ensureOutputStarted();
  const calls = emittedCalls || [];
  finishContinuation(calls, opaque, false);
  state.outcome = candidate.finishReason === "STOP" ? "completed" : "incomplete";
  if (state.commitBinding) await confirmBinding(copilotStreamIdleMs);
  const id = chatId ?? "chatcmpl-" + randomUUID();
  let tail = text.finish();
  if (chatFinish === "stop" && compacting) {
    tail += saveChatCheckpoint(summaryText + tail) + (checkpoint?.pending ? savePendingCheckpoint() : "");
  }
  const refusalTail = refusal?.finish();
  const reasoningTails = reasoningFragments
    ? [...reasoningFragments].map(([field, restorer]) => [field, restorer.finish()]).filter(([, value]) => value)
    : [];
  if (tail || refusalTail || reasoningTails.length) {
    const frame = nativeChatReply(id, target.id, [], null);
    if (tail) frame.choices[0].delta.content = tail;
    if (refusalTail) frame.choices[0].delta.refusal = refusalTail;
    for (const [field, value] of reasoningTails) frame.choices[0].delta[field] = value;
    if (!await writeOrDrain(res, "data: " + JSON.stringify(frame) + "\n\n", { signal: abort.signal })) {
      throw httpError("Antigravity client disconnected", 499);
    }
    if (reasoningTails.length) state.deliveredReasoning = true;
    if (tail || refusalTail) {
      state.deliveredChatContent = true;
      state.deliveredStreamOutput = true;
      markFirstOutput("delta");
    }
  }
  if (calls.length) {
    markToolActivity({ candidates: [{ content: { parts: calls.map(functionCall => ({ functionCall })) } }] }, "gemini");
    markFirstOutput("delta");
    if (!await writeOrDrain(res, "data: " + JSON.stringify(nativeChatReply(id, target.id, calls, null)) + "\n\n", { signal: abort.signal })) {
      throw httpError("Antigravity client disconnected", 499);
    }
    state.deliveredStreamOutput = true;
  }
  const terminal = nativeChatReply(id, target.id, [], chatFinish);
  const usage = state.usageEvent?.usage ? "data: " + JSON.stringify({ ...terminal, choices: [], usage: state.usageEvent.usage }) + "\n\n" : "";
  if (!await writeOrDrain(res, "data: " + JSON.stringify(terminal) + "\n\n" + usage + "data: [DONE]\n\n", { signal: abort.signal })) {
    throw httpError("Antigravity client disconnected", 499);
  }
  state.deliveredStreamOutput = true;
  recordTerminal(state.outcome, geminiTerminalDetails(candidate.finishReason, { hasToolCalls: calls.length > 0, origin: "chat_completion" }));
}

export async function deliverCopilotStreamReply(runtime, turn, reply) {
  const { continuation, opaqueReasoning, keepaliveIntervalMs } = runtime;
  const { res, state, gateway, chatGateway, compacting, handoff, abort, captureUsage, confirmBinding, recordTerminal } = turn || runtime;
  const {
    upstream, converted, target, toolsAllowed, reconnectKey, continued, batchScope, scope,
    checkpoint, copilotStreamIdleMs, finishContinuation, savePendingCheckpoint, saveChatCheckpoint,
  } = reply || runtime;
  if (!upstream.body) {
    sourceResponseFailed(upstream);
    markResponseErrorOrigin("upstream_event");
    throw httpError("Upstream Chat stream has no body", 502);
  }
  const session = state.session;
  let opaque, emittedCalls;
  const onOpaque = scope || continued ? (value, ids) => { opaque = { value, ids, model: target.model }; } : undefined;
  const text = session.count ? createPrivacyTextFragments(session) : { push: value => value, finish: () => "" };
  const thoughtText = session.count && !chatGateway ? createPrivacyTextFragments(session) : null;
  const refusal = session.count && chatGateway ? createPrivacyTextFragments(session) : null;
  const reasoningFragments = session.count && chatGateway ? new Map() : null;
  const reasoningRestorer = field => {
    let restorer = reasoningFragments.get(field);
    if (!restorer) {
      restorer = createPrivacyTextFragments(session);
      reasoningFragments.set(field, restorer);
    }
    return restorer;
  };
  const headers = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" };
  state.interruptedGatewayStream = Boolean(gateway || compacting);
  res.writeHead(200, headers);
  if (reconnectKey) handoff.saveHeaders(200, headers);
  res.flushHeaders();
  markAntigravityProgress("downstream_headers");
  state.keepalive = createSseKeepalive({ res, signal: abort.signal, intervalMs: keepaliveIntervalMs, frame: "\n\n" });
  state.phase = "upstream_event";
  let deliveredContent = false, receivedBytes = false, outputStarted = false, sawStreamToolCall = false;
  const startOutput = async () => {
    if (!await handoff.deliver(abort.signal)) return false;
    outputStarted = true;
    return true;
  };
  const ensureOutputStarted = async () => {
    if (reconnectKey && !outputStarted && !await startOutput()) throw httpError("Antigravity client disconnected", 499);
  };
  const emit = async chunk => {
    const candidate = chunk.response?.candidates?.[0];
    const wire = "data: " + JSON.stringify(gateway ? chunk.response : chunk) + "\n\n";
    if (reconnectKey && !outputStarted) {
      if (!carriesGeminiState(candidate)) {
        await writeInformationalFrame(handoff, wire, state.keepalive, abort.signal);
        return true;
      }
      if (!await startOutput()) return false;
    }
    state.keepalive.activity();
    const written = await writeOrDrain(res, wire, { signal: abort.signal });
    if (written && carriesGeminiState(candidate)) state.interruptedGatewayStream = true;
    if (written && candidate?.finishReason) state.deliveredStreamOutput = true;
    if (written && candidate?.content?.parts?.some(part => part && (
      (part.thought && typeof part.text === "string" && part.text.length > 0)
      || part.thoughtSignature
      || part.thought_signature
    ))) {
      state.deliveredReasoning = true;
    }
    if (written && !deliveredContent && candidate?.content?.parts?.some(part => part.functionCall || !part.thought && part.text)) {
      deliveredContent = true;
      state.deliveredChatContent = true;
      state.deliveredStreamOutput = true;
      markFirstOutput("delta");
      markAntigravityProgress("downstream_first_content");
    }
    return written;
  };
  const gatewayToolChunks = [];
  const chatFrames = [];
  let gatewayTerminal, chatFinish, chatId, summaryText = "";
  for await (const chunk of chatStreamToAntigravity(upstream, converted.originalNames, {
    toolsAllowed,
    onChunk: () => {
      if (!receivedBytes) {
        receivedBytes = true;
        markAntigravityProgress("upstream_first_bytes");
      }
      markUpstreamActivity();
    },
    onProgress: () => abort.setTimeout(copilotStreamIdleMs, "stream_idle_timeout"),
    ...(chatGateway ? {
      onFinish: value => { chatFinish = value; },
      onFrame: value => {
        chatId ||= typeof value.id === "string" ? value.id : undefined;
        const placeholderUsage = value.usage && isZeroTotalChatUsage(value.usage);
        if (placeholderUsage && value.choices?.length === 0) return;
        const frameValue = placeholderUsage ? (({ usage: _ignored, ...rest }) => rest)(value) : value;
        if (state.usageEvent && frameValue.usage && frameValue.choices?.length === 0) return;
        const choice = frameValue.choices?.[0];
        const delta = choice?.delta;
        const hasText = Boolean((typeof delta?.content === "string" ? delta.content : Array.isArray(delta?.content) && delta.content.length)
          || delta?.refusal || delta?.reasoning_content || delta?.reasoning_text || delta?.reasoning);
        if (delta?.tool_calls?.length && !hasText) return;
        if (frameValue.choices?.length === 0 && !frameValue.usage) return;
        if (choice && !hasText && !frameValue.usage && !choice.finish_reason && !delta?.role) return;
        if (hasText || frameValue.usage || chatFrames.length < 16) chatFrames.push(frameValue);
      },
    } : {}),
    onContent: () => markAntigravityProgress("upstream_first_content"),
    onUsage: captureUsage,
    onOpaque,
    onError: (error, detail) => {
      markResponseErrorOrigin("upstream_event");
      const reason = safeUpstreamReason(detail?.code, 200, { stream: true }) || safeUpstreamReason(detail?.type, 200, { stream: true });
      currentRequestContext()?.onHttpError?.({
        code: error.code,
        origin: "upstream_event",
        model_error: true,
        headers: upstream.headers,
        ...(reason ? { upstream_code: reason.code } : {}),
      });
      error.message = reason?.message || "The model source reported an error while streaming.";
    },
  })) {
    const candidate = chunk.response?.candidates?.[0];
    for (const part of candidate?.content?.parts || []) {
      if (part.functionCall) {
        sawStreamToolCall = true;
        if (!gateway && !continued) markFirstOutput("delta");
        if (!chatGateway) await flushPrivacyPartTails(thoughtText, text, emit, true);
        Object.assign(part, session.restoreToolValue(part));
        if ((scope || continued || gateway) && (!emittedCalls || emittedCalls.length <= 256)) {
          (emittedCalls ||= []).push(part.functionCall);
        }
      } else if (!chatGateway && typeof part.text === "string") {
        if (part.thought) {
          if (thoughtText) part.text = thoughtText.push(part.text);
        } else {
          await flushPrivacyPartTails(thoughtText, text, emit, false);
          part.text = text.push(part.text);
          if (part.text) markFirstOutput("delta");
        }
      }
    }
    if (chatGateway) {
      for (const frame of chatFrames.splice(0)) {
        state.keepalive.activity();
        const restored = restoreChatGatewayFrame(frame, { text, refusal, reasoningFragments, reasoningRestorer, session });
        if (compacting && summaryText.length < 1024 * 1024) {
          const deltaContent = restored.choices?.[0]?.delta?.content;
          if (typeof deltaContent === "string") summaryText += deltaContent;
          else if (Array.isArray(deltaContent)) {
            for (const part of deltaContent) {
              if (part?.type === "text" && typeof part.text === "string") summaryText += part.text;
            }
          }
        }
        const hasContent = restored.choices?.some(({ delta }) => {
          const content = delta?.content;
          return delta?.refusal || (Array.isArray(content)
            ? content.some(part => part?.type === "text" ? Boolean(part.text) : Boolean(part))
            : Boolean(content));
        });
        const hasReasoning = restored.choices?.some(({ delta }) => [
          delta?.reasoning_content,
          delta?.reasoning_text,
          delta?.reasoning,
        ].some(value => typeof value === "string" ? value.length > 0 : Array.isArray(value) ? value.length > 0 : Boolean(value)));
        const wire = "data: " + JSON.stringify({ ...restored, model: target.id }) + "\n\n";
        if (reconnectKey && !outputStarted) {
          if (!hasContent) {
            const wroteInfo = await writeInformationalFrame(handoff, wire, state.keepalive, abort.signal);
            if (wroteInfo && hasReasoning) state.deliveredReasoning = true;
            continue;
          }
          if (!await startOutput()) throw httpError("Antigravity client disconnected", 499);
        }
        if (!await writeOrDrain(res, wire, { signal: abort.signal })) throw httpError("Antigravity client disconnected", 499);
        if (hasReasoning) state.deliveredReasoning = true;
        if (hasContent) {
          state.deliveredChatContent = true;
          state.deliveredStreamOutput = true;
          markFirstOutput("delta");
        }
      }
      if (candidate?.finishReason) {
        await finishChatGatewayStream({
          res, state, target, compacting, reconnectKey, checkpoint, abort, copilotStreamIdleMs,
          finishContinuation, savePendingCheckpoint, saveChatCheckpoint, confirmBinding, recordTerminal,
          candidate, chatFinish, chatId, summaryText, emittedCalls, opaque, text, refusal, reasoningFragments,
          ensureOutputStarted,
        });
      }
      continue;
    }
    if ((gateway || continued) && candidate?.content?.parts?.some(part => part.functionCall)) {
      gatewayToolChunks.push(chunk);
      continue;
    }
    if (candidate?.finishReason) {
      await flushPrivacyPartTails(thoughtText, text, emit, true);
      if (gatewayToolChunks.length) {
        gatewayTerminal = chunk;
        continue;
      }
      await ensureOutputStarted();
      finishContinuation([], undefined, false);
      if (checkpoint?.pending && candidate.finishReason === "STOP"
        && !await emit({ response: { candidates: [{ index: 0, content: { role: "model", parts: [{ text: savePendingCheckpoint() }] } }] } })) {
        throw httpError("Antigravity client disconnected", 499);
      }
      state.outcome = candidate.finishReason === "STOP" ? "completed" : "incomplete";
    }
    if (candidate?.finishReason && state.commitBinding) await confirmBinding(copilotStreamIdleMs);
    markToolActivity(chunk, "gemini");
    if (!await emit(chunk)) throw httpError("Antigravity client disconnected", 499);
    if (candidate?.finishReason) {
      recordTerminal(state.outcome, geminiTerminalDetails(candidate.finishReason, { hasToolCalls: sawStreamToolCall, origin: "chat_completion" }));
    }
  }
  if (gatewayTerminal) {
    // A detached flight may finish while the new listener is still
    // waiting for its App. Bind the recipient before staging its tools.
    await ensureOutputStarted();
    // An unscoped turn that sent no reply can still report why no tools
    // were issued. After text delivery, a clean EOF can look like success.
    if (continuation && !batchScope && !deliveredContent) state.interruptedGatewayStream = false;
    const serial = Boolean(gateway) && hasRepeatedToolName(emittedCalls);
    finishContinuation(emittedCalls, opaque, serial);
    if (serial) gatewayToolChunks.length = 1;
    const terminal = gatewayTerminal.response.candidates[0].finishReason;
    state.outcome = terminal === "STOP" ? "completed" : "incomplete";
    if (!continued && scope && state.outcome === "completed" && !abort.signal.aborted) {
      opaqueReasoning.remember(scope, emittedCalls, opaque);
    }
    if (state.commitBinding) await confirmBinding(copilotStreamIdleMs);
    markFirstOutput("delta");
    for (const chunk of [...gatewayToolChunks, gatewayTerminal]) {
      markToolActivity(chunk, "gemini");
      if (!await emit(chunk)) throw httpError("Antigravity client disconnected", 499);
    }
    recordTerminal(state.outcome, geminiTerminalDetails(terminal, { hasToolCalls: true, origin: "chat_completion" }));
  } else if (!continued && scope && emittedCalls && state.outcome === "completed" && !abort.signal.aborted) {
    opaqueReasoning.remember(scope, emittedCalls, opaque);
  }
  res.end();
}

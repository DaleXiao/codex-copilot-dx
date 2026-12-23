import { randomUUID } from "node:crypto";
import { httpError, readBoundedResponseText } from "./http-transport.mjs";
import { observeSourceStreamFailure } from "./source-admission.mjs";
import { cancelSourceResponse, holdSourceResponse, settleSourceResponse, sourceResponseAccepted, sourceResponseFailed } from "./source-response.mjs";
import { webSseData } from "./stream.mjs";
import { markRequestObservation, markUpstreamHeaders } from "./stream-performance.mjs";
import {
  abortError,
  admissionStreamError,
  bridgeResponseHeaders,
  classifyBridgeBodyError,
  classifyBridgeStreamError,
  extractUpstreamError,
  incompleteStreamError,
  sanitizeUpstreamError,
  tagBridgedUpstreamResponse,
  translateUpstreamErrorResponse,
  unsupportedRequest,
} from "./copilot-messages-errors.mjs";

const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_BYTES = 1024 * 1024;
const MAX_STOP_SEQUENCES = 256;
const MAX_STOP_SEQUENCE_LENGTH = 4096;
const REASONING_STATE_FORMAT = "ccdx-copilot-reasoning-v1";
const DEFAULT_KEEPALIVE_MS = 5000;
const RESPONSES_UPSTREAM_FAILED_MESSAGE = "Copilot failed to complete the Responses request for Claude App.";
const invalidReply = () => Object.assign(httpError("Copilot returned an invalid Responses reply for Claude App.", 502),
  { code: "ccdx_copilot_messages_reply_invalid" });
const invalidTools = () => Object.assign(httpError("Claude App must submit one result for each tool call before continuing.", 400),
  { code: "ccdx_copilot_messages_tool_results", errorType: "invalid_request_error", param: "messages" });
const invalidReasoningState = () => Object.assign(httpError("This Claude conversation contains invalid reasoning state for the selected Copilot model.", 400),
  { code: "ccdx_copilot_messages_reasoning_state_invalid", errorType: "invalid_request_error", param: "messages" });
const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const hasId = value => typeof value === "string" && value.trim().length > 0;
const toolChoices = { auto: "auto", any: "required", none: "none" };
const textPart = text => ({ type: "input_text", text });

function blocks(value, param = "messages") {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (Array.isArray(value)) return value;
  if (value == null) return [];
  throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Message content must be text or an array of content blocks.", param);
}

function inputPart(part) {
  if (part?.type === "text" && typeof part.text === "string") return textPart(part.text);
  const source = part?.source;
  if (part?.type === "image" && source?.type === "base64" && typeof source.data === "string" && source.data
    && /^image\/(png|jpeg|gif|webp)$/.test(source.media_type)) {
    return { type: "input_image", image_url: `data:${source.media_type};base64,${source.data}`, detail: "auto" };
  }
  if (part?.type === "image") {
    throw unsupportedRequest("ccdx_copilot_messages_image_unsupported", "Only inline base64 PNG, JPEG, GIF and WebP images are supported on this Copilot Responses route.", "messages");
  }
  throw unsupportedRequest("ccdx_copilot_messages_content_unsupported", "Unsupported content block type for this Copilot Responses model; only text, inline images and client tools are supported.", "messages");
}

function redactedThinking(model, item) {
  if (!hasId(item.id) || !hasId(item.encrypted_content)) throw invalidReply();
  const wrapped = Buffer.from(JSON.stringify([REASONING_STATE_FORMAT, model, item.id, item.encrypted_content]));
  if (wrapped.length > MAX_REPLY_BYTES) throw invalidReply();
  return { type: "redacted_thinking", data: wrapped.toString("base64") };
}

function copilotReasoning(model, data) {
  if (typeof data !== "string" || data.length > 4 * Math.ceil(MAX_REPLY_BYTES / 3)) throw invalidReasoningState();
  const wrapped = Buffer.from(data, "base64");
  if (wrapped.length > MAX_REPLY_BYTES || wrapped.toString("base64") !== data) throw invalidReasoningState();
  let state;
  try { state = JSON.parse(wrapped.toString("utf8")); } catch { throw invalidReasoningState(); }
  if (!Array.isArray(state) || state.length !== 4 || state[0] !== REASONING_STATE_FORMAT || state[1] !== model
    || !hasId(state[2]) || !hasId(state[3])) throw invalidReasoningState();
  return { type: "reasoning", id: state[2], summary: [], encrypted_content: state[3] };
}

function responsesInput(messages, model) {
  const input = [], seen = new Set(), pending = new Set(), reasoning = new Set();
  let inAssistantTurn = false;
  for (const message of messages) {
    if (!["user", "assistant", "system"].includes(message?.role)) {
      throw unsupportedRequest("ccdx_copilot_messages_role_unsupported", "Message role must be user, assistant or system.", "messages");
    }
    const role = message.role;
    if (role === "assistant") {
      if (!inAssistantTurn && pending.size) throw invalidTools();
      inAssistantTurn = true;
    } else {
      inAssistantTurn = false;
    }
    let content = [];
    const flush = () => {
      if (content.length) input.push({ role, content });
      content = [];
    };
    const turnToolCalls = [];
    for (const part of blocks(message.content, "messages")) {
      if (part?.type === "tool_result" && role === "user") {
        if (!pending.delete(part.tool_use_id) || content.length) throw invalidTools();
        const output = blocks(part.content, "messages").map(inputPart);
        if (part.is_error) output.unshift(textPart("Tool reported an error."));
        input.push({ type: "function_call_output", call_id: part.tool_use_id, output: output.length ? output : "" });
      } else if (role === "assistant" && part?.type === "tool_use") {
        if (!hasId(part.id) || seen.has(part.id) || !hasId(part.name) || !object(part.input)) throw invalidTools();
        seen.add(part.id);
        turnToolCalls.push(part.id);
        flush();
        input.push({ type: "function_call", call_id: part.id, name: part.name, arguments: JSON.stringify(part.input) });
      } else if (role === "assistant" && part?.type === "redacted_thinking") {
        const item = copilotReasoning(model, part.data);
        if (reasoning.has(item.id)) throw invalidReasoningState();
        reasoning.add(item.id);
        flush();
        input.push(item);
      } else {
        if (role !== "assistant" && pending.size) throw invalidTools();
        if (role === "assistant") {
          if (part?.type !== "text" || typeof part.text !== "string") {
            throw unsupportedRequest("ccdx_copilot_messages_assistant_content_unsupported", "Assistant messages on this Copilot Responses route support text, tool_use and redacted_thinking blocks.", "messages");
          }
          content.push({ type: "output_text", text: part.text, annotations: [] });
        } else {
          content.push(inputPart(part));
        }
      }
    }
    flush();
    for (const callId of turnToolCalls) pending.add(callId);
  }
  if (pending.size) throw invalidTools();
  return input;
}

function normalizeStopSequences(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_STOP_SEQUENCES) {
    throw unsupportedRequest("ccdx_copilot_messages_stop_sequences_invalid", "stop_sequences must be an array of non-empty strings.", "stop_sequences");
  }
  const seen = new Set(), sequences = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_STOP_SEQUENCE_LENGTH) {
      throw unsupportedRequest("ccdx_copilot_messages_stop_sequences_invalid", "stop_sequences must be an array of non-empty strings.", "stop_sequences");
    }
    if (!seen.has(item)) {
      seen.add(item);
      sequences.push(item);
    }
  }
  return sequences;
}

function findStopSequence(text, stopSequences) {
  if (!text || !stopSequences.length) return null;
  let best = null;
  for (const sequence of stopSequences) {
    const start = text.indexOf(sequence);
    if (start < 0) continue;
    const end = start + sequence.length;
    if (!best || end < best.end || (end === best.end && start < best.start)) {
      best = { start, end, sequence };
    }
  }
  return best;
}

function responsesBody(body, reasoningEfforts) {
  const thinking = body.thinking?.type;
  if (thinking && !["adaptive", "disabled"].includes(thinking)) {
    throw unsupportedRequest("ccdx_copilot_messages_thinking_unsupported", "This Copilot Responses model only supports adaptive or disabled thinking configuration.", "thinking");
  }
  if (body.output_config?.format) {
    throw unsupportedRequest("ccdx_copilot_messages_output_format_unsupported", "Structured output_config.format is not supported on this Copilot Responses route.", "output_config.format");
  }
  const stopSequences = normalizeStopSequences(body.stop_sequences);
  if (body.top_k !== undefined) {
    throw unsupportedRequest("ccdx_copilot_messages_top_k_unsupported", "top_k is not supported on this Copilot Responses route.", "top_k");
  }
  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    throw unsupportedRequest("ccdx_copilot_messages_tools_invalid", "tools must be an array of custom tool definitions.", "tools");
  }
  // Adaptive thinking alone leaves the upstream default in place.
  const effort = reasoningEfforts.length ? body.output_config?.effort : undefined;
  if (effort !== undefined && !reasoningEfforts.includes(effort))
    throw Object.assign(httpError("This model does not declare the selected reasoning level. Choose a supported level.", 400), { code: "ccdx_api_effort_unavailable", errorType: "invalid_request_error", param: "output_config.effort" });
  const system = blocks(body.system, "system");
  if (system.some(part => part?.type !== "text" || typeof part.text !== "string")) {
    throw unsupportedRequest("ccdx_copilot_messages_system_unsupported", "System prompts on this Copilot Responses route must contain only text blocks.", "system");
  }
  const tools = body.tools?.map(tool => {
    if ((tool?.type && tool.type !== "custom") || !hasId(tool?.name) || !object(tool.input_schema)) {
      throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", "Only custom client tools with a name and object input_schema are supported on this Copilot Responses route.", "tools");
    }
    return { type: "function", name: tool.name, parameters: tool.input_schema, strict: tool.strict === true,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}) };
  });
  const choice = body.tool_choice;
  if (choice && !(choice.type === "tool" ? tools?.some(tool => tool.name === choice.name) : Object.hasOwn(toolChoices, choice.type))) {
    throw unsupportedRequest("ccdx_copilot_messages_tool_choice_unsupported", "Unsupported tool_choice for this Copilot Responses route.", "tool_choice");
  }
  const systemText = system.length ? system.map(part => part.text).join("\n\n") : "";
  const promoteDeveloperInstructions = Boolean(systemText)
    && typeof body.model === "string"
    && /^gpt-6\.(?:2-(?:sol|astra)|3-astra)(?:$|-)/i.test(body.model);
  const input = responsesInput(body.messages, body.model);
  if (promoteDeveloperInstructions) {
    input.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text: systemText }] });
  }
  const native = { model: body.model, input, store: false, stream: body.stream === true,
    include: ["reasoning.encrypted_content"],
    ...(effort === undefined ? {} : { reasoning: { effort } }),
    ...(systemText && !promoteDeveloperInstructions ? { instructions: systemText } : {}),
    ...(body.max_tokens === undefined ? {} : { max_output_tokens: body.max_tokens }),
    ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
    ...(body.top_p === undefined ? {} : { top_p: body.top_p }),
    ...(tools?.length ? { tools, parallel_tool_calls: !choice?.disable_parallel_tool_use,
      ...(choice ? { tool_choice: choice.type === "tool" ? { type: "function", name: choice.name } : toolChoices[choice.type] } : {}) } : {}),
  };
  return { native, stopSequences };
}

const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
function usageFor(value) {
  if (!object(value)) return {};
  const input = tokenCount(value.input_tokens);
  const output = tokenCount(value.output_tokens);
  const cachedRaw = tokenCount(value.input_tokens_details?.cached_tokens);
  const cached = input !== undefined && cachedRaw !== undefined ? Math.min(input, cachedRaw) : undefined;
  return {
    ...(input !== undefined ? { input_tokens: input - (cached || 0) } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(cached !== undefined ? { cache_read_input_tokens: cached } : {}),
  };
}
const messageHead = (model, id) => ({ id, model, type: "message", role: "assistant", content: [], stop_reason: null, stop_sequence: null });
const responseContentKey = (item, contentIndex) => item + ":" + contentIndex;
const reasoningKey = id => "reasoning:" + id;

function responseResult(response, model, declaredTools, previousCalls, fragments = new Map(), stopSequences = []) {
  const incomplete = response?.status === "incomplete";
  const reason = response?.incomplete_details?.reason;
  if (!Array.isArray(response?.output) || (response.status !== "completed" &&
    !(incomplete && ["max_output_tokens", "content_filter"].includes(reason)))) throw invalidReply();
  const result = [], calls = new Set(), reasoning = new Set();
  let refusal = false;
  for (const [index, item] of response.output.entries()) {
    if (item?.type === "reasoning") {
      if (item.encrypted_content) {
        if (reasoning.has(item.id)) throw invalidReply();
        reasoning.add(item.id);
        result.push({ key: reasoningKey(item.id), block: redactedThinking(model, item) });
      }
    } else if (item?.type === "message") {
      if (item.role !== "assistant" || !Array.isArray(item.content)) throw invalidReply();
      for (const [partIndex, part] of item.content.entries()) {
        if (part?.type === "refusal") refusal = true;
        const text = part?.type === "output_text" ? part.text : part?.type === "refusal" ? part.refusal : undefined;
        if (typeof text !== "string") throw invalidReply();
        const key = responseContentKey(item.id ?? index, partIndex);
        const fallbackKey = responseContentKey(index, partIndex);
        if (stopSequences.length && part?.type === "output_text") {
          const match = findStopSequence(text, stopSequences);
          if (match) {
            const truncated = text.slice(0, match.start);
            if (truncated) {
              result.push({ key, fallbackKey, block: { type: "text", text: truncated } });
            }
            // Executable tool calls emitted before a stop sequence must take precedence
            // so the Claude Messages client executes them instead of leaving an unclosed turn.
            const stop = calls.size ? "tool_use" : "stop_sequence";
            const stopSequence = calls.size ? null : match.sequence;
            return { result, stop, stopSequence, usage: usageFor(response.usage) };
          }
        }
        result.push({
          key,
          fallbackKey,
          ...(part?.type === "refusal" ? { refusal: true } : {}),
          block: { type: "text", text },
        });
      }
    } else if (item?.type === "function_call") {
      // An incomplete request cannot deliver a runnable tool invocation.
      if (incomplete) continue;
      const state = fragments.get(item.id);
      const raw = item.arguments || state?.done || state?.parts.join("");
      let input;
      try { if (typeof raw === "string" && Buffer.byteLength(raw) <= MAX_TOOL_BYTES) input = JSON.parse(raw); } catch {}
      if (!object(input) || !hasId(item.call_id) || !declaredTools.has(item.name)
        || calls.has(item.call_id) || previousCalls.has(item.call_id) || calls.size >= 128) throw invalidReply();
      calls.add(item.call_id);
      result.push({ block: { type: "tool_use", id: item.call_id, name: item.name, input } });
    } else throw invalidReply();
  }
  const stop = incomplete ? reason === "max_output_tokens" ? "max_tokens" : "refusal"
    : calls.size ? "tool_use" : refusal ? "refusal" : "end_turn";
  return { result, stop, stopSequence: null, usage: usageFor(response.usage) };
}

async function* translateEvents(upstream, model, declaredTools, previousCalls, { signal, now = Date.now, keepaliveMs = DEFAULT_KEEPALIVE_MS, stopSequences = [] } = {}) {
  const encoder = new TextEncoder();
  const holdback = stopSequences.length ? Math.max(...stopSequences.map(seq => seq.length)) - 1 : 0;
  let lastEmitAt = now();
  const emit = (type, fields = {}) => {
    lastEmitAt = now();
    return encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  };
  const message = messageHead(model, "msg_" + randomUUID());
  const fragments = new Map(), streamed = new Map(), streamedAliases = new Set(), deferred = new Map(), deferredAliases = new Map(), matchedKeys = new Set(), pendingReasoning = new Set();
  let index = 0, active, lastDeferredKey, final, failedEvent, matchedStopSequence = null, deferredStopSequence = null, observedUsage, started = false, accepted = false, bytes = 0, deferText = false;
  const start = () => emit("message_start", { message: { ...message, usage: usageFor(observedUsage) } });
  const hasText = state => Boolean(state && (state.pending.length > 0 || state.parts.some(part => part.length > 0)));
  const trimDeferredAfter = stopKey => {
    let drop = false;
    for (const key of [...deferred.keys()]) {
      if (drop) deferred.delete(key);
      else if (key === stopKey) drop = true;
    }
  };
  const recordDoneText = (key, fallbackKey, text) => {
    if (typeof text !== "string" || !text.length || deferredStopSequence !== null) return;
    if (streamed.has(key) || streamedAliases.has(key) || (fallbackKey && (streamed.has(fallbackKey) || streamedAliases.has(fallbackKey)))) {
      const match = stopSequences.length ? findStopSequence(text, stopSequences) : null;
      if (match) {
        if (active && (active.key === key || (fallbackKey && active.key === fallbackKey))) {
          const emitted = active.parts.join("");
          if (text.startsWith(emitted + active.pending) && emitted.length <= match.start) {
            active.pending = text.slice(emitted.length, match.start);
          }
        }
        deferred.clear();
        deferredStopSequence = match.sequence;
        deferText = true;
      }
      return;
    }
    const existingKey = deferred.has(key)
      ? key
      : fallbackKey && deferred.has(fallbackKey)
        ? fallbackKey
        : deferredAliases.get(key) || (fallbackKey ? deferredAliases.get(fallbackKey) : undefined);
    let state = existingKey ? deferred.get(existingKey) : undefined;
    if (hasText(state)) {
      const current = state.parts.join("") + state.pending;
      if (text.startsWith(current) && text.length > current.length) {
        const { matched } = appendWithStop(state, text.slice(current.length));
        if (matched !== null) {
          deferredStopSequence = matched;
          trimDeferredAfter(existingKey);
        }
      } else {
        const match = stopSequences.length ? findStopSequence(text, stopSequences) : null;
        if (match) {
          const prefix = text.slice(0, match.start);
          state.parts = prefix ? [prefix] : [];
          state.pending = "";
          deferredStopSequence = match.sequence;
          trimDeferredAfter(existingKey);
        }
      }
      return;
    }
    if (!state) {
      state = { parts: [], pending: "" };
      deferred.set(key, state);
      lastDeferredKey = null;
    }
    if (fallbackKey && fallbackKey !== key) {
      deferredAliases.set(fallbackKey, existingKey || key);
      deferredAliases.set(key, existingKey || key);
    }
    deferText = true;
    const { matched } = appendWithStop(state, text);
    if (matched !== null) {
      deferredStopSequence = matched;
      trimDeferredAfter(existingKey || key);
    }
  };
  const appendWithStop = (state, delta) => {
    if (!stopSequences.length) {
      state.parts.push(delta);
      return { emitText: delta, matched: null };
    }
    const candidate = state.pending + delta;
    const match = findStopSequence(candidate, stopSequences);
    if (match) {
      const emitText = candidate.slice(0, match.start);
      state.pending = "";
      if (emitText) state.parts.push(emitText);
      return { emitText, matched: match.sequence };
    }
    let safeLen = candidate.length - holdback;
    if (safeLen > 0 && safeLen < candidate.length) {
      const lastCode = candidate.charCodeAt(safeLen - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) safeLen -= 1;
    }
    if (safeLen > 0) {
      const emitText = candidate.slice(0, safeLen);
      state.pending = candidate.slice(safeLen);
      state.parts.push(emitText);
      return { emitText, matched: null };
    }
    state.pending = candidate;
    return { emitText: "", matched: null };
  };
  function* flushActivePending() {
    if (!active?.pending) return;
    if (!started) { yield start(); started = true; }
    if (!active.blockStarted) {
      active.blockStarted = true;
      yield emit("content_block_start", { index, content_block: { type: "text", text: "" } });
    }
    const tail = active.pending;
    active.pending = "";
    active.parts.push(tail);
    yield emit("content_block_delta", { index, delta: { type: "text_delta", text: tail } });
  }
  function* flushDeferredText() {
    const blocks = [];
    for (const [key, state] of deferred) {
      const text = state.parts.join("") + state.pending;
      state.pending = "";
      if (text) blocks.push({ key, parts: [text], text });
    }
    deferred.clear();
    if (!blocks.length) return;
    if (!started) { yield start(); started = true; }
    if (active?.blockStarted) { yield emit("content_block_stop", { index: index++ }); active = null; }
    else active = null;
    for (const { key, parts, text } of blocks) {
      yield emit("content_block_start", { index, content_block: { type: "text", text: "" } });
      yield emit("content_block_delta", { index, delta: { type: "text_delta", text } });
      yield emit("content_block_stop", { index: index++ });
      streamed.set(key, { parts, pending: "" });
    }
  }
  try {
    for await (const data of webSseData(upstream)) {
      if (data === "[DONE]") break;
      bytes += Buffer.byteLength(data);
      if (bytes > MAX_REPLY_BYTES) throw invalidReply();
      const event = JSON.parse(data);
      if (!object(event)) throw invalidReply();
      const eventUsage = event.response?.usage || event.usage;
      if (object(eventUsage) && Object.keys(usageFor(eventUsage)).length) observedUsage = eventUsage;
      const type = event.type;
      if (type === "response.completed" || type === "response.incomplete") {
        final = responseResult(event.response, model, declaredTools, previousCalls, fragments, stopSequences);
        for (const [key, state] of streamed) {
          const match = final.result.find(item => item.key === key || item.fallbackKey === key);
          if (!match || matchedKeys.has(match.key) || match.block.text !== state.parts.join("") + state.pending) throw invalidReply();
          matchedKeys.add(match.key);
        }
        deferred.clear();
        deferredAliases.clear();
        accepted = true;
        sourceResponseAccepted(upstream);
        break;
      }
      if (type === "response.failed" || type === "error" || (!type && event.error)) {
        const upstreamError = extractUpstreamError(event);
        observeSourceStreamFailure(upstream, admissionStreamError(upstreamError));
        failedEvent = sanitizeUpstreamError(upstreamError, { fallbackMessage: RESPONSES_UPSTREAM_FAILED_MESSAGE });
        break;
      }
      if ((type === "response.output_item.added" || type === "response.output_item.done") && event.item?.type === "reasoning") {
        const key = event.item.id ?? event.output_index;
        if (type === "response.output_item.added") pendingReasoning.add(key);
        else pendingReasoning.delete(key);
        // Intermediate ciphertext can differ from the final replayable state.
        if (event.item.encrypted_content) deferText = true;
      }
      if ((type === "response.output_item.added" || type === "response.output_item.done") && event.item?.type === "function_call") {
        deferText = true;
      }
      if (type === "response.function_call_arguments.delta" || type === "response.function_call_arguments.done") {
        if (deferredStopSequence === null || hasId(event.item_id)) {
          if (!hasId(event.item_id)) throw invalidReply();
          const args = fragments.get(event.item_id) || { parts: [], done: "" };
          if (type.endsWith(".delta") && typeof event.delta === "string") args.parts.push(event.delta);
          if (type.endsWith(".done") && typeof event.arguments === "string") args.done = event.arguments;
          fragments.set(event.item_id, args);
          deferText = true;
        }
      }
      if (type === "response.output_text.done") {
        const contentIndex = event.content_index ?? 0;
        const key = responseContentKey(event.item_id ?? event.output_index ?? 0, contentIndex);
        const fallbackKey = event.output_index !== undefined ? responseContentKey(event.output_index, contentIndex) : null;
        recordDoneText(key, fallbackKey, event.text);
        if (keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
          if (!started) { yield start(); started = true; }
          yield emit("ping");
        }
        continue;
      }
      if (type === "response.output_item.done" && event.item?.type === "message" && event.item.role === "assistant" && Array.isArray(event.item.content)) {
        for (const [partIndex, part] of event.item.content.entries()) {
          if (deferredStopSequence !== null) break;
          if (part?.type !== "output_text") continue;
          const key = responseContentKey(event.item.id ?? event.output_index ?? 0, partIndex);
          const fallbackKey = event.output_index !== undefined ? responseContentKey(event.output_index, partIndex) : null;
          recordDoneText(key, fallbackKey, part.text);
        }
        if (keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
          if (!started) { yield start(); started = true; }
          yield emit("ping");
        }
        continue;
      }
      if (type === "response.output_text.delta" && pendingReasoning.size) deferText = true;
      if (type === "response.output_text.delta" && (deferText || deferredStopSequence !== null)) {
        if (deferredStopSequence === null) {
          if (typeof event.delta !== "string") throw invalidReply();
          const contentIndex = event.content_index ?? 0;
          const key = responseContentKey(event.item_id ?? event.output_index ?? 0, contentIndex);
          const fallbackKey = event.output_index !== undefined ? responseContentKey(event.output_index, contentIndex) : null;
          if (lastDeferredKey !== key) {
            if (streamed.has(key) || deferred.has(key)) throw invalidReply();
            deferred.set(key, { parts: [], pending: "" });
            if (fallbackKey && fallbackKey !== key) {
              deferredAliases.set(fallbackKey, key);
              deferredAliases.set(key, key);
            }
            lastDeferredKey = key;
          }
          const { matched } = appendWithStop(deferred.get(key), event.delta);
          if (matched !== null) deferredStopSequence = matched;
        }
        if (keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
          if (!started) { yield start(); started = true; }
          yield emit("ping");
        }
        continue;
      }
      if (type !== "response.output_text.delta") {
        if (keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
          if (!started) { yield start(); started = true; }
          yield emit("ping");
        }
        continue;
      }
      if (typeof event.delta !== "string") throw invalidReply();
      const contentIndex = event.content_index ?? 0;
      const key = responseContentKey(event.item_id ?? event.output_index ?? 0, contentIndex);
      const fallbackKey = event.output_index !== undefined ? responseContentKey(event.output_index, contentIndex) : null;
      if (active?.key !== key) {
        if (streamed.has(key)) throw invalidReply();
        yield* flushActivePending();
        if (active?.blockStarted) yield emit("content_block_stop", { index: index++ });
        active = { key, parts: [], pending: "", blockStarted: false };
        streamed.set(key, active);
        if (fallbackKey && fallbackKey !== key) streamedAliases.add(fallbackKey);
      }
      const { emitText, matched } = appendWithStop(active, event.delta);
      if (!stopSequences.length || emitText) {
        if (!started) { yield start(); started = true; }
        if (!active.blockStarted) {
          active.blockStarted = true;
          yield emit("content_block_start", { index, content_block: { type: "text", text: "" } });
        }
        yield emit("content_block_delta", { index, delta: { type: "text_delta", text: emitText } });
      } else if (matched === null && keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
        if (!started) { yield start(); started = true; }
        yield emit("ping");
      }
      if (matched !== null) {
        matchedStopSequence = matched;
        accepted = true;
        sourceResponseAccepted(upstream);
        break;
      }
    }
    if (signal?.aborted) throw abortError(signal);
    if (failedEvent) {
      await cancelSourceResponse(upstream);
      settleSourceResponse(upstream, false);
      yield* flushActivePending();
      yield* flushDeferredText();
      yield emit("error", { error: failedEvent.error });
      return;
    }
    if (matchedStopSequence !== null) {
      await cancelSourceResponse(upstream);
      settleSourceResponse(upstream, true);
      if (!started) { yield start(); started = true; }
      yield* flushActivePending();
      if (active?.blockStarted) { yield emit("content_block_stop", { index: index++ }); active = null; }
      else active = null;
      yield emit("message_delta", { delta: { stop_reason: "stop_sequence", stop_sequence: matchedStopSequence }, usage: usageFor(observedUsage) });
      yield emit("message_stop");
      return;
    }
    if (!final) throw incompleteStreamError();
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, true);
    if (!started) { yield start(); started = true; }
    yield* flushActivePending();
    if (active?.blockStarted) { yield emit("content_block_stop", { index: index++ }); active = null; }
    else active = null;
    for (const { key, block } of final.result) {
      if (matchedKeys.has(key)) continue;
      if (block.type === "redacted_thinking") {
        yield emit("content_block_start", { index, content_block: block });
        yield emit("content_block_stop", { index: index++ });
        continue;
      }
      const tool = block.type === "tool_use";
      yield emit("content_block_start", { index, content_block: tool ? { ...block, input: {} } : { ...block, text: "" } });
      yield emit("content_block_delta", { index, delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } });
      yield emit("content_block_stop", { index: index++ });
    }
    const finalUsage = Object.keys(final.usage).length ? final.usage : usageFor(observedUsage);
    yield emit("message_delta", { delta: { stop_reason: final.stop, stop_sequence: final.stopSequence }, usage: finalUsage });
    yield emit("message_stop");
  } catch (error) {
    if (signal?.aborted) throw error;
    sourceResponseFailed(upstream);
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, false);
    yield* flushActivePending();
    yield* flushDeferredText();
    yield emit("error", { error: classifyBridgeStreamError(error, invalidReply()) });
  } finally {
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, accepted);
  }
}

export async function copilotResponsesMessages(client, body, { reasoningEfforts = [], ...options } = {}) {
  const cancellation = body.stream ? new AbortController() : null;
  const signal = cancellation && options.signal
    ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation?.signal ?? options.signal;
  const { native, stopSequences } = responsesBody(body, reasoningEfforts);
  // Claude App's discovery probe is identified by the Messages gateway.
  // Copilot Responses requires at least 16, even for this diagnostic request.
  if (options.onClaudeHealthProbe && typeof native.max_output_tokens === "number" && native.max_output_tokens < 16) native.max_output_tokens = 16;
  const declaredTools = new Set(native.tools?.map(tool => tool.name));
  const previousCalls = new Set(native.input.filter(item => item.type === "function_call").map(item => item.call_id));
  const upstream = await client.responses(native, { ...options, signal });
  markUpstreamHeaders(upstream.status);
  if (native.reasoning) markRequestObservation({ reasoning_effort_sent: native.reasoning.effort });
  if (!upstream.ok) {
    try { options.onUpstreamErrorHeaders?.(upstream.status); } catch { /* Optional admission release cannot hide the upstream response. */ }
    return translateUpstreamErrorResponse(upstream, {
      signal: options.signal,
      label: "Copilot Responses error reply",
      fallbackMessage: RESPONSES_UPSTREAM_FAILED_MESSAGE,
      errorBodyTimeoutMs: options.errorBodyTimeoutMs,
    });
  }
  holdSourceResponse(upstream);
  if (body.stream) {
    const events = translateEvents(upstream, body.model, declaredTools, previousCalls, {
      signal,
      now: typeof options.now === "function" ? options.now : Date.now,
      keepaliveMs: Number.isFinite(options.keepaliveMs) ? options.keepaliveMs : DEFAULT_KEEPALIVE_MS,
      stopSequences,
    });
    return new Response(new ReadableStream({
      async pull(controller) {
        const next = await events.next();
        if (next.done) controller.close();else controller.enqueue(next.value);
      },
      async cancel(reason) {
        cancellation.abort(reason);
        await cancelSourceResponse(upstream, reason);
        await events.return();
        settleSourceResponse(upstream, false);
      },
    }), { headers: bridgeResponseHeaders(upstream.headers, "text/event-stream") });
  }
  let accepted = false;
  try {
    let response;
    try {
      response = JSON.parse(await readBoundedResponseText(upstream, {
        maxBytes: MAX_REPLY_BYTES, signal: options.signal, label: "Copilot Responses reply",
      }));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      sourceResponseFailed(upstream);
      if (error instanceof SyntaxError) throw invalidReply();
      if (error?.code && Number.isInteger(error?.statusCode)) throw error;
      throw classifyBridgeBodyError(error);
    }
    if (response?.status === "failed" || response?.type === "error" || (object(response) && response.error)) {
      const upstreamError = extractUpstreamError(response);
      observeSourceStreamFailure(upstream, admissionStreamError(upstreamError));
      const mapped = sanitizeUpstreamError(upstreamError, { fallbackMessage: RESPONSES_UPSTREAM_FAILED_MESSAGE });
      return tagBridgedUpstreamResponse(
        Response.json({ type: "error", error: mapped.error }, {
          status: mapped.status,
          headers: bridgeResponseHeaders(upstream.headers, "application/json"),
        }),
        { upstreamStatus: upstream.status, origin: "upstream_response" },
      );
    }
    let reply;
    try {
      reply = responseResult(response, body.model, declaredTools, previousCalls, undefined, stopSequences);
    } catch (error) {
      sourceResponseFailed(upstream);
      throw error;
    }
    accepted = true;
    sourceResponseAccepted(upstream);
    return Response.json({ ...messageHead(body.model, response.id || "msg_" + randomUUID()),
      content: reply.result.map(item => item.block), usage: reply.usage,
      stop_reason: reply.stop, stop_sequence: reply.stopSequence },
      { headers: bridgeResponseHeaders(upstream.headers, "application/json") });
  } finally {
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, accepted);
  }
}

import { randomUUID } from "node:crypto";
import { httpError, readBoundedResponseText } from "./http-transport.mjs";
import { cancelSourceResponse, sourceResponseAccepted, sourceResponseFailed } from "./source-response.mjs";
import { webSseData } from "./stream.mjs";

const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_BYTES = 1024 * 1024;
const invalidReply = () => httpError("Copilot returned an invalid Responses reply for Claude App.", 502);
const unsupported = () => httpError("This Copilot Responses model supports text, inline images and client tools through Claude App.", 400);
const invalidTools = () => Object.assign(httpError("Claude App must submit one result for each tool call before continuing.", 400),
  { code: "ccdx_copilot_messages_tool_results" });
const opaqueState = () => Object.assign(httpError("This Copilot reply requires reasoning state that Claude App cannot replay.", 502),
  { code: "ccdx_copilot_messages_reasoning_state" });
const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const hasId = value => typeof value === "string" && value.trim().length > 0;
const toolChoices = { auto: "auto", any: "required", none: "none" };
const textPart = text => ({ type: "input_text", text });

function blocks(value) {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (Array.isArray(value)) return value;
  if (value == null) return [];
  throw unsupported();
}

function inputPart(part) {
  if (part?.type === "text" && typeof part.text === "string") return textPart(part.text);
  const source = part?.source;
  if (part?.type === "image" && source?.type === "base64" && typeof source.data === "string" && source.data
    && /^image\/(png|jpeg|gif|webp)$/.test(source.media_type)) {
    return { type: "input_image", image_url: `data:${source.media_type};base64,${source.data}`, detail: "auto" };
  }
  throw unsupported();
}

function responsesInput(messages) {
  const input = [], seen = new Set(), pending = new Set();
  for (const message of messages) {
    if (!["user", "assistant", "system"].includes(message?.role)) throw unsupported();
    const role = message.role;
    let content = [];
    const flush = () => {
      if (content.length) input.push({ role, content });
      content = [];
    };
    for (const part of blocks(message.content)) {
      if (part?.type === "tool_result" && role === "user") {
        if (!pending.delete(part.tool_use_id) || content.length) throw invalidTools();
        const output = blocks(part.content).map(inputPart);
        if (part.is_error) output.unshift(textPart("Tool reported an error."));
        input.push({ type: "function_call_output", call_id: part.tool_use_id, output: output.length ? output : "" });
      } else if (role === "assistant" && part?.type === "tool_use") {
        if (!hasId(part.id) || seen.has(part.id) || !hasId(part.name) || !object(part.input)) throw invalidTools();
        seen.add(part.id);
        flush();
        input.push({ type: "function_call", call_id: part.id, name: part.name, arguments: JSON.stringify(part.input) });
      } else {
        if (pending.size) throw invalidTools();
        if (role === "assistant") {
          if (part?.type !== "text" || typeof part.text !== "string") throw unsupported();
          content.push({ type: "output_text", text: part.text, annotations: [] });
        } else {
          content.push(inputPart(part));
        }
      }
    }
    flush();
    if (role === "assistant") {
      if (pending.size) throw invalidTools();
      for (const part of blocks(message.content)) if (part?.type === "tool_use") pending.add(part.id);
    }
  }
  if (pending.size) throw invalidTools();
  return input;
}

function responsesBody(body) {
  // Claude App sends adaptive thinking by default even when the gateway does not
  // advertise reasoning controls. Leave reasoning at the MAI model's default.
  const thinking = body.thinking?.type;
  if ((thinking && !["adaptive", "disabled"].includes(thinking)) || body.output_config?.format || body.stop_sequences?.length
    || body.top_k !== undefined || (body.tools !== undefined && !Array.isArray(body.tools))) throw unsupported();
  const system = blocks(body.system);
  if (system.some(part => part?.type !== "text" || typeof part.text !== "string")) throw unsupported();
  const tools = body.tools?.map(tool => {
    if ((tool?.type && tool.type !== "custom") || !hasId(tool?.name) || !object(tool.input_schema)) throw unsupported();
    return { type: "function", name: tool.name, parameters: tool.input_schema, strict: tool.strict === true,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}) };
  });
  const choice = body.tool_choice;
  if (choice && !(choice.type === "tool" ? tools?.some(tool => tool.name === choice.name) : Object.hasOwn(toolChoices, choice.type))) throw unsupported();
  return { model: body.model, input: responsesInput(body.messages), store: false, stream: body.stream === true,
    include: ["reasoning.encrypted_content"],
    ...(system.length ? { instructions: system.map(part => part.text).join("\n\n") } : {}),
    ...(body.max_tokens === undefined ? {} : { max_output_tokens: body.max_tokens }),
    ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
    ...(body.top_p === undefined ? {} : { top_p: body.top_p }),
    ...(tools?.length ? { tools, parallel_tool_calls: !choice?.disable_parallel_tool_use,
      ...(choice ? { tool_choice: choice.type === "tool" ? { type: "function", name: choice.name } : toolChoices[choice.type] } : {}) } : {}),
  };
}

const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
function usageFor(value) {
  const input = tokenCount(value?.input_tokens), cached = Math.min(input, tokenCount(value?.input_tokens_details?.cached_tokens));
  return { input_tokens: input - cached, output_tokens: tokenCount(value?.output_tokens),
    ...(cached ? { cache_read_input_tokens: cached } : {}) };
}
const messageHead = (model, id) => ({ id, model, type: "message", role: "assistant", content: [], stop_reason: null, stop_sequence: null });
const responseContentKey = (item, contentIndex) => item + ":" + contentIndex;

function responseResult(response, declaredTools, previousCalls, fragments = new Map()) {
  const incomplete = response?.status === "incomplete";
  const reason = response?.incomplete_details?.reason;
  if (!Array.isArray(response?.output) || (response.status !== "completed" &&
    !(incomplete && ["max_output_tokens", "content_filter"].includes(reason)))) throw invalidReply();
  const result = [], calls = new Set();
  let refusal = false;
  for (const [index, item] of response.output.entries()) {
    if (item?.type === "reasoning") {
      if (item.encrypted_content) throw opaqueState();
    } else if (item?.type === "message") {
      if (item.role !== "assistant" || !Array.isArray(item.content)) throw invalidReply();
      for (const [partIndex, part] of item.content.entries()) {
        if (part?.type === "refusal") refusal = true;
        const text = part?.type === "output_text" ? part.text : part?.type === "refusal" ? part.refusal : undefined;
        if (typeof text !== "string") throw invalidReply();
        result.push({ key: responseContentKey(item.id ?? index, partIndex), block: { type: "text", text } });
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
  return { result, stop, usage: usageFor(response.usage) };
}

async function* translateEvents(upstream, model, declaredTools, previousCalls) {
  const encoder = new TextEncoder();
  const emit = (type, fields = {}) => encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  const message = messageHead(model, "msg_" + randomUUID());
  const fragments = new Map(), streamed = new Map();
  let index = 0, active, final, started = false, bytes = 0;
  const start = () => emit("message_start", { message: { ...message, usage: usageFor() } });
  try {
    for await (const data of webSseData(upstream)) {
      if (data === "[DONE]") break;
      bytes += Buffer.byteLength(data);
      if (bytes > MAX_REPLY_BYTES) throw invalidReply();
      const event = JSON.parse(data);
      const type = event.type;
      if (type === "response.completed" || type === "response.incomplete") {
        final = responseResult(event.response, declaredTools, previousCalls, fragments);
        for (const [key, parts] of streamed) {
          const expected = final.result.find(item => item.key === key)?.block.text;
          if (expected !== parts.join("")) throw invalidReply();
        }
        sourceResponseAccepted(upstream);
        break;
      }
      if (type === "response.failed" || type === "error") throw invalidReply();
      if (type === "response.function_call_arguments.delta" || type === "response.function_call_arguments.done") {
        if (!hasId(event.item_id)) throw invalidReply();
        const args = fragments.get(event.item_id) || { parts: [], done: "" };
        if (type.endsWith(".delta") && typeof event.delta === "string") args.parts.push(event.delta);
        if (type.endsWith(".done") && typeof event.arguments === "string") args.done = event.arguments;
        fragments.set(event.item_id, args);
      }
      if (type !== "response.output_text.delta") continue;
      if (typeof event.delta !== "string") throw invalidReply();
      if (!started) { yield start();started = true; }
      const key = responseContentKey(event.item_id ?? event.output_index, event.content_index);
      if (active?.key !== key) {
        if (streamed.has(key)) throw invalidReply();
        if (active) yield emit("content_block_stop", { index: index++ });
        active = { key, parts: [] };
        streamed.set(key, active.parts);
        yield emit("content_block_start", { index, content_block: { type: "text", text: "" } });
      }
      active.parts.push(event.delta);
      yield emit("content_block_delta", { index, delta: { type: "text_delta", text: event.delta } });
    }
    if (!final) throw invalidReply();
    if (!started) yield start();
    if (active) yield emit("content_block_stop", { index: index++ });
    for (const { key, block } of final.result) {
      if (streamed.has(key)) continue;
      const tool = block.type === "tool_use";
      yield emit("content_block_start", { index, content_block: tool ? { ...block, input: {} } : { ...block, text: "" } });
      yield emit("content_block_delta", { index, delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } });
      yield emit("content_block_stop", { index: index++ });
    }
    yield emit("message_delta", { delta: { stop_reason: final.stop, stop_sequence: null }, usage: final.usage });
    yield emit("message_stop");
  } catch (error) {
    sourceResponseFailed(upstream);
    const reason = error.code === "ccdx_copilot_messages_reasoning_state" ? opaqueState() : invalidReply();
    yield emit("error", { error: { type: "api_error", ...(reason.code ? { code: reason.code } : {}), message: reason.message } });
  } finally { await cancelSourceResponse(upstream); }
}

export async function copilotResponsesMessages(client, body, options) {
  const cancellation = body.stream ? new AbortController() : null;
  const signal = cancellation && options.signal
    ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation?.signal ?? options.signal;
  const native = responsesBody(body);
  // Claude App's one-token discovery probe is identified by the Messages gateway.
  // Copilot Responses requires at least 16, even for this diagnostic request.
  if (options.onClaudeHealthProbe && native.max_output_tokens === 1) native.max_output_tokens = 16;
  const declaredTools = new Set(native.tools?.map(tool => tool.name));
  const previousCalls = new Set(native.input.filter(item => item.type === "function_call").map(item => item.call_id));
  const upstream = await client.responses(native, { ...options, signal });
  if (!upstream.ok) return upstream;
  if (body.stream) {
    const events = translateEvents(upstream, body.model, declaredTools, previousCalls);
    return new Response(new ReadableStream({
      async pull(controller) {
        const next = await events.next();
        if (next.done) controller.close();else controller.enqueue(next.value);
      },
      async cancel(reason) {
        cancellation.abort(reason);
        await cancelSourceResponse(upstream, reason);
        await events.return();
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  }
  try {
    const response = JSON.parse(await readBoundedResponseText(upstream, {
      maxBytes: MAX_REPLY_BYTES, signal: options.signal, label: "Copilot Responses reply",
    }));
    const reply = responseResult(response, declaredTools, previousCalls);
    return Response.json({ ...messageHead(body.model, response.id || "msg_" + randomUUID()),
      content: reply.result.map(item => item.block), usage: reply.usage, stop_reason: reply.stop });
  } finally { await cancelSourceResponse(upstream); }
}

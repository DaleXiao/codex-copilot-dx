import { randomUUID } from "node:crypto";
import { httpError, readBoundedResponseText } from "./http-transport.mjs";
import { cancelSourceResponse, sourceResponseAccepted, sourceResponseFailed } from "./source-response.mjs";
import { webSseData } from "./stream.mjs";
import { copilotResponsesMessages } from "./copilot-messages-responses.mjs";

const unsupported = () => httpError("This Copilot model supports text, images and client tools through Claude App.", 400);
const invalidReply = () => httpError("Copilot returned an incomplete or invalid Messages response.", 502);
const object = value => value && typeof value === "object" && !Array.isArray(value);
const textParts = value => typeof value === "string" ? [{ type: "text", text: value }] : value || [];
function contentPart(part) {
  if (part.type === "text") return { type: "text", text: part.text };
  if (part.type === "image" && part.source?.type === "base64" && /^image\/(png|jpeg|gif|webp)$/.test(part.source.media_type))
    return { type: "image_url", image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` } };
  throw unsupported();
}

function chatBody(body) {
  const messages = [];
  if (body.system) {
    const system = textParts(body.system);
    if (system.some(part => part.type !== "text")) throw unsupported();
    messages.push({ role: "system", content: system.map(part => part.text).join("\n\n") });
  }
  for (const message of body.messages) {
    const content = [], toolCalls = [];
    for (const part of textParts(message.content)) {
      if (message.role === "assistant" && part.type === "tool_use") {
        toolCalls.push({ id: part.id, type: "function", function: { name: part.name, arguments: JSON.stringify(part.input) } });
      } else if (message.role === "user" && part.type === "tool_result") {
        if (content.length) messages.push({ role: "user", content: content.splice(0) });
        const result = textParts(part.content).map(contentPart);
        if (result.some(item => item.type !== "text")) throw unsupported();
        messages.push({ role: "tool", tool_call_id: part.tool_use_id, content: result.map(item => item.text).join("\n") });
      } else {
        content.push(contentPart(part));
      }
    }
    if (content.length || toolCalls.length) messages.push({ role: message.role,
      content: message.role === "assistant" ? content.map(part => {
        if (part.type !== "text") throw unsupported();
        return part.text;
      }).join("") || null : content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
  }
  if (body.thinking?.type && body.thinking.type !== "disabled" || body.output_config?.format) throw unsupported();
  const tools = body.tools?.map(tool => {
    if (tool.type && tool.type !== "custom" || !object(tool.input_schema)) throw unsupported();
    return { type: "function", function: { name: tool.name, description: tool.description,
      parameters: tool.input_schema, ...(tool.strict === true ? { strict: true } : {}) } };
  });
  const choice = body.tool_choice;
  const toolChoice = { auto: "auto", any: "required", none: "none" };
  if (choice && choice.type !== "tool" && !Object.hasOwn(toolChoice, choice.type)) throw unsupported();
  return { model: body.model, messages, max_tokens: body.max_tokens, stream: body.stream === true,
    ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
    ...(body.top_p === undefined ? {} : { top_p: body.top_p }),
    ...(body.stop_sequences?.length ? { stop: body.stop_sequences } : {}),
    ...(tools?.length ? { tools,
      ...(choice ? { tool_choice: choice.type === "tool" ? { type: "function", function: { name: choice.name } } : toolChoice[choice.type] } : {}),
      ...(choice?.disable_parallel_tool_use ? { parallel_tool_calls: false } : {}) } : {}),
  };
}

function usageFor(value) {
  const cached = value?.prompt_tokens_details?.cached_tokens ?? 0;
  return { input_tokens: Math.max(0, (value?.prompt_tokens ?? 0) - cached), output_tokens: value?.completion_tokens ?? 0,
    ...(cached ? { cache_read_input_tokens: cached } : {}) };
}
const stopReason = reason => ({ stop: "end_turn", length: "max_tokens", tool_calls: "tool_use", content_filter: "refusal" })[reason];
const messageHead = (model, id = "msg_" + randomUUID()) => ({ id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null });
function toolBlock(call, serialized = call.function?.arguments) {
  if (!call.id || !call.function?.name) throw invalidReply();
  let input;
  try { input = JSON.parse(serialized); } catch { throw invalidReply(); }
  if (!object(input)) throw invalidReply();
  return { type: "tool_use", id: call.id, name: call.function.name, input };
}

async function* messageEvents(upstream, model) {
  let started = false, textIndex = null, nextIndex = 0, finish, usage, complete = false;
  const calls = new Map(), encoder = new TextEncoder();
  const event = (type, fields = {}) => encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  try {
    for await (const data of webSseData(upstream)) {
      if (data === "[DONE]") { complete = true; break; }
      const chunk = JSON.parse(data);
      if (chunk.error) throw invalidReply();
      const choice = chunk.choices?.[0], delta = choice?.delta;
      if (chunk.usage) usage = chunk.usage;
      if (!choice) continue;
      if (!started) {
        started = true;
        yield event("message_start", { message: { ...messageHead(model, chunk.id), usage: usageFor(usage) } });
      }
      if (delta?.content) {
        if (textIndex === null) {
          textIndex = nextIndex++;
          yield event("content_block_start", { index: textIndex, content_block: { type: "text", text: "" } });
        }
        yield event("content_block_delta", { index: textIndex, delta: { type: "text_delta", text: delta.content } });
      }
      for (const fragment of delta?.tool_calls || []) {
        if (!Number.isSafeInteger(fragment.index) || fragment.index < 0 || fragment.index >= 128) throw invalidReply();
        const call = calls.get(fragment.index) || { function: { arguments: "" } };
        if (fragment.id) call.id = fragment.id;
        if (fragment.function?.name) call.function.name = fragment.function.name;
        call.function.arguments += fragment.function?.arguments || "";
        if (call.function.arguments.length > 1024 * 1024) throw invalidReply();
        calls.set(fragment.index, call);
      }
      finish = choice.finish_reason || finish;
    }
    const reason = stopReason(finish);
    if (!complete || !started || !reason || (reason === "tool_use") !== (calls.size > 0)) throw invalidReply();
    if (textIndex !== null) yield event("content_block_stop", { index: textIndex });
    for (const call of [...calls].sort(([a], [b]) => a - b).map(([, item]) => item)) {
      const block = toolBlock(call), index = nextIndex++;
      yield event("content_block_start", { index, content_block: { ...block, input: {} } });
      yield event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: call.function.arguments } });
      yield event("content_block_stop", { index });
    }
    yield event("message_delta", { delta: { stop_reason: reason, stop_sequence: null }, usage: usageFor(usage) });
    yield event("message_stop");
    sourceResponseAccepted(upstream);
  } catch {
    sourceResponseFailed(upstream);
    yield event("error", { error: { type: "api_error", message: invalidReply().message } });
  } finally { await cancelSourceResponse(upstream); }
}

export async function copilotMessages(client, body, options, protocol = "chat") {
  if (options.countTokens) return Response.json({ type: "error", error: { type: "not_found_error",
    message: "This Copilot route does not provide Anthropic token counting." } }, { status: 404 });
  if (protocol === "responses") return copilotResponsesMessages(client, body, options);
  const upstream = await client.chatCompletions(chatBody(body), options);
  if (!upstream.ok) return upstream;
  if (body.stream) {
    const events = messageEvents(upstream, body.model);
    return new Response(new ReadableStream({
      async pull(controller) {
        const next = await events.next();
        if (next.done) controller.close();else controller.enqueue(next.value);
      },
      async cancel(reason) { await cancelSourceResponse(upstream, reason);await events.return(); },
    }), { headers: { "Content-Type": "text/event-stream" } });
  }
  try {
    const value = JSON.parse(await readBoundedResponseText(upstream, {
      maxBytes: 16 * 1024 * 1024, signal: options.signal, label: "Copilot Chat reply",
    }));
    const choice = value.choices?.[0], message = choice?.message, reason = stopReason(choice?.finish_reason);
    if (!message || !reason) throw invalidReply();
    const tools = (message.tool_calls || []).map(call => toolBlock(call));
    if ((reason === "tool_use") !== (tools.length > 0)) throw invalidReply();
    return Response.json({ ...messageHead(body.model, value.id), usage: usageFor(value.usage), stop_reason: reason,
      content: [...(message.content ? [{ type: "text", text: message.content }] : []), ...tools] });
  } finally { await cancelSourceResponse(upstream); }
}

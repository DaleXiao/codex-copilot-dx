import { randomUUID } from "node:crypto";
import { httpError, readBoundedResponseText } from "./http-transport.mjs";
import { observeSourceStreamFailure } from "./source-admission.mjs";
import { cancelSourceResponse, holdSourceResponse, notifyUpstreamErrorHeaders, settleSourceResponse, sourceResponseAccepted, sourceResponseFailed } from "./source-response.mjs";
import { webSseData } from "./stream.mjs";
import { createChatToolCallSlotResolver } from "./stream-contract.mjs";
import { markUpstreamHeaders } from "./stream-performance.mjs";
import { isZeroTotalChatUsage } from "./usage-normalization.mjs";
import {
  collectLoadedTools,
  convertDocumentParts,
  copilotResponsesMessages,
  formatSearchResultBlock,
  safeBlockTypeToken,
  summarizeWebSearchToolResult,
  toolReferenceText,
  unsupportedContentBlock,
} from "./copilot-messages-responses.mjs";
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

const CHAT_UPSTREAM_FAILED_MESSAGE = "Copilot failed to complete the Chat request for Claude App.";
const invalidReply = () => Object.assign(httpError("Copilot returned an incomplete or invalid Messages response.", 502),
  { code: "ccdx_copilot_messages_reply_invalid" });
const invalidTools = () => Object.assign(httpError("Claude App must submit one result for each tool call before continuing.", 400),
  { code: "ccdx_copilot_messages_tool_results", errorType: "invalid_request_error", param: "messages" });
const object = value => value && typeof value === "object" && !Array.isArray(value);
const hasId = value => typeof value === "string" && value.trim().length > 0;
function textParts(value, param = "messages") {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (Array.isArray(value)) return value;
  if (value == null) return [];
  throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Message content must be text or an array of content blocks.", param);
}

function contentParts(part, depth = 0) {
  if (part?.type === "text") {
    if (typeof part.text !== "string") {
      throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Text content blocks must include a string text field.", "messages");
    }
    return [{ type: "text", text: part.text }];
  }
  const source = part?.source;
  if (part?.type === "image" && source?.type === "base64" && typeof source.data === "string" && source.data
    && /^image\/(png|jpeg|gif|webp)$/.test(source.media_type)) {
    return [{ type: "image_url", image_url: { url: `data:${source.media_type};base64,${source.data}` } }];
  }
  if (part?.type === "image") {
    throw unsupportedRequest("ccdx_copilot_messages_image_unsupported", "Only inline base64 PNG, JPEG, GIF and WebP images are supported on this Copilot Chat route.", "messages");
  }
  if (part?.type === "document") {
    return convertDocumentParts(part, {
      allowPdf: false,
      routeLabel: "Chat",
      makeTextPart: text => ({ type: "text", text }),
      convertNestedPart: contentParts,
      depth,
    });
  }
  if (part?.type === "search_result") {
    return [{ type: "text", text: formatSearchResultBlock(part) }];
  }
  throw unsupportedContentBlock(part, "Chat", "text, inline images, documents, search_result and client tools");
}

function toolResultParts(part) {
  if (part?.type === "tool_reference") return [{ type: "text", text: toolReferenceText(part) }];
  return contentParts(part);
}

function chatBody(body) {
  const messages = [], seenServerCalls = new Set(), pendingServerCalls = new Map();
  if (body.system) {
    const system = textParts(body.system, "system");
    if (system.some(part => part?.type !== "text" || typeof part.text !== "string")) {
      throw unsupportedRequest("ccdx_copilot_messages_system_unsupported", "System prompts on this Copilot Chat route must contain only text blocks.", "system");
    }
    messages.push({ role: "system", content: system.map(part => part.text).join("\n\n") });
  }
  for (const message of body.messages) {
    if (message.role !== "assistant" && pendingServerCalls.size) throw invalidTools();
    const content = [], toolCalls = [];
    for (const part of textParts(message.content, "messages")) {
      if (message.role === "assistant" && part?.type === "tool_use") {
        toolCalls.push({ id: part.id, type: "function", function: { name: part.name, arguments: JSON.stringify(part.input) } });
      } else if (message.role === "assistant" && part?.type === "server_tool_use") {
        if (!hasId(part.id) || seenServerCalls.has(part.id) || part.name !== "web_search" || !object(part.input)) throw invalidTools();
        seenServerCalls.add(part.id);
        pendingServerCalls.set(part.id, typeof part.input.query === "string" ? part.input.query : "");
      } else if (message.role === "assistant" && part?.type === "web_search_tool_result") {
        if (!hasId(part.tool_use_id) || !pendingServerCalls.has(part.tool_use_id)) throw invalidTools();
        const query = pendingServerCalls.get(part.tool_use_id);
        pendingServerCalls.delete(part.tool_use_id);
        content.push({ type: "text", text: `${summarizeWebSearchToolResult(query, part.content)}\n` });
      } else if (message.role === "assistant" && part?.type === "thinking") {
        if (part.thinking !== undefined && part.thinking !== null && typeof part.thinking !== "string") {
          throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "thinking blocks must include a string thinking field when provided.", "messages");
        }
        continue;
      } else if (message.role === "assistant" && part?.type === "redacted_thinking") {
        if (part.data !== undefined && part.data !== null && typeof part.data !== "string") {
          throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "redacted_thinking blocks must include a string data field when provided.", "messages");
        }
        continue;
      } else if (message.role === "user" && part?.type === "tool_result") {
        if (content.length) messages.push({ role: "user", content: content.splice(0) });
        const result = textParts(part.content, "messages").flatMap(toolResultParts);
        if (result.some(item => item.type !== "text")) {
          throw unsupportedRequest("ccdx_copilot_messages_tool_result_unsupported", "Tool results on this Copilot Chat route support text, text documents, search_result and tool_reference content only.", "messages");
        }
        messages.push({ role: "tool", tool_call_id: part.tool_use_id, content: result.map(item => item.text).join("\n") });
      } else if (message.role === "assistant") {
        if (part?.type === "text") {
          if (typeof part.text !== "string") {
            throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Text content blocks must include a string text field.", "messages");
          }
          content.push({ type: "text", text: part.text });
        } else {
          const blockType = safeBlockTypeToken(part?.type);
          throw Object.assign(
            unsupportedRequest(
              "ccdx_copilot_messages_assistant_content_unsupported",
              `Unsupported assistant block type (${blockType}) on this Copilot Chat route; only text, tool_use, server_tool_use, web_search_tool_result, thinking and redacted_thinking are supported.`,
              "messages",
            ),
            { blockType },
          );
        }
      } else {
        content.push(...contentParts(part));
      }
    }
    if (content.length || toolCalls.length) messages.push({ role: message.role,
      content: message.role === "assistant" ? content.map(part => part.text).join("") || null : content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
  }
  if (pendingServerCalls.size) throw invalidTools();
  if (body.thinking?.type && body.thinking.type !== "disabled") {
    throw unsupportedRequest("ccdx_copilot_messages_thinking_unsupported", "Thinking is not supported on this Copilot Chat route.", "thinking");
  }
  if (body.output_config?.format) {
    throw unsupportedRequest("ccdx_copilot_messages_output_format_unsupported", "Structured output_config.format is not supported on this Copilot Chat route.", "output_config.format");
  }
  const normalizedTools = body.tools?.map(tool => {
    if (tool?.type && tool.type !== "custom" || !hasId(tool?.name) || !object(tool?.input_schema)
      || (tool.defer_loading !== undefined && typeof tool.defer_loading !== "boolean")) {
      throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", "Only custom client tools with a name and object input_schema are supported on this Copilot Chat route.", "tools");
    }
    return {
      name: tool.name,
      deferLoading: tool.defer_loading === true,
      nativeTool: {
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.input_schema,
          ...(tool.strict === true ? { strict: true } : {}),
        },
      },
    };
  });
  const loadedTools = normalizedTools?.some(item => item.deferLoading) ? collectLoadedTools(body.messages) : null;
  const tools = normalizedTools?.filter(item => !item.deferLoading || loadedTools.has(item.name)).map(item => item.nativeTool);
  const choice = body.tool_choice;
  const toolChoice = { auto: "auto", any: "required", none: "none" };
  if (choice) {
    const validChoice = choice.type === "tool"
      ? Boolean(tools?.some(item => item.function.name === choice.name))
      : choice.type === "any"
        ? Boolean(tools?.length)
        : Object.hasOwn(toolChoice, choice.type);
    if (!validChoice) {
      throw unsupportedRequest("ccdx_copilot_messages_tool_choice_unsupported", "Unsupported tool_choice for this Copilot Chat route.", "tool_choice");
    }
  }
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

async function* messageEvents(upstream, model, { signal } = {}) {
  let started = false, textIndex = null, nextIndex = 0, finish, usage, complete = false, accepted = false, failedEvent = null;
  const calls = new Map(), encoder = new TextEncoder();
  const resolveToolCallSlot = createChatToolCallSlotResolver({
    maxSlots: 128,
    maxRawIndex: 127,
    onInvalidIndex: invalidReply,
    onSlotLimit: invalidReply,
  });
  const event = (type, fields = {}) => encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  try {
    for await (const data of webSseData(upstream)) {
      if (data === "[DONE]") { complete = true; break; }
      const chunk = JSON.parse(data);
      if (!object(chunk)) throw invalidReply();
      if (chunk.error) {
        const upstreamError = extractUpstreamError(chunk);
        observeSourceStreamFailure(upstream, admissionStreamError(upstreamError));
        failedEvent = sanitizeUpstreamError(upstreamError, { fallbackMessage: CHAT_UPSTREAM_FAILED_MESSAGE });
        break;
      }
      const choice = chunk.choices?.[0], delta = choice?.delta;
      if (chunk.usage && !isZeroTotalChatUsage(chunk.usage)) usage = chunk.usage;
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
        if (fragment?.id != null && typeof fragment.id !== "string") throw invalidReply();
        const slot = resolveToolCallSlot(fragment);
        const call = calls.get(slot) || { function: { arguments: "" } };
        if (fragment.id) call.id = fragment.id;
        if (fragment.function?.name) call.function.name = fragment.function.name;
        call.function.arguments += fragment.function?.arguments || "";
        if (call.function.arguments.length > 1024 * 1024) throw invalidReply();
        calls.set(slot, call);
      }
      finish = choice.finish_reason || finish;
    }
    if (signal?.aborted) throw abortError(signal);
    if (failedEvent) {
      await cancelSourceResponse(upstream);
      settleSourceResponse(upstream, false);
      yield event("error", { error: failedEvent.error });
      return;
    }
    if (!complete || !started || !finish) throw incompleteStreamError();
    const reason = stopReason(finish);
    if (!reason || (reason === "tool_use") !== (calls.size > 0)) throw invalidReply();
    const sortedCalls = [...calls].sort(([a], [b]) => a - b).map(([, item]) => item);
    const blocks = sortedCalls.map(call => ({ block: toolBlock(call), rawArgs: call.function.arguments }));
    accepted = true;
    sourceResponseAccepted(upstream);
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, true);
    if (textIndex !== null) yield event("content_block_stop", { index: textIndex });
    for (const { block, rawArgs } of blocks) {
      const index = nextIndex++;
      yield event("content_block_start", { index, content_block: { ...block, input: {} } });
      yield event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: rawArgs } });
      yield event("content_block_stop", { index });
    }
    yield event("message_delta", { delta: { stop_reason: reason, stop_sequence: null }, usage: usageFor(usage) });
    yield event("message_stop");
  } catch (error) {
    if (signal?.aborted) throw error;
    sourceResponseFailed(upstream);
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, false);
    yield event("error", { error: classifyBridgeStreamError(error, invalidReply()) });
  } finally {
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, accepted);
  }
}

export async function copilotMessages(client, body, options = {}, protocol = "chat") {
  if (options.countTokens) return Response.json({ type: "error", error: { type: "not_found_error",
    message: "This Copilot route does not provide Anthropic token counting." } }, { status: 404 });
  if (protocol === "responses") return copilotResponsesMessages(client, body, options);
  const cancellation = body.stream ? new AbortController() : null;
  const signal = cancellation && options.signal
    ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation?.signal ?? options.signal;
  const upstream = await client.chatCompletions(chatBody(body), { ...options, signal });
  markUpstreamHeaders(upstream.status);
  if (!upstream.ok) {
    notifyUpstreamErrorHeaders(upstream, options.onUpstreamErrorHeaders);
    return translateUpstreamErrorResponse(upstream, {
      signal: options.signal,
      label: "Copilot Chat error reply",
      fallbackMessage: CHAT_UPSTREAM_FAILED_MESSAGE,
      errorBodyTimeoutMs: options.errorBodyTimeoutMs,
    });
  }
  holdSourceResponse(upstream);
  if (body.stream) {
    const events = messageEvents(upstream, body.model, { signal });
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
    let value;
    try {
      value = JSON.parse(await readBoundedResponseText(upstream, {
        maxBytes: 16 * 1024 * 1024, signal: options.signal, label: "Copilot Chat reply",
      }));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      sourceResponseFailed(upstream);
      if (error instanceof SyntaxError) throw invalidReply();
      if (error?.code && Number.isInteger(error?.statusCode)) throw error;
      throw classifyBridgeBodyError(error);
    }
    if (!object(value)) {
      sourceResponseFailed(upstream);
      throw invalidReply();
    }
    if (value?.error) {
      const upstreamError = extractUpstreamError(value);
      observeSourceStreamFailure(upstream, admissionStreamError(upstreamError));
      const mapped = sanitizeUpstreamError(upstreamError, { fallbackMessage: CHAT_UPSTREAM_FAILED_MESSAGE });
      return tagBridgedUpstreamResponse(
        Response.json({ type: "error", error: mapped.error }, {
          status: mapped.status,
          headers: bridgeResponseHeaders(upstream.headers, "application/json"),
        }),
        { upstreamStatus: upstream.status, origin: "upstream_response" },
      );
    }
    if (body.max_tokens === 1 && Array.isArray(value.choices) && value.choices.length === 0) {
      accepted = true;
      sourceResponseAccepted(upstream);
      return Response.json({ ...messageHead(body.model, value.id), usage: usageFor(value.usage), stop_reason: "max_tokens", content: [] },
        { headers: bridgeResponseHeaders(upstream.headers, "application/json") });
    }
    const choice = value.choices?.[0], message = choice?.message, reason = stopReason(choice?.finish_reason);
    if (!message || !reason) {
      sourceResponseFailed(upstream);
      throw invalidReply();
    }
    let tools;
    try {
      tools = (message.tool_calls || []).map(call => toolBlock(call));
    } catch (error) {
      sourceResponseFailed(upstream);
      throw error;
    }
    if ((reason === "tool_use") !== (tools.length > 0)) {
      sourceResponseFailed(upstream);
      throw invalidReply();
    }
    accepted = true;
    sourceResponseAccepted(upstream);
    return Response.json({ ...messageHead(body.model, value.id), usage: usageFor(value.usage), stop_reason: reason,
      content: [...(message.content ? [{ type: "text", text: message.content }] : []), ...tools] },
      { headers: bridgeResponseHeaders(upstream.headers, "application/json") });
  } finally {
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, accepted);
  }
}

import { cancelSourceResponse } from "./source-response.mjs";
import { isGeminiModelId } from "./models.mjs";
import { classifyResponsesContextOverflow } from "./responses-errors.mjs";

const DEFAULT_BLANK_TOOL_ARGUMENT_LIMIT = 20;
const DEFAULT_BLANK_RUN_TOOL_ARGUMENT_LIMIT = 32768;

function hexDigitValue(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

function hasSplittableGeminiAssistantContent(message) {
  if (!message || message.role !== "assistant" || !Array.isArray(message.tool_calls) || !message.tool_calls.length) {
    return false;
  }
  const { content } = message;
  return typeof content === "string" ? content.length > 0 : Array.isArray(content) && content.length > 0;
}

// Copilot's server-side Gemini converter on /chat/completions drops
// assistant.content whenever tool_calls is present on the same message.
// Split combined assistant turns into a text-only message followed by the
// tool_calls message with content: null, keeping reasoning_opaque and other
// reasoning metadata on the tool_calls message where Copilot expects it.
export function splitGeminiToolCallContent(chatReq) {
  if (!chatReq || !isGeminiModelId(chatReq.model) || !Array.isArray(chatReq.messages)) return chatReq;
  if (!chatReq.messages.some(hasSplittableGeminiAssistantContent)) return chatReq;
  const messages = [];
  for (const message of chatReq.messages) {
    if (!hasSplittableGeminiAssistantContent(message)) {
      messages.push(message);
      continue;
    }
    const textMessage = { role: "assistant", content: message.content };
    if (message.name !== undefined) textMessage.name = message.name;
    messages.push(textMessage, { ...message, content: null });
  }
  return { ...chatReq, messages };
}

function streamProtocolError(message, code) {
  const error = new Error(message);
  error.statusCode = 502;
  error.code = code;
  error.jsonBody = {
    error: {
      message,
      type: "upstream_protocol_error",
      code,
    },
  };
  return error;
}

export function invalidUpstreamStream(message, code = "upstream_stream_invalid") {
  return streamProtocolError(message, code);
}

export function withChatStreamUsage(request) {
  const streamOptions = request?.stream_options && typeof request.stream_options === "object"
    ? request.stream_options
    : {};
  if (request?.stream === true && streamOptions.include_usage === true) return request;
  return {
    ...request,
    stream: true,
    stream_options: { ...streamOptions, include_usage: true },
  };
}

export async function requireUpstreamEventStream(response) {
  let error = null;
  if (!response?.body) {
    error = streamProtocolError(
      "Upstream returned a successful streaming response without a body",
      "upstream_stream_body_missing",
    );
  } else {
    const contentType = response.headers?.get?.("content-type") || "";
    const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
    if (mediaType !== "text/event-stream") {
      error = streamProtocolError(
        "Upstream returned a successful streaming response with a non-SSE Content-Type",
        "upstream_stream_content_type_invalid",
      );
    }
  }

  if (!error) return;
  await cancelSourceResponse(response).catch(() => {});
  throw error;
}

export function incompleteUpstreamStream(expectedTerminator) {
  return streamProtocolError(
    `Upstream stream ended before ${expectedTerminator}`,
    "upstream_stream_incomplete",
  );
}

export function upstreamChatStreamError(event) {
  const payload = event?.error;
  if (typeof payload === "string") {
    const message = payload.trim().slice(0, 500);
    if (!message) return null;
    const code = classifyResponsesContextOverflow(event, 400)
      ? "context_length_exceeded"
      : "upstream_chat_stream_error";
    return streamProtocolError(
      `Upstream Chat Completions SSE error: ${message}`,
      code,
    );
  }
  if (!payload || typeof payload !== "object") return null;
  const code = classifyResponsesContextOverflow(event, 400)
    ? "context_length_exceeded"
    : "upstream_chat_stream_error";
  const type = typeof payload.type === "string" && payload.type ? `${payload.type}: ` : "";
  const message = typeof payload.message === "string" && payload.message
    ? payload.message.slice(0, 500)
    : "Upstream stream error";
  return streamProtocolError(
    `Upstream Chat Completions SSE error: ${type}${message}`,
    code,
  );
}

export class ToolArgumentDeltaGuard {
  constructor(limit = DEFAULT_BLANK_TOOL_ARGUMENT_LIMIT, blankLimit = DEFAULT_BLANK_RUN_TOOL_ARGUMENT_LIMIT) {
    this.limit = limit;
    this.blankLimit = blankLimit;
    this.whitespaceRuns = new Map();
  }

  observe(callIndex, delta, { json = true } = {}) {
    if (typeof delta !== "string" || !delta.length) return;
    const key = callIndex ?? "unknown";
    let state = this.whitespaceRuns.get(key);
    if (!state) {
      state = { rawBreaks: 0, blanks: 0, esc: false, uRemaining: 0, uHex: 0 };
      this.whitespaceRuns.set(key, state);
    }
    for (let i = 0; i < delta.length; i++) {
      const code = delta.charCodeAt(i);
      if (code === 13 || code === 10 || code === 9) {
        state.rawBreaks += 1;
        if (state.rawBreaks > this.limit) {
          throw streamProtocolError(
            `Upstream sent more than ${this.limit} consecutive line-break or tab characters in tool arguments`,
            "upstream_tool_arguments_stalled",
          );
        }
      } else if (code !== 32) {
        state.rawBreaks = 0;
      }

      if (state.uRemaining > 0) {
        const digit = hexDigitValue(code);
        if (digit < 0) {
          state.uRemaining = 0;
          state.blanks = 0;
          continue;
        }
        state.uHex = (state.uHex << 4) | digit;
        state.uRemaining -= 1;
        if (state.uRemaining > 0) continue;
        if (state.uHex === 32 || state.uHex === 9 || state.uHex === 10 || state.uHex === 13) state.blanks += 1;
        else state.blanks = 0;
      } else if (state.esc) {
        state.esc = false;
        if (code === 110 || code === 116 || code === 114) state.blanks += 1;
        else if (code === 117) {
          state.uRemaining = 4;
          state.uHex = 0;
          continue;
        } else {
          state.blanks = 0;
        }
      } else if (json && code === 92) {
        state.esc = true;
        continue;
      } else if (code === 32 || code === 9 || code === 10 || code === 13) {
        state.blanks += 1;
      } else {
        state.blanks = 0;
      }

      if (state.blanks > this.blankLimit) {
        throw streamProtocolError(
          `Upstream sent more than ${this.blankLimit} consecutive blank characters in tool arguments`,
          "upstream_tool_arguments_stalled",
        );
      }
    }
  }
}

export function createChatToolCallSlotResolver({
  maxSlots = 256,
  maxRawIndex = 255,
  requireIndex = false,
  onInvalidIndex = () => invalidUpstreamStream("Invalid upstream Chat tool index", "upstream_tool_index_invalid"),
  onSlotLimit = () => invalidUpstreamStream(`Upstream exceeded ${maxSlots} streamed Chat tool calls`, "upstream_tool_calls_limit"),
} = {}) {
  const rawIndexToSlot = new Map();
  const slots = [];
  let lastSlot = null;

  const allocate = (upstreamId) => {
    if (slots.length >= maxSlots) throw onSlotLimit();
    const slot = slots.length;
    slots.push({ upstreamId });
    lastSlot = slot;
    return slot;
  };

  return (fragment) => {
    if (!fragment || typeof fragment !== "object") throw onInvalidIndex();
    const rawIndex = fragment.index;
    const id = typeof fragment.id === "string" && fragment.id ? fragment.id : "";

    if (rawIndex === undefined || rawIndex === null) {
      if (requireIndex) throw onInvalidIndex();
      if (id) {
        const existing = slots.findIndex((slot) => slot.upstreamId === id);
        if (existing >= 0) {
          lastSlot = existing;
          return existing;
        }
        return allocate(id);
      }
      if (lastSlot !== null) return lastSlot;
      return allocate("");
    }

    if (!Number.isSafeInteger(rawIndex) || rawIndex < 0 || rawIndex > maxRawIndex) {
      throw onInvalidIndex();
    }

    const currentSlot = rawIndexToSlot.get(rawIndex);
    if (currentSlot === undefined) {
      const slot = allocate(id);
      rawIndexToSlot.set(rawIndex, slot);
      return slot;
    }

    if (id) {
      if (slots[currentSlot].upstreamId === "") {
        slots[currentSlot].upstreamId = id;
        lastSlot = currentSlot;
        return currentSlot;
      }
      if (slots[currentSlot].upstreamId === id) {
        lastSlot = currentSlot;
        return currentSlot;
      }
      const nextSlot = allocate(id);
      rawIndexToSlot.set(rawIndex, nextSlot);
      return nextSlot;
    }

    lastSlot = currentSlot;
    return currentSlot;
  };
}

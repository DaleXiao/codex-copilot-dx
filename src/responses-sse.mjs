import { isAscii } from "node:buffer";
import { loadRuntimeConfig } from "./runtime-config.mjs";
import { hasDataPrefix, matchFastResponsesTextDeltaBytes } from "./sse-json-fast.mjs";
import { httpError } from "./http-errors.mjs";
import { invalidUpstreamStream } from "./stream-contract.mjs";
import { responseFailedEvent } from "./stream-errors.mjs";
import { normalizeResponsesContextOverflowError } from "./responses-errors.mjs";
import { observeSourceStreamFailure } from "./source-admission.mjs";
import { responseReasoningContext } from "./reasoning-included.mjs";
import { sourceResponseAccepted } from "./source-response.mjs";
import { isResponsesOutputEvent, markFirstOutput, markOutputTokens, markRequestObservation, markToolActivity, responsesTimingSource } from "./stream-performance.mjs";

const MAX_SSE_BUFFER_BYTES = loadRuntimeConfig().maxSseBufferBytes;
const SSE_WRITE_BATCH_BYTES = 64 * 1024;
const RESPONSES_TERMINAL_EVENT_TYPES = new Set([
  "response.completed",
  "response.incomplete",
  "response.failed",
  "error",
]);
const MESSAGE_CONTENT_EVENT_TYPES = new Set([
  "response.content_part.added",
  "response.content_part.done",
  "response.output_text.delta",
  "response.output_text.done",
  "response.output_text.annotation.added",
  "response.refusal.delta",
  "response.refusal.done",
]);

function hasNonEmptyText(value) {
  return typeof value === "string" && value.length > 0;
}

function hasCommittedMessagePart(part) {
  return (part?.type === "output_text" && hasNonEmptyText(part.text))
    || (part?.type === "refusal" && hasNonEmptyText(part.refusal));
}

export function isResponsesOutputCommitment(event, eventType = event?.type) {
  if (isResponsesOutputEvent(event, eventType)) return true;
  if (eventType === "response.output_text.done") return hasNonEmptyText(event?.text);
  if (eventType === "response.refusal.done") return hasNonEmptyText(event?.refusal);
  if (eventType === "response.content_part.done") return hasCommittedMessagePart(event?.part);
  if (eventType === "response.output_item.done") {
    return event?.item?.type === "message"
      && event.item.role === "assistant"
      && Array.isArray(event.item.content)
      && event.item.content.some(hasCommittedMessagePart);
  }
  return false;
}

function replaceFieldId(object, field, id) {
  if (id && typeof object?.[field] === "string" && object[field] !== id) {
    object[field] = id;
    return true;
  }
  return false;
}

function normalizeMessageIds(state, event, eventType) {
  let changed = false;
  const index = event.output_index;
  if (Number.isSafeInteger(index) && index >= 0) {
    // Bind only confirmed message items, using the full output index (including tools).
    // IDs are opaque: retain the first upstream ID without decoding or synthesizing one.
    if (eventType === "response.output_item.added" && event.item?.type === "message"
      && typeof event.item.id === "string" && event.item.id.length > 0
      && !state.messageIds.has(index)) {
      state.messageIds.set(index, event.item.id);
    }
    const id = state.messageIds.get(index);
    if ((eventType === "response.output_item.added" || eventType === "response.output_item.done")
      && event.item?.type === "message") {
      if (replaceFieldId(event.item, "id", id)) changed = true;
    } else if (MESSAGE_CONTENT_EVENT_TYPES.has(eventType)) {
      if (replaceFieldId(event, "item_id", id)) changed = true;
    }
  }
  if (RESPONSES_TERMINAL_EVENT_TYPES.has(eventType) && Array.isArray(event.response?.output)) {
    for (let index = 0; index < event.response.output.length; index += 1) {
      const item = event.response.output[index];
      if (item?.type === "message" && replaceFieldId(item, "id", state.messageIds.get(index))) changed = true;
    }
  }
  return changed;
}

function parseResponseSseFields(chunk, bareCR) {
  let eventName;
  let data = null;
  let dataParts = null;
  const len = chunk.length;
  let pos = 0;
  while (pos <= len) {
    let end = pos;
    let nextPos;
    if (!bareCR) {
      const nl = chunk.indexOf("\n", pos);
      if (nl === -1) {
        end = len;
        nextPos = len + 1;
      } else {
        end = nl > pos && chunk.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
        nextPos = nl + 1;
      }
    } else {
      while (end < len) {
        const c = chunk.charCodeAt(end);
        if (c === 10 || c === 13) break;
        end++;
      }
      if (end >= len) nextPos = len + 1;
      else if (chunk.charCodeAt(end) === 13 && end + 1 < len && chunk.charCodeAt(end + 1) === 10) nextPos = end + 2;
      else nextPos = end + 1;
    }
    const lineLen = end - pos;
    if (lineLen >= 5 && chunk.startsWith("data:", pos)) {
      let valStart = pos + 5;
      while (valStart < end) {
        const c = chunk.charCodeAt(valStart);
        if (c !== 32 && c !== 9) break;
        valStart++;
      }
      let piece = chunk.slice(valStart, end);
      if (piece.length > 0 && piece.charCodeAt(0) > 127) piece = piece.trimStart();
      if (data === null) data = piece;
      else if (dataParts === null) dataParts = [data, piece];
      else dataParts.push(piece);
    } else if (eventName === undefined && lineLen >= 6 && chunk.startsWith("event:", pos)) {
      eventName = chunk.slice(pos + 6, end).trim();
    }
    pos = nextPos;
  }
  if (dataParts !== null) data = dataParts.join("\n");
  return { eventName, data: data || "" };
}

function inspectResponseSseEvent(state, eventName, event) {
  const eventType = event.type || (event.error ? "error" : eventName);
  if (event.item || event.response?.output) markToolActivity(event);
  const reasoningContext = responseReasoningContext(event.response);
  if (reasoningContext) state.reasoningContext = reasoningContext;
  const previousSequence = state.lastSequence;
  const sequence = event.sequence_number;
  const nextSequence = Number.isSafeInteger(sequence) && sequence >= 0
    ? Math.max(previousSequence, sequence)
    : previousSequence;
  if (event.response && typeof event.response === "object" && !Array.isArray(event.response)) {
    if (typeof event.response.id === "string" && event.response.id) state.response.id = event.response.id;
    if (Number.isSafeInteger(event.response.created_at) && event.response.created_at >= 0) state.response.created_at = event.response.created_at;
    if (typeof event.response.model === "string" && event.response.model) state.response.model = event.response.model;
  }
  let changed = normalizeMessageIds(state, event, eventType);
  if (state.previousResponseId !== undefined && event.response && typeof event.response === "object" && !Array.isArray(event.response)) {
    if (state.previousResponseId !== null && event.response.previous_response_id !== state.previousResponseId) {
      event.response.previous_response_id = state.previousResponseId;
      changed = true;
    } else if (state.previousResponseId === null && typeof event.response.previous_response_id === "string" && event.response.previous_response_id) {
      event.response.previous_response_id = null;
      changed = true;
    }
  }
  if (state.protectCompactionResult) {
    if (event.item?.type === "compaction") {
      const protectedItem = state.protectCompactionResult({ output: [event.item] }).output[0];
      if (protectedItem !== event.item) { event.item = protectedItem; changed = true; }
    }
    if (Array.isArray(event.response?.output)) {
      const protectedResponse = state.protectCompactionResult(event.response);
      if (protectedResponse !== event.response) { event.response = protectedResponse; changed = true; }
    }
  }
  const outputTokens = event.response?.usage?.output_tokens ?? event.usage?.output_tokens;
  if (outputTokens !== undefined) markOutputTokens(outputTokens);
  const inputTokens = event.response?.usage?.input_tokens ?? event.usage?.input_tokens;
  if (inputTokens !== undefined) markRequestObservation({ input_tokens: inputTokens });
  if (!state.sawTiming) {
    const timingSource = responsesTimingSource(event, eventType);
    if (timingSource) {
      state.sawTiming = true;
      markFirstOutput(timingSource);
    }
  }
  if (!state.sawOutput && isResponsesOutputCommitment(event, eventType)) {
    state.sawOutput = true;
  }
  if (eventType === "response.function_call_arguments.delta" || eventType === "response.custom_tool_call_input.delta") {
    state.toolArgumentGuard.observe(event.output_index ?? event.item_id ?? event.call_id, event.delta, {
      json: eventType !== "response.custom_tool_call_input.delta",
    });
  }
  if (!RESPONSES_TERMINAL_EVENT_TYPES.has(eventType)) {
    state.lastSequence = nextSequence;
    return changed ? event : null;
  }
  if (eventType === "error" || eventType === "response.failed") {
    const rawError = event.response?.error ?? event.error ?? (eventType === "error" ? event : {});
    observeSourceStreamFailure(state.sourceResponse, rawError);
    const response = { ...(event.response && typeof event.response === "object" ? event.response : {}), ...state.response };
    const sequenceNumber = nextSequence > previousSequence ? nextSequence : previousSequence + 1;
    const failure = responseFailedEvent(normalizeResponsesContextOverflowError(rawError), {
      response, model: state.model, sequenceNumber, template: eventType === "response.failed" ? event : undefined,
    });
    state.lastSequence = Math.max(nextSequence, sequenceNumber);
    state.sawTerminal = true;
    state.failure = { event: failure, eventType: "response.failed" };
    return failure;
  }
  const expectedStatus = eventType === "response.completed" ? "completed"
    : eventType === "response.incomplete" ? "incomplete" : undefined;
  if (expectedStatus && (!event.response?.id || event.response.status !== expectedStatus)) {
    throw invalidUpstreamStream(
      `Upstream ${eventType} event contained an invalid response resource`,
      "upstream_stream_terminal_invalid",
    );
  }
  state.lastSequence = nextSequence;
  state.sawTerminal = true;
  sourceResponseAccepted(state.sourceResponse);
  if (eventType === "response.completed") {
    const response = event.response;
    state.completed = { response, event };
  } else if (eventType === "response.incomplete") {
    state.incomplete = { response: event.response, event };
  }
  return changed ? event : null;
}

export function createResponseSseTransformer(state) {
  if (!Number.isSafeInteger(state.forwardedSequence)) state.forwardedSequence = state.lastSequence;
  let eventBuffer = Buffer.allocUnsafe(Math.min(4096, MAX_SSE_BUFFER_BYTES + 4));
  let eventLength = 0;
  let previous1 = -1;
  let previous2 = -1;
  let previous3 = -1;
  let bareCR = false;
  let held, retainedBytes = 0, reorder = false, messageIdDrifts = 0;

  const ensureCapacity = (required) => {
    if (required > MAX_SSE_BUFFER_BYTES + 4) {
      throw httpError(`Upstream SSE buffer exceeds ${MAX_SSE_BUFFER_BYTES} bytes`, 502);
    }
    if (required <= eventBuffer.length) return;
    let capacity = eventBuffer.length;
    while (capacity < required) capacity = Math.min(MAX_SSE_BUFFER_BYTES + 4, Math.max(capacity * 2, required));
    const next = Buffer.allocUnsafe(capacity);
    eventBuffer.copy(next, 0, 0, eventLength);
    eventBuffer = next;
  };

  const append = (bytes) => {
    if (!bytes.byteLength) return;
    ensureCapacity(eventLength + bytes.byteLength);
    eventBuffer.set(bytes, eventLength);
    eventLength += bytes.byteLength;
  };

  const forwardEvent = (frame, contentLength, chunk, eventName, event, changed = false) => {
    let prefix;
    if (state.ccui) {
      const eventType = event.type || eventName;
      // Hiding CCUI text must not reopen the pre-output retry window.
      if (!state.sawOutput && isResponsesOutputCommitment(event, eventType)) state.sawOutput = true;
      const visible = state.ccui.event(eventType, event, delta => {
        reorder = true;
        delta.sequence_number = state.lastSequence + 1;
        const output = inspectResponseSseEvent(state, delta.type, delta) || delta;
        (prefix ??= []).push(Buffer.from(`event: ${delta.type}\ndata: ${JSON.stringify(output)}\n\n`));
      });
      if (!state.sawOutput && state.ccui.mutated) state.sawOutput = true;
      if (!visible) return null;
      changed ||= visible !== event;
      event = visible;
    }
    if (reorder && Number.isSafeInteger(event.sequence_number) && event.sequence_number >= 0
      && event.sequence_number <= state.lastSequence) {
      event.sequence_number = state.lastSequence + 1;
      changed = true;
    }
    const output = inspectResponseSseEvent(state, eventName, event) || (changed ? event : null);
    if (event.type === "response.output_item.added") messageIdDrifts = 0;
    else if (output && !changed && event.type === "response.output_text.delta") messageIdDrifts += 1;
    if (!output) return prefix ? Buffer.concat([...prefix, frame]) : frame;
    const lines = bareCR ? chunk.split(/\r\n|\r|\n/) : chunk.split(/\r?\n/);
    let wroteData = false;
    const rewritten = lines.filter(line => {
      if (!line.startsWith("data:")) return true;
      if (wroteData) return false;
      wroteData = true;
      return true;
    }).map(line => line.startsWith("data:") ? `data: ${JSON.stringify(output)}`
      : output.type === "response.failed" && line.startsWith("event:") ? "event: response.failed" : line);
    if (output.type === "response.failed" && !eventName) rewritten.unshift("event: response.failed");
    const newline = bareCR ? chunk.match(/\r\n|\r|\n/)?.[0] || "\n" : chunk.includes("\r\n") ? "\r\n" : "\n";
    const rewrittenFrame = Buffer.from(rewritten.join(newline) + frame.subarray(contentLength).toString("ascii"));
    return prefix ? Buffer.concat([...prefix, rewrittenFrame]) : rewrittenFrame;
  };

  const tryFastTextDelta = (buf, frameStart, contentEnd, asciiKnown = false) => {
    if (bareCR || state.ccui || held || reorder || state.sawTerminal || !state.sawTiming || !state.sawOutput || messageIdDrifts >= 4) {
      return false;
    }
    let dataStart = -1;
    let dataEnd = -1;
    let pos = frameStart;
    while (pos < contentEnd) {
      if (hasDataPrefix(buf, pos, contentEnd)) {
        if (dataStart >= 0) return false;
        let valStart = pos + 5;
        while (valStart < contentEnd && (buf[valStart] === 0x20 || buf[valStart] === 0x09)) valStart++;
        if (contentEnd - valStart < 38 || buf[valStart] !== 0x7b) return false;
        const b18 = buf[valStart + 18];
        if (b18 !== 0x6f && b18 !== 0x72) return false;
        // Common case: single data: line ends the frame at '}' with no trailing lines.
        // matchFastResponsesTextDeltaBytes rejects any 0x0a/0x0d, so multi-line frames safely fail.
        if (buf[contentEnd - 1] === 0x7d) {
          if (!asciiKnown && !isAscii(frameStart === 0 && contentEnd === buf.length ? buf : buf.subarray(frameStart, contentEnd))) return false;
          return matchFastResponsesTextDeltaBytes(buf, valStart, contentEnd, state, true);
        }
        const nl = buf.indexOf(0x0a, valStart);
        let end;
        let nextPos;
        if (nl < 0 || nl >= contentEnd) {
          end = contentEnd;
          nextPos = contentEnd;
        } else {
          end = nl > pos && buf[nl - 1] === 0x0d ? nl - 1 : nl;
          nextPos = nl + 1;
        }
        dataStart = valStart;
        dataEnd = end;
        pos = nextPos;
      } else {
        while (pos < contentEnd && buf[pos] !== 0x0a) pos++;
        if (pos >= contentEnd) break;
        pos++;
      }
    }
    if (dataStart < 0) return false;
    if (!asciiKnown && !isAscii(frameStart === 0 && contentEnd === buf.length ? buf : buf.subarray(frameStart, contentEnd))) return false;
    return matchFastResponsesTextDeltaBytes(buf, dataStart, dataEnd, state, true);
  };

  const inspectEvent = (frame, delimiterLength, skipFastPath = false) => {
    const contentLength = frame.byteLength - delimiterLength;
    if (contentLength > MAX_SSE_BUFFER_BYTES) {
      throw httpError(`Upstream SSE buffer exceeds ${MAX_SSE_BUFFER_BYTES} bytes`, 502);
    }
    if (!skipFastPath && tryFastTextDelta(frame, 0, contentLength)) { messageIdDrifts = 0; return frame; }
    const chunk = frame.subarray(0, contentLength).toString("utf8");
    const { eventName, data } = parseResponseSseFields(chunk, bareCR);
    if (!data || state.sawTerminal) return frame;
    if (data === "[DONE]") throw invalidUpstreamStream(
      "Upstream sent [DONE] before a terminal Responses event", "upstream_stream_terminal_missing");
    let event;
    try { event = JSON.parse(data); }
    catch { throw invalidUpstreamStream("Upstream Responses SSE event contained invalid JSON", "upstream_stream_json_invalid"); }
    if (!event || typeof event !== "object" || Array.isArray(event)) throw invalidUpstreamStream(
      "Upstream Responses SSE event must be an object", "upstream_stream_json_invalid");
    const type = event.type || eventName;
    const close = type === "response.function_call_arguments.done" ? event
      : type === "response.output_item.done" && event.item?.type === "function_call" ? event.item : null;
    const id = close === event ? event.item_id : close?.id;
    if (typeof id === "string" && id && (close.arguments === "" || close.arguments === undefined)) {
      held ??= { frames: [], arguments: new Map() };
      if (!held.arguments.has(id)) held.arguments.set(id, []);
      const ownedFrame = Buffer.from(frame);
      held.frames.push({ id, close, forward: changed => forwardEvent(ownedFrame, contentLength, chunk, eventName, event, changed) });
      retainedBytes += ownedFrame.byteLength;
      if (retainedBytes > MAX_SSE_BUFFER_BYTES) throw httpError("Upstream Responses tool completion exceeds SSE buffer limit", 502);
      return null;
    }
    if (held && type === "response.function_call_arguments.delta") {
      const fragments = held.arguments.get(event.item_id);
      if (fragments && typeof event.delta === "string" && event.delta) {
        retainedBytes += Buffer.byteLength(event.delta);
        if (retainedBytes > MAX_SSE_BUFFER_BYTES) throw httpError("Upstream Responses tool completion exceeds SSE buffer limit", 502);
        fragments.push(event.delta);
      }
      reorder = true;
      return forwardEvent(frame, contentLength, chunk, eventName, event, false);
    }
    if (!held) return forwardEvent(frame, contentLength, chunk, eventName, event, false);
    const snapshot = type === "response.completed" && Array.isArray(event.response?.output) ? event.response.output : [];
    const completed = new Map(snapshot.filter(item => item?.type === "function_call" && typeof item.arguments === "string")
      .map(item => [item.id, item.arguments]));
    const args = new Map([...held.arguments].map(([key, fragments]) => [
      key, completed.get(key) || (key === id ? close.arguments : "") || fragments.join(""),
    ]));
    let responseChanged = false;
    for (const item of snapshot) if (item?.type === "function_call" && (item.arguments === "" || item.arguments === undefined) && args.get(item.id)) {
      item.arguments = args.get(item.id);
      responseChanged = true;
    }
    const savedSequence = state.lastSequence;
    let outputBytes = 0;
    try {
      const frames = held.frames.map(({ id, close, forward }) => {
        const value = args.get(id);
        outputBytes += value ? Buffer.byteLength(value) : 0;
        if (outputBytes > MAX_SSE_BUFFER_BYTES) throw httpError("Repaired Responses tool arguments exceed SSE buffer limit", 502);
        if (value) close.arguments = value;
        return forward(Boolean(value));
      });
      held = undefined; retainedBytes = 0;
      const forwarded = forwardEvent(frame, contentLength, chunk, eventName, event, responseChanged);
      if (forwarded) frames.push(forwarded);
      return Buffer.concat(frames);
    } catch (error) {
      state.lastSequence = savedSequence;
      throw error;
    }
  };

  return {
    push(value) {
      // Fetch exposes Uint8Array chunks; use a zero-copy Buffer view for UTF-8 decoding.
      if (!Buffer.isBuffer(value)) value = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      let pending = [];
      let pendingBytes = 0;
      let runStart = -1;
      let runEnd = -1;
      const flushRun = () => {
        if (runStart < 0) return;
        const slice = value.subarray(runStart, runEnd);
        const last = pending.at(-1);
        if (last && last.buffer === slice.buffer && last.byteOffset + last.byteLength === slice.byteOffset)
          pending[pending.length - 1] = Buffer.from(last.buffer, last.byteOffset, last.byteLength + slice.byteLength);
        else pending.push(slice);
        runStart = -1;
        runEnd = -1;
      };
      const flush = () => {
        flushRun();
        const output = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        return output;
      };
      let segmentStart = 0;
      try {
        if (!bareCR) {
          if (previous1 === 0x0d && value.length && value[0] !== 0x0a) bareCR = true;
          for (let at = value.indexOf(0x0d); !bareCR && at >= 0; at = value.indexOf(0x0d, at + 1)) {
            if (at + 1 < value.length && value[at + 1] !== 0x0a) bareCR = true;
          }
        }
        if (!bareCR) {
          // The common LF/CRLF path searches newline bytes in native code;
          // the three-byte carry keeps delimiters split across reads intact.
          let chunkAscii = -1;
          for (let index = value.indexOf(0x0a); index >= 0; index = value.indexOf(0x0a, index + 1)) {
            const available = index - segmentStart;
            const p1 = available >= 1 ? value[index - 1] : segmentStart === 0 ? previous1 : -1;
            const p2 = available >= 2 ? value[index - 2] : segmentStart === 0 ? available === 1 ? previous1 : previous2 : -1;
            const p3 = available >= 3 ? value[index - 3] : segmentStart === 0 ? available === 2 ? previous1 : available === 1 ? previous2 : previous3 : -1;
            let delimiterLength = 0;
            if (p1 === 0x0a) {
              delimiterLength = p2 === 0x0d ? 3 : 2;
            } else if (p1 === 0x0d && p2 === 0x0a) {
              delimiterLength = p3 === 0x0d ? 4 : 3;
            }
            if (delimiterLength) {
              const frameStart = segmentStart;
              const frameEnd = index + 1;
              let triedFast = false;
              if (eventLength === 0 && !state.ccui && !held && !reorder && !state.sawTerminal && state.sawTiming && state.sawOutput && messageIdDrifts < 4) {
                const contentEnd = frameEnd - delimiterLength;
                if (contentEnd - frameStart <= MAX_SSE_BUFFER_BYTES) {
                  if (chunkAscii < 0) chunkAscii = isAscii(value) ? 1 : 0;
                  if (chunkAscii === 1) {
                    triedFast = true;
                    if (tryFastTextDelta(value, frameStart, contentEnd, true)) {
                      messageIdDrifts = 0;
                      previous1 = -1;previous2 = -1;previous3 = -1;segmentStart = frameEnd;
                      state.forwardedSequence = state.lastSequence;
                      if (runEnd === frameStart) runEnd = frameEnd;
                      else { flushRun(); runStart = frameStart; runEnd = frameEnd; }
                      pendingBytes += frameEnd - frameStart;
                      continue;
                    }
                  }
                }
              }
              let frame = value.subarray(frameStart, frameEnd);
              if (eventLength > 0) {
                append(frame);
                if (eventLength > SSE_WRITE_BATCH_BYTES) {
                  frame = eventBuffer.subarray(0, eventLength);
                  eventBuffer = Buffer.allocUnsafe(Math.min(4096, MAX_SSE_BUFFER_BYTES + 4));
                } else frame = Buffer.from(eventBuffer.subarray(0, eventLength));
              }
              eventLength = 0;previous1 = -1;previous2 = -1;previous3 = -1;segmentStart = frameEnd;
              const forwarded = inspectEvent(frame, delimiterLength, triedFast);
              if (!forwarded) continue;
              state.forwardedSequence = state.lastSequence;
              if (forwarded === frame && runEnd === frameStart && frame.buffer === value.buffer && frame.byteOffset === value.byteOffset + frameStart) {
                runEnd = frameEnd;
              } else {
                flushRun();
                const last = pending.at(-1);
                if (last && last.buffer === forwarded.buffer && last.byteOffset + last.byteLength === forwarded.byteOffset)
                  pending[pending.length - 1] = Buffer.from(last.buffer, last.byteOffset, last.byteLength + forwarded.byteLength);
                else pending.push(forwarded);
              }
              pendingBytes += forwarded.byteLength;
              if (state.sawTerminal) return flush();
            }
          }
          for (let index = Math.max(segmentStart, value.byteLength - 3); index < value.byteLength; index++) {
            previous3 = previous2;previous2 = previous1;previous1 = value[index];
          }
          append(value.subarray(segmentStart));
          if (eventLength > MAX_SSE_BUFFER_BYTES + 3) throw httpError(`Upstream SSE buffer exceeds ${MAX_SSE_BUFFER_BYTES} bytes`, 502);
          return pendingBytes > 0 ? flush() : null;
        }
        const forward = (end, delimiterLength) => {
          let frame = value.subarray(segmentStart, end);
          if (eventLength > 0) {
            append(frame);
            // Writes may retain a Buffer after returning; never expose the reusable buffer.
            if (eventLength > SSE_WRITE_BATCH_BYTES) {
              frame = eventBuffer.subarray(0, eventLength);
              eventBuffer = Buffer.allocUnsafe(Math.min(4096, MAX_SSE_BUFFER_BYTES + 4));
            } else {
              frame = Buffer.from(eventBuffer.subarray(0, eventLength));
            }
          }
          eventLength = 0;
          previous1 = -1;
          previous2 = -1;
          previous3 = -1;
          segmentStart = end;
          const forwarded = inspectEvent(frame, delimiterLength);
          if (!forwarded) return;
          state.forwardedSequence = state.lastSequence;
          const last = pending.at(-1);
          if (last && last.buffer === forwarded.buffer
            && last.byteOffset + last.byteLength === forwarded.byteOffset) {
            pending[pending.length - 1] = Buffer.from(last.buffer, last.byteOffset, last.byteLength + forwarded.byteLength);
          } else {
            pending.push(forwarded);
          }
          pendingBytes += forwarded.byteLength;
        };
        for (let index = 0; index < value.byteLength; index += 1) {
          const byte = value[index];
          // A CR after an LF may be the last byte of a blank line. Wait for
          // the next byte so split CRLF frames retain their original bytes.
          if (previous1 === 0x0d && previous2 === 0x0a && byte !== 0x0a) {
            forward(index, previous3 === 0x0d ? 3 : 2);
            if (state.sawTerminal) return flush();
          }
          let delimiterLength = 0;
          if (byte === 0x0a && previous1 === 0x0a) {
            delimiterLength = previous2 === 0x0d ? 3 : 2;
          } else if (byte === 0x0a && previous1 === 0x0d && previous2 === 0x0a) {
            delimiterLength = previous3 === 0x0d ? 4 : 3;
          } else if (byte === 0x0d && previous1 === 0x0d) {
            delimiterLength = 2;
            if (value[index + 1] === 0x0a) { index += 1;delimiterLength += 1; }
          }
          if (delimiterLength) {
            forward(index + 1, delimiterLength);
            if (state.sawTerminal) return flush();
            continue;
          }
          previous3 = previous2;
          previous2 = previous1;
          previous1 = byte;
        }
        append(value.subarray(segmentStart));
        if (eventLength > MAX_SSE_BUFFER_BYTES + 3) {
          throw httpError(`Upstream SSE buffer exceeds ${MAX_SSE_BUFFER_BYTES} bytes`, 502);
        }
        return pendingBytes > 0 ? flush() : null;
      } catch (error) {
        if (pendingBytes > 0 && error && typeof error === "object") error.partialFrame = flush();
        throw error;
      }
    },
    finish() {
      if (previous1 !== 0x0d || previous2 !== 0x0a || !eventLength) return null;
      bareCR = true;
      const delimiterLength = previous3 === 0x0d ? 3 : 2;
      const frame = Buffer.from(eventBuffer.subarray(0, eventLength));
      eventLength = 0;previous1 = -1;previous2 = -1;previous3 = -1;
      const forwarded = inspectEvent(frame, delimiterLength);
      if (forwarded) state.forwardedSequence = state.lastSequence;
      return forwarded;
    },
  };
}

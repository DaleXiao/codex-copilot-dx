import { StringDecoder } from "node:string_decoder";
import { privacyFailure } from "./privacy-model.mjs";

const START = "{{CCDX_";
const TOKEN_LENGTH = 33;
const TOKEN_STICKY = /\{\{CCDX_[a-f0-9]{24}\}\}/y;
const REASONING_EVENT_PATTERN = /\.reasoning(?:_|\.)/;
const EVENT_TYPE_PATTERN = /^[a-z0-9_.]{1,80}$/;
const CHANNEL_INDEX_PATTERN = /^r:i:(\d+):c:/;
const TRAILING_FRAME_END_PATTERN = /(?:\r\n|\r(?!\n)|(?<!\r)\n){2}$/;

// Container/root states for jsonState (object states: 2..6, array states: 7..9).
const ST_VALUE = 0;
const ST_END = 1;
const ST_OBJECT_FIRST = 2;
const ST_OBJECT_KEY = 3;
const ST_OBJECT_COLON = 4;
const ST_OBJECT_VALUE = 5;
const ST_OBJECT_COMMA = 6;
const ST_ARRAY_FIRST = 7;
const ST_ARRAY_VALUE = 8;
const ST_ARRAY_COMMA = 9;

// Number states for jsonState.
const NUM_NONE = 0;
const NUM_MINUS = 1;
const NUM_ZERO = 2;
const NUM_INTEGER = 3;
const NUM_DOT = 4;
const NUM_FRACTION = 5;
const NUM_E = 6;
const NUM_SIGN = 7;
const NUM_EXPONENT = 8;

const ROLE_NONE = 0;
const ROLE_KEY = 1;
const ROLE_VALUE = 2;

function possibleTail(value, offset) {
  const remaining = value.length - offset;
  if (remaining <= 0 || remaining >= TOKEN_LENGTH) return false;
  if (remaining <= START.length) {
    for (let i = 0; i < remaining; i++) {
      if (value.charCodeAt(offset + i) !== START.charCodeAt(i)) return false;
    }
    return true;
  }
  for (let i = 0; i < START.length; i++) {
    if (value.charCodeAt(offset + i) !== START.charCodeAt(i)) return false;
  }
  let end = value.length;
  if (value.charCodeAt(end - 1) === 125 /* } */) end--;
  const hexLen = end - (offset + START.length);
  if (hexLen > 24) return false;
  for (let i = offset + START.length; i < end; i++) {
    const code = value.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

// Validate streamed JSON without retaining its values. Only container states,
// a literal position and a number state survive between deltas.
function jsonState(onRetained) {
  const stack = [];
  let root = ST_VALUE, quoted = false, role = ROLE_NONE, escape = false, unicode = 0;
  let literal = "", at = 0, number = NUM_NONE, invalid = false;

  const consumeValue = () => {
    const len = stack.length;
    const current = len ? stack[len - 1] : root;
    if (current !== ST_VALUE && current !== ST_ARRAY_FIRST && current !== ST_ARRAY_VALUE && current !== ST_OBJECT_VALUE) {
      invalid = true;
      return;
    }
    if (len) stack[len - 1] = current === ST_OBJECT_VALUE ? ST_OBJECT_COMMA : ST_ARRAY_COMMA;
    else root = ST_END;
  };
  const numberComplete = () => number === NUM_ZERO || number === NUM_INTEGER || number === NUM_FRACTION || number === NUM_EXPONENT;

  function readCode(code) {
    if (invalid) return;
    if (quoted) {
      if (unicode) {
        if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102))) invalid = true;
        unicode--;
        return;
      }
      if (escape) {
        escape = false;
        if (code === 117 /* u */) unicode = 4;
        else if (code !== 34 && code !== 92 && code !== 47 && code !== 98 && code !== 102 && code !== 110 && code !== 114 && code !== 116) invalid = true;
        return;
      }
      if (code === 92 /* \ */) { escape = true; return; }
      if (code === 34 /* " */) {
        quoted = false;
        if (role === ROLE_KEY) stack[stack.length - 1] = ST_OBJECT_COLON;
        return;
      }
      if (code < 32) invalid = true;
      return;
    }
    if (literal) {
      if (code !== literal.charCodeAt(at++)) invalid = true;
      if (at === literal.length) { literal = ""; at = 0; }
      return;
    }
    if (number !== NUM_NONE) {
      if (code >= 48 && code <= 57) {
        if (number === NUM_ZERO) invalid = true;
        else if (number === NUM_MINUS) number = code === 48 ? NUM_ZERO : NUM_INTEGER;
        else if (number === NUM_DOT) number = NUM_FRACTION;
        else if (number === NUM_E || number === NUM_SIGN) number = NUM_EXPONENT;
        return;
      }
      if (code === 46 /* . */ && (number === NUM_ZERO || number === NUM_INTEGER)) { number = NUM_DOT; return; }
      if ((code === 101 || code === 69) /* e/E */ && (number === NUM_ZERO || number === NUM_INTEGER || number === NUM_FRACTION)) { number = NUM_E; return; }
      if ((code === 43 || code === 45) /* +/- */ && number === NUM_E) { number = NUM_SIGN; return; }
      if (!numberComplete()) invalid = true;
      number = NUM_NONE;
      if (invalid) return;
    }
    if (code === 32 || code === 9 || code === 10 || code === 13) return;
    const len = stack.length;
    const current = len ? stack[len - 1] : root;
    if (code === 34 /* " */) {
      role = current === ST_OBJECT_FIRST || current === ST_OBJECT_KEY ? ROLE_KEY : ROLE_VALUE;
      if (role === ROLE_VALUE) consumeValue();
      quoted = true;
      return;
    }
    if (code === 123 /* { */ || code === 91 /* [ */) {
      consumeValue();
      onRetained((stack.length + 1) * 64);
      stack.push(code === 123 ? ST_OBJECT_FIRST : ST_ARRAY_FIRST);
      return;
    }
    if (code === 125 /* } */) {
      if (!len || (current !== ST_OBJECT_FIRST && current !== ST_OBJECT_COMMA)) invalid = true;
      else { stack.pop(); onRetained(stack.length * 64); }
      return;
    }
    if (code === 93 /* ] */) {
      if (!len || (current !== ST_ARRAY_FIRST && current !== ST_ARRAY_COMMA)) invalid = true;
      else { stack.pop(); onRetained(stack.length * 64); }
      return;
    }
    if (code === 58 /* : */) {
      if (current !== ST_OBJECT_COLON) invalid = true;
      else stack[len - 1] = ST_OBJECT_VALUE;
      return;
    }
    if (code === 44 /* , */) {
      if (current === ST_OBJECT_COMMA) stack[len - 1] = ST_OBJECT_KEY;
      else if (current === ST_ARRAY_COMMA) stack[len - 1] = ST_ARRAY_VALUE;
      else invalid = true;
      return;
    }
    if (code === 45 /* - */ || (code >= 48 && code <= 57)) {
      consumeValue();
      number = code === 45 ? NUM_MINUS : code === 48 ? NUM_ZERO : NUM_INTEGER;
      return;
    }
    if (code === 116 /* t */) { consumeValue(); literal = "true"; at = 1; return; }
    if (code === 102 /* f */) { consumeValue(); literal = "false"; at = 1; return; }
    if (code === 110 /* n */) { consumeValue(); literal = "null"; at = 1; return; }
    invalid = true;
  }

  return {
    readCode,
    valueString: () => quoted && role === ROLE_VALUE && !escape && !unicode,
    plainStringRole: () => (!invalid && quoted && !escape && !unicode) ? role : ROLE_NONE,
    complete: () => !invalid && !quoted && !literal && (number === NUM_NONE || numberComplete()) && !stack.length && root === ST_END,
  };
}

// A JSON delta is deliberately not a complete JSON document. Track string
// boundaries so restored values are escaped once, without buffering arguments.
function fragments(session, json, onRetained) {
  let tail = "";
  const parser = json ? jsonState(onRetained) : null;
  const restoreText = session.restoreText;
  return {
    push(delta) {
      if (!json) {
        if (!tail && delta.indexOf("{") === -1) return delta;
        const value = tail ? tail + delta : delta;
        tail = "";
        let lastEmit = 0, out = "";
        let at = value.indexOf("{");
        while (at !== -1) {
          TOKEN_STICKY.lastIndex = at;
          const match = TOKEN_STICKY.exec(value);
          if (match) {
            if (at > lastEmit) out += value.slice(lastEmit, at);
            out += restoreText ? restoreText(match[0]) : match[0];
            at += TOKEN_LENGTH;
            lastEmit = at;
            at = value.indexOf("{", at);
            continue;
          }
          if (possibleTail(value, at)) {
            if (at > lastEmit) out += value.slice(lastEmit, at);
            tail = value.slice(at);
            lastEmit = value.length;
            break;
          }
          at = value.indexOf("{", at + 1);
        }
        if (lastEmit === 0) return value;
        if (lastEmit < value.length) out += value.slice(lastEmit);
        return out;
      }

      const value = tail ? tail + delta : delta;
      tail = "";
      const len = value.length;
      let lastEmit = 0, out = "";
      for (let at = 0; at < len;) {
        const code = value.charCodeAt(at);
        if (code === 123 /* { */ && parser.valueString()) {
          TOKEN_STICKY.lastIndex = at;
          const match = TOKEN_STICKY.exec(value);
          if (match) {
            if (at > lastEmit) out += value.slice(lastEmit, at);
            const restored = restoreText ? restoreText(match[0]) : match[0];
            out += JSON.stringify(restored).slice(1, -1);
            at += TOKEN_LENGTH;
            lastEmit = at;
            continue;
          }
          if (possibleTail(value, at)) {
            if (at > lastEmit) out += value.slice(lastEmit, at);
            tail = value.slice(at);
            lastEmit = len;
            break;
          }
        }
        const plainRole = parser.plainStringRole();
        if (plainRole !== ROLE_NONE && code >= 32 && code !== 34 && code !== 92) {
          at++;
          if (plainRole === ROLE_VALUE) {
            while (at < len) {
              const c = value.charCodeAt(at);
              if (c < 32 || c === 34 || c === 92 || c === 123) break;
              at++;
            }
          } else {
            while (at < len) {
              const c = value.charCodeAt(at);
              if (c < 32 || c === 34 || c === 92) break;
              at++;
            }
          }
          continue;
        }
        parser.readCode(code);
        at++;
      }
      if (lastEmit === 0) return value;
      if (lastEmit < len) out += value.slice(lastEmit);
      return out;
    },
    finish() { const value = tail; tail = ""; return value; },
    held: () => Boolean(tail),
    complete: () => !json || parser.complete(),
  };
}

export function createPrivacyTextFragments(session) { return fragments(session, false, () => {}); }

function findSseFrameEnd(text, cursor, scanFrom) {
  const crFrom = scanFrom > cursor ? scanFrom - 1 : cursor;
  if (text.indexOf("\r", crFrom) === -1) {
    const idx = text.indexOf("\n\n", scanFrom);
    return idx === -1 ? -1 : idx + 2;
  }
  const len = text.length;
  for (let i = scanFrom; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 /* \n */) {
      if (i > cursor && text.charCodeAt(i - 1) === 13) continue;
      if (i + 1 >= len) return -1;
      const next = text.charCodeAt(i + 1);
      if (next === 10) return i + 2;
      if (next === 13) {
        if (i + 2 === len) return -2;
        return text.charCodeAt(i + 2) === 10 ? i + 3 : i + 2;
      }
    } else if (c === 13 /* \r */) {
      if (i + 1 >= len) return -1;
      const next = text.charCodeAt(i + 1);
      if (next === 10) {
        if (i + 2 >= len) return -1;
        const third = text.charCodeAt(i + 2);
        if (third === 10) return i + 3;
        if (third === 13) {
          if (i + 3 === len) return -2;
          return text.charCodeAt(i + 3) === 10 ? i + 4 : i + 3;
        }
        i++;
      } else if (next === 13) {
        if (i + 2 === len) return -2;
        if (text.charCodeAt(i + 2) === 10) return i + 3;
        return i + 2;
      }
    }
  }
  return -1;
}

function parseWireSse(wire) {
  let data = null;
  let dataParts = null;
  let eventName = "";
  let hasEventName = false;
  const len = wire.length;
  let pos = 0;
  while (pos < len) {
    let end = pos;
    while (end < len) {
      const c = wire.charCodeAt(end);
      if (c === 10 || c === 13) break;
      end++;
    }
    const lineLen = end - pos;
    if (lineLen >= 5 && wire.startsWith("data:", pos)) {
      let valStart = pos + 5;
      if (valStart < end && wire.charCodeAt(valStart) === 32) valStart++;
      const piece = wire.slice(valStart, end);
      if (data === null) data = piece;
      else if (dataParts === null) dataParts = [data, piece];
      else dataParts.push(piece);
    } else if (!hasEventName && lineLen >= 6 && wire.startsWith("event:", pos)) {
      eventName = wire.slice(pos + 6, end).trim();
      hasEventName = true;
    }
    if (end < len && wire.charCodeAt(end) === 13 && end + 1 < len && wire.charCodeAt(end + 1) === 10) pos = end + 2;
    else pos = end + 1;
  }
  if (dataParts !== null) data = dataParts.join("\n");
  return { data: data || "", eventName };
}

function rewrite(wire, event, named = false) {
  let written = false;
  const output = wire.split(/(?<=\n)|(?<=\r)(?!\n)/).map(line => {
    if (!line.startsWith("data:")) return line;
    if (written) return ""; written = true;
    return "data: " + JSON.stringify(event) + (line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : line.endsWith("\r") ? "\r" : "");
  }).join("");
  return named && !/^event:/m.test(output) ? "event: " + event.type + (wire.match(/\r\n|\r|\n/)?.[0] || "\n") + output : output;
}

export function createPrivacyStream(session, { maxBufferedBytes = 32 * 1024 * 1024, maxChannels = 1024 } = {}) {
  const decoder = new StringDecoder("utf8"), channels = new Map(), aliases = new Map();
  let pending = "", pendingParts = [], pendingTail = "", pendingBytes = 0, pendingCursor = 0, bufferedBytes = 0, ended = false, completed = false, lastSequence = -1;
  let eventType = "", channelType = null;
  function resetPending() { pending = ""; pendingParts.length = 0; pendingTail = ""; pendingBytes = 0; pendingCursor = 0; }
  function fail(code) {
    const remainingPendingBytes = pendingCursor > 0 ? Buffer.byteLength(pending.slice(pendingCursor)) : pendingBytes;
    return Object.assign(privacyFailure(code, "response"), { privacyDiagnostic: {
      privacy_error: "ccdx_privacy_" + code,
      privacy_event_type: EVENT_TYPE_PATTERN.test(eventType) ? eventType : "unknown",
      privacy_channel_type: channelType || "event",
      privacy_buffered_bytes: bufferedBytes + remainingPendingBytes,
      privacy_terminal_seen: ended ? 1 : 0,
    } });
  }
  function clear() { channels.clear(); aliases.clear(); bufferedBytes = 0; }
  function baseKey(event) {
    const id = event.item_id ?? event.item?.id;
    if (Number.isSafeInteger(event.output_index) && event.output_index >= 0) {
      const value = "r:i:" + event.output_index;
      if (eventType === "response.output_item.added" && typeof id === "string" && !aliases.has(id)) {
        const bytes = Buffer.byteLength(id) + 128; bufferedBytes += bytes; aliases.set(id, { key: value, bytes });
        if (aliases.size > maxChannels || bufferedBytes > maxBufferedBytes) throw fail("stream_limit");
      }
      return value;
    }
    return aliases.get(id)?.key || "r:id:" + (id || event.call_id || "unknown");
  }
  function key(event) {
    return baseKey(event) + ":c:" + (Number.isSafeInteger(event.content_index) && event.content_index >= 0 ? event.content_index : 0);
  }
  function releaseAliases(base) {
    for (const [alias, entry] of aliases) if (entry.key === base) { bufferedBytes -= entry.bytes; aliases.delete(alias); }
  }
  function forget(id) {
    const channel = channels.get(id); bufferedBytes -= (channel?.bytes || 0) + (channel?.stateBytes || 0); channels.delete(id);
  }
  function emit(wire, event, changed = false, named = false) {
    // Added tail deltas must not repeat a prior sequence number. Without an
    // inserted event the upstream's numbers and frame bytes remain unchanged.
    if (Number.isSafeInteger(event.sequence_number) && event.sequence_number >= 0) {
      const sequence = Math.max(lastSequence + 1, event.sequence_number);
      if (sequence !== event.sequence_number) { event.sequence_number = sequence; changed = true; }
      lastSequence = sequence;
    }
    return changed ? rewrite(wire, event, named) : wire;
  }
  function release(id, snapshot) {
    const channel = channels.get(id); if (!channel) return "";
    channelType = channel.kind;
    if (channel.kind === "json") {
      if (typeof snapshot === "string") {
        try { JSON.parse(snapshot); } catch { throw fail("stream_arguments_invalid"); }
      } else if (!(channel.emptyAllowed && channel.rawBytes === 0) && !channel.reader.complete()) throw fail("stream_arguments_incomplete");
    }
    let output = "";
    if (channel.template) {
      const event = structuredClone(channel.template), target = event.type === "content_block_delta" ? event.delta : event.item || event;
      target[channel.field] = channel.reader.finish();
      output = emit(channel.wire, event, true, true);
    }
    forget(id); return output;
  }
  function transform(wire) {
    const { data, eventName } = parseWireSse(wire);
    if (!data || data === "[DONE]") return wire;
    let event;
    try { event = JSON.parse(data); } catch { throw fail("stream_invalid"); }
    eventType = typeof event.type === "string" ? event.type : eventName;
    channelType = null;
    const deltaType = event.delta?.type;
    if (deltaType === "thinking_delta" || deltaType === "signature_delta" || REASONING_EVENT_PATTERN.test(eventType)) return emit(wire, event);
    if (eventType === "error" || eventType === "response.failed" || eventType === "response.incomplete") {
      ended = true; clear();
      return data.includes(START) ? emit(wire, session.restoreValue(event), true) : emit(wire, event);
    }
    const id = eventType.startsWith("content_block_") ? "m:" + event.index : key(event);
    let target, field, kind, changed = false, before = "";
    if (eventType === "content_block_delta" && deltaType === "input_json_delta") { target = event.delta; field = "partial_json"; kind = "json"; }
    else if (eventType === "response.function_call_arguments.delta" || eventType === "response.mcp_call_arguments.delta") { target = event; field = "delta"; kind = "json"; }
    else if (eventType === "content_block_delta" && deltaType === "text_delta") { target = event.delta; field = "text"; kind = "text"; }
    else if (eventType === "response.output_text.delta" || eventType === "response.custom_tool_call_input.delta") { target = event; field = "delta"; kind = "text"; }
    else if (eventType === "response.output_item.added" && (event.item?.type === "function_call" || event.item?.type === "mcp_call") && typeof event.item.arguments === "string") { target = event.item; field = "arguments"; kind = "json"; }
    else if (eventType === "response.output_item.added" && event.item?.type === "custom_tool_call" && typeof event.item.input === "string") { target = event.item; field = "input"; kind = "text"; }
    if (target) {
      channelType = kind;
      if (typeof target[field] !== "string") throw fail("stream_invalid");
      let channel = channels.get(id);
      const original = target[field];
      if (kind === "text" && !channel && channels.size < maxChannels && original.indexOf("{") === -1) {
        return emit(wire, event, false);
      }
      if (!channel) {
        channel = { kind, rawBytes: 0, last: 0, stateBytes: 0, emptyAllowed: eventType === "content_block_delta" && kind === "json" };
        channel.reader = fragments(session, kind === "json", retained => {
          bufferedBytes += retained - channel.stateBytes; channel.stateBytes = retained;
          if (bufferedBytes > maxBufferedBytes) throw fail("stream_limit");
        });
        channels.set(id, channel);
        if (channels.size > maxChannels) throw fail("stream_limit");
      }
      if (channel.kind !== kind) throw fail("stream_channel_invalid");
      if (kind === "json") {
        const first = original.charCodeAt(0);
        const joins = channel.last >= 0xD800 && channel.last <= 0xDBFF && first >= 0xDC00 && first <= 0xDFFF;
        channel.rawBytes += Buffer.byteLength(original) - (joins ? 2 : 0);
        if (original.length) channel.last = original.charCodeAt(original.length - 1);
        if (channel.rawBytes > 8 * 1024 * 1024) throw fail("stream_limit");
      }
      target[field] = channel.reader.push(original); changed = target[field] !== original;
      bufferedBytes -= channel.bytes || 0; channel.bytes = 0; channel.template = null;
      if (channel.reader.held()) {
        let template = eventType === "content_block_delta" ? { ...event, delta: { ...target, [field]: "" } }
          : target === event.item ? { ...event, item: { ...target, [field]: "" } } : { ...event, [field]: "" };
        if (target === event.item) {
          const itemDeltaType = event.item.type === "mcp_call" ? "response.mcp_call_arguments.delta"
            : kind === "json" ? "response.function_call_arguments.delta" : "response.custom_tool_call_input.delta";
          template = { type: itemDeltaType,
            item_id: event.item.id, output_index: event.output_index, sequence_number: event.sequence_number, delta: "" };
          field = "delta";
        }
        if (!template.type) template.type = eventType;
        channel.template = template; channel.field = field;
        channel.wire = rewrite(wire.replace(/^event:[^\r\n]*/m, "event: " + template.type), template);
        channel.bytes = 128 + Buffer.byteLength(channel.wire) + Buffer.byteLength(JSON.stringify(template));
        bufferedBytes += channel.bytes; if (bufferedBytes > maxBufferedBytes) throw fail("stream_limit");
      } else if (kind === "text") forget(id);
    } else {
      if (eventType === "response.function_call_arguments.done" || eventType === "response.mcp_call_arguments.done") before += release(id, event.arguments);
      else if (eventType === "response.output_item.done") {
        const base = baseKey(event);
        for (const [activeId] of channels) if (activeId.startsWith(base + ":c:")) before += release(activeId, event.item?.arguments);
        releaseAliases(base);
      } else if (eventType === "content_block_stop" || eventType === "response.content_part.done"
        || eventType === "response.output_text.done" || eventType === "response.custom_tool_call_input.done") before += release(id, undefined);
      if (eventType === "message_stop" || eventType === "response.completed") {
        ended = true; completed = true;
        for (const [activeId] of channels) {
          const match = CHANNEL_INDEX_PATTERN.exec(activeId), index = match ? Number(match[1]) : null;
          const item = index !== null ? event.response?.output?.[index] : event.response?.output?.find(value => activeId.startsWith("r:id:" + value.id + ":c:"));
          before += release(activeId, item?.type === "function_call" || item?.type === "mcp_call" ? item.arguments : undefined);
        }
        for (const entry of aliases.values()) bufferedBytes -= entry.bytes; aliases.clear();
      }
      if (data.includes(START)) {
        const restored = session.restoreValue(event);
        if (restored !== event && JSON.stringify(restored) !== JSON.stringify(event)) { event = restored; changed = true; }
      }
    }
    return before + emit(wire, event, changed);
  }
  return {
    completed: () => completed,
    push(chunk) {
      try {
        const decoded = decoder.write(chunk);
        pendingBytes += chunk.length;
        if (pendingBytes > 8 * 1024 * 1024) throw fail("stream_limit");
        if (!decoded) return "";
        if (pendingParts.length > 0) {
          if (findSseFrameEnd(pendingTail + decoded, 0, 0) < 0) {
            pendingParts.push(decoded);
            const combinedTail = pendingTail + decoded;
            pendingTail = combinedTail.length > 3 ? combinedTail.slice(-3) : combinedTail;
            return "";
          }
          pendingParts.push(decoded);
          pending = pendingParts.join("");
          pendingParts.length = 0;
          pendingTail = "";
        } else if (pending) {
          const prevLen = pending.length;
          if (findSseFrameEnd(pendingTail + decoded, 0, 0) < 0) {
            pendingParts.push(pending, decoded);
            pending = "";
            const combinedTail = pendingTail + decoded;
            pendingTail = combinedTail.length > 3 ? combinedTail.slice(-3) : combinedTail;
            return "";
          }
          pending += decoded;
          pendingTail = "";
          if (prevLen > 3 && findSseFrameEnd(pending, 0, prevLen - 3) < 0) {
            pendingTail = pending.slice(-3);
            return "";
          }
        } else {
          if (findSseFrameEnd(decoded, 0, 0) < 0) {
            pending = decoded;
            pendingTail = decoded.length > 3 ? decoded.slice(-3) : decoded;
            return "";
          }
          pending = decoded;
        }
        let output = "";
        let cursor = 0;
        for (;;) {
          const end = findSseFrameEnd(pending, cursor, cursor);
          if (end < 0) break;
          const wire = pending.slice(cursor, end);
          cursor = end;
          pendingCursor = cursor;
          output += transform(wire);
        }
        if (cursor > 0) {
          if (cursor === pending.length) { pending = ""; pendingTail = ""; pendingBytes = 0; }
          else {
            pending = pending.slice(cursor);
            pendingTail = pending.length > 3 ? pending.slice(-3) : pending;
            pendingBytes = Buffer.byteLength(pending);
          }
          pendingCursor = 0;
        } else {
          pendingTail = pending.length > 3 ? pending.slice(-3) : pending;
        }
        return output;
      } catch (error) { completed = false; clear(); resetPending(); throw error; }
    },
    finish() {
      try {
        if (pendingParts.length > 0) { pending = pendingParts.join(""); pendingParts.length = 0; pendingTail = ""; }
        pending += decoder.end(); const complete = TRAILING_FRAME_END_PATTERN.test(pending);
        const output = pending ? transform(pending + (complete ? "" : "\n\n")) : ""; pending = "";
        if (channels.size) throw fail("stream_incomplete"); return output;
      } catch (error) { completed = false; throw error; }
      finally { clear(); resetPending(); }
    },
  };
}

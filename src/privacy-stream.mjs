import { StringDecoder } from "node:string_decoder";
import { privacyFailure } from "./privacy-model.mjs";

const TOKEN_STICKY = /\{\{CCDX_[a-f0-9]{24}\}\}/y;
const LOOKALIKE_TOKEN_STICKY = /(?:[\{｛]{2}) ?[Cc][Cc][Dd0Oo][Xx][_\- ][0-9A-Fa-fOoIilL|ZzSsGgTq]{24} ?(?:[\}｝]{2})/y;
const MAX_LOOKALIKE_TOKEN_LENGTH = 35;
const FULLWIDTH_LBRACE = 65371; // ｛
const FULLWIDTH_RBRACE = 65373; // ｝
const REASONING_EVENT_PATTERN = /\.reasoning(?:_|\.)/;
const EVENT_TYPE_PATTERN = /^[a-z0-9_.]{1,80}$/;
const CHANNEL_INDEX_PATTERN = /^r:i:(\d+):c:/;
const TRAILING_FRAME_END_PATTERN = /(?:\r\n|\r(?!\n)|(?<!\r)\n){2}$/;
const FAST_RESP_TEXT_PREFIX = '{"type":"response.output_text.delta"';
const FAST_RESP_REASONING_PREFIX = '{"type":"response.reasoning_';
const FAST_MSG_DELTA_PREFIX = '{"type":"content_block_delta"';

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

function isOpenBrace(code) {
  return code === 123 /* { */ || code === FULLWIDTH_LBRACE;
}

function isCloseBrace(code) {
  return code === 125 /* } */ || code === FULLWIDTH_RBRACE;
}

function hasPossiblePlaceholder(text) {
  return text.indexOf("{{") !== -1 || text.indexOf("｛") !== -1;
}

function findNextOpenBrace(text, from = 0) {
  const a = text.indexOf("{", from);
  const b = text.indexOf("｛", from);
  if (a === -1) return b;
  if (b === -1) return a;
  return a < b ? a : b;
}

function isLookalikePayloadCode(c) {
  return (c >= 48 && c <= 57) // 0-9
    || (c >= 97 && c <= 102) // a-f
    || (c >= 65 && c <= 70) // A-F
    || c === 79 || c === 111 // O, o
    || c === 73 || c === 105 || c === 108 || c === 76 || c === 124 // I, i, l, L, |
    || c === 90 || c === 122 // Z, z
    || c === 83 || c === 115 // S, s
    || c === 71 || c === 103 // G, g
    || c === 84 // T
    || c === 113; // q
}

function isHexCode(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function hexValue(c) {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  return c - 87;
}

function isEscapedOpenBracePrefix(value, offset) {
  const suffix = value.slice(offset).toLowerCase();
  return "\\u007b".startsWith(suffix) || "\\uff5b".startsWith(suffix);
}

function isPartialUnicodeEscape(value, offset) {
  const rem = value.length - offset;
  if (rem <= 0 || rem >= 6 || value.charCodeAt(offset) !== 92 /* \ */) return false;
  if (rem === 1) return true;
  if (value.charCodeAt(offset + 1) !== 117 /* u */) return false;
  for (let i = offset + 2; i < value.length; i++) {
    if (!isHexCode(value.charCodeAt(i))) return false;
  }
  return true;
}

function decodeJsonPlaceholderAt(value, offset) {
  const len = value.length;
  let pos = offset;
  let logical = "";
  const rawEnds = [];
  let incompleteEscape = false;
  while (pos < len && logical.length < MAX_LOOKALIKE_TOKEN_LENGTH) {
    const c = value.charCodeAt(pos);
    if (c === 34 /* " */ || c < 32) break;
    if (c === 92 /* \ */) {
      if (pos + 6 > len) {
        if (logical.length === 0 ? isEscapedOpenBracePrefix(value, pos) : isPartialUnicodeEscape(value, pos)) {
          incompleteEscape = true;
        }
        break;
      }
      if (value.charCodeAt(pos + 1) !== 117 /* u */) break;
      const h0 = value.charCodeAt(pos + 2), h1 = value.charCodeAt(pos + 3);
      const h2 = value.charCodeAt(pos + 4), h3 = value.charCodeAt(pos + 5);
      if (!isHexCode(h0) || !isHexCode(h1) || !isHexCode(h2) || !isHexCode(h3)) break;
      const cp = (hexValue(h0) << 12) | (hexValue(h1) << 8) | (hexValue(h2) << 4) | hexValue(h3);
      if (logical.length === 0 && !isOpenBrace(cp)) return null;
      logical += String.fromCharCode(cp);
      pos += 6;
      rawEnds.push(pos - offset);
      continue;
    }
    if (logical.length === 0 && !isOpenBrace(c)) return null;
    logical += value[pos];
    pos++;
    rawEnds.push(pos - offset);
  }
  if (!logical.length) return incompleteEscape ? { incomplete: true } : null;
  const matched = matchPlaceholderAt(logical, 0);
  if (matched) return { matched, rawLength: rawEnds[matched.length - 1] };
  if ((pos === len || incompleteEscape) && possibleTail(logical, 0)) return { incomplete: true };
  return null;
}

function matchPlaceholderAt(value, offset) {
  TOKEN_STICKY.lastIndex = offset;
  const canonical = TOKEN_STICKY.exec(value);
  if (canonical) return canonical[0];
  LOOKALIKE_TOKEN_STICKY.lastIndex = offset;
  const lookalike = LOOKALIKE_TOKEN_STICKY.exec(value);
  return lookalike ? lookalike[0] : null;
}

function possibleTail(value, offset) {
  const len = value.length;
  const remaining = len - offset;
  if (remaining <= 0 || remaining >= MAX_LOOKALIKE_TOKEN_LENGTH) return false;
  let p = offset;
  if (!isOpenBrace(value.charCodeAt(p))) return false;
  if (++p === len) return true;
  if (!isOpenBrace(value.charCodeAt(p))) return false;
  if (++p === len) return true;
  if (value.charCodeAt(p) === 32) {
    if (++p === len) return true;
  }
  let c = value.charCodeAt(p);
  if (c !== 67 && c !== 99) return false; // C/c
  if (++p === len) return true;
  c = value.charCodeAt(p);
  if (c !== 67 && c !== 99) return false; // C/c
  if (++p === len) return true;
  c = value.charCodeAt(p);
  if (c !== 68 && c !== 100 && c !== 48 && c !== 79 && c !== 111) return false; // D/d/0/O/o
  if (++p === len) return true;
  c = value.charCodeAt(p);
  if (c !== 88 && c !== 120) return false; // X/x
  if (++p === len) return true;
  c = value.charCodeAt(p);
  if (c !== 95 && c !== 45 && c !== 32) return false; // _, -, space
  if (++p === len) return true;
  let payloadLen = 0;
  while (p < len && payloadLen < 24 && isLookalikePayloadCode(value.charCodeAt(p))) {
    p++;
    payloadLen++;
  }
  if (p === len) return true;
  if (payloadLen < 24) return false;
  if (value.charCodeAt(p) === 32) {
    if (++p === len) return true;
  }
  if (isCloseBrace(value.charCodeAt(p))) {
    if (++p === len) return true;
  }
  return false;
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
        if (!tail && delta.indexOf("{") === -1 && delta.indexOf("｛") === -1) return delta;
        const value = tail ? tail + delta : delta;
        tail = "";
        let lastEmit = 0, out = "";
        let at = findNextOpenBrace(value);
        while (at !== -1) {
          const matched = matchPlaceholderAt(value, at);
          if (matched) {
            if (at > lastEmit) out += value.slice(lastEmit, at);
            out += restoreText ? restoreText(matched) : matched;
            at += matched.length;
            lastEmit = at;
            at = findNextOpenBrace(value, at);
            continue;
          }
          if (possibleTail(value, at)) {
            if (at > lastEmit) out += value.slice(lastEmit, at);
            tail = value.slice(at);
            lastEmit = value.length;
            break;
          }
          at = findNextOpenBrace(value, at + 1);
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
        const maybeEscapedBrace = code === 92 && (at + 1 === len || value.charCodeAt(at + 1) === 117);
        if ((isOpenBrace(code) || maybeEscapedBrace) && parser.valueString()) {
          if (!maybeEscapedBrace) {
            const matched = matchPlaceholderAt(value, at);
            if (matched) {
              if (at > lastEmit) out += value.slice(lastEmit, at);
              const restored = restoreText ? restoreText(matched) : matched;
              out += JSON.stringify(restored).slice(1, -1);
              at += matched.length;
              lastEmit = at;
              continue;
            }
          }
          const slashIdx = maybeEscapedBrace ? at : value.indexOf("\\", at);
          if (slashIdx !== -1 && slashIdx < at + MAX_LOOKALIKE_TOKEN_LENGTH * 6) {
            const decoded = decodeJsonPlaceholderAt(value, at);
            if (decoded?.matched) {
              if (at > lastEmit) out += value.slice(lastEmit, at);
              const restored = restoreText ? restoreText(decoded.matched) : decoded.matched;
              out += restored !== decoded.matched
                ? JSON.stringify(restored).slice(1, -1)
                : value.slice(at, at + decoded.rawLength);
              at += decoded.rawLength;
              lastEmit = at;
              continue;
            }
            if (decoded?.incomplete) {
              if (at > lastEmit) out += value.slice(lastEmit, at);
              tail = value.slice(at);
              lastEmit = len;
              break;
            }
          } else if (possibleTail(value, at)) {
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
              if (c < 32 || c === 34 || c === 92 || c === 123 || c === FULLWIDTH_LBRACE) break;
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

function skipJsonWs(str, pos, end) {
  while (pos < end) {
    const c = str.charCodeAt(pos);
    if (c !== 32 && c !== 9) break;
    pos++;
  }
  return pos;
}

function scanJsonString(str, pos, end, forbidBrace) {
  if (pos >= end || str.charCodeAt(pos) !== 34 /* " */) return -1;
  pos++;
  while (pos < end) {
    const c = str.charCodeAt(pos);
    if (c === 34 /* " */) return pos + 1;
    if (c === 92 /* \ */) {
      pos++;
      if (pos >= end) return -1;
      const esc = str.charCodeAt(pos);
      if (esc === 117 /* u */) {
        if (forbidBrace || pos + 4 >= end) return -1;
        for (let k = 1; k <= 4; k++) {
          const h = str.charCodeAt(pos + k);
          if (!((h >= 48 && h <= 57) || (h >= 65 && h <= 70) || (h >= 97 && h <= 102))) return -1;
        }
        pos += 5;
        continue;
      }
      if (esc !== 34 && esc !== 92 && esc !== 47 && esc !== 98 && esc !== 102 && esc !== 110 && esc !== 114 && esc !== 116) return -1;
      pos++;
      continue;
    }
    if (c < 32 || (forbidBrace && (c === 123 /* { */ || c === FULLWIDTH_LBRACE))) return -1;
    pos++;
  }
  return -1;
}

function scanJsonNumber(str, pos, end) {
  if (pos >= end) return -1;
  if (str.charCodeAt(pos) === 45 /* - */) pos++;
  if (pos >= end) return -1;
  const first = str.charCodeAt(pos);
  if (first === 48 /* 0 */) {
    pos++;
  } else if (first >= 49 && first <= 57) {
    pos++;
    while (pos < end) {
      const c = str.charCodeAt(pos);
      if (c < 48 || c > 57) break;
      pos++;
    }
  } else {
    return -1;
  }
  if (pos < end && str.charCodeAt(pos) === 46 /* . */) {
    pos++;
    const fracStart = pos;
    while (pos < end) {
      const c = str.charCodeAt(pos);
      if (c < 48 || c > 57) break;
      pos++;
    }
    if (pos === fracStart) return -1;
  }
  if (pos < end) {
    const e = str.charCodeAt(pos);
    if (e === 101 || e === 69) {
      pos++;
      if (pos < end) {
        const s = str.charCodeAt(pos);
        if (s === 43 || s === 45) pos++;
      }
      const expStart = pos;
      while (pos < end) {
        const c = str.charCodeAt(pos);
        if (c < 48 || c > 57) break;
        pos++;
      }
      if (pos === expStart) return -1;
    }
  }
  return pos;
}

function scanJsonSimpleValue(str, pos, end) {
  if (pos >= end) return -1;
  const c = str.charCodeAt(pos);
  if (c === 34) return scanJsonString(str, pos, end, false);
  if (c === 45 || (c >= 48 && c <= 57)) return scanJsonNumber(str, pos, end);
  if (c === 116 && str.startsWith("true", pos)) return pos + 4;
  if (c === 102 && str.startsWith("false", pos)) return pos + 5;
  if (c === 110 && str.startsWith("null", pos)) return pos + 4;
  if (c === 91 /* [ */) {
    const next = skipJsonWs(str, pos + 1, end);
    if (next < end && str.charCodeAt(next) === 93 /* ] */) return next + 1;
  }
  return -1;
}

// Fast zero-allocation validator for ordinary text/reasoning SSE deltas when no
// privacy channel is active. Returns:
//   -2 : bail out to full JSON.parse path
//   -1 : valid passthrough frame with no sequence_number
//  >=0 : valid passthrough frame with non-negative integer sequence_number
function scanFastPrivacyDelta(wire) {
  const dataIdx = wire.indexOf("data:");
  if (dataIdx < 0) return -2;
  if (dataIdx > 0) {
    const prev = wire.charCodeAt(dataIdx - 1);
    if (prev !== 10 && prev !== 13) return -2;
  }
  const len = wire.length;
  let lineEnd = wire.indexOf("\n", dataIdx + 5);
  const crEnd = wire.indexOf("\r", dataIdx + 5);
  if (crEnd !== -1 && (lineEnd === -1 || crEnd < lineEnd)) lineEnd = crEnd;
  if (lineEnd === -1) lineEnd = len;
  if (wire.indexOf("data:", lineEnd) !== -1) return -2;
  let pos = dataIdx + 5;
  if (pos < lineEnd && wire.charCodeAt(pos) === 32) pos++;

  let mode = 0; // 1 = response.output_text.delta, 2 = response.reasoning_*, 3 = content_block_delta
  if (wire.startsWith(FAST_RESP_TEXT_PREFIX, pos)) {
    mode = 1;
    pos += FAST_RESP_TEXT_PREFIX.length;
  } else if (wire.startsWith(FAST_RESP_REASONING_PREFIX, pos)) {
    mode = 2;
    pos += FAST_RESP_REASONING_PREFIX.length;
    let closed = false;
    while (pos < lineEnd) {
      const c = wire.charCodeAt(pos);
      if (c === 34) { pos++; closed = true; break; }
      if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 46)) return -2;
      pos++;
    }
    if (!closed) return -2;
  } else if (wire.startsWith(FAST_MSG_DELTA_PREFIX, pos)) {
    mode = 3;
    pos += FAST_MSG_DELTA_PREFIX.length;
  } else {
    return -2;
  }

  let seq = -1;
  let seenDelta = false;
  let seenMsgDeltaObj = false;
  let msgDeltaKind = 0; // 1 = text_delta, 2 = thinking_delta|signature_delta
  let seenMsgText = false;

  for (;;) {
    pos = skipJsonWs(wire, pos, lineEnd);
    if (pos >= lineEnd) return -2;
    const sep = wire.charCodeAt(pos);
    if (sep === 125 /* } */) { pos++; break; }
    if (sep !== 44 /* , */) return -2;
    pos = skipJsonWs(wire, pos + 1, lineEnd);
    if (pos >= lineEnd || wire.charCodeAt(pos) !== 34) return -2;
    const keyStart = pos + 1;
    let keyEnd = keyStart;
    while (keyEnd < lineEnd) {
      const c = wire.charCodeAt(keyEnd);
      if (c === 34) break;
      if (c < 32 || c === 92) return -2;
      keyEnd++;
    }
    if (keyEnd >= lineEnd) return -2;
    const keyLen = keyEnd - keyStart;
    pos = skipJsonWs(wire, keyEnd + 1, lineEnd);
    if (pos >= lineEnd || wire.charCodeAt(pos) !== 58 /* : */) return -2;
    pos = skipJsonWs(wire, pos + 1, lineEnd);
    if (pos >= lineEnd) return -2;

    if (keyLen === 4 && wire.startsWith("type", keyStart)) return -2;

    if (keyLen === 15 && wire.startsWith("sequence_number", keyStart)) {
      const first = wire.charCodeAt(pos);
      if (first < 48 || first > 57) return -2;
      let val = first - 48;
      let numPos = pos + 1;
      if (first === 48) {
        if (numPos < lineEnd) {
          const next = wire.charCodeAt(numPos);
          if (next >= 48 && next <= 57) return -2;
        }
      } else {
        while (numPos < lineEnd) {
          const c = wire.charCodeAt(numPos);
          if (c < 48 || c > 57) break;
          val = val * 10 + (c - 48);
          if (val > Number.MAX_SAFE_INTEGER) return -2;
          numPos++;
        }
      }
      if (numPos < lineEnd) {
        const tail = wire.charCodeAt(numPos);
        if (tail === 46 || tail === 101 || tail === 69) return -2;
      }
      seq = val;
      pos = numPos;
    } else if (mode === 1 && keyLen === 5 && wire.startsWith("delta", keyStart)) {
      pos = scanJsonString(wire, pos, lineEnd, true);
      if (pos < 0) return -2;
      seenDelta = true;
    } else if (mode === 3 && keyLen === 5 && wire.startsWith("delta", keyStart)) {
      if (seenMsgDeltaObj || wire.charCodeAt(pos) !== 123 /* { */) return -2;
      seenMsgDeltaObj = true;
      pos = skipJsonWs(wire, pos + 1, lineEnd);
      let firstField = true;
      for (;;) {
        if (pos >= lineEnd) return -2;
        const dc = wire.charCodeAt(pos);
        if (dc === 125 /* } */) { pos++; break; }
        if (!firstField) {
          if (dc !== 44) return -2;
          pos = skipJsonWs(wire, pos + 1, lineEnd);
        }
        firstField = false;
        if (pos >= lineEnd || wire.charCodeAt(pos) !== 34) return -2;
        const dkStart = pos + 1;
        let dkEnd = dkStart;
        while (dkEnd < lineEnd) {
          const c = wire.charCodeAt(dkEnd);
          if (c === 34) break;
          if (c < 32 || c === 92) return -2;
          dkEnd++;
        }
        if (dkEnd >= lineEnd) return -2;
        const dkLen = dkEnd - dkStart;
        pos = skipJsonWs(wire, dkEnd + 1, lineEnd);
        if (pos >= lineEnd || wire.charCodeAt(pos) !== 58) return -2;
        pos = skipJsonWs(wire, pos + 1, lineEnd);
        if (pos >= lineEnd) return -2;
        if (dkLen === 4 && wire.startsWith("type", dkStart)) {
          if (msgDeltaKind !== 0) return -2;
          if (wire.startsWith('"text_delta"', pos)) { msgDeltaKind = 1; pos += 12; }
          else if (wire.startsWith('"thinking_delta"', pos)) { msgDeltaKind = 2; pos += 16; }
          else if (wire.startsWith('"signature_delta"', pos)) { msgDeltaKind = 2; pos += 17; }
          else return -2;
        } else if (dkLen === 4 && wire.startsWith("text", dkStart)) {
          pos = scanJsonString(wire, pos, lineEnd, msgDeltaKind !== 2);
          if (pos < 0) return -2;
          seenMsgText = true;
        } else {
          pos = scanJsonSimpleValue(wire, pos, lineEnd);
          if (pos < 0) return -2;
        }
        pos = skipJsonWs(wire, pos, lineEnd);
      }
    } else {
      pos = scanJsonSimpleValue(wire, pos, lineEnd);
      if (pos < 0) return -2;
    }
  }

  pos = skipJsonWs(wire, pos, lineEnd);
  if (pos !== lineEnd) return -2;
  if (mode === 1 && !seenDelta) return -2;
  if (mode === 3 && !(msgDeltaKind === 2 || (msgDeltaKind === 1 && seenMsgText))) return -2;
  return seq;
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
    if (channels.size === 0 && maxChannels > 0) {
      const fastSeq = scanFastPrivacyDelta(wire);
      if (fastSeq !== -2) {
        if (fastSeq === -1) return wire;
        if (fastSeq > lastSequence) { lastSequence = fastSeq; return wire; }
      }
    }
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
      return (hasPossiblePlaceholder(data) || data.includes("\\u")) ? emit(wire, session.restoreValue(event), true) : emit(wire, event);
    }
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
      const original = target[field];
      if (kind === "text" && channels.size === 0 && maxChannels > 0 && eventType !== "response.output_item.added" && original.indexOf("{") === -1 && original.indexOf("｛") === -1) {
        return emit(wire, event, false);
      }
      const id = eventType.startsWith("content_block_") ? "m:" + event.index : key(event);
      let channel = channels.get(id);
      if (kind === "text" && !channel && channels.size < maxChannels && original.indexOf("{") === -1 && original.indexOf("｛") === -1) {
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
      const id = eventType.startsWith("content_block_") ? "m:" + event.index : key(event);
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
      if (hasPossiblePlaceholder(data) || data.includes("\\u")) {
        const restored = session.restoreValue(event);
        if (restored !== event) { event = restored; changed = true; }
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
        let firstEnd = -1;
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
          firstEnd = findSseFrameEnd(decoded, 0, 0);
          if (firstEnd < 0) {
            pending = decoded;
            pendingTail = decoded.length > 3 ? decoded.slice(-3) : decoded;
            return "";
          }
          pending = decoded;
        }
        let output = "";
        let cursor = 0;
        for (;;) {
          const end = firstEnd >= 0 ? firstEnd : findSseFrameEnd(pending, cursor, cursor);
          firstEnd = -1;
          if (end < 0) break;
          const wire = cursor === 0 && end === pending.length ? pending : pending.slice(cursor, end);
          cursor = end;
          pendingCursor = cursor;
          const part = transform(wire);
          output = output ? output + part : part;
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

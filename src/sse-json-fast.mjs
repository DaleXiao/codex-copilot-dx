// Strict RFC 8259 byte-level JSON scanners for steady-state SSE delta frames.
// Any malformed JSON, unexpected key, or escape requiring full parsing returns
// false so callers fall back to JSON.parse with identical error semantics.
import { isAscii } from "node:buffer";

const FAST_MESSAGES_DELTA_PREFIX = Buffer.from('{"type":"content_block_delta"');
const FAST_OUTPUT_TEXT_DELTA_PREFIX = Buffer.from('{"type":"response.output_text.delta"');
const FAST_REASONING_SUMMARY_DELTA_PREFIX = Buffer.from('{"type":"response.reasoning_summary_text.delta"');

const KEY_TYPE = Buffer.from("type");
const KEY_ITEM = Buffer.from("item");
const KEY_USAGE = Buffer.from("usage");
const KEY_ERROR = Buffer.from("error");
const KEY_ITEM_ID = Buffer.from("item_id");
const KEY_RESPONSE = Buffer.from("response");
const KEY_OUTPUT_INDEX = Buffer.from("output_index");
const KEY_SEQUENCE_NUMBER = Buffer.from("sequence_number");

const MAX_SAFE_INT_DIV_10 = 900719925474099; // Math.floor(Number.MAX_SAFE_INTEGER / 10)

// Byte classification table for RFC 8259 string scanning:
// 0 = ordinary byte, 1 = quote ("), 2 = backslash (\), 3 = control (< 0x20).
const STR_CLASS = new Uint8Array(256);
for (let i = 0; i < 0x20; i++) STR_CLASS[i] = 3;
STR_CLASS[0x22] = 1;
STR_CLASS[0x5c] = 2;

export function skipByteWs(buf, pos, end) {
  while (pos < end) {
    const b = buf[pos];
    if (b !== 0x20 && b !== 0x09) break;
    pos++;
  }
  return pos;
}

export function scanByteString(buf, pos, end) {
  if (pos >= end || buf[pos] !== 0x22 /* " */) return -1;
  pos++;
  const end8 = end - 7;
  for (;;) {
    while (pos < end8
      && (STR_CLASS[buf[pos]] | STR_CLASS[buf[pos + 1]] | STR_CLASS[buf[pos + 2]] | STR_CLASS[buf[pos + 3]]
        | STR_CLASS[buf[pos + 4]] | STR_CLASS[buf[pos + 5]] | STR_CLASS[buf[pos + 6]] | STR_CLASS[buf[pos + 7]]) === 0) {
      pos += 8;
    }
    while (pos < end) {
      const c = STR_CLASS[buf[pos]];
      if (c === 0) { pos++; continue; }
      if (c === 1) return pos + 1;
      if (c === 2) {
        pos++;
        if (pos >= end) return -1;
        const esc = buf[pos];
        if (esc === 0x75 /* u */) {
          if (pos + 4 >= end) return -1;
          for (let k = 1; k <= 4; k++) {
            const h = buf[pos + k];
            if (!((h >= 0x30 && h <= 0x39) || (h >= 0x41 && h <= 0x46) || (h >= 0x61 && h <= 0x66))) return -1;
          }
          pos += 5;
          break;
        }
        if (esc !== 0x22 && esc !== 0x5c && esc !== 0x2f && esc !== 0x62 && esc !== 0x66 && esc !== 0x6e && esc !== 0x72 && esc !== 0x74) return -1;
        pos++;
        break;
      }
      return -1;
    }
    if (pos >= end) return -1;
  }
}

export function scanByteNumber(buf, pos, end) {
  if (pos >= end) return -1;
  if (buf[pos] === 0x2d /* - */) pos++;
  if (pos >= end) return -1;
  const first = buf[pos];
  if (first === 0x30 /* 0 */) {
    pos++;
  } else if (first >= 0x31 && first <= 0x39) {
    pos++;
    while (pos < end && buf[pos] >= 0x30 && buf[pos] <= 0x39) pos++;
  } else {
    return -1;
  }
  if (pos < end && buf[pos] === 0x2e /* . */) {
    pos++;
    const start = pos;
    while (pos < end && buf[pos] >= 0x30 && buf[pos] <= 0x39) pos++;
    if (pos === start) return -1;
  }
  if (pos < end && (buf[pos] === 0x65 || buf[pos] === 0x45)) {
    pos++;
    if (pos < end && (buf[pos] === 0x2b || buf[pos] === 0x2d)) pos++;
    const start = pos;
    while (pos < end && buf[pos] >= 0x30 && buf[pos] <= 0x39) pos++;
    if (pos === start) return -1;
  }
  return pos;
}

export function scanByteValue(buf, pos, end, depth) {
  if (pos >= end) return -1;
  const b = buf[pos];
  if (b === 0x22) return scanByteString(buf, pos, end);
  if (b === 0x2d || (b >= 0x30 && b <= 0x39)) return scanByteNumber(buf, pos, end);
  if (b === 0x74 && pos + 4 <= end && buf[pos + 1] === 0x72 && buf[pos + 2] === 0x75 && buf[pos + 3] === 0x65) return pos + 4;
  if (b === 0x66 && pos + 5 <= end && buf[pos + 1] === 0x61 && buf[pos + 2] === 0x6c && buf[pos + 3] === 0x73 && buf[pos + 4] === 0x65) return pos + 5;
  if (b === 0x6e && pos + 4 <= end && buf[pos + 1] === 0x75 && buf[pos + 2] === 0x6c && buf[pos + 3] === 0x6c) return pos + 4;
  if (depth >= 2) return -1;
  if (b === 0x7b /* { */) {
    pos = skipByteWs(buf, pos + 1, end);
    if (pos < end && buf[pos] === 0x7d) return pos + 1;
    for (;;) {
      pos = scanByteString(buf, pos, end);
      if (pos < 0) return -1;
      pos = skipByteWs(buf, pos, end);
      if (pos >= end || buf[pos] !== 0x3a) return -1;
      pos = skipByteWs(buf, pos + 1, end);
      pos = scanByteValue(buf, pos, end, depth + 1);
      if (pos < 0) return -1;
      pos = skipByteWs(buf, pos, end);
      if (pos >= end) return -1;
      if (buf[pos] === 0x7d) return pos + 1;
      if (buf[pos] !== 0x2c) return -1;
      pos = skipByteWs(buf, pos + 1, end);
    }
  }
  if (b === 0x5b /* [ */) {
    pos = skipByteWs(buf, pos + 1, end);
    if (pos < end && buf[pos] === 0x5d) return pos + 1;
    for (;;) {
      pos = scanByteValue(buf, pos, end, depth + 1);
      if (pos < 0) return -1;
      pos = skipByteWs(buf, pos, end);
      if (pos >= end) return -1;
      if (buf[pos] === 0x5d) return pos + 1;
      if (buf[pos] !== 0x2c) return -1;
      pos = skipByteWs(buf, pos + 1, end);
    }
  }
  return -1;
}

export function hasDataPrefix(buf, pos, end) {
  return end - pos >= 5 && buf[pos] === 0x64 && buf[pos + 1] === 0x61 && buf[pos + 2] === 0x74 && buf[pos + 3] === 0x61 && buf[pos + 4] === 0x3a;
}

function bytesEqual(buf, offset, target) {
  for (let i = 0; i < target.length; i++) {
    if (buf[offset + i] !== target[i]) return false;
  }
  return true;
}

function matchesExpectedMessageId(buf, itemIdStart, itemIdEnd, state, outputIndex) {
  const expectedId = state?.messageIds?.get(outputIndex);
  if (!expectedId) return true;
  if (itemIdEnd - itemIdStart !== expectedId.length) return false;
  for (let i = 0; i < expectedId.length; i++) {
    const c = expectedId.charCodeAt(i);
    if (c >= 0x80 || buf[itemIdStart + i] !== c) return false;
  }
  return true;
}

// Strict RFC 8259 byte-level validator for settled content_block_delta frames.
// Any malformed JSON or duplicate root "type" key falls back to JSON.parse.
export function isFastMessagesDeltaBytes(buf, start, end) {
  const prefixLen = FAST_MESSAGES_DELTA_PREFIX.length;
  if (end - start < prefixLen + 1) return false;
  if (!bytesEqual(buf, start, FAST_MESSAGES_DELTA_PREFIX)) return false;
  let pos = start + prefixLen;
  for (;;) {
    pos = skipByteWs(buf, pos, end);
    if (pos >= end) return false;
    const sep = buf[pos];
    if (sep === 0x7d /* } */) { pos++; break; }
    if (sep !== 0x2c /* , */) return false;
    pos = skipByteWs(buf, pos + 1, end);
    if (pos >= end || buf[pos] !== 0x22) return false;
    const keyStart = pos + 1;
    let keyEnd = keyStart;
    while (keyEnd < end) {
      const b = buf[keyEnd];
      if (b === 0x22) break;
      if (b < 0x20 || b === 0x5c) return false;
      keyEnd++;
    }
    if (keyEnd >= end) return false;
    const keyLen = keyEnd - keyStart;
    if (keyLen === 4 && buf[keyStart] === 0x74 && buf[keyStart + 1] === 0x79 && buf[keyStart + 2] === 0x70 && buf[keyStart + 3] === 0x65) return false;
    pos = skipByteWs(buf, keyEnd + 1, end);
    if (pos >= end || buf[pos] !== 0x3a) return false;
    pos = skipByteWs(buf, pos + 1, end);
    pos = scanByteValue(buf, pos, end, 1);
    if (pos < 0) return false;
  }
  return skipByteWs(buf, pos, end) === end;
}

// Strict RFC 8259 byte-level validator for steady-state Responses text and
// reasoning-summary delta frames. Validates ASCII, object grammar, absence of
// duplicate or side-effecting keys, stable item_id binding, and updates
// state.lastSequence only after the entire frame validates.
export function matchFastResponsesTextDeltaBytes(buf, start, end, state, asciiChecked = false) {
  let isOutputText = false;
  let pos;
  const outLen = FAST_OUTPUT_TEXT_DELTA_PREFIX.length;
  const rsnLen = FAST_REASONING_SUMMARY_DELTA_PREFIX.length;
  if (end - start >= outLen + 1
    && buf[start + 18] === 0x6f /* o */
    && bytesEqual(buf, start, FAST_OUTPUT_TEXT_DELTA_PREFIX)) {
    isOutputText = true;
    pos = start + outLen;
  } else if (end - start >= rsnLen + 1
    && buf[start + 18] === 0x72 /* r */
    && bytesEqual(buf, start, FAST_REASONING_SUMMARY_DELTA_PREFIX)) {
    pos = start + rsnLen;
  } else {
    return false;
  }
  if (!asciiChecked && !isAscii(start === 0 && end === buf.length ? buf : buf.subarray(start, end))) {
    return false;
  }

  let seenOutputIndex = false;
  let outputIndex = -1;
  let seenItemId = false;
  let itemIdStart = -1;
  let itemIdEnd = -1;
  let seenSequence = false;
  let seq = -1;

  for (;;) {
    pos = skipByteWs(buf, pos, end);
    if (pos >= end) return false;
    const sep = buf[pos];
    if (sep === 0x7d /* } */) { pos++; break; }
    if (sep !== 0x2c /* , */) return false;
    pos = skipByteWs(buf, pos + 1, end);
    if (pos >= end || buf[pos] !== 0x22 /* " */) return false;
    const keyStart = pos + 1;
    let keyEnd = keyStart;
    while (keyEnd < end) {
      const b = buf[keyEnd];
      if (b === 0x22 /* " */) break;
      if (b < 0x20 || b === 0x5c /* \ */) return false;
      keyEnd++;
    }
    if (keyEnd >= end) return false;
    const keyLen = keyEnd - keyStart;
    let kind = 0; // 1 = item_id, 2 = output_index, 3 = sequence_number
    if (keyLen === 4) {
      if (bytesEqual(buf, keyStart, KEY_TYPE) || bytesEqual(buf, keyStart, KEY_ITEM)) return false;
    } else if (keyLen === 5) {
      if (bytesEqual(buf, keyStart, KEY_USAGE) || bytesEqual(buf, keyStart, KEY_ERROR)) return false;
    } else if (keyLen === 7) {
      if (bytesEqual(buf, keyStart, KEY_ITEM_ID)) {
        if (seenItemId) return false;
        seenItemId = true;
        kind = 1;
      }
    } else if (keyLen === 8) {
      if (bytesEqual(buf, keyStart, KEY_RESPONSE)) return false;
    } else if (keyLen === 12) {
      if (bytesEqual(buf, keyStart, KEY_OUTPUT_INDEX)) {
        if (seenOutputIndex) return false;
        seenOutputIndex = true;
        kind = 2;
      }
    } else if (keyLen === 15) {
      if (bytesEqual(buf, keyStart, KEY_SEQUENCE_NUMBER)) {
        if (seenSequence) return false;
        seenSequence = true;
        kind = 3;
      }
    }
    pos = skipByteWs(buf, keyEnd + 1, end);
    if (pos >= end || buf[pos] !== 0x3a /* : */) return false;
    pos = skipByteWs(buf, pos + 1, end);
    if (kind === 1) {
      if (pos >= end || buf[pos] !== 0x22 /* " */) return false;
      itemIdStart = pos + 1;
      let q = itemIdStart;
      while (q < end) {
        const b = buf[q];
        if (b === 0x22 /* " */) break;
        if (b < 0x20 || b === 0x5c /* \ */) return false;
        q++;
      }
      if (q >= end) return false;
      itemIdEnd = q;
      pos = q + 1;
      if (isOutputText && seenOutputIndex && !matchesExpectedMessageId(buf, itemIdStart, itemIdEnd, state, outputIndex)) {
        return false;
      }
    } else if (kind === 2 || kind === 3) {
      if (kind === 2 && !isOutputText) {
        pos = scanByteValue(buf, pos, end, 1);
        if (pos < 0) return false;
      } else {
        if (pos >= end) return false;
        const first = buf[pos];
        let val = 0;
        if (first === 0x30 /* 0 */) {
          pos++;
        } else if (first >= 0x31 && first <= 0x39) {
          val = first - 0x30;
          pos++;
          while (pos < end) {
            const b = buf[pos];
            if (b < 0x30 || b > 0x39) break;
            const d = b - 0x30;
            if (val > MAX_SAFE_INT_DIV_10 || (val === MAX_SAFE_INT_DIV_10 && d > 1)) return false;
            val = val * 10 + d;
            pos++;
          }
        } else {
          return false;
        }
        if (kind === 2) {
          outputIndex = val;
          if (seenItemId && !matchesExpectedMessageId(buf, itemIdStart, itemIdEnd, state, outputIndex)) {
            return false;
          }
        } else {
          seq = val;
        }
      }
    } else {
      pos = scanByteValue(buf, pos, end, 1);
      if (pos < 0) return false;
    }
  }
  if (skipByteWs(buf, pos, end) !== end) return false;
  if (isOutputText) {
    if (!seenOutputIndex) return false;
    if (!seenItemId && state?.messageIds?.get(outputIndex)) return false;
  }
  if (seenSequence && state) {
    state.lastSequence = Math.max(state.lastSequence, seq);
  }
  return true;
}

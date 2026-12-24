import { createHash } from "node:crypto";
import { matchDurableToolTurn } from "./antigravity-opaque-reasoning.mjs";
import {
  canonicalAntigravityJSON as canonical,
  copilotGatewayHistory,
  omitLegacyAntigravityTools,
} from "./antigravity-history.mjs";
import { historyUnverified, replay } from "./antigravity-continuation-errors.mjs";

export const LEGACY_TOOL_HISTORY = "legacy-tool-history";
export const CHECKPOINT_MARKER_START = "<!--ccdx-pending:";
const checkpointMarker = /<!--ccdx-pending:([a-f0-9]{32})-->/g;
const maxLegacyMessages = 16_384;
const TAPE_STRIDE = 16;
const TAPE_SERIALIZED_MAX_BYTES = 4 * 1024 * 1024;
const PREFIX_CACHE_MAX_ENTRIES = 16;
const PREFIX_CACHE_MAX_STRIDES = 256;
const DIGEST_TAPE = Symbol("antigravityDigestTape");
const prefixTapeCache = new Map();
const rawPrefixTapeCache = new Map();

export function clearHistoryDigestPrefixCache() {
  prefixTapeCache.clear();
  rawPrefixTapeCache.clear();
}

function prefixCacheFor(cacheGroup) {
  return cacheGroup === "raw" ? rawPrefixTapeCache : prefixTapeCache;
}

function strideRawDigest(contents, from, to) {
  try {
    const raw = JSON.stringify(contents.slice(from, to));
    if (typeof raw !== "string") return null;
    return createHash("sha256").update(raw).digest("hex");
  } catch {
    return null;
  }
}

function getCachedPrefixStrides(cacheKey, cacheGroup) {
  if (typeof cacheKey !== "string" || !cacheKey) return null;
  const cache = prefixCacheFor(cacheGroup);
  const hit = cache.get(cacheKey);
  if (!hit) return null;
  cache.delete(cacheKey);
  cache.set(cacheKey, hit);
  return hit;
}

function setCachedPrefixStrides(cacheKey, strides, cacheGroup) {
  if (typeof cacheKey !== "string" || !cacheKey || !strides.length) return;
  const cache = prefixCacheFor(cacheGroup);
  cache.delete(cacheKey);
  cache.set(cacheKey, strides);
  while (cache.size > PREFIX_CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

const imageInput = part => {
  const image = part?.inlineData ?? part?.inline_data;
  return typeof image?.data === "string" && Boolean(image.data);
};

export const isAntigravityUserInput = item => item?.role === "user" && Array.isArray(item.parts) && item.parts.length
  && item.parts.every(part => part && Object.keys(part).length === 1 && (typeof part.text === "string" || imageInput(part)))
  && item.parts.some(part => typeof part.text === "string" ? part.text.trim() : imageInput(part));

function isPlainTextModelPart(part) {
  let hasText = false;
  for (const key in part) {
    if (!Object.hasOwn(part, key)) continue;
    if (key === "text") hasText = true;
    else if (key !== "thought") return false;
  }
  return hasText && typeof part.text === "string";
}

function serializedHistoryItem(item) {
  if (item?.role !== "model" || !Array.isArray(item.parts)) {
    return canonical(item) ?? "null";
  }
  const parts = [];
  for (const part of item.parts) {
    if (!part || typeof part !== "object") {
      parts.push(part);
      continue;
    }
    let payload = part;
    const hasSig = Object.hasOwn(part, "thoughtSignature") || Object.hasOwn(part, "thought_signature");
    if (hasSig) {
      const { thoughtSignature, thought_signature, ...rest } = part;
      if (!Object.keys(rest).length && (thoughtSignature || thought_signature)) continue;
      payload = rest;
    }
    if (isPlainTextModelPart(payload)) {
      if (!payload.text) continue;
      const previous = parts.at(-1);
      const thought = payload.thought === true;
      if (previous && isPlainTextModelPart(previous) && Boolean(previous.thought) === thought) {
        previous.text += payload.text;
      } else {
        parts.push({ text: payload.text, ...(thought ? { thought } : {}) });
      }
    } else {
      parts.push(payload);
    }
  }
  return canonical({ ...item, parts });
}

export function appendHistoryDigest(digest, item) {
  digest.update(serializedHistoryItem(item)).update("\0");
}

// Single-request immutable prefix digest tape with optional bounded cross-turn
// stride checkpoint reuse. Memoizes per-item canonical JSON and periodic
// SHA-256 Hash checkpoints so repeated prefix queries within and across
// append-only continuation turns run without re-canonicalizing unchanged prefixes.
export function createHistoryDigestTape(contents, { cacheKey, cacheGroup = "canonical" } = {}) {
  const serialized = new Array(contents.length);
  const checkpoints = [createHash("sha256")]; // checkpoints[k] is SHA-256 after k * TAPE_STRIDE items
  const cachedStrides = getCachedPrefixStrides(cacheKey, cacheGroup);
  const nextStrides = [];
  let prefixMatched = Boolean(cachedStrides?.length);
  let reusedStrides = 0;
  let hashed = 0, serializedBytes = 0;
  let running = createHash("sha256");

  function itemCanonical(index) {
    let text = serialized[index];
    if (text === undefined) {
      text = serializedHistoryItem(contents[index]);
      // Bound retained strings even when the history includes large inline images.
      const bytes = text.length * 2;
      if (serializedBytes + bytes <= TAPE_SERIALIZED_MAX_BYTES) {
        serialized[index] = text;
        serializedBytes += bytes;
      }
    }
    return text;
  }

  function advanceTo(target) {
    while (prefixMatched && hashed % TAPE_STRIDE === 0 && hashed + TAPE_STRIDE <= target) {
      const slot = hashed / TAPE_STRIDE;
      if (slot >= cachedStrides.length) {
        prefixMatched = false;
        break;
      }
      const rawDigest = strideRawDigest(contents, hashed, hashed + TAPE_STRIDE);
      if (rawDigest && rawDigest === cachedStrides[slot].rawDigest) {
        const checkpoint = cachedStrides[slot].checkpoint.copy();
        checkpoints.push(checkpoint);
        running = checkpoint.copy();
        hashed += TAPE_STRIDE;
        reusedStrides++;
        if (nextStrides.length === slot && nextStrides.length < PREFIX_CACHE_MAX_STRIDES) {
          nextStrides.push(cachedStrides[slot]);
        }
      } else {
        prefixMatched = false;
        break;
      }
    }
    while (hashed < target) {
      running.update(itemCanonical(hashed)).update("\0");
      hashed++;
      if (hashed % TAPE_STRIDE === 0) {
        const checkpoint = running.copy();
        checkpoints.push(checkpoint);
        prefixMatched = false;
        const slot = (hashed / TAPE_STRIDE) - 1;
        if (cacheKey && nextStrides.length === slot && nextStrides.length < PREFIX_CACHE_MAX_STRIDES) {
          const rawDigest = strideRawDigest(contents, hashed - TAPE_STRIDE, hashed);
          if (rawDigest) nextStrides.push({ rawDigest, checkpoint: checkpoint.copy() });
        }
      }
    }
    if (cacheKey && nextStrides.length && (!prefixMatched || nextStrides.length > (cachedStrides?.length || 0))) {
      setCachedPrefixStrides(cacheKey, nextStrides, cacheGroup);
    }
  }

  function prefixHash(length) {
    if (length === 0) return createHash("sha256");
    if (length >= hashed) {
      advanceTo(length);
      return running.copy();
    }
    const slot = Math.floor(length / TAPE_STRIDE);
    const hash = checkpoints[slot].copy();
    for (let i = slot * TAPE_STRIDE; i < length; i++) {
      hash.update(itemCanonical(i)).update("\0");
    }
    return hash;
  }

  function digests(lengths) {
    const sorted = [...new Set(lengths)]
      .filter(length => length >= 0 && length <= contents.length)
      .sort((a, b) => a - b);
    const result = new Map();
    if (!sorted.length) return result;
    const maxNeeded = sorted.at(-1);
    if (hashed < maxNeeded) {
      // Single forward pass populates checkpoints and records exact requested lengths.
      let cursor = 0;
      while (cursor < sorted.length && sorted[cursor] <= hashed) {
        result.set(sorted[cursor], prefixHash(sorted[cursor]).digest("hex"));
        cursor++;
      }
      for (; cursor < sorted.length; cursor++) {
        advanceTo(sorted[cursor]);
        result.set(sorted[cursor], running.copy().digest("hex"));
      }
      return result;
    }
    // All requested lengths are already covered by checkpoints: walk incrementally
    // from the nearest checkpoint before the first requested length.
    let position = Math.floor(sorted[0] / TAPE_STRIDE) * TAPE_STRIDE;
    let hash = checkpoints[position / TAPE_STRIDE].copy();
    for (const length of sorted) {
      const nearestSlot = Math.floor(length / TAPE_STRIDE);
      const nearestPosition = nearestSlot * TAPE_STRIDE;
      if (nearestPosition > position) {
        position = nearestPosition;
        hash = checkpoints[nearestSlot].copy();
      }
      while (position < length) {
        hash.update(itemCanonical(position++)).update("\0");
      }
      result.set(length, hash.copy().digest("hex"));
    }
    return result;
  }

  function digestAt(length = contents.length) {
    return prefixHash(length).digest("hex");
  }

  function sliceDigest(from, to) {
    const hash = createHash("sha256");
    for (let i = from; i < to; i++) {
      hash.update(itemCanonical(i)).update("\0");
    }
    return hash.digest("hex");
  }

  function recoveryDigests(lengths) {
    const sorted = [...new Set(lengths)]
      .filter(length => length >= 0 && length <= contents.length)
      .sort((a, b) => a - b);
    const result = new Map();
    if (!sorted.length) return result;
    const maxLen = sorted.at(-1);
    // Find first item modified by recoveryHistoryItem; reuse canonical prefix up to there!
    let firstDiff = maxLen;
    const projected = new Map();
    for (let i = 0; i < maxLen; i++) {
      const orig = contents[i];
      const next = recoveryHistoryItem(orig);
      if (next !== orig) {
        if (firstDiff === maxLen) firstDiff = i;
        projected.set(i, next);
      }
    }
    if (firstDiff === maxLen) return digests(sorted);
    let cursor = 0;
    while (cursor < sorted.length && sorted[cursor] <= firstDiff) {
      result.set(sorted[cursor], digestAt(sorted[cursor]));
      cursor++;
    }
    let position = firstDiff;
    const hash = prefixHash(firstDiff);
    for (; cursor < sorted.length; cursor++) {
      const length = sorted[cursor];
      while (position < length) {
        const modified = projected.get(position);
        if (modified !== undefined) appendHistoryDigest(hash, modified);
        else hash.update(itemCanonical(position)).update("\0");
        position++;
      }
      result.set(length, hash.copy().digest("hex"));
    }
    return result;
  }

  function digestWithReplacedLast(length, replacement) {
    if (length <= 0 || length > contents.length) return null;
    const hash = prefixHash(length - 1);
    appendHistoryDigest(hash, replacement);
    return hash.digest("hex");
  }

  function sliceDigestWithReplacedLast(from, to, replacement) {
    if (from < 0 || to <= from || to > contents.length) return null;
    const hash = createHash("sha256");
    for (let i = from; i < to - 1; i++) {
      hash.update(itemCanonical(i)).update("\0");
    }
    appendHistoryDigest(hash, replacement);
    return hash.digest("hex");
  }

  return {
    contents,
    length: contents.length,
    get reusedStrides() { return reusedStrides; },
    itemCanonical,
    digests,
    digestAt,
    digestWithReplacedLast,
    sliceDigest,
    sliceDigestWithReplacedLast,
    recoveryDigests,
  };
}

export function historyDigestTape(history) {
  const tape = history?.[DIGEST_TAPE];
  return tape && tape.contents === history.contents && tape.length === history.contents.length ? tape : null;
}

// 1.5.7's digest is still used to read old checkpoint and batch positions.
export function historyDigests(contents, lengths, project = item => item) {
  const digest = createHash("sha256");
  const result = new Map();
  let position = 0;
  for (const length of [...new Set(lengths)].filter(length => length <= contents.length).sort((a, b) => a - b)) {
    while (position < length) {
      appendHistoryDigest(digest, project(contents[position++]));
    }
    result.set(length, digest.copy().digest("hex"));
  }
  return result;
}

export function antigravityHistoryDigests(contents, lengths) {
  return historyDigests(contents, lengths);
}

export const historyDigest = (contents, length = contents.length) =>
  antigravityHistoryDigests(contents, [length]).get(length);

export const nativeHistoryDigest = (contents, length = contents.length) =>
  createHash("sha256").update(canonical(contents.slice(0, length))).digest("hex");

export function prepareAntigravityCopilotHistory(raw, projected = copilotGatewayHistory(raw), options) {
  const tape = createHistoryDigestTape(projected.contents, options);
  const result = { ...projected, digest: tape.digestAt(projected.contents.length) };
  Object.defineProperty(result, DIGEST_TAPE, { value: tape, enumerable: false });
  return result;
}

const itemDigest = item => historyDigest([item]);

export function readCheckpointMarker(history) {
  let marker, changed = false;
  const contents = history.contents.map((item, position) => {
    if (item?.role !== "user" || !Array.isArray(item.parts)) return item;
    let replaced = false;
    const parts = item.parts.map(part => {
      if (typeof part?.text !== "string" || !part.text.includes(CHECKPOINT_MARKER_START)) return part;
      const text = part.text.replace(checkpointMarker, (_full, id) => {
        if (position === history.contents.length - 1) marker = id;
        return "";
      });
      if (text === part.text) return part;
      changed = replaced = true;
      return { ...part, text };
    });
    return replaced ? { ...item, parts } : item;
  });
  if (!changed) return { marker, history };
  const tape = createHistoryDigestTape(contents);
  const next = { ...history, contents, digest: tape.digestAt(contents.length) };
  Object.defineProperty(next, DIGEST_TAPE, { value: tape, enumerable: false });
  return { marker, history: next };
}

export function nativeUserRequest(item) {
  if (!Array.isArray(item?.parts) || !item.parts.length) return null;
  let found = null;
  for (let index = 0; index < item.parts.length; index++) {
    const raw = item.parts[index]?.text;
    if (typeof raw !== "string") continue;
    const text = raw.trimStart();
    if (!text.startsWith("<USER_REQUEST>")) continue;
    if (found) return null;
    const close = text.lastIndexOf("</USER_REQUEST>");
    const message = close > 0 && text.slice("<USER_REQUEST>".length, close).trim();
    if (!message) return null;
    const afterMessage = text.slice(close + "</USER_REQUEST>".length);
    const metadata = afterMessage.trimStart();
    const end = metadata.indexOf("</ADDITIONAL_METADATA>");
    if (!metadata.startsWith("<ADDITIONAL_METADATA>") || end < 0) return null;
    const suffix = metadata.slice(end + "</ADDITIONAL_METADATA>".length);
    found = { index, message, metadata: metadata.slice("<ADDITIONAL_METADATA>".length, end).trim(), suffix };
  }
  return found;
}

const APPENDED_SYSTEM_MESSAGE_PREAMBLE = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";
const SYSTEM_MESSAGE_CLOSE = "</SYSTEM_MESSAGE>";

function isAppendedSystemMessageBlock(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trimEnd();
  if (!trimmed.startsWith(APPENDED_SYSTEM_MESSAGE_PREAMBLE) || !trimmed.endsWith(SYSTEM_MESSAGE_CLOSE)) return false;
  let cursor = 0;
  let blocks = 0;
  while (cursor < trimmed.length) {
    while (cursor < trimmed.length && /\s/.test(trimmed[cursor])) cursor++;
    if (!trimmed.startsWith(APPENDED_SYSTEM_MESSAGE_PREAMBLE, cursor)) return false;
    let open = cursor + APPENDED_SYSTEM_MESSAGE_PREAMBLE.length;
    while (open < trimmed.length && /\s/.test(trimmed[open])) open++;
    if (!trimmed.startsWith("<SYSTEM_MESSAGE>", open)) return false;
    const nextPreamble = trimmed.indexOf("\n" + APPENDED_SYSTEM_MESSAGE_PREAMBLE, open + "<SYSTEM_MESSAGE>".length);
    const segmentEnd = nextPreamble >= 0 ? nextPreamble : trimmed.length;
    if (!trimmed.slice(open, segmentEnd).trimEnd().endsWith(SYSTEM_MESSAGE_CLOSE)) return false;
    cursor = segmentEnd;
    blocks++;
  }
  return blocks > 0;
}

export function applySplitSystemMessage(item, spec) {
  if (!spec || item?.role !== "user" || !Array.isArray(item.parts)) return null;
  const { partIndex, field, prefixEnd, systemStart } = spec;
  if (!Number.isSafeInteger(partIndex) || partIndex < 0 || partIndex >= item.parts.length || typeof field !== "string" || !field) return null;
  const part = item.parts[partIndex];
  const fr = part?.functionResponse;
  const response = fr?.response;
  if (!response || typeof response !== "object" || Array.isArray(response) || !Object.hasOwn(response, field)) return null;
  const value = response[field];
  if (typeof value !== "string" || !Number.isSafeInteger(prefixEnd) || !Number.isSafeInteger(systemStart)
    || prefixEnd < 0 || prefixEnd > systemStart || systemStart >= value.length) return null;
  const systemMessage = value.slice(systemStart);
  if (!isAppendedSystemMessageBlock(systemMessage)) return null;
  const parts = item.parts.slice();
  parts[partIndex] = {
    ...part,
    functionResponse: {
      ...fr,
      response: { ...response, [field]: value.slice(0, prefixEnd) },
    },
  };
  return {
    strippedItem: { ...item, parts },
    systemMessage,
  };
}

export function appendedSystemMessageCandidates(item) {
  if (item?.role !== "user" || !Array.isArray(item.parts) || !item.parts.length) return [];
  if (!item.parts.every(part => part && typeof part === "object" && part.functionResponse && typeof part.functionResponse === "object")) return [];
  const results = [];
  for (let partIndex = item.parts.length - 1; partIndex >= 0; partIndex--) {
    const response = item.parts[partIndex].functionResponse.response;
    if (!response || typeof response !== "object" || Array.isArray(response)) continue;
    for (const field of Object.keys(response)) {
      const value = response[field];
      if (typeof value !== "string" || !value.includes(APPENDED_SYSTEM_MESSAGE_PREAMBLE)) continue;
      let searchFrom = 0;
      let matches = 0;
      while (searchFrom < value.length && matches < 8) {
        const preambleAt = value.indexOf(APPENDED_SYSTEM_MESSAGE_PREAMBLE, searchFrom);
        if (preambleAt <= 0) break;
        searchFrom = preambleAt + 1;
        if (value[preambleAt - 1] !== "\n") continue;
        if (!isAppendedSystemMessageBlock(value.slice(preambleAt))) continue;
        matches++;
        const prefixEnds = [];
        if (preambleAt >= 2 && value[preambleAt - 2] === "\n") prefixEnds.push(preambleAt - 2);
        prefixEnds.push(preambleAt - 1);
        if (preambleAt >= 3 && value[preambleAt - 2] === "\n" && value[preambleAt - 3] === "\n") prefixEnds.push(preambleAt - 3);
        for (const prefixEnd of prefixEnds) {
          const spec = { partIndex, field, prefixEnd, systemStart: preambleAt };
          const applied = applySplitSystemMessage(item, spec);
          if (applied) results.push({ spec, ...applied });
        }
      }
    }
  }
  return results;
}

export function recoveryHistoryItem(item) {
  if (!isAntigravityUserInput(item)) return item;
  const input = nativeUserRequest(item);
  // Antigravity can regenerate this display notice when a chat reopens.
  // Keep the user's request, their metadata and every other part in the proof.
  const notice = input?.suffix.trim();
  const open = "<USER_SETTINGS_CHANGE>", close = "</USER_SETTINGS_CHANGE>";
  if (!notice?.startsWith(open) || !notice.endsWith(close)
    || notice.indexOf(open, open.length) !== -1 || notice.indexOf(close) !== notice.length - close.length) return item;
  const part = item.parts[input.index];
  const parts = item.parts.slice();
  parts[input.index] = { ...part, text: part.text.slice(0, -input.suffix.length) };
  return { ...item, parts };
}

export const recoveryHistoryDigests = (contents, lengths, tape = null) =>
  tape ? tape.recoveryDigests(lengths) : historyDigests(contents, lengths, recoveryHistoryItem);

export function recoveryInputStart(contents, from, end) {
  // The App can split one user turn into the user's message and follow-up context.
  while (end > from && isAntigravityUserInput(contents[end - 1]) && !nativeUserRequest(contents[end])) end--;
  return end;
}

export function checkpointTail(contents, digest = historyDigest, tape = null) {
  const count = Math.min(3, contents.length);
  if (!count) return undefined;
  return { count, digest: tape ? tape.sliceDigest(contents.length - count, contents.length) : digest(contents.slice(-count)) };
}

export function durableRecoveryCut(contents, from, through, tape = null) {
  const before = Math.min(3, from);
  return {
    from,
    through,
    fingerprint: tape ? tape.digestAt(through) : historyDigest(contents, through),
    canonical: true,
    window: {
      before,
      digest: tape ? tape.sliceDigest(from - before, through + 1) : historyDigest(contents.slice(from - before, through + 1)),
      next: tape ? tape.sliceDigest(through, through + 1) : historyDigest(contents.slice(through, through + 1)),
    },
  };
}

export function locateRecoveryCut(contents, cut, window, tape = null) {
  const size = cut.through - cut.from;
  if (!window || size <= 0) return null;
  let match;
  for (let from = window.before; from <= cut.from && from + size < contents.length; from++) {
    const through = from + size;
    if (!isAntigravityUserInput(contents[through])) continue;
    const nextDigest = tape ? tape.sliceDigest(through, through + 1) : historyDigest(contents.slice(through, through + 1));
    if (window.next && nextDigest !== window.next) continue;
    const windowDigest = tape ? tape.sliceDigest(from - window.before, through + 1) : historyDigest(contents.slice(from - window.before, through + 1));
    if (windowDigest !== window.digest) continue;
    if (match) throw historyUnverified();
    match = {
      from,
      through,
      parallel: cut.parallel,
      ...(cut.splitSystemMessage ? { splitSystemMessage: cut.splitSystemMessage } : {}),
    };
  }
  return match ?? null;
}

export function nativeRecoveryMatches(request, record) {
  const { turn } = record.value;
  if (appendsAntigravityUserMessage(request, turn)) return true;
  if (record.state !== "recovery" || !turn?.tail || !isAntigravityUserInput(request.contents.at(-1))) return false;
  // An explicitly armed recovery may retain a uniquely verifiable suffix of
  // the original input. Use the native digest, including all signed parts.
  const { count, digest } = turn.tail;
  let matches = 0;
  for (let end = count; end < Math.min(turn.count, request.contents.length); end++) {
    if (nativeHistoryDigest(request.contents.slice(end - count, end)) === digest && ++matches > 1) return false;
  }
  return matches === 1;
}

export function verifiedReceiptTail(messages, boundary, results, previousResults) {
  let first = boundary, end = boundary + 1;
  while (messages[first - 1]?.role === "tool") first--;
  while (messages[end]?.role === "tool") end++;
  const receipts = [];
  for (let position = first; position < end; position++) {
    const call = messages[position].tool_call_id;
    const saved = previousResults.get(results.get(call)?.id);
    if (saved?.state !== "sent") return null;
    receipts.push(call);
  }
  return canonical([receipts.sort(), messages.slice(end)]);
}

export function compactedBoundary(contents, end, checkpoint, toolProof, tape = null) {
  const tail = checkpoint.tail;
  const matches = [];
  if (tail?.count > 0) {
    for (let at = tail.count; at <= end && at < checkpoint.checkpoint; at++) {
      const candidate = tape ? tape.sliceDigest(at - tail.count, at) : historyDigest(contents.slice(at - tail.count, at));
      if (candidate === tail.digest) matches.push(at);
      if (matches.length > 1) return undefined;
    }
    if (matches.length) return matches[0];
  }
  // Legacy checkpoints may lack the tail proof. A uniquely placed, explicitly
  // identified issued group can anchor its own partial result recovery.
  if (!toolProof) return undefined;
  for (let at = 0; at <= end; at++) {
    const item = contents[at];
    if (item?.role !== "model" || !Array.isArray(item.parts)) continue;
    const calls = item.parts.flatMap(part => part?.functionCall ? [part.functionCall] : []);
    if (calls.length && calls.every(call => typeof call.id === "string" && call.id) && matchDurableToolTurn(toolProof, calls)) matches.push(at);
    if (matches.length > 1) return undefined;
  }
  return matches[0];
}

export function recoverLegacyToolHistory(history, saved, inspectOnly, confirmsProjection, codeAssist) {
  const { contents } = history, last = contents.length - 1;
  const tape = historyDigestTape(history);
  const digestAt = len => tape ? tape.digestAt(len) : historyDigest(contents, len);
  const itemAt = i => tape ? tape.sliceDigest(i, i + 1) : itemDigest(contents[i]);
  if (!saved) {
    if (contents.length > maxLegacyMessages) return null;
    const anchor = inspectOnly ? null : (isAntigravityUserInput(contents[last]) ? itemAt(last) : null);
    if (!inspectOnly && !anchor) return null;
    const end = inspectOnly ? contents.length : last;
    const kept = omitLegacyAntigravityTools(contents, 0, end);
    if (!kept) return null;
    const migration = inspectOnly ? null : {
      anchor,
      digest: digestAt(end),
      prefix: Array.from({ length: end }, (_, i) => itemAt(i)),
    };
    if (migration && codeAssist && nativeUserRequest(contents[last])) {
      migration.recoveryAnchor = itemDigest(recoveryHistoryItem(contents[last]));
      migration.recoveryPrefix = recoveryHistoryDigests(contents, [end], tape).get(end);
    }
    return { history: prepareAntigravityCopilotHistory(kept), initial: true, migration };
  }

  const { prefix, anchor } = saved;
  const matchesAnchorAt = i => {
    const item = contents[i];
    if (!isAntigravityUserInput(item)) return false;
    return itemAt(i) === anchor
      || Boolean(codeAssist && saved.recoveryAnchor && itemDigest(recoveryHistoryItem(item)) === saved.recoveryAnchor);
  };
  let end = prefix.length, from = 0;
  // An exact prefix also distinguishes a later, deliberate repetition of the
  // recovery message. After compaction, accept only an unambiguous saved suffix.
  if (!matchesAnchorAt(end) || !(digestAt(end) === saved.digest
    || codeAssist && saved.recoveryPrefix && recoveryHistoryDigests(contents, [end], tape).get(end) === saved.recoveryPrefix)) {
    const anchors = [];
    for (let i = 0; i < contents.length; i++) if (matchesAnchorAt(i)) anchors.push(i);
    end = anchors.length === 1 ? anchors[0] : -1;
    from = end;
    for (let i = prefix.length - 1; i >= 0 && from > 0 && itemAt(from - 1) === prefix[i]; i--) from--;
    if (from > 0) {
      // Another entry point can omit tool IDs from the legacy prefix. Verify
      // the history that this migration actually retained, through its anchor.
      const projected = omitLegacyAntigravityTools(contents.slice(0, end + 1), 0, end);
      if (projected && confirmsProjection(prepareAntigravityCopilotHistory(projected))) from = 0;
    }
  }
  if (!inspectOnly && matchesAnchorAt(last) && (end === -1 || end === last)) throw replay();
  if (end < 0) return null;
  const kept = omitLegacyAntigravityTools(contents, from, end);
  return kept ? { history: prepareAntigravityCopilotHistory(kept) } : null;
}

export function appendsAntigravityUserMessage(request, previous) {
  if (!previous || !Array.isArray(request.contents)) return false;
  const contents = previous.native ? request.contents : copilotGatewayHistory(request.contents).contents;
  const digest = previous.native ? nativeHistoryDigest : historyDigest;
  return contents.length > previous.count && isAntigravityUserInput(contents.at(-1))
    && digest(contents, previous.count) === previous.digest;
}

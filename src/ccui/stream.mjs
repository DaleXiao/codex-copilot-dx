import { createHash } from "node:crypto";
import { CCUI_JSX_MAX_BYTES } from "./compiler.mjs";
import { CCUI_UI_BYTES } from "./ui.mjs";

const header = /^(?: {0,3})(`{3,}|~{3,})ccui ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})[ \t]*\r?$/;
const jsxHeader = /^(?: {0,3})(`{3,}|~{3,})ccui-jsx ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})[ \t]*\r?$/;
const legacyHeader = /^(?: {0,3})(`{3,}|~{3,})ccui[ \t]*\r?$/;
const fence = /^(?: {0,3})(`{3,}|~{3,})/;
const ccuiMarkerPattern = /[`~]{3}ccui(?:-jsx)?/;
const maxMarker = 96;
const legacyRecord = 2048;
const maxRecord = CCUI_UI_BYTES;
const dynamicRecord = value => value && typeof value === "object" && ["ui", "patch", "state"].some(key => Object.hasOwn(value, key));

function openingFence(line) {
  const match = fence.exec(line);
  if (!match) return null;
  const marker = match[1];
  // CommonMark: backtick code fence info strings cannot contain backticks.
  if (marker[0] === "`" && line.slice(match[0].length).includes("`")) return null;
  return marker;
}

function isClosingFence(line, opening) {
  if (!opening) return false;
  const match = fence.exec(line);
  if (!match) return false;
  const closing = match[1];
  return closing[0] === opening[0]
    && closing.length >= opening.length
    && /^[ \t]*\r?$/.test(line.slice(match[0].length));
}

function startPendingClose(line, opening) {
  const match = fence.exec(line);
  if (!match || match[1][0] !== opening[0]) return null;
  const count = match[1].length;
  const rest = line.slice(match[0].length);
  if (rest === "") return { mode: "fence", count };
  if (count < opening.length || !/^[ \t]*\r?$/.test(rest)) return null;
  return { mode: rest.endsWith("\r") ? "cr" : "space", count };
}

function advancePendingClose(state, part, fenceChar) {
  let i = 0;
  let { mode, count } = state;
  if (mode === "fence") {
    while (i < part.length && part[i] === fenceChar) { i++; count++; }
    if (i < part.length) mode = "space";
  }
  if (mode === "space") {
    while (i < part.length && (part[i] === " " || part[i] === "\t")) i++;
    if (i === part.length) return { mode: "space", count };
    if (part[i] === "\r" && i === part.length - 1) return { mode: "cr", count };
    return null;
  }
  if (mode === "cr") return part.length === 0 ? { mode: "cr", count } : null;
  return { mode, count };
}

let nextJsxFenceId = 0;

function createReader(claim, publish, warn) {
  let atStart = true;
  let prefix = "";
  let ordinaryFence = null;
  let pendingOpen = null;
  let pendingClose = null;
  let candidate = "";
  let candidateFence = null;
  let job = null;
  let jobMode = null;
  let ccuiFence = null;
  let jsxBuffer = "";
  let jsxBytes = 0;
  let jsxOversized = false;
  let jsxLastPublishedLen = 0;
  let jsxFenceId = 0;
  let record = "";
  let recordBytes = 0;
  let recordHighSurrogate = false;
  let oversized = false;
  let offset = 0;
  let highSurrogate = false;
  const hidden = [];

  function advance(text, hide = false) {
    if (!text) return;
    // Citation indices count characters. SSE chunks can split a surrogate pair.
    let size = text.length - (text.match(/[\ud800-\udbff][\udc00-\udfff]/g)?.length || 0);
    const first = text.charCodeAt(0), last = text.charCodeAt(text.length - 1);
    if (highSurrogate && first >= 0xdc00 && first <= 0xdfff) size--;
    highSurrogate = last >= 0xd800 && last <= 0xdbff;
    if (hide && size) {
      const previous = hidden.at(-1);
      if (previous?.end === offset) previous.end += size;
      else hidden.push({ start: offset, end: offset + size });
    }
    offset += size;
  }

  function parse(line) {
    try {
      const value = JSON.parse(line);
      return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch { return null; }
  }

  function addRecord(part, keep = false, limit = maxRecord) {
    if (oversized) return false;
    const first = part.charCodeAt(0), last = part.charCodeAt(part.length - 1);
    recordBytes += Buffer.byteLength(part) - (recordHighSurrogate && first >= 0xdc00 && first <= 0xdfff ? 2 : 0);
    recordHighSurrogate = last >= 0xd800 && last <= 0xdbff;
    if (recordBytes <= limit) { record += part;return true; }
    record = keep ? record + part : "";oversized = true;return false;
  }

  function resetRecord() {
    record = "";recordBytes = 0;recordHighSurrogate = false;oversized = false;
  }

  function resetJsx() {
    jsxBuffer = ""; jsxBytes = 0; jsxOversized = false; jsxLastPublishedLen = 0; jsxFenceId = 0; jobMode = null;
  }

  function finishJsxLine(newline) {
    if (!oversized && isClosingFence(record, ccuiFence)) {
      if (jsxOversized) warn?.(job, "oversized_record");
      else if (jsxBuffer.trim() !== "" && publish) publish(job, { jsx: jsxBuffer, jsxFinal: true, jsxFence: jsxFenceId });
      job = null; ccuiFence = null; resetJsx(); resetRecord();
      return;
    }
    if (oversized) {
      jsxOversized = true;
      jsxBuffer = "";
      jsxBytes = CCUI_JSX_MAX_BYTES + 1;
    } else if (!jsxOversized) {
      const chunk = record + newline;
      jsxBytes += recordBytes + Buffer.byteLength(newline);
      if (jsxBytes > CCUI_JSX_MAX_BYTES) {
        jsxOversized = true;
        jsxBuffer = "";
      } else {
        jsxBuffer += chunk;
        if (publish && jsxBuffer.trim() !== "" && (jsxBuffer.length - jsxLastPublishedLen >= 64 || (jsxLastPublishedLen === 0 && jsxBuffer.includes(">")))) {
          jsxLastPublishedLen = jsxBuffer.length;
          publish(job, { jsx: jsxBuffer, jsxFinal: false, jsxFence: jsxFenceId });
        }
      }
    }
    resetRecord();
  }

  function finishRecord() {
    if (oversized) {
      warn?.(job, "oversized_record");
    } else if (isClosingFence(record, ccuiFence)) {
      job = null;
      jobMode = null;
      ccuiFence = null;
    } else if (record.trim() !== "" && publish) {
      const value = parse(record);
      if (!value) warn?.(job, "invalid_json");
      else if (record.length > legacyRecord && !dynamicRecord(value)) warn?.(job, "oversized_record");
      else if (value.job !== undefined && value.job !== job) warn?.(job, "job_mismatch");
      else publish(job, value);
    }
    resetRecord();
  }

  function removedBefore(index, exclusiveEnd = false) {
    if (!Number.isSafeInteger(index) || index < 0 || index > offset) return null;
    let removed = 0;
    for (const { start, end } of hidden) {
      if (index < start || exclusiveEnd && index === start) break;
      if (index < end) return null;
      removed += end - start;
    }
    return removed;
  }

  return {
    get filtered() { return hidden.length > 0; },
    annotation(value) {
      if (value?.type === "file_citation") {
        const removed = removedBefore(value.index);
        return removed === null ? null : removed ? { ...value, index: value.index - removed } : value;
      }
      if (value?.type !== "url_citation" && value?.type !== "container_file_citation") return value;
      const { start_index: start, end_index: end } = value;
      const removed = removedBefore(start);
      // Do not relocate a citation that refers to text hidden with the CCUI protocol.
      if (removed === null || start > end || removedBefore(end, true) !== removed) return null;
      return removed ? { ...value, start_index: start - removed, end_index: end - removed } : value;
    },
    push(text, final = false) {
      let output = "";
      const emit = value => { advance(value); output += value; };
      const finishCandidate = (newline, complete = true) => {
        const raw = candidate + record + newline;
        const overflow = oversized, value = !overflow ? parse(record) : null;
        const id = overflow ? /^\s*\{\s*"job"\s*:\s*"([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})"/.exec(record)?.[1] : value?.job;
        const claimed = id && (overflow || record.length <= legacyRecord || dynamicRecord(value)) && claim(id);
        if (claimed) {
          job = id;
          ccuiFence = candidateFence;
          advance(raw, true);
          if (overflow) { if (complete) warn?.(job, "oversized_record"); }
          else publish?.(job, value);
        } else {
          emit(raw);
          if (complete) {
            ordinaryFence = isClosingFence(record, candidateFence) ? null : candidateFence;
          } else {
            ordinaryFence = candidateFence;
            pendingClose = startPendingClose(record, ordinaryFence);
          }
        }
        candidate = "";
        candidateFence = null;
        resetRecord();
        if (claimed && overflow && !complete) oversized = true;
      };
      const readLine = (line, newline, complete) => {
        const raw = line + newline;
        const jsxMatch = !ordinaryFence && complete && line.length <= maxMarker ? jsxHeader.exec(line) : null;
        if (jsxMatch && claim(jsxMatch[2])) {
          job = jsxMatch[2];
          jobMode = "jsx";
          ccuiFence = jsxMatch[1];
          jsxBuffer = ""; jsxBytes = 0; jsxOversized = false; jsxLastPublishedLen = 0; jsxFenceId = ++nextJsxFenceId;
          advance(raw, true);
          return;
        }
        const match = !ordinaryFence && complete && line.length <= maxMarker ? header.exec(line) : null;
        if (match && claim(match[2])) {
          job = match[2];
          jobMode = "json";
          ccuiFence = match[1];
          advance(raw, true);
          return;
        }
        const legacy = !ordinaryFence && newline && line.length <= maxMarker ? legacyHeader.exec(line) : null;
        if (legacy) {
          candidate = raw;
          candidateFence = legacy[1];
          return;
        }
        if (!ordinaryFence) {
          const open = fence.exec(line);
          ordinaryFence = openingFence(line);
          if (!complete && ordinaryFence) {
            pendingOpen = open[0].length === line.length ? "fence" : ordinaryFence[0] === "`" ? "info" : null;
          }
        } else if (complete) {
          if (isClosingFence(line, ordinaryFence)) ordinaryFence = null;
        } else {
          pendingClose = startPendingClose(line, ordinaryFence);
        }
        emit(raw);
      };
      for (let cursor = 0; cursor < text.length;) {
        const next = text.indexOf("\n", cursor);
        const end = next < 0 ? text.length : next;
        const part = text.slice(cursor, end);
        const newline = next >= 0 ? "\n" : "";
        const complete = Boolean(newline) || final;
        cursor = newline ? end + 1 : end;
        if (candidate) {
          const fits = addRecord(part, true);
          if (!complete && fits) continue;
          finishCandidate(newline, complete);
          atStart = Boolean(newline);
          continue;
        }
        if (job) {
          advance(part + newline, true);
          addRecord(part, false, jobMode === "jsx" ? CCUI_JSX_MAX_BYTES : maxRecord);
          if (complete) {
            if (jobMode === "jsx") finishJsxLine(newline);
            else finishRecord();
          }
          atStart = Boolean(newline);
          continue;
        }
        if (!atStart) {
          if (pendingOpen) {
            let idx = 0;
            if (pendingOpen === "fence") {
              while (idx < part.length && part[idx] === ordinaryFence[0]) idx++;
              if (idx > 0) ordinaryFence += part.slice(0, idx);
              if (idx < part.length) pendingOpen = ordinaryFence[0] === "`" ? "info" : null;
            }
            if (pendingOpen === "info" && part.slice(idx).includes("`")) {
              ordinaryFence = null;
              pendingOpen = null;
            }
            if (complete) pendingOpen = null;
          }
          if (pendingClose) {
            pendingClose = advancePendingClose(pendingClose, part, ordinaryFence[0]);
            if (complete && pendingClose) {
              if (pendingClose.count >= ordinaryFence.length) ordinaryFence = null;
              pendingClose = null;
            }
          }
          emit(part + newline);
          atStart = Boolean(newline);
          continue;
        }
        const line = prefix + part;
        if (!complete && line.length <= maxMarker && (/^ {0,3}$/.test(line) || /^ {0,3}[`~]/.test(line))) {
          prefix = line;
          continue;
        }
        prefix = "";
        atStart = Boolean(newline);
        readLine(line, newline, complete);
      }
      if (final) {
        if (pendingClose) {
          if (pendingClose.count >= ordinaryFence.length) ordinaryFence = null;
          pendingClose = null;
        }
        pendingOpen = null;
        if (prefix) {
          readLine(prefix, "", true);
          prefix = "";
          atStart = false;
        }
        if (candidate) finishCandidate("", true);
        if (job && (record || oversized)) {
          if (jobMode === "jsx") finishJsxLine("");
          else finishRecord();
        }
        if (job) {
          if (jobMode === "jsx") {
            if (jsxOversized) warn?.(job, "oversized_record");
            else if (jsxBuffer.trim() !== "" && publish) publish(job, { jsx: jsxBuffer, jsxFinal: false, jsxFence: jsxFenceId });
            resetJsx();
          }
          warn?.(job, "unclosed_fence");
          job = null;
          jobMode = null;
          ccuiFence = null;
        }
      }
      return output;
    },
  };
}

export function createCcuiProjection({ claim, patch, warn, finish }) {
  const readers = new Map();
  let mutated = false;
  const wrappedPatch = typeof patch === "function" ? (...args) => { mutated = true; return patch(...args); } : patch;
  const wrappedWarn = typeof warn === "function" ? (...args) => { mutated = true; return warn(...args); } : warn;
  const readerFor = ({ output_index, item_id, content_index = 0 }, create = true) => {
    const indexKey = Number.isSafeInteger(output_index) ? `index:${output_index}:${content_index}` : null;
    const idKey = item_id ? `id:${item_id}:${content_index}` : null;
    const key = indexKey ?? idKey ?? `index:0:${content_index}`;
    let state = readers.get(key) ?? readers.get(idKey);
    if (!state && create) {
      state = { reader: createReader(claim, wrappedPatch, wrappedWarn), hash: createHash("sha256"), received: 0, streamed: false, omittedAnnotations: null };
    }
    if (state) {
      readers.set(key, state);
      if (idKey) readers.set(idKey, state);
    }
    return state;
  };
  const receive = (state, text, final = false) => {
    state.hash.update(text, "utf16le");
    state.received += text.length;
    return state.reader.push(text, final);
  };
  const reconcile = (position, text, prepend) => {
    if (typeof text !== "string") return;
    const state = readerFor(position);
    // Done and terminal snapshots may repeat already-published rows or deliver
    // a suffix the source never streamed. Only feed a suffix we can verify.
    const matches = text.length >= state.received && (state.received === 0
      || createHash("sha256").update(text.slice(0, state.received), "utf16le").digest("hex") === state.hash.copy().digest("hex"));
    const delta = receive(state, matches ? text.slice(state.received) : "", true);
    if (state.streamed && delta) prepend?.({ type: "response.output_text.delta", ...position, delta, logprobs: [] });
  };
  const field = (object, key) => {
    const value = object[key];
    if (typeof value !== "string" || !ccuiMarkerPattern.test(value)) return object;
    const reader = createReader(claim);
    const text = reader.push(value, true);
    if (!reader.filtered) return object;
    return {
      ...object, [key]: text,
      ...(Array.isArray(object.annotations) ? { annotations: object.annotations.map(reader.annotation).filter(Boolean) } : {}),
      ...(Array.isArray(object.logprobs) ? { logprobs: [] } : {}),
    };
  };
  const item = (entry, outputIndex, final, prepend) => {
    if (entry?.type !== "message" || entry.role !== "assistant" || !Array.isArray(entry.content)) return entry;
    const content = entry.content.map((part, contentIndex) => {
      if (part?.type !== "output_text") return part;
      if (final) reconcile({ item_id: entry.id, output_index: outputIndex, content_index: contentIndex }, part.text, prepend);
      return field(part, "text");
    });
    return content.some((part, i) => part !== entry.content[i]) ? { ...entry, content } : entry;
  };
  const response = (value, final = false, prepend) => {
    if (!Array.isArray(value?.output)) return value;
    const output = value.output.map((entry, index) => item(entry, index, final, prepend));
    const envelope = field(value, "output_text");
    return output.some((entry, i) => entry !== value.output[i]) ? { ...envelope, output } : envelope;
  };
  return {
    get mutated() { return mutated; },
    response,
    finish,
    event(type, original, prepend) {
      const { item_id, output_index, content_index = 0 } = original;
      const position = { item_id, output_index, content_index };
      if (type === "response.output_text.delta" && typeof original.delta === "string") {
        const state = readerFor(position);
        state.streamed = true;
        const delta = receive(state, original.delta);
        return delta === original.delta ? original : { ...original, delta, ...(Array.isArray(original.logprobs) ? { logprobs: [] } : {}) };
      }
      if (type === "response.output_text.done") {
        reconcile(position, original.text, prepend);
        return field(original, "text");
      }
      if (type === "response.output_text.annotation.added") {
        const state = readerFor(position);
        const annotation = state.reader.annotation(original.annotation);
        const index = original.annotation_index;
        if (!annotation) {
          if (Number.isSafeInteger(index)) (state.omittedAnnotations ??= new Set()).add(index);
          return null;
        }
        let annotation_index = index;
        if (state.omittedAnnotations && Number.isSafeInteger(index)) {
          for (const omitted of state.omittedAnnotations) if (omitted < index) annotation_index--;
        }
        return annotation === original.annotation && annotation_index === index
          ? original : { ...original, annotation, annotation_index };
      }
      if (original.part?.type === "output_text") {
        if (type === "response.content_part.done") reconcile(position, original.part.text, prepend);
        const part = field(original.part, "text");
        return part === original.part ? original : { ...original, part };
      }
      if (original.item?.type === "message") {
        const next = item(original.item, output_index, type === "response.output_item.done", prepend);
        return next === original.item ? original : { ...original, item: next };
      }
      if (original.response) {
        const terminal = (type === "response.completed" && original.response.status === "completed"
          || type === "response.incomplete" && original.response.status === "incomplete") && Boolean(original.response.id);
        const next = response(original.response, terminal, prepend);
        return next === original.response ? original : { ...original, response: next };
      }
      return original;
    },
  };
}

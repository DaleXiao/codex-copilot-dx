import { hash, createHmac } from "node:crypto";
import { createPrivacyStream } from "./privacy-stream.mjs";
export { createPrivacyStream };
import { privacyFailure } from "./privacy-model.mjs";
import { validatePrivacyFindings } from "./privacy-detection.mjs";
export { validatePrivacyFindings };
import { markRequestObservation, markResponseTerminal } from "./stream-performance.mjs";

const TOKEN_START = "{{CCDX_", tokenPattern = /\{\{CCDX_[a-f0-9]{24}\}\}/g;
const wholeTokenPattern = /^\{\{CCDX_[a-f0-9]{24}\}\}$/;
const embeddedMedia = /^data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,\s]+)*;base64,[a-z0-9+/]+={0,2}$/i;
const SESSION_MAPPINGS = Symbol("privacy-session-mappings");
export const privacySessionMappings = session => [...(session?.[SESSION_MAPPINGS] || [])];

export async function restorePrivacyMappings(entries) {
  if (!Array.isArray(entries) || entries.length > 8192) throw privacyFailure("mapping_limit");
  const values = new Map();let bytes = 0;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !/^\{\{CCDX_[a-f0-9]{24}\}\}$/.test(entry[0]) || typeof entry[1] !== "string"
      || values.has(entry[0]) && values.get(entry[0]) !== entry[1]) throw privacyFailure("mapping_invalid");
    bytes += Buffer.byteLength(entry[1]);if (bytes > 4 * 1024 * 1024) throw privacyFailure("mapping_limit");values.set(...entry);
  }
  const session = await maskPrivacyRequest({ input: [] }, { protocol: "responses", find: async () => [], seedMappings: values });
  session.count = values.size;return session;
}
const tokenSecretPattern = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{25,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[A-Z0-9]{16}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,})\b/g;
const privateKeyPattern = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/g;
const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const exampleEmailPattern = /@(?:example\.(?:com|org|net)|[^@]*\.(?:test|invalid))$/i;
const SKIPPED_BLOCK_TYPES = new Set(["thinking", "redacted_thinking", "reasoning"]);
const TEXT_BLOCK_TYPES = new Set(["text", "input_text", "output_text"]);
const TOOL_USE_BLOCK_TYPES = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);
const secretField = /(?:["']?\b(?:password|passwd|api_key|apikey|access_token|refresh_token|client_secret|secret_key|auth_token|db_password)\b["']?\s*(?::|=(?![=>]))\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|`((?:\\.|[^`\\])*)`|(?!["'])([^\s,;\r\n}\]]+))/gdi;
const personalKinds = new Set(["email", "phone", "account", "payment_card", "private_address", "private_date", "private_person"]);
const secretKeyPattern = /^(?:password|passwd|api_key|apikey|access_token|refresh_token|client_secret|secret_key|auth_token|db_password|credential|secret|token)$/i;
const kept = new Set(["model", "id", "type", "role", "name", "namespace", "server_label", "server_name", "call_id", "tool_use_id", "item_id", "signature", "encrypted_content", "thought_signature", "thoughtSignature", "data", "url", "file_id", "previous_response_id", "prompt_cache_key", "media_type", "mime_type", "stop_reason", "finish_reason", "status", "object", "event"]);
function parseToolArguments(text) {
  return JSON.parse(text, (_key, value, context) => typeof value === "number" && String(value) !== context.source
    ? JSON.rawJSON(context.source) : value);
}
// Integers under 16 digits and ordinary short decimals round-trip as JSON text.
// Preserve longer values and cases where JSON.stringify changes their spelling.
const possibleLossyNumber = /(?:\d{16}|(?=\d+\.\d)(?=(?:\d|\.){17})\d+\.\d+|\d+\.\d*0(?=[,\]}\s]|$)|\b0\.0{6,}[1-9]|\d[eE][+-]?\d|-0(?=[,\]}\s]|$))/;
function overlayToolStrings(target, source) {
  if (typeof source === "string") return source;
  if (!source || typeof source !== "object") return target;
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") target[key] = value;
    else if (value && typeof value === "object") overlayToolStrings(target[key], value);
  }
  return target;
}
function leaves(value, add, inArguments = false) {
  if (typeof value === "string") return;
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) typeof value[i] === "string" ? add(value, i, value[i]) : leaves(value[i], add, inArguments);return; }
  if (!value || typeof value !== "object") return;
  if (!inArguments && (value.encrypted_content || SKIPPED_BLOCK_TYPES.has(value.type))) return;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (!inArguments && kept.has(key)) continue;
    const item = value[key];
    if (typeof item === "string") add(value, key, item);
    else leaves(item, add, inArguments);
  }
}
function requestTexts(body, protocol) {
  const items = [], nested = [];
  const add = (parent, key, text) => {
    if (text && !(text.startsWith("data:") && embeddedMedia.test(text)))
      items.push({ parent, key, text, secret: typeof key === "string" && secretKeyPattern.test(key) });
  };
  const text = (parent, key) => {
    const val = parent?.[key];
    if (typeof val === "string") add(parent, key, val);
    else if (Array.isArray(val)) for (let i = 0; i < val.length; i++) {
      const block = val[i];
      if (!block) continue;
      if (TEXT_BLOCK_TYPES.has(block.type)) add(block, "text", block.text);
      else if (block.type === "document") {
        if (typeof block.title === "string") add(block, "title", block.title);
        if (typeof block.context === "string") add(block, "context", block.context);
        if (block.source?.type === "text" && typeof block.source.data === "string") add(block.source, "data", block.source.data);
        else if (block.source?.type === "content") text(block.source, "content");
      }
    }
  };
  const args = (parent, key) => {
    if (typeof parent[key] === "string") {
      try { const value = JSON.parse(parent[key]);leaves(value, add, true);nested.push({ parent, key, value }); }
      catch { throw privacyFailure("arguments_invalid"); }
    } else leaves(parent[key], add, true);
  };
  const descriptions = value => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) descriptions(value[i]);
      return;
    }
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const item = value[key];
      if (key === "description" && typeof item === "string") add(value, key, item);
      else if (item && typeof item === "object") descriptions(item);
    }
  };
  descriptions(body.tools);
  if (protocol === "gemini") {
    const request = body.request || {};
    descriptions(request.tools);
    for (const part of request.systemInstruction?.parts || []) if (typeof part?.text === "string") add(part, "text", part.text);
    for (const content of request.contents || []) for (const part of content.parts || []) {
      if (part?.thoughtSignature || part?.thought_signature || part?.thought) continue;
      if (typeof part?.text === "string") add(part, "text", part.text);
      if (part?.functionCall?.args) leaves(part.functionCall.args, add, true);
      if (part?.functionResponse?.response) leaves(part.functionResponse.response, add, true);
    }
  } else if (protocol === "messages" || protocol === "chat") {
    text(body, "system");
    for (const message of body.messages || []) {
      text(message, "content");
      for (const call of message.tool_calls || []) if (call?.function?.arguments) args(call.function, "arguments");
      if (Array.isArray(message.content)) for (const block of message.content) {
        if (TOOL_USE_BLOCK_TYPES.has(block?.type)) args(block, "input");
        if (block?.type === "tool_result" || typeof block?.type === "string" && block.type.endsWith("_tool_result")) text(block, "content");
      }
    }
  } else {
    text(body, "instructions");
    if (typeof body.input === "string") add(body, "input", body.input);
    else for (const item of body.input || []) {
      if (item.type === "additional_tools" || item.type === "tool_search_output") descriptions(item.tools);
      else if (item.type === "mcp_list_tools" && Array.isArray(item.tools)) {
        for (const tool of item.tools) if (typeof tool?.description === "string") add(tool, "description", tool.description);
      }
      else if (item.type === "function_call") args(item, "arguments");
      else if (item.type === "mcp_call") {
        if (typeof item.arguments === "string" && item.arguments) args(item, "arguments");
        else if (item.arguments && typeof item.arguments === "object") leaves(item.arguments, add, true);
        if (typeof item.output === "string" || Array.isArray(item.output)) text(item, "output");
        else if (item.output && typeof item.output === "object") leaves(item.output, add, true);
        if (typeof item.error === "string") add(item, "error", item.error);
      }
      else if (item.type === "shell_call" || item.type === "local_shell_call") {
        if (item.action && typeof item.action === "object") leaves(item.action, add, false);
      }
      else if (item.type === "shell_call_output" || item.type === "local_shell_call_output") {
        if (typeof item.output === "string") add(item, "output", item.output);
        else if (item.output && typeof item.output === "object") leaves(item.output, add, false);
      }
      else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") text(item, "output");
      else if (item.type === "custom_tool_call") text(item, "input");
      else text(item, "content");
    }
  }
  if (protocol === "search") leaves(body.commands, add);
  return { items, nested };
}
function ruleSpans(text, personal) {
  const spans = [];
  let match;
  if (text.length >= 19) {
    tokenSecretPattern.lastIndex = 0;
    while ((match = tokenSecretPattern.exec(text))) spans.push({ start: match.index, end: match.index + match[0].length, kind: "secret" });
  }
  if (text.includes("PRIVATE KEY")) {
    privateKeyPattern.lastIndex = 0;
    while ((match = privateKeyPattern.exec(text))) spans.push({ start: match.index, end: match.index + match[0].length, kind: "secret" });
  }
  if (text.length >= 8 && (text.includes(":") || text.includes("="))) {
    secretField.lastIndex = 0;
    while ((match = secretField.exec(text))) {
      const raw = match.indices[1] || match.indices[2] || match.indices[3] || match.indices[4];
      if (raw[0] === raw[1]) continue;
      let [start, end] = raw;
      if (match.indices[4]) {
      // Trim trailing unmatched closing parentheses from call wrappers like fn(password=secret).
      let depth = 0;
      for (let i = start; i < end; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")") depth--;
      }
      while (depth < 0 && end > start && text[end - 1] === ")") { end--;depth++; }
      if (end === start) continue;
      const expression = text.slice(start, end);
      // An empty unquoted value followed by another assignment belongs to the
      // next field. Restart there so its own secret field is still checked.
      if (/\s/.test(text[start - 1] || "") && /^[A-Za-z_][\w.-]*=(?=\S)/.test(expression)) {
        secretField.lastIndex = start;continue;
      }
      if (hasSourceCallExpression(text, match.index, [start, end])) continue;
    }
    spans.push({ start, end, kind: "secret" });
    }
  }
  if (personal && text.includes("@")) {
    emailPattern.lastIndex = 0;
    while ((match = emailPattern.exec(text))) {
      if (!exampleEmailPattern.test(match[0])) spans.push({ start: match.index, end: match.index + match[0].length, kind: "email" });
    }
  }
  return spans;
}

function hasSourceCallExpression(text, field, [start, end]) {
  const expression = text.slice(start, end);
  const isCall = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\([\w$.()]*\)$/.test(expression)
    && /[;,)]/.test(text[end] || "");
  const isLiteral = /^(?:null|undefined|true|false)$/.test(expression);
  if (!isCall && !isLiteral) return false;
  const prefix = text.slice(Math.max(0, field - 200), field);
  const linePrefix = prefix.slice(prefix.lastIndexOf("\n") + 1);
  return /^\s*(?:export\s+)?(?:const|let|var)\s+$/.test(linePrefix);
}
export function createPrivacyRuleCache({ maxBytes = 1024 * 1024, maxEntries = 2048 } = {}) {
  const entries = new Map();let bytes = 0, hits = 0, scans = 0;
  return {
    find(text, personal, digest) {
      if (text.length < 256) { scans++;return ruleSpans(text, personal); }
      const key = `${personal ? 1 : 0}:` + (digest ?? hash("sha256", text, "hex"));
      const entry = entries.get(key);
      if (entry !== undefined) {
        entries.delete(key);entries.set(key, entry);hits++;
        return entry.spans.length ? entry.spans.map(span => ({ ...span })) : [];
      }
      scans++;const spans = ruleSpans(text, personal), cost = spans.length ? Buffer.byteLength(JSON.stringify(spans)) + 128 : 130;
      if (cost <= maxBytes) {
        entries.set(key, { spans: spans.length ? spans.map(span => ({ ...span })) : [], cost });bytes += cost;
        while (entries.size > maxEntries || bytes > maxBytes) { const oldest = entries.keys().next().value;bytes -= entries.get(oldest).cost;entries.delete(oldest); }
      }
      return spans;
    },
    clear() { entries.clear();bytes = 0; },
    stats: () => ({ entries: entries.size, bytes, hits, scans, max_bytes: maxBytes }),
  };
}
function modelSpanFits(text, start, end, label) {
  const value = text.slice(start, end);
  if (label === "common_secret" && text[end] === "("
    && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(value)) return false;
  if (label === "common_secret" && /^\d+$/.test(value)) {
    return /(?:\b(?:api_key|apikey|access_token|refresh_token|client_secret|secret_key|auth_token|db_password|password|passwd|passcode|secret|token|pin)|密钥|密码|令牌|口令)["'`]?[\s:=：]*(?:(?:is|was|是|为|為)\s*)?["'`]?$/i.test(text.slice(Math.max(0, start - 96), start));
  }
  if (label === "private_person" && /^[A-Za-z_$][\w$]*$/.test(value)
    && /\b(?:function|class|const|let|var)\s+$/.test(text.slice(Math.max(0, start - 32), start))) return false;
  return true;
}
// JSON.rawJSON values are immutable and may hold exact tool numbers.
function cloneExactJSON(value) {
  if (!value || typeof value !== "object" || JSON.isRawJSON(value)) return value;
  if (Array.isArray(value)) return value.map(cloneExactJSON);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneExactJSON(item)]));
}

// Convert UTF-8 byte offsets from a JS-encoded UTF-8 buffer into UTF-16 code unit
// indices in linear time without allocating intermediate decoded strings.
function utf8ByteToUtf16Offset(bytes, fromByte, fromUtf16, targetByte) {
  let units = fromUtf16;
  for (let i = fromByte; i < targetByte; i++) {
    const b = bytes[i];
    if (b < 0x80) units += 1;
    else if ((b & 0xC0) !== 0x80) units += b >= 0xF0 ? 2 : 1;
  }
  return units;
}

function clonePrivacyRequest(body, protocol) {
  if (protocol === "gemini") return cloneExactJSON(body);
  try { return structuredClone(body); }
  catch (error) {
    if (protocol !== "chat" || error.name !== "DataCloneError") throw error;
    // Gemini tool schemas can retain exact numeric literals in a Chat request.
    return cloneExactJSON(body);
  }
}
export async function maskPrivacyRequest(body, { protocol, client = "api", personal = false, secret, find, signal, onPlan, onTiming, rules = ruleSpans, seedMappings }) {
  const started=onTiming&&performance.now();
  const { items } = requestTexts(body, protocol), texts = items.map(item => item.text);
  let copy=body, target;
  const bytes=texts.reduce((n,text)=>n+Buffer.byteLength(text),0);
  if (items.length > 8192 || bytes > 8 * 1024 * 1024) throw privacyFailure("request_too_large");
  const measure=onTiming&&bytes>=512*1024;
  const scanEnd=measure&&performance.now();
  const found=texts.length?await find(texts,{signal,onPlan}):[];
  const detectionEnd=measure&&performance.now(),values=new Map(seedMappings),kinds={},total={count:0,bytes:0};
  let tokenCache;
  if (!Array.isArray(found) || found.length !== texts.length) throw privacyFailure("engine_invalid");
  for (let i = 0; i < items.length; i++) {
    const item = items[i], spans = rules(item.text, personal);
    if (item.secret) spans.push({ start: 0, end: item.text.length, kind: "secret" });
    const modelSpans = found[i];
    if (modelSpans && modelSpans.length) {
      const textBytes = Buffer.from(item.text);
      const isAscii = textBytes.length === item.text.length;
      let cursorByte = 0, cursorUtf16 = 0;
      for (const span of modelSpans) {
        if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start || span.end > textBytes.length || !Number.isFinite(span.score)) throw privacyFailure("engine_invalid");
        if (span.score < 0.8 || span.label !== "common_secret" && !(personal && personalKinds.has(span.label))) continue;
        let start, end;
        if (isAscii) {
          start = span.start;end = span.end;
        } else {
          if (span.start < cursorByte) { cursorByte = 0;cursorUtf16 = 0; }
          start = utf8ByteToUtf16Offset(textBytes, cursorByte, cursorUtf16, span.start);
          end = utf8ByteToUtf16Offset(textBytes, span.start, start, span.end);
          cursorByte = span.end;cursorUtf16 = end;
        }
        if (!modelSpanFits(item.text, start, end, span.label)) continue;
        spans.push({ start, end, kind: span.label === "common_secret" ? "secret" : span.label });
      }
    }
    if (!spans.length) continue;
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged = [];
    for (const span of spans) {
      const prev = merged.at(-1);
      if (prev && span.start < prev.end) {
        if (span.end > prev.end) prev.end = span.end;
        if (span.kind === "secret") prev.kind = "secret";
      } else merged.push({ ...span });
    }
    let end = 0, output = "";
    for (const span of merged) {
      const value = item.text.slice(span.start, span.end);
      if (!value || wholeTokenPattern.test(value)) continue;
      let token = (tokenCache ??= new Map()).get(value);
      if (token === undefined) {
        token = `{{CCDX_${createHmac("sha256", secret).update(client + "\0" + value).digest("hex").slice(0, 24)}}}`;
        tokenCache.set(value, token);
      }
      if (!values.has(token)) { total.bytes += Buffer.byteLength(value);if (values.size >= 8192 || total.bytes > 4 * 1024 * 1024) throw privacyFailure("mapping_limit");values.set(token, value); }
      output += item.text.slice(end, span.start) + token;end = span.end;total.count++;kinds[span.kind] = (kinds[span.kind] || 0) + 1;
    }
    if(end){
      if(!target){
        copy=clonePrivacyRequest(body,protocol);
        target=requestTexts(copy,protocol);
      }
      const field=target.items[i];
      field.parent[field.key]=output+item.text.slice(end);
    }
  }
  tokenCache?.clear();
  if(target)for(const item of target.nested){
    const ordinary = JSON.stringify(item.value), original = item.parent[item.key];
    item.parent[item.key] = ordinary !== original && possibleLossyNumber.test(original)
      ? JSON.stringify(overlayToolStrings(parseToolArguments(original), item.value)) : ordinary;
  }
  if(measure)onTiming({ scan_ms: Math.round(scanEnd-started), detection_ms: Math.round(detectionEnd-scanEnd),
    merge_ms: Math.round(performance.now()-detectionEnd) });
  const restoreText = (text, observe) => {
    if (!text.includes(TOKEN_START)) return text;
    let changed = false;
    const replaced = text.replace(tokenPattern, token => {
      const restored = values.get(token);
      observe?.(token, restored !== undefined);
      if (restored === undefined) return token;
      changed = true;
      return restored;
    });
    return changed ? replaced : text;
  };
  function setRestoredField(out, key, value) {
    if (key === "__proto__") Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true });
    else out[key] = value;
  }
  function restoreValue(value, inToolData, observe) {
    if (typeof value === "string") return restoreText(value, observe);
    if (Array.isArray(value)) {
      let out = null;
      for (let i = 0; i < value.length; i++) {
        const item = value[i], next = restoreValue(item, inToolData, observe);
        if (next !== item && !out) out = value.slice(0, i);
        if (out) out.push(next);
      }
      return out || value;
    }
    if (!value || typeof value !== "object" || JSON.isRawJSON(value)) return value;
    if (!inToolData && (value.encrypted_content || SKIPPED_BLOCK_TYPES.has(value.type) || protocol === "gemini" && (value.thoughtSignature || value.thought_signature || value.thought))) return value;
    const keys = Object.keys(value);
    let out = null;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i], item = value[key];
      let next;
      if (!inToolData && kept.has(key)) next = item;
      else if (!inToolData && key === "arguments" && typeof item === "string" && item) next = restoreArguments(item, observe);
      else next = restoreValue(item, inToolData || key === "input" && TOOL_USE_BLOCK_TYPES.has(value.type) || value.type === "mcp_call" && (key === "arguments" || key === "output") || protocol === "gemini" && key === "args", observe);
      if (next !== item && !out) {
        out = {};
        for (let j = 0; j < i; j++) setRestoredField(out, keys[j], value[keys[j]]);
      }
      if (out) setRestoredField(out, key, next);
    }
    return out || value;
  }
  function restoreArguments(text, observe) {
    if (!text.includes(TOKEN_START) && !text.includes("\\u")) return text;
    try {
      const parsed = parseToolArguments(text), restored = restoreValue(parsed, true, observe);
      return restored === parsed ? text : JSON.stringify(restored);
    } catch { return restoreText(text, observe); }
  }
  return { body: total.count ? copy : body, count: total.count, kinds, restoreText,
    restoreValue: (value, observe) => restoreValue(value, false, observe), [SESSION_MAPPINGS]: values,
    restoreToolValue: (value, observe) => restoreValue(value, true, observe), release: () => values.clear() };
}

export function observePrivacyDelivery(session) {
  const restored = new Set(), unresolved = new Set();
  const observe = (token, matched) => {
    if (restored.has(token) || !matched && unresolved.has(token)) return;
    if (restored.size + unresolved.size >= 8192 && !unresolved.has(token)) return;
    if (matched) { unresolved.delete(token);restored.add(token); }
    else unresolved.add(token);
    markRequestObservation({ privacy_restored: restored.size, privacy_unresolved: unresolved.size });
  };
  return {
    ...session,
    restoreText: value => session.restoreText(value, observe),
    restoreValue: value => session.restoreValue(value, observe),
    restoreToolValue: value => session.restoreToolValue(value, observe),
    release() { restored.clear();unresolved.clear();session.release(); },
  };
}

export function protectPrivacyResponse(res, session, { onFailure, onComplete } = {}) {
  if (!session.count) return;
  session = observePrivacyDelivery(session);
  const write = res.write.bind(res), end = res.end.bind(res), writeHead = res.writeHead.bind(res), stream = createPrivacyStream(session);
  let mode = null, parts = [], size = 0, released = false;
  const release = () => {
    if (released) return;released = true;
    session.release();parts = [];
  };
  const detach = () => { res.write = write;res.end = end;res.writeHead = writeHead;release(); };
  const failed = error => {
    const details = error.privacyDiagnostic || { privacy_error: error.code || "ccdx_privacy_response_invalid" };
    markRequestObservation(details);markResponseTerminal("failed", { origin: "privacy" });
    try { onFailure?.(details); } catch { /* A diagnostic observer cannot replace the original failure. */ }
    detach();
  };
  res.writeHead = (code, ...args) => {
    const headers = args.find(value => value && typeof value === "object" && !Array.isArray(value));
    if (headers) { const copy = { ...headers };for (const key of Object.keys(copy)) if (key.toLowerCase() === "content-length") delete copy[key];args[args.indexOf(headers)] = copy; }
    res.removeHeader("Content-Length");mode = String(headers?.["Content-Type"] || headers?.["content-type"] || res.getHeader("Content-Type") || "").includes("text/event-stream") ? "stream" : "json";
    return writeHead(code, ...args);
  };
  res.write = (value, encoding, callback) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, typeof encoding === "string" ? encoding : undefined);
    const written = typeof encoding === "function" ? encoding : callback;
    if (mode === "stream") {
      let output;try { output = stream.push(bytes); } catch (error) { failed(error);throw error; }
      if (output) return write(output, written);
    } else {
      size += bytes.length;
      if (size > 16 * 1024 * 1024) {
        const error = privacyFailure("response_limit", "response");
        failed(error);throw error;
      }
      parts.push(bytes);
    }
    if (typeof written === "function") queueMicrotask(written);
    return true;
  };
  res.end = (value, encoding, callback) => {
    if (typeof value === "function") return res.end(undefined, value);
    if (value !== undefined && value !== null) res.write(value, typeof encoding === "string" ? encoding : undefined);
    let output;
    if (mode === "stream") { try { output = stream.finish(); }catch (error) { failed(error);throw error; } }
    else if (parts.length) { const text = Buffer.concat(parts).toString("utf8");try { output = JSON.stringify(session.restoreValue(possibleLossyNumber.test(text) ? parseToolArguments(text) : JSON.parse(text))); }catch { output = session.restoreText(text); }parts = []; }
    return end(output || undefined, typeof encoding === "function" ? encoding : callback);
  };
  res.once("finish", () => {
    if (!released && mode === "stream" && stream.completed() && res.statusCode >= 200 && res.statusCode < 300) {
      try { onComplete?.(); } catch { /* Diagnostic-only callback. */ }
    }
    release();
  });
  res.once("close", release);
}

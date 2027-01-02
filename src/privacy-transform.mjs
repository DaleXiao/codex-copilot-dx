import { hash, createHmac } from "node:crypto";
import { createPrivacyStream } from "./privacy-stream.mjs";
export { createPrivacyStream };
import { privacyFailure } from "./privacy-model.mjs";
import { PRIVACY_UTF16_SPANS } from "./privacy-detection.mjs";
import { markRequestObservation, markResponseTerminal } from "./stream-performance.mjs";

const TOKEN_START = "{{CCDX_";
const wholeTokenPattern = /^\{\{CCDX_[a-f0-9]{24}\}\}$/;
const lookalikeTokenPattern = /(?:[\{｛]{2}) ?[Cc][Cc][Dd0Oo][Xx][_\- ]([0-9A-Fa-fOoIilL|ZzSsGgTq]{24}) ?(?:[\}｝]{2})/g;
const OCR_PAYLOAD_MAP = Object.freeze({
  A: "a", B: "b", C: "c", D: "d", E: "e", F: "f",
  O: "0", o: "0",
  I: "1", i: "1", l: "1", L: "1", "|": "1",
  Z: "2", z: "2",
  S: "5", s: "5",
  G: "6", g: "6",
  T: "7",
  q: "9",
});
const HEX_CONFUSABLE = Object.freeze({
  0: "689cd",
  1: "7f",
  2: "7",
  3: "89e",
  4: "a",
  5: "68",
  6: "058be",
  7: "12",
  8: "03569b",
  9: "038a",
  a: "49de",
  b: "68d",
  c: "0e",
  d: "0ab",
  e: "36ac",
  f: "1",
});
const MAX_CONFUSABLE_HEX_DIFFS = 2;
function hasPossiblePlaceholder(text) {
  return text.indexOf("{{") !== -1 || text.indexOf("｛") !== -1;
}
function normalizeLookalikePayload(payload) {
  let out = "";
  for (let i = 0; i < payload.length; i++) {
    const ch = payload[i];
    const code = ch.charCodeAt(0);
    if ((code >= 48 && code <= 57) || (code >= 97 && code <= 102)) {
      out += ch;
      continue;
    }
    const mapped = OCR_PAYLOAD_MAP[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out.length === 24 ? out : null;
}
function findUniqueConfusableMatch(values, normalizedHex) {
  let bestDist = MAX_CONFUSABLE_HEX_DIFFS + 1;
  let bestKey = null;
  let bestVal;
  let tied = false;
  for (const [key, val] of values) {
    if (key.length !== 33) continue;
    let dist = 0;
    for (let i = 0; i < 24; i++) {
      const a = normalizedHex[i];
      const b = key[7 + i];
      if (a === b) continue;
      const conf = HEX_CONFUSABLE[a];
      if (!conf || conf.indexOf(b) === -1) {
        dist = MAX_CONFUSABLE_HEX_DIFFS + 1;
        break;
      }
      dist++;
      if (dist > MAX_CONFUSABLE_HEX_DIFFS || dist > bestDist) break;
    }
    if (dist > MAX_CONFUSABLE_HEX_DIFFS) continue;
    if (dist < bestDist) {
      bestDist = dist;
      bestKey = key;
      bestVal = val;
      tied = false;
    } else if (dist === bestDist) {
      tied = true;
    }
  }
  return bestKey && !tied ? { key: bestKey, value: bestVal } : null;
}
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
const pemMarkerSticky = /-----(BEGIN|END) ((?:[A-Z0-9-]{1,24} ){0,4}PRIVATE KEY(?: BLOCK)?|OpenVPN (?:Static key V1|tls-crypt-v2 (?:client|server) key))-----|---- (BEGIN|END) ((?:[A-Z0-9-]{1,24} ){0,4}PRIVATE KEY) ----/y;
const pemLinePrefix = /^[ \t]*(?:(?:#|\/\/|\/\*|\*|--|;|>|│|\|)[ \t]*)*["'`]?[ \t]*/;
const pemLineSuffix = /(?:[ \t]*(?:\\r)?(?:\\n)?["'`][ \t]*(?:[}\])+,;\\]|\*\/)*|[ \t]+(?:[+,;\\]|\*\/)|[ \t]*(?:\\r)?(?:\\n)|[ \t]*(?:[,;]|\*\/)|[ \t]+)[ \t]*$/;
const pemHeaderLine = /^(?:Proc-Type|DEK-Info|Comment|Subject|Version|Hash|Charset):/i;
const pemB64FullLine = /^[A-Za-z0-9+/]{40,}={0,2}$/;
const pemB64TailLine = /^[A-Za-z0-9+/]{4,76}={0,2}$/;
const openVpnHexLine = /^[0-9a-fA-F]{32}$/;
const openVpnHexTailLine = /^[0-9a-fA-F]{8,31}$/;
const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const exampleEmailPattern = /@(?:example\.(?:com|org|net)|[^@]*\.(?:test|invalid))$/i;
const SKIPPED_BLOCK_TYPES = new Set(["thinking", "redacted_thinking", "reasoning"]);
const TEXT_BLOCK_TYPES = new Set(["text", "input_text", "output_text"]);
const TOOL_USE_BLOCK_TYPES = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);
const secretFieldPrefilter = /pass|pwd|key|token|secret/i;
const secretField = /(?:\b(?:password|passwd|pwd|api_key|apikey|access_token|refresh_token|client_secret|secret_key|auth_token|db_password)\b["']?\s*(?::|=(?![=>]))\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|`((?:\\.|[^`\\])*)`|(?!["'])([^\s,;\r\n}\]]+))/gdi;
const pwdPathPattern = /^(?:\/|\.{1,2}(?:\/|\\|$)|~\/|[A-Za-z]:[\\/]|\\\\)/;
const pwdPlaceholderValues = new Set([
  "null", "undefined", "true", "false",
  "pass", "password", "passwd", "pwd", "secret",
  "placeholder", "changeme", "redacted", "none", "example", "sample", "dummy",
]);
const pwdUnquotedVarPattern = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)$/;
const pwdCallExprPattern = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\([\w$.()]*\)$/;
const authSchemePrefilter = /bearer|basic/i;
const authSchemePattern = /\b(Bearer|Basic)[ \t]+([A-Za-z0-9._~+/=-]{12,})(?=$|[\s"'`,;)\]}<>\\])/gi;
const authPlaceholderPrefix = /^(?:your[_-]|example[_-]|sample[_-]|dummy[_-]|placeholder[_-]|replace[_-]|insert[_-]|test[_-]|fake[_-]|mock[_-]|redacted|xxxx+|token[_-]?here|bearer[_-]?token|my[_-](?:api[_-]?)?token)/i;
const allAlphaWord = /^[A-Za-z]+$/;
const alphaWordPhrase = /^(?:[a-z]+|[A-Z]+|[A-Z][a-z]+)(?:[_-](?:[a-z]+|[A-Z]+|[A-Z][a-z]+))+$/;
const basicB64Pattern = /^[A-Za-z0-9+/_-]+={0,2}$/;
const URL_CREDENTIAL_PLACEHOLDERS = new Set([
  "pass", "password", "passwd", "pwd",
  "placeholder", "changeme", "change_me", "change-me",
  "redacted", "masked", "hidden", "example", "sample", "dummy", "none", "null", "undefined",
  "your_password", "your-password", "your_pass", "your-pass",
  "your_secret", "your-secret", "your_token", "your-token",
  "my_password", "my-password", "db_password", "db-password",
]);
const urlPlaceholderChars = /^[*xX._-]+$/;
const urlEnvVarPlaceholder = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%)$/;
const EMPTY_RULE_SPANS = Object.freeze([]);
const personalKinds = new Set(["email", "phone", "account", "payment_card", "private_address", "private_date", "private_person"]);
const secretKeyPattern = /^(?:password|passwd|api_key|apikey|access_token|refresh_token|client_secret|secret_key|auth_token|db_password|credential|secret|token)$/i;
const kept = new Set(["model", "id", "type", "role", "name", "namespace", "server_label", "server_name", "call_id", "tool_use_id", "item_id", "signature", "encrypted_content", "thought_signature", "thoughtSignature", "data", "url", "file_id", "previous_response_id", "prompt_cache_key", "media_type", "mime_type", "stop_reason", "finish_reason", "status", "object", "event"]);
const CURSOR_TOKEN_QUALIFIERS = new Set(["page", "pagination", "next", "prev", "previous", "cursor", "continuation", "sync", "resume"]);
const CREDENTIAL_QUALIFIERS = new Set([
  "access", "refresh", "auth", "authentication", "authorization", "authorisation",
  "api", "apikey", "session", "bearer", "secret", "private", "priv",
  "oauth", "jwt", "csrf", "xsrf", "login", "signin", "signing",
  "verify", "verification", "reset", "recovery", "invite",
  "password", "passwd", "pass", "passphrase", "key", "cookie",
  "credential", "credentials", "id",
]);
const CREDENTIAL_SUBSTRINGS = ["secret", "pass", "auth", "cookie", "cred", "key"];
const CLAUDE_CODE_BILLING_PREFIX = "x-anthropic-billing-header:";
const CLAUDE_CODE_ENTRYPOINTS = new Set([
  "unknown", "local_projects", "cli", "mcp", "sdk-cli", "sdk-ts", "sdk-py", "bench",
  "claude-vscode", "claude-code-github-action", "local-agent", "local_agent",
  "claude-desktop", "claude-desktop-3p", "remote", "remote_baku", "remote_cowork",
  "remote_trigger", "remote_cowork_trigger", "remote_desktop", "remote_mobile",
  "remote_projects", "claude_in_slack", "claude-in-slack", "claude-in-teams",
  "claude-security", "ssh-remote", "claude-coworker", "claude-coworker-terminal",
]);
const CLAUDE_CODE_TURN_ORIGINS = new Set([
  "human", "sdk", "scheduled", "task_notification", "auto_continuation",
  "peer", "host_synthetic", "system", "unknown",
]);
const CLAUDE_CODE_VERSION_RE = /^\d+\.\d+\.\d+(?:\.[0-9a-f]{3})?$/;
const CLAUDE_CODE_CCH_RE = /^[0-9a-f]{5}$/;
const CLAUDE_CODE_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const CLAUDE_CODE_COUNTER_RE = /^[0-9]{1,8}$/;
const CLAUDE_CODE_PREV_REQ_RE = /^req_(?:(?:vrtx|bdrk)_)?01[0-9A-Za-z]{20,24}$/;
const CLAUDE_CODE_PREV_MSG_RE = /^msg_(?:(?:vrtx|bdrk)_)?01[0-9A-Za-z]{20,24}$/;
const CLAUDE_CODE_PROJECT_RE = /^claude_proj_01[0-9A-Za-z]{20,24}$/;

function endsWithTokenInsensitive(text, end) {
  if (end < 5) return false;
  return (text.charCodeAt(end - 5) | 32) === 116 // t
    && (text.charCodeAt(end - 4) | 32) === 111 // o
    && (text.charCodeAt(end - 3) | 32) === 107 // k
    && (text.charCodeAt(end - 2) | 32) === 101 // e
    && (text.charCodeAt(end - 1) | 32) === 110; // n
}

function splitNameWords(name) {
  const words = [];
  let start = -1;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    if (isUpper || isLower || isDigit) {
      if (start === -1) {
        start = i;
      } else if (isUpper) {
        const prev = name.charCodeAt(i - 1);
        const prevLowerOrDigit = (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
        const nextLower = i + 1 < name.length && name.charCodeAt(i + 1) >= 97 && name.charCodeAt(i + 1) <= 122;
        if (prevLowerOrDigit || (prev >= 65 && prev <= 90 && nextLower)) {
          words.push(name.slice(start, i).toLowerCase());
          start = i;
        }
      }
    } else if (start !== -1) {
      words.push(name.slice(start, i).toLowerCase());
      start = -1;
    }
  }
  if (start !== -1) words.push(name.slice(start).toLowerCase());
  return words;
}

function hasCredentialQualifier(words, limit = words.length) {
  for (let i = 0; i < limit; i++) {
    const word = words[i];
    if (CREDENTIAL_QUALIFIERS.has(word)) return true;
    for (let j = 0; j < CREDENTIAL_SUBSTRINGS.length; j++) {
      if (word.includes(CREDENTIAL_SUBSTRINGS[j])) return true;
    }
  }
  return false;
}

function isCursorTokenWords(words) {
  if (words.length < 2 || words[words.length - 1] !== "token") return false;
  if (!CURSOR_TOKEN_QUALIFIERS.has(words[words.length - 2])) return false;
  return !hasCredentialQualifier(words, words.length - 1);
}

function isCursorIdentChar(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || ch === "_" || ch === "-";
}

export function isCursorTokenField(name) {
  if (typeof name !== "string" || name.length < 9 || !endsWithTokenInsensitive(name, name.length)) return false;
  return isCursorTokenWords(splitNameWords(name));
}

function isCursorTokenAt(text, start) {
  if (start < 10) return false;
  let i = start - 1;
  while (i >= 0 && (text[i] === " " || text[i] === "\t" || text[i] === '"' || text[i] === "'" || text[i] === "`")) i--;
  if (i < 0) return false;
  if (text[i] !== ":" && text[i] !== "=" && text[i] !== "：") return false;
  i--;
  while (i >= 0 && (text[i] === " " || text[i] === "\t" || text[i] === '"' || text[i] === "'" || text[i] === "`")) i--;
  const end = i + 1;
  if (!endsWithTokenInsensitive(text, end)) return false;
  let begin = end - 5;
  while (begin > 0 && isCursorIdentChar(text[begin - 1])) begin--;
  if (end - begin < 9) return false;
  if (!isCursorTokenWords(splitNameWords(text.slice(begin, end)))) return false;
  let pos = begin;
  for (let qualifiers = 0; qualifiers < 2 && pos > 0; qualifiers++) {
    const sep = text[pos - 1];
    if (sep !== " " && sep !== "\t" && sep !== "." && sep !== "/") break;
    while (pos > 0 && (text[pos - 1] === " " || text[pos - 1] === "\t")) pos--;
    if (pos > 0 && (text[pos - 1] === "." || text[pos - 1] === "/")) pos--;
    while (pos > 0 && (text[pos - 1] === " " || text[pos - 1] === "\t")) pos--;
    const qEnd = pos;
    while (pos > 0 && isCursorIdentChar(text[pos - 1])) pos--;
    if (pos === qEnd) break;
    if (hasCredentialQualifier(splitNameWords(text.slice(pos, qEnd)))) return false;
  }
  return true;
}

export function isStrictClaudeCodeBillingHeader(text) {
  if (typeof text !== "string" || text.length < CLAUDE_CODE_BILLING_PREFIX.length || text.length > 640) return false;
  if (text.includes("\n") || text.includes("\r")) return false;
  const trimmed = text.trim();
  if (!trimmed.toLowerCase().startsWith(CLAUDE_CODE_BILLING_PREFIX)) return false;
  const rest = trimmed.slice(CLAUDE_CODE_BILLING_PREFIX.length).trim();
  if (!rest) return false;
  const parts = rest.split(";");
  const seen = new Set();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    if (!part) {
      if (i === parts.length - 1) continue;
      return false;
    }
    const eq = part.indexOf("=");
    if (eq <= 0 || eq === part.length - 1) return false;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (/\s/.test(key) || /\s/.test(value) || seen.has(key)) return false;
    let valid = false;
    switch (key) {
      case "cc_version": valid = CLAUDE_CODE_VERSION_RE.test(value); break;
      case "cc_entrypoint": valid = CLAUDE_CODE_ENTRYPOINTS.has(value); break;
      case "cch": valid = CLAUDE_CODE_CCH_RE.test(value); break;
      case "cc_is_subagent": valid = value === "true"; break;
      case "cc_prompt_id": valid = CLAUDE_CODE_UUID_RE.test(value); break;
      case "cc_turn_origin": valid = CLAUDE_CODE_TURN_ORIGINS.has(value); break;
      case "cc_prompt_index":
      case "cc_turn_index":
      case "cc_prev_prompt_index":
      case "cc_prev_turn_index":
      case "cc_expect_cached": valid = CLAUDE_CODE_COUNTER_RE.test(value); break;
      case "cc_gateway": valid = value === "1" || value === "env"; break;
      case "cc_prev_req": valid = CLAUDE_CODE_PREV_REQ_RE.test(value); break;
      case "cc_prev_msg": valid = CLAUDE_CODE_PREV_MSG_RE.test(value); break;
      case "cc_project": valid = CLAUDE_CODE_PROJECT_RE.test(value); break;
      default: return false;
    }
    if (!valid) return false;
    seen.add(key);
  }
  return seen.has("cc_version") && seen.has("cc_entrypoint");
}
function parseToolArgumentsIterative(text) {
  const len = text.length;
  let pos = 0;
  const skipWs = () => {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      pos++;
    }
  };
  const readString = () => {
    const start = pos++;
    let hasEscape = false;
    while (pos < len) {
      const c = text.charCodeAt(pos++);
      if (c === 92 /* \ */) { hasEscape = true; pos++; }
      else if (c === 34 /* " */) break;
    }
    return hasEscape ? JSON.parse(text.slice(start, pos)) : text.slice(start + 1, pos - 1);
  };
  const stack = [];
  let root, hasRoot = false;
  const attach = val => {
    if (!stack.length) { root = val; hasRoot = true; return; }
    const top = stack[stack.length - 1];
    if (top.isArray) top.container.push(val);
    else { setField(top.container, top.key, val); top.key = null; }
  };
  while (pos < len) {
    skipWs();
    if (pos >= len) break;
    const c = text.charCodeAt(pos);
    if (c === 123 /* { */) {
      pos++;
      const obj = {};
      attach(obj);
      stack.push({ isArray: false, container: obj, key: null });
    } else if (c === 91 /* [ */) {
      pos++;
      const arr = [];
      attach(arr);
      stack.push({ isArray: true, container: arr, key: null });
    } else if (c === 125 /* } */ || c === 93 /* ] */) {
      pos++;
      stack.pop();
    } else if (c === 44 /* , */) {
      pos++;
    } else if (c === 34 /* " */) {
      const top = stack.length ? stack[stack.length - 1] : null;
      if (top && !top.isArray && top.key === null) {
        top.key = readString();
        skipWs();
        if (pos < len && text.charCodeAt(pos) === 58 /* : */) pos++;
      } else {
        attach(readString());
      }
    } else if (c === 116 /* t */) {
      pos += 4;
      attach(true);
    } else if (c === 102 /* f */) {
      pos += 5;
      attach(false);
    } else if (c === 110 /* n */) {
      pos += 4;
      attach(null);
    } else {
      const start = pos;
      while (pos < len) {
        const nc = text.charCodeAt(pos);
        if (nc === 44 || nc === 93 || nc === 125 || nc === 32 || nc === 9 || nc === 10 || nc === 13) break;
        pos++;
      }
      const source = text.slice(start, pos);
      const num = Number(source);
      attach(String(num) !== source ? JSON.rawJSON(source) : num);
    }
  }
  return hasRoot ? root : undefined;
}
function parseToolArguments(text) {
  if (!possibleLossyNumber.test(text)) return JSON.parse(text);
  try {
    return JSON.parse(text, (_key, value, context) => typeof value === "number" && String(value) !== context.source
      ? JSON.rawJSON(context.source) : value);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    JSON.parse(text);
    return parseToolArgumentsIterative(text);
  }
}
function stringifyJsonIterative(root) {
  const parts = [];
  const ancestors = new Set([root]);
  const rootIsArr = Array.isArray(root);
  const stack = [{ container: root, isArray: rootIsArr, keys: rootIsArr ? null : Object.keys(root), index: 0, wrote: false }];
  parts.push(rootIsArr ? "[" : "{");
  while (stack.length) {
    const frame = stack[stack.length - 1];
    const { container, isArray, keys } = frame;
    if (isArray) {
      if (frame.index >= container.length) {
        parts.push("]");
        ancestors.delete(container);
        stack.pop();
        continue;
      }
      const idx = frame.index++;
      let item = container[idx];
      if (item && typeof item === "object" && !JSON.isRawJSON(item) && typeof item.toJSON === "function") {
        item = item.toJSON(String(idx));
      }
      if (frame.wrote) parts.push(",");
      frame.wrote = true;
      if (item === null || item === undefined || typeof item === "function" || typeof item === "symbol") {
        parts.push("null");
      } else if (typeof item !== "object") {
        parts.push(JSON.stringify(item));
      } else if (JSON.isRawJSON(item)) {
        parts.push(item.rawJSON);
      } else if (item instanceof Number || item instanceof String || item instanceof Boolean) {
        parts.push(JSON.stringify(item));
      } else {
        if (ancestors.has(item)) throw new TypeError("Converting circular structure to JSON");
        ancestors.add(item);
        const childIsArr = Array.isArray(item);
        parts.push(childIsArr ? "[" : "{");
        stack.push({ container: item, isArray: childIsArr, keys: childIsArr ? null : Object.keys(item), index: 0, wrote: false });
      }
    } else {
      if (frame.index >= keys.length) {
        parts.push("}");
        ancestors.delete(container);
        stack.pop();
        continue;
      }
      const key = keys[frame.index++];
      let item = container[key];
      if (item && typeof item === "object" && !JSON.isRawJSON(item) && typeof item.toJSON === "function") {
        item = item.toJSON(key);
      }
      if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
      if (frame.wrote) parts.push(",");
      frame.wrote = true;
      parts.push(JSON.stringify(key), ":");
      if (item === null || typeof item !== "object") {
        parts.push(JSON.stringify(item));
      } else if (JSON.isRawJSON(item)) {
        parts.push(item.rawJSON);
      } else if (item instanceof Number || item instanceof String || item instanceof Boolean) {
        parts.push(JSON.stringify(item));
      } else {
        if (ancestors.has(item)) throw new TypeError("Converting circular structure to JSON");
        ancestors.add(item);
        const childIsArr = Array.isArray(item);
        parts.push(childIsArr ? "[" : "{");
        stack.push({ container: item, isArray: childIsArr, keys: childIsArr ? null : Object.keys(item), index: 0, wrote: false });
      }
    }
  }
  return parts.join("");
}
function stringifyJson(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (!(error instanceof RangeError) || !value || typeof value !== "object" || JSON.isRawJSON(value)) throw error;
    return stringifyJsonIterative(value);
  }
}
// Integers under 16 digits and ordinary short decimals round-trip as JSON text.
// Preserve longer values and cases where JSON.stringify changes their spelling.
const possibleLossyNumber = /(?:\d{16}|(?=\d+\.\d)(?=(?:\d|\.){17})\d+\.\d+|\d+\.\d*0(?=[,\]}\s]|$)|\b0\.0{6,}[1-9]|\d[eE][+-]?\d|-0(?=[,\]}\s]|$))/;
function overlayToolStrings(target, source) {
  if (typeof source === "string") return source;
  if (!source || typeof source !== "object" || JSON.isRawJSON(source)) return target;
  const stack = [target, source];
  while (stack.length) {
    const curSource = stack.pop();
    const curTarget = stack.pop();
    if (!curTarget || typeof curTarget !== "object" || JSON.isRawJSON(curTarget)) continue;
    if (Array.isArray(curSource)) {
      for (let i = curSource.length - 1; i >= 0; i--) {
        const value = curSource[i];
        if (typeof value === "string") curTarget[i] = value;
        else if (value && typeof value === "object" && !JSON.isRawJSON(value)) stack.push(curTarget[i], value);
      }
    } else {
      const keys = Object.keys(curSource);
      const base = stack.length;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const value = curSource[key];
        if (typeof value === "string") setField(curTarget, key, value);
        else if (value && typeof value === "object" && !JSON.isRawJSON(value)) stack.push(curTarget[key], value);
      }
      for (let lo = base, hi = stack.length - 2; lo < hi; lo += 2, hi -= 2) {
        const t = stack[lo], s = stack[lo + 1];
        stack[lo] = stack[hi]; stack[lo + 1] = stack[hi + 1];
        stack[hi] = t; stack[hi + 1] = s;
      }
    }
  }
  return target;
}
function step(prev, key) {
  return { prev, key };
}
function setField(out, key, value) {
  if (key === "__proto__") Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true });
  else out[key] = value;
}
function leaves(value, valuePath, add, inArguments = false, nestedEntry = null) {
  if (!value || typeof value !== "object" || JSON.isRawJSON(value)) return;
  let isArray = Array.isArray(value);
  if (!isArray && !inArguments && (value.encrypted_content || SKIPPED_BLOCK_TYPES.has(value.type))) return;
  let keys = isArray ? null : Object.keys(value);
  if (isArray ? !value.length : !keys.length) return;
  let container = value, path = valuePath, index = 0;
  let stack = null;
  for (;;) {
    let descended = false;
    if (isArray) {
      while (index < container.length) {
        const i = index++;
        const item = container[i];
        if (typeof item === "string") {
          if (item) add(container, i, item, nestedEntry ? null : step(path, i), nestedEntry, inArguments);
        } else if (item && typeof item === "object" && !JSON.isRawJSON(item)) {
          const childIsArr = Array.isArray(item);
          if (!childIsArr && !inArguments && (item.encrypted_content || SKIPPED_BLOCK_TYPES.has(item.type))) continue;
          const childKeys = childIsArr ? null : Object.keys(item);
          if (childIsArr ? !item.length : !childKeys.length) continue;
          if (index < container.length) (stack ??= []).push(container, path, isArray, keys, index);
          container = item;
          path = nestedEntry ? null : step(path, i);
          isArray = childIsArr;
          keys = childKeys;
          index = 0;
          descended = true;
          break;
        }
      }
    } else {
      while (index < keys.length) {
        const key = keys[index++];
        if (!inArguments && kept.has(key)) continue;
        const item = container[key];
        if (typeof item === "string") {
          if (item) add(container, key, item, nestedEntry ? null : step(path, key), nestedEntry, inArguments);
        } else if (item && typeof item === "object" && !JSON.isRawJSON(item)) {
          const childIsArr = Array.isArray(item);
          if (!childIsArr && !inArguments && (item.encrypted_content || SKIPPED_BLOCK_TYPES.has(item.type))) continue;
          const childKeys = childIsArr ? null : Object.keys(item);
          if (childIsArr ? !item.length : !childKeys.length) continue;
          if (index < keys.length) (stack ??= []).push(container, path, isArray, keys, index);
          container = item;
          path = nestedEntry ? null : step(path, key);
          isArray = childIsArr;
          keys = childKeys;
          index = 0;
          descended = true;
          break;
        }
      }
    }
    if (!descended) {
      if (!stack || !stack.length) break;
      index = stack.pop();
      keys = stack.pop();
      isArray = stack.pop();
      path = stack.pop();
      container = stack.pop();
    }
  }
}
function requestTexts(body, protocol) {
  const items = [], nested = [];
  const add = (parent, key, text, fieldPath, nestedEntry = null, inArguments = false) => {
    if (text && !(text.startsWith("data:") && embeddedMedia.test(text))) {
      const secret = typeof key === "string" && secretKeyPattern.test(key);
      items.push({
        parent,
        key,
        text,
        path: fieldPath,
        nestedEntry,
        secret,
        cursorTokenField: inArguments && !secret && typeof key === "string" && key.length >= 9 && isCursorTokenField(key),
      });
    }
  };
  const text = (parent, key, fieldPath) => {
    const val = parent?.[key];
    if (typeof val === "string") {
      if (val) add(parent, key, val, fieldPath);
      return;
    }
    if (!Array.isArray(val) || !val.length) return;
    let stack = null;
    let arr = val, arrPath = fieldPath, idx = 0;
    for (;;) {
      let descended = false;
      while (idx < arr.length) {
        const i = idx++;
        const block = arr[i];
        if (!block) continue;
        if (TEXT_BLOCK_TYPES.has(block.type)) {
          if (typeof block.text === "string" && block.text) add(block, "text", block.text, step(step(arrPath, i), "text"));
        } else if (block.type === "document") {
          const blockPath = step(arrPath, i);
          if (typeof block.title === "string" && block.title) add(block, "title", block.title, step(blockPath, "title"));
          if (typeof block.context === "string" && block.context) add(block, "context", block.context, step(blockPath, "context"));
          if (block.source?.type === "text" && typeof block.source.data === "string") {
            if (block.source.data) add(block.source, "data", block.source.data, step(step(blockPath, "source"), "data"));
          } else if (block.source?.type === "content") {
            const nestedPath = step(step(blockPath, "source"), "content");
            const nestedVal = block.source.content;
            if (typeof nestedVal === "string") {
              if (nestedVal) add(block.source, "content", nestedVal, nestedPath);
            } else if (Array.isArray(nestedVal) && nestedVal.length) {
              if (idx < arr.length) (stack ??= []).push(arr, arrPath, idx);
              arr = nestedVal;
              arrPath = nestedPath;
              idx = 0;
              descended = true;
              break;
            }
          }
        }
      }
      if (!descended) {
        if (!stack || !stack.length) break;
        idx = stack.pop();
        arrPath = stack.pop();
        arr = stack.pop();
      }
    }
  };
  const args = (parent, key, fieldPath) => {
    if (typeof parent[key] === "string") {
      try {
        const original = parent[key];
        const parsed = JSON.parse(original);
        const box = { value: parsed };
        const entry = { path: fieldPath, original, box, dirty: false };
        if (typeof parsed === "string") add(box, "value", parsed, null, entry);
        else leaves(parsed, null, add, true, entry);
        nested.push(entry);
      } catch { throw privacyFailure("arguments_invalid"); }
    } else leaves(parent[key], fieldPath, add, true);
  };
  const descriptions = (value, valuePath) => {
    if (!value || typeof value !== "object" || JSON.isRawJSON(value)) return;
    let isArray = Array.isArray(value);
    let keys = isArray ? null : Object.keys(value);
    if (isArray ? !value.length : !keys.length) return;
    let container = value, path = valuePath, index = 0;
    let stack = null;
    for (;;) {
      let descended = false;
      if (isArray) {
        while (index < container.length) {
          const i = index++;
          const item = container[i];
          if (item && typeof item === "object" && !JSON.isRawJSON(item)) {
            const childIsArr = Array.isArray(item);
            const childKeys = childIsArr ? null : Object.keys(item);
            if (childIsArr ? !item.length : !childKeys.length) continue;
            if (index < container.length) (stack ??= []).push(container, path, isArray, keys, index);
            container = item;
            path = step(path, i);
            isArray = childIsArr;
            keys = childKeys;
            index = 0;
            descended = true;
            break;
          }
        }
      } else {
        while (index < keys.length) {
          const key = keys[index++];
          const item = container[key];
          if (key === "description" && typeof item === "string") {
            if (item) add(container, key, item, step(path, key));
          } else if (item && typeof item === "object" && !JSON.isRawJSON(item)) {
            const childIsArr = Array.isArray(item);
            const childKeys = childIsArr ? null : Object.keys(item);
            if (childIsArr ? !item.length : !childKeys.length) continue;
            if (index < keys.length) (stack ??= []).push(container, path, isArray, keys, index);
            container = item;
            path = step(path, key);
            isArray = childIsArr;
            keys = childKeys;
            index = 0;
            descended = true;
            break;
          }
        }
      }
      if (!descended) {
        if (!stack || !stack.length) break;
        index = stack.pop();
        keys = stack.pop();
        isArray = stack.pop();
        path = stack.pop();
        container = stack.pop();
      }
    }
  };
  descriptions(body.tools, step(null, "tools"));
  if (protocol === "gemini") {
    const reqPath = step(null, "request"), request = body.request || {};
    descriptions(request.tools, step(reqPath, "tools"));
    const sysParts = request.systemInstruction?.parts;
    if (Array.isArray(sysParts)) {
      const sp = step(step(reqPath, "systemInstruction"), "parts");
      for (let i = 0; i < sysParts.length; i++) {
        if (typeof sysParts[i]?.text === "string") add(sysParts[i], "text", sysParts[i].text, step(step(sp, i), "text"));
      }
    }
    const contents = request.contents;
    if (Array.isArray(contents)) {
      const cp = step(reqPath, "contents");
      for (let c = 0; c < contents.length; c++) {
        const parts = contents[c]?.parts;
        if (!Array.isArray(parts)) continue;
        const pp = step(step(cp, c), "parts");
        for (let p = 0; p < parts.length; p++) {
          const part = parts[p];
          if (part?.thought) continue;
          const itemPath = step(pp, p);
          if (typeof part?.text === "string") add(part, "text", part.text, step(itemPath, "text"));
          if (part?.functionCall?.args) leaves(part.functionCall.args, step(step(itemPath, "functionCall"), "args"), add, true);
          if (part?.functionResponse?.response) leaves(part.functionResponse.response, step(step(itemPath, "functionResponse"), "response"), add, true);
        }
      }
    }
  } else if (protocol === "messages" || protocol === "chat") {
    if (protocol === "messages" && typeof body.system === "string") {
      if (!isStrictClaudeCodeBillingHeader(body.system)) add(body, "system", body.system, step(null, "system"));
    } else if (protocol === "messages" && Array.isArray(body.system)) {
      const sp = step(null, "system");
      const startIndex = body.system[0]?.type === "text" && isStrictClaudeCodeBillingHeader(body.system[0].text) ? 1 : 0;
      for (let i = startIndex; i < body.system.length; i++) {
        const block = body.system[i];
        if (!block) continue;
        const blockPath = step(sp, i);
        if (TEXT_BLOCK_TYPES.has(block.type)) add(block, "text", block.text, step(blockPath, "text"));
        else if (block.type === "document") {
          if (typeof block.title === "string") add(block, "title", block.title, step(blockPath, "title"));
          if (typeof block.context === "string") add(block, "context", block.context, step(blockPath, "context"));
          if (block.source?.type === "text" && typeof block.source.data === "string") add(block.source, "data", block.source.data, step(step(blockPath, "source"), "data"));
          else if (block.source?.type === "content") text(block.source, "content", step(step(blockPath, "source"), "content"));
        }
      }
    } else {
      text(body, "system", step(null, "system"));
    }
    const messages = body.messages;
    if (Array.isArray(messages)) {
      const mp = step(null, "messages");
      for (let m = 0; m < messages.length; m++) {
        const message = messages[m];
        if (!message || typeof message !== "object") continue;
        const msgPath = step(mp, m);
        const contentPath = step(msgPath, "content");
        text(message, "content", contentPath);
        const calls = message.tool_calls;
        if (Array.isArray(calls)) {
          const tcp = step(msgPath, "tool_calls");
          for (let c = 0; c < calls.length; c++) {
            if (calls[c]?.function?.arguments) args(calls[c].function, "arguments", step(step(step(tcp, c), "function"), "arguments"));
          }
        }
        if (Array.isArray(message.content)) {
          for (let b = 0; b < message.content.length; b++) {
            const block = message.content[b], bp = step(contentPath, b);
            if (TOOL_USE_BLOCK_TYPES.has(block?.type)) args(block, "input", step(bp, "input"));
            if (block?.type === "tool_result" || typeof block?.type === "string" && block.type.endsWith("_tool_result")) text(block, "content", step(bp, "content"));
          }
        }
      }
    }
  } else {
    text(body, "instructions", step(null, "instructions"));
    if (typeof body.input === "string") add(body, "input", body.input, step(null, "input"));
    else if (Array.isArray(body.input)) {
      const ip = step(null, "input");
      for (let i = 0; i < body.input.length; i++) {
        const item = body.input[i];
        if (!item || typeof item !== "object") continue;
        const itemPath = step(ip, i);
        if (item.type === "additional_tools" || item.type === "tool_search_output") descriptions(item.tools, step(itemPath, "tools"));
        else if (item.type === "mcp_list_tools" && Array.isArray(item.tools)) {
          const tp = step(itemPath, "tools");
          for (let t = 0; t < item.tools.length; t++) {
            if (typeof item.tools[t]?.description === "string") add(item.tools[t], "description", item.tools[t].description, step(step(tp, t), "description"));
          }
        }
        else if (item.type === "function_call") {
          if (typeof item.arguments === "string" && item.arguments) args(item, "arguments", step(itemPath, "arguments"));
          else if (item.arguments && typeof item.arguments === "object") leaves(item.arguments, step(itemPath, "arguments"), add, true);
        }
        else if (item.type === "mcp_call") {
          if (typeof item.arguments === "string" && item.arguments) args(item, "arguments", step(itemPath, "arguments"));
          else if (item.arguments && typeof item.arguments === "object") leaves(item.arguments, step(itemPath, "arguments"), add, true);
          if (typeof item.output === "string" || Array.isArray(item.output)) text(item, "output", step(itemPath, "output"));
          else if (item.output && typeof item.output === "object") leaves(item.output, step(itemPath, "output"), add, true);
          if (typeof item.error === "string") add(item, "error", item.error, step(itemPath, "error"));
        }
        else if (item.type === "shell_call" || item.type === "local_shell_call") {
          if (item.action && typeof item.action === "object") leaves(item.action, step(itemPath, "action"), add, false);
        }
        else if (item.type === "shell_call_output" || item.type === "local_shell_call_output") {
          if (typeof item.output === "string") add(item, "output", item.output, step(itemPath, "output"));
          else if (item.output && typeof item.output === "object") leaves(item.output, step(itemPath, "output"), add, false);
        }
        else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") text(item, "output", step(itemPath, "output"));
        else if (item.type === "custom_tool_call") text(item, "input", step(itemPath, "input"));
        else text(item, "content", step(itemPath, "content"));
      }
    }
  }
  if (protocol === "search") leaves(body.commands, step(null, "commands"), add);
  return { items, nested };
}
function extractPemLineCore(text, lineStart, lineEnd) {
  if (lineEnd <= lineStart || lineEnd - lineStart > 2048) return { core: "", start: lineStart, end: lineStart };
  const line = text.slice(lineStart, lineEnd);
  const lead = pemLinePrefix.exec(line)?.[0].length ?? 0;
  const trail = pemLineSuffix.exec(line.slice(lead))?.[0].length ?? 0;
  const start = lineStart + lead;
  const end = lineEnd - trail;
  return { core: end > start ? text.slice(start, end) : "", start, end };
}

function isFullPemBodyLine(core, isOpenVpnStatic) {
  return isOpenVpnStatic ? openVpnHexLine.test(core) : pemB64FullLine.test(core);
}

function isShortPemTailLine(core, isOpenVpnStatic, backward) {
  if (isOpenVpnStatic) {
    return !backward && openVpnHexTailLine.test(core) && /[0-9]/.test(core) && /[a-fA-F]/.test(core);
  }
  if (!pemB64TailLine.test(core)) return false;
  if (backward) return true;
  return core.endsWith("=") || (core.length >= 8 && /[0-9+/]/.test(core) && /[A-Za-z]/.test(core));
}

function scanTruncatedPemForward(text, marker, maxEnd) {
  const isOpenVpnStatic = marker.family === "openvpn-static";
  const limit = Math.min(text.length, maxEnd);
  const pos = marker.end;
  // Mode 1: single-line escaped newlines inside raw JSON/code string literals ("-----BEGIN ...-----\nMIIE...")
  const escStep = text.startsWith("\\r\\n", pos) ? 4 : text.startsWith("\\n", pos) ? 2 : 0;
  if (escStep && pos + escStep < limit) {
    const nextCh = text[pos + escStep];
    if (nextCh !== "\"" && nextCh !== "'" && nextCh !== "\r" && nextCh !== "\n") {
      let cur = pos + escStep;
      let bodyLines = 0, lastBodyEnd = -1, sawHeader = false, sawBlankAfterHeader = false;
      while (cur < limit) {
        let segEnd = cur;
        let delimLen = 0;
        while (segEnd < limit) {
          const ch = text.charCodeAt(segEnd);
          if (ch === 10 || ch === 13 || ch === 34 || ch === 39) break;
          if (ch === 92 /* \ */) {
            if (text.startsWith("\\r\\n", segEnd)) { delimLen = 4; break; }
            if (text.startsWith("\\n", segEnd)) { delimLen = 2; break; }
            break;
          }
          segEnd++;
        }
        const core = text.slice(cur, segEnd).trim();
        if (!core) {
          if (bodyLines === 0 && sawHeader && !sawBlankAfterHeader && delimLen) {
            sawBlankAfterHeader = true;
            cur = segEnd + delimLen;
            continue;
          }
          break;
        }
        if (bodyLines === 0 && pemHeaderLine.test(core)) {
          sawHeader = true;
          if (!delimLen) break;
          cur = segEnd + delimLen;
          continue;
        }
        if (isFullPemBodyLine(core, isOpenVpnStatic)) {
          bodyLines++;
          lastBodyEnd = segEnd;
          if (!delimLen) break;
          cur = segEnd + delimLen;
          continue;
        }
        if (bodyLines >= 1 && isShortPemTailLine(core, isOpenVpnStatic, false)) {
          lastBodyEnd = segEnd;
        }
        break;
      }
      if (bodyLines >= 1 && lastBodyEnd > marker.start) return { start: marker.start, end: lastBodyEnd, kind: "secret" };
    }
  }
  // Mode 2: real lines (plain multiline PEM, comments, blockquotes, concatenated string literals)
  const nl = text.indexOf("\n", pos);
  if (nl < 0 || nl >= limit) {
    const rest = text.slice(pos, limit).trim();
    if (isFullPemBodyLine(rest, isOpenVpnStatic)) {
      const startRest = text.indexOf(rest, pos);
      return { start: marker.start, end: startRest + rest.length, kind: "secret" };
    }
    return null;
  }
  let cur = nl + 1;
  let bodyLines = 0, lastBodyEnd = -1, sawHeader = false, sawBlankAfterHeader = false;
  while (cur < limit) {
    const nextNl = text.indexOf("\n", cur);
    const rawEnd = nextNl >= 0 && nextNl < limit ? nextNl : limit;
    const lineEnd = rawEnd > cur && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const { core, end: coreEnd } = extractPemLineCore(text, cur, lineEnd);
    if (!core) {
      if (bodyLines === 0 && sawHeader && !sawBlankAfterHeader && nextNl >= 0) {
        sawBlankAfterHeader = true;
        cur = nextNl + 1;
        continue;
      }
      break;
    }
    if (bodyLines === 0 && pemHeaderLine.test(core)) {
      sawHeader = true;
      if (nextNl < 0) break;
      cur = nextNl + 1;
      continue;
    }
    if (isFullPemBodyLine(core, isOpenVpnStatic)) {
      bodyLines++;
      lastBodyEnd = coreEnd;
      if (nextNl < 0) break;
      cur = nextNl + 1;
      continue;
    }
    if (bodyLines >= 1 && isShortPemTailLine(core, isOpenVpnStatic, false)) {
      lastBodyEnd = coreEnd;
    }
    break;
  }
  return bodyLines >= 1 && lastBodyEnd > marker.start ? { start: marker.start, end: lastBodyEnd, kind: "secret" } : null;
}

function scanTruncatedPemBackward(text, marker, minStart) {
  const isOpenVpnStatic = marker.family === "openvpn-static";
  const floor = Math.max(0, minStart);
  const pos = marker.start;
  // Mode 1: single-line escaped newlines inside raw JSON/code string literals ("...\nMIIE...\n-----END ...-----")
  const escStep = pos >= floor + 4 && text.slice(pos - 4, pos) === "\\r\\n" ? 4
    : pos >= floor + 2 && text.slice(pos - 2, pos) === "\\n" ? 2 : 0;
  if (escStep) {
    let cur = pos - escStep;
    let bodyLines = 0, earliestStart = -1, sawShortTail = false;
    while (cur > floor) {
      let segStart = cur;
      let prevDelim = 0;
      while (segStart > floor) {
        const ch = text.charCodeAt(segStart - 1);
        if (ch === 10 || ch === 13 || ch === 34 || ch === 39) break;
        if (ch === 110 /* n */ && segStart - 2 >= floor && text.charCodeAt(segStart - 2) === 92 /* \ */) {
          prevDelim = segStart - 4 >= floor && text.slice(segStart - 4, segStart) === "\\r\\n" ? 4 : 2;
          break;
        }
        segStart--;
      }
      const rawSeg = text.slice(segStart, cur);
      const leadWs = rawSeg.length - rawSeg.trimStart().length;
      const core = rawSeg.trim();
      if (!core) break;
      if (isFullPemBodyLine(core, isOpenVpnStatic)) {
        bodyLines++;
        earliestStart = segStart + leadWs;
        if (!prevDelim) break;
        cur = segStart - prevDelim;
        continue;
      }
      if (bodyLines === 0 && !sawShortTail && isShortPemTailLine(core, isOpenVpnStatic, true)) {
        sawShortTail = true;
        earliestStart = segStart + leadWs;
        if (!prevDelim) break;
        cur = segStart - prevDelim;
        continue;
      }
      if (bodyLines >= 1 && pemHeaderLine.test(core)) {
        earliestStart = segStart + leadWs;
        if (!prevDelim) break;
        cur = segStart - prevDelim;
        continue;
      }
      break;
    }
    if (bodyLines >= 1 && earliestStart >= floor) return { start: earliestStart, end: marker.end, kind: "secret" };
  }
  // Mode 2: real lines
  const curLineStart = text.lastIndexOf("\n", pos - 1);
  if (curLineStart < floor) return null;
  let lineEndIdx = curLineStart;
  let bodyLines = 0, earliestStart = -1, sawShortTail = false, sawBlankAfterBody = false;
  while (lineEndIdx > floor) {
    const prevNl = text.lastIndexOf("\n", lineEndIdx - 1);
    const lineStart = prevNl >= floor ? prevNl + 1 : floor;
    const lineEnd = lineEndIdx > lineStart && text.charCodeAt(lineEndIdx - 1) === 13 ? lineEndIdx - 1 : lineEndIdx;
    const { core, start: coreStart } = extractPemLineCore(text, lineStart, lineEnd);
    if (!core) {
      if (bodyLines >= 1 && !sawBlankAfterBody && prevNl >= floor) {
        sawBlankAfterBody = true;
        lineEndIdx = prevNl;
        continue;
      }
      break;
    }
    if (!sawBlankAfterBody && isFullPemBodyLine(core, isOpenVpnStatic)) {
      bodyLines++;
      earliestStart = coreStart;
      if (prevNl < floor) break;
      lineEndIdx = prevNl;
      continue;
    }
    if (bodyLines === 0 && !sawShortTail && isShortPemTailLine(core, isOpenVpnStatic, true)) {
      sawShortTail = true;
      earliestStart = coreStart;
      if (prevNl < floor) break;
      lineEndIdx = prevNl;
      continue;
    }
    if (bodyLines >= 1 && pemHeaderLine.test(core)) {
      earliestStart = coreStart;
      sawBlankAfterBody = false;
      if (prevNl < floor) break;
      lineEndIdx = prevNl;
      continue;
    }
    break;
  }
  return bodyLines >= 1 && earliestStart >= floor ? { start: earliestStart, end: marker.end, kind: "secret" } : null;
}

function findPrivateKeySpans(text, spans) {
  const markers = [];
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf("----", pos);
    if (idx < 0) break;
    pemMarkerSticky.lastIndex = idx;
    const m = pemMarkerSticky.exec(text);
    if (m) {
      const isSsh = Boolean(m[3]);
      const kind = (m[1] || m[3]) === "BEGIN" ? "begin" : "end";
      const label = m[2] || m[4];
      const family = isSsh ? "ssh" : label === "OpenVPN Static key V1" ? "openvpn-static" : label.startsWith("OpenVPN ") ? "openvpn" : "pem";
      markers.push({ kind, family, label, start: idx, end: pemMarkerSticky.lastIndex });
      pos = pemMarkerSticky.lastIndex;
    } else {
      pos = idx + 4;
    }
  }
  if (!markers.length) return;
  const paired = [];
  const unpairedBegins = [];
  const unpairedEnds = [];
  for (const marker of markers) {
    if (marker.kind === "begin") {
      unpairedBegins.push(marker);
    } else {
      let matchIdx = -1;
      for (let i = unpairedBegins.length - 1; i >= 0; i--) {
        if (unpairedBegins[i].family === marker.family && unpairedBegins[i].label === marker.label) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx >= 0) {
        const begin = unpairedBegins.splice(matchIdx, 1)[0];
        paired.push({ start: begin.start, end: marker.end, kind: "secret" });
      } else {
        unpairedEnds.push(marker);
      }
    }
  }
  paired.sort((a, b) => a.start - b.start || b.end - a.end);
  const mergedPaired = [];
  for (const s of paired) {
    const prev = mergedPaired.at(-1);
    if (prev && s.start <= prev.end) {
      if (s.end > prev.end) prev.end = s.end;
    } else {
      mergedPaired.push(s);
    }
  }
  for (const s of mergedPaired) spans.push(s);
  let pIdx = 0;
  for (const begin of unpairedBegins) {
    while (pIdx < mergedPaired.length && mergedPaired[pIdx].end <= begin.start) pIdx++;
    if (pIdx < mergedPaired.length && begin.start >= mergedPaired[pIdx].start) continue;
    const maxEnd = pIdx < mergedPaired.length ? mergedPaired[pIdx].start : text.length;
    const truncated = scanTruncatedPemForward(text, begin, maxEnd);
    if (truncated) spans.push(truncated);
  }
  pIdx = 0;
  for (const endMarker of unpairedEnds) {
    while (pIdx < mergedPaired.length && mergedPaired[pIdx].end <= endMarker.start) pIdx++;
    if (pIdx < mergedPaired.length && endMarker.start >= mergedPaired[pIdx].start) continue;
    const minStart = pIdx > 0 ? mergedPaired[pIdx - 1].end : 0;
    const truncated = scanTruncatedPemBackward(text, endMarker, minStart);
    if (truncated) spans.push(truncated);
  }
}

function isLikelyBearerToken(tok) {
  if (tok.length < 16 || tok.includes("...")) return false;
  if (allAlphaWord.test(tok) || uuidSpan.test(tok) || authPlaceholderPrefix.test(tok) || alphaWordPhrase.test(tok)) return false;
  if (!/[A-Za-z0-9]/.test(tok) || urlPlaceholderChars.test(tok)) return false;
  if (tok.includes("/") && !/[0-9A-Z+=]/.test(tok)) return false;
  return true;
}

function isLikelyBasicToken(tok, text, matchIndex) {
  if (tok.length < 12 || tok.length % 4 === 1 || !basicB64Pattern.test(tok)) return false;
  if (tok.includes("...") || uuidSpan.test(tok) || authPlaceholderPrefix.test(tok)) return false;
  const norm = tok.includes("-") || tok.includes("_") ? tok.replace(/-/g, "+").replace(/_/g, "/") : tok;
  const decoded = Buffer.from(norm, "base64");
  if (decoded.length >= 4) {
    const colon = decoded.indexOf(0x3a);
    if (colon >= 0 && colon < decoded.length - 1) {
      let printable = true;
      for (let i = 0; i < decoded.length; i++) {
        const b = decoded[i];
        if (b < 0x20 || b === 0x7f) { printable = false; break; }
      }
      if (printable && !decoded.toString("utf8").includes("\uFFFD")) {
        const stripped = norm.replace(/=+$/, "");
        const reencoded = decoded.toString("base64").replace(/=+$/, "");
        if (stripped === reencoded) return true;
      }
    }
  }
  if (allAlphaWord.test(tok) || alphaWordPhrase.test(tok) || !/[0-9+/=]/.test(tok)) return false;
  const lineStart = text.lastIndexOf("\n", matchIndex - 1) + 1;
  const ctx = text.slice(Math.max(lineStart, matchIndex - 48), matchIndex);
  return /authorization/i.test(ctx);
}

function findAuthSchemeSpans(text, spans) {
  authSchemePattern.lastIndex = 0;
  let match;
  while ((match = authSchemePattern.exec(text))) {
    const scheme = match[1];
    const tok = match[2];
    const isBearer = (scheme.charCodeAt(1) | 32) === 101;
    const ok = isBearer ? isLikelyBearerToken(tok) : isLikelyBasicToken(tok, text, match.index);
    if (!ok) continue;
    const end = match.index + match[0].length;
    spans.push({ start: end - tok.length, end, kind: "secret" });
  }
}

function findUrlCredentialSpans(text, spans) {
  let urlAtSet = null;
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    const sep = text.indexOf("://", pos);
    if (sep < 0) break;
    pos = sep + 3;
    let schemeStart = sep;
    while (schemeStart > 0 && sep - schemeStart < 32) {
      const c = text.charCodeAt(schemeStart - 1);
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
        schemeStart--;
      } else break;
    }
    if (sep - schemeStart < 2) continue;
    const first = text.charCodeAt(schemeStart);
    if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) continue;
    if (schemeStart > 0) {
      const prev = text.charCodeAt(schemeStart - 1);
      if ((prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57) || prev === 95) continue;
    }
    const authStart = sep + 3;
    let i = authStart;
    let atPos = -1;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c <= 32 || c === 47 || c === 63 || c === 35 || c === 34 || c === 39 || c === 96
        || c === 60 || c === 62 || c === 123 || c === 125 || c === 40 || c === 41 || c === 44 || c === 59 || c === 92) {
        break;
      }
      if ((c === 91 || c === 93) && atPos < 0) break;
      if (c === 64 /* @ */) atPos = i;
      i++;
    }
    pos = i;
    if (atPos < 0 || atPos >= i - 1) continue;
    const hostFirst = text.charCodeAt(atPos + 1);
    const validHostStart = (hostFirst >= 65 && hostFirst <= 90) || (hostFirst >= 97 && hostFirst <= 122)
      || (hostFirst >= 48 && hostFirst <= 57) || hostFirst === 91;
    if (!validHostStart) continue;
    (urlAtSet ??= new Set()).add(atPos);
    const colonPos = text.indexOf(":", authStart);
    if (colonPos < 0 || colonPos >= atPos) continue;
    const passStart = colonPos + 1;
    const passEnd = atPos;
    if (passEnd - passStart < 3) continue;
    const pass = text.slice(passStart, passEnd);
    if (urlPlaceholderChars.test(pass) || urlEnvVarPlaceholder.test(pass)) continue;
    if (URL_CREDENTIAL_PLACEHOLDERS.has(pass.toLowerCase())) continue;
    spans.push({ start: passStart, end: passEnd, kind: "secret" });
  }
  return urlAtSet;
}

function ruleSpans(text, personal) {
  const spans = [];
  let match;
  if (text.length >= 19 && (text.includes("_") || text.includes("-") || text.includes("AIza") || text.includes("AKIA"))) {
    tokenSecretPattern.lastIndex = 0;
    while ((match = tokenSecretPattern.exec(text))) spans.push({ start: match.index, end: match.index + match[0].length, kind: "secret" });
  }
  if (text.includes("----") && (text.includes("PRIVATE KEY") || text.includes("OpenVPN "))) {
    findPrivateKeySpans(text, spans);
  }
  if (text.length >= 8 && (text.includes(":") || text.includes("=")) && secretFieldPrefilter.test(text)) {
    secretField.lastIndex = 0;
    while ((match = secretField.exec(text))) {
      const raw = match.indices[1] || match.indices[2] || match.indices[3] || match.indices[4];
      if (raw[0] === raw[1]) continue;
      let [start, end] = raw;
      const isUnquoted = Boolean(match.indices[4]);
      if (isUnquoted) {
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
      if (text.charCodeAt(start) === 123 && (wholeTokenPattern.test(text.slice(start, end))
        || (isUnquoted && end - start === 31 && wholeTokenPattern.test(text.slice(start, start + 33))))) continue;
      const isPwdKey = ((text.charCodeAt(match.index) | 32) === 112)
        && ((text.charCodeAt(match.index + 1) | 32) === 119)
        && ((text.charCodeAt(match.index + 2) | 32) === 100);
      if (isPwdKey) {
        if (end - start < 4) continue;
        const val = text.slice(start, end);
        if (pwdPathPattern.test(val) || val.includes("${") || val.includes("{{")
          || (val.startsWith("<") && val.endsWith(">")) || urlPlaceholderChars.test(val)
          || pwdPlaceholderValues.has(val.toLowerCase())) continue;
        if (isUnquoted && (pwdUnquotedVarPattern.test(val) || pwdCallExprPattern.test(val))) continue;
      }
      spans.push({ start, end, kind: "secret" });
    }
  }
  if (text.length >= 18 && (text.includes(" ") || text.includes("\t")) && authSchemePrefilter.test(text)) {
    findAuthSchemeSpans(text, spans);
  }
  const hasAt = (personal || text.length >= 10) && text.includes("@");
  let urlAtSet = null;
  if (hasAt && text.length >= 10 && text.includes("://")) {
    urlAtSet = findUrlCredentialSpans(text, spans);
  }
  if (personal && hasAt) {
    emailPattern.lastIndex = 0;
    while ((match = emailPattern.exec(text))) {
      if (urlAtSet && urlAtSet.has(match.index + match[0].indexOf("@"))) continue;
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
export const PRIVACY_RULE_CACHE_MIN_LENGTH = 32;
export function createPrivacyRuleCache({ maxBytes = 1024 * 1024, maxEntries = 2048, minLength = PRIVACY_RULE_CACHE_MIN_LENGTH } = {}) {
  const entries = new Map();let bytes = 0, hits = 0, scans = 0;
  return {
    find(text, personal, digest) {
      if (text.length < minLength) { scans++;return ruleSpans(text, personal); }
      const key = `${personal ? 1 : 0}:` + (digest ?? hash("sha256", text, "hex"));
      const entry = entries.get(key);
      if (entry !== undefined) {
        entries.delete(key);entries.set(key, entry);hits++;
        return entry.spans;
      }
      scans++;const spans = ruleSpans(text, personal), cost = spans.length ? Buffer.byteLength(JSON.stringify(spans)) + 128 : 130;
      if (cost <= maxBytes) {
        const cached = spans.length ? Object.freeze(spans.map(span => Object.freeze({ ...span }))) : EMPTY_RULE_SPANS;
        entries.set(key, { spans: cached, cost });bytes += cost;
        while (entries.size > maxEntries || bytes > maxBytes) { const oldest = entries.keys().next().value;bytes -= entries.get(oldest).cost;entries.delete(oldest); }
      }
      return spans;
    },
    clear() { entries.clear();bytes = 0; },
    stats: () => ({ entries: entries.size, bytes, hits, scans, max_bytes: maxBytes }),
  };
}
const asciiWordChar = /[A-Za-z0-9]/;
const asciiIdentChar = /[A-Za-z0-9_]/;
const secretKeywordPrefix = /(?:\b(?:api[-_ ]?key|apikey|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|secret[-_ ]?key|auth[-_ ]?token|db[-_ ]?password|password|passwd|passcode|pwd|secret|token|pin(?:[-_ ]?code)?|bearer)|密钥|密码|令牌|口令)["'`]?[\s:=：]*(?:(?:is|was|是|为|為)[\s:=：]*)?["'`]?$/i;
const fileExtensionSpan = /^\.[a-z][a-z0-9]{1,7}$/i;
const bareExtensionWord = /^[a-z][a-z0-9]{1,7}$/i;
const bcp47LocaleSpan = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?-(?:[A-Z]{2}|\d{3})$|^[a-z]{2,3}-[A-Z][a-z]{3}$/;
const uuidSpan = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validModelEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ipv4Span = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const isoDateSpan = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?$/;
const semverSpan = /^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/i;

function hasSecretKeywordPrefix(text, start) {
  if (isCursorTokenAt(text, start)) return false;
  return secretKeywordPrefix.test(text.slice(Math.max(0, start - 96), start));
}

function modelSpanFits(text, start, end, label) {
  const value = text.slice(start, end);
  if (!value || !value.trim()) return false;
  // Reject subword cuts that start or end inside an ASCII word/identifier.
  if (asciiWordChar.test(value[0]) && start > 0 && asciiIdentChar.test(text[start - 1])) return false;
  if (asciiWordChar.test(value[value.length - 1]) && end < text.length && asciiIdentChar.test(text[end])) return false;
  if (label === "common_secret") {
    if (isCursorTokenAt(text, start)) return false;
    if (text[end] === "(" && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(value)) return false;
    // Preserve recognized secret context before applying false-positive filters so
    // short labelled PINs/passcodes and extension-shaped passwords stay masked.
    if (hasSecretKeywordPrefix(text, start)) return true;
    if (value.length < 4) return false;
    if (/^\d+$/.test(value)) return false;
    if (fileExtensionSpan.test(value)) return false;
    if (start > 0 && text[start - 1] === "." && bareExtensionWord.test(value)) return false;
    if (bcp47LocaleSpan.test(value)) return false;
    if (uuidSpan.test(value)) return false;
    return true;
  }
  if (label === "private_person") {
    if (value.length === 1 && asciiWordChar.test(value)) return false;
    if (value.includes("/") || value.includes("\\") || value.includes("://")) return false;
    if (/^[A-Za-z_$][\w$]*$/.test(value) && /\b(?:function|class|const|let|var)\s+$/.test(text.slice(Math.max(0, start - 32), start))) return false;
    return true;
  }
  if (label === "email") {
    return validModelEmail.test(value) && !exampleEmailPattern.test(value);
  }
  if (label === "phone") {
    if (ipv4Span.test(value) || isoDateSpan.test(value) || semverSpan.test(value)) return false;
    const digits = value.match(/\d/g);
    return Boolean(digits && digits.length >= 7);
  }
  if (label === "payment_card") {
    if (!/^[\d -]+$/.test(value)) return false;
    const digits = value.match(/\d/g);
    return Boolean(digits && digits.length >= 13 && digits.length <= 19);
  }
  return true;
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

function shallowCloneContainer(value) {
  return Array.isArray(value) ? value.slice() : { ...value };
}

function cowSetPath(root, cloned, fieldPath, value) {
  let node = fieldPath.prev;
  let cur = cloned.get(node);
  if (cur === undefined) {
    let pending = null;
    while (node !== null && !cloned.has(node)) {
      (pending ??= []).push(node);
      node = node.prev;
    }
    cur = cloned.get(node);
    if (cur === undefined) {
      cur = shallowCloneContainer(root);
      cloned.set(null, cur);
    }
    if (pending) {
      for (let i = pending.length - 1; i >= 0; i--) {
        const pathNode = pending[i];
        const k = pathNode.key;
        const child = shallowCloneContainer(cur[k]);
        cloned.set(pathNode, child);
        setField(cur, k, child);
        cur = child;
      }
    }
  }
  setField(cur, fieldPath.key, value);
  return cloned.get(null);
}

const valueOnlyUrlPrefix = /^[a-z][a-z0-9+.-]*:\/\//i;
const valueOnlyEnvPrefix = /^(?:["'`]?[A-Za-z_][A-Za-z0-9_.-]{0,40}["'`]?\s*=(?![=>])\s*)/;
const valueOnlyColonPrefixes = [
  /^[\p{Script=Han}A-Za-z0-9_ .-]{1,32}\s*：\s*/u,
  /^["'][A-Za-z_][A-Za-z0-9_ .-]{0,40}["']\s*:\s*/,
  /^[A-Za-z][A-Za-z0-9_ -]{0,36}:\s+/,
  /^(?:password|passwd|api_key|apikey|access_token|refresh_token|client_secret|secret_key|auth_token|db_password|authorization|token|secret|credential|email|phone|tel|mobile|account|address|card|name|密钥|密码|令牌|口令|邮箱|手机|电话|账号|卡号|地址|姓名)\s*:\s*/i,
];
const valueOnlySchemePrefix = /^(?:Bearer|Basic|Token|ApiKey|Api-Key)\s+/i;

function trimSpanToValue(text, origStart, origEnd, kind) {
  let start = origStart, end = origEnd;
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  if (end <= start) return { start: origStart, end: origEnd };
  const initial = text.slice(start, end);
  if (initial.startsWith("-----BEGIN ") || kind === "url" || valueOnlyUrlPrefix.test(initial)) {
    return { start, end };
  }
  for (let pass = 0; pass < 3 && start < end; pass++) {
    const slice = text.slice(start, end);
    let trimmed = 0;
    const envMatch = valueOnlyEnvPrefix.exec(slice);
    if (envMatch && slice.length - envMatch[0].length >= 2) {
      trimmed = envMatch[0].length;
    } else {
      for (const pattern of valueOnlyColonPrefixes) {
        const m = pattern.exec(slice);
        if (m && slice.length - m[0].length >= 2) {
          trimmed = m[0].length;
          break;
        }
      }
      if (!trimmed && kind === "secret") {
        const schemeMatch = valueOnlySchemePrefix.exec(slice);
        if (schemeMatch && slice.length - schemeMatch[0].length >= 2) {
          trimmed = schemeMatch[0].length;
        }
      }
    }
    if (!trimmed) break;
    start += trimmed;
    while (start < end && /\s/.test(text[start])) start++;
  }
  if (end - start >= 3) {
    const first = text[start], last = text[end - 1];
    if (first === last && (first === '"' || first === "'" || first === "`") && !text.slice(start + 1, end - 1).includes(first)) {
      start++;
      end--;
    }
  }
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  return end > start ? { start, end } : { start: origStart, end: origEnd };
}

function isSortedDisjointSpans(spans) {
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) return false;
  }
  return true;
}

export function collectPrivacyTextSpans(text, modelSpans, { personal = false, rules = ruleSpans, forceSecret = false, valueOnly = false, cursorTokenField = false } = {}) {
  const ruleFound = rules(text, personal);
  const hasModelSpans = Boolean(modelSpans && modelSpans.length);
  if (!forceSecret && !hasModelSpans) {
    if (!ruleFound.length) return [];
    if (ruleFound.length === 1 || isSortedDisjointSpans(ruleFound)) return ruleFound;
  }
  const spans = [];
  for (let i = 0; i < ruleFound.length; i++) spans.push(ruleFound[i]);
  if (forceSecret && text) spans.push({ start: 0, end: text.length, kind: "secret" });
  if (hasModelSpans) {
    const preconverted = modelSpans[PRIVACY_UTF16_SPANS];
    if (preconverted) {
      for (const span of preconverted) {
        if (span.score < 0.8 || span.label !== "common_secret" && !(personal && personalKinds.has(span.label))) continue;
        const kind = span.label === "common_secret" ? "secret" : span.label;
        let start = span.start, end = span.end;
        if (valueOnly) ({ start, end } = trimSpanToValue(text, start, end, kind));
        if (cursorTokenField && span.label === "common_secret" && start === 0 && end === text.length) continue;
        if (!modelSpanFits(text, start, end, span.label)) continue;
        spans.push({ start, end, kind });
      }
    } else {
      const textBytes = Buffer.from(text);
      const isAscii = textBytes.length === text.length;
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
        const kind = span.label === "common_secret" ? "secret" : span.label;
        if (valueOnly) ({ start, end } = trimSpanToValue(text, start, end, kind));
        if (cursorTokenField && span.label === "common_secret" && start === 0 && end === text.length) continue;
        if (!modelSpanFits(text, start, end, span.label)) continue;
        spans.push({ start, end, kind });
      }
    }
  }
  if (!spans.length) return [];
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (prev && span.start < prev.end) {
      if (span.end > prev.end) prev.end = span.end;
      if (span.kind === "secret") prev.kind = "secret";
    } else merged.push({ ...span });
  }
  return merged;
}

export async function maskPrivacyRequest(body, { protocol, client = "api", personal = false, secret, find, signal, onPlan, onTiming, rules = ruleSpans, seedMappings }) {
  const started=onTiming&&performance.now();
  const { items, nested } = requestTexts(body, protocol), texts = items.map(item => item.text);
  let copy = body, cloned = null;
  const bytes=texts.reduce((n,text)=>n+Buffer.byteLength(text),0);
  if (items.length > 8192 || bytes > 8 * 1024 * 1024) throw privacyFailure("request_too_large");
  const measure=onTiming&&bytes>=512*1024;
  const scanEnd=measure&&performance.now();
  const found=texts.length?await find(texts,{signal,onPlan}):[];
  const detectionEnd=measure&&performance.now(),values=new Map(seedMappings),kinds={},total={count:0,bytes:0};
  let tokenCache;
  if (!Array.isArray(found) || found.length !== texts.length) throw privacyFailure("engine_invalid");
  const mintPlaceholder = (value, kind = "secret") => {
    if (!value || wholeTokenPattern.test(value)) return null;
    let token = (tokenCache ??= new Map()).get(value);
    if (token === undefined) {
      token = `{{CCDX_${createHmac("sha256", secret).update(client + "\0" + value).digest("hex").slice(0, 24)}}}`;
      tokenCache.set(value, token);
    }
    if (!values.has(token)) {
      total.bytes += Buffer.byteLength(value);
      if (values.size >= 8192 || total.bytes > 4 * 1024 * 1024) throw privacyFailure("mapping_limit");
      values.set(token, value);
    }
    total.count++;
    kinds[kind] = (kinds[kind] || 0) + 1;
    return token;
  };
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const merged = collectPrivacyTextSpans(item.text, found[i], {
      personal,
      rules,
      forceSecret: item.secret,
      cursorTokenField: item.cursorTokenField,
    });
    if (!merged.length) continue;
    let end = 0, output = "";
    for (const span of merged) {
      const value = item.text.slice(span.start, span.end);
      const token = mintPlaceholder(value, span.kind);
      if (!token) continue;
      output += item.text.slice(end, span.start) + token;end = span.end;
    }
    if (end) {
      const masked = output + item.text.slice(end);
      if (item.nestedEntry) {
        setField(item.parent, item.key, masked);
        item.nestedEntry.dirty = true;
      } else {
        copy = cowSetPath(copy, cloned ??= new Map(), item.path, masked);
      }
    }
  }
  for (const entry of nested) {
    if (!entry.dirty) continue;
    const ordinary = stringifyJson(entry.box.value), original = entry.original;
    const serialized = ordinary !== original && possibleLossyNumber.test(original)
      ? stringifyJson(overlayToolStrings(parseToolArguments(original), entry.box.value)) : ordinary;
    copy = cowSetPath(copy, cloned ??= new Map(), entry.path, serialized);
  }
  if(measure)onTiming({ scan_ms: Math.round(scanEnd-started), detection_ms: Math.round(detectionEnd-scanEnd),
    merge_ms: Math.round(performance.now()-detectionEnd) });
  const restoreText = (text, observe) => {
    if (!hasPossiblePlaceholder(text)) return text;
    let changed = false;
    const replaced = text.replace(lookalikeTokenPattern, (raw, payload) => {
      const isCanonical = wholeTokenPattern.test(raw);
      if (isCanonical) {
        const exact = values.get(raw);
        if (exact !== undefined) {
          observe?.(raw, true);
          changed = true;
          return exact;
        }
      }
      const normalized = isCanonical ? payload : normalizeLookalikePayload(payload);
      if (normalized) {
        if (!isCanonical) {
          const canonical = `${TOKEN_START}${normalized}}}`;
          const direct = values.get(canonical);
          if (direct !== undefined) {
            observe?.(canonical, true);
            changed = true;
            return direct;
          }
        }
        if (values.size > 0) {
          const fuzzy = findUniqueConfusableMatch(values, normalized);
          if (fuzzy) {
            observe?.(fuzzy.key, true);
            changed = true;
            return fuzzy.value;
          }
        }
      }
      if (isCanonical) observe?.(raw, false);
      return raw;
    });
    return changed ? replaced : text;
  };
  function restoreValue(rootValue, rootInToolData, observe) {
    if (typeof rootValue === "string") return restoreText(rootValue, observe);
    if (!rootValue || typeof rootValue !== "object" || JSON.isRawJSON(rootValue)) return rootValue;
    let isArray = Array.isArray(rootValue);
    if (!isArray && !rootInToolData && (rootValue.encrypted_content || SKIPPED_BLOCK_TYPES.has(rootValue.type) || protocol === "gemini" && rootValue.thought)) {
      return rootValue;
    }
    let keys = isArray ? null : Object.keys(rootValue);
    if (isArray ? !rootValue.length : !keys.length) return rootValue;

    let value = rootValue, index = 0, inToolData = rootInToolData, out = null;
    let stack = null;

    for (;;) {
      let descended = false;
      if (isArray) {
        while (index < value.length) {
          const item = value[index];
          let next;
          if (typeof item === "string") {
            next = restoreText(item, observe);
          } else if (item && typeof item === "object" && !JSON.isRawJSON(item)) {
            const childIsArr = Array.isArray(item);
            if (childIsArr) {
              if (item.length) {
                (stack ??= []).push(value, isArray, keys, index, inToolData, out);
                value = item;
                isArray = true;
                keys = null;
                index = 0;
                out = null;
                descended = true;
                break;
              }
              next = item;
            } else if (!inToolData && (item.encrypted_content || SKIPPED_BLOCK_TYPES.has(item.type) || protocol === "gemini" && item.thought)) {
              next = item;
            } else {
              const childKeys = Object.keys(item);
              if (childKeys.length) {
                (stack ??= []).push(value, isArray, keys, index, inToolData, out);
                value = item;
                isArray = false;
                keys = childKeys;
                index = 0;
                out = null;
                descended = true;
                break;
              }
              next = item;
            }
          } else {
            next = item;
          }
          if (next !== item && !out) out = value.slice(0, index);
          if (out) out.push(next);
          index++;
        }
      } else {
        while (index < keys.length) {
          const key = keys[index];
          const item = value[key];
          let next;
          if (!inToolData && kept.has(key)) {
            next = item;
          } else if (!inToolData && key === "arguments" && typeof item === "string" && item) {
            next = restoreArguments(item, observe);
          } else if (typeof item === "string") {
            next = restoreText(item, observe);
          } else if (item && typeof item === "object" && !JSON.isRawJSON(item)) {
            const childInToolData = inToolData
              || (key === "input" && TOOL_USE_BLOCK_TYPES.has(value.type))
              || (value.type === "mcp_call" && (key === "arguments" || key === "output"))
              || (protocol === "gemini" && key === "args");
            const childIsArr = Array.isArray(item);
            if (childIsArr) {
              if (item.length) {
                (stack ??= []).push(value, isArray, keys, index, inToolData, out);
                value = item;
                isArray = true;
                keys = null;
                index = 0;
                inToolData = childInToolData;
                out = null;
                descended = true;
                break;
              }
              next = item;
            } else if (!childInToolData && (item.encrypted_content || SKIPPED_BLOCK_TYPES.has(item.type) || protocol === "gemini" && item.thought)) {
              next = item;
            } else {
              const childKeys = Object.keys(item);
              if (childKeys.length) {
                (stack ??= []).push(value, isArray, keys, index, inToolData, out);
                value = item;
                isArray = false;
                keys = childKeys;
                index = 0;
                inToolData = childInToolData;
                out = null;
                descended = true;
                break;
              }
              next = item;
            }
          } else {
            next = item;
          }
          if (next !== item && !out) {
            out = {};
            for (let j = 0; j < index; j++) setField(out, keys[j], value[keys[j]]);
          }
          if (out) setField(out, key, next);
          index++;
        }
      }

      if (descended) continue;

      const result = out || value;
      if (!stack || !stack.length) return result;
      out = stack.pop();
      inToolData = stack.pop();
      index = stack.pop();
      keys = stack.pop();
      isArray = stack.pop();
      value = stack.pop();

      if (isArray) {
        const prev = value[index];
        if (result !== prev && !out) out = value.slice(0, index);
        if (out) out.push(result);
      } else {
        const key = keys[index];
        const prev = value[key];
        if (result !== prev && !out) {
          out = {};
          for (let j = 0; j < index; j++) setField(out, keys[j], value[keys[j]]);
        }
        if (out) setField(out, key, result);
      }
      index++;
    }
  }
  function restoreArguments(text, observe) {
    if (!hasPossiblePlaceholder(text) && !text.includes("\\u")) return text;
    try {
      const parsed = parseToolArguments(text), restored = restoreValue(parsed, true, observe);
      return restored === parsed ? text : stringifyJson(restored);
    } catch { return restoreText(text, observe); }
  }
  return { body: total.count ? copy : body, count: total.count, kinds, restoreText, mintPlaceholder,
    restoreValue: (value, observe) => restoreValue(value, false, observe), [SESSION_MAPPINGS]: values,
    restoreToolValue: (value, observe) => restoreValue(value, true, observe), release: () => { values.clear();tokenCache?.clear(); } };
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
    else if (parts.length) { const text = Buffer.concat(parts).toString("utf8");try { output = stringifyJson(session.restoreValue(possibleLossyNumber.test(text) ? parseToolArguments(text) : JSON.parse(text))); }catch { output = session.restoreText(text); }parts = []; }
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

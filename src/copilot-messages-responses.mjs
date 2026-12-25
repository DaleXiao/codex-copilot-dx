import { createHash, randomUUID } from "node:crypto";
import { redactDiagnosticText } from "./diagnostic-text.mjs";
import { httpError, readBoundedResponseText } from "./http-transport.mjs";
import { observeSourceStreamFailure } from "./source-admission.mjs";
import { cancelSourceResponse, holdSourceResponse, notifyUpstreamErrorHeaders, settleSourceResponse, sourceResponseAccepted, sourceResponseFailed } from "./source-response.mjs";
import { webSseData } from "./stream.mjs";
import { markRequestObservation, markUpstreamHeaders } from "./stream-performance.mjs";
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

const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_BYTES = 1024 * 1024;
const MAX_DOCUMENT_PDF_BYTES = 32 * 1024 * 1024;
const MAX_DOCUMENT_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_DOCUMENT_NESTING_DEPTH = 4;
const MAX_PDF_FILENAME_STEM_LENGTH = 120;
const SAFE_BLOCK_TYPE_TOKEN = /^[a-zA-Z0-9_.-]{1,48}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64_PAD2_LAST = new Set([..."AQgw"]);
const BASE64_PAD1_LAST = new Set([..."AEIMQUYcgkosw048"]);
const UTF8_CHARSETS = new Set(["utf-8", "utf8", "us-ascii", "ascii"]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const MAX_STOP_SEQUENCES = 256;
const MAX_STOP_SEQUENCE_LENGTH = 4096;
const REASONING_STATE_FORMAT = "ccdx-copilot-reasoning-v1";
const WEB_SEARCH_TOOL_TYPE = "web_search_20250305";
const USER_LOCATION_KEYS = new Set(["type", "city", "region", "country", "timezone"]);
const SERVER_TOOL_ID_PATTERN = /^srvtoolu_[A-Za-z0-9_]{1,120}$/;
const WEB_SEARCH_ERROR_CODES = new Set([
  "invalid_tool_input",
  "unavailable",
  "max_uses_exceeded",
  "too_many_requests",
  "query_too_long",
  "request_too_large",
]);
const DEFAULT_KEEPALIVE_MS = 5000;
const RESPONSES_UPSTREAM_FAILED_MESSAGE = "Copilot failed to complete the Responses request for Claude App.";
const invalidReply = () => Object.assign(httpError("Copilot returned an invalid Responses reply for Claude App.", 502),
  { code: "ccdx_copilot_messages_reply_invalid" });
const invalidTools = () => Object.assign(httpError("Claude App must submit one result for each tool call before continuing.", 400),
  { code: "ccdx_copilot_messages_tool_results", errorType: "invalid_request_error", param: "messages" });
const invalidReasoningState = () => Object.assign(httpError("This Claude conversation contains invalid reasoning state for the selected Copilot model.", 400),
  { code: "ccdx_copilot_messages_reasoning_state_invalid", errorType: "invalid_request_error", param: "messages" });
const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const hasId = value => typeof value === "string" && value.trim().length > 0;
const toolChoices = { auto: "auto", any: "required", none: "none" };
const textPart = text => ({ type: "input_text", text });

function blocks(value, param = "messages") {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (Array.isArray(value)) return value;
  if (value == null) return [];
  throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Message content must be text or an array of content blocks.", param);
}

export function safeBlockTypeToken(value) {
  if (typeof value !== "string" || !SAFE_BLOCK_TYPE_TOKEN.test(value)) return "unknown";
  return redactDiagnosticText(value) === value ? value : "unknown";
}

export function unsupportedContentBlock(part, routeLabel, supportedSummary) {
  const blockType = safeBlockTypeToken(part?.type);
  return Object.assign(
    unsupportedRequest(
      "ccdx_copilot_messages_content_unsupported",
      `Unsupported content block type (${blockType}) for this Copilot ${routeLabel} model; only ${supportedSummary} are supported.`,
      "messages",
    ),
    { blockType },
  );
}

function parseMediaType(value) {
  if (typeof value !== "string") return null;
  const segments = value.split(";");
  const essence = segments[0].trim().toLowerCase();
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(essence)) return null;
  let charset = null;
  for (let i = 1; i < segments.length; i++) {
    const param = segments[i].trim();
    if (!param) continue;
    const eq = param.indexOf("=");
    if (eq <= 0) return null;
    const key = param.slice(0, eq).trim().toLowerCase();
    const rawVal = param.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1").toLowerCase();
    if (key === "charset") charset = rawVal;
  }
  return { essence, charset };
}

function validateBase64Data(data, maxDecodedBytes, { allowEmpty = false } = {}) {
  if (typeof data !== "string") return { error: "invalid" };
  if (data.length === 0) return allowEmpty ? { data: "", decodedBytes: 0 } : { error: "invalid" };
  const maxChars = 4 * Math.ceil(maxDecodedBytes / 3);
  if (data.length > maxChars) return { error: "too_large" };
  if (data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) return { error: "invalid" };
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (padding === 2 && !BASE64_PAD2_LAST.has(data[data.length - 3])) return { error: "invalid" };
  if (padding === 1 && !BASE64_PAD1_LAST.has(data[data.length - 2])) return { error: "invalid" };
  const decodedBytes = (data.length / 4) * 3 - padding;
  if (decodedBytes <= 0) return { error: "invalid" };
  if (decodedBytes > maxDecodedBytes) return { error: "too_large" };
  return { data, decodedBytes };
}

export function safePdfFilename(rawTitle) {
  if (typeof rawTitle !== "string") return "document.pdf";
  const stripped = rawTitle.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  if (!stripped || /^\.+pdf$/i.test(stripped)) return "document.pdf";
  const hasPdfExt = /\.pdf$/i.test(stripped);
  const rawStem = hasPdfExt ? stripped.slice(0, -4) : stripped;
  const cleanedStem = rawStem
    .replace(/[/\\]+/g, "_")
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._ -]+|[._ -]+$/g, "")
    .slice(0, MAX_PDF_FILENAME_STEM_LENGTH)
    .replace(/[._ -]+$/g, "");
  return cleanedStem ? `${cleanedStem}.pdf` : "document.pdf";
}

function formatDocumentHeader(title, context) {
  const cleanTitle = typeof title === "string" ? title.trim() : "";
  const cleanContext = typeof context === "string" ? context.trim() : "";
  const lines = [];
  if (cleanTitle) lines.push(`Document: ${cleanTitle}`);
  if (cleanContext) lines.push(cleanTitle ? `Context: ${cleanContext}` : `Document context: ${cleanContext}`);
  return lines.join("\n");
}

function formatDocumentText(data, title, context) {
  const header = formatDocumentHeader(title, context);
  if (!header) return data;
  return data ? `${header}\n\n${data}` : header;
}

export function formatSearchResultBlock(part) {
  if (!object(part) || !Array.isArray(part.content)
    || (part.title !== undefined && part.title !== null && typeof part.title !== "string")
    || (part.source !== undefined && part.source !== null && typeof part.source !== "string")) {
    throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "search_result blocks must include a content array of text blocks and string title/source fields.", "messages");
  }
  const texts = [];
  for (const item of part.content) {
    if (item?.type !== "text" || typeof item.text !== "string") {
      throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "search_result content items must be text blocks.", "messages");
    }
    if (item.text) texts.push(item.text);
  }
  const title = typeof part.title === "string" ? part.title.trim() : "";
  const source = typeof part.source === "string" ? part.source.trim() : "";
  const headerLines = [title ? `Search result: ${title}` : "Search result"];
  if (source) headerLines.push(`Source: ${source}`);
  const body = texts.join("\n\n");
  return body ? `${headerLines.join("\n")}\n\n${body}` : headerLines.join("\n");
}

export function convertDocumentParts(part, { allowPdf, routeLabel, makeTextPart, convertNestedPart, depth = 0 }) {
  if (depth > MAX_DOCUMENT_NESTING_DEPTH) {
    throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Nested document content blocks exceed the maximum supported depth.", "messages");
  }
  if (part.title !== undefined && part.title !== null && typeof part.title !== "string") {
    throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "document title must be a string when provided.", "messages");
  }
  if (part.context !== undefined && part.context !== null && typeof part.context !== "string") {
    throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "document context must be a string when provided.", "messages");
  }
  const source = part?.source;
  if (!object(source) || typeof source.type !== "string" || !source.type.trim()) {
    throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "document blocks must include a source object with a valid type.", "messages");
  }
  if (source.type === "text") {
    if (typeof source.data !== "string") {
      throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Text document blocks must include a string source.data.", "messages");
    }
    if (source.media_type !== undefined && source.media_type !== null) {
      const media = parseMediaType(source.media_type);
      if (!media) {
        throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Text document blocks must include a valid source.media_type.", "messages");
      }
      if (!media.essence.startsWith("text/")) {
        throw Object.assign(
          unsupportedRequest("ccdx_copilot_messages_content_unsupported", `Unsupported text document media_type on this Copilot ${routeLabel} route; only text/* media types are supported.`, "messages"),
          { blockType: "document" },
        );
      }
    }
    return [makeTextPart(formatDocumentText(source.data, part.title, part.context))];
  }
  if (source.type === "content") {
    if (typeof source.content === "string") {
      return [makeTextPart(formatDocumentText(source.content, part.title, part.context))];
    }
    if (!Array.isArray(source.content)) {
      throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Content document blocks must include a string or array source.content.", "messages");
    }
    const converted = [];
    const header = formatDocumentHeader(part.title, part.context);
    if (header) converted.push(makeTextPart(header));
    for (const child of source.content) {
      converted.push(...convertNestedPart(child, depth + 1));
    }
    return converted;
  }
  if (source.type === "base64") {
    const media = parseMediaType(source.media_type);
    if (!media) {
      throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Base64 document blocks must include a valid source.media_type.", "messages");
    }
    if (media.essence === "application/pdf") {
      if (!allowPdf) {
        throw Object.assign(
          unsupportedRequest("ccdx_copilot_messages_content_unsupported", "PDF document blocks are not supported on this Copilot Chat route; use a Copilot Responses model or provide plain-text document content.", "messages"),
          { blockType: "document" },
        );
      }
      const checked = validateBase64Data(source.data, MAX_DOCUMENT_PDF_BYTES, { allowEmpty: false });
      if (checked.error === "too_large") {
        throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Base64 PDF document exceeds the 32 MiB decoded size limit.", "messages");
      }
      if (checked.error) {
        throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Base64 PDF document source.data must be a non-empty valid base64 string.", "messages");
      }
      const nameCandidate = typeof part.title === "string" && part.title.trim()
        ? part.title
        : typeof part.filename === "string" ? part.filename : undefined;
      const parts = [];
      if (typeof part.context === "string" && part.context.trim()) {
        parts.push(makeTextPart(formatDocumentHeader(part.title, part.context)));
      }
      parts.push({
        type: "input_file",
        filename: safePdfFilename(nameCandidate),
        file_data: `data:application/pdf;base64,${checked.data}`,
      });
      return parts;
    }
    if (media.essence.startsWith("text/")) {
      if (media.charset !== null && !UTF8_CHARSETS.has(media.charset)) {
        throw Object.assign(
          unsupportedRequest("ccdx_copilot_messages_content_unsupported", `Unsupported text document charset on this Copilot ${routeLabel} route; only UTF-8 or ASCII text/* base64 documents are supported.`, "messages"),
          { blockType: "document" },
        );
      }
      const checked = validateBase64Data(source.data, MAX_DOCUMENT_TEXT_BYTES, { allowEmpty: true });
      if (checked.error === "too_large") {
        throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Base64 text document exceeds the 16 MiB decoded size limit.", "messages");
      }
      if (checked.error) {
        throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Base64 text document source.data must be a valid base64 string.", "messages");
      }
      let decoded = "";
      if (checked.data.length > 0) {
        try {
          decoded = UTF8_DECODER.decode(Buffer.from(checked.data, "base64"));
        } catch {
          throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Base64 text document source.data is not valid UTF-8 text.", "messages");
        }
      }
      return [makeTextPart(formatDocumentText(decoded, part.title, part.context))];
    }
    throw Object.assign(
      unsupportedRequest(
        "ccdx_copilot_messages_content_unsupported",
        allowPdf
          ? "Unsupported base64 document media_type on this Copilot Responses route; only application/pdf and UTF-8 text/* documents are supported."
          : "Unsupported base64 document media_type on this Copilot Chat route; only UTF-8 text/* documents are supported.",
        "messages",
      ),
      { blockType: "document" },
    );
  }
  if (source.type === "url") {
    throw Object.assign(
      unsupportedRequest(
        "ccdx_copilot_messages_content_unsupported",
        allowPdf
          ? "Remote URL document sources are not supported on this Copilot Responses route; use inline text, content, or base64 documents."
          : "Remote URL document sources are not supported on this Copilot Chat route; use inline text, content, or UTF-8 base64 text documents.",
        "messages",
      ),
      { blockType: "document" },
    );
  }
  const sourceType = safeBlockTypeToken(source.type);
  throw Object.assign(
    unsupportedRequest(
      "ccdx_copilot_messages_content_unsupported",
      allowPdf
        ? `Unsupported document source type (${sourceType}) on this Copilot Responses route; only text, content and base64 sources are supported.`
        : `Unsupported document source type (${sourceType}) on this Copilot Chat route; only text, content and UTF-8 base64 text sources are supported.`,
      "messages",
    ),
    { blockType: "document", sourceType },
  );
}

function inputParts(part, depth = 0) {
  if (part?.type === "text") {
    if (typeof part.text !== "string") {
      throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Text content blocks must include a string text field.", "messages");
    }
    return [textPart(part.text)];
  }
  const source = part?.source;
  if (part?.type === "image" && source?.type === "base64" && typeof source.data === "string" && source.data
    && /^image\/(png|jpeg|gif|webp)$/.test(source.media_type)) {
    return [{ type: "input_image", image_url: `data:${source.media_type};base64,${source.data}`, detail: "auto" }];
  }
  if (part?.type === "image") {
    throw unsupportedRequest("ccdx_copilot_messages_image_unsupported", "Only inline base64 PNG, JPEG, GIF and WebP images are supported on this Copilot Responses route.", "messages");
  }
  if (part?.type === "document") {
    return convertDocumentParts(part, {
      allowPdf: true,
      routeLabel: "Responses",
      makeTextPart: textPart,
      convertNestedPart: inputParts,
      depth,
    });
  }
  if (part?.type === "search_result") {
    return [textPart(formatSearchResultBlock(part))];
  }
  throw unsupportedContentBlock(part, "Responses", "text, inline images, documents, search_result, client tools and web_search");
}

export function toolReferenceText(part) {
  if (!hasId(part?.tool_name)) {
    throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "tool_reference blocks must include a non-empty tool_name.", "messages");
  }
  return `Tool reference: ${part.tool_name}`;
}

function toolResultInputParts(part) {
  if (part?.type === "tool_reference") return [textPart(toolReferenceText(part))];
  return inputParts(part);
}

export function collectLoadedTools(messages) {
  const loaded = new Set();
  if (!Array.isArray(messages)) return loaded;
  for (const message of messages) {
    const role = message?.role;
    if (role !== "user" && role !== "assistant") continue;
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (role === "user" && part?.type === "tool_result" && Array.isArray(part.content)) {
        for (const item of part.content) {
          if (item?.type === "tool_reference" && hasId(item.tool_name)) loaded.add(item.tool_name);
        }
      } else if (role === "assistant" && (part?.type === "tool_use" || part?.type === "server_tool_use") && hasId(part.name)) {
        loaded.add(part.name);
      }
    }
  }
  return loaded;
}

export function summarizeWebSearchToolResult(query, content) {
  const label = query ? ` (${query})` : "";
  if (object(content) && content.type === "web_search_tool_result_error" && hasId(content.error_code)) {
    return `[Web search${label} error: ${content.error_code}]`;
  }
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!object(item) || item.type !== "web_search_result" || !hasId(item.url)) {
        throw unsupportedRequest("ccdx_copilot_messages_assistant_content_unsupported", "web_search_tool_result blocks must contain web_search_result items or a web_search_tool_result_error object.", "messages");
      }
    }
    const lines = content.slice(0, 25).map(item => `- ${typeof item.title === "string" && item.title.trim() ? item.title.trim() : item.url}: ${item.url}`);
    return lines.length ? `[Web search${label} results:\n${lines.join("\n")}]` : `[Web search${label}: no results]`;
  }
  throw unsupportedRequest("ccdx_copilot_messages_assistant_content_unsupported", "web_search_tool_result blocks must contain web_search_result items or a web_search_tool_result_error object.", "messages");
}

function redactedThinking(model, item) {
  if (!hasId(item.id) || !hasId(item.encrypted_content)) throw invalidReply();
  const wrapped = Buffer.from(JSON.stringify([REASONING_STATE_FORMAT, model, item.id, item.encrypted_content]));
  if (wrapped.length > MAX_REPLY_BYTES) throw invalidReply();
  return { type: "redacted_thinking", data: wrapped.toString("base64") };
}

function copilotReasoning(model, data) {
  if (typeof data !== "string" || data.length > 4 * Math.ceil(MAX_REPLY_BYTES / 3)) throw invalidReasoningState();
  const wrapped = Buffer.from(data, "base64");
  if (wrapped.length > MAX_REPLY_BYTES || wrapped.toString("base64") !== data) throw invalidReasoningState();
  let state;
  try { state = JSON.parse(wrapped.toString("utf8")); } catch { throw invalidReasoningState(); }
  if (!Array.isArray(state) || state.length !== 4 || state[0] !== REASONING_STATE_FORMAT || state[1] !== model
    || !hasId(state[2]) || !hasId(state[3])) throw invalidReasoningState();
  return { type: "reasoning", id: state[2], summary: [], encrypted_content: state[3] };
}

function responsesInput(messages, model) {
  const input = [], seen = new Set(), pending = new Set(), pendingServerCalls = new Map(), reasoning = new Set();
  let inAssistantTurn = false;
  for (const message of messages) {
    if (!["user", "assistant", "system"].includes(message?.role)) {
      throw unsupportedRequest("ccdx_copilot_messages_role_unsupported", "Message role must be user, assistant or system.", "messages");
    }
    const role = message.role;
    if (role === "assistant") {
      if (!inAssistantTurn && pending.size) throw invalidTools();
      inAssistantTurn = true;
    } else {
      if (pendingServerCalls.size) throw invalidTools();
      inAssistantTurn = false;
    }
    let content = [];
    const flush = () => {
      if (content.length) input.push({ role, content });
      content = [];
    };
    const turnToolCalls = [];
    for (const part of blocks(message.content, "messages")) {
      if (part?.type === "tool_result" && role === "user") {
        if (!pending.delete(part.tool_use_id) || content.length) throw invalidTools();
        const output = blocks(part.content, "messages").flatMap(toolResultInputParts);
        if (part.is_error) output.unshift(textPart("Tool reported an error."));
        input.push({ type: "function_call_output", call_id: part.tool_use_id, output: output.length ? output : "" });
      } else if (role === "assistant" && part?.type === "tool_use") {
        if (!hasId(part.id) || seen.has(part.id) || !hasId(part.name) || !object(part.input)) throw invalidTools();
        seen.add(part.id);
        turnToolCalls.push(part.id);
        flush();
        input.push({ type: "function_call", call_id: part.id, name: part.name, arguments: JSON.stringify(part.input) });
      } else if (role === "assistant" && part?.type === "server_tool_use") {
        if (!hasId(part.id) || seen.has(part.id) || part.name !== "web_search" || !object(part.input)) throw invalidTools();
        seen.add(part.id);
        pendingServerCalls.set(part.id, typeof part.input.query === "string" ? part.input.query : "");
      } else if (role === "assistant" && part?.type === "web_search_tool_result") {
        if (!hasId(part.tool_use_id) || !pendingServerCalls.has(part.tool_use_id)) throw invalidTools();
        const query = pendingServerCalls.get(part.tool_use_id);
        pendingServerCalls.delete(part.tool_use_id);
        content.push({ type: "output_text", text: summarizeWebSearchToolResult(query, part.content), annotations: [] });
      } else if (role === "assistant" && part?.type === "redacted_thinking") {
        const item = copilotReasoning(model, part.data);
        if (reasoning.has(item.id)) throw invalidReasoningState();
        reasoning.add(item.id);
        flush();
        input.push(item);
      } else {
        if (role !== "assistant" && pending.size) throw invalidTools();
        if (role === "assistant") {
          if (part?.type === "text") {
            if (typeof part.text !== "string") {
              throw unsupportedRequest("ccdx_copilot_messages_content_invalid", "Text content blocks must include a string text field.", "messages");
            }
            content.push({ type: "output_text", text: part.text, annotations: [] });
          } else {
            const blockType = safeBlockTypeToken(part?.type);
            throw Object.assign(
              unsupportedRequest(
                "ccdx_copilot_messages_assistant_content_unsupported",
                `Unsupported assistant block type (${blockType}) on this Copilot Responses route; only text, tool_use, server_tool_use, web_search_tool_result and redacted_thinking are supported.`,
                "messages",
              ),
              { blockType },
            );
          }
        } else {
          content.push(...inputParts(part));
        }
      }
    }
    flush();
    for (const callId of turnToolCalls) pending.add(callId);
  }
  if (pending.size || pendingServerCalls.size) throw invalidTools();
  return input;
}

function normalizeStopSequences(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_STOP_SEQUENCES) {
    throw unsupportedRequest("ccdx_copilot_messages_stop_sequences_invalid", "stop_sequences must be an array of non-empty strings.", "stop_sequences");
  }
  const seen = new Set(), sequences = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_STOP_SEQUENCE_LENGTH) {
      throw unsupportedRequest("ccdx_copilot_messages_stop_sequences_invalid", "stop_sequences must be an array of non-empty strings.", "stop_sequences");
    }
    if (!seen.has(item)) {
      seen.add(item);
      sequences.push(item);
    }
  }
  return sequences;
}

function findStopSequence(text, stopSequences) {
  if (!text || !stopSequences.length) return null;
  let best = null;
  for (const sequence of stopSequences) {
    const start = text.indexOf(sequence);
    if (start < 0) continue;
    const end = start + sequence.length;
    if (!best || end < best.end || (end === best.end && start < best.start)) {
      best = { start, end, sequence };
    }
  }
  return best;
}

function normalizeWebSearchDomains(value, fieldName) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", `${fieldName} on web_search must be an array of domain strings.`, "tools");
  }
  const seen = new Set(), domains = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", `${fieldName} on web_search must contain only non-empty domain strings.`, "tools");
    }
    const domain = item.trim().toLowerCase();
    if (!domain || domain.length > 512 || domain.includes("://") || /\s/.test(domain) || !/^[a-z0-9][a-z0-9.-]*(?:\/[^\s]*)?$/i.test(domain)) {
      throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", `${fieldName} on web_search contains an invalid domain entry.`, "tools");
    }
    if (!seen.has(domain)) {
      seen.add(domain);
      domains.push(domain);
    }
  }
  return domains;
}

function normalizeWebSearchTool(tool) {
  if (tool.name !== "web_search") {
    throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", 'Built-in web_search_20250305 tool must use name "web_search".', "tools");
  }
  if (tool.defer_loading !== undefined && typeof tool.defer_loading !== "boolean") {
    throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", "Tool defer_loading must be a boolean when provided.", "tools");
  }
  const allowedDomains = normalizeWebSearchDomains(tool.allowed_domains, "allowed_domains");
  const blockedDomains = normalizeWebSearchDomains(tool.blocked_domains, "blocked_domains");
  if (allowedDomains.length && blockedDomains.length) {
    throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", "web_search cannot specify both allowed_domains and blocked_domains.", "tools");
  }
  if (blockedDomains.length) {
    throw unsupportedRequest("ccdx_copilot_messages_web_search_policy_unsupported", "blocked_domains cannot be enforced on this Copilot Responses route.", "tools");
  }
  if (tool.max_uses !== undefined && tool.max_uses !== null && (!Number.isSafeInteger(tool.max_uses) || tool.max_uses < 1)) {
    throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", "web_search max_uses must be a positive integer.", "tools");
  }
  let userLocation;
  if (tool.user_location !== undefined && tool.user_location !== null) {
    if (!object(tool.user_location) || tool.user_location.type !== "approximate"
      || Object.keys(tool.user_location).some(key => !USER_LOCATION_KEYS.has(key))) {
      throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", "web_search user_location must be an approximate location object.", "tools");
    }
    const loc = { type: "approximate" };
    for (const key of ["city", "region", "country", "timezone"]) {
      const val = tool.user_location[key];
      if (val === undefined || val === null) continue;
      if (typeof val !== "string") {
        throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", `web_search user_location.${key} must be a string.`, "tools");
      }
      if (val.trim()) loc[key] = val.trim();
    }
    userLocation = loc;
  }
  return {
    kind: "web_search",
    name: "web_search",
    deferLoading: tool.defer_loading === true,
    maxUses: tool.max_uses ?? undefined,
    nativeTool: {
      type: "web_search",
      ...(allowedDomains.length ? { filters: { allowed_domains: allowedDomains } } : {}),
      ...(userLocation ? { user_location: userLocation } : {}),
    },
  };
}

function responsesBody(body, reasoningEfforts) {
  const thinking = body.thinking?.type;
  if (thinking && !["adaptive", "disabled"].includes(thinking)) {
    throw unsupportedRequest("ccdx_copilot_messages_thinking_unsupported", "This Copilot Responses model only supports adaptive or disabled thinking configuration.", "thinking");
  }
  if (body.output_config?.format) {
    throw unsupportedRequest("ccdx_copilot_messages_output_format_unsupported", "Structured output_config.format is not supported on this Copilot Responses route.", "output_config.format");
  }
  const stopSequences = normalizeStopSequences(body.stop_sequences);
  if (body.top_k !== undefined) {
    throw unsupportedRequest("ccdx_copilot_messages_top_k_unsupported", "top_k is not supported on this Copilot Responses route.", "top_k");
  }
  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    throw unsupportedRequest("ccdx_copilot_messages_tools_invalid", "tools must be an array of tool definitions.", "tools");
  }
  // Adaptive thinking alone leaves the upstream default in place.
  const effort = reasoningEfforts.length ? body.output_config?.effort : undefined;
  if (effort !== undefined && !reasoningEfforts.includes(effort))
    throw Object.assign(httpError("This model does not declare the selected reasoning level. Choose a supported level.", 400), { code: "ccdx_api_effort_unavailable", errorType: "invalid_request_error", param: "output_config.effort" });
  const system = blocks(body.system, "system");
  if (system.some(part => part?.type !== "text" || typeof part.text !== "string")) {
    throw unsupportedRequest("ccdx_copilot_messages_system_unsupported", "System prompts on this Copilot Responses route must contain only text blocks.", "system");
  }
  let webSearchCount = 0, customWebSearchNamed = false;
  const normalizedTools = body.tools?.map(tool => {
    if (tool?.type === WEB_SEARCH_TOOL_TYPE) {
      webSearchCount += 1;
      if (webSearchCount > 1 || customWebSearchNamed) {
        throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", "Duplicate web_search tool definitions are not supported.", "tools");
      }
      return normalizeWebSearchTool(tool);
    }
    if ((tool?.type && tool.type !== "custom") || !hasId(tool?.name) || !object(tool.input_schema)
      || (tool.defer_loading !== undefined && typeof tool.defer_loading !== "boolean")) {
      throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", "Only custom client tools with a name and object input_schema or web_search_20250305 are supported on this Copilot Responses route.", "tools");
    }
    if (tool.name === "web_search") {
      customWebSearchNamed = true;
      if (webSearchCount > 0) {
        throw unsupportedRequest("ccdx_copilot_messages_tool_unsupported", "Duplicate web_search tool definitions are not supported.", "tools");
      }
    }
    return {
      kind: "function",
      name: tool.name,
      deferLoading: tool.defer_loading === true,
      nativeTool: {
        type: "function",
        name: tool.name,
        parameters: tool.input_schema,
        strict: tool.strict === true,
        ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      },
    };
  });
  const loadedTools = normalizedTools?.some(item => item.deferLoading) ? collectLoadedTools(body.messages) : null;
  const activeDefs = normalizedTools?.filter(item => !item.deferLoading || loadedTools.has(item.name));
  const tools = activeDefs?.map(item => item.nativeTool);
  const activeWebSearch = activeDefs?.find(item => item.kind === "web_search") || null;
  const choice = body.tool_choice;
  if (choice) {
    const validChoice = choice.type === "tool"
      ? Boolean(activeDefs?.some(item => item.name === choice.name))
      : choice.type === "any"
        ? Boolean(activeDefs?.length)
        : Object.hasOwn(toolChoices, choice.type);
    if (!validChoice) {
      throw unsupportedRequest("ccdx_copilot_messages_tool_choice_unsupported", "Unsupported tool_choice for this Copilot Responses route.", "tool_choice");
    }
  }
  const systemText = system.length ? system.map(part => part.text).join("\n\n") : "";
  const promoteDeveloperInstructions = Boolean(systemText)
    && typeof body.model === "string"
    && /^gpt-6\.(?:2-(?:sol|astra)|3-astra)(?:$|-)/i.test(body.model);
  const input = responsesInput(body.messages, body.model);
  if (promoteDeveloperInstructions) {
    input.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text: systemText }] });
  }
  const nativeToolChoice = choice
    ? choice.type === "tool"
      ? activeWebSearch && choice.name === "web_search"
        ? { type: "web_search" }
        : { type: "function", name: choice.name }
      : toolChoices[choice.type]
    : undefined;
  const native = { model: body.model, input, store: false, stream: body.stream === true,
    include: activeWebSearch ? ["reasoning.encrypted_content", "web_search_call.action.sources"] : ["reasoning.encrypted_content"],
    ...(effort === undefined ? {} : { reasoning: { effort } }),
    ...(systemText && !promoteDeveloperInstructions ? { instructions: systemText } : {}),
    ...(body.max_tokens === undefined ? {} : { max_output_tokens: body.max_tokens }),
    ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
    ...(body.top_p === undefined ? {} : { top_p: body.top_p }),
    ...(activeWebSearch?.maxUses !== undefined ? { max_tool_calls: activeWebSearch.maxUses } : {}),
    ...(tools?.length ? { tools, parallel_tool_calls: !choice?.disable_parallel_tool_use,
      ...(nativeToolChoice !== undefined ? { tool_choice: nativeToolChoice } : {}) } : {}),
  };
  return { native, stopSequences, allowWebSearch: Boolean(activeWebSearch) };
}

const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
function usageFor(value, webSearchRequests = 0) {
  const out = {};
  if (object(value)) {
    const input = tokenCount(value.input_tokens);
    const output = tokenCount(value.output_tokens);
    const cachedRaw = tokenCount(value.input_tokens_details?.cached_tokens);
    const cached = input !== undefined && cachedRaw !== undefined ? Math.min(input, cachedRaw) : undefined;
    if (input !== undefined) out.input_tokens = input - (cached || 0);
    if (output !== undefined) out.output_tokens = output;
    if (cached !== undefined) out.cache_read_input_tokens = cached;
  }
  if (webSearchRequests > 0) {
    out.server_tool_use = { web_search_requests: webSearchRequests };
  }
  return out;
}
const messageHead = (model, id) => ({ id, model, type: "message", role: "assistant", content: [], stop_reason: null, stop_sequence: null });
const responseContentKey = (item, contentIndex) => item + ":" + contentIndex;
const reasoningKey = id => "reasoning:" + id;

function safeHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function fallbackUrlTitle(href) {
  try {
    const parsed = new URL(href);
    const pathname = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") : "";
    return (parsed.hostname + pathname).slice(0, 400) || href;
  } catch {
    return href;
  }
}

function webSearchCallOutcome(item, incomplete) {
  const status = item?.status;
  if (status === "failed") return "failed";
  if (status === "completed" || status === undefined) return "completed";
  if (status === "in_progress" || status === "searching" || status === "incomplete") {
    if (incomplete) return "skip";
    if (status === "incomplete") return "failed";
    throw invalidReply();
  }
  throw invalidReply();
}

function webSearchErrorCode(item) {
  const raw = typeof item?.error_code === "string"
    ? item.error_code
    : typeof item?.error?.code === "string"
      ? item.error.code
      : "";
  return WEB_SEARCH_ERROR_CODES.has(raw) ? raw : "unavailable";
}

function collectMessageCitations(item) {
  const citations = new Map();
  if (item?.type !== "message" || !Array.isArray(item.content)) return citations;
  for (const part of item.content) {
    if (!Array.isArray(part?.annotations)) continue;
    for (const annotation of part.annotations) {
      if (annotation?.type !== "url_citation") continue;
      const href = safeHttpUrl(annotation.url);
      if (!href || citations.has(href)) continue;
      const title = typeof annotation.title === "string" && annotation.title.trim() ? annotation.title.trim() : "";
      citations.set(href, title);
    }
  }
  return citations;
}

function collectWebSearchCitations(output) {
  const citationTitles = new Map();
  const attributableCitations = new Map();
  const completedSearchIndices = [];
  for (const [index, item] of output.entries()) {
    if (item?.type === "web_search_call") {
      if (item.status === undefined || item.status === "completed") completedSearchIndices.push(index);
      continue;
    }
    if (item?.type !== "message") continue;
    const citations = collectMessageCitations(item);
    for (const [href, title] of citations) {
      if (title && !citationTitles.has(href)) citationTitles.set(href, title);
    }
    // OpenAI url_citation annotations do not identify which web_search_call produced them.
    // Only attribute a message's citations to a completed search when it is the sole completed
    // search preceding that message.
    if (citations.size && completedSearchIndices.length === 1) {
      const ownerIndex = completedSearchIndices[0];
      let target = attributableCitations.get(ownerIndex);
      if (!target) {
        target = new Map();
        attributableCitations.set(ownerIndex, target);
      }
      for (const [href, title] of citations) {
        if (!target.has(href)) target.set(href, title);
        else if (title && !target.get(href)) target.set(href, title);
      }
    }
  }
  return { citationTitles, attributableCitations };
}

function webSearchBlocks(responseId, index, item, citationTitles, fallbackCitations, failed) {
  const srvId = typeof item.id === "string" && SERVER_TOOL_ID_PATTERN.test(item.id)
    ? item.id
    : "srvtoolu_" + createHash("sha256").update(`${responseId || ""}:${index}:${item.id || ""}`).digest("base64url").replace(/-/g, "_");
  const action = object(item.action) ? item.action : {};
  const query = typeof action.query === "string"
    ? action.query
    : Array.isArray(action.queries) && typeof action.queries[0] === "string"
      ? action.queries[0]
      : typeof action.url === "string"
        ? action.url
        : "";
  if (failed) {
    return {
      srvId,
      blocks: [
        { block: { type: "server_tool_use", id: srvId, name: "web_search", input: { query } } },
        {
          block: {
            type: "web_search_tool_result",
            tool_use_id: srvId,
            content: { type: "web_search_tool_result_error", error_code: webSearchErrorCode(item) },
          },
        },
      ],
    };
  }
  const seenUrls = new Set(), results = [];
  for (const source of Array.isArray(action.sources) ? action.sources : []) {
    const href = safeHttpUrl(source?.url);
    if (!href || seenUrls.has(href)) continue;
    seenUrls.add(href);
    const title = (typeof source?.title === "string" && source.title.trim())
      || citationTitles.get(href)
      || fallbackUrlTitle(href);
    results.push({
      type: "web_search_result",
      title,
      url: href,
      encrypted_content: "",
      page_age: typeof source?.page_age === "string" ? source.page_age : null,
    });
  }
  if (!results.length && fallbackCitations?.size) {
    for (const [href, title] of fallbackCitations) {
      if (seenUrls.has(href)) continue;
      seenUrls.add(href);
      results.push({
        type: "web_search_result",
        title: title || citationTitles.get(href) || fallbackUrlTitle(href),
        url: href,
        encrypted_content: "",
        page_age: null,
      });
    }
  }
  return {
    srvId,
    blocks: [
      { block: { type: "server_tool_use", id: srvId, name: "web_search", input: { query } } },
      { block: { type: "web_search_tool_result", tool_use_id: srvId, content: results } },
    ],
  };
}

function responseResult(response, model, declaredTools, previousCalls, fragments = new Map(), stopSequences = [], allowWebSearch = false) {
  const incomplete = response?.status === "incomplete";
  const reason = response?.incomplete_details?.reason;
  if (!Array.isArray(response?.output) || (response.status !== "completed" &&
    !(incomplete && ["max_output_tokens", "content_filter"].includes(reason)))) throw invalidReply();
  const result = [], calls = new Set(), serverCalls = new Set(), reasoning = new Set();
  const webSearchCitations = allowWebSearch && response.output.some(item => item?.type === "web_search_call")
    ? collectWebSearchCitations(response.output)
    : null;
  let refusal = false, webSearchRequests = 0;
  for (const [index, item] of response.output.entries()) {
    if (item?.type === "reasoning") {
      if (item.encrypted_content) {
        if (reasoning.has(item.id)) throw invalidReply();
        reasoning.add(item.id);
        result.push({ key: reasoningKey(item.id), block: redactedThinking(model, item) });
      }
    } else if (item?.type === "web_search_call") {
      if (!allowWebSearch) throw invalidReply();
      const outcome = webSearchCallOutcome(item, incomplete);
      if (outcome === "skip") continue;
      const failed = outcome === "failed";
      const translated = webSearchBlocks(
        response.id,
        index,
        item,
        webSearchCitations.citationTitles,
        failed ? null : webSearchCitations.attributableCitations.get(index),
        failed,
      );
      if (serverCalls.has(translated.srvId) || previousCalls.has(translated.srvId) || serverCalls.size >= 128) throw invalidReply();
      serverCalls.add(translated.srvId);
      if (!failed) webSearchRequests += 1;
      result.push(...translated.blocks);
    } else if (item?.type === "message") {
      if (item.role !== "assistant" || !Array.isArray(item.content)) throw invalidReply();
      for (const [partIndex, part] of item.content.entries()) {
        if (part?.type === "refusal") refusal = true;
        const text = part?.type === "output_text" ? part.text : part?.type === "refusal" ? part.refusal : undefined;
        if (typeof text !== "string") throw invalidReply();
        const key = responseContentKey(item.id ?? index, partIndex);
        const fallbackKey = responseContentKey(index, partIndex);
        if (stopSequences.length && part?.type === "output_text") {
          const match = findStopSequence(text, stopSequences);
          if (match) {
            const truncated = text.slice(0, match.start);
            if (truncated) {
              result.push({ key, fallbackKey, block: { type: "text", text: truncated } });
            }
            // Executable tool calls emitted before a stop sequence must take precedence
            // so the Claude Messages client executes them instead of leaving an unclosed turn.
            const stop = calls.size ? "tool_use" : "stop_sequence";
            const stopSequence = calls.size ? null : match.sequence;
            return {
              result,
              stop,
              stopSequence,
              rawUsage: object(response.usage) ? response.usage : null,
              webSearchRequests,
              usage: usageFor(response.usage, webSearchRequests),
            };
          }
        }
        result.push({
          key,
          fallbackKey,
          ...(part?.type === "refusal" ? { refusal: true } : {}),
          block: { type: "text", text },
        });
      }
    } else if (item?.type === "function_call") {
      // An incomplete request cannot deliver a runnable tool invocation.
      if (incomplete) continue;
      const state = fragments.get(item.id);
      const raw = item.arguments || state?.done || state?.parts.join("");
      let input;
      try { if (typeof raw === "string" && Buffer.byteLength(raw) <= MAX_TOOL_BYTES) input = JSON.parse(raw); } catch {}
      if (!object(input) || !hasId(item.call_id) || !declaredTools.has(item.name)
        || calls.has(item.call_id) || previousCalls.has(item.call_id) || calls.size >= 128) throw invalidReply();
      calls.add(item.call_id);
      result.push({ block: { type: "tool_use", id: item.call_id, name: item.name, input } });
    } else throw invalidReply();
  }
  const stop = incomplete ? reason === "max_output_tokens" ? "max_tokens" : "refusal"
    : calls.size ? "tool_use" : refusal ? "refusal" : "end_turn";
  return {
    result,
    stop,
    stopSequence: null,
    rawUsage: object(response.usage) ? response.usage : null,
    webSearchRequests,
    usage: usageFor(response.usage, webSearchRequests),
  };
}

async function* translateEvents(upstream, model, declaredTools, previousCalls, { signal, now = Date.now, keepaliveMs = DEFAULT_KEEPALIVE_MS, stopSequences = [], allowWebSearch = false } = {}) {
  const encoder = new TextEncoder();
  const holdback = stopSequences.length ? Math.max(...stopSequences.map(seq => seq.length)) - 1 : 0;
  let lastEmitAt = now();
  const emit = (type, fields = {}) => {
    lastEmitAt = now();
    return encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  };
  const message = messageHead(model, "msg_" + randomUUID());
  const fragments = new Map(), streamed = new Map(), streamedAliases = new Set(), deferred = new Map(), deferredAliases = new Map(), matchedKeys = new Set(), pendingReasoning = new Set();
  let index = 0, active, lastDeferredKey, final, failedEvent, matchedStopSequence = null, deferredStopSequence = null, observedUsage, started = false, accepted = false, bytes = 0, deferText = false;
  const start = () => emit("message_start", { message: { ...message, usage: usageFor(observedUsage) } });
  const hasText = state => Boolean(state && (state.pending.length > 0 || state.parts.some(part => part.length > 0)));
  const trimDeferredAfter = stopKey => {
    let drop = false;
    for (const key of [...deferred.keys()]) {
      if (drop) deferred.delete(key);
      else if (key === stopKey) drop = true;
    }
  };
  const recordDoneText = (key, fallbackKey, text) => {
    if (typeof text !== "string" || !text.length || deferredStopSequence !== null) return;
    if (streamed.has(key) || streamedAliases.has(key) || (fallbackKey && (streamed.has(fallbackKey) || streamedAliases.has(fallbackKey)))) {
      const match = stopSequences.length ? findStopSequence(text, stopSequences) : null;
      if (match) {
        if (active && (active.key === key || (fallbackKey && active.key === fallbackKey))) {
          const emitted = active.parts.join("");
          if (text.startsWith(emitted + active.pending) && emitted.length <= match.start) {
            active.pending = text.slice(emitted.length, match.start);
          }
        }
        deferred.clear();
        deferredStopSequence = match.sequence;
        deferText = true;
      }
      return;
    }
    const existingKey = deferred.has(key)
      ? key
      : fallbackKey && deferred.has(fallbackKey)
        ? fallbackKey
        : deferredAliases.get(key) || (fallbackKey ? deferredAliases.get(fallbackKey) : undefined);
    let state = existingKey ? deferred.get(existingKey) : undefined;
    if (hasText(state)) {
      const current = state.parts.join("") + state.pending;
      if (text.startsWith(current) && text.length > current.length) {
        const { matched } = appendWithStop(state, text.slice(current.length));
        if (matched !== null) {
          deferredStopSequence = matched;
          trimDeferredAfter(existingKey);
        }
      } else {
        const match = stopSequences.length ? findStopSequence(text, stopSequences) : null;
        if (match) {
          const prefix = text.slice(0, match.start);
          state.parts = prefix ? [prefix] : [];
          state.pending = "";
          deferredStopSequence = match.sequence;
          trimDeferredAfter(existingKey);
        }
      }
      return;
    }
    if (!state) {
      state = { parts: [], pending: "" };
      deferred.set(key, state);
      lastDeferredKey = null;
    }
    if (fallbackKey && fallbackKey !== key) {
      deferredAliases.set(fallbackKey, existingKey || key);
      deferredAliases.set(key, existingKey || key);
    }
    deferText = true;
    const { matched } = appendWithStop(state, text);
    if (matched !== null) {
      deferredStopSequence = matched;
      trimDeferredAfter(existingKey || key);
    }
  };
  const appendWithStop = (state, delta) => {
    if (!stopSequences.length) {
      state.parts.push(delta);
      return { emitText: delta, matched: null };
    }
    const candidate = state.pending + delta;
    const match = findStopSequence(candidate, stopSequences);
    if (match) {
      const emitText = candidate.slice(0, match.start);
      state.pending = "";
      if (emitText) state.parts.push(emitText);
      return { emitText, matched: match.sequence };
    }
    let safeLen = candidate.length - holdback;
    if (safeLen > 0 && safeLen < candidate.length) {
      const lastCode = candidate.charCodeAt(safeLen - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) safeLen -= 1;
    }
    if (safeLen > 0) {
      const emitText = candidate.slice(0, safeLen);
      state.pending = candidate.slice(safeLen);
      state.parts.push(emitText);
      return { emitText, matched: null };
    }
    state.pending = candidate;
    return { emitText: "", matched: null };
  };
  function* flushActivePending() {
    if (!active?.pending) return;
    if (!started) { yield start(); started = true; }
    if (!active.blockStarted) {
      active.blockStarted = true;
      yield emit("content_block_start", { index, content_block: { type: "text", text: "" } });
    }
    const tail = active.pending;
    active.pending = "";
    active.parts.push(tail);
    yield emit("content_block_delta", { index, delta: { type: "text_delta", text: tail } });
  }
  function* flushDeferredText() {
    const blocks = [];
    for (const [key, state] of deferred) {
      const text = state.parts.join("") + state.pending;
      state.pending = "";
      if (text) blocks.push({ key, parts: [text], text });
    }
    deferred.clear();
    if (!blocks.length) return;
    if (!started) { yield start(); started = true; }
    if (active?.blockStarted) { yield emit("content_block_stop", { index: index++ }); active = null; }
    else active = null;
    for (const { key, parts, text } of blocks) {
      yield emit("content_block_start", { index, content_block: { type: "text", text: "" } });
      yield emit("content_block_delta", { index, delta: { type: "text_delta", text } });
      yield emit("content_block_stop", { index: index++ });
      streamed.set(key, { parts, pending: "" });
    }
  }
  try {
    for await (const data of webSseData(upstream)) {
      if (data === "[DONE]") break;
      bytes += Buffer.byteLength(data);
      if (bytes > MAX_REPLY_BYTES) throw invalidReply();
      const event = JSON.parse(data);
      if (!object(event)) throw invalidReply();
      const eventUsage = event.response?.usage || event.usage;
      if (object(eventUsage) && Object.keys(usageFor(eventUsage)).length) observedUsage = eventUsage;
      const type = event.type;
      if (type === "response.completed" || type === "response.incomplete") {
        final = responseResult(event.response, model, declaredTools, previousCalls, fragments, stopSequences, allowWebSearch);
        for (const [key, state] of streamed) {
          const match = final.result.find(item => item.key === key || item.fallbackKey === key);
          if (!match || matchedKeys.has(match.key) || match.block.text !== state.parts.join("") + state.pending) throw invalidReply();
          matchedKeys.add(match.key);
        }
        deferred.clear();
        deferredAliases.clear();
        accepted = true;
        sourceResponseAccepted(upstream);
        break;
      }
      if (type === "response.failed" || type === "error" || (!type && event.error)) {
        const upstreamError = extractUpstreamError(event);
        observeSourceStreamFailure(upstream, admissionStreamError(upstreamError));
        failedEvent = sanitizeUpstreamError(upstreamError, { fallbackMessage: RESPONSES_UPSTREAM_FAILED_MESSAGE });
        break;
      }
      if ((type === "response.output_item.added" || type === "response.output_item.done") && event.item?.type === "reasoning") {
        const key = event.item.id ?? event.output_index;
        if (type === "response.output_item.added") pendingReasoning.add(key);
        else pendingReasoning.delete(key);
        // Intermediate ciphertext can differ from the final replayable state.
        if (event.item.encrypted_content) deferText = true;
      }
      if ((type === "response.output_item.added" || type === "response.output_item.done")
        && (event.item?.type === "function_call" || event.item?.type === "web_search_call")) {
        deferText = true;
      }
      if (typeof type === "string" && type.startsWith("response.web_search_call.")) {
        deferText = true;
      }
      if (type === "response.function_call_arguments.delta" || type === "response.function_call_arguments.done") {
        if (deferredStopSequence === null || hasId(event.item_id)) {
          if (!hasId(event.item_id)) throw invalidReply();
          const args = fragments.get(event.item_id) || { parts: [], done: "" };
          if (type.endsWith(".delta") && typeof event.delta === "string") args.parts.push(event.delta);
          if (type.endsWith(".done") && typeof event.arguments === "string") args.done = event.arguments;
          fragments.set(event.item_id, args);
          deferText = true;
        }
      }
      if (type === "response.output_text.done") {
        const contentIndex = event.content_index ?? 0;
        const key = responseContentKey(event.item_id ?? event.output_index ?? 0, contentIndex);
        const fallbackKey = event.output_index !== undefined ? responseContentKey(event.output_index, contentIndex) : null;
        recordDoneText(key, fallbackKey, event.text);
        if (keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
          if (!started) { yield start(); started = true; }
          yield emit("ping");
        }
        continue;
      }
      if (type === "response.output_item.done" && event.item?.type === "message" && event.item.role === "assistant" && Array.isArray(event.item.content)) {
        for (const [partIndex, part] of event.item.content.entries()) {
          if (deferredStopSequence !== null) break;
          if (part?.type !== "output_text") continue;
          const key = responseContentKey(event.item.id ?? event.output_index ?? 0, partIndex);
          const fallbackKey = event.output_index !== undefined ? responseContentKey(event.output_index, partIndex) : null;
          recordDoneText(key, fallbackKey, part.text);
        }
        if (keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
          if (!started) { yield start(); started = true; }
          yield emit("ping");
        }
        continue;
      }
      if (type === "response.output_text.delta" && pendingReasoning.size) deferText = true;
      if (type === "response.output_text.delta" && (deferText || deferredStopSequence !== null)) {
        if (deferredStopSequence === null) {
          if (typeof event.delta !== "string") throw invalidReply();
          const contentIndex = event.content_index ?? 0;
          const key = responseContentKey(event.item_id ?? event.output_index ?? 0, contentIndex);
          const fallbackKey = event.output_index !== undefined ? responseContentKey(event.output_index, contentIndex) : null;
          if (lastDeferredKey !== key) {
            if (streamed.has(key) || deferred.has(key)) throw invalidReply();
            deferred.set(key, { parts: [], pending: "" });
            if (fallbackKey && fallbackKey !== key) {
              deferredAliases.set(fallbackKey, key);
              deferredAliases.set(key, key);
            }
            lastDeferredKey = key;
          }
          const { matched } = appendWithStop(deferred.get(key), event.delta);
          if (matched !== null) deferredStopSequence = matched;
        }
        if (keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
          if (!started) { yield start(); started = true; }
          yield emit("ping");
        }
        continue;
      }
      if (type !== "response.output_text.delta") {
        if (keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
          if (!started) { yield start(); started = true; }
          yield emit("ping");
        }
        continue;
      }
      if (typeof event.delta !== "string") throw invalidReply();
      const contentIndex = event.content_index ?? 0;
      const key = responseContentKey(event.item_id ?? event.output_index ?? 0, contentIndex);
      const fallbackKey = event.output_index !== undefined ? responseContentKey(event.output_index, contentIndex) : null;
      if (active?.key !== key) {
        if (streamed.has(key)) throw invalidReply();
        yield* flushActivePending();
        if (active?.blockStarted) yield emit("content_block_stop", { index: index++ });
        active = { key, parts: [], pending: "", blockStarted: false };
        streamed.set(key, active);
        if (fallbackKey && fallbackKey !== key) streamedAliases.add(fallbackKey);
      }
      const { emitText, matched } = appendWithStop(active, event.delta);
      if (!stopSequences.length || emitText) {
        if (!started) { yield start(); started = true; }
        if (!active.blockStarted) {
          active.blockStarted = true;
          yield emit("content_block_start", { index, content_block: { type: "text", text: "" } });
        }
        yield emit("content_block_delta", { index, delta: { type: "text_delta", text: emitText } });
      } else if (matched === null && keepaliveMs > 0 && now() - lastEmitAt >= keepaliveMs) {
        if (!started) { yield start(); started = true; }
        yield emit("ping");
      }
      if (matched !== null) {
        matchedStopSequence = matched;
        accepted = true;
        sourceResponseAccepted(upstream);
        break;
      }
    }
    if (signal?.aborted) throw abortError(signal);
    if (failedEvent) {
      await cancelSourceResponse(upstream);
      settleSourceResponse(upstream, false);
      yield* flushActivePending();
      yield* flushDeferredText();
      yield emit("error", { error: failedEvent.error });
      return;
    }
    if (matchedStopSequence !== null) {
      await cancelSourceResponse(upstream);
      settleSourceResponse(upstream, true);
      if (!started) { yield start(); started = true; }
      yield* flushActivePending();
      if (active?.blockStarted) { yield emit("content_block_stop", { index: index++ }); active = null; }
      else active = null;
      yield emit("message_delta", { delta: { stop_reason: "stop_sequence", stop_sequence: matchedStopSequence }, usage: usageFor(observedUsage) });
      yield emit("message_stop");
      return;
    }
    if (!final) throw incompleteStreamError();
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, true);
    if (!started) { yield start(); started = true; }
    yield* flushActivePending();
    if (active?.blockStarted) { yield emit("content_block_stop", { index: index++ }); active = null; }
    else active = null;
    for (const { key, block } of final.result) {
      if (matchedKeys.has(key)) continue;
      if (block.type === "redacted_thinking" || block.type === "web_search_tool_result") {
        yield emit("content_block_start", { index, content_block: block });
        yield emit("content_block_stop", { index: index++ });
        continue;
      }
      const tool = block.type === "tool_use" || block.type === "server_tool_use";
      yield emit("content_block_start", { index, content_block: tool ? { ...block, input: {} } : { ...block, text: "" } });
      yield emit("content_block_delta", { index, delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } });
      yield emit("content_block_stop", { index: index++ });
    }
    const finalUsage = usageFor(final.rawUsage && Object.keys(usageFor(final.rawUsage)).length ? final.rawUsage : observedUsage, final.webSearchRequests);
    yield emit("message_delta", { delta: { stop_reason: final.stop, stop_sequence: final.stopSequence }, usage: finalUsage });
    yield emit("message_stop");
  } catch (error) {
    if (signal?.aborted) throw error;
    sourceResponseFailed(upstream);
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, false);
    yield* flushActivePending();
    yield* flushDeferredText();
    yield emit("error", { error: classifyBridgeStreamError(error, invalidReply()) });
  } finally {
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, accepted);
  }
}

export async function copilotResponsesMessages(client, body, { reasoningEfforts = [], ...options } = {}) {
  const cancellation = body.stream ? new AbortController() : null;
  const signal = cancellation && options.signal
    ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation?.signal ?? options.signal;
  const { native, stopSequences, allowWebSearch } = responsesBody(body, reasoningEfforts);
  // Claude App's discovery probe is identified by the Messages gateway.
  // Copilot Responses requires at least 16, even for this diagnostic request.
  if (options.onClaudeHealthProbe && typeof native.max_output_tokens === "number" && native.max_output_tokens < 16) native.max_output_tokens = 16;
  const declaredTools = new Set(native.tools?.filter(tool => tool.type === "function").map(tool => tool.name));
  const previousCalls = new Set(native.input.filter(item => item.type === "function_call").map(item => item.call_id));
  const upstream = await client.responses(native, { ...options, signal });
  markUpstreamHeaders(upstream.status);
  if (native.reasoning) markRequestObservation({ reasoning_effort_sent: native.reasoning.effort });
  if (!upstream.ok) {
    notifyUpstreamErrorHeaders(upstream, options.onUpstreamErrorHeaders);
    return translateUpstreamErrorResponse(upstream, {
      signal: options.signal,
      label: "Copilot Responses error reply",
      fallbackMessage: RESPONSES_UPSTREAM_FAILED_MESSAGE,
      errorBodyTimeoutMs: options.errorBodyTimeoutMs,
    });
  }
  holdSourceResponse(upstream);
  if (body.stream) {
    const events = translateEvents(upstream, body.model, declaredTools, previousCalls, {
      signal,
      now: typeof options.now === "function" ? options.now : Date.now,
      keepaliveMs: Number.isFinite(options.keepaliveMs) ? options.keepaliveMs : DEFAULT_KEEPALIVE_MS,
      stopSequences,
      allowWebSearch,
    });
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
    let response;
    try {
      response = JSON.parse(await readBoundedResponseText(upstream, {
        maxBytes: MAX_REPLY_BYTES, signal: options.signal, label: "Copilot Responses reply",
      }));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      sourceResponseFailed(upstream);
      if (error instanceof SyntaxError) throw invalidReply();
      if (error?.code && Number.isInteger(error?.statusCode)) throw error;
      throw classifyBridgeBodyError(error);
    }
    if (response?.status === "failed" || response?.type === "error" || (object(response) && response.error)) {
      const upstreamError = extractUpstreamError(response);
      observeSourceStreamFailure(upstream, admissionStreamError(upstreamError));
      const mapped = sanitizeUpstreamError(upstreamError, { fallbackMessage: RESPONSES_UPSTREAM_FAILED_MESSAGE });
      return tagBridgedUpstreamResponse(
        Response.json({ type: "error", error: mapped.error }, {
          status: mapped.status,
          headers: bridgeResponseHeaders(upstream.headers, "application/json"),
        }),
        { upstreamStatus: upstream.status, origin: "upstream_response" },
      );
    }
    let reply;
    try {
      reply = responseResult(response, body.model, declaredTools, previousCalls, undefined, stopSequences, allowWebSearch);
    } catch (error) {
      sourceResponseFailed(upstream);
      throw error;
    }
    accepted = true;
    sourceResponseAccepted(upstream);
    return Response.json({ ...messageHead(body.model, response.id || "msg_" + randomUUID()),
      content: reply.result.map(item => item.block), usage: reply.usage,
      stop_reason: reply.stop, stop_sequence: reply.stopSequence },
      { headers: bridgeResponseHeaders(upstream.headers, "application/json") });
  } finally {
    await cancelSourceResponse(upstream);
    settleSourceResponse(upstream, accepted);
  }
}

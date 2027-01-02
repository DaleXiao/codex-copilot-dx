import { createHash } from "node:crypto";
import { webSseData } from "./stream.mjs";
import { MAX_UPSTREAM_CHAT_SUCCESS_BODY_BYTES } from "./http-transport.mjs";
import { createChatToolCallSlotResolver, ToolArgumentDeltaGuard, upstreamChatStreamError } from "./stream-contract.mjs";
import { observeSourceStreamFailure } from "./source-admission.mjs";
import { sourceResponseAccepted, sourceResponseFailed } from "./source-response.mjs";
import { chatOutputParts } from "./chat-output-parts.mjs";
import { MAX_OPAQUE_LENGTH } from "./antigravity-opaque-reasoning.mjs";
import { isZeroTotalChatUsage } from "./usage-normalization.mjs";
import { isGemini4OrLaterModelId } from "./models.mjs";
import { normalizeGeminiThinkingLevel } from "./gemini-compat.mjs";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const names = /^[A-Za-z0-9_-]{1,64}$/;
const types = new Set(["OBJECT", "ARRAY", "STRING", "NUMBER", "INTEGER", "BOOLEAN", "NULL"]);
const schemaChildren = new Set(["items", "additionalProperties", "unevaluatedProperties", "additionalItems",
  "unevaluatedItems", "not", "if", "then", "else", "contains", "propertyNames", "contentSchema"]);
const schemaMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const schemaLists = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const chatPartFields = new Set(["text", "thought", "inlineData", "inline_data", "functionCall", "functionResponse"]);

function invalid(message, statusCode = 400, code = "ccdx_antigravity_protocol") {
  return Object.assign(new Error(message), { code, statusCode });
}

const upstreamFinishError = () => Object.assign(invalid("Copilot reported an upstream failure while generating the reply.", 502,
  "ccdx_antigravity_upstream_finish_error"), { origin: "upstream_event" });

const videoMimeType = /^video\/[a-z0-9.+-]+$/i;

export function videoAttachmentUnsupportedError(location = "") {
  return Object.assign(
    invalid(
      location + "Video attachments are not supported by the Copilot Chat route. Switch to a native Gemini model or send extracted image frames instead.",
      400,
      "ccdx_antigravity_video_unsupported",
    ),
    { noRetry: true },
  );
}

function unsupportedPart(part, messageIndex, partIndex) {
  const location = "Message " + (messageIndex + 1) + ", part " + (partIndex + 1) + ". ";
  if (object(part)) {
    const file = part.fileData ?? part.file_data;
    if (Object.hasOwn(part, "videoMetadata") || Object.hasOwn(part, "video_metadata")
      || typeof (file?.mimeType ?? file?.mime_type) === "string" && videoMimeType.test(file.mimeType ?? file.mime_type))
      return videoAttachmentUnsupportedError(location);
    if (Object.hasOwn(part, "fileData") || Object.hasOwn(part, "file_data"))
      return invalid(location + "The Copilot Chat route cannot use a Gemini file reference.", 400, "ccdx_antigravity_file_reference");
    if (Object.hasOwn(part, "partMetadata") || Object.hasOwn(part, "part_metadata"))
      return invalid(location + "The Copilot Chat route cannot represent Gemini part metadata.", 400, "ccdx_antigravity_part_metadata");
  }
  return invalid(location + "Unsupported Gemini message part.", 400, "ccdx_antigravity_message_part");
}

// Scan JSON text outside string literals (jumping over strings via indexOf) to
// detect any number literal whose String(Number(s)) could differ from s
// (exponents, -0, trailing fractional zeros, <1e-6 decimals, or >=15 digits).
function hasLossyJsonNumber(text) {
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 34) { // '"'
      i++;
      while (i < len) {
        const quote = text.indexOf("\"", i);
        if (quote < 0) return true;
        let backslashes = 0;
        for (let k = quote - 1; k >= i && text.charCodeAt(k) === 92; k--) backslashes++;
        i = quote;
        if ((backslashes & 1) === 0) break;
        i++;
      }
      continue;
    }
    if ((ch >= 48 && ch <= 57) || ch === 45) { // '0'..'9' or '-'
      const negative = ch === 45;
      if (negative) i++;
      let digits = 0, frac = false, zeroLead = false, fracZeros = 0, sigAfterDot = false, lastZero = false;
      if (i < len && text.charCodeAt(i) === 48) {
        zeroLead = true;
        digits = 1;
        i++;
        if (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) return true;
      } else {
        while (i < len) {
          const d = text.charCodeAt(i);
          if (d >= 48 && d <= 57) { digits++; i++; } else break;
        }
      }
      if (i < len && text.charCodeAt(i) === 46) { // '.'
        frac = true;
        i++;
        while (i < len) {
          const d = text.charCodeAt(i);
          if (d >= 48 && d <= 57) {
            digits++;
            lastZero = d === 48;
            if (!sigAfterDot) { if (d === 48) fracZeros++; else sigAfterDot = true; }
            i++;
          } else break;
        }
      }
      const next = i < len ? text.charCodeAt(i) : 0;
      if (next === 101 || next === 69) return true; // 'e' or 'E'
      if (negative && zeroLead && !sigAfterDot) return true; // -0 / -0.0
      if (frac && (lastZero || (zeroLead && fracZeros >= 6))) return true;
      if (digits >= 15) return true;
      i--;
    }
  }
  return false;
}

// Preserve the spelling of numbers which JavaScript cannot round-trip.
export function parseAntigravityJSON(text) {
  if (typeof text === "string" && !hasLossyJsonNumber(text)) return JSON.parse(text);
  return JSON.parse(text, (_key, value, context) => typeof value === "number" && String(value) !== context.source
    ? JSON.rawJSON(context.source) : value);
}

export const antigravityProtocolNumber = value => JSON.isRawJSON(value) ? Number(value.rawJSON) : value;

function normalizeSchemaType(value) {
  if (typeof value === "string") return types.has(value) ? value.toLowerCase() : value;
  if (Array.isArray(value)) return value.map(item => typeof item === "string" && types.has(item) ? item.toLowerCase() : item);
  return value;
}

function applyNullable(schema) {
  const { nullable, ...rest } = schema;
  if (nullable !== true) return rest;
  if (typeof rest.type === "string") {
    const next = { ...rest, type: rest.type === "null" ? "null" : [rest.type, "null"] };
    if (Array.isArray(next.enum) && !next.enum.includes(null)) next.enum = [...next.enum, null];
    return next;
  }
  if (Array.isArray(rest.type)) {
    const next = { ...rest, type: rest.type.includes("null") ? rest.type : [...rest.type, "null"] };
    if (Array.isArray(next.enum) && !next.enum.includes(null)) next.enum = [...next.enum, null];
    return next;
  }
  if (Array.isArray(rest.anyOf)) {
    const hasNull = rest.anyOf.some(item => object(item) && (item.type === "null" || Array.isArray(item.type) && item.type.includes("null")));
    return hasNull ? rest : { ...rest, anyOf: [...rest.anyOf, { type: "null" }] };
  }
  if (Array.isArray(rest.oneOf)) {
    const hasNull = rest.oneOf.some(item => object(item) && (item.type === "null" || Array.isArray(item.type) && item.type.includes("null")));
    return hasNull ? rest : { ...rest, oneOf: [...rest.oneOf, { type: "null" }] };
  }
  const { description, title, ...inner } = rest;
  if (!Object.keys(inner).length) return rest;
  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    anyOf: [inner, { type: "null" }],
  };
}

function schemaForChat(schema, root = true) {
  if (!root && typeof schema === "boolean") return schema;
  if (!object(schema)) throw invalid("Invalid Gemini function schema");
  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "type") result[key] = normalizeSchemaType(value);
    else if (key === "items" && Array.isArray(value)) result[key] = value.map(child => schemaForChat(child, false));
    else if (schemaChildren.has(key) && (object(value) || typeof value === "boolean")) result[key] = schemaForChat(value, false);
    else if (schemaMaps.has(key) && object(value)) result[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, schemaForChat(child, false)]));
    else if (schemaLists.has(key) && Array.isArray(value)) result[key] = value.map(child => schemaForChat(child, false));
    else if (key === "dependencies" && object(value)) result[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, Array.isArray(child) ? child : schemaForChat(child, false)]));
    else result[key] = value;
  }
  if (result.type === "object" && !Object.hasOwn(result, "properties")
    && !Array.isArray(result.anyOf) && !Array.isArray(result.oneOf) && !Array.isArray(result.allOf)) {
    result.properties = {};
  }
  return Object.hasOwn(result, "nullable") ? applyNullable(result) : result;
}

function modelToolName(name) {
  if (typeof name !== "string" || !name) throw invalid("Gemini function name is missing");
  return names.test(name) ? name : "ccdx_" + createHash("sha256").update(name).digest("hex").slice(0, 40);
}

function inlineImage(part, location = "") {
  const inline = part.inlineData || part.inline_data;
  if (!object(inline) || typeof (inline.mimeType || inline.mime_type) !== "string" || typeof inline.data !== "string")
    throw invalid("Invalid inline image");
  const mime = inline.mimeType || inline.mime_type;
  if (videoMimeType.test(mime)) throw videoAttachmentUnsupportedError(location);
  if (!/^image\/[a-z0-9.+-]+$/i.test(mime)) throw invalid("This attachment is not supported by the Copilot Chat route");
  return { mime, data: inline.data };
}

function imagePart(part, location = "") {
  const { mime, data } = inlineImage(part, location);
  return { type: "image_url", image_url: { url: `data:${mime};base64,${data}` } };
}

function contentValue(parts) {
  if (!parts.length) return null;
  return parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts;
}

function reservedToolResultIds(contents, messageIndex, partIndex, name) {
  const reserved = new Set();
  for (; messageIndex < contents.length; messageIndex++, partIndex = 0) {
    const parts = contents[messageIndex]?.parts;
    if (!Array.isArray(parts)) break;
    for (; partIndex < parts.length; partIndex++) {
      const result = parts[partIndex]?.functionResponse;
      if (!result) return reserved;
      if (result.name === name && typeof result.id === "string" && result.id) reserved.add(result.id);
    }
  }
  return reserved;
}

function walkAntigravityChatHistory(contents, { verifyTools, allowsUnansweredTool, messages } = {}) {
  const pending = new Map(), queues = new Map();
  let recoveredPending;
  for (let i = 0; i < contents.length; i++) {
    const item = contents[i];
    const hasParts = Array.isArray(item?.parts);
    const hasFunctionResponse = hasParts && item.parts.some(part => object(part) && Object.hasOwn(part, "functionResponse"));
    const functionResponseOnly = hasParts && item.parts.length > 0
      && item.parts.every(part => object(part) && object(part.functionResponse));
    if (item?.role === "model" && hasFunctionResponse && !functionResponseOnly) {
      throw invalid("Invalid Gemini message");
    }
    const role = item?.role === "model"
      ? (functionResponseOnly ? "user" : "assistant")
      : item?.role === "user" || (item?.role === "function" && functionResponseOnly)
        ? "user"
        : null;
    if (!role || !hasParts) throw invalid("Invalid Gemini message");
    const toolHistory = role === "assistant" && verifyTools && item.parts.some(part => part?.functionCall);
    const trustedToolTurn = toolHistory ? verifyTools(item.parts) : null;
    if (toolHistory && !trustedToolTurn)
      throw invalid(`Message ${i + 1}. CCDX could not verify the issued tools in this Antigravity conversation.`, 400, "ccdx_antigravity_continuation_tool_origin");
    const recovered = trustedToolTurn && trustedToolTurn !== true ? trustedToolTurn : null;
    let content = messages ? [] : null, calls = messages ? [] : null, reasoning = "";
    const flush = () => {
      if (!messages || !content.length && !calls.length && !reasoning) return;
      messages.push({ role, content: contentValue(content), ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) });
      content = [];calls = [];reasoning = "";
    };
    for (let j = 0; j < item.parts.length; j++) {
      const part = item.parts[j];
      if (!object(part)) throw unsupportedPart(part, i, j);
      const fields = Object.keys(part);
      if (fields.length === 1 && fields[0] === "text" && typeof part.text === "string" && Object.getPrototypeOf(part) === Object.prototype) {
        if (messages) content.push({ type: "text", text: part.text });
        continue;
      }
      const textPart = typeof part.text === "string", inline = part.inlineData || part.inline_data;
      if (Number(textPart) + Number(Boolean(inline)) + Number(Boolean(part.functionCall)) + Number(Boolean(part.functionResponse)) !== 1)
        throw unsupportedPart(part, i, j);
      for (const key of fields) {
        if (!chatPartFields.has(key)) throw unsupportedPart(part, i, j);
      }
      if (textPart) {
        if (part.thought) {
          if (role !== "assistant") throw invalid("Invalid Gemini thought");
          if (messages) reasoning += part.text;
        } else if (messages) {
          content.push({ type: "text", text: part.text });
        }
      } else if (inline) {
        const location = "Message " + (i + 1) + ", part " + (j + 1) + ". ";
        if (messages) content.push(imagePart(part, location));
        else inlineImage(part, location);
      } else if (part.functionCall) {
        if (role !== "assistant" || !object(part.functionCall) || !object(part.functionCall.args))
          throw invalid("Invalid Gemini function call");
        const call = part.functionCall, alias = modelToolName(call.name);
        const id = call.id || recovered?.get(call) || "call_" + createHash("sha256").update(`${i}\0${j}\0${call.name}`).digest("hex").slice(0, 24);
        if (typeof id !== "string" || !id || pending.has(id)) throw invalid("Invalid Gemini function call ID");
        if (trustedToolTurn) (recoveredPending ||= new Set()).add(id);
        pending.set(id, call.name);
        const queue = queues.get(call.name) || [];
        queue.push(id);
        queues.set(call.name, queue);
        if (messages) calls.push({ id, type: "function", function: { name: alias, arguments: JSON.stringify(call.args) } });
      } else if (part.functionResponse) {
        if (messages) flush();
        const response = part.functionResponse;
        if (!object(response) || typeof response.name !== "string" || !object(response.response))
          throw invalid("Invalid Gemini function response");
        const queue = queues.get(response.name) || [];
        let id = response.id || queue[0];
        if (recoveredPending && !response.id && queue.length > 1 && queue.some(candidate => recoveredPending.has(candidate))) {
          // Explicit IDs in this result group reserve their calls even when the client sends them later.
          const reserved = reservedToolResultIds(contents, i, j + 1, response.name);
          const remaining = queue.filter(candidate => !reserved.has(candidate));
          if (remaining.length !== 1) throw invalid("Ambiguous Gemini tool results without call IDs", 400, "ccdx_antigravity_ambiguous_tool_result");
          id = remaining[0];
        }
        if (!id || pending.get(id) !== response.name) throw invalid("Gemini function response has no matching call");
        pending.delete(id);
        recoveredPending?.delete(id);
        const at = queue.indexOf(id);
        if (at >= 0) queue.splice(at, 1);
        if (messages) messages.push({ role: "tool", tool_call_id: id, content: JSON.stringify(response.response) });
      } else {
        throw unsupportedPart(part, i, j);
      }
    }
    if (messages) flush();
  }
  if (pending.size && (!allowsUnansweredTool || [...pending.keys()].some(id => !allowsUnansweredTool(id))))
    throw invalid("Gemini function call has no matching response", 400, "ccdx_antigravity_incomplete_tool_turn");
}

export function validateAntigravityChatHistory(request, { verifyTools, allowsUnansweredTool } = {}) {
  if (!object(request) || !Array.isArray(request.contents))
    throw invalid("Invalid Gemini generation request");
  walkAntigravityChatHistory(request.contents, { verifyTools, allowsUnansweredTool });
}

const DEFAULT_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const GEMINI4_SMALL_OUTPUT_BUDGET_TOKENS = 2048;

// Gemini 4 models default to high thinking that counts against max_completion_tokens;
// when a small output budget is requested without an explicit thinking level (or on a
// background fallback turn), use "low" effort if supported so thinking does not consume
// the entire output allowance and return an empty finish_reason="length" reply.
export function gemini4SmallOutputEffort(model, maxTokens, { effort, explicitThinking = false, background = false, reasoningEfforts = DEFAULT_REASONING_EFFORTS } = {}) {
  if (typeof model !== "string" || !isGemini4OrLaterModelId(model)) return effort;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > GEMINI4_SMALL_OUTPUT_BUDGET_TOKENS) return effort;
  if (explicitThinking || !Array.isArray(reasoningEfforts) || !reasoningEfforts.includes("low")) return effort;
  if (!effort || background) return "low";
  return effort;
}

export function antigravityToChat(request, { model, effort, stream = true, reasoningEfforts = DEFAULT_REASONING_EFFORTS, verifyTools, allowsUnansweredTool, background = false } = {}) {
  if (!object(request) || !Array.isArray(request.contents) || typeof model !== "string" || !model)
    throw invalid("Invalid Gemini generation request");
  if (Object.keys(request).some(key => !["contents", "systemInstruction", "tools", "toolConfig", "generationConfig", "labels", "sessionId"].includes(key))
    || request.tools !== undefined && !Array.isArray(request.tools)) throw invalid("Unsupported Gemini request field");
  const originalNames = new Map(), tools = [];
  for (const group of request.tools || []) {
    if (!object(group) || !Array.isArray(group.functionDeclarations) || Object.keys(group).some(key => key !== "functionDeclarations"))
      throw invalid("This Gemini tool cannot be represented by Chat Completions");
    for (const definition of group.functionDeclarations) {
      if (!object(definition)) throw invalid("Invalid Gemini function definition");
      const alias = modelToolName(definition.name), previous = originalNames.get(alias);
      if (previous && previous !== definition.name) throw invalid("Gemini function names collide");
      if (previous) throw invalid("Duplicate Gemini function definition");
      originalNames.set(alias, definition.name);
      const parameters = definition.parametersJsonSchema || definition.parameters || { type: "object", properties: {} };
      tools.push({ type: "function", function: { name: alias,
        ...(typeof definition.description === "string" ? { description: definition.description } : {}), parameters: schemaForChat(parameters) } });
    }
  }
  const config = request.toolConfig?.functionCallingConfig;
  if (request.toolConfig && (!object(config) || Object.keys(request.toolConfig).some(key => key !== "functionCallingConfig")))
    throw invalid("Unsupported Gemini tool configuration");
  if (config?.allowedFunctionNames !== undefined) {
    if (!Array.isArray(config.allowedFunctionNames) || config.allowedFunctionNames.some(name => typeof name !== "string"))
      throw invalid("Invalid allowed function list");
    const allowed = new Set(config.allowedFunctionNames.map(modelToolName));
    if ([...allowed].some(name => !originalNames.has(name))) throw invalid("Allowed function is not declared");
    for (let i = tools.length - 1; i >= 0; i--) if (!allowed.has(tools[i].function.name)) tools.splice(i, 1);
  }
  const mode = config?.mode || "AUTO", choices = { AUTO: "auto", ANY: "required", NONE: "none" };
  if (!Object.hasOwn(choices, mode)) throw invalid("Unsupported Gemini function calling mode");
  if (mode === "ANY" && !tools.length) throw invalid("Required Gemini functions are unavailable");
  const messages = [];
  if (request.systemInstruction) {
    const parts = request.systemInstruction.parts;
    if (!Array.isArray(parts) || parts.some(part => !object(part) || typeof part.text !== "string" || Object.keys(part).some(key => key !== "text")))
      throw invalid("Unsupported Gemini system instruction");
    messages.push({ role: "system", content: parts.map(part => part.text).join("") });
  }
  walkAntigravityChatHistory(request.contents, { verifyTools, allowsUnansweredTool, messages });
  const generation = request.generationConfig || {};
  if (!object(generation)) throw invalid("Invalid Gemini generation configuration");
  const supported = new Set(["maxOutputTokens", "temperature", "topP", "stopSequences", "thinkingConfig", "candidateCount"]);
  const { candidateCount, thinkingConfig } = generation;
  const maxTokens = antigravityProtocolNumber(generation.maxOutputTokens);
  const temperature = antigravityProtocolNumber(generation.temperature);
  const topP = antigravityProtocolNumber(generation.topP);
  if (Object.keys(generation).some(key => !supported.has(key)) || candidateCount !== undefined && antigravityProtocolNumber(candidateCount) !== 1
    || maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 0)
    || temperature !== undefined && !Number.isFinite(temperature) || topP !== undefined && !Number.isFinite(topP))
    throw invalid("Unsupported Gemini generation configuration");
  const budget = antigravityProtocolNumber(thinkingConfig?.thinkingBudget);
  if (thinkingConfig && (!object(thinkingConfig)
    || Object.keys(thinkingConfig).some(key => !["includeThoughts", "thinkingBudget", "thinkingLevel"].includes(key))
    || budget !== undefined && (!Number.isSafeInteger(budget) || budget < -1 || !effort && ![0, -1].includes(budget))))
    throw invalid("Unsupported Gemini reasoning configuration");
  // A CCDX model alias advertises the Copilot effort selected in the App.
  // Its explicit effort takes precedence over Google's internal token budget.
  const rawThinkingLevel = generation.thinkingConfig?.thinkingLevel;
  if (rawThinkingLevel !== undefined && typeof rawThinkingLevel !== "string") {
    throw invalid("Unsupported Gemini reasoning level");
  }
  const normalizedThinkingLevel = normalizeGeminiThinkingLevel(rawThinkingLevel);
  if (typeof rawThinkingLevel === "string" && normalizedThinkingLevel === undefined
    && rawThinkingLevel.trim().toLowerCase() !== "thinking_level_unspecified") {
    throw invalid("Unsupported Gemini reasoning level");
  }
  const explicitThinking = normalizedThinkingLevel !== undefined;
  const level = gemini4SmallOutputEffort(model, maxTokens, {
    effort: effort || normalizedThinkingLevel,
    explicitThinking, background, reasoningEfforts,
  });
  if (level && !reasoningEfforts.includes(level)) throw invalid("Unsupported Gemini reasoning level");
  const chat = { model, messages, stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(tools.length ? { tools, tool_choice: choices[mode] } : {}),
    ...(maxTokens !== undefined ? { max_completion_tokens: maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { top_p: topP } : {}),
    ...(generation.stopSequences !== undefined ? { stop: generation.stopSequences } : {}),
    ...(level ? { reasoning_effort: level } : {}) };
  const allowedNames = mode === "NONE" ? new Map() : new Map(tools.map(tool => [tool.function.name, originalNames.get(tool.function.name)]));
  return { chat, originalNames: allowedNames };
}

export function chatFunctionPart(call, originalNames) {
  const name = originalNames.get(call?.function?.name);
  if (!name || typeof call?.id !== "string" || !call.id || typeof call.function.arguments !== "string")
    throw invalid("Invalid upstream Chat function call", 502);
  let args;try { args = parseAntigravityJSON(call.function.arguments); } catch { throw invalid("Invalid upstream Chat function arguments", 502); }
  if (!object(args)) throw invalid("Invalid upstream Chat function arguments", 502);
  return { functionCall: { id: call.id, name, args } };
}

const validCount = value => Number.isSafeInteger(value) && value >= 0;
export function mergeChatUsage(previous, value) {
  if (!value || typeof value !== "object" || isZeroTotalChatUsage(value)) return previous;
  let next = previous;
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens", "reasoning_tokens"]) {
    if (validCount(value[key])) (next ||= {})[key] = value[key];
  }
  for (const [key, field] of [["prompt_tokens_details", "cached_tokens"], ["completion_tokens_details", "reasoning_tokens"]]) {
    if (validCount(value[key]?.[field])) (next ||= {})[key] = { [field]: value[key][field] };
  }
  return next;
}

function chatReasoningTokens(usage) {
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens ?? usage?.reasoning_tokens;
  return validCount(reasoning) && (!validCount(usage.completion_tokens) || reasoning <= usage.completion_tokens) ? reasoning : undefined;
}

function emptyChatReply(usage, { complete = false } = {}) {
  const facts = [];
  if (validCount(usage?.completion_tokens)) facts.push("output tokens: " + usage.completion_tokens);
  const reasoning = chatReasoningTokens(usage);
  if (reasoning !== undefined) facts.push("reasoning tokens: " + reasoning);
  return Object.assign(
    invalid("Copilot reply contained no text or tool calls" + (facts.length ? " (" + facts.join(", ") + ")" : "") + ".", 502),
    complete ? { completeEmptyReply: true } : {},
  );
}

function geminiUsage(usage) {
  if (!usage) return {};
  const result = {}, reasoning = chatReasoningTokens(usage);
  const separateThinking = reasoning !== undefined && usage.completion_tokens !== undefined && reasoning <= usage.completion_tokens;
  const candidates = separateThinking ? usage.completion_tokens - reasoning : usage.completion_tokens;
  for (const [key, value] of [["promptTokenCount", usage.prompt_tokens], ["candidatesTokenCount", candidates],
    ["totalTokenCount", usage.total_tokens], ["cachedContentTokenCount", usage.prompt_tokens_details?.cached_tokens],
    ["thoughtsTokenCount", separateThinking ? reasoning : undefined]]) {
    if (value !== undefined) result[key] = value;
  }
  return { usageMetadata: result };
}

const geminiChatFinish = new Map([["stop", "STOP"], ["tool_calls", "STOP"], ["length", "MAX_TOKENS"], ["content_filter", "SAFETY"]]);
function chatThinking(value) {
  if (value.reasoning_content != null && value.reasoning_content !== "") return value.reasoning_content;
  if (typeof value.reasoning_text === "string" && value.reasoning_text) return value.reasoning_text;
  return typeof value.reasoning === "string" ? value.reasoning : "";
}

export function chatToAntigravity(response, originalNames, usage = mergeChatUsage(null, response?.usage)) {
  const choice = response?.choices?.[0], message = choice?.message;
  const reason = choice?.finish_reason;
  if (reason === "error") throw upstreamFinishError();
  if (!object(message)) throw invalid("Invalid upstream Chat response", 502);
  const finish = geminiChatFinish.get(reason);
  if (!finish) throw invalid("Upstream Chat response did not complete", 502);
  const tools = message.tool_calls ?? [];
  if (!Array.isArray(tools) || reason === "tool_calls" && !tools.length || reason === "stop" && tools.length)
    throw invalid("Invalid upstream Chat tool completion", 502);
  const parts = [];
  const thinking = chatThinking(message);
  if (typeof thinking === "string" && thinking) parts.push({ text: thinking, thought: true });
  for (const { text, thought } of chatOutputParts(message.content)) parts.push({ text, ...(thought ? { thought: true } : {}) });
  if (typeof message.refusal === "string" && message.refusal) parts.push({ text: message.refusal });
  // A truncated or filtered turn may have unfinished tool arguments. It did
  // not authorize a tool call, even if some of those arguments are parseable.
  if (reason === "tool_calls") for (const call of tools) parts.push(chatFunctionPart(call, originalNames));
  if (finish === "STOP" && !parts.some(part => !part.thought)) throw emptyChatReply(usage, { complete: true });
  return { candidates: [{ content: { role: "model", parts }, finishReason: finish, index: 0 }],
    ...geminiUsage(usage) };
}

export async function* chatStreamToAntigravity(response, originalNames, { onChunk, onUsage, onError, onOpaque, onContent, onProgress, onFrame, onFinish, toolsAllowed = originalNames.size > 0 } = {}) {
  if (!response?.body) throw invalid("Upstream Chat stream has no body", 502);
  const calls = new Map(), guard = new ToolArgumentDeltaGuard();let done = false, finish = null, usage = null, bytes = 0, visible = false, opaque;
  const resolveToolCallSlot = createChatToolCallSlotResolver({
    maxSlots: 256,
    maxRawIndex: 255,
    onInvalidIndex: () => invalid("Invalid upstream Chat tool index", 502),
    onSlotLimit: () => invalid("Too many upstream Chat tool calls", 502),
  });
  const frame = async function* (raw) {
    if (!raw) return;
    if (raw === "[DONE]") { done = true;return; }
    let event;try { event = JSON.parse(raw); } catch { throw invalid("Invalid upstream Chat stream event", 502); }
    const effectiveUsage = event?.usage && !isZeroTotalChatUsage(event.usage) ? event.usage : null;
    if (effectiveUsage) usage = mergeChatUsage(usage, effectiveUsage);
    if (effectiveUsage || event?.copilot_usage) onUsage?.(event, usage);
    const upstreamError = upstreamChatStreamError(event);
    if (upstreamError) {
      observeSourceStreamFailure(response, event.error);
      onError?.(upstreamError, event.error);
      throw upstreamError;
    }
    const choice = event?.choices?.[0];
    if (!choice) { onFrame?.(event);return; }
    if (choice.finish_reason === "error") {
      sourceResponseFailed(response);
      throw upstreamFinishError();
    }
    let progressed = Boolean(choice.finish_reason && choice.finish_reason !== finish);
    if (choice.finish_reason) { finish = choice.finish_reason;sourceResponseAccepted(response); }
    const delta = choice.delta || {};
    if (onOpaque && typeof delta.reasoning_opaque === "string" && delta.reasoning_opaque) {
      // Copilot sends a full replacement value in each such delta.
      const next = delta.reasoning_opaque.length <= MAX_OPAQUE_LENGTH ? delta.reasoning_opaque : undefined;
      progressed ||= Boolean(next && next !== opaque);
      opaque = next;
    }
    const parts = [];
    for (const [value, thought] of [[chatThinking(delta), true], [delta.refusal, false]]) {
      if (value === undefined || value === null || value === "") continue;
      if (typeof value !== "string") throw invalid("Unsupported upstream Chat stream content", 502);
      parts.push({ text: value, thought });
    }
    const reasoning = parts.filter(part => part.thought);
    const refusal = parts.filter(part => !part.thought);
    const output = [...reasoning, ...chatOutputParts(delta.content), ...refusal];
    progressed ||= output.length > 0;
    if (progressed) onProgress?.();
    onFrame?.(event);
    for (const { text, thought } of output) {
      if (!thought) { visible = true;onContent?.();onContent = undefined; }
      yield { response: { candidates: [{ index: 0, content: { role: "model", parts: [{ text, ...(thought ? { thought: true } : {}) }] } }] } };
    }
    if (delta.function_call) throw invalid("Unsupported upstream Chat function call", 502);
    if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) throw invalid("Invalid upstream Chat tool calls", 502);
    if (!toolsAllowed && delta.tool_calls?.length) throw invalid("The source streamed a tool call when tools were disabled", 502);
    let toolProgress = false;
    for (const call of delta.tool_calls || []) {
      if (!object(call)) throw invalid("Invalid upstream Chat tool calls", 502);
      if (call.id != null && typeof call.id !== "string") throw invalid("Invalid upstream Chat tool ID", 502);
      const slot = resolveToolCallSlot(call);
      let state = calls.get(slot);
      if (!state) { state = { id: "", function: { name: "", arguments: "" } };calls.set(slot, state); }
      if (call.id) {
        toolProgress ||= !state.id;
        state.id = call.id;
      }
      if (call.function?.name) {
        if (typeof call.function.name !== "string") throw invalid("Invalid upstream Chat tool name", 502);
        const name = call.function.name, duplicate = name === state.function.name && originalNames.has(name)
          && ![...originalNames.keys()].some(declared => declared.startsWith(state.function.name + name));
        if (!duplicate) {
          state.function.name += name;toolProgress = true;
          if (!originalNames.has(state.function.name) && ![...originalNames.keys()].some(declared => declared.startsWith(state.function.name)))
            throw invalid("The source streamed an undeclared tool call", 502);
        }
      }
      if (call.function?.arguments) {
        if (typeof call.function.arguments !== "string") throw invalid("Invalid upstream Chat tool arguments", 502);
        guard.observe(slot, call.function.arguments);
        toolProgress = true;
        state.function.arguments += call.function.arguments;bytes += Buffer.byteLength(call.function.arguments);
        onContent?.();onContent = undefined;
      }
      if (bytes > MAX_UPSTREAM_CHAT_SUCCESS_BODY_BYTES) throw invalid("Upstream Chat tool arguments are too large", 502);
    }
    if (toolProgress && !progressed) onProgress?.();
  };
  for await (const data of webSseData(response, { onChunk })) { yield* frame(data);if (done) break; }
  if (!done || !finish) {
    if (!visible && !calls.size && validCount(usage?.completion_tokens) && usage.completion_tokens > 0) throw emptyChatReply(usage);
    const missing = done ? "finish_reason" : finish ? "[DONE]" : "finish_reason and [DONE]";
    throw invalid(`Upstream Chat stream ended before completion. Missing ${missing}.`, 502);
  }
  const finishReason = geminiChatFinish.get(finish);
  if (finish === "stop" && !visible && !calls.size) throw emptyChatReply(usage, { complete: true });
  if (!finishReason) throw invalid("Unsupported upstream Chat finish reason", 502);
  if (finish === "tool_calls" && !calls.size || finish === "stop" && calls.size)
    throw invalid("Upstream Chat tool calls conflict with the finish reason", 502);
  onFinish?.(finish);
  if (opaque && finish === "tool_calls") onOpaque(opaque, [...calls.values()].map(call => call.id));
  if (finish === "tool_calls") for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
    yield { response: { candidates: [{ index: 0, content: { role: "model", parts: [chatFunctionPart(call, originalNames)] } }] } };
  }
  yield { response: { candidates: [{ index: 0, finishReason }],
    ...geminiUsage(usage) } };
}

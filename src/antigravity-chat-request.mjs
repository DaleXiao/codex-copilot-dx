import { antigravityProtocolNumber, chatFunctionPart, parseAntigravityJSON, videoAttachmentUnsupportedError } from "./antigravity-chat-bridge.mjs";
import { httpError } from "./http-errors.mjs";
import { canonicalAntigravityJSON, copilotGatewayHistory } from "./antigravity-history.mjs";

const object = value => value && typeof value === "object" && !Array.isArray(value);
const invalid = () => httpError("Unsupported Antigravity Chat Completions history", 400);
const functionName = /^[A-Za-z0-9_-]{1,64}$/;
const pendingCheckpointPattern = /<!--ccdx-pending:[a-f0-9]{32}-->/g;
const videoDataUrl = /^data:video\/[a-z0-9.+-]+;/i;

function isVideoChatPart(part) {
  if (!object(part)) return false;
  if (part.type === "video_url" || part.type === "input_video") return true;
  if (part.type === "image_url" && typeof part.image_url?.url === "string" && videoDataUrl.test(part.image_url.url)) return true;
  if (part.type === "file" && typeof part.file?.file_data === "string" && videoDataUrl.test(part.file.file_data)) return true;
  return false;
}

function contentParts(content) {
  if (content == null) return [];
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content)) throw invalid();
  return content.map(part => {
    if (part?.type === "text" && typeof part.text === "string") return { text: part.text };
    const image = part?.type === "image_url" && typeof part.image_url?.url === "string"
      && /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(part.image_url.url);
    if (image) return { inlineData: { mimeType: image[1], data: image[2] } };
    if (isVideoChatPart(part)) throw videoAttachmentUnsupportedError();
    throw invalid();
  });
}

export function antigravityChatRequest(body) {
  if (!object(body) || typeof body.model !== "string" || !Array.isArray(body.messages) || !body.messages.length
    || body.n !== undefined && antigravityProtocolNumber(body.n) !== 1 || body.stream !== undefined && typeof body.stream !== "boolean") throw invalid();
  const contents = [], names = new Map(), groups = [];
  let anchor;
  for (const message of body.messages) {
    if (!object(message)) throw invalid();
    if (message.role === "system" || message.role === "developer") continue;
    if (message.role === "tool") {
      const name = names.get(message.tool_call_id);
      if (!name || typeof message.content !== "string") throw invalid();
      let response;
      try { response = parseAntigravityJSON(message.content); } catch {}
      if (!object(response)) response = { output: message.content };
      contents.push({ role: "user", parts: [{ functionResponse: { id: message.tool_call_id, name, response } }] });
      continue;
    }
    if (message.role !== "assistant" && message.role !== "user") throw invalid();
    const parts = contentParts(message.content), assistant = message.role === "assistant";
    if (assistant && message.tool_calls !== undefined && message.tool_calls !== null) {
      if (!Array.isArray(message.tool_calls) || message.tool_calls.length > 256) throw invalid();
      const calls = message.tool_calls.map(call => {
        const name = call?.function?.name;
        if (call?.type && call.type !== "function" || typeof name !== "string" || !functionName.test(name) || typeof call.id !== "string"
          || !call.id || call.id.length > 256 || names.has(call.id)) throw invalid();
        let functionCall;
        try { ({ functionCall } = chatFunctionPart(call, new Map([[name, name]]))); }
        catch { throw invalid(); }
        names.set(call.id, name);parts.push({ functionCall });
        return functionCall;
      });
      if (calls.length) groups.push(calls);
    }
    if (assistant && typeof message.reasoning_content === "string" && message.reasoning_content)
      parts.unshift({ text: message.reasoning_content, thought: true });
    const item = { role: assistant ? "model" : "user", parts };
    if (!anchor && !assistant) {
      const requestPart = parts.find(part => typeof part.text === "string" && part.text.trimStart().startsWith("<USER_REQUEST>"));
      if (requestPart) anchor = requestPart.text;
    }
    contents.push(item);
  }
  const system = body.messages.find(message => message.role === "system")?.content;
  const last = body.messages.at(-1);
  // The App's Chat gateway adds a terminal summary instruction outside the
  // authored user envelope and retains its normal tool declarations.
  const summary = last?.role === "user" && typeof last.content === "string" ? last.content.trimStart() : "";
  const compacting = summary !== "" && !summary.startsWith("<USER_REQUEST>") && (
    summary.startsWith("You have been working on the task described above but have not yet completed\nit. Write a continuation summary ")
      && summary.includes("\nWrap your response in <summary></summary> tags.")
    || typeof system === "string" && /\b(?:conversation|context)\b/i.test(system)
      && /\b(?:summari[sz](?:e|ing|ation)|compact(?:ion|ing)?)\b/i.test(system) && body.tools === undefined
  );
  return { request: { contents }, anchor, groups, compacting };
}

export const chatCheckpointPattern = /<!--ccdx-chat:([a-f0-9]{64})-->/g;

// Compaction carries the previously authenticated scope forward in the
// summary when the App drops the original turn and its tool history.
export function chatCheckpoint(messages) {
  let proof;
  for (const message of messages) {
    if (typeof message?.content !== "string") continue;
    for (const match of message.content.matchAll(chatCheckpointPattern)) {
      if (proof && proof !== match[1]) throw invalid();
      proof = match[1];
    }
  }
  return proof;
}

function stripPendingFromItem(item) {
  if (item?.role !== "user" || !Array.isArray(item.parts)) return item;
  let changed = false;
  const parts = item.parts.map(part => {
    if (typeof part?.text !== "string" || !part.text.includes("<!--ccdx-pending:")) return part;
    const text = part.text.replace(pendingCheckpointPattern, "");
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? { ...item, parts } : item;
}

function stripPendingFromMessage(message) {
  if (message.role !== "user") return message;
  if (typeof message.content === "string") {
    if (!message.content.includes("<!--ccdx-pending:")) return message;
    const content = message.content.replace(pendingCheckpointPattern, "");
    return content === message.content ? message : { ...message, content };
  }
  if (!Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map(part => {
    if (part?.type !== "text" || typeof part.text !== "string" || !part.text.includes("<!--ccdx-pending:")) return part;
    const text = part.text.replace(pendingCheckpointPattern, "");
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? { ...message, content } : message;
}

function messageHasBody(message) {
  if (typeof message.content === "string" && message.content !== "") return true;
  if (Array.isArray(message.content) && message.content.length > 0) return true;
  return typeof message.reasoning_content === "string" && message.reasoning_content !== "";
}

function filterAssistantToolCalls(message, keptCallIds) {
  if (!Array.isArray(message.tool_calls)) return message;
  const toolCalls = message.tool_calls.filter(call => keptCallIds.has(call.id));
  if (toolCalls.length === message.tool_calls.length) return message;
  if (toolCalls.length) return { ...message, tool_calls: toolCalls };
  if (!messageHasBody(message)) return null;
  const { tool_calls: _omitted, ...rest } = message;
  return rest;
}

// Selection and proof use the canonical Antigravity history. The original
// Chat messages still go over the wire wherever the shared journal kept them.
export function retainAntigravityChatMessages(body, original, retained) {
  if (original === retained) return body;
  const entries = [];
  const kept = [];
  let rawCursor = 0;
  for (let index = 0; index < body.messages.length; index++) {
    const message = body.messages[index];
    if (message.role === "system" || message.role === "developer") {
      kept.push({ index, message });
      continue;
    }
    entries.push({ index, message, raw: original[rawCursor++] });
  }
  const { contents: rawNormalized, boundaries } = copilotGatewayHistory(original);
  const normalized = rawNormalized.map(stripPendingFromItem);
  const groups = Array.from({ length: normalized.length }, () => []);
  for (let i = 0; i < original.length; i++) {
    const prev = boundaries[i], next = boundaries[i + 1];
    if (next > prev) {
      groups[prev].push(entries[i]);
    } else if (prev > 0 && original[i]?.role === "model" && rawNormalized[prev - 1]?.role === "model"
      && original[i].parts?.some(part => !("text" in part) || part.text !== "")) {
      groups[prev - 1].push(entries[i]);
    }
  }
  const canonicalNorm = normalized.map(item => canonicalAntigravityJSON(item));
  let cursor = 0, destination = 0;
  for (; destination < retained.length; destination++) {
    const target = retained[destination];
    const targetKey = canonicalAntigravityJSON(target);
    let matched = false;
    for (let i = cursor; i < normalized.length; i++) {
      if (normalized[i] === target || canonicalNorm[i] === targetKey) {
        for (const entry of groups[i]) kept.push({ index: entry.index, message: stripPendingFromMessage(entry.message) });
        cursor = i + 1;
        matched = true;
        break;
      }
      if (target?.role === "model" && normalized[i]?.role === "model" && Array.isArray(target.parts) && Array.isArray(normalized[i].parts)) {
        const keptCallIds = new Set(target.parts.flatMap(part => part?.functionCall ? [part.functionCall.id] : []));
        const projectedParts = normalized[i].parts.filter(part => !part?.functionCall || keptCallIds.has(part.functionCall.id));
        if (canonicalAntigravityJSON({ ...normalized[i], parts: projectedParts }) === targetKey) {
          for (const entry of groups[i]) {
            const filtered = filterAssistantToolCalls(entry.message, keptCallIds);
            if (filtered) kept.push({ index: entry.index, message: filtered });
          }
          cursor = i + 1;
          matched = true;
          break;
        }
      }
      if (target?.role === "user" && Array.isArray(target.parts) && target.parts.length > 1
        && target.parts.every(part => part?.functionResponse)) {
        let scan = i;
        const matchedIndices = [];
        for (const frPart of target.parts) {
          const frKey = canonicalAntigravityJSON(frPart);
          let found = -1;
          for (; scan < normalized.length; scan++) {
            const item = normalized[scan];
            if (item?.role === "user" && item.parts?.length === 1 && item.parts[0]?.functionResponse
              && canonicalAntigravityJSON(item.parts[0]) === frKey) {
              found = scan++;
              break;
            }
          }
          if (found < 0) break;
          matchedIndices.push(found);
        }
        if (matchedIndices.length === target.parts.length) {
          for (const idx of matchedIndices) {
            for (const entry of groups[idx]) kept.push({ index: entry.index, message: entry.message });
          }
          cursor = matchedIndices.at(-1) + 1;
          matched = true;
          break;
        }
      }
    }
    if (!matched) break;
  }
  if (destination !== retained.length) throw httpError("CCDX could not retain the confirmed Chat history", 409);
  kept.sort((a, b) => a.index - b.index);
  return { ...body, messages: kept.map(item => item.message) };
}

export function nativeChatReply(id, model, calls, finish) {
  return { id, model, object: "chat.completion.chunk", choices: [{ index: 0, finish_reason: finish,
    delta: calls.length ? { role: "assistant", tool_calls: calls.map(({ id, name, args }, index) => ({
      id, index, type: "function", function: { name, arguments: JSON.stringify(args) },
    })) } : {},
  }] };
}

import { antigravityProtocolNumber, chatFunctionPart, parseAntigravityJSON } from "./antigravity-chat-bridge.mjs";
import { httpError } from "./http-errors.mjs";
import { canonicalAntigravityJSON } from "./antigravity-history.mjs";

const object = value => value && typeof value === "object" && !Array.isArray(value);
const invalid = () => httpError("Unsupported Antigravity Chat Completions history", 400);
const functionName = /^[A-Za-z0-9_-]{1,64}$/;

function contentParts(content) {
  if (content == null) return [];
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content)) throw invalid();
  return content.map(part => {
    if (part?.type === "text" && typeof part.text === "string") return { text: part.text };
    const image = part?.type === "image_url" && typeof part.image_url?.url === "string"
      && /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(part.image_url.url);
    if (image) return { inlineData: { mimeType: image[1], data: image[2] } };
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
    if (!anchor && !assistant && parts.length === 1 && parts[0].text?.trimStart().startsWith("<USER_REQUEST>"))
      anchor = parts[0].text;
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

// Selection and proof use the canonical Antigravity history. The original
// Chat messages still go over the wire wherever the shared journal kept them.
export function retainAntigravityChatMessages(body, original, retained) {
  if (original === retained) return body;
  const messages = [];
  let cursor = 0, destination = 0;
  for (const message of body.messages) {
    if (message.role === "system" || message.role === "developer") { messages.push(message);continue; }
    const before = original[cursor++], next = retained[destination];
    if (next && (before === next || canonicalAntigravityJSON(before) === canonicalAntigravityJSON(next))) {
      messages.push(message);destination++;
    }
  }
  if (destination !== retained.length) throw httpError("CCDX could not retain the confirmed Chat history", 409);
  return { ...body, messages };
}

export function nativeChatReply(id, model, calls, finish) {
  return { id, model, object: "chat.completion.chunk", choices: [{ index: 0, finish_reason: finish,
    delta: calls.length ? { role: "assistant", tool_calls: calls.map(({ id, name, args }, index) => ({
      id, index, type: "function", function: { name, arguments: JSON.stringify(args) },
    })) } : {},
  }] };
}

import { httpError } from "./http-errors.mjs";

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const signatureKeys = ["thoughtSignature", "thought_signature"];
const textPart = part => isObject(part) && typeof part.text === "string"
  && Object.keys(part).every(key => key === "text" || key === "thought")
  && (part.thought === undefined || typeof part.thought === "boolean");

// Project Gemini history for the Copilot gateway only. Keep the original
// message boundaries available to readers of older continuation records.
export function copilotGatewayHistory(contents) {
  const history = [], boundaries = [0];
  let modelRun;
  for (const [messageIndex, item] of contents.entries()) {
    if (item?.role !== "model" || !Array.isArray(item.parts)) {
      modelRun = null;
      history.push(item);
      boundaries.push(history.length);
      continue;
    }

    const parts = [];
    for (const [partIndex, original] of item.parts.entries()) {
      let part = original;
      if (isObject(part) && signatureKeys.some(key => Object.hasOwn(part, key))) {
        if (signatureKeys.some(key => Object.hasOwn(part, key) && typeof part[key] !== "string")) {
          throw Object.assign(httpError(`Message ${messageIndex + 1}, part ${partIndex + 1}. Invalid Gemini signature metadata.`, 400),
            { code: "ccdx_antigravity_signature_shape" });
        }
        part = { ...part };
        for (const key of signatureKeys) delete part[key];
        if (Object.keys(part).every(key => key === "thought" && typeof part.thought === "boolean")) continue;
      }
      if (!textPart(part) || part.text) parts.push(part);
    }
    if (parts.some(part => part?.functionResponse)) {
      modelRun = null;
      history.push({ ...item, role: parts.every(part => part?.functionResponse) ? "user" : "model", parts });
    } else if (parts.length) {
      if (!modelRun) {
        modelRun = { ...item, parts: [] };
        history.push(modelRun);
      }
      for (const part of parts) {
        const previous = modelRun.parts.at(-1);
        if (textPart(part)) {
          const thought = part.thought === true;
          if (textPart(previous) && Boolean(previous.thought) === thought) previous.text += part.text;
          else modelRun.parts.push({ text: part.text, ...(thought ? { thought } : {}) });
        } else modelRun.parts.push(part);
      }
    }
    boundaries.push(history.length);
  }
  return { contents: history, boundaries };
}

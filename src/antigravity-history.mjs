const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const signatureKeys = ["thoughtSignature", "thought_signature"];
const hasSignature = part => isObject(part) && signatureKeys.some(key => Object.hasOwn(part, key));
const textPart = part => isObject(part) && typeof part.text === "string"
  && Object.keys(part).every(key => key === "text" || key === "thought")
  && (part.thought === undefined || typeof part.thought === "boolean");
const toolPart = part => isObject(part) && (Object.hasOwn(part, "functionCall") || Object.hasOwn(part, "functionResponse"));

export const hasAntigravityToolHistory = contents => Array.isArray(contents) && contents.some(item =>
  Array.isArray(item?.parts) && item.parts.some(toolPart));

// Only an authenticated legacy prefix reaches this projection. Leave everything
// outside that prefix on the normal tool proof and receipt path.
export function omitLegacyAntigravityTools(contents, from, through) {
  const kept = [];
  let omitted = false;
  for (const [position, item] of contents.entries()) {
    if (position < from || position >= through || !Array.isArray(item?.parts) || !item.parts.some(toolPart)) {
      kept.push(item);
      continue;
    }
    omitted = true;
    const parts = item.parts.filter(part => !toolPart(part));
    if (parts.length) kept.push({ ...item, parts });
  }
  return omitted ? kept : null;
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== "object" || JSON.isRawJSON(value)) return value;
  if (typeof value.toJSON === "function") return null;
  if (Array.isArray(value)) {
    let changed = false;
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const next = canonicalizeValue(item);
      if (next === null && item !== null) return null;
      if (next !== item) changed = true;
      out[i] = next;
    }
    return changed ? out : value;
  }
  const keys = Object.keys(value);
  let sorted = true;
  for (let i = 1; i < keys.length; i++) {
    if (keys[i - 1] > keys[i]) {
      sorted = false;
      break;
    }
  }
  if (sorted) {
    let changed = false;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const item = value[key];
      const next = canonicalizeValue(item);
      if (next === null && item !== null) return null;
      if (next !== item) {
        changed = true;
        break;
      }
    }
    if (!changed) return value;
  }
  const ordered = sorted ? keys : keys.slice().sort();
  const out = Object.create(null);
  for (let i = 0; i < ordered.length; i++) {
    const key = ordered[i];
    const item = value[key];
    const next = canonicalizeValue(item);
    if (next === null && item !== null) return null;
    out[key] = next;
  }
  return out;
}

function canonicalAntigravityJSONFallback(input) {
  return JSON.stringify(input, (_key, value) => {
    if (!isObject(value) || JSON.isRawJSON(value)) return value;
    const keys = Object.keys(value);
    for (let i = 1; i < keys.length; i++) {
      if (keys[i - 1] > keys[i]) return Object.fromEntries(keys.sort().map(key => [key, value[key]]));
    }
    return value;
  });
}

export function canonicalAntigravityJSON(input) {
  const normalized = canonicalizeValue(input);
  if (normalized === null && input !== null) return canonicalAntigravityJSONFallback(input);
  return JSON.stringify(normalized);
}

// Project Antigravity history at the Copilot boundary. Keep the original
// message boundaries available to readers of older continuation records.
export function copilotGatewayHistory(contents) {
  const history = [], boundaries = [0];
  let modelRun;
  for (const item of contents) {
    const functionRole = item?.role === "function";
    if (!Array.isArray(item?.parts) || item.role !== "model" && !functionRole && !item.parts.some(hasSignature)) {
      modelRun = null;
      history.push(item);
      boundaries.push(history.length);
      continue;
    }

    const parts = [];
    for (const original of item.parts) {
      let part = original;
      if (hasSignature(part)) {
        part = { ...part };
        for (const key of signatureKeys) delete part[key];
        if (Object.keys(part).every(key => key === "thought" && typeof part.thought === "boolean")) continue;
      }
      if (item.role !== "model" || !textPart(part) || part.text) parts.push(part);
    }
    if (functionRole) {
      modelRun = null;
      const role = parts.length > 0 && parts.every(part => part && typeof part === "object" && part.functionResponse && typeof part.functionResponse === "object" && !Array.isArray(part.functionResponse)) ? "user" : item.role;
      history.push({ ...item, role, parts });
    } else if (item.role !== "model") {
      modelRun = null;
      history.push({ ...item, parts });
    } else if (parts.some(part => part?.functionResponse)) {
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

function settledToolPair(contents, index) {
  const [model, user] = [contents[index], contents[index + 1]];
  if (model?.role !== "model" || user?.role !== "user" || model.parts?.length !== 1 || user.parts?.length !== 1) return null;
  const [callPart, resultPart] = [model.parts[0], user.parts[0]];
  const call = callPart?.functionCall, result = resultPart?.functionResponse;
  if (!call?.id || typeof call.id !== "string" || result?.id !== call.id || result.name !== call.name
    || !isObject(result.response) || Object.keys(callPart).length !== 1 || Object.keys(resultPart).length !== 1) return null;
  return { call, result, callPart, resultPart };
}

export function restoreSubmittedToolIds(item, following, { calls, recovered }, receipts, resultDigest) {
  if (following?.role !== "user" || !Array.isArray(following.parts) || following.parts.length !== calls.length ||
      !following.parts.every(part => isObject(part?.functionResponse?.response))) return null;
  const missing = id => id === undefined || id === "";
  if (!calls.some(call => missing(call.id)) &&
      !following.parts.some(part => missing(part.functionResponse.id))) return null;

  const ids = new Map(calls.map(call => [call, call.id || recovered.get(call)]));
  const members = new Map([...ids].map(([call, id]) => [id, call.name]));
  const saved = receipts([...members.keys()]);
  const assigned = new Map();
  for (const { functionResponse: response } of following.parts) {
    if (missing(response.id)) continue;
    if (members.get(response.id) !== response.name || saved.get(response.id) !== resultDigest(response.response)) return null;
    assigned.set(response, response.id);
    members.delete(response.id);
  }
  for (const { functionResponse: response } of following.parts) {
    if (!missing(response.id)) continue;
    const digest = resultDigest(response.response);
    const matches = [...members].filter(([id, name]) => response.name === name && saved.get(id) === digest);
    if (matches.length !== 1) return null;
    const [[id]] = matches;
    assigned.set(response, id);
    members.delete(id);
  }
  return [
    { ...item, parts: item.parts.map(part => ids.has(part.functionCall) && missing(part.functionCall.id)
      ? { ...part, functionCall: { ...part.functionCall, id: ids.get(part.functionCall) } } : part) },
    { ...following, parts: following.parts.map(part => missing(part.functionResponse.id)
      ? { ...part, functionResponse: { ...part.functionResponse, id: assigned.get(part.functionResponse) } } : part) },
  ];
}

// This changes only the wire history. The caller must attest the full original
// batch and every result, so pending calls never become historical evidence.
export function restoreSettledToolGroups(request, findSize, verifies, boundaries) {
  const { contents } = request;
  if (!Array.isArray(contents) || contents.length < 5) return request;
  let output, cursor = 0;
  for (let index = 0; index + 4 < contents.length; index++) {
    const first = settledToolPair(contents, index), second = first && settledToolPair(contents, index + 2);
    if (!second) continue;
    const size = findSize(first.call.id);
    if (!size || size < 2 || size > 256 || index + size * 2 >= contents.length) continue;
    const pairs = [first, second];
    for (let member = 2; member < size; member++) {
      const pair = settledToolPair(contents, index + member * 2);
      if (!pair) break;
      pairs.push(pair);
    }
    if (pairs.length !== size || !verifies(pairs)) continue;
    output ||= [];
    for (; cursor < index; cursor++) {
      output.push(contents[cursor]);
      if (boundaries) boundaries[output.length] = cursor + 1;
    }
    output.push({ role: "model", parts: pairs.map(pair => pair.callPart) },
      { role: "user", parts: pairs.map(pair => pair.resultPart) });
    cursor = index + size * 2;
    if (boundaries) boundaries[output.length] = cursor;
    index = cursor - 1;
  }
  if (!output) return request;
  for (; cursor < contents.length; cursor++) {
    output.push(contents[cursor]);
    if (boundaries) boundaries[output.length] = cursor + 1;
  }
  return { ...request, contents: output };
}

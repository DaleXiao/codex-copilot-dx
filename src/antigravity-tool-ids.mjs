import { randomUUID } from "node:crypto";

// Only finalized, newly issued calls enter this path. Replay checks happen before it.
export function distinguishAntigravityToolIds(calls, previouslyIssued, opaque) {
  const originals = new Set(calls.map(call => call.id));
  if (!previouslyIssued.length && originals.size === calls.length) return { calls, opaque };
  const taken = new Set(previouslyIssued);
  let sourceIds;
  const issued = calls.map(call => {
    if (!taken.has(call.id)) {
      taken.add(call.id);
      return call;
    }
    let id;
    do { id = `call_ccdx_${randomUUID().replaceAll("-", "")}`; }
    while (taken.has(id) || originals.has(id));
    taken.add(id);
    (sourceIds ||= new Map()).set(id, call.id);
    return { ...call, id };
  });
  const matchingIds = Array.isArray(opaque?.ids) && opaque.ids.length === calls.length
    && JSON.stringify([...opaque.ids].sort()) === JSON.stringify(calls.map(call => call.id).sort());
  return { calls: issued, sourceIds, opaque: matchingIds ? { value: opaque.value, ids: issued.map(call => call.id), ...(opaque.model ? { model: opaque.model } : {}) } : undefined };
}

// The mapping is supplied only by verified complete groups in this request.
// Preserve distinct IDs for two calls in the same assistant message.
export function restoreAntigravityToolIds(messages, sourceIds) {
  if (!sourceIds.size) return messages;
  const remapped = new Map();
  return messages.map(message => {
    if (message.role === "tool") {
      const original = remapped.get(message.tool_call_id);
      if (!original) return message;
      remapped.delete(message.tool_call_id);
      return { ...message, tool_call_id: original };
    }
    if (message.role !== "assistant" || !message.tool_calls?.length) return message;
    const taken = new Set(message.tool_calls.filter(call => !sourceIds.has(call.id)).map(call => call.id));
    let changed = false;
    const calls = message.tool_calls.map(call => {
      const id = sourceIds.get(call.id);
      if (!id || taken.has(id)) return call;
      taken.add(id);
      remapped.set(call.id, id);
      changed = true;
      return { ...call, id };
    });
    return changed ? { ...message, tool_calls: calls } : message;
  });
}

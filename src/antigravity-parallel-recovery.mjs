import { durableToolTurn, matchDurableToolTurn } from "./antigravity-opaque-reasoning.mjs";

const structured = value => value && typeof value === "object" && !Array.isArray(value);

export function projectParallelToolResults(contents, start, plan) {
  if (!plan?.length) return [];
  const kept = new Map(), resultParts = [];
  for (const { id, call, item, part } of plan) {
    const functionCall = contents[start].parts[call].functionCall;
    const functionResponse = contents[start + item].parts[part].functionResponse;
    kept.set(call, { functionCall: { ...functionCall, id } });
    resultParts.push({ functionResponse: { ...functionResponse, id } });
  }
  const callParts = contents[start].parts.flatMap((part, index) => !part?.functionCall ? [part] : kept.has(index) ? [kept.get(index)] : []);
  return [{ role: "model", parts: callParts }, { role: "user", parts: resultParts }];
}

// Match the complete issued group, then keep only the results we can pair.
// The projection is replayed only against the exact normalized history prefix.
export function inspectParallelInterruption(contents, start, end, issued, { allowComplete = false } = {}) {
  if (start === end) return {};
  const model = contents[start];
  if (model?.role !== "model" || !Array.isArray(model.parts) || model.parts.some(part => part?.functionResponse)) return null;
  const calls = model.parts.flatMap((part, index) => part?.functionCall ? [{ call: part.functionCall, index }] : []);
  const matched = matchDurableToolTurn(issued, calls.map(entry => entry.call));
  if (!matched) return null;
  const available = new Map(calls.map(({ call, index }) => [call.id || matched.get(call), { call, index }]));
  const plan = [];
  for (let item = start + 1; item < end; item++) {
    const reply = contents[item];
    if (reply?.role !== "user" || !Array.isArray(reply.parts) || !reply.parts.length) return null;
    for (const [part, wrapper] of reply.parts.entries()) {
      const response = wrapper?.functionResponse;
      if (!structured(response?.response) || Object.keys(wrapper).length !== 1) return null;
      const candidates = response.id ? [response.id] : [...available].filter(([, value]) => value.call.name === response.name).map(([id]) => id);
      if (candidates.length !== 1) return null;
      const id = candidates[0], candidate = available.get(id);
      if (!candidate || candidate.call.name !== response.name) return null;
      available.delete(id);
      plan.push({ id, call: candidate.index, item: item - start, part });
    }
  }
  if (!plan.length) return {};
  if (!available.size && !allowComplete) return null;
  const [retained] = projectParallelToolResults(contents, start, plan);
  const proof = durableToolTurn(retained.parts.flatMap(part => part?.functionCall ? [part.functionCall] : []));
  if (!proof) return null;
  const sources = new Map(issued.issued.map(call => [call.id, call.sourceId]));
  for (const member of proof.issued) if (sources.get(member.id)) member.sourceId = sources.get(member.id);
  if (!available.size) proof.value = issued.value;
  return { plan, proof };
}

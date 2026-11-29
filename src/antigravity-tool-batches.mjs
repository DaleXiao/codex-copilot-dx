import { createHash } from "node:crypto";
import { httpError } from "./http-errors.mjs";
import { MAX_OPAQUE_LENGTH } from "./antigravity-opaque-reasoning.mjs";

const MAX_PENDING_BATCHES = 24;
const MAX_BATCH_BYTES = 64 * 1024;
const MAX_LAUNCH_BYTES = 16 * 1024 * 1024;

const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === "object" && !Array.isArray(item) && !JSON.isRawJSON(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const digest = value => createHash("sha256").update(canonical(value) ?? "").digest("hex");
const structured = value => value && typeof value === "object" && !Array.isArray(value);
const hasId = value => value !== undefined && value !== "";

function conflict(message, reason = "conflict") {
  return Object.assign(httpError(message, 409), { code: "ccdx_antigravity_tool_batch_" + reason });
}

const alreadySubmitted = () => conflict("Antigravity already submitted this tool batch", "replayed");
const callIds = calls => JSON.stringify(calls.map(call => call.id));

function checkResultProof(record, index, proof) {
  if (record.results[index] !== undefined && record.results[index] !== proof)
    throw conflict("Antigravity changed a tool result that it already submitted");
}

function acceptResults(record, proofs) {
  proofs.forEach((proof, index) => checkResultProof(record, index, proof));
  proofs.forEach((proof, index) => { record.results[index] = proof; });
}

export function gatewayConversationId(request) {
  const label = request?.labels?.root_cascade_id || request?.labels?.cascade_id;
  for (const [type, value] of [["cascade", label], ["session", request?.sessionId]]) {
    if (typeof value === "string" && value.trim() && value.length <= 160) return type + ":" + value;
  }
  return null;
}

export function hasRepeatedToolName(calls) {
  return calls.length > new Set(calls.map(call => call.name)).size;
}

export function gatewayToolBatchAnchor(request) {
  const start = request.contents.length;
  return { start, prefix: digest(request.contents) };
}

function matchingPrefixes(contents, records) {
  const starts = [...new Set(records.map(record => record.start))].filter(start => start <= contents.length).sort((a, b) => a - b);
  const prefixes = new Map(), hash = createHash("sha256").update("[");
  let index = 0;
  for (const start of starts) {
    while (index < start) {
      if (index) hash.update(",");
      hash.update(canonical(contents[index++]) ?? "null");
    }
    prefixes.set(start, hash.copy().update("]").digest("hex"));
  }
  return prefixes;
}

export function createAntigravityToolBatches() {
  const launches = new WeakMap();

  function stage(launch, scope, anchor, calls, opaque) {
    if (!launch || !scope || !anchor) throw conflict("Antigravity did not provide a stable conversation identifier for this tool batch");
    const bytes = Buffer.byteLength(canonical(calls));
    if (bytes > MAX_BATCH_BYTES) throw conflict("Antigravity tool batch exceeds its continuation limit", "capacity");
    let state = launches.get(launch);
    if (!state) launches.set(launch, state = { records: [], bytes: 0, pending: 0 });
    const { records } = state;
    const { start, prefix } = anchor;
    if (records.some(record => record.scope === scope && record.start === start && record.prefix === prefix))
      throw conflict("Antigravity already has a tool batch at this step");
    if (state.pending >= MAX_PENDING_BATCHES) throw conflict("Antigravity has too many unfinished tool batches", "capacity");
    const ids = callIds(calls);
    const reasoning = typeof opaque?.value === "string" && opaque.value.length <= MAX_OPAQUE_LENGTH
      && Array.isArray(opaque.ids) && opaque.ids.length === calls.length
      && new Set(opaque.ids).size === calls.length && calls.every(call => opaque.ids.includes(call.id)) ? opaque.value : null;
    const members = calls.map(({ id, name, args }) => ({ id, name, argumentsDigest: digest(args) }));
    // Reserve room for result digests before delivering any tools. A launch
    // retains its verified history until it ends, even across a history rewrite.
    const proofBytes = Buffer.byteLength(canonical([scope, anchor, members, ids])) + calls.length * 64
      + Buffer.byteLength(reasoning || "") + 128;
    if (state.bytes + proofBytes + bytes > MAX_LAUNCH_BYTES)
      throw conflict("Antigravity launch has reached its tool history limit", "capacity");
    records.push({ scope, start, prefix, members, ids, reasoning, calls, bytes, issued: 1, results: [] });
    state.pending++;
    state.bytes += proofBytes + bytes;
    return calls[0];
  }

  function resume(launch, scope, request) {
    if (!launch || !scope) return { request };
    const state = launches.get(launch);
    if (!state) return { request };
    const records = state.records.filter(record => record.scope === scope);
    if (!records.length) return { request };
    const { contents } = request;
    if (!Array.isArray(contents)) return { request };
    const patches = [], reasoningTurns = new Map(), verified = new WeakSet();
    const prefixes = matchingPrefixes(contents, records);
    let finalBatch;
    for (const record of records) {
      const { start, calls, members } = record;
      if (prefixes.get(start) !== record.prefix) {
        if (!calls) continue;
        throw conflict("Antigravity changed the history of a pending tool batch");
      }
      const end = start + 2 * members.length;
      if (!calls && contents.length <= end) throw alreadySubmitted();
      if (contents.length === start) return { call: calls[0] };
      const callParts = [], resultParts = [], proofs = [];
      let allResultIdsMissing = true;
      let firstModel;
      for (const [index, { id, name, argumentsDigest }] of members.entries()) {
        const offset = start + 2 * index, model = contents[offset], reply = contents[offset + 1];
        if (!model && contents.length === offset) return { call: calls[index], claim() {
          if (!record.calls) throw alreadySubmitted();
          acceptResults(record, proofs);
          record.issued = Math.max(record.issued, index + 1);
        } };
        if (index >= record.issued || model?.role !== "model" || !Array.isArray(model.parts)
          || !["user", "model"].includes(reply?.role) || !Array.isArray(reply.parts) || reply.parts.length !== 1)
          throw conflict("Antigravity tool results do not match the issued step");
        const reported = model.parts.filter(part => part?.functionCall);
        const echoed = reported[0]?.functionCall, result = reply.parts[0]?.functionResponse;
        if (reported.length !== 1 || index > 0 && model.parts.length !== 1
          || echoed.name !== name || hasId(echoed.id) && echoed.id !== id || !structured(echoed.args) || digest(echoed.args) !== argumentsDigest
          || !structured(result?.response) || result.name !== name || hasId(result.id) && result.id !== id)
          throw conflict("Antigravity tool results do not match the issued call");
        const proof = digest(result.response);
        allResultIdsMissing &&= !hasId(result.id);
        checkResultProof(record, index, proof);
        proofs.push(proof);
        if (index === 0) firstModel = model.parts.filter(part => !part?.functionCall);
        const part = { ...reported[0], functionCall: { id, name, args: echoed.args } };
        verified.add(part);
        callParts.push(part);
        resultParts.push({ ...reply.parts[0], functionResponse: { ...result, id } });
      }
      patches.push({ start, count: end - start, replacement: [
        { role: "model", parts: [...firstModel, ...callParts] }, { role: "user", parts: resultParts },
      ] });
      if (record.reasoning) reasoningTurns.set(record.ids, record.reasoning);
      if (contents.length === end) finalBatch = { record, proofs, allResultIdsMissing };
      else if (calls) throw conflict("Antigravity advanced before the tool batch was submitted");
    }
    if (!patches.length) return { request };
    const restored = contents.slice();
    for (const { start, count, replacement } of patches.sort((a, b) => b.start - a.start)) restored.splice(start, count, ...replacement);
    return {
      request: { ...request, contents: restored },
      verifies: parts => parts.some(part => verified.has(part))
        && parts.every(part => !part?.functionCall || verified.has(part)),
      ...(reasoningTurns.size ? { attachReasoning(body) {
        const messages = body.messages.map(message => {
          if (message.role !== "assistant" || !message.tool_calls?.length || Object.hasOwn(message, "reasoning_opaque")) return message;
          const value = reasoningTurns.get(callIds(message.tool_calls));
          return value ? { ...message, reasoning_opaque: value } : message;
        });
        return { ...body, messages };
      } } : {}),
      ...(finalBatch ? { claim() {
        const { record, proofs, allResultIdsMissing } = finalBatch;
        if (!record.calls) throw alreadySubmitted();
        acceptResults(record, proofs);
        record.calls = null;
        state.bytes -= record.bytes;
        state.pending--;
        return allResultIdsMissing;
      } } : {}),
    };
  }

  return { stage, resume };
}

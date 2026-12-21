import { createHash } from "node:crypto";
import { httpError } from "./http-errors.mjs";
import { MAX_OPAQUE_LENGTH, compatibleOpaqueReasoningModel } from "./antigravity-opaque-reasoning.mjs";
import { antigravityHistoryDigests, isAntigravityUserInput } from "./antigravity-continuation.mjs";

const MAX_PENDING_BATCHES = 24;
const MAX_BATCH_BYTES = 512 * 1024;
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
    throw conflict("Antigravity changed a tool result that it already submitted", "result_changed");
}

function acceptResults(record, proofs) {
  proofs.forEach((proof, index) => checkResultProof(record, index, proof));
  proofs.forEach((proof, index) => { record.results[index] = proof; });
}

function serialCall(model, member, subsequent) {
  if (model?.role !== "model" || !Array.isArray(model.parts) || subsequent && model.parts.length !== 1) return null;
  const reported = model.parts.filter(part => part?.functionCall);
  if (reported.length !== 1) return null;
  const call = reported[0].functionCall;
  return call.name === member.name && (!hasId(call.id) || call.id === member.id)
    && structured(call.args) && digest(call.args) === member.argumentsDigest ? reported[0] : null;
}

function serialPair(contents, offset, member, subsequent) {
  const reply = contents[offset + 1];
  if (!["user", "model"].includes(reply?.role) || !Array.isArray(reply.parts) || reply.parts.length !== 1) return null;
  const resultPart = reply.parts[0], result = resultPart?.functionResponse;
  if (!structured(result?.response) || result.name !== member.name || hasId(result.id) && result.id !== member.id) return null;
  const callPart = serialCall(contents[offset], member, subsequent);
  return callPart && { callPart, resultPart, proof: digest(result.response) };
}

function interruptedBatch(record, fromItem, proofs) {
  const { issued } = record;
  return {
    interruption: { id: record.key, fromItem, keep: proofs.length, proofs, toolMayHaveRun: issued > proofs.length,
      commitProofs(current) {
        if (current.issued !== issued) throw conflict("Antigravity tool delivery changed during recovery. Send the new message again.", "delivery_changed");
        acceptResults(current, proofs);
      },
    },
  };
}

const validConversationId = value => typeof value === "string" && value.trim() && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);

export function antigravityCascadeId(labels) {
  return [labels?.cascade_id, labels?.root_cascade_id].find(validConversationId);
}

export function antigravityForkSourceId(labels) {
  const source = labels?.fork_source_cascade_id, child = antigravityCascadeId(labels);
  const boundary = labels?.fork_boundary_step_index;
  if (!child || !validConversationId(source) || source === child
    || !/^(?:0|[1-9]\d{0,8})$/.test(String(boundary))) return null;
  return source;
}

export function gatewayConversationIds(request) {
  const labels = request?.labels;
  const cascade = antigravityCascadeId(labels);
  // A child can share the launch's session ID with its parent and siblings.
  const child = validConversationId(labels?.root_cascade_id) && cascade !== labels.root_cascade_id;
  return [["cascade", cascade], ["session", child ? undefined : request?.sessionId]]
    .filter(([, value]) => validConversationId(value)).map(([type, value]) => type + ":" + value);
}

export function gatewayConversationId(request) {
  return gatewayConversationIds(request)[0] || null;
}

export function hasRepeatedToolName(calls) {
  return calls.length > new Set(calls.map(call => call.name)).size;
}

export function gatewayToolBatchAnchor(request) {
  const start = request.contents.length;
  return { start, prefix: antigravityHistoryDigests(request.contents, [start]).get(start) };
}

export function createAntigravityToolBatches(continuation, { allowFamily = false } = {}) {
  const launches = new WeakMap();
  const retired = new WeakSet();

  function replaceLaunch(previous, next) {
    retired.add(previous);
    const state = launches.get(previous);
    launches.delete(previous);
    if (!state) return;
    // Keep only records for submitted batches. Pending tool delivery belongs to the old listener.
    const history = (state.history || []).concat(state.records.filter(record => !record.calls));
    let remaining = MAX_LAUNCH_BYTES;
    let start = history.length;
    while (start && history[start - 1].proofBytes <= remaining) remaining -= history[--start].proofBytes;
    if (start < history.length) launches.set(next, { records: [], bytes: 0, pending: 0, history: history.slice(start) });
  }

  function stage(launch, scope, anchor, calls, opaque, durable) {
    if (!launch || !scope || !anchor) throw conflict("Antigravity did not provide a stable conversation identifier for this tool batch");
    if (retired.has(launch)) throw conflict("Antigravity gateway was replaced before tool delivery");
    const bytes = Buffer.byteLength(canonical(calls));
    if (bytes > MAX_BATCH_BYTES) throw conflict("Antigravity tool batch exceeds its continuation limit", "capacity");
    let state = launches.get(launch);
    if (!state) launches.set(launch, state = { records: [], bytes: 0, pending: 0 });
    const records = durable ? durable.records.list("batch", ["pending", "submitted"]).map(row => row.value) : state.records;
    const { start, prefix, canonical: normalized, tail } = anchor;
    const sameStep = record => record.scope === scope && record.start === start && record.prefix === prefix;
    if (records.some(sameStep) || state.history?.some(sameStep))
      throw conflict("Antigravity already has a tool batch at this step");
    if ((durable ? records.filter(record => record.calls).length : state.pending) >= MAX_PENDING_BATCHES)
      throw conflict("Antigravity has too many unfinished tool batches", "capacity");
    const ids = callIds(calls);
    const reasoning = typeof opaque?.value === "string" && opaque.value.length <= MAX_OPAQUE_LENGTH
      && Array.isArray(opaque.ids) && opaque.ids.length === calls.length
      && new Set(opaque.ids).size === calls.length && calls.every(call => opaque.ids.includes(call.id)) ? opaque.value : null;
    const reasoningModel = reasoning && typeof opaque?.model === "string" && opaque.model ? opaque.model : null;
    const members = calls.map(({ id, name, args }) => ({ id, name, argumentsDigest: digest(args) }));
    // Reserve room for result digests before delivering any tools.
    const proofBytes = Buffer.byteLength(canonical([scope, anchor, members, ids])) + calls.length * 64
      + Buffer.byteLength(reasoning || "") + Buffer.byteLength(reasoningModel || "") + 128;
    if (!durable && state.bytes + proofBytes + bytes > MAX_LAUNCH_BYTES)
      throw conflict("Antigravity launch has reached its tool history limit", "capacity");
    const record = { scope, start, prefix, ...(normalized ? { canonical: true } : {}), ...(tail ? { tail } : {}),
      members, ids, reasoning, ...(reasoningModel ? { reasoningModel } : {}), calls, bytes, proofBytes, issued: 1, results: [], at: Date.now() };
    if (durable) durable.records.put("batch", durable.id, "pending", { ...record, key: durable.id });
    else {
      records.push(record);
      state.pending++;
      state.bytes += proofBytes + bytes;
    }
    return calls[0];
  }

  function resume(launch, scope, request, owner, recovering, legacy, allowInterruption = false, { model, upstreamModel, previousModel } = {}) {
    if (!launch || !scope) return { request };
    const state = launches.get(launch);
    const durable = Boolean(continuation && owner);
    if (!durable && !state) return { request };
    const sameScope = record => record.scope === scope;
    let wireModel;
    const current = durable ? continuation.view(scope, owner, db => {
      wireModel = db.get("wire-model", "model")?.value;
      return db.list("batch", ["pending", "submitted"]).flatMap(row => {
        if (row.id !== recovering?.id) return [row.value];
        return recovering.keep ? [{ ...row.value, calls: null, members: row.value.members.slice(0, recovering.keep),
          results: recovering.proofs ?? row.value.results,
          reasoning: recovering.keep === row.value.members.length ? row.value.reasoning : null }] : [];
      });
    }) : state.records.filter(sameScope);
    const records = !durable && state.history ? state.history.filter(sameScope).concat(current) : current;
    if (!records.length) return { request };
    const { contents } = request;
    if (!Array.isArray(contents)) return { request };
    const newMessage = durable && allowInterruption && !recovering && isAntigravityUserInput(contents.at(-1))
      ? contents.length - 1 : -1;
    const patches = [], reasoningTurns = new Map(), verified = new WeakSet();
    const prefixes = antigravityHistoryDigests(contents, records.map(record => record.start));
    const legacyPrefixes = legacy && antigravityHistoryDigests(legacy.contents, records.filter(record => !record.canonical).map(record => record.start));
    const anchored = new Map();
    for (const record of records) {
      if (prefixes.get(record.start) === record.prefix) anchored.set(record, record.start);
      else if (!record.canonical && legacyPrefixes?.get(record.start) === record.prefix) anchored.set(record, legacy.boundaries[record.start]);
    }
    const reserved = new Set(anchored.values()), occupied = new Set();
    let firstCalls;
    function locateSubmitted(record) {
      if (!durable || !record.members.length || record.results.length !== record.members.length) return undefined;
      if (!firstCalls) {
        firstCalls = new Map();
        for (const [position, item] of contents.entries()) {
          if (item?.role !== "model" || !Array.isArray(item.parts)) continue;
          const parts = item.parts.filter(part => part?.functionCall);
          if (parts.length !== 1) continue;
          const call = parts[0].functionCall;
          if (typeof call.name !== "string" || !structured(call.args)) continue;
          const key = canonical([call.name, digest(call.args)]);
          const positions = firstCalls.get(key) || [];
          positions.push(position);
          firstCalls.set(key, positions);
        }
      }
      const { name, argumentsDigest } = record.members[0];
      const matches = (firstCalls.get(canonical([name, argumentsDigest])) || []).filter(start => !reserved.has(start)
        && record.members.every((member, index) => serialPair(contents, start + 2 * index, member, index > 0)?.proof === record.results[index]));
      if (matches.length > 1) throw conflict("Antigravity tool history matches several completed batches", "ambiguous");
      return matches[0];
    }
    function locatePending(record) {
      if (!durable) return undefined;
      const { id } = record.members[0];
      const tail = record.tail ?? continuation.view(scope, owner, db => {
        const checkpoint = db.get("attempt", record.key)?.value;
        if (checkpoint?.checkpoint === record.start && checkpoint.fingerprint === record.prefix) return checkpoint.tail;
      });
      if (!tail?.count) return undefined;
      let found;
      for (let offset = tail.count; offset < record.start && offset + 1 < contents.length; offset++) {
        if (reserved.has(offset)) continue;
        const pair = serialPair(contents, offset, record.members[0], false);
        if (!pair || pair.callPart.functionCall.id !== id && pair.resultPart.functionResponse.id !== id) continue;
        if (record.results[0] !== undefined && record.results[0] !== pair.proof) continue;
        const suffix = contents.slice(offset - tail.count, offset);
        if (antigravityHistoryDigests(suffix, [tail.count]).get(tail.count) !== tail.digest) continue;
        if (found !== undefined) throw conflict("Antigravity tool history matches several pending steps", "ambiguous");
        found = offset;
      }
      return found;
    }
    let finalBatch;
    for (const record of records) {
      const { calls, members } = record;
      const start = anchored.get(record) ?? (calls ? locatePending(record) : locateSubmitted(record));
      if (start === undefined) {
        if (!calls) continue;
        throw conflict("Antigravity changed the history of a pending tool batch", "history_changed");
      }
      const end = start + 2 * members.length;
      for (let position = start; position < end; position++) {
        if (occupied.has(position)) throw conflict("Antigravity tool history matches several completed batches", "ambiguous");
        occupied.add(position);
      }
      if (!calls && contents.length <= end) throw alreadySubmitted();
      if (contents.length === start) {
        if (durable) throw alreadySubmitted();
        return { call: calls[0] };
      }
      const callParts = [], resultParts = [], proofs = [];
      let allResultIdsMissing = true;
      let firstModel;
      for (const [index, member] of members.entries()) {
        const { id, name } = member;
        const offset = start + 2 * index, model = contents[offset];
        // A new user message can interrupt delivery. Every preceding pair has already been checked.
        if (calls && (newMessage === offset
          || newMessage === offset + 1 && index < record.issued && serialCall(model, member, index > 0)))
          return interruptedBatch(record, model, proofs);
        if (!model && contents.length === offset) {
          if (durable && index < record.issued) throw alreadySubmitted();
          return { call: calls[index], claim() {
            if (durable) return continuation.change(scope, owner, db => {
              const next = db.get("batch", record.key);
              if (next?.state !== "pending" || db.get("attempt", record.key)?.state !== "tool_wait" || next.value.issued !== index) throw alreadySubmitted();
              acceptResults(next.value, proofs);
              next.value.issued = index + 1;
              db.put("batch", record.key, "pending", next.value);
            });
            if (!record.calls || launches.get(launch) !== state) throw alreadySubmitted();
            acceptResults(record, proofs);
            record.issued = Math.max(record.issued, index + 1);
          } };
        }
        if (index >= record.issued)
          throw conflict("Antigravity tool results do not match the issued step", "issued_step");
        const pair = serialPair(contents, offset, member, index > 0);
        if (!pair) throw conflict("Antigravity tool results do not match the issued call", "issued_call");
        const { callPart, resultPart, proof } = pair;
        const result = resultPart.functionResponse;
        allResultIdsMissing &&= !hasId(result.id);
        checkResultProof(record, index, proof);
        proofs.push(proof);
        if (index === 0) firstModel = model.parts.filter(part => !part?.functionCall);
        const part = { ...callPart, functionCall: { id, name, args: callPart.functionCall.args } };
        verified.add(part);
        callParts.push(part);
        resultParts.push({ ...resultPart, functionResponse: { ...result, id } });
      }
      if (calls && newMessage === end) return interruptedBatch(record, contents[end], proofs);
      patches.push({ start, count: end - start, replacement: [
        { role: "model", parts: [...firstModel, ...callParts] }, { role: "user", parts: resultParts },
      ] });
      const reasoningMatches = !upstreamModel ? true
        : record.reasoningModel ? compatibleOpaqueReasoningModel(record.reasoningModel, upstreamModel, allowFamily)
        : wireModel?.upstreamModel ? compatibleOpaqueReasoningModel(wireModel.upstreamModel, upstreamModel, allowFamily)
        : wireModel?.id ? !model || compatibleOpaqueReasoningModel(wireModel.id, model, allowFamily)
        : !previousModel || !model || compatibleOpaqueReasoningModel(previousModel, model, allowFamily);
      if (record.reasoning && reasoningMatches) reasoningTurns.set(record.ids, record.reasoning);
      if (contents.length === end) finalBatch = { record, proofs, allResultIdsMissing };
      else if (calls) throw conflict("Antigravity advanced before the tool batch was submitted", "advanced");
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
      ...(finalBatch ? { claim(db) {
        const { record, proofs, allResultIdsMissing } = finalBatch;
        if (durable) {
          const next = db.get("batch", record.key);
          if (next?.state !== "pending") throw alreadySubmitted();
          acceptResults(next.value, proofs);
          next.value.calls = null;
          db.put("batch", record.key, "submitted", next.value);
          return allResultIdsMissing;
        }
        if (!record.calls || launches.get(launch) !== state) throw alreadySubmitted();
        acceptResults(record, proofs);
        record.calls = null;
        state.bytes -= record.bytes;
        state.pending--;
        return allResultIdsMissing;
      } } : {}),
    };
  }

  return { stage, resume, replaceLaunch };
}

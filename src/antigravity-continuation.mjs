import { createHash } from "node:crypto";
import { continuationError } from "./antigravity-continuation-store.mjs";
import { durableToolKeys, durableToolTurn, matchDurableToolTurn } from "./antigravity-opaque-reasoning.mjs";
import { parseAntigravityJSON } from "./antigravity-chat-bridge.mjs";
import { copilotGatewayHistory } from "./antigravity-history.mjs";

const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === "object" && !Array.isArray(item) && !JSON.isRawJSON(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const blockers = ["sent", "unknown", "recovery", "tool_wait"];
const replay = () => continuationError("already_sent", "This Antigravity request was already submitted. Check continuation recovery in CCDX before retrying.");
const unresolved = id => continuationError("outcome_unknown", "Antigravity has an unfinished turn. In CCDX choose Continue from confirmed progress"
  + (id ? " (" + id.slice(0, 8) + ")" : "") + ", then send a new message here.");
const newMessage = item => item?.role === "user" && item.parts?.length
  && item.parts.every(part => typeof part?.text === "string" && Object.keys(part).length === 1)
  && item.parts.some(part => part.text.trim());

// 1.5.7's digest is still used to read old checkpoint and batch positions.
export function antigravityHistoryDigests(contents, lengths) {
  const digest = createHash("sha256");
  const result = new Map();
  let position = 0;
  for (const length of [...new Set(lengths)].filter(length => length <= contents.length).sort((a, b) => a - b)) {
    while (position < length) {
      const item = contents[position++];
      if (item?.role !== "model" || !Array.isArray(item.parts)) {
        digest.update(canonical(item) ?? "null").update("\0");
        continue;
      }
      const parts = [];
      for (const part of item.parts) {
        if (!part || typeof part !== "object") { parts.push(part);continue; }
        const { thoughtSignature, thought_signature, ...payload } = part;
        const fields = Object.keys(payload);
        if (!fields.length && (thoughtSignature || thought_signature)) continue;
        if (typeof payload.text === "string" && fields.every(key => key === "text" || key === "thought")) {
          if (!payload.text) continue;
          const previous = parts.at(-1), thought = payload.thought === true;
          if (previous && Object.keys(previous).every(key => key === "text" || key === "thought") && typeof previous.text === "string" && Boolean(previous.thought) === thought)
            previous.text += payload.text;
          else parts.push({ text: payload.text, ...(thought ? { thought } : {}) });
        } else parts.push(payload);
      }
      digest.update(canonical({ ...item, parts })).update("\0");
    }
    result.set(length, digest.copy().digest("hex"));
  }
  return result;
}

const historyDigest = (contents, length = contents.length) => antigravityHistoryDigests(contents, [length]).get(length);

export function createAntigravityContinuation(store) {
  const active = new Set();
  const ticket = (scope, fingerprint) => store.fingerprint("attempt", scope + "\0" + fingerprint);
  const index = (name, value) => store.fingerprint(name, value);

  function prepare(scope, owner, request, aliases = []) {
    if (!Array.isArray(request.contents)) return { request };
    const raw = request.contents;
    const { contents, boundaries } = copilotGatewayHistory(raw);
    const checkpoint = contents.length, digest = historyDigest(contents), id = ticket(scope, "canonical\0" + digest);
    const legacy = ticket(scope, digest);
    const rawLegacy = raw.length !== contents.length || raw.some((item, i) => item?.role !== contents[i]?.role)
      ? ticket(scope, historyDigest(raw)) : null;
    const attemptKeys = rawLegacy ? [id, legacy, rawLegacy] : [id, legacy];
    const priorAttempt = db => {
      const attempts = db.getMany("attempt", attemptKeys);
      return attemptKeys.map(key => attempts.get(key)).find(row => row && row.state !== "rejected");
    };
    const { existing, waiting, rewrites, batch } = store.view(scope, owner, db => {
      const waiting = db.list("attempt", blockers).at(-1);
      return {
        existing: priorAttempt(db), waiting,
        rewrites: db.list("rewrite").map(row => row.value),
        batch: waiting?.state === "recovery" ? db.get("batch", waiting.id)?.value : null,
      };
    });
    if (existing) {
      if (existing.state === "sent" || existing.state === "unknown" || existing.state === "recovery") throw unresolved(existing.id);
      throw replay();
    }
    const locations = rewrites.map(cut => cut.through);
    if (waiting?.state === "recovery" || waiting?.state === "tool_wait") locations.push(waiting.value.checkpoint);
    const canonicalPrefixes = antigravityHistoryDigests(contents, locations);
    const legacyPrefixes = antigravityHistoryDigests(raw, [
      ...rewrites.filter(cut => !cut.canonical).map(cut => cut.through),
      ...(waiting && !waiting.value.canonical ? [waiting.value.checkpoint] : []),
    ]);
    function positions(from, through, proof) {
      if (canonicalPrefixes.get(through) === proof.fingerprint) return { from, through };
      if (!proof.canonical && legacyPrefixes.get(through) === proof.fingerprint)
        return { from: boundaries[from], through: boundaries[through] };
      return null;
    }
    const project = extra => {
      const cuts = rewrites.map(cut => positions(cut.from, cut.through, cut)).filter(Boolean);
      if (extra) cuts.push(extra);
      if (!cuts.length) return contents;
      const projected = contents.slice();
      for (const cut of cuts.reverse()) projected.splice(cut.from, cut.through - cut.from);
      return projected;
    };
    let recovering, value = { ...request, contents };
    if (waiting?.state === "recovery") {
      const boundary = positions(0, waiting.value.checkpoint, waiting.value)?.through;
      if (boundary === undefined || contents.length <= boundary || !newMessage(contents.at(-1))) throw unresolved(waiting.id);
      const known = batch?.results.length || 0;
      const keep = contents.length >= boundary + known * 2 + 1 ? known : 0;
      const from = boundary + keep * 2, through = contents.length - 1;
      const cut = { from, through, fingerprint: historyDigest(contents, through), canonical: true };
      recovering = { id: waiting.id, cut, keep };
      value = { ...request, contents: project(cut), tools: [],
        toolConfig: { functionCallingConfig: { mode: "NONE" } } };
    } else {
      if (waiting && waiting.state !== "tool_wait") throw unresolved(waiting.id);
      if (rewrites.length) value.contents = project();
    }

    const reasoning = new Map(), inspected = new WeakMap(), verifiedCalls = new Set();
    const waitingParts = waiting?.state === "tool_wait" && contents[positions(0, waiting.value.checkpoint, waiting.value)?.through]?.parts;
    let finished = false, holdsToolResults = false;
    function verifyTools(parts, verifiedBatch = false) {
      if (inspected.has(parts)) return inspected.get(parts);
      const calls = parts.flatMap(part => part?.functionCall ? [part.functionCall] : []);
      const match = store.view(scope, owner, db => {
        if (!calls.length) return null;
        const keys = durableToolKeys(calls);
        const exact = keys.ids && db.get("tools", index("call-ids", keys.ids));
        const explicit = keys.ids ? [] : calls.filter(call => typeof call.id === "string" && call.id).map(call => index("issued-call", call.id));
        const refs = new Set([...db.getMany("issued", explicit).values()].map(row => row.value.ref).filter(Boolean));
        const indexed = refs.size === 1 && db.get("tools", refs.values().next().value)?.value;
        const waitingProof = !keys.ids && parts === waitingParts && db.get("tools", index("call-ids", JSON.stringify([...waiting.value.ids].sort())))?.value;
        const payload = !exact && !keys.ids && keys.payload && db.get("tool-index", index("call-payload", keys.payload));
        const proof = exact?.value || indexed || (matchDurableToolTurn(waitingProof, calls) ? waitingProof : null)
          || payload?.value?.ref && db.get("tools", payload.value.ref)?.value;
        const tools = matchDurableToolTurn(proof, calls);
        if (tools) {
          for (const call of proof.issued) verifiedCalls.add(call.id);
          if (proof.value) reasoning.set(JSON.stringify(proof.issued.map(call => call.id).sort()), proof.value);
        }
        if (!tools && verifiedBatch) for (const call of calls) verifiedCalls.add(call.id);
        return tools || verifiedBatch || null;
      });
      inspected.set(parts, match);
      return match;
    }

    return {
      id, request: value, recovering, verifyTools, legacyHistory: value.contents === contents ? { contents: raw, boundaries } : null,
      anchor: { start: value.contents.length, prefix: value.contents === contents ? digest : historyDigest(value.contents), canonical: true },
      recoveryCode() { return !finished && active.has(id) ? id.slice(0, 8) : null; },
      attachReasoning(chat) {
        if (!reasoning.size) return chat;
        return { ...chat, messages: chat.messages.map(message => {
          if (message.role !== "assistant" || !message.tool_calls?.length || message.reasoning_opaque) return message;
          const value = reasoning.get(JSON.stringify(message.tool_calls.map(call => call.id).sort()));
          return value ? { ...message, reasoning_opaque: value } : message;
        }) };
      },
      begin(chat, claim) {
        const submitted = [];
        for (let position = chat.messages.length - 1; position >= 0 && chat.messages[position].role === "tool"; position--) {
          const message = chat.messages[position];
          submitted.push({ id: index("submitted-call", message.tool_call_id), verified: verifiedCalls.has(message.tool_call_id),
            digest: index("tool-result", canonical(parseAntigravityJSON(message.content))) });
        }
        let idless = false;
        store.change(scope, owner, db => {
          const previous = priorAttempt(db);
          if (previous) throw replay();
          const latest = db.list("attempt", blockers).at(-1);
          if (latest?.id !== waiting?.id || latest?.state !== waiting?.state) throw unresolved(latest?.id);
          const previousResults = db.getMany("submitted", submitted.map(result => result.id));
          for (const result of submitted) {
            if (!result.verified)
              throw continuationError("tool_origin", "CCDX could not verify that this tool was issued by the selected Antigravity conversation.");
            const prior = previousResults.get(result.id);
            if (prior) {
              if (prior.value.digest === result.digest) throw replay();
              throw continuationError("tool_result_conflict", "Antigravity changed an already submitted tool result.");
            }
          }
          if (latest?.state === "tool_wait") {
            const ids = new Set(chat.messages.filter(message => message.role === "tool").map(message => message.tool_call_id));
            if (!latest.value.ids.every(call => ids.has(call))) throw unresolved(latest.id);
          }
          if (latest) {
            db.put("attempt", latest.id, recovering ? "abandoned" : "complete", latest.value);
            if (recovering) {
              const batch = db.get("batch", latest.id);
              if (batch?.state === "pending") {
                const retained = recovering.keep;
                db.put("batch", latest.id, retained ? "submitted" : "abandoned", {
                  ...batch.value, calls: null, members: batch.value.members.slice(0, retained), reasoning: null,
                });
              }
              if (recovering.cut.through > recovering.cut.from) db.put("rewrite", id, "verified", recovering.cut);
            }
          }
          idless = claim?.(db) === true;
          db.put("attempt", id, "sent", { checkpoint, fingerprint: digest, canonical: true, at: Date.now() });
          db.bindAliases(aliases);
          for (const result of submitted) db.put("submitted", result.id, "sent", { digest: result.digest });
        });
        holdsToolResults = submitted.length > 0;
        active.add(id);
        return idless;
      },
      finish(calls, opaque, stage) {
        const proof = calls.length ? durableToolTurn(calls, opaque) : null;
        if (calls.length && !proof) throw continuationError("evidence", "Antigravity could not record the complete outbound tool call.");
        const next = store.change(scope, owner, db => {
          const attempt = db.get("attempt", id);
          if (attempt?.state !== "sent") throw unresolved();
          const keys = calls.length ? durableToolKeys(calls) : null;
          if (proof) {
            const key = index("call-ids", keys.ids), old = db.get("tools", key);
            if (old) throw continuationError("tool_already_issued", "The model reused an Antigravity tool call that was already issued.");
            const issuedKeys = proof.issued.map(call => index("issued-call", call.id));
            if (db.getMany("issued", issuedKeys).size)
              throw continuationError("tool_already_issued", "The model reused an Antigravity tool call ID.");
            for (const issued of issuedKeys) {
              db.put("issued", issued, "verified", { ref: key });
            }
            db.put("tools", key, "verified", proof);
            const payload = index("call-payload", keys.payload);
            const previous = db.get("tool-index", payload);
            db.put("tool-index", payload, "verified", { ref: previous && previous.value.ref !== key ? null : key });
          }
          const next = stage?.(db, id);
          db.put("attempt", id, calls.length ? "tool_wait" : "complete",
            { ...attempt.value, ...(calls.length ? { ids: calls.map(call => call.id) } : {}) });
          return next;
        });
        finished = true;
        return next;
      },
      rejected() {
        if (holdsToolResults || recovering) return;
        store.change(scope, owner, db => {
          const attempt = db.get("attempt", id);
          if (attempt?.state === "sent") db.put("attempt", id, "rejected", attempt.value);
        });
        finished = true;
      },
      end() {
        if (!active.delete(id) || finished) return;
        store.change(scope, owner, db => {
          const entry = db.get("attempt", id);
          if (entry?.state === "sent") db.put("attempt", id, "unknown", entry.value);
        });
      },
    };
  }

  return {
    prepare,
    recoveryRows(owner) {
      return store.recoveryRows(owner).filter(({ record, kind }) => kind === "attempt" && !active.has(record.id)).map(({ record }) => ({
        id: record.id, at: record.value.at, state: record.state === "tool_wait" ? "tool" : record.state === "recovery" ? "ready" : "upstream",
      }));
    },
    arm(owner, id) {
      if (active.has(id)) throw unresolved(id);
      store.arm(owner, id);
    },
  };
}

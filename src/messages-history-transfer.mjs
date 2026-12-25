import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { accessSettingsPath } from "./access-settings.mjs";
import { readBoundedFile } from "./bounded-file.mjs";
import { atomicWriteFile, atomicWriteFilePair } from "./atomic-file.mjs";
import { withFileLock } from "./lock.mjs";

const grants = new WeakMap(), HASH = /^[a-f0-9]{64}$/, LIMIT = 1024, TOOL_LIMIT = 64, MAX_TOOLS_BYTES = 512 * 1024;
const toolHash = (owner, id) => createHash("sha256").update(owner + "\0" + id).digest("hex");
const digest = value => createHash("sha256").update(JSON.stringify(value, (key, entry) => key === "cache_control" ? undefined : entry)).digest("hex");
const semanticDigest = value => createHash("sha256").update(JSON.stringify(value, (_key, entry) => entry && typeof entry === "object" && !Array.isArray(entry)
  ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry)).digest("hex");
const parts = message => Array.isArray(message?.content) ? message.content : [];
const historyMessages = messages => messages.filter(message => message?.role !== "system");
const thinking = part => ["thinking", "redacted_thinking", "reasoning"].includes(part?.type);
const history = body => body.messages.some(message => message?.role === "assistant" || parts(message).some(part => part?.type === "tool_result"))
  || body.messages.filter(message => message?.role === "user").length > 1;
const fail = (code, message, reason) => { throw Object.assign(new Error(message), { code, statusCode: 409,
  ...(reason ? { jsonBody: { type: "error", error: { type: "invalid_request_error", code, message, reason } } } : {}) }); };
const invalidState = () => fail("ccdx_history_transfer_state_invalid", "History transfer records could not be read. Existing records and conversation were kept.");

// Only a locally prepared request can carry this grant; HTTP fields cannot set it.
export const messagesHistoryTransferGrant = body => {
  const grant = grants.get(body);return grant?.active ? grant : undefined;
};
export function messagesTransferPath(options = {}) {
  return path.join(path.dirname(accessSettingsPath(options)), "conversation-transfers.json");
}
function checkedRecords(value, canonical = false) {
  if (!value || value.version !== 1 || !value.records || typeof value.records !== "object" || Array.isArray(value.records)
    || Object.keys(value).some(key => !["version", "records"].includes(key)) || Object.keys(value.records).length > LIMIT) invalidState();
  for (const [key, record] of Object.entries(value.records)) {
    if (!HASH.test(key) || !record || Object.keys(record).some(key => !(canonical ? ["owner", "count", "prefix", "raw_count", "raw_prefix"] : ["owner", "count", "prefix"]).includes(key))
      || !HASH.test(record.owner) || !HASH.test(record.prefix) || !Number.isSafeInteger(record.count) || record.count < 1 || record.count > 1_000_000) invalidState();
    if (canonical && (!HASH.test(record.raw_prefix) || !Number.isSafeInteger(record.raw_count) || record.raw_count < 1 || record.raw_count > 1_000_000)) invalidState();
  }
  return value.records;
}
function checkedToolRecords(value) {
  if (!value || value.version !== 1 || !value.records || typeof value.records !== "object" || Array.isArray(value.records)
    || Object.keys(value).some(key => !["version", "records"].includes(key)) || Object.keys(value.records).length > LIMIT) return null;
  const clean = {};
  for (const [key, record] of Object.entries(value.records)) {
    if (!HASH.test(key) || !record || typeof record !== "object" || Array.isArray(record)
      || Object.keys(record).some(field => !["owner", "tools"].includes(field))
      || !HASH.test(record.owner) || !Array.isArray(record.tools) || record.tools.length > TOOL_LIMIT
      || !record.tools.every(item => typeof item === "string" && HASH.test(item))) return null;
    clean[key] = { owner: record.owner, tools: [...record.tools] };
  }
  return clean;
}
function selectEvictionKey(keys, priority) {
  let victim = null, lowest = Infinity;
  for (const key of keys) {
    const score = priority(key);
    if (score < lowest) {
      lowest = score;
      victim = key;
      if (lowest === 0) break;
    }
  }
  return victim;
}
function pruneAndSerializeToolRecords(records, { protectKey, activeKeys, pendingKeys } = {}) {
  const entries = Object.entries(records);
  const priority = key => {
    if (key === protectKey) return 3;
    if (activeKeys?.has(key)) return 2;
    if (pendingKeys?.has(key)) return 1;
    return 0;
  };
  const baseBytes = Buffer.byteLength("{\"version\":1,\"records\":{}}\n", "utf8");
  const sizes = entries.map(([key, value]) => Buffer.byteLength(`${JSON.stringify(key)}:${JSON.stringify(value)}`, "utf8"));
  let totalBytes = baseBytes + sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, entries.length - 1);
  let remaining = entries.length;
  const evicted = new Array(entries.length).fill(false);
  if (remaining > LIMIT || totalBytes > MAX_TOOLS_BYTES) {
    const order = entries.map(([key], index) => ({ index, priority: priority(key) }));
    order.sort((a, b) => a.priority - b.priority || a.index - b.index);
    for (const { index } of order) {
      if (remaining <= LIMIT && totalBytes <= MAX_TOOLS_BYTES) break;
      evicted[index] = true;
      totalBytes -= sizes[index] + (remaining > 1 ? 1 : 0);
      remaining--;
    }
  }
  const pruned = Object.fromEntries(entries.filter((_, index) => !evicted[index]));
  let payload = JSON.stringify({ version: 1, records: pruned }) + "\n";
  while (Buffer.byteLength(payload, "utf8") > MAX_TOOLS_BYTES) {
    const victim = selectEvictionKey(Object.keys(pruned), priority);
    if (victim === null) break;
    delete pruned[victim];
    payload = JSON.stringify({ version: 1, records: pruned }) + "\n";
  }
  return { records: pruned, payload };
}
function canonicalBlock(block) {
  if (!block || typeof block !== "object") return block;
  const { cache_control, ...value } = block;
  if ((block.type === "tool_result" || block.type === "search_result") && Array.isArray(block.content)) {
    value.content = block.content.map(canonicalBlock);
  }
  return value;
}
function canonicalItems(messages) {
  const out = [];
  for (const message of messages) {
    if (!message || typeof message !== "object" || !["user", "assistant", "system"].includes(message.role)) fail("ccdx_history_transfer_invalid", "Message history is incomplete or invalid.");
    const { content, cache_control, ...fields } = message;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (!Array.isArray(blocks)) fail("ccdx_history_transfer_invalid", "Message history is incomplete or invalid.");
    // Instructions have the same ownership semantics as top-level system text.
    // Keep them on the wire without shifting an existing signed tool prefix.
    if (message.role === "system") {
      if (!blocks.every(block => block?.type === "text" && typeof block.text === "string")) fail("ccdx_history_transfer_content_unsupported", "Inline system instructions must contain text.");
      continue;
    }
    for (const block of blocks.length ? blocks : [null]) out.push({ ...fields, block: canonicalBlock(block) });
  }
  return out;
}
function checkpoint(owner, messages) {
  messages = historyMessages(messages);
  const items = canonicalItems(messages), raw = { owner, count: messages.length, prefix: digest(messages) };
  return { raw, canonical: { owner, count: items.length, prefix: semanticDigest(items), raw_count: raw.count, raw_prefix: raw.prefix } };
}
function knownPrefix(entry, messages, items) {
  if (entry.canonical) return items.length >= entry.canonical.count
    && semanticDigest(items.slice(0, entry.canonical.count)) === entry.canonical.prefix ? { count: entry.canonical.count } : null;
  messages = historyMessages(messages);
  if (messages.length < entry.count) return null;
  const prefix = messages.slice(0, entry.count);
  const forms = [prefix,
    prefix.map(message => typeof message.content === "string" ? { ...message, content: [{ type: "text", text: message.content }] } : message),
    prefix.map(message => Array.isArray(message.content) && message.content.length === 1 && message.content[0]?.type === "text"
      && Object.keys(message.content[0]).every(key => ["type", "text"].includes(key)) ? { ...message, content: message.content[0].text } : message)];
  if (!forms.some(form => digest(form) === entry.prefix)) return null;
  const migrated = checkpoint(entry.owner, prefix);return { count: migrated.canonical.count, migrated };
}
function checkBlocks(blocks) {
  for (const part of blocks) {
    if (thinking(part)) continue;
    if (!part || !["text", "image", "document", "search_result", "tool_use", "tool_result", "tool_reference", "server_tool_use", "web_search_tool_result"].includes(part.type)) {
      fail("ccdx_history_transfer_content_unsupported", "This content cannot be transferred safely. The original conversation was kept.");
    }
    const stack = [part];
    while (stack.length) {
      const value = stack.pop();if (!value || typeof value !== "object") continue;
      if (Array.isArray(value)) { for (const child of value) stack.push(child);continue; }
      const hasForbiddenState = ["file_id", "container_id", "previous_response_id"].some(key => Object.hasOwn(value, key))
        || (Object.hasOwn(value, "encrypted_content") && !(value.type === "web_search_result" && value.encrypted_content === ""))
        || ["compaction", "item_reference"].includes(value.type);
      if (hasForbiddenState) {
        fail("ccdx_history_transfer_rebuild_required", "Restore the original messages or attachment before switching. Source-owned state cannot be transferred.");
      }
      for (const [key, child] of Object.entries(value)) if (key !== "input") stack.push(child);
    }
    if (part.type === "tool_result" && Array.isArray(part.content)) checkBlocks(part.content);
    if (part.type === "search_result") {
      const validSearch = Array.isArray(part.content)
        && (part.title === undefined || part.title === null || typeof part.title === "string")
        && (part.source === undefined || part.source === null || typeof part.source === "string")
        && part.content.every(item => item?.type === "text" && typeof item.text === "string");
      if (!validSearch) {
        fail("ccdx_history_transfer_content_unsupported", "This content cannot be transferred safely. The original conversation was kept.");
      }
    }
  }
}
function checkHistory(body, counting) {
  if (body.previous_response_id || body.conversation || body.container) {
    fail("ccdx_history_transfer_rebuild_required", "Restore complete message history before switching. The original conversation was kept.");
  }
  const pending = new Set();
  for (const message of body.messages) {
    if (!message || !["user", "assistant", "system"].includes(message.role) || !(typeof message.content === "string" || Array.isArray(message.content))) {
      fail("ccdx_history_transfer_invalid", "Message history is incomplete or invalid. The original conversation was kept.");
    }
    if (message.role === "assistant" && pending.size) fail("ccdx_history_transfer_tool_incomplete", "Finish the current tool operation before switching. No tool was repeated.", "tool_call_pending");
    checkBlocks(parts(message));
    for (const part of parts(message)) {
      if (part.type === "tool_use") {
        if (message.role !== "assistant" || typeof part.id !== "string" || pending.has(part.id)) fail("ccdx_history_transfer_tool_incomplete", "Tool history is incomplete. Finish the current operation before switching.", "tool_history_invalid");
        pending.add(part.id);
      }
      if (part.type === "tool_result" && (message.role !== "user" || !pending.delete(part.tool_use_id))) {
        fail("ccdx_history_transfer_tool_incomplete", "A tool result has no matching call. Restore complete history before switching.", "tool_result_unmatched");
      }
    }
  }
  if (!counting && (pending.size || parts(body.messages.at(-1)).some(part => ["tool_use", "tool_result"].includes(part.type)))) {
    fail("ccdx_history_transfer_tool_incomplete", "Finish the current tool operation before switching. No tool was repeated.", pending.size ? "tool_call_pending" : "active_tool_turn");
  }
}
function trailingOwnedToolLoopPrefix(messages, owner, ownedTools) {
  if (!ownedTools || !ownedTools.size) return null;
  const hist = historyMessages(messages);
  if (hist.length < 2) return null;
  let index = hist.length - 1;
  const loopToolIds = [];
  while (index >= 1) {
    const userMsg = hist[index];
    const assistantMsg = hist[index - 1];
    if (userMsg?.role !== "user" || assistantMsg?.role !== "assistant") break;
    const userParts = parts(userMsg);
    const assistantParts = parts(assistantMsg);
    const resultIds = new Set(userParts
      .filter(part => part?.type === "tool_result" && typeof part.tool_use_id === "string" && part.tool_use_id.length > 0)
      .map(part => part.tool_use_id));
    if (!resultIds.size) break;
    const callIds = assistantParts
      .filter(part => part?.type === "tool_use" && typeof part.id === "string" && part.id.length > 0)
      .map(part => part.id);
    if (!callIds.length || !callIds.every(id => resultIds.has(id))) break;
    loopToolIds.push(...callIds);
    index -= 2;
    if (index < 1 || hist[index]?.role !== "user" || !parts(hist[index]).some(part => part?.type === "tool_result")) break;
  }
  const loopStart = index + 1;
  if (!loopToolIds.length || loopStart < 0 || loopStart >= hist.length) return null;
  if (!loopToolIds.every(id => ownedTools.has(toolHash(owner, id)))) return null;
  if (loopStart === 0) return { prefixMessages: [], count: 0 };
  const prefixMessages = hist.slice(0, loopStart);
  const prefixItems = canonicalItems(prefixMessages);
  if (!prefixItems.length) return null;
  return { prefixMessages, count: prefixItems.length };
}
function contentBlocks(content) {
  return Array.isArray(content) ? content : [{ type: "text", text: String(content) }];
}
function project(body, count) {
  let removed = 0, index = 0, droppedAssistant = false;
  const projected = [];
  const pushMessage = message => {
    if (droppedAssistant && message.role === "user" && projected.at(-1)?.role === "user") {
      const previous = projected[projected.length - 1];
      projected[projected.length - 1] = { ...previous, content: [...contentBlocks(previous.content), ...contentBlocks(message.content)] };
    } else {
      projected.push(message);
    }
    droppedAssistant = false;
  };
  for (const message of body.messages) {
    if (message.role === "system") { projected.push(message);continue; }
    const start = index;index += Array.isArray(message.content) ? Math.max(1, message.content.length) : 1;
    if (start >= count || message.role !== "assistant") { pushMessage(message);continue; }
    const out = { ...message };delete out.reasoning_content;
    if (Array.isArray(message.content)) {
      out.content = message.content.filter((part, offset) => { if (start + offset >= count || !thinking(part)) return true;removed++;return false; });
      if (!out.content.length) { droppedAssistant = true;continue; }
    }
    pushMessage(out);
  }
  body.messages = projected;
  return removed;
}

// Caller selects eligible clients. This module knows only Messages and source
// fingerprints; it neither changes routing nor stores conversation contents.
export function createMessagesHistoryTransfer(options = {}) {
  const file = messagesTransferPath(options), canonicalFile = path.join(path.dirname(file), "conversation-prefixes.json");
  const toolFile = path.join(path.dirname(file), "conversation-transfer-tools.json"), active = new Map(), pendingToolTurns = new Set();
  const markPendingToolTurn = key => {
    pendingToolTurns.delete(key);
    pendingToolTurns.add(key);
    while (pendingToolTurns.size > LIMIT) pendingToolTurns.delete(pendingToolTurns.values().next().value);
  };
  let records, toolRecords;
  async function readFile(target, canonical = false) {
    try { return checkedRecords(JSON.parse(await readBoundedFile(target, { encoding: "utf8", maxBytes: 512 * 1024 })), canonical); }
    catch (error) { if (error.code === "ENOENT") return {};invalidState(); }
  }
  async function readTools() {
    try {
      const parsed = checkedToolRecords(JSON.parse(await readBoundedFile(toolFile, { encoding: "utf8", maxBytes: MAX_TOOLS_BYTES })));
      return parsed || {};
    } catch { return {}; }
  }
  async function read() {
    const raw = await readFile(file), canonical = await readFile(canonicalFile, true);
    return Object.fromEntries(Object.entries(raw).map(([key, record]) => [key, { ...record,
      ...(canonical[key]?.owner === record.owner && canonical[key].raw_count === record.count && canonical[key].raw_prefix === record.prefix ? { canonical: canonical[key] } : {}) }]));
  }
  async function clearToolCalls(key, owner, signal) {
    if (toolRecords?.[key] && toolRecords[key].owner !== owner) delete toolRecords[key];
    try {
      const disk = await readTools();
      if (!disk[key] || disk[key].owner === owner) return;
      await withFileLock(`${toolFile}.lock`, async () => {
        const current = await readTools();
        if (!current[key] || current[key].owner === owner) return;
        delete current[key];
        const { records: pruned, payload } = pruneAndSerializeToolRecords(current, {
          activeKeys: active,
          pendingKeys: pendingToolTurns,
        });
        await atomicWriteFile(toolFile, payload, { mode: 0o600 });
        toolRecords = pruned;
      }, { timeoutMs: 1000, staleMs: 60_000, pollMs: 10, signal });
    } catch { /* Best-effort cleanup of stale tool proofs after owner switch. */ }
  }
  async function save(key, record, signal, { ownerSwitched = false } = {}) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    let ownerChanged = false;
    await withFileLock(`${file}.lock`, async () => {
      const next = await read();
      ownerChanged = Boolean(next[key] && next[key].owner !== record.raw.owner);
      delete next[key];next[key] = { ...record.raw, canonical: record.canonical };
      if (Object.keys(next).length > LIMIT) {
        const diskTools = await readTools();
        const priority = candidateKey => {
          if (candidateKey === key) return 4;
          if (active.has(candidateKey)) return 3;
          if (pendingToolTurns.has(candidateKey)) return 2;
          const proof = diskTools[candidateKey];
          if (proof?.owner === next[candidateKey]?.owner && proof.tools.length > 0) return 1;
          return 0;
        };
        while (Object.keys(next).length > LIMIT) {
          const victim = selectEvictionKey(Object.keys(next), priority);
          if (victim === null) break;
          delete next[victim];
        }
      }
      const raw = Object.fromEntries(Object.entries(next).map(([key, { canonical, ...value }]) => [key, value]));
      const canonical = Object.fromEntries(Object.entries(next).filter(([, value]) => value.canonical).map(([key, value]) => [key, value.canonical]));
      checkedRecords({ version: 1, records: raw });checkedRecords({ version: 1, records: canonical }, true);
      await atomicWriteFilePair(file, JSON.stringify({ version: 1, records: raw }) + "\n", canonicalFile, JSON.stringify({ version: 1, records: canonical }) + "\n");records = next;
    }, { timeoutMs: 1000, staleMs: 60_000, pollMs: 10, signal });
    if (ownerChanged || ownerSwitched || (toolRecords?.[key] && toolRecords[key].owner !== record.raw.owner)) {
      await clearToolCalls(key, record.raw.owner, signal);
    }
  }
  function mergeToolHashes(existing, owner, hashes) {
    const prior = existing?.owner === owner ? existing.tools : [];
    const seen = new Set(prior);
    const merged = [...prior];
    for (const value of hashes) {
      if (seen.has(value)) continue;
      seen.add(value);
      merged.push(value);
    }
    return { owner, tools: merged.length > TOOL_LIMIT ? merged.slice(-TOOL_LIMIT) : merged };
  }
  async function saveToolCalls(key, owner, ids, signal) {
    const valid = [...new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === "string" && id.length > 0 && id.length <= 256))];
    if (!valid.length) return false;
    const hashes = valid.map(id => toolHash(owner, id));
    if (!toolRecords) toolRecords = await readTools();
    const updatedMemory = mergeToolHashes(toolRecords[key], owner, hashes);
    delete toolRecords[key];
    toolRecords[key] = updatedMemory;
    markPendingToolTurn(key);
    toolRecords = pruneAndSerializeToolRecords(toolRecords, {
      protectKey: key,
      activeKeys: active,
      pendingKeys: pendingToolTurns,
    }).records;
    try {
      await fs.mkdir(path.dirname(toolFile), { recursive: true, mode: 0o700 });
      await withFileLock(`${toolFile}.lock`, async () => {
        const disk = await readTools();
        const merged = mergeToolHashes(disk[key], owner, hashes);
        delete disk[key];
        disk[key] = merged;
        const { records: pruned, payload } = pruneAndSerializeToolRecords(disk, {
          protectKey: key,
          activeKeys: active,
          pendingKeys: pendingToolTurns,
        });
        await atomicWriteFile(toolFile, payload, { mode: 0o600 });
        toolRecords = pruned;
      }, { timeoutMs: 1000, staleMs: 60_000, pollMs: 10, signal });
    } catch { /* Keep in-memory proof intact if optional tool-proof persistence fails. */ }
    return true;
  }
  return { async prepare({ key, owner, previousOwner, profile, body, countTokens = false, knownOwners = [], signal }) {
    if (!Array.isArray(body?.messages) || body.input !== undefined) return null;
    if (!records) {
      records = await read();
      toolRecords = await readTools();
    }
    const entry = records[key], changed = entry ? entry.owner !== owner : Boolean(previousOwner && previousOwner !== owner);
    const initial = knownOwners.includes(entry?.owner || previousOwner);
    const hasHistory = history(body), noncommitting = countTokens || Boolean(changed || entry) && !hasHistory;
    const items = changed || entry ? canonicalItems(body.messages) : null;
    if (noncommitting) {
      if (changed || entry) {
        checkHistory(body, true);
        const count = entry?.owner === owner ? knownPrefix(entry, body.messages, items)?.count ?? items.length : items.length;
        project(body, count);
      }
      const grant = { profile, noncommitting: true, initial, active: true };grants.set(body, grant);
      const nextCheckpoint = countTokens ? null : checkpoint(owner, body.messages);
      let toolLease, committed = false, released = false, committing;
      return { handled: true, async commit(state) {
        // A no-history model probe must not pin the conversation. An actual
        // tool call must: its following results continue this very same turn.
        if (committing) return committing;
        if (countTokens || !state?.tool || committed || released) return committed;
        const lease = active.get(key);
        if (lease && lease.owner !== owner) fail("ccdx_history_transfer_busy", "Wait for the current response to finish before switching sources.");
        toolLease = lease || { owner, count: 0 };toolLease.count++;active.set(key, toolLease);
        committing = save(key, nextCheckpoint, signal, { ownerSwitched: changed }).then(() => {
          committed = true;
          markPendingToolTurn(key);
          return true;
        });
        return committing;
      }, async noteToolCalls(ids) {
        if (countTokens || released) return false;
        if (committing) await committing;
        if (released || (changed && !committed)) return false;
        return saveToolCalls(key, owner, ids, signal);
      }, release() {
        released = true;grant.active = false;if (toolLease && --toolLease.count === 0) active.delete(key);toolLease = null;
      } };
    }
    const lease = active.get(key);
    if (lease && lease.owner !== owner) fail("ccdx_history_transfer_busy", "Wait for the current response to finish before switching sources.");
    let candidate = null, removed = 0, grant;
    if (changed || entry) {
      let count;
      const known = !changed ? knownPrefix(entry, body.messages, items) : null;
      if (known) { count = known.count;candidate = known.migrated || null; }
      else {
        let sameOwnerCompacted = null;
        if (!changed && entry) {
          const record = toolRecords?.[key];
          const ownedSet = record?.owner === owner ? new Set(record.tools) : null;
          if (ownedSet?.size) {
            try { checkHistory(body, true); } catch (error) {
              if (error.jsonBody?.error?.reason) error.jsonBody.error.reason = `prefix_changed_${error.jsonBody.error.reason}`;
              throw error;
            }
            sameOwnerCompacted = trailingOwnedToolLoopPrefix(body.messages, owner, ownedSet);
          }
        }
        if (sameOwnerCompacted) {
          count = sameOwnerCompacted.count;
          candidate = sameOwnerCompacted.prefixMessages.length ? checkpoint(owner, sameOwnerCompacted.prefixMessages) : null;
        } else {
          try { checkHistory(body, false); } catch (error) {
            if (error.jsonBody?.error?.reason) error.jsonBody.error.reason = `${changed ? "source_changed" : "prefix_changed"}_${error.jsonBody.error.reason}`;
            throw error;
          }
          count = items.length;candidate = checkpoint(owner, body.messages);
        }
      }
      removed = project(body, count);grant = { profile, noncommitting: false, initial, active: true };grants.set(body, grant);
    }
    const current = lease || { owner, count: 0 };current.count++;active.set(key, current);
    let released = false, committed = false, committing;
    const handled = Boolean(changed || entry);
    return { handled, async commit(state) {
      if (committing) return committing;
      if (committed || released) return committed;
      committing = (async () => {
        if (candidate) await save(key, candidate, signal, { ownerSwitched: changed });
        committed = true;
        if (state?.tool === true) markPendingToolTurn(key);
        else pendingToolTurns.delete(key);
        if (candidate && changed) options.onTransfer?.({ removed_thinking: removed });
        return true;
      })();
      return committing;
    }, async noteToolCalls(ids) {
      if (released) return false;
      if (committing) await committing;
      if (released || (changed && !committed)) return false;
      return saveToolCalls(key, owner, ids, signal);
    }, release() {
      if (released) return;released = true;if (grant) grant.active = false;
      if (--current.count === 0) active.delete(key);
    } };
  } };
}

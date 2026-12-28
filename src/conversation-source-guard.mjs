import fs from "node:fs/promises";
import path from "node:path";
import { createHmac } from "node:crypto";
import { accessSettingsPath, accessError } from "./access-settings.mjs";
import { readBoundedFile, parseUtf8Json } from "./bounded-file.mjs";
import { atomicWriteFile } from "./atomic-file.mjs";
import { withFileLock } from "./lock.mjs";

// Correlation only: retain hashes, never prompts, session IDs or credentials.
export function createConversationSourceGuard(options = {}) {
  const file = path.join(path.dirname(accessSettingsPath(options)), "conversation-sources.json");let cache;
  const loadOwners = async () => {
    let owners = {};
    try { owners = parseUtf8Json(await readBoundedFile(file, { encoding: "utf8", maxBytes: 256 * 1024 })); } catch (error) { if (error.code !== "ENOENT") throw accessError("ccdx_conversation_state_invalid", 409); }
    if (!owners || typeof owners !== "object" || Array.isArray(owners) || Object.keys(owners).length > 1024
      || Object.entries(owners).some(([key, owner]) => !/^[a-f0-9]{64}$/.test(key) || !/^[a-f0-9]{64}$/.test(owner))) throw accessError("ccdx_conversation_state_invalid", 409);
    return owners;
  };
  const guard = (client, profile, body, headers = {}, salt, transfer, signal, previousProfile) => {
    signal?.throwIfAborted();
    const hash = value => createHmac("sha256", salt).update(value).digest("hex");
    const items = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
    const hasHistory = Boolean(body.previous_response_id) || items.filter(item => item?.role === "user").length > 1
      || items.some(item => item?.role === "assistant" || item?.role === "tool" || /(?:call|output|reasoning|compaction)/.test(item?.type || "")
        || Array.isArray(item?.content) && item.content.some(part => part?.type === "tool_result" || part?.type === "thinking" || part?.type === "redacted_thinking"));
    let session = headers.session_id || headers["session-id"] || headers["x-conversation-id"] || headers["x-claude-code-session-id"];
    if (!session && typeof body.metadata?.user_id === "string") {
      try { session = JSON.parse(body.metadata.user_id)?.session_id; } catch { session = /(?:^|_)session_([\w-]{8,128})$/.exec(body.metadata.user_id)?.[1]; }
    }
    const identified = typeof session === "string" && session.length > 0 && session.length <= 512 && !/[\u0000-\u001f\u007f]/.test(session);
    const first = items.find(item => item?.role === "user"), input = identified ? `session\0${session}` : first ? `first\0${JSON.stringify(first)}` : typeof body.input === "string" ? `first\0${body.input}` : null;
    if (!input) return;
    const agent = headers["x-claude-code-agent-id"];
    const child = identified && ["claude_app", "claude_code"].includes(client) && typeof agent === "string" && /^[\w-]{1,128}$/.test(agent) ? `\0agent\0${agent}` : "";
    const key = hash(client + "\0" + input + child), owner = hash(profile);
    // Callers can migrate a former profile only after verifying the same identity.
    const previous = previousProfile ? hash(previousProfile) : null;
    const prepare = previousOwner => transfer?.prepare({ key, owner, previousOwner, profile, body, signal,
      knownOwners: transfer.profiles?.map(hash) || [] });
    if (!transfer && cache?.[key] === owner) return;
    return (async () => {
      let prepared;
      if (cache?.[key]) {
        prepared = await prepare(cache[key]);
        if (prepared?.handled || cache[key] === owner) return prepared;
        prepared?.release();
        if (cache[key] !== previous && (identified || hasHistory)) throw accessError("ccdx_conversation_source_changed", 409);
      }
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      try { return await withFileLock(`${file}.lock`, async () => {
        const owners = await loadOwners();
        prepared = await prepare(owners[key]);
        if (prepared?.handled) { cache = owners;return prepared; }
        if (owners[key] && owners[key] !== owner && owners[key] !== previous && (identified || hasHistory)) throw accessError("ccdx_conversation_source_changed", 409);
        if (owners[key] !== owner) {
          delete owners[key];
          owners[key] = owner;
          while (Object.keys(owners).length > 1024) delete owners[Object.keys(owners)[0]];
          await atomicWriteFile(file, JSON.stringify(owners) + "\n", { mode: 0o600 });
        } else {
          delete owners[key];
          owners[key] = owner;
        }
        cache = owners;
        return prepared;
      }, { timeoutMs: 1000, staleMs: 60_000, pollMs: 10, signal }); } catch (error) { prepared?.release();throw error; }
    })();
  };
  guard.owner = async (client, session, salt) => {
    if (typeof session !== "string" || !session || session.length > 512 || /[\u0000-\u001f\u007f]/.test(session)) return null;
    const key = createHmac("sha256", salt).update(client + "\0session\0" + session).digest("hex");
    if (cache?.[key]) return cache[key];cache = await loadOwners();return cache[key] || null;
  };
  guard.antigravity = async (profile, identifiers, salt, signal, previousProfile, { checkOnly = false, deferBind = false, linkedProfiles } = {}) => {
    signal?.throwIfAborted();
    const hash = value => createHmac("sha256", salt).update(value).digest("hex");
    const keys = [...new Set(identifiers.map(id => id.startsWith("cascade:")
      ? hash("gemini\0session\0" + id.slice("cascade:".length))
      : hash("gemini\0gateway\0" + id)))];
    if (!keys.length) return;
    const owner = hash(profile), previous = previousProfile ? hash(previousProfile) : null;
    if (keys.every(key => cache?.[key] === owner)) return;
    const verify = owners => {
      const conflicting = keys.map(key => owners[key]).filter(value => value && value !== owner && value !== previous);
      if (!conflicting.length) return;
      const linked = new Set(linkedProfiles?.().map(hash));
      if (conflicting.some(value => !linked.has(value)))
        throw accessError("ccdx_conversation_source_changed", 409);
    };
    if (checkOnly) {
      // Generation performs the authoritative check under the write lock at
      // dispatch. Token counting has no later check and always reads unknowns.
      if (deferBind && cache && keys.every(key => !cache[key])) return;
      const owners = await loadOwners();
      signal?.throwIfAborted();
      verify(owners);
      cache = owners;
      return;
    }
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await withFileLock(`${file}.lock`, async () => {
      signal?.throwIfAborted();
      const owners = await loadOwners();
      verify(owners);
      if (keys.some(key => owners[key] !== owner)) {
        for (const key of keys) { delete owners[key];owners[key] = owner; }
        while (Object.keys(owners).length > 1024) delete owners[Object.keys(owners)[0]];
        await atomicWriteFile(file, JSON.stringify(owners) + "\n", { mode: 0o600 });
      }
      cache = owners;
    }, { timeoutMs: 1000, staleMs: 60_000, pollMs: 10, signal });
  };
  return guard;
}

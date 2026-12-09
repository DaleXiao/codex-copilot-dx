import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHmac, randomBytes } from "node:crypto";
import { accessSettingsPath } from "./access-settings.mjs";
import { atomicWriteFileSync } from "./atomic-file.mjs";
import { readBoundedFileSync } from "./bounded-file.mjs";
import { withFileLockSync } from "./lock.mjs";
import { sealContextCompaction, openContextCompaction } from "./context-compaction-seal.mjs";
import { parseAntigravityJSON } from "./antigravity-chat-bridge.mjs";
import { httpError } from "./http-errors.mjs";

const require = createRequire(import.meta.url);
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SOFT_CAPACITY_RATIO = 0.85;
const TARGET_CAPACITY_RATIO = 0.75;
const PROTECTED_RECENT_TOOLS = 4;
const MIN_TRIMMABLE_TOOL_BYTES = 1024;

export function continuationError(reason, message, status = 409) {
  return Object.assign(httpError(message, status), { code: "ccdx_antigravity_continuation_" + reason });
}

const unavailable = () => continuationError("storage", "Antigravity continuation records could not be accessed.", 503);
const isContinuationError = error => error?.code?.startsWith("ccdx_antigravity_continuation_");

export function createAntigravityContinuationStore(options, { now = Date.now, maxBytes = MAX_BYTES } = {}) {
  const directory = path.dirname(accessSettingsPath(options));
  const file = path.join(directory, "antigravity-continuation.sqlite");
  const keyFile = path.join(directory, "antigravity-continuation.key");
  const softBytes = Math.floor(maxBytes * SOFT_CAPACITY_RATIO);
  const targetBytes = Math.floor(maxBytes * TARGET_CAPACITY_RATIO);
  let db, key, closed = false, prunedAt = null, incrementalVacuum = false;
  let findRecord, findAlias, insertAlias, toolScopes, accountLinks, recoveryQuery;
  let hasHistoryStmt, listKindStmt, listBoundedStmt, upsertScopeStmt, insertScopeIgnoreStmt;
  let upsertRecordStmt, deleteRecordStmt, storageBytesStmt, findAccountLinkStmt, insertAccountLinkStmt;
  let findScopeOwnerStmt, updateScopeOwnerStmt, wireModelsStmt, findArmAttemptStmt, updateRecordStateBodyStmt;
  let pruneOldScopesStmt, oldestReclaimableScopeStmt, deleteScopeStmt, activeAttemptRowsStmt;
  let pendingBatchRowsStmt, recentScopeToolsStmt, reclaimableToolsStmt, updateRecordBodyStmt;
  const recordQueries = new Map();
  const listStateQueries = new Map();
  const recentProofs = new Map();

  function open() {
    if (closed) throw unavailable();
    if (db) return;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const secret = withFileLockSync(keyFile + ".lock", () => {
      try {
        const value = readBoundedFileSync(keyFile, { encoding: "utf8", maxBytes: 64 });
        if (!fs.existsSync(file)) throw unavailable();
        return value;
      }
      catch (error) {
        if (error.code !== "ENOENT") throw unavailable();
        if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, "wx", 0o600));
        else if (fs.statSync(file).size !== 0 || fs.existsSync(file + "-wal")) throw unavailable();
        const value = randomBytes(32).toString("hex");
        atomicWriteFileSync(keyFile, value, { mode: 0o600, preserveMode: false });
        return value;
      }
    });
    if (!/^[0-9a-f]{64}$/.test(secret)) throw unavailable();
    const { DatabaseSync } = require("node:sqlite");
    const handle = new DatabaseSync(file);
    try {
      if (process.platform !== "win32") fs.chmodSync(file, 0o600);
      handle.exec(`
        PRAGMA busy_timeout = 500;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
      `);
      if (handle.prepare("SELECT COUNT(*) AS count FROM sqlite_master").get().count === 0) {
        handle.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      }
      incrementalVacuum = handle.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum === 2;
      handle.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS scopes (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, accessed INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS scopes_owner ON scopes(owner);
        CREATE TABLE IF NOT EXISTS aliases (
          id TEXT PRIMARY KEY, scope TEXT NOT NULL REFERENCES scopes(id) ON DELETE CASCADE,
          conversation TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS records (
          scope TEXT NOT NULL REFERENCES scopes(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL,
          PRIMARY KEY(scope, kind, id)
        );
        CREATE TABLE IF NOT EXISTS account_links (
          owner TEXT NOT NULL, credential TEXT NOT NULL, body TEXT NOT NULL,
          PRIMARY KEY(owner, credential)
        );
        CREATE INDEX IF NOT EXISTS records_state ON records(kind, state, scope);
        CREATE INDEX IF NOT EXISTS records_kind_id ON records(kind, id, scope);
        CREATE INDEX IF NOT EXISTS aliases_scope ON aliases(scope);
        CREATE TABLE IF NOT EXISTS storage (id INTEGER PRIMARY KEY CHECK(id = 1), bytes INTEGER NOT NULL);
        INSERT OR IGNORE INTO storage VALUES (1, 0);
        CREATE TRIGGER IF NOT EXISTS record_insert AFTER INSERT ON records BEGIN
          UPDATE storage SET bytes = bytes + length(new.body) + 256 WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS record_update AFTER UPDATE OF body ON records BEGIN
          UPDATE storage SET bytes = bytes + length(new.body) - length(old.body) WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS record_delete AFTER DELETE ON records BEGIN
          UPDATE storage SET bytes = bytes - length(old.body) - 256 WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS account_link_insert AFTER INSERT ON account_links BEGIN
          UPDATE storage SET bytes = bytes + length(new.body) + 256 WHERE id = 1;
        END;
      `);
      const accountingTriggers = handle.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
        WHERE type='trigger' AND name IN ('account_link_update','account_link_delete','alias_insert','alias_update','alias_delete')`).get().count;
      handle.exec(`
        CREATE TRIGGER IF NOT EXISTS account_link_update AFTER UPDATE OF body ON account_links BEGIN
          UPDATE storage SET bytes = bytes + length(new.body) - length(old.body) WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS account_link_delete AFTER DELETE ON account_links BEGIN
          UPDATE storage SET bytes = bytes - length(old.body) - 256 WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS alias_insert AFTER INSERT ON aliases BEGIN
          UPDATE storage SET bytes = bytes + length(new.id) + length(new.scope) + length(new.conversation) + 64 WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS alias_update AFTER UPDATE OF id, scope, conversation ON aliases BEGIN
          UPDATE storage SET bytes = bytes
            + (length(new.id) + length(new.scope) + length(new.conversation))
            - (length(old.id) + length(old.scope) + length(old.conversation)) WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS alias_delete AFTER DELETE ON aliases BEGIN
          UPDATE storage SET bytes = bytes - length(old.id) - length(old.scope) - length(old.conversation) - 64 WHERE id = 1;
        END;
      `);
      if (accountingTriggers < 5 || handle.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes < 0) {
        handle.exec(`
          UPDATE storage SET bytes =
            COALESCE((SELECT SUM(length(body) + 256) FROM records), 0) +
            COALESCE((SELECT SUM(length(body) + 256) FROM account_links), 0) +
            COALESCE((SELECT SUM(length(id) + length(scope) + length(conversation) + 64) FROM aliases), 0)
          WHERE id = 1;
        `);
      }
      handle.exec("COMMIT;");
      findRecord = handle.prepare("SELECT * FROM records WHERE scope=? AND kind=? AND id=?");
      findAlias = handle.prepare("SELECT scope, conversation FROM aliases WHERE id=?");
      insertAlias = handle.prepare("INSERT OR IGNORE INTO aliases VALUES (?, ?, ?)");
      toolScopes = handle.prepare(`SELECT DISTINCT aliases.conversation FROM records
        JOIN scopes ON scopes.id=records.scope JOIN aliases ON aliases.scope=scopes.id
        WHERE records.kind='issued' AND records.id=? AND scopes.owner=? LIMIT 3`);
      accountLinks = handle.prepare("SELECT credential, body FROM account_links WHERE owner=?");
      // Node 22 iterators need their statement to stay reachable until the read ends.
      recoveryQuery = handle.prepare(`SELECT records.* FROM records JOIN scopes ON scope=scopes.id
        WHERE owner=? AND kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')
        AND (? IS NULL OR EXISTS (SELECT 1 FROM records migration WHERE migration.scope=records.scope
          AND migration.kind='migration' AND migration.id=?))
        ORDER BY records.rowid DESC`);
      hasHistoryStmt = handle.prepare("SELECT 1 FROM records WHERE scope=? AND (kind<>'attempt' OR state<>'rejected') LIMIT 1");
      listKindStmt = handle.prepare("SELECT * FROM records WHERE scope=? AND kind=? ORDER BY rowid");
      listBoundedStmt = handle.prepare("SELECT rowid, * FROM records WHERE scope=? AND kind=? LIMIT ?");
      upsertScopeStmt = handle.prepare(`INSERT INTO scopes VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET accessed=excluded.accessed WHERE scopes.accessed <= excluded.accessed-?`);
      insertScopeIgnoreStmt = handle.prepare("INSERT OR IGNORE INTO scopes VALUES (?, ?, ?)");
      upsertRecordStmt = handle.prepare(`INSERT INTO records VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(scope,kind,id) DO UPDATE SET state=excluded.state, body=excluded.body`);
      deleteRecordStmt = handle.prepare("DELETE FROM records WHERE scope=? AND kind=? AND id=?");
      storageBytesStmt = handle.prepare("SELECT bytes FROM storage WHERE id=1");
      findAccountLinkStmt = handle.prepare("SELECT 1 FROM account_links WHERE owner=? AND credential=?");
      insertAccountLinkStmt = handle.prepare("INSERT INTO account_links VALUES (?, ?, ?)");
      findScopeOwnerStmt = handle.prepare("SELECT owner FROM scopes WHERE id=?");
      updateScopeOwnerStmt = handle.prepare("UPDATE scopes SET owner=? WHERE id=?");
      wireModelsStmt = handle.prepare("SELECT * FROM records WHERE kind='wire-model'");
      findArmAttemptStmt = handle.prepare(`SELECT records.* FROM records JOIN scopes ON scope=scopes.id
        WHERE owner=? AND records.id=? AND kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')`);
      updateRecordStateBodyStmt = handle.prepare("UPDATE records SET state=?, body=? WHERE scope=? AND kind=? AND id=?");
      pruneOldScopesStmt = handle.prepare(`DELETE FROM scopes WHERE accessed < ? AND NOT EXISTS (
        SELECT 1 FROM records WHERE scope=scopes.id AND (
          (kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')) OR (kind='batch' AND state='pending')
        ))`);
      oldestReclaimableScopeStmt = handle.prepare(`SELECT id FROM scopes WHERE (? IS NULL OR id <> ?) AND NOT EXISTS (
        SELECT 1 FROM records WHERE scope=scopes.id AND (
          (kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')) OR (kind='batch' AND state='pending')
        )) ORDER BY accessed ASC, rowid ASC LIMIT 1`);
      deleteScopeStmt = handle.prepare("DELETE FROM scopes WHERE id=?");
      activeAttemptRowsStmt = handle.prepare(`SELECT scope, kind, id, state, body FROM records
        WHERE kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')`);
      pendingBatchRowsStmt = handle.prepare("SELECT scope, kind, id, state, body FROM records WHERE kind='batch' AND state='pending'");
      recentScopeToolsStmt = handle.prepare("SELECT id FROM records WHERE scope=? AND kind='tools' AND state='verified' ORDER BY rowid DESC LIMIT ?");
      reclaimableToolsStmt = handle.prepare(`SELECT rowid, scope, kind, id, state, body FROM records
        WHERE kind='tools' AND state='verified' AND length(body) > ? AND rowid > ?
        ORDER BY rowid ASC LIMIT 32`);
      updateRecordBodyStmt = handle.prepare("UPDATE records SET body=? WHERE scope=? AND kind=? AND id=?");
    } catch (error) { handle.close();throw error; }
    key = secret;
    db = handle;
  }

  const guarded = fn => {
    try { open();return fn(); }
    catch (error) { throw isContinuationError(error) || Number.isInteger(error?.statusCode) ? error : unavailable(); }
  };
  const hash = (label, value) => createHmac("sha256", key).update(label).update("\0").update(value).digest("hex");
  function read(row) {
    if (!row) return row;
    const binding = JSON.stringify(["antigravity-continuation", row.scope, row.kind, row.id, row.state]);
    // SQLite still supplies the current row on every check. Only small proof
    // records with identical authenticated ciphertext can reuse a decode.
    const cacheable = (row.kind === "tools" || row.kind === "submitted") && row.body.length <= 2048;
    const cached = cacheable ? recentProofs.get(binding) : undefined;
    if (cached?.body === row.body) return { id: row.id, state: row.state, value: cached.value };
    const value = parseAntigravityJSON(openContextCompaction(row.body, { key, scope: binding, maxBytes: MAX_RECORD_BYTES }));
    if (cacheable) {
      if (recentProofs.size >= 512) recentProofs.delete(recentProofs.keys().next().value);
      recentProofs.set(binding, { body: row.body, value });
    }
    return { id: row.id, state: row.state, value };
  }
  const ownerId = owner => hash("owner", owner);
  const scopeId = scope => hash("scope", scope);
  const linkScope = (owner, credential) => JSON.stringify(["antigravity-account-link", owner, credential]);
  const callIdsKey = ids => hash("call-ids", JSON.stringify([...ids].sort()));
  function linkedCredentials(owner) {
    const account = ownerId(owner);
    return accountLinks.all(account).map(row => openContextCompaction(row.body,
      { key, scope: linkScope(account, row.credential), maxBytes: 512 }));
  }
  function maintainStorage() {
    try {
      if (incrementalVacuum) db.exec("PRAGMA incremental_vacuum(64);");
      db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch { /* Best-effort post-commit reclamation; data is already durable. */ }
  }
  function reclaimCapacity(excludeScopeId, target, { hard = false } = {}) {
    let changed = 0;
    // Tier 1: Reclaim oldest settled scopes that hold no unresolved recovery/batch state.
    while (storageBytesStmt.get().bytes > target) {
      const candidate = oldestReclaimableScopeStmt.get(excludeScopeId, excludeScopeId);
      if (!candidate) break;
      if (deleteScopeStmt.run(candidate.id).changes === 0) break;
      changed++;
    }
    if (storageBytesStmt.get().bytes <= target) return changed;

    // Tier 2: Strip optional opaque reasoning blobs from oldest verified tool proofs
    // while keeping fingerprint/issued replay fences and cryptographic sealing intact.
    const protectedTools = new Set(), protectedScopes = new Set();
    for (const row of activeAttemptRowsStmt.all()) {
      try {
        const ids = read(row)?.value?.ids;
        if (Array.isArray(ids) && ids.length) protectedTools.add(`${row.scope}\0${callIdsKey(ids)}`);
      } catch { protectedScopes.add(row.scope); }
    }
    for (const row of pendingBatchRowsStmt.all()) {
      try {
        const members = read(row)?.value?.members;
        if (Array.isArray(members) && members.length) {
          const ids = members.map(member => member?.id).filter(Boolean);
          if (ids.length) protectedTools.add(`${row.scope}\0${callIdsKey(ids)}`);
        }
      } catch { protectedScopes.add(row.scope); }
    }
    if (!hard && excludeScopeId) {
      for (const row of recentScopeToolsStmt.all(excludeScopeId, PROTECTED_RECENT_TOOLS)) {
        protectedTools.add(`${excludeScopeId}\0${row.id}`);
      }
    }
    let cursor = 0;
    while (storageBytesStmt.get().bytes > target) {
      const rows = reclaimableToolsStmt.all(MIN_TRIMMABLE_TOOL_BYTES, cursor);
      if (!rows.length) break;
      for (const row of rows) {
        cursor = row.rowid;
        if (protectedScopes.has(row.scope) || protectedTools.has(`${row.scope}\0${row.id}`)) continue;
        let decoded;
        try { decoded = read(row); } catch { continue; }
        if (typeof decoded?.value?.value !== "string" || !decoded.value.value) continue;
        const binding = JSON.stringify(["antigravity-continuation", row.scope, row.kind, row.id, row.state]);
        const trimmed = sealContextCompaction(JSON.stringify({ ...decoded.value, value: null }), {
          key, scope: binding, maxBytes: MAX_RECORD_BYTES,
        });
        if (trimmed.length >= row.body.length) continue;
        updateRecordBodyStmt.run(trimmed, row.scope, row.kind, row.id);
        recentProofs.delete(binding);
        changed++;
        if (storageBytesStmt.get().bytes <= target) break;
      }
    }
    return changed;
  }
  function enforceCapacity(excludeScopeId = null, onReclaimed) {
    if (storageBytesStmt.get().bytes <= maxBytes) return;
    if (reclaimCapacity(excludeScopeId, targetBytes, { hard: true }) > 0) onReclaimed?.();
    if (storageBytesStmt.get().bytes > maxBytes)
      throw continuationError("capacity", "Antigravity continuation storage is full. Existing conversation records were kept.", 503);
  }
  function rememberCredential(owner, previousOwner, onReclaimed) {
    const account = ownerId(owner), credential = ownerId(previousOwner);
    if (findAccountLinkStmt.get(account, credential)) return;
    const body = sealContextCompaction(previousOwner, { key, scope: linkScope(account, credential), maxBytes: 512 });
    insertAccountLinkStmt.run(account, credential, body);
    enforceCapacity(null, onReclaimed);
  }

  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function scoped(scope, owner, onReclaimed) {
    const id = scopeId(scope);
    return {
      get(kind, record) { return read(findRecord.get(id, kind, record)); },
      hasHistory() {
        return Boolean(hasHistoryStmt.get(id));
      },
      getMany(kind, records) {
        const keys = [...new Set(records)], matches = new Map();
        for (let i = 0; i < keys.length; i += 80) {
          const batch = keys.slice(i, i + 80);
          let query = recordQueries.get(batch.length);
          if (!query) {
            query = db.prepare(`SELECT * FROM records WHERE scope=? AND kind=? AND id IN (${batch.map(() => "?").join(",")})`);
            recordQueries.set(batch.length, query);
          }
          const rows = query.all(id, kind, ...batch);
          for (const row of rows) matches.set(row.id, read(row));
        }
        return matches;
      },
      list(kind, states) {
        let rows;
        if (states) {
          let query = listStateQueries.get(states.length);
          if (!query) {
            query = db.prepare(`SELECT * FROM records WHERE scope=? AND kind=? AND state IN (${states.map(() => "?").join(",")}) ORDER BY rowid`);
            listStateQueries.set(states.length, query);
          }
          rows = query.all(id, kind, ...states);
        } else {
          rows = listKindStmt.all(id, kind);
        }
        return rows.map(read);
      },
      listBounded(kind, states, maxRows, maxBytes) {
        const rows = [];
        let bytes = 0;
        for (const row of listBoundedStmt.iterate(id, kind, maxRows + 1)) {
          bytes += Buffer.byteLength(row.body);
          if (rows.length === maxRows || bytes > maxBytes) return null;
          rows.push(row);
        }
        return rows.filter(row => states.includes(row.state)).sort((a, b) => a.rowid - b.rowid).map(read);
      },
      put(kind, record, state, value) {
        const body = sealContextCompaction(JSON.stringify(value), {
          key, scope: JSON.stringify(["antigravity-continuation", id, kind, record, state]), maxBytes: MAX_RECORD_BYTES,
        });
        const time = now();
        upsertScopeStmt.run(id, ownerId(owner), time, HOUR);
        upsertRecordStmt.run(id, kind, record, state, body);
        enforceCapacity(id, onReclaimed);
      },
      remove(kind, record) {
        deleteRecordStmt.run(id, kind, record);
      },
      bindAliases(keys, { createScope = false } = {}) {
        if (createScope && keys.length) insertScopeIgnoreStmt.run(id, ownerId(owner), now());
        for (const alias of keys) {
          insertAlias.run(alias, id, scope);
          if (findAlias.get(alias)?.scope !== id)
            throw continuationError("conversation_conflict", "Antigravity reported conflicting conversation identifiers.");
        }
        if (keys.length) enforceCapacity(id, onReclaimed);
      },
    };
  }

  function prune() {
    const time = now();
    if (prunedAt !== null && time - prunedAt < DAY) return false;
    const removed = pruneOldScopesStmt.run(time - 91 * DAY).changes > 0;
    prunedAt = time;
    return removed;
  }

  return {
    fingerprint(label, value) { return guarded(() => hash(label, value)); },
    issuedScopes(owner, id) {
      return guarded(() => toolScopes.all(hash("issued-call", id), ownerId(owner)).map(row => row.conversation));
    },
    conversation(owner, model, ids, previousOwner, { channel, legacyModels = [] } = {}) {
      return guarded(() => {
        const keyFor = (identity, scopeModel, id) => hash("conversation-alias", JSON.stringify([identity, scopeModel, id]));
        const modelKeys = ids.map(id => keyFor(owner, model, id));
        const channelKeys = channel ? ids.map(id => keyFor(owner, channel, id)) : null;
        const extraModels = [...new Set(legacyModels.filter(item => typeof item === "string" && item && item !== model && item !== channel))];
        const channelRoutes = channelKeys ? channelKeys.map(key => findAlias.get(key)?.conversation) : null;
        const modelRoutes = modelKeys.map(key => findAlias.get(key)?.conversation);
        const routes = ids.map((_, index) => channelRoutes?.[index] || modelRoutes[index]);
        const known = [...(channelRoutes || []), ...modelRoutes].filter(Boolean);
        const migrated = [], matchedCredentials = new Set();
        const lookupLegacy = (identity, id, scopeModels) => scopeModels
          .map(scopeModel => findAlias.get(keyFor(identity, scopeModel, id))?.conversation)
          .filter(Boolean);
        if (extraModels.length && routes.some(route => !route)) {
          ids.forEach((id, index) => {
            if (routes[index]) return;
            const prior = lookupLegacy(owner, id, extraModels);
            if (!prior.length) return;
            routes[index] = prior[0];
            known.push(...prior);
          });
        }
        if (previousOwner && routes.some(route => !route)) {
          const compatible = new Set([previousOwner, ...linkedCredentials(owner)]);
          const lookupModels = [channel, model, ...extraModels].filter(Boolean);
          ids.forEach((id, index) => {
            if (routes[index]) return;
            let matched = false;
            for (const credential of compatible) {
              const prior = lookupLegacy(credential, id, lookupModels);
              if (!prior.length) continue;
              known.push(...prior);
              matchedCredentials.add(credential);
              matched = true;
            }
            if (matched) migrated.push(index);
          });
        }
        if (new Set(known).size > 1)
          throw continuationError("conversation_conflict", "Antigravity reported conflicting conversation identifiers.");
        let reclaimed = false;
        if (migrated.length) transaction(() => {
          const scope = known[0], rowId = scopeId(scope), nextOwner = ownerId(owner);
          const savedOwner = findScopeOwnerStmt.get(rowId)?.owner;
          if (savedOwner !== nextOwner && ![...matchedCredentials].some(credential => ownerId(credential) === savedOwner))
            throw continuationError("conversation_conflict", "Antigravity reported conflicting conversation ownership.");
          const bind = [];
          for (const index of migrated) {
            if (channelKeys && !channelRoutes[index]) bind.push(channelKeys[index]);
            if (!modelRoutes[index]) bind.push(modelKeys[index]);
          }
          scoped(scope, owner, () => { reclaimed = true; }).bindAliases(bind);
          if (savedOwner !== nextOwner) updateScopeOwnerStmt.run(nextOwner, rowId);
          if (matchedCredentials.has(previousOwner)) rememberCredential(owner, previousOwner, () => { reclaimed = true; });
          for (const index of migrated) {
            routes[index] = scope;
            if (channelRoutes) channelRoutes[index] = scope;
            modelRoutes[index] = scope;
          }
        });
        if (reclaimed) maintainStorage();
        const aliases = [];
        for (let index = 0; index < ids.length; index++) {
          if (channelKeys && !channelRoutes[index]) aliases.push(channelKeys[index]);
          if (!modelRoutes[index]) aliases.push(modelKeys[index]);
        }
        return { scope: known[0] || hash("conversation", channelKeys?.[0] || modelKeys[0]), aliases, existing: known.length > 0, matched: routes.every(Boolean) };
      });
    },
    linkedCredentials(owner) {
      if (!owner || !fs.existsSync(file) && !fs.existsSync(keyFile)) return [];
      return guarded(() => linkedCredentials(owner));
    },
    referencedModels() {
      if (!fs.existsSync(file) && !fs.existsSync(keyFile)) return [];
      return guarded(() => {
        const models = new Set();
        for (const row of wireModelsStmt.all()) {
          const decoded = read(row);
          if (typeof decoded?.value?.id === "string" && decoded.value.id) models.add(decoded.value.id);
        }
        return [...models];
      });
    },
    view(scope, owner, fn) { return guarded(() => fn(scoped(scope, owner))); },
    change(scope, owner, fn) {
      return guarded(() => {
        const pruned = prune();
        let reclaimed = false;
        const currentScopeId = scopeId(scope);
        const value = transaction(() => {
          if (storageBytesStmt.get().bytes > softBytes) {
            reclaimed = reclaimCapacity(currentScopeId, targetBytes, { hard: false }) > 0;
          }
          return fn(scoped(scope, owner, () => { reclaimed = true; }));
        });
        if (pruned || reclaimed) maintainStorage();
        return value;
      });
    },
    recoveryRows(owner, visible = () => true, migrationId = null) {
      if (!owner || !fs.existsSync(file) && !fs.existsSync(keyFile)) return [];
      return guarded(() => {
        const recoveries = [];
        for (const row of recoveryQuery.iterate(ownerId(owner), migrationId, migrationId)) {
          const record = read(row);
          if (!visible(record, (kind, id) => read(findRecord.get(row.scope, kind, id)))) continue;
          recoveries.push({ record, scope: row.scope, kind: row.kind });
          if (recoveries.length === 20) break;
        }
        return recoveries;
      });
    },
    arm(owner, ticket, validate) {
      return guarded(() => transaction(() => {
        const row = findArmAttemptStmt.get(ownerId(owner), ticket);
        if (!row) throw continuationError("recovery_expired", "This Antigravity recovery is no longer available.");
        const record = read(row), state = "recovery";
        validate?.(record, (kind, id) => read(findRecord.get(row.scope, kind, id)));
        const value = { ...record.value };
        const body = sealContextCompaction(JSON.stringify(value), {
          key, scope: JSON.stringify(["antigravity-continuation", row.scope, row.kind, row.id, state]), maxBytes: MAX_RECORD_BYTES,
        });
        updateRecordStateBodyStmt.run(state, body, row.scope, row.kind, row.id);
      }));
    },
    close() {
      closed = true;
      db?.close();
      db = key = findRecord = findAlias = insertAlias = toolScopes = accountLinks = recoveryQuery = undefined;
      hasHistoryStmt = listKindStmt = listBoundedStmt = upsertScopeStmt = insertScopeIgnoreStmt = undefined;
      upsertRecordStmt = deleteRecordStmt = storageBytesStmt = findAccountLinkStmt = insertAccountLinkStmt = undefined;
      findScopeOwnerStmt = updateScopeOwnerStmt = wireModelsStmt = findArmAttemptStmt = updateRecordStateBodyStmt = undefined;
      pruneOldScopesStmt = oldestReclaimableScopeStmt = deleteScopeStmt = activeAttemptRowsStmt = undefined;
      pendingBatchRowsStmt = recentScopeToolsStmt = reclaimableToolsStmt = updateRecordBodyStmt = undefined;
      incrementalVacuum = false;
      recordQueries.clear();
      listStateQueries.clear();
      recentProofs.clear();
    },
  };
}

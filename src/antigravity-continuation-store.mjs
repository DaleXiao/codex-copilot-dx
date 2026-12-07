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
const DAY = 24 * 60 * 60 * 1000;

export function continuationError(reason, message, status = 409) {
  return Object.assign(httpError(message, status), { code: "ccdx_antigravity_continuation_" + reason });
}

const unavailable = () => continuationError("storage", "Antigravity continuation records could not be accessed.", 503);
const isContinuationError = error => error?.code?.startsWith("ccdx_antigravity_continuation_");

export function createAntigravityContinuationStore(options, { now = Date.now, maxBytes = MAX_BYTES } = {}) {
  const directory = path.dirname(accessSettingsPath(options));
  const file = path.join(directory, "antigravity-continuation.sqlite");
  const keyFile = path.join(directory, "antigravity-continuation.key");
  let db, key, findRecord, findAlias, insertAlias, toolScopes, accountLinks, recoveryQuery, closed = false, prunedAt = null;
  const recordQueries = new Map();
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
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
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
  function linkedCredentials(owner) {
    const account = ownerId(owner);
    return accountLinks.all(account).map(row => openContextCompaction(row.body,
      { key, scope: linkScope(account, row.credential), maxBytes: 512 }));
  }
  function rememberCredential(owner, previousOwner) {
    const account = ownerId(owner), credential = ownerId(previousOwner);
    if (db.prepare("SELECT 1 FROM account_links WHERE owner=? AND credential=?").get(account, credential)) return;
    const body = sealContextCompaction(previousOwner, { key, scope: linkScope(account, credential), maxBytes: 512 });
    db.prepare("INSERT INTO account_links VALUES (?, ?, ?)").run(account, credential, body);
    if (db.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes > maxBytes)
      throw continuationError("capacity", "Antigravity continuation storage is full. Existing conversation records were kept.", 503);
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

  function scoped(scope, owner) {
    const id = scopeId(scope);
    return {
      get(kind, record) { return read(findRecord.get(id, kind, record)); },
      hasHistory() {
        return Boolean(db.prepare("SELECT 1 FROM records WHERE scope=? AND (kind<>'attempt' OR state<>'rejected') LIMIT 1").get(id));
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
        const rows = states
          ? db.prepare(`SELECT * FROM records WHERE scope=? AND kind=? AND state IN (${states.map(() => "?").join(",")}) ORDER BY rowid`).all(id, kind, ...states)
          : db.prepare("SELECT * FROM records WHERE scope=? AND kind=? ORDER BY rowid").all(id, kind);
        return rows.map(read);
      },
      listBounded(kind, states, maxRows, maxBytes) {
        const rows = [];
        const query = db.prepare("SELECT rowid, * FROM records WHERE scope=? AND kind=? LIMIT ?");
        let bytes = 0;
        for (const row of query.iterate(id, kind, maxRows + 1)) {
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
        db.prepare(`INSERT INTO scopes VALUES (?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET accessed=excluded.accessed WHERE scopes.accessed <= excluded.accessed-?`)
          .run(id, ownerId(owner), time, DAY);
        db.prepare(`INSERT INTO records VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(scope,kind,id) DO UPDATE SET state=excluded.state, body=excluded.body`).run(id, kind, record, state, body);
        if (db.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes > maxBytes)
          throw continuationError("capacity", "Antigravity continuation storage is full. Existing conversation records were kept.", 503);
      },
      remove(kind, record) {
        db.prepare("DELETE FROM records WHERE scope=? AND kind=? AND id=?").run(id, kind, record);
      },
      bindAliases(keys, { createScope = false } = {}) {
        if (createScope && keys.length) db.prepare("INSERT OR IGNORE INTO scopes VALUES (?, ?, ?)").run(id, ownerId(owner), now());
        for (const alias of keys) {
          insertAlias.run(alias, id, scope);
          if (findAlias.get(alias)?.scope !== id)
            throw continuationError("conversation_conflict", "Antigravity reported conflicting conversation identifiers.");
        }
        if (keys.length && db.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes > maxBytes)
          throw continuationError("capacity", "Antigravity continuation storage is full. Existing conversation records were kept.", 503);
      },
    };
  }

  function prune() {
    const time = now();
    if (prunedAt !== null && time - prunedAt < DAY) return;
    db.prepare(`DELETE FROM scopes WHERE accessed < ? AND NOT EXISTS (
      SELECT 1 FROM records WHERE scope=scopes.id AND (
        (kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')) OR (kind='batch' AND state='pending')
      ))`).run(time - 91 * DAY);
    prunedAt = time;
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
        if (migrated.length) transaction(() => {
          const scope = known[0], rowId = scopeId(scope), nextOwner = ownerId(owner);
          const savedOwner = db.prepare("SELECT owner FROM scopes WHERE id=?").get(rowId)?.owner;
          if (savedOwner !== nextOwner && ![...matchedCredentials].some(credential => ownerId(credential) === savedOwner))
            throw continuationError("conversation_conflict", "Antigravity reported conflicting conversation ownership.");
          const bind = [];
          for (const index of migrated) {
            if (channelKeys && !channelRoutes[index]) bind.push(channelKeys[index]);
            if (!modelRoutes[index]) bind.push(modelKeys[index]);
          }
          scoped(scope, owner).bindAliases(bind);
          if (savedOwner !== nextOwner) db.prepare("UPDATE scopes SET owner=? WHERE id=?").run(nextOwner, rowId);
          if (matchedCredentials.has(previousOwner)) rememberCredential(owner, previousOwner);
          for (const index of migrated) {
            routes[index] = scope;
            if (channelRoutes) channelRoutes[index] = scope;
            modelRoutes[index] = scope;
          }
        });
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
        for (const row of db.prepare("SELECT * FROM records WHERE kind='wire-model'").all()) {
          const decoded = read(row);
          if (typeof decoded?.value?.id === "string" && decoded.value.id) models.add(decoded.value.id);
        }
        return [...models];
      });
    },
    view(scope, owner, fn) { return guarded(() => fn(scoped(scope, owner))); },
    change(scope, owner, fn) {
      return guarded(() => {
        prune();
        return transaction(() => fn(scoped(scope, owner)));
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
        const row = db.prepare(`SELECT records.* FROM records JOIN scopes ON scope=scopes.id
          WHERE owner=? AND records.id=? AND kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')`).get(ownerId(owner), ticket);
        if (!row) throw continuationError("recovery_expired", "This Antigravity recovery is no longer available.");
        const record = read(row), state = "recovery";
        validate?.(record, (kind, id) => read(findRecord.get(row.scope, kind, id)));
        const value = { ...record.value };
        const body = sealContextCompaction(JSON.stringify(value), {
          key, scope: JSON.stringify(["antigravity-continuation", row.scope, row.kind, row.id, state]), maxBytes: MAX_RECORD_BYTES,
        });
        db.prepare("UPDATE records SET state=?, body=? WHERE scope=? AND kind=? AND id=?").run(state, body, row.scope, row.kind, row.id);
      }));
    },
    close() { closed = true;db?.close();db = key = findRecord = findAlias = insertAlias = toolScopes = accountLinks = recoveryQuery = undefined;recordQueries.clear();recentProofs.clear(); },
  };
}

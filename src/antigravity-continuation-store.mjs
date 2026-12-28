import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { accessSettingsPath } from "./access-settings.mjs";
import { atomicWriteFileSync } from "./atomic-file.mjs";
import { readBoundedFileSync } from "./bounded-file.mjs";
import { withFileLockSync } from "./lock.mjs";
import { sealContextCompaction, openContextCompaction } from "./context-compaction-seal.mjs";
import { parseAntigravityJSON } from "./antigravity-chat-bridge.mjs";
import { httpError } from "./http-errors.mjs";

const require = createRequire(import.meta.url);
const MAX_BYTES = 256 * 1024 * 1024;
export const ANTIGRAVITY_CONTINUATION_MAX_BYTES = MAX_BYTES;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_PROOF_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_PROOF_CACHE_ENTRIES = 4096;
const MAX_PROOF_CACHE_ROW_CHARS = 2 * 1024 * 1024;
const INLINE_PROOF_BODY_MAX_CHARS = 4096;
const CACHEABLE_PROOF_KINDS = new Set(["tools", "submitted", "issued", "tool-index", "wire-model", "rewrite", "migration"]);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SCOPE_RETENTION_MS = 91 * DAY;
export const STALE_RECOVERY_AGE_MS = 7 * DAY;
const SCHEMA_BASELINE_PAGES = 16;
const OPAQUE_TRIM_MIN_BODY_BYTES = 1024;
const OPAQUE_TRIM_PRESSURE_TARGET_RATIO = 0.75;
const OPAQUE_TRIM_PROACTIVE_TRIGGER_RATIO = 0.8;
const OPAQUE_TRIM_PROACTIVE_TARGET_RATIO = 0.65;
const OPAQUE_TRIM_PHYSICAL_OVERFLOW_TARGET_RATIO = 0.9;
const OPAQUE_TRIM_PROACTIVE_GRACE_MS = 24 * HOUR;
const OPAQUE_TRIM_ACTIVE_KEEP_RECENT = 32;
const OPAQUE_TRIM_BATCH_SIZE = 64;
const OPAQUE_TRIM_BATCH_BYTES = 8 * 1024 * 1024;
const OPAQUE_TRIM_PRESSURE_MAX_ROWS = 512;
const OPAQUE_TRIM_PRESSURE_MAX_BYTES = 32 * 1024 * 1024;
const OPAQUE_TRIM_DELAY_MS = 50;
const OPAQUE_TRIM_EXHAUSTED_BACKOFF_MS = HOUR;
const VACUUM_STEP_PAGES = 4096;
const VACUUM_IDLE_THRESHOLD_PAGES = 256;
const VACUUM_STALLED_BACKOFF_MS = 5 * 60 * 1000;
const JOURNAL_SIZE_LIMIT_MAX_BYTES = 8 * 1024 * 1024;
const STORAGE_BLOAT_WARN_BYTES = 32 * 1024 * 1024;
const BUSY_TIMEOUT_MS = 500;

export function continuationError(reason, message, status = 409) {
  return Object.assign(httpError(message, status), { code: "ccdx_antigravity_continuation_" + reason });
}

const unavailable = () => continuationError("storage", "Antigravity continuation records could not be accessed.", 503);
const isContinuationError = error => error?.code?.startsWith("ccdx_antigravity_continuation_");
const ACTIVE_SCOPES_SQL = `
  SELECT scope FROM records WHERE kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')
  UNION ALL
  SELECT scope FROM records WHERE kind='batch' AND state='pending'
`;

export function createAntigravityContinuationStore(options, { now = Date.now, maxBytes = MAX_BYTES } = {}) {
  const directory = path.dirname(accessSettingsPath(options));
  const file = path.join(directory, "antigravity-continuation.sqlite");
  const keyFile = path.join(directory, "antigravity-continuation.key");
  let db, key, closed = false, prunedAt = null, incrementalVacuum = false, pageSize = 4096;
  let findRecord, findAlias, insertAlias, toolScopes, accountLinks, recoveryQuery, staleAttemptCandidatesStmt;
  let hasHistoryStmt, listKindStmt, listBoundedStmt, upsertScopeStmt, insertScopeIgnoreStmt;
  let upsertRecordStmt, deleteRecordStmt, storageBytesStmt, findAccountLinkStmt, insertAccountLinkStmt;
  let findScopeOwnerStmt, updateScopeOwnerStmt, wireModelsStmt, findArmAttemptStmt, updateRecordStateBodyStmt;
  let pruneOldScopesStmt, dataVersionStmt, pageCountStmt, freelistCountStmt, walCheckpointPassiveStmt;
  let opaqueCandidateScopesStmt, opaqueCandidatesByScopeStmt, opaqueCandidatesSelfStmt;
  let reclaimTimer, reclaimJob = null, reclaimExhaustedAt = null, physicalReclaimExhaustedAt = null, vacuumStalledAt = null;
  const recordQueries = new Map();
  const listStateQueries = new Map();
  const recentProofs = new Map();
  const proofLookup = new Map();
  let recentProofBytes = 0;
  let lastDataVersion = null;
  let localWriteVersion = 0;
  let referencedModelsCache = null;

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
      handle.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      if (handle.prepare("SELECT COUNT(*) AS count FROM sqlite_master").get().count === 0) {
        handle.exec("PRAGMA auto_vacuum = INCREMENTAL");
      }
      incrementalVacuum = handle.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum === 2;
      pageSize = Math.max(512, Number(handle.prepare("PRAGMA page_size").get()?.page_size ?? 4096));
      const journalLimit = Math.min(JOURNAL_SIZE_LIMIT_MAX_BYTES, Math.max(65536, Math.floor(maxBytes / 16)));
      handle.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA journal_size_limit = ${journalLimit};
      `);
      handle.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS scopes (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, accessed INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS scopes_owner ON scopes(owner);
        CREATE INDEX IF NOT EXISTS scopes_accessed ON scopes(accessed);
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
      recoveryQuery = handle.prepare(`SELECT records.*, scopes.accessed AS scopeAccessed FROM records JOIN scopes ON scope=scopes.id
        WHERE owner=? AND kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')
        AND (? IS NULL OR EXISTS (SELECT 1 FROM records migration WHERE migration.scope=records.scope
          AND migration.kind='migration' AND migration.id=?))
        ORDER BY records.rowid DESC`);
      staleAttemptCandidatesStmt = handle.prepare(`SELECT records.*, scopes.accessed AS scopeAccessed FROM records JOIN scopes ON scope=scopes.id
        WHERE owner=? AND kind='attempt' AND state IN ('sent','unknown','recovery','tool_wait')
        AND (? IS NULL OR EXISTS (SELECT 1 FROM records migration WHERE migration.scope=records.scope
          AND migration.kind='migration' AND migration.id=?))
        ORDER BY scopes.accessed ASC, records.rowid ASC`);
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
      pruneOldScopesStmt = handle.prepare(`DELETE FROM scopes WHERE accessed < ? AND id <> ?
        AND id NOT IN (${ACTIVE_SCOPES_SQL})`);
      opaqueCandidateScopesStmt = handle.prepare(`SELECT rowid AS scopeRowid, id, accessed
        FROM scopes
        WHERE accessed <= ? AND id <> ?
          AND (accessed > ? OR (accessed = ? AND rowid >= ?))
          AND id NOT IN (${ACTIVE_SCOPES_SQL})
        ORDER BY accessed ASC, rowid ASC`);
      opaqueCandidatesByScopeStmt = handle.prepare(`SELECT rowid, scope, id
        FROM records
        WHERE kind = 'tools' AND state = 'verified' AND scope = ?
          AND rowid > ?
          AND length(body) > ?
        ORDER BY rowid ASC
        LIMIT ?`);
      opaqueCandidatesSelfStmt = handle.prepare(`SELECT rowid, scope, id
        FROM records
        WHERE kind = 'tools' AND state = 'verified' AND scope = ?
          AND rowid > ?
          AND length(body) > ?
          AND scope NOT IN (${ACTIVE_SCOPES_SQL})
          AND rowid < (SELECT rowid FROM records
            WHERE kind = 'tools' AND state = 'verified' AND scope = ?
            ORDER BY rowid DESC LIMIT 1 OFFSET ?)
        ORDER BY rowid ASC
        LIMIT ?`);
      pageCountStmt = handle.prepare("PRAGMA page_count");
      freelistCountStmt = handle.prepare("PRAGMA freelist_count");
      walCheckpointPassiveStmt = handle.prepare("PRAGMA wal_checkpoint(PASSIVE)");
      dataVersionStmt = handle.prepare("PRAGMA data_version");
    } catch (error) { handle.close();throw error; }
    key = secret;
    db = handle;
  }

  const guarded = fn => {
    try { open();return fn(); }
    catch (error) { throw isContinuationError(error) || Number.isInteger(error?.statusCode) ? error : unavailable(); }
  };
  const hash = (label, value) => createHmac("sha256", key).update(label).update("\0").update(value).digest("hex");
  const proofLookupKey = (scope, kind, record) => `${scope}\0${kind}\0${record}`;
  function clearReadCaches() {
    proofLookup.clear();
    referencedModelsCache = null;
  }
  function syncExternalVersion() {
    const version = dataVersionStmt.get().data_version;
    if (version !== lastDataVersion) {
      lastDataVersion = version;
      clearReadCaches();
    }
  }
  function lookupProof(scope, kind, record) {
    const hit = proofLookup.get(proofLookupKey(scope, kind, record));
    if (!hit) return undefined;
    const cached = recentProofs.get(hit.binding);
    if (cached) {
      recentProofs.delete(hit.binding);
      recentProofs.set(hit.binding, cached);
    }
    return { id: hit.id, state: hit.state, value: hit.value };
  }
  const proofBodyTag = body => body.length <= INLINE_PROOF_BODY_MAX_CHARS
    ? body
    : createHash("sha256").update(body).digest("base64");
  function read(row, { populateLookup = false } = {}) {
    if (!row) return row;
    const binding = JSON.stringify(["antigravity-continuation", row.scope, row.kind, row.id, row.state]);
    // Immutable/read-only proof records reuse decoded values via recentProofs
    // (ciphertext-verified) and data_version-guarded proofLookup.
    const cacheable = CACHEABLE_PROOF_KINDS.has(row.kind) && row.body.length <= MAX_PROOF_CACHE_ROW_CHARS;
    const lookupKey = cacheable ? proofLookupKey(row.scope, row.kind, row.id) : null;
    const tag = cacheable ? proofBodyTag(row.body) : null;
    const cached = cacheable ? recentProofs.get(binding) : undefined;
    if (cached && cached.tag === tag) {
      recentProofs.delete(binding);
      recentProofs.set(binding, cached);
      if (populateLookup) proofLookup.set(lookupKey, { id: row.id, state: row.state, value: cached.value, binding });
      return { id: row.id, state: row.state, value: cached.value };
    }
    const value = parseAntigravityJSON(openContextCompaction(row.body, { key, scope: binding, maxBytes: MAX_RECORD_BYTES }));
    if (cacheable) {
      const bytes = row.body.length <= INLINE_PROOF_BODY_MAX_CHARS ? row.body.length * 4 : row.body.length * 2;
      if (cached) { recentProofBytes -= cached.bytes; recentProofs.delete(binding); }
      while (recentProofs.size >= MAX_PROOF_CACHE_ENTRIES || (recentProofs.size > 0 && recentProofBytes + bytes > MAX_PROOF_CACHE_BYTES)) {
        const oldestKey = recentProofs.keys().next().value;
        const evicted = recentProofs.get(oldestKey);
        recentProofBytes -= evicted.bytes;
        recentProofs.delete(oldestKey);
        if (proofLookup.get(evicted.lookupKey)?.binding === oldestKey) proofLookup.delete(evicted.lookupKey);
      }
      recentProofs.set(binding, { tag, value, bytes, lookupKey });
      recentProofBytes += bytes;
      if (populateLookup) proofLookup.set(lookupKey, { id: row.id, state: row.state, value, binding });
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
  function shrinkMemory() {
    try {
      db.exec("PRAGMA shrink_memory;");
    } catch { /* Best-effort SQLite page-cache reclamation. */ }
  }
  function rawFreelistPages() {
    if (!freelistCountStmt) return 0;
    try { return Number(freelistCountStmt.get()?.freelist_count ?? 0); }
    catch { return 0; }
  }
  function freelistPages() {
    return incrementalVacuum ? rawFreelistPages() : 0;
  }
  function totalPhysicalDataBytes() {
    if (!pageCountStmt) return 0;
    try {
      const pages = Number(pageCountStmt.get()?.page_count ?? 0);
      return Math.max(0, pages - SCHEMA_BASELINE_PAGES) * pageSize;
    } catch { return 0; }
  }
  function livePhysicalDataBytes() {
    if (!pageCountStmt) return 0;
    try {
      const pages = Number(pageCountStmt.get()?.page_count ?? 0);
      return Math.max(0, pages - rawFreelistPages() - SCHEMA_BASELINE_PAGES) * pageSize;
    } catch { return 0; }
  }
  function effectiveStorageBytes() {
    return Math.max(storageBytesStmt.get().bytes, livePhysicalDataBytes());
  }
  function maintainStorage({ truncateWal = false } = {}) {
    try {
      const freelist = freelistPages();
      if (freelist > 0) db.exec(`PRAGMA incremental_vacuum(${Math.min(freelist, VACUUM_STEP_PAGES)});`);
      const passive = walCheckpointPassiveStmt?.get();
      if (truncateWal && passive && passive.busy === 0 && passive.checkpointed === passive.log) {
        db.exec("PRAGMA busy_timeout = 0;");
        try { db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); }
        finally { db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`); }
      }
    } catch { /* Best-effort post-commit reclamation; data is already durable. */ }
    shrinkMemory();
  }
  function evictCachedProof(scope, kind, record, state) {
    const binding = JSON.stringify(["antigravity-continuation", scope, kind, record, state]);
    const cached = recentProofs.get(binding);
    if (cached) {
      recentProofBytes -= cached.bytes;
      recentProofs.delete(binding);
    }
    proofLookup.delete(proofLookupKey(scope, kind, record));
  }
  function isTrimmableToolProof(value) {
    return Boolean(value && typeof value === "object" && !Array.isArray(value)
      && typeof value.fingerprint === "string" && value.fingerprint.length > 0
      && Array.isArray(value.issued) && value.issued.length > 0
      && typeof value.value === "string" && value.value.length > 0);
  }
  function trimOpaqueToolProofRow(row) {
    let decoded;
    try { decoded = read(row); }
    catch { return false; }
    if (!isTrimmableToolProof(decoded?.value)) return false;
    const trimmed = { ...decoded.value, value: null };
    const binding = JSON.stringify(["antigravity-continuation", row.scope, row.kind, row.id, row.state]);
    const body = sealContextCompaction(JSON.stringify(trimmed), {
      key, scope: binding, maxBytes: MAX_RECORD_BYTES,
    });
    if (body.length >= row.body.length) return false;
    updateRecordStateBodyStmt.run(row.state, body, row.scope, row.kind, row.id);
    evictCachedProof(row.scope, row.kind, row.id, row.state);
    return true;
  }
  function trimOpaqueBatch(
    rows,
    targetBytes,
    maxBatchBytes = OPAQUE_TRIM_BATCH_BYTES,
    measureBytes = () => storageBytesStmt.get().bytes,
  ) {
    let reclaimed = false, processed = 0, bytes = 0;
    for (const candidate of rows) {
      if (measureBytes() <= targetBytes || bytes >= maxBatchBytes) break;
      processed++;
      const row = findRecord.get(candidate.scope, "tools", candidate.id);
      if (!row) continue;
      bytes += row.body.length;
      if (trimOpaqueToolProofRow(row)) reclaimed = true;
    }
    return { reclaimed, processed, bytes };
  }
  function oldestOpaqueOther(scope, maxAccessed, cursor = { accessed: Number.MIN_SAFE_INTEGER, scopeRowid: 0, rowid: 0 }, limit = OPAQUE_TRIM_BATCH_SIZE) {
    const batch = [];
    if (limit <= 0) return batch;
    const scopes = opaqueCandidateScopesStmt.all(maxAccessed, scope, cursor.accessed, cursor.accessed, cursor.scopeRowid);
    for (const candidateScope of scopes) {
      const minRowid = candidateScope.accessed === cursor.accessed && candidateScope.scopeRowid === cursor.scopeRowid
        ? cursor.rowid
        : 0;
      const rows = opaqueCandidatesByScopeStmt.all(candidateScope.id, minRowid, OPAQUE_TRIM_MIN_BODY_BYTES, limit - batch.length);
      for (const row of rows) {
        batch.push({
          rowid: row.rowid,
          accessed: candidateScope.accessed,
          scopeRowid: candidateScope.scopeRowid,
          scope: row.scope,
          id: row.id,
        });
      }
      if (batch.length >= limit) break;
    }
    return batch;
  }
  // Commit and yield between batches so other clients can use the same event loop.
  function scheduleOpaqueReclaim(scope, time, { force = false, vacuumOnly = false } = {}) {
    if (closed || !db) return;
    const trigger = Math.floor(maxBytes * OPAQUE_TRIM_PROACTIVE_TRIGGER_RATIO);
    const target = Math.floor(maxBytes * OPAQUE_TRIM_PROACTIVE_TARGET_RATIO);
    const physicalOverflowTarget = Math.floor(maxBytes * OPAQUE_TRIM_PHYSICAL_OVERFLOW_TARGET_RATIO);
    const canTrimTier0 = !vacuumOnly
      && (force || reclaimExhaustedAt === null || time - reclaimExhaustedAt >= OPAQUE_TRIM_EXHAUSTED_BACKOFF_MS);
    const canTrimTier1 = !vacuumOnly
      && (force || physicalReclaimExhaustedAt === null || time - physicalReclaimExhaustedAt >= OPAQUE_TRIM_EXHAUSTED_BACKOFF_MS);
    const initialEffective = canTrimTier0 ? effectiveStorageBytes() : 0;
    const needsTier0 = canTrimTier0 && (!force ? initialEffective > trigger : initialEffective > target);
    const needsTier1 = !needsTier0 && canTrimTier1 && livePhysicalDataBytes() > maxBytes;
    const needsTrim = needsTier0 || needsTier1;
    const initialTier = needsTier0 ? 0 : 1;
    if (reclaimTimer && reclaimJob) {
      const scopeChanged = reclaimJob.scope !== scope;
      reclaimJob.scope = scope;
      if (force) reclaimJob.force = true;
      if (needsTrim) {
        if (reclaimJob.vacuuming) {
          reclaimJob.vacuuming = false;
          reclaimJob.tier = initialTier;
          reclaimJob.cursor = undefined;
          reclaimJob.tier0MaxAccessed = null;
          reclaimJob.restart = false;
        } else if (!reclaimJob.started) {
          reclaimJob.tier = initialTier;
          reclaimJob.cursor = undefined;
          reclaimJob.tier0MaxAccessed = null;
        } else if (scopeChanged || force) {
          reclaimJob.restart = true;
        }
      }
      return;
    }
    const currentFreelist = freelistPages();
    const canVacuum = currentFreelist >= VACUUM_IDLE_THRESHOLD_PAGES
      && (force || vacuumStalledAt === null || time - vacuumStalledAt >= VACUUM_STALLED_BACKOFF_MS);
    const needsVacuum = canVacuum && (vacuumOnly || force || totalPhysicalDataBytes() > trigger);
    if (!needsTrim && !needsVacuum) return;
    reclaimJob = {
      scope,
      force,
      tier: initialTier,
      cursor: undefined,
      tier0MaxAccessed: null,
      reclaimed: false,
      vacuuming: !needsTrim,
      started: false,
      restart: false,
    };
    const schedule = () => {
      if (!closed && db && reclaimJob) reclaimTimer = setTimeout(step, OPAQUE_TRIM_DELAY_MS).unref();
    };
    function step() {
      reclaimTimer = undefined;
      const job = reclaimJob;
      if (closed || !db || !job) {
        reclaimJob = null;
        return;
      }
      try {
        const stepTime = now();
        job.started = true;
        if (!job.vacuuming) {
          const outcome = transaction(() => {
            const activeTarget = job.tier === 0 ? target : physicalOverflowTarget;
            const measure = job.tier === 0 ? effectiveStorageBytes : livePhysicalDataBytes;
            const maxAccessed = job.tier === 0 ? stepTime - OPAQUE_TRIM_PROACTIVE_GRACE_MS : Number.MAX_SAFE_INTEGER;
            if (job.tier === 0) job.tier0MaxAccessed = maxAccessed;
            if (measure() <= activeTarget) return { done: true, reachedTarget: true };
            const batch = oldestOpaqueOther(job.scope, maxAccessed, job.cursor);
            const result = trimOpaqueBatch(batch, activeTarget, OPAQUE_TRIM_BATCH_BYTES, measure);
            if (result.reclaimed) { clearReadCaches();job.reclaimed = true; }
            if (result.processed) job.cursor = batch[result.processed - 1];
            const reachedTarget = measure() <= activeTarget;
            const more = !reachedTarget && (result.processed < batch.length || batch.length === OPAQUE_TRIM_BATCH_SIZE);
            return { done: !more, reachedTarget };
          });
          if (!outcome.done) {
            schedule();
            return;
          }
          if (!outcome.reachedTarget && job.restart) {
            job.restart = false;
            const restartTier0 = job.force || reclaimExhaustedAt === null
              || stepTime - reclaimExhaustedAt >= OPAQUE_TRIM_EXHAUSTED_BACKOFF_MS;
            job.tier = restartTier0 ? 0 : 1;
            job.cursor = undefined;
            job.tier0MaxAccessed = null;
            schedule();
            return;
          }
          if (job.tier === 0 && !outcome.reachedTarget && livePhysicalDataBytes() > maxBytes) {
            reclaimExhaustedAt = stepTime;
            const tier1Ready = job.force || physicalReclaimExhaustedAt === null
              || stepTime - physicalReclaimExhaustedAt >= OPAQUE_TRIM_EXHAUSTED_BACKOFF_MS;
            if (tier1Ready) {
              job.tier = 1;
              const boundary = job.tier0MaxAccessed ?? (stepTime - OPAQUE_TRIM_PROACTIVE_GRACE_MS);
              job.cursor = { accessed: boundary, scopeRowid: Number.MAX_SAFE_INTEGER, rowid: 0 };
              schedule();
              return;
            }
          }
          if (job.tier === 0) {
            reclaimExhaustedAt = outcome.reachedTarget ? null : stepTime;
          } else {
            physicalReclaimExhaustedAt = outcome.reachedTarget ? null : stepTime;
          }
          if (!job.reclaimed && freelistPages() < VACUUM_IDLE_THRESHOLD_PAGES) {
            reclaimJob = null;
            return;
          }
          job.vacuuming = true;
        }
        const before = freelistPages();
        maintainStorage({ truncateWal: true });
        const after = freelistPages();
        if (after >= VACUUM_IDLE_THRESHOLD_PAGES) {
          if (after < before) {
            vacuumStalledAt = null;
            schedule();
            return;
          }
          vacuumStalledAt = now();
        } else {
          vacuumStalledAt = null;
        }
        reclaimJob = null;
      } catch {
        reclaimJob = null;
        /* Continue serving requests if best-effort maintenance fails. */
      }
    }
    schedule();
  }
  function enforceCapacity(scope, onReclaimed) {
    if (storageBytesStmt.get().bytes <= maxBytes) return;
    const time = now();
    let reclaimed = false;
    if (pruneOldScopesStmt.run(time - SCOPE_RETENTION_MS, scope).changes > 0) reclaimed = true;
    if (storageBytesStmt.get().bytes > maxBytes) {
      const targetBytes = Math.floor(maxBytes * OPAQUE_TRIM_PRESSURE_TARGET_RATIO);
      let budgetRows = OPAQUE_TRIM_PRESSURE_MAX_ROWS;
      let budgetBytes = OPAQUE_TRIM_PRESSURE_MAX_BYTES;
      const trimOtherTier = (maxAccessed) => {
        let cursor;
        while (storageBytesStmt.get().bytes > maxBytes && budgetRows > 0 && budgetBytes > 0) {
          const batchLimit = Math.min(OPAQUE_TRIM_BATCH_SIZE, budgetRows);
          const batch = oldestOpaqueOther(scope, maxAccessed, cursor, batchLimit);
          if (!batch.length) break;
          const result = trimOpaqueBatch(batch, targetBytes, Math.min(OPAQUE_TRIM_BATCH_BYTES, budgetBytes));
          if (result.reclaimed) reclaimed = true;
          budgetRows -= result.processed;
          budgetBytes -= result.bytes;
          if (!result.processed) break;
          cursor = batch[result.processed - 1];
          if (result.processed === batch.length && batch.length < batchLimit) break;
        }
      };
      trimOtherTier(time - OPAQUE_TRIM_PROACTIVE_GRACE_MS);
      if (storageBytesStmt.get().bytes > maxBytes && budgetRows > 0 && budgetBytes > 0) {
        trimOtherTier(Number.MAX_SAFE_INTEGER);
      }
      if (storageBytesStmt.get().bytes > maxBytes && budgetRows > 0 && budgetBytes > 0) {
        let selfAfterRowid = 0;
        while (storageBytesStmt.get().bytes > maxBytes && budgetRows > 0 && budgetBytes > 0) {
          const batchLimit = Math.min(OPAQUE_TRIM_BATCH_SIZE, budgetRows);
          const batch = opaqueCandidatesSelfStmt.all(
            scope,
            selfAfterRowid,
            OPAQUE_TRIM_MIN_BODY_BYTES,
            scope,
            OPAQUE_TRIM_ACTIVE_KEEP_RECENT - 1,
            batchLimit,
          );
          if (!batch.length) break;
          const result = trimOpaqueBatch(batch, targetBytes, Math.min(OPAQUE_TRIM_BATCH_BYTES, budgetBytes));
          if (result.reclaimed) reclaimed = true;
          budgetRows -= result.processed;
          budgetBytes -= result.bytes;
          if (!result.processed) break;
          selfAfterRowid = batch[result.processed - 1].rowid;
          if (result.processed === batch.length && batch.length < batchLimit) break;
        }
      }
    }
    if (reclaimed) {
      clearReadCaches();
      onReclaimed?.();
    }
    if (storageBytesStmt.get().bytes > maxBytes)
      throw continuationError("capacity", "Antigravity continuation storage is full. Existing conversation records were kept.", 503);
  }
  function rememberCredential(owner, previousOwner, scope, onReclaimed) {
    const account = ownerId(owner), credential = ownerId(previousOwner);
    if (findAccountLinkStmt.get(account, credential)) return;
    const body = sealContextCompaction(previousOwner, { key, scope: linkScope(account, credential), maxBytes: 512 });
    insertAccountLinkStmt.run(account, credential, body);
    enforceCapacity(scope, onReclaimed);
  }

  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      syncExternalVersion();
      const value = fn();
      db.exec("COMMIT");
      committed = true;
      localWriteVersion += 1;
      return value;
    } catch (error) {
      if (!committed) {
        try { db.exec("ROLLBACK"); } catch { /* SQLite may have already rolled back on I/O or constraint failure. */ }
      }
      clearReadCaches();
      throw error;
    }
  }

  function scoped(scope, owner, onReclaimed) {
    const id = scopeId(scope);
    return {
      get(kind, record) {
        if (CACHEABLE_PROOF_KINDS.has(kind)) {
          const hit = lookupProof(id, kind, record);
          if (hit) return hit;
        }
        return read(findRecord.get(id, kind, record), { populateLookup: true });
      },
      hasHistory() {
        return Boolean(hasHistoryStmt.get(id));
      },
      getMany(kind, records) {
        const keys = [...new Set(records)], matches = new Map();
        const cacheable = CACHEABLE_PROOF_KINDS.has(kind);
        const missing = cacheable ? [] : keys;
        if (cacheable) {
          for (const record of keys) {
            const hit = lookupProof(id, kind, record);
            if (hit) matches.set(record, hit);
            else missing.push(record);
          }
        }
        for (let i = 0; i < missing.length; i += 80) {
          const batch = missing.slice(i, i + 80);
          let query = recordQueries.get(batch.length);
          if (!query) {
            query = db.prepare(`SELECT * FROM records WHERE scope=? AND kind=? AND id IN (${batch.map(() => "?").join(",")})`);
            recordQueries.set(batch.length, query);
          }
          const rows = query.all(id, kind, ...batch);
          for (const row of rows) matches.set(row.id, read(row, { populateLookup: true }));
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
        return rows.map(row => read(row, { populateLookup: true }));
      },
      listBounded(kind, states, maxRows, maxBytes) {
        const rows = [];
        let bytes = 0;
        for (const row of listBoundedStmt.iterate(id, kind, maxRows + 1)) {
          bytes += Buffer.byteLength(row.body);
          if (rows.length === maxRows || bytes > maxBytes) return null;
          rows.push(row);
        }
        return rows.filter(row => states.includes(row.state)).sort((a, b) => a.rowid - b.rowid).map(row => read(row, { populateLookup: true }));
      },
      put(kind, record, state, value) {
        const body = sealContextCompaction(JSON.stringify(value), {
          key, scope: JSON.stringify(["antigravity-continuation", id, kind, record, state]), maxBytes: MAX_RECORD_BYTES,
        });
        const time = now();
        upsertScopeStmt.run(id, ownerId(owner), time, HOUR);
        upsertRecordStmt.run(id, kind, record, state, body);
        if (CACHEABLE_PROOF_KINDS.has(kind)) proofLookup.delete(proofLookupKey(id, kind, record));
        if (kind === "wire-model") referencedModelsCache = null;
        enforceCapacity(id, onReclaimed);
      },
      remove(kind, record) {
        deleteRecordStmt.run(id, kind, record);
        if (CACHEABLE_PROOF_KINDS.has(kind)) proofLookup.delete(proofLookupKey(id, kind, record));
        if (kind === "wire-model") referencedModelsCache = null;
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
          if (matchedCredentials.has(previousOwner)) rememberCredential(owner, previousOwner, rowId, () => { reclaimed = true; });
          for (const index of migrated) {
            routes[index] = scope;
            if (channelRoutes) channelRoutes[index] = scope;
            modelRoutes[index] = scope;
          }
        });
        if (reclaimed) {
          maintainStorage();
          if (freelistPages() >= VACUUM_IDLE_THRESHOLD_PAGES) {
            scheduleOpaqueReclaim(scopeId(known[0]), now(), { vacuumOnly: true });
          }
        }
        const aliases = [];
        for (let index = 0; index < ids.length; index++) {
          if (channelKeys && !channelRoutes[index]) aliases.push(channelKeys[index]);
          if (!modelRoutes[index]) aliases.push(modelKeys[index]);
        }
        return { scope: known[0] || hash("conversation", channelKeys?.[0] || modelKeys[0]), aliases, existing: known.length > 0, matched: routes.every(Boolean) };
      });
    },
    linkedCredentials(owner) {
      if (!owner || !db && !fs.existsSync(file) && !fs.existsSync(keyFile)) return [];
      return guarded(() => linkedCredentials(owner));
    },
    referencedModels() {
      if (!db && !fs.existsSync(file) && !fs.existsSync(keyFile)) return [];
      return guarded(() => {
        syncExternalVersion();
        if (referencedModelsCache) return referencedModelsCache.slice();
        const models = new Set();
        for (const row of wireModelsStmt.all()) {
          const decoded = read(row);
          if (typeof decoded?.value?.id === "string" && decoded.value.id) models.add(decoded.value.id);
        }
        referencedModelsCache = [...models];
        return referencedModelsCache.slice();
      });
    },
    view(scope, owner, fn) {
      return guarded(() => {
        syncExternalVersion();
        return fn(scoped(scope, owner));
      });
    },
    change(scope, owner, fn) {
      return guarded(() => {
        const time = now(), pruneDue = prunedAt === null || time - prunedAt >= DAY;
        const currentScopeId = scopeId(scope);
        let reclaimed = false;
        let value;
        try {
          value = transaction(() => {
            if (pruneDue && pruneOldScopesStmt.run(time - SCOPE_RETENTION_MS, currentScopeId).changes > 0) {
              reclaimed = true;clearReadCaches();
            }
            return fn(scoped(scope, owner, () => { reclaimed = true; }));
          });
        } catch (error) {
          if (error.code === "ccdx_antigravity_continuation_capacity") {
            scheduleOpaqueReclaim(currentScopeId, time, { force: true });
          }
          throw error;
        }
        if (pruneDue) prunedAt = time;
        const trigger = Math.floor(maxBytes * OPAQUE_TRIM_PROACTIVE_TRIGGER_RATIO);
        if (effectiveStorageBytes() > trigger) {
          scheduleOpaqueReclaim(currentScopeId, time);
        } else if (freelistPages() >= VACUUM_IDLE_THRESHOLD_PAGES && totalPhysicalDataBytes() > trigger) {
          scheduleOpaqueReclaim(currentScopeId, time, { vacuumOnly: true });
        }
        if (reclaimed || (pruneDue && freelistPages() >= VACUUM_IDLE_THRESHOLD_PAGES)) {
          maintainStorage({ truncateWal: pruneDue });
          if (freelistPages() >= VACUUM_IDLE_THRESHOLD_PAGES) {
            scheduleOpaqueReclaim(currentScopeId, time, { vacuumOnly: true });
          }
        } else if (pruneDue) {
          shrinkMemory();
        }
        return value;
      });
    },
    readVersion() {
      if (!db && !fs.existsSync(file) && !fs.existsSync(keyFile)) return null;
      return guarded(() => {
        syncExternalVersion();
        return `${lastDataVersion}:${localWriteVersion}`;
      });
    },
    recoveryRows(owner, visible = () => true, migrationId = null) {
      if (!owner || !db && !fs.existsSync(file) && !fs.existsSync(keyFile)) return [];
      return guarded(() => {
        syncExternalVersion();
        const recoveries = [];
        for (const row of recoveryQuery.iterate(ownerId(owner), migrationId, migrationId)) {
          const record = read(row);
          if (!visible(record, (kind, id) => read(findRecord.get(row.scope, kind, id)), row.scopeAccessed)) continue;
          recoveries.push({ record, scope: row.scope, kind: row.kind, accessed: row.scopeAccessed });
          if (recoveries.length === 20) break;
        }
        return recoveries;
      });
    },
    countStaleRecoveries(owner, isStale = () => false, migrationId = null) {
      if (!owner || !db && !fs.existsSync(file) && !fs.existsSync(keyFile)) return 0;
      return guarded(() => {
        syncExternalVersion();
        let count = 0;
        for (const row of staleAttemptCandidatesStmt.iterate(ownerId(owner), migrationId, migrationId)) {
          let record;
          try { record = read(row); }
          catch { continue; }
          if (isStale(record, (kind, id) => read(findRecord.get(row.scope, kind, id)), row.scopeAccessed)) count++;
        }
        return count;
      });
    },
    arm(owner, ticket, validate) {
      return guarded(() => transaction(() => {
        const row = findArmAttemptStmt.get(ownerId(owner), ticket);
        if (!row) throw continuationError("recovery_expired", "This Antigravity recovery is no longer available.");
        const record = read(row), state = "recovery";
        validate?.(record, (kind, id) => read(findRecord.get(row.scope, kind, id)));
        const time = now();
        const value = { ...record.value, armedAt: time };
        const body = sealContextCompaction(JSON.stringify(value), {
          key, scope: JSON.stringify(["antigravity-continuation", row.scope, row.kind, row.id, state]), maxBytes: MAX_RECORD_BYTES,
        });
        updateRecordStateBodyStmt.run(state, body, row.scope, row.kind, row.id);
        upsertScopeStmt.run(row.scope, ownerId(owner), time, 0);
      }));
    },
    dismiss(owner, ticket, validate) {
      if (!owner || !db && !fs.existsSync(file) && !fs.existsSync(keyFile)) {
        throw continuationError("recovery_expired", "This Antigravity recovery is no longer available.");
      }
      return guarded(() => {
        const time = now();
        transaction(() => {
          const row = findArmAttemptStmt.get(ownerId(owner), ticket);
          if (!row) throw continuationError("recovery_expired", "This Antigravity recovery is no longer available.");
          const record = read(row);
          validate?.(record, (kind, id) => read(findRecord.get(row.scope, kind, id)));
          retireAttemptRow(row, record);
          clearReadCaches();
        });
        reclaimExhaustedAt = null;
        physicalReclaimExhaustedAt = null;
        maintainStorage({ truncateWal: true });
        const trigger = Math.floor(maxBytes * OPAQUE_TRIM_PROACTIVE_TRIGGER_RATIO);
        if (effectiveStorageBytes() > trigger) {
          scheduleOpaqueReclaim("", time);
        } else if (freelistPages() >= VACUUM_IDLE_THRESHOLD_PAGES) {
          scheduleOpaqueReclaim("", time, { vacuumOnly: true });
        }
      });
    },
    dismissStale(owner, canDismiss = () => false, migrationId = null) {
      if (!owner || !db && !fs.existsSync(file) && !fs.existsSync(keyFile)) return { dismissed: 0 };
      return guarded(() => {
        const time = now();
        const dismissed = transaction(() => {
          let count = 0;
          for (const row of staleAttemptCandidatesStmt.all(ownerId(owner), migrationId, migrationId)) {
            let record;
            try { record = read(row); }
            catch { continue; }
            if (!canDismiss(record, (kind, id) => read(findRecord.get(row.scope, kind, id)), row.scopeAccessed)) continue;
            retireAttemptRow(row, record);
            count++;
          }
          if (count > 0) clearReadCaches();
          return count;
        });
        if (dismissed > 0) {
          reclaimExhaustedAt = null;
          physicalReclaimExhaustedAt = null;
          maintainStorage({ truncateWal: true });
          const trigger = Math.floor(maxBytes * OPAQUE_TRIM_PROACTIVE_TRIGGER_RATIO);
          if (effectiveStorageBytes() > trigger) {
            scheduleOpaqueReclaim("", time);
          } else if (freelistPages() >= VACUUM_IDLE_THRESHOLD_PAGES) {
            scheduleOpaqueReclaim("", time, { vacuumOnly: true });
          }
        }
        return { dismissed };
      });
    },
    close() {
      closed = true;
      clearTimeout(reclaimTimer);
      reclaimTimer = undefined;
      reclaimJob = null;
      reclaimExhaustedAt = null;
      physicalReclaimExhaustedAt = null;
      vacuumStalledAt = null;
      db?.close();
      db = key = findRecord = findAlias = insertAlias = toolScopes = accountLinks = recoveryQuery = staleAttemptCandidatesStmt = undefined;
      hasHistoryStmt = listKindStmt = listBoundedStmt = upsertScopeStmt = insertScopeIgnoreStmt = undefined;
      upsertRecordStmt = deleteRecordStmt = storageBytesStmt = findAccountLinkStmt = insertAccountLinkStmt = undefined;
      findScopeOwnerStmt = updateScopeOwnerStmt = wireModelsStmt = findArmAttemptStmt = updateRecordStateBodyStmt = undefined;
      pruneOldScopesStmt = dataVersionStmt = pageCountStmt = freelistCountStmt = walCheckpointPassiveStmt = undefined;
      opaqueCandidateScopesStmt = opaqueCandidatesByScopeStmt = opaqueCandidatesSelfStmt = undefined;
      incrementalVacuum = false;
      pageSize = 4096;
      lastDataVersion = null;
      localWriteVersion += 1;
      referencedModelsCache = null;
      recordQueries.clear();
      listStateQueries.clear();
      recentProofs.clear();
      proofLookup.clear();
      recentProofBytes = 0;
    },
  };
  function retireAttemptRow(row, record) {
    const state = "abandoned";
    const body = sealContextCompaction(JSON.stringify(record.value), {
      key,
      scope: JSON.stringify(["antigravity-continuation", row.scope, row.kind, row.id, state]),
      maxBytes: MAX_RECORD_BYTES,
    });
    updateRecordStateBodyStmt.run(state, body, row.scope, row.kind, row.id);
    deleteRecordStmt.run(row.scope, "checkpoint", row.id);
    if (Array.isArray(record.value?.ids) && record.value.ids.length > 0) {
      const hasUnsubmitted = record.value.ids.some(callId => {
        if (typeof callId !== "string" || !callId) return false;
        const receipt = findRecord.get(row.scope, "submitted", hash("submitted-call", callId));
        return receipt?.state !== "sent";
      });
      if (hasUnsubmitted) {
        const toolKeyId = hash("call-ids", JSON.stringify([...record.value.ids].sort()));
        const toolsRow = findRecord.get(row.scope, "tools", toolKeyId);
        if (toolsRow?.state === "verified") {
          let proof;
          try { proof = read(toolsRow); }
          catch { proof = null; }
          if (proof?.value && Array.isArray(proof.value.issued) && typeof proof.value.fingerprint === "string") {
            const abandonedProof = { issued: proof.value.issued, fingerprint: proof.value.fingerprint };
            const toolsBody = sealContextCompaction(JSON.stringify(abandonedProof), {
              key,
              scope: JSON.stringify(["antigravity-continuation", row.scope, "tools", toolKeyId, state]),
              maxBytes: MAX_RECORD_BYTES,
            });
            updateRecordStateBodyStmt.run(state, toolsBody, row.scope, "tools", toolKeyId);
            evictCachedProof(row.scope, "tools", toolKeyId, "verified");
          }
        }
      }
    }
    const savedBatchRow = findRecord.get(row.scope, "batch", row.id);
    if (savedBatchRow?.state === "pending") {
      let savedBatch;
      try { savedBatch = read(savedBatchRow); }
      catch { savedBatch = null; }
      if (savedBatch?.value && typeof savedBatch.value === "object") {
        const abandonedBatch = {
          ...savedBatch.value,
          calls: null,
          members: [],
          reasoning: null,
        };
        const batchBody = sealContextCompaction(JSON.stringify(abandonedBatch), {
          key,
          scope: JSON.stringify(["antigravity-continuation", row.scope, "batch", row.id, state]),
          maxBytes: MAX_RECORD_BYTES,
        });
        updateRecordStateBodyStmt.run(state, batchBody, row.scope, "batch", row.id);
      }
    }
  }
}

function continuationStorageFile(options = {}) {
  return path.join(path.dirname(accessSettingsPath(options)), "antigravity-continuation.sqlite");
}

function sqliteFileBytes(file) {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try { total += fs.statSync(file + suffix).size; } catch {}
  }
  return total;
}

function sqliteWalBytes(file) {
  try { return fs.statSync(file + "-wal").size; } catch { return 0; }
}

export function inspectAntigravityContinuationStorage(
  options = {},
  { maxBytes = MAX_BYTES, now = Date.now, staleRecoveryAgeMs = STALE_RECOVERY_AGE_MS } = {},
) {
  const file = continuationStorageFile(options);
  if (!fs.existsSync(file)) {
    return {
      exists: false,
      valid: true,
      file,
      autoVacuum: null,
      needsVacuumMigration: false,
      needsCompaction: false,
      overBudget: false,
      maxBytes,
      bytes: 0,
      logicalBytes: null,
      walBytes: 0,
      pageCount: 0,
      pageSize: 0,
      freelistPages: 0,
      freelistBytes: 0,
      staleRecoveryCount: 0,
      staleRecoveryAgeMs,
    };
  }
  const bytes = sqliteFileBytes(file);
  const walBytes = sqliteWalBytes(file);
  let handle;
  try {
    const { DatabaseSync } = require("node:sqlite");
    handle = new DatabaseSync(file, { readOnly: true });
    const autoVacuum = Number(handle.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum ?? -1);
    const pageCount = Number(handle.prepare("PRAGMA page_count").get()?.page_count ?? 0);
    const pageSize = Number(handle.prepare("PRAGMA page_size").get()?.page_size ?? 0);
    const freelistPages = Number(handle.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0);
    const freelistBytes = freelistPages * pageSize;
    let logicalBytes = null;
    try {
      const value = handle.prepare("SELECT bytes FROM storage WHERE id = 1").get()?.bytes;
      if (typeof value === "number" && Number.isFinite(value)) logicalBytes = value;
    } catch { /* Minimal or legacy fixtures without storage table. */ }
    let staleRecoveryCount = 0;
    try {
      const cutoff = now() - staleRecoveryAgeMs;
      staleRecoveryCount = Number(handle.prepare(`SELECT COUNT(*) AS count
        FROM records r JOIN scopes s ON s.id = r.scope
        WHERE r.kind = 'attempt' AND r.state IN ('sent','unknown','recovery','tool_wait')
          AND s.accessed <= ?`).get(cutoff)?.count ?? 0);
    } catch { /* Minimal fixtures without records/scopes tables. */ }
    const overBudget = bytes > maxBytes;
    const needsCompaction = autoVacuum === 2 && pageCount > 0
      && (overBudget || freelistBytes >= STORAGE_BLOAT_WARN_BYTES || walBytes >= STORAGE_BLOAT_WARN_BYTES);
    return {
      exists: true,
      valid: autoVacuum >= 0,
      file,
      autoVacuum,
      needsVacuumMigration: autoVacuum === 0 && pageCount > 0,
      needsCompaction,
      overBudget,
      maxBytes,
      bytes,
      logicalBytes,
      walBytes,
      pageCount,
      pageSize,
      freelistPages,
      freelistBytes,
      staleRecoveryCount,
      staleRecoveryAgeMs,
    };
  } catch {
    return {
      exists: true,
      valid: false,
      file,
      autoVacuum: null,
      needsVacuumMigration: false,
      needsCompaction: false,
      overBudget: bytes > maxBytes,
      maxBytes,
      bytes,
      logicalBytes: null,
      walBytes,
      pageCount: 0,
      pageSize: 0,
      freelistPages: 0,
      freelistBytes: 0,
      staleRecoveryCount: 0,
      staleRecoveryAgeMs,
    };
  } finally {
    try { handle?.close(); } catch {}
  }
}

function isSqliteBusyError(error) {
  const msg = String(error?.message || "");
  return error?.errcode === 5 || error?.errcode === 6 || /database is locked|database is busy/i.test(msg);
}

function removeSqliteBackupFiles(backupPath) {
  if (!backupPath) return;
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    try { fs.rmSync(backupPath + suffix, { force: true }); } catch {}
  }
}

function createPreMigrateBackup(handle, file, customBackupPath) {
  const backupPath = customBackupPath
    ? path.resolve(customBackupPath)
    : `${file}.pre-migrate-backup-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
  let created = false;
  try {
    // Atomically reserve a new non-symlink 0o600 file before VACUUM INTO writes any bytes.
    fs.closeSync(fs.openSync(backupPath, "wx", 0o600));
    created = true;
    if (process.platform !== "win32") {
      fs.chmodSync(backupPath, 0o600);
    }
    handle.prepare("VACUUM INTO ?").run(backupPath);
    if (process.platform !== "win32") {
      fs.chmodSync(backupPath, 0o600);
    }
    const stat = fs.lstatSync(backupPath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error("Pre-migration backup file is empty or invalid");
    }
    return { ok: true, backupPath };
  } catch (error) {
    if (created) removeSqliteBackupFiles(backupPath);
    if (isSqliteBusyError(error)) throw error;
    return { ok: false, error };
  }
}

export function migrateAntigravityContinuationStorage(
  options = {},
  { compact = false, maxBytes = MAX_BYTES, backupPath: customBackupPath = null, beforeMutate = null } = {},
) {
  const file = continuationStorageFile(options);
  if (!fs.existsSync(file)) {
    return { status: "not_applicable", changed: false, file, autoVacuum: null, beforeBytes: 0, afterBytes: 0, overBudget: false, backupPath: null };
  }
  const beforeBytes = sqliteFileBytes(file);
  let handle;
  let preservedBackupPath = null;
  try {
    const { DatabaseSync } = require("node:sqlite");
    handle = new DatabaseSync(file);
    handle.exec("PRAGMA busy_timeout = 500;");
    const current = Number(handle.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum ?? -1);
    if (current === 2 && !compact) {
      return {
        status: "unchanged",
        changed: false,
        file,
        autoVacuum: 2,
        beforeBytes,
        afterBytes: beforeBytes,
        overBudget: beforeBytes > maxBytes,
        backupPath: null,
      };
    }
    if (current !== 0 && current !== 2) {
      return {
        status: "preserved",
        changed: false,
        file,
        autoVacuum: current,
        beforeBytes,
        afterBytes: beforeBytes,
        overBudget: beforeBytes > maxBytes,
        backupPath: null,
      };
    }
    // Fail fast on active writer lock before allocating or writing a pre-migration backup.
    handle.exec("BEGIN IMMEDIATE; ROLLBACK;");
    const backup = createPreMigrateBackup(handle, file, customBackupPath);
    if (!backup.ok) {
      return {
        status: "backup_failed",
        changed: false,
        file,
        autoVacuum: current,
        beforeBytes,
        afterBytes: beforeBytes,
        overBudget: beforeBytes > maxBytes,
        backupPath: null,
      };
    }
    preservedBackupPath = backup.backupPath;
    if (typeof beforeMutate === "function") {
      beforeMutate({ backupPath: preservedBackupPath, file, autoVacuum: current, compact });
    }
    if (current === 2) {
      handle.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
      if (process.platform !== "win32") {
        try { fs.chmodSync(file, 0o600); } catch {}
      }
      const verified = Number(handle.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum ?? -1);
      handle.close();
      handle = undefined;
      if (verified === 2) {
        removeSqliteBackupFiles(preservedBackupPath);
        preservedBackupPath = null;
      }
      const afterBytes = sqliteFileBytes(file);
      const overBudget = afterBytes > maxBytes;
      const shrank = afterBytes < beforeBytes;
      return {
        status: verified !== 2 || overBudget ? "needs_review" : shrank ? "fixed_verified" : "unchanged",
        changed: shrank,
        compacted: true,
        overBudget,
        file,
        autoVacuum: verified,
        beforeBytes,
        afterBytes,
        backupPath: preservedBackupPath,
      };
    }
    handle.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
    if (process.platform !== "win32") {
      try { fs.chmodSync(file, 0o600); } catch {}
    }
    const verified = Number(handle.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum ?? -1);
    handle.close();
    handle = undefined;
    if (verified === 2) {
      removeSqliteBackupFiles(preservedBackupPath);
      preservedBackupPath = null;
    }
    const afterBytes = sqliteFileBytes(file);
    return {
      status: verified === 2 ? "fixed_verified" : "needs_review",
      changed: verified === 2,
      overBudget: afterBytes > maxBytes,
      file,
      autoVacuum: verified,
      beforeBytes,
      afterBytes,
      backupPath: preservedBackupPath,
    };
  } catch (error) {
    const busy = isSqliteBusyError(error);
    if (busy && preservedBackupPath) {
      removeSqliteBackupFiles(preservedBackupPath);
      preservedBackupPath = null;
    }
    const afterBytes = sqliteFileBytes(file);
    return {
      status: busy ? "busy" : "needs_review",
      changed: false,
      overBudget: afterBytes > maxBytes,
      file,
      autoVacuum: null,
      beforeBytes,
      afterBytes,
      backupPath: preservedBackupPath,
    };
  } finally {
    try { handle?.close(); } catch {}
  }
}

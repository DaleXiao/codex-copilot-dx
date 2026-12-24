import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { accessSettingsPath } from "../src/access-settings.mjs";
import { parseAntigravityJSON, antigravityToChat } from "../src/antigravity-chat-bridge.mjs";
import {
  createAntigravityContinuationStore,
  inspectAntigravityContinuationStorage,
  migrateAntigravityContinuationStorage,
} from "../src/antigravity-continuation-store.mjs";
import { createAntigravityContinuation } from "../src/antigravity-continuation.mjs";
import { CONTINUATION_WORKER_INSTANCE, dispatchIsAlive } from "../src/antigravity-continuation-errors.mjs";
import { durableToolTurn, matchDurableToolTurn } from "../src/antigravity-opaque-reasoning.mjs";
import { sealContextCompaction, openContextCompaction } from "../src/context-compaction-seal.mjs";
import {
  antigravityHistoryDigests,
  clearHistoryDigestPrefixCache,
  createHistoryDigestTape,
  historyDigestTape,
  prepareAntigravityCopilotHistory,
} from "../src/antigravity-continuation-digest.mjs";

const referenceParse = text => JSON.parse(text, (_key, value, context) =>
  typeof value === "number" && String(value) !== context.source ? JSON.rawJSON(context.source) : value);

test("parseAntigravityJSON fast path matches reviver across safe and lossy numbers", () => {
  const cases = [
    JSON.stringify({ a: 0, b: 1, c: -42, d: 0.7, e: 0.95, ts: 1765352000000, nested: [0.000001, 99999999999999] }),
    `{"a": -0, "b": 1}`,
    `{"a": 1.0, "b": 1.20, "c": 0.0000001}`,
    `{"a": 1e5, "b": 1E-3, "c": 9007199254740993}`,
    `{"a": -0.0, "b": 0.1234567890123456}`,
    // Lossy-looking tokens inside strings with escaped quotes must not corrupt parsing
    `{"code":"const x = \\"1.0\\"; const y = \\\\\\"1e-6\\\\\\"; const z = -0;","temperature":0.7,"topP":0.95}`,
    `{"code":"a\\\\\\"b 1.0","value":1.0}`,
    `{"empty":"","escaped":"\\\\","num":12345678901234}`,
  ];
  for (const raw of cases) {
    const actual = parseAntigravityJSON(raw);
    const expected = referenceParse(raw);
    assert.equal(JSON.stringify(actual), JSON.stringify(expected), `mismatch for ${raw}`);
  }
  assert.equal(JSON.isRawJSON(parseAntigravityJSON('{"n":9007199254740993}').n), true);
  assert.equal(JSON.isRawJSON(parseAntigravityJSON('{"n":1.0}').n), true);
  assert.equal(JSON.isRawJSON(parseAntigravityJSON('{"n":-0}').n), true);
  assert.equal(JSON.isRawJSON(parseAntigravityJSON('{"n":0.7,"s":"1.0 -0 1e5"}').n), false);
  assert.throws(() => parseAntigravityJSON('{"unterminated'), SyntaxError);
});

test("continuation store caches large tool proofs and observes recovery updates across writers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-hotpath-"));
  const storeOpts = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const storeA = createAntigravityContinuationStore(storeOpts);
  const storeB = createAntigravityContinuationStore(storeOpts);
  const contA = createAntigravityContinuation(storeA);
  const contB = createAntigravityContinuation(storeB);
  try {
    const owner = "owner-1", scope = "scope-1", opaque = "R".repeat(12_000);
    // Turn 1: issue a tool call with a 12 KB reasoning_opaque (> 2 KB legacy cache cap)
    const contents = [{ role: "user", parts: [{ text: "hello" }] }];
    const turn1 = contA.prepare(scope, owner, { contents }, [], false, undefined, { model: "copilot:gemini-4-neon", upstreamModel: "gemini-4-neon" });
    const chat1 = antigravityToChat(turn1.request, { model: "gemini-4-neon", verifyTools: turn1.verifyTools });
    turn1.begin(chat1.chat);
    turn1.finish([{ id: "call_1", name: "read_file", args: { path: "/tmp/a.txt" } }], { value: opaque, ids: ["call_1"], model: "gemini-4-neon" });
    turn1.end();

    // Recovery listing reflects tool_wait
    assert.equal(contA.recoveryRows(owner).length, 1);
    assert.equal(contA.recoveryRows(owner).length, 1);

    // Turn 2: submit result and verify large tools proof + reasoning_opaque restored from cache
    contents.push(
      { role: "model", parts: [{ functionCall: { id: "call_1", name: "read_file", args: { path: "/tmp/a.txt" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "call_1", name: "read_file", response: { content: "x".repeat(5000) } } }] },
    );
    const turn2 = contA.prepare(scope, owner, { contents }, [], false, undefined, { model: "copilot:gemini-4-neon", upstreamModel: "gemini-4-neon" });
    const chat2 = antigravityToChat(turn2.request, { model: "gemini-4-neon", verifyTools: turn2.verifyTools });
    const withReasoning = turn2.attachReasoning(chat2.chat);
    assert.equal(withReasoning.messages.find(m => m.role === "assistant")?.reasoning_opaque, opaque);
    turn2.begin(withReasoning);
    turn2.finish([{ id: "call_2", name: "read_file", args: { path: "/tmp/b.txt" } }], { value: opaque, ids: ["call_2"], model: "gemini-4-neon" });
    turn2.end();

    // External writer (storeB) arms recovery -> storeA must observe the update
    const beforeArm = contA.recoveryRows(owner);
    assert.equal(beforeArm.length, 1);
    assert.equal(beforeArm[0].state, "tool");
    contB.arm(owner, beforeArm[0].id);
    const afterArm = contA.recoveryRows(owner);
    assert.equal(afterArm.length, 1);
    assert.equal(afterArm[0].state, "ready");

    // Turn 3: verify repeated historical tool result (5 KB) hits memoized digest without error
    contents.push(
      { role: "model", parts: [{ functionCall: { id: "call_2", name: "read_file", args: { path: "/tmp/b.txt" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "call_2", name: "read_file", response: { content: "y".repeat(5000) } } }] },
    );
    // Changing an already-submitted historical tool result must still be rejected
    const tampered = structuredClone(contents);
    tampered[2].parts[0].functionResponse.response.content = "TAMPERED";
    // Finish turn 2 first by advancing via a fresh user message after arming, or verify via inspectOnly checkpointChat
    const inspectTampered = contA.prepare(scope, owner, { contents: tampered }, [], false, undefined, { inspectOnly: true, model: "copilot:gemini-4-neon", upstreamModel: "gemini-4-neon" });
    const chatTampered = antigravityToChat(inspectTampered.request, { model: "gemini-4-neon", verifyTools: inspectTampered.verifyTools, allowsUnansweredTool: inspectTampered.allowsUnansweredTool });
    assert.throws(() => inspectTampered.checkpointChat(chatTampered.chat, false), /already submitted tool result/);
  } finally {
    storeA.close();
    storeB.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("recovery rows stop after collecting the latest 20 visible attempts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-recovery-rows-"));
  const options = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const store = createAntigravityContinuationStore(options);
  let database;
  try {
    const owner = "owner";
    for (let i = 0; i <= 20; i++) {
      store.change("scope-" + i, owner, db => db.put("attempt", "ticket-" + i, "tool_wait", { i }));
    }
    const file = path.join(path.dirname(accessSettingsPath(options)), "antigravity-continuation.sqlite");
    database = new DatabaseSync(file);
    database.prepare("UPDATE records SET body = ? WHERE id = ?").run("unreadable older record", "ticket-0");
    assert.deepEqual(store.recoveryRows(owner).map(row => row.record.value.i),
      Array.from({ length: 20 }, (_, i) => 20 - i));
  } finally {
    database?.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("history digest tape reuses cached stride checkpoints across append-only turns and invalidates on edits", () => {
  clearHistoryDigestPrefixCache();
  const makeItems = count => Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "model",
    parts: i % 2 === 0
      ? [{ text: `turn ${i}` }]
      : [{ text: `reply ${i}` }, { functionCall: { id: `call_${i}`, name: "read", args: { z: i, a: "ok" } } }],
  }));

  // Turn 1: 40 items -> populates 2 strides (16, 32)
  const turn1 = makeItems(40);
  const prepared1 = prepareAntigravityCopilotHistory(turn1, undefined, { cacheKey: "scope-prefix-test" });
  assert.equal(historyDigestTape(prepared1).reusedStrides, 0);
  assert.equal(prepared1.digest, antigravityHistoryDigests(prepared1.contents, [prepared1.contents.length]).get(prepared1.contents.length));

  // Turn 2: fresh deep-cloned JSON with 4 appended items -> reuses 2 strides and matches exact uncached digest
  const turn2 = JSON.parse(JSON.stringify([...turn1, ...makeItems(4).map((item, k) => ({ ...item, parts: [{ text: `appended ${k}` }] }))]));
  const prepared2 = prepareAntigravityCopilotHistory(turn2, undefined, { cacheKey: "scope-prefix-test" });
  const tape2 = historyDigestTape(prepared2);
  assert.equal(tape2.reusedStrides, 2);
  const uncached2 = createHistoryDigestTape(prepared2.contents);
  assert.equal(prepared2.digest, uncached2.digestAt(prepared2.contents.length));
  assert.deepEqual(tape2.digests([0, 15, 16, 17, 32, 35, prepared2.contents.length]), uncached2.digests([0, 15, 16, 17, 32, 35, prepared2.contents.length]));
  assert.equal(tape2.sliceDigest(14, 20), uncached2.sliceDigest(14, 20));

  // Turn 3: edit item 20 in stride 1 -> reuses stride 0 only and matches exact uncached digest
  const turn3 = JSON.parse(JSON.stringify(turn2));
  turn3[20].parts[0].text = "edited mid-history";
  const prepared3 = prepareAntigravityCopilotHistory(turn3, undefined, { cacheKey: "scope-prefix-test" });
  const tape3 = historyDigestTape(prepared3);
  assert.equal(tape3.reusedStrides, 1);
  assert.equal(prepared3.digest, antigravityHistoryDigests(prepared3.contents, [prepared3.contents.length]).get(prepared3.contents.length));

  // Turn 4: separate scope starts cold and does not cross-contaminate
  const preparedOther = prepareAntigravityCopilotHistory(JSON.parse(JSON.stringify(turn2)), undefined, { cacheKey: "scope-other" });
  assert.equal(historyDigestTape(preparedOther).reusedStrides, 0);
  assert.equal(preparedOther.digest, prepared2.digest);

  // Eviction stays bounded past 16 scopes
  for (let i = 0; i < 24; i++) {
    prepareAntigravityCopilotHistory(makeItems(20), undefined, { cacheKey: `scope-evict-${i}` });
  }
  const afterEvict = prepareAntigravityCopilotHistory(JSON.parse(JSON.stringify(turn3)), undefined, { cacheKey: "scope-prefix-test" });
  assert.equal(historyDigestTape(afterEvict).reusedStrides, 0);
  assert.equal(afterEvict.digest, prepared3.digest);
  clearHistoryDigestPrefixCache();
});

test("inspectAntigravityContinuationStorage and migrateAntigravityContinuationStorage convert legacy auto_vacuum=0 DBs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-vacuum-"));
  const options = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const file = path.join(path.dirname(accessSettingsPath(options)), "antigravity-continuation.sqlite");
  try {
    assert.equal(inspectAntigravityContinuationStorage(options).exists, false);

    // Build a legacy SQLite DB with auto_vacuum = 0 (NONE) and freed pages.
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const legacy = new DatabaseSync(file);
    legacy.exec("PRAGMA auto_vacuum = NONE; PRAGMA journal_mode = WAL; CREATE TABLE records (id INTEGER PRIMARY KEY, body TEXT);");
    const insert = legacy.prepare("INSERT INTO records VALUES (?, ?)");
    for (let i = 0; i < 120; i++) insert.run(i, "x".repeat(4000));
    legacy.exec("DELETE FROM records WHERE id >= 5;");
    legacy.close();

    const before = inspectAntigravityContinuationStorage(options);
    assert.equal(before.exists, true);
    assert.equal(before.valid, true);
    assert.equal(before.autoVacuum, 0);
    assert.equal(before.needsVacuumMigration, true);

    const activeWriter = new DatabaseSync(file);
    try {
      activeWriter.exec("BEGIN IMMEDIATE");
      assert.equal(migrateAntigravityContinuationStorage(options).status, "busy");
      assert.equal(activeWriter.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 0);
    } finally {
      activeWriter.close();
    }

    const migrated = migrateAntigravityContinuationStorage(options);
    assert.equal(migrated.status, "fixed_verified");
    assert.equal(migrated.changed, true);
    assert.equal(migrated.autoVacuum, 2);
    assert.ok(migrated.afterBytes < migrated.beforeBytes, `expected shrink: ${migrated.beforeBytes} -> ${migrated.afterBytes}`);

    const after = inspectAntigravityContinuationStorage(options);
    assert.equal(after.autoVacuum, 2);
    assert.equal(after.needsVacuumMigration, false);
    const reopened = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(reopened.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
      assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM records").get().count, 5);
      assert.equal(reopened.prepare("SELECT body FROM records WHERE id = 4").get().body, "x".repeat(4000));
    } finally {
      reopened.close();
    }

    // Second migration is idempotent.
    const repeat = migrateAntigravityContinuationStorage(options);
    assert.equal(repeat.status, "unchanged");
    assert.equal(repeat.changed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("continuation store periodic maintenance runs PRAGMA shrink_memory across daily boundaries and reclamation", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-shrink-"));
  let currentTime = 1_700_000_000_000;
  const store = createAntigravityContinuationStore(
    { env: { XDG_CONFIG_HOME: dir }, home: dir },
    { now: () => currentTime },
  );
  try {
    store.change("scope-a", "owner", db => db.put("tools", "t1", "settled", { blob: "z".repeat(40_000) }));
    // Advance past 24h without crossing 91-day retention -> exercises daily shrinkMemory path.
    currentTime += 25 * 60 * 60 * 1000;
    store.change("scope-a", "owner", db => db.put("tools", "t2", "settled", { blob: "w".repeat(40_000) }));
    assert.equal(store.view("scope-a", "owner", db => db.get("tools", "t1")).value.blob.length, 40_000);
    assert.equal(store.view("scope-a", "owner", db => db.get("tools", "t2")).value.blob.length, 40_000);
    // Advance past 91-day retention -> exercises prune + maintainStorage + shrinkMemory path.
    currentTime += 92 * 24 * 60 * 60 * 1000;
    store.change("scope-b", "owner", db => db.put("tools", "t3", "settled", { ok: true }));
    assert.equal(store.view("scope-a", "owner", db => db.get("tools", "t1")), undefined);
    assert.equal(store.view("scope-b", "owner", db => db.get("tools", "t3")).value.ok, true);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("continuation store trims reasoning_opaque blobs from oldest inactive scopes under pressure while preserving proofs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-opaque-trim-"));
  const hour = 60 * 60 * 1000;
  let clock = 100 * hour;
  const options = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const store = createAntigravityContinuationStore(options, { now: () => clock, maxBytes: 40_000 });
  const owner = "owner";
  const makeProof = (id, opaqueLen) => durableToolTurn(
    [{ id, name: "read_file", args: { path: `/tmp/${id}.txt` } }],
    { value: "O".repeat(opaqueLen), ids: [id], model: "gemini-4-neon" },
  );
  try {
    // Oldest inactive scope (>24h older than current) holds a large reasoning_opaque blob.
    store.change("old-scope", owner, db => {
      db.put("tools", "t-old", "verified", makeProof("call_old", 14_000));
    });
    clock += 30 * hour;
    // Recent inactive scope (<24h older than current) also holds a large reasoning_opaque blob.
    store.change("recent-scope", owner, db => {
      db.put("tools", "t-recent", "verified", makeProof("call_recent", 14_000));
    });
    clock += hour;
    // Current scope write pushes total past maxBytes -> trims old-scope's opaque value first, avoids 503.
    store.change("current-scope", owner, db => {
      db.put("tools", "t-cur", "verified", makeProof("call_cur", 14_000));
    });

    const oldProof = store.view("old-scope", owner, db => db.get("tools", "t-old"));
    assert.equal(oldProof?.state, "verified");
    assert.equal(oldProof?.value.value, null);
    assert.equal(oldProof?.value.model, "gemini-4-neon");
    assert.equal(matchDurableToolTurn(oldProof.value, [{ id: "call_old", name: "read_file", args: { path: "/tmp/call_old.txt" } }]), true);

    const recentProof = store.view("recent-scope", owner, db => db.get("tools", "t-recent"));
    assert.equal(recentProof?.value.value?.length, 14_000);

    const curProof = store.view("current-scope", owner, db => db.get("tools", "t-cur"));
    assert.equal(curProof?.value.value?.length, 14_000);

    // WAL mode uses synchronous = NORMAL (1) instead of FULL (2).
    const file = path.join(path.dirname(accessSettingsPath(options)), "antigravity-continuation.sqlite");
    const checkDb = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(checkDb.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    } finally {
      checkDb.close();
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("continuation store active-scope pressure trims oldest tool turns while keeping the latest 32 opaque values", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-self-trim-"));
  const options = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  // Each proof with 2,500-char opaque is ~4,100 bytes; 40 proofs = ~164 KB > 155 KB maxBytes.
  const store = createAntigravityContinuationStore(options, { maxBytes: 155_000 });
  const owner = "owner", scope = "long-scope";
  try {
    for (let i = 0; i < 40; i++) {
      const id = `call_${i}`;
      const proof = durableToolTurn(
        [{ id, name: "read_file", args: { idx: i } }],
        { value: "R".repeat(2_500), ids: [id], model: "gemini-4-neon" },
      );
      store.change(scope, owner, db => db.put("tools", `k_${i}`, "verified", proof));
    }
    // Earliest turns were trimmed to null while remaining verified; newest 32 turns retain full reasoning_opaque.
    const oldest = store.view(scope, owner, db => db.get("tools", "k_0"));
    assert.equal(oldest?.state, "verified");
    assert.equal(oldest?.value.value, null);
    assert.equal(matchDurableToolTurn(oldest.value, [{ id: "call_0", name: "read_file", args: { idx: 0 } }]), true);

    for (let i = 8; i < 40; i++) {
      const kept = store.view(scope, owner, db => db.get("tools", `k_${i}`));
      assert.equal(kept?.value.value?.length, 2_500, `expected recent turn k_${i} to keep reasoning_opaque`);
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("large continuation journals reclaim in committed batches without blocking other requests", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-large-trim-"));
  const config = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const owner = "owner", stale = "stale", working = "working", recent = "recent";
  const day = 86_400_000;
  let time = 10 * day, store = createAntigravityContinuationStore(config, { now: () => time });
  let fixture;
  const proof = { fingerprint: "kept", issued: [{ id: "receipt" }], value: "x".repeat(4096) };
  try {
    for (const scope of [stale, working, recent]) {
      store.change(scope, owner, db => db.put("tools", "proof", "verified", proof));
    }
    store.change(working, owner, db => db.put("batch", "pending", "pending", {}));
    const scope = store.fingerprint("scope", stale);
    const freshScope = store.fingerprint("scope", recent);
    const folder = path.dirname(accessSettingsPath(config));
    const key = fs.readFileSync(path.join(folder, "antigravity-continuation.key"), "utf8");
    store.close();
    fixture = new DatabaseSync(path.join(folder, "antigravity-continuation.sqlite"));
    fixture.exec("BEGIN");
    const insert = fixture.prepare("INSERT INTO records VALUES (?,?,?,?,?)");
    for (let i = 0; i < 32_000; i++) insert.run(scope, "attempt", String(i), "complete", "fixture");
    for (let i = 0; i < 2400; i++) {
      const id = "tool-" + i;
      const binding = JSON.stringify(["antigravity-continuation", scope, "tools", id, "verified"]);
      insert.run(scope, "tools", id, "verified", sealContextCompaction(JSON.stringify(proof), { key, scope: binding }));
    }
    fixture.prepare("UPDATE scopes SET accessed = ? WHERE id = ?").run(time + 2 * day, freshScope);
    fixture.exec("COMMIT");
    const bytes = () => fixture.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes;
    const original = bytes(), maxBytes = Math.ceil(original / 0.81);
    const target = Math.floor(maxBytes * 0.65);
    time += 2 * day;
    store = createAntigravityContinuationStore(config, { now: () => time, maxBytes });
    const started = performance.now();
    store.change("current", owner, db => db.put("attempt", "live", "complete", {}));
    assert.ok(performance.now() - started < 2000, "first write must return without reclaiming the journal");
    assert.ok(bytes() >= original, "the request transaction does not trim historical proofs");

    await delay(55);
    assert.ok(bytes() > target, "maintenance cannot complete the entire cleanup in one event-loop turn");
    const deadline = performance.now() + 5000;
    while (bytes() > target && performance.now() < deadline) await delay(25);
    assert.ok(bytes() <= target, "maintenance eventually reaches the target");
    const stored = s => store.view(s, owner, db => db.get("tools", "proof").value);
    assert.deepEqual(stored(stale), { ...proof, value: null });
    assert.deepEqual(stored(working), proof);
    assert.deepEqual(stored(recent), proof);
    assert.equal(store.view("current", owner, db => db.get("attempt", "live").state), "complete");
  } finally {
    store.close();
    fixture?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enforceCapacity reclaims past a single 64-row batch across scopes sharing the same accessed timestamp", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-multibatch-"));
  const config = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const owner = "owner", day = 86_400_000;
  let time = 10 * day;
  let store = createAntigravityContinuationStore(config, { now: () => time });
  const proof = { fingerprint: "kept", issued: [{ id: "r" }], value: "v".repeat(1600) };
  try {
    // Seed 90 trimmable rows across 3 scopes sharing the exact same accessed timestamp.
    for (let s = 0; s < 3; s++) {
      store.change(`tied-${s}`, owner, db => {
        for (let i = 0; i < 30; i++) db.put("tools", `t-${i}`, "verified", proof);
      });
    }
    const folder = path.dirname(accessSettingsPath(config));
    const file = path.join(folder, "antigravity-continuation.sqlite");
    store.close();
    const check = new DatabaseSync(file, { readOnly: true });
    const seededBytes = check.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes;
    check.close();
    // Choose maxBytes small enough that reclaiming 64 rows is NOT sufficient, requiring >= 2 batches.
    // 90 proofs * ~2.5 KB ~= 225 KB; trimming 64 frees ~140 KB; adding a 160 KB write needs >64 trimmed.
    time += 2 * day;
    store = createAntigravityContinuationStore(config, { now: () => time, maxBytes: seededBytes + 10_000 });
    store.change("burst", owner, db => {
      db.put("tools", "big", "verified", { fingerprint: "burst", issued: [{ id: "b" }], value: "B".repeat(150_000) });
    });
    // All 3 tied scopes had rows trimmed in order (including the 3rd scope past row 64) without throwing 503.
    assert.equal(store.view("tied-0", owner, db => db.get("tools", "t-0").value.value), null);
    assert.equal(store.view("tied-1", owner, db => db.get("tools", "t-0").value.value), null);
    assert.equal(store.view("tied-2", owner, db => db.get("tools", "t-0").value.value), null);
    assert.equal(store.view("burst", owner, db => db.get("tools", "big").value.value.length), 150_000);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("proactive reclaim runs again within 24h after succeeding and backs off when exhausted", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-repeat-reclaim-"));
  const config = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const owner = "owner", hour = 3_600_000, day = 24 * hour;
  let time = 10 * day;
  // Each proof is ~16.5 KB sealed; maxBytes = 250 KB -> 80% trigger = 200 KB, 65% target = 162.5 KB.
  const store = createAntigravityContinuationStore(config, { now: () => time, maxBytes: 250_000 });
  const proof = { fingerprint: "kept", issued: [{ id: "r" }], value: "p".repeat(12_000) };
  try {
    // Seed old-a (oldest) and old-b (slightly newer) totaling ~165 KB (< 200 KB trigger).
    store.change("old-a", owner, db => {
      for (let i = 0; i < 5; i++) db.put("tools", `a-${i}`, "verified", proof);
    });
    time += 2 * hour;
    store.change("old-b", owner, db => {
      for (let i = 0; i < 5; i++) db.put("tools", `b-${i}`, "verified", proof);
    });
    // Advance past 24h grace and cross 80% (~215 KB) -> first proactive pass trims old-a to reach <= 65% while keeping old-b intact.
    time += 2 * day;
    store.change("active-1", owner, db => {
      for (let i = 0; i < 3; i++) db.put("tools", `t1-${i}`, "verified", proof);
    });
    const deadline1 = performance.now() + 3000;
    while (store.view("old-a", owner, db => db.get("tools", "a-0").value.value) !== null && performance.now() < deadline1) {
      await delay(20);
    }
    assert.equal(store.view("old-a", owner, db => db.get("tools", "a-0").value.value), null);
    // Allow vacuum step to settle so reclaimTimer finishes cleanly.
    await delay(120);
    assert.equal(store.view("old-b", owner, db => db.get("tools", "b-4").value.value.length), 12_000);

    // Only 2 hours later (well within 24h of the first pass!), push over 80% again on the SAME store instance.
    time += 2 * hour;
    store.change("active-2", owner, db => {
      for (let i = 0; i < 4; i++) db.put("tools", `t2-${i}`, "verified", proof);
    });
    const deadline2 = performance.now() + 3000;
    while (store.view("old-b", owner, db => db.get("tools", "b-0").value.value) !== null && performance.now() < deadline2) {
      await delay(20);
    }
    assert.equal(store.view("old-b", owner, db => db.get("tools", "b-0").value.value), null,
      "proactive reclaim must trigger again within 24h on the same store instance after a successful pass");

    // When only recent scopes remain above 80%, proactive reclaim exhausts cleanly, preserves them, and backs off.
    await delay(120);
    time += 2 * hour;
    store.change("recent-only", owner, db => {
      for (let i = 0; i < 6; i++) db.put("tools", `r-${i}`, "verified", proof);
    });
    await delay(120);
    assert.equal(store.view("recent-only", owner, db => db.get("tools", "r-0").value.value.length), 12_000,
      "recent scopes inside the 24h grace window must stay untouched when exhausted");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatchIsAlive defends against OS PID reuse via workerInstance and stale foreign dispatch ceiling", () => {
  const now = 2_000_000_000_000;
  assert.equal(dispatchIsAlive({ state: "sent", value: { workerPid: process.pid, workerInstance: CONTINUATION_WORKER_INSTANCE, at: now } }, { now: () => now }), true);
  assert.equal(dispatchIsAlive({ state: "sent", value: { workerPid: process.pid, workerInstance: "previous-worker-instance", at: now } }, { now: () => now }), false);
  // Legacy record without workerInstance on current PID retains backward compatibility.
  assert.equal(dispatchIsAlive({ state: "sent", value: { workerPid: process.pid } }, { now: () => now }), true);
  // Foreign PID (e.g. parent PID that is alive) older than 1h is treated as stale/reused rather than permanently blocking.
  assert.equal(dispatchIsAlive({ state: "sent", value: { workerPid: process.ppid, at: now - 2 * 60 * 60 * 1000 } }, { now: () => now }), false);
  assert.equal(dispatchIsAlive({ state: "sent", value: { workerPid: process.ppid, at: now - 5 * 60 * 1000 } }, { now: () => now }), true);
});

test("context-compaction-seal canonical base64url check rejects non-canonical trailing bits and bad lengths", () => {
  const key = "k".repeat(64), scope = "test:seal:canonical";
  for (const text of ["a", "ab", "abc", "abcd", "x".repeat(4097)]) {
    const sealed = sealContextCompaction(text, { key, scope });
    assert.equal(openContextCompaction(sealed, { key, scope }), text);
    // Append invalid single char (length % 4 === 1) or corrupt trailing unused bits if any.
    assert.throws(() => openContextCompaction(sealed + "A", { key, scope }), { code: "ccdx_compaction_state_invalid" });
  }
  // Construct a payload whose length % 4 === 2 and last char has non-zero low 4 bits ("B" = 1).
  const sealed = sealContextCompaction("canonical-check", { key, scope });
  const prefix = "ccdx-compaction-v1:";
  const body = sealed.slice(prefix.length);
  const badLen2 = prefix + (body.length % 4 === 2 ? body.slice(0, -1) + "B" : body.slice(0, body.length - (body.length % 4) + 1) + "B");
  assert.throws(() => openContextCompaction(badLen2, { key, scope }), { code: "ccdx_compaction_state_invalid" });
});

test("history digest raw cache group reuses strides without evicting canonical prefix entries", () => {
  clearHistoryDigestPrefixCache();
  const makeItems = count => Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "model",
    parts: [{ text: `item-${i}` }],
  }));
  const items = makeItems(36);
  const canonical1 = createHistoryDigestTape(items, { cacheKey: "shared-scope", cacheGroup: "canonical" });
  assert.equal(canonical1.digestAt(36).length, 64);
  // Populate 20 distinct raw cache entries -> must NOT evict canonical-group entry.
  for (let i = 0; i < 20; i++) {
    createHistoryDigestTape(makeItems(20), { cacheKey: `raw-scope-${i}`, cacheGroup: "raw" }).digestAt(20);
  }
  const canonical2 = createHistoryDigestTape(JSON.parse(JSON.stringify(items)), { cacheKey: "shared-scope", cacheGroup: "canonical" });
  assert.equal(canonical2.digestAt(36), canonical1.digestAt(36));
  assert.equal(canonical2.reusedStrides, 2);
  clearHistoryDigestPrefixCache();
});

test("capacity reclamation never strips reasoning_opaque from unsettled attempts or pending batches", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-protect-unsettled-"));
  const hour = 60 * 60 * 1000;
  let clock = 200 * hour;
  const options = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const store = createAntigravityContinuationStore(options, { now: () => clock, maxBytes: 58_000 });
  const cont = createAntigravityContinuation(store, { now: () => clock });
  const owner = "owner";
  const opaque = "Q".repeat(30_000);
  try {
    // Scope A: real tool turn left in tool_wait with 30,000 bytes of opaque reasoning.
    const contentsA = [{ role: "user", parts: [{ text: "run tool" }] }];
    const turn1 = cont.prepare("scope-a", owner, { contents: contentsA }, [], false, undefined, { model: "copilot:gemini-4-neon", upstreamModel: "gemini-4-neon" });
    const chat1 = antigravityToChat(turn1.request, { model: "gemini-4-neon", verifyTools: turn1.verifyTools });
    turn1.begin(chat1.chat);
    turn1.finish([{ id: "call_wait", name: "read_file", args: { path: "/tmp/wait.txt" } }], { value: opaque, ids: ["call_wait"], model: "gemini-4-neon" });
    turn1.end();

    // Advance past the 24h proactive grace window so both grace & pressure passes evaluate scope-a.
    clock += 30 * hour;

    // Cross-scope write under 58,000-byte budget must NOT strip scope-a's tool_wait opaque reasoning;
    // since no settled scope can be reclaimed, capacity fails closed with 503 and preserves scope-a.
    const proofB = durableToolTurn(
      [{ id: "call_b", name: "read_file", args: { path: "/tmp/b.txt" } }],
      { value: "B".repeat(25_000), ids: ["call_b"], model: "gemini-4-neon" },
    );
    assert.throws(() => {
      store.change("scope-b", owner, db => db.put("tools", "t-b", "verified", proofB));
    }, error => error?.statusCode === 503);

    // Submitting the pending tool result for scope-a still reattaches the exact 30,000-byte reasoning_opaque.
    contentsA.push(
      { role: "model", parts: [{ functionCall: { id: "call_wait", name: "read_file", args: { path: "/tmp/wait.txt" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "call_wait", name: "read_file", response: { content: "ok" } } }] },
    );
    const turn2 = cont.prepare("scope-a", owner, { contents: contentsA }, [], false, undefined, { model: "copilot:gemini-4-neon", upstreamModel: "gemini-4-neon" });
    const chat2 = antigravityToChat(turn2.request, { model: "gemini-4-neon", verifyTools: turn2.verifyTools });
    const withReasoning = turn2.attachReasoning(chat2.chat);
    assert.equal(withReasoning.messages.find(m => m.role === "assistant")?.reasoning_opaque, opaque);

    // Same-scope & cross-scope protection for pending batches.
    const batchDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-protect-batch-"));
    const batchStore = createAntigravityContinuationStore({ env: { XDG_CONFIG_HOME: batchDir }, home: batchDir }, { now: () => clock, maxBytes: 155_000 });
    try {
      batchStore.change("batch-scope", owner, db => {
        db.put("batch", "b1", "pending", { pending: true });
      });
      for (let i = 0; i < 34; i++) {
        const id = `call_batch_${i}`;
        const proof = durableToolTurn(
          [{ id, name: "read_file", args: { idx: i } }],
          { value: "P".repeat(2_500), ids: [id], model: "gemini-4-neon" },
        );
        batchStore.change("batch-scope", owner, db => db.put("tools", `bk_${i}`, "verified", proof));
      }
      // Next write overflows 155 KB: because batch-scope has a pending batch, same-scope trimming must NOT strip bk_0.
      const overflow = durableToolTurn(
        [{ id: "call_overflow", name: "read_file", args: { idx: 99 } }],
        { value: "P".repeat(25_000), ids: ["call_overflow"], model: "gemini-4-neon" },
      );
      assert.throws(() => {
        batchStore.change("batch-scope", owner, db => db.put("tools", "bk_overflow", "verified", overflow));
      }, error => error?.statusCode === 503);
      assert.equal(batchStore.view("batch-scope", owner, db => db.get("tools", "bk_0"))?.value.value?.length, 2_500);
      // Cross-scope write also cannot strip batch-scope while batch is pending.
      assert.throws(() => {
        batchStore.change("other-scope", owner, db => db.put("tools", "ok_overflow", "verified", overflow));
      }, error => error?.statusCode === 503);
      assert.equal(batchStore.view("batch-scope", owner, db => db.get("tools", "bk_0"))?.value.value?.length, 2_500);
    } finally {
      batchStore.close();
      fs.rmSync(batchDir, { recursive: true, force: true });
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("held WAL reader does not block foreground writes or background maintenance and preserves protected proofs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-wal-reader-"));
  const config = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const owner = "owner", day = 86_400_000;
  let clock = 100 * day;
  const store = createAntigravityContinuationStore(config, { now: () => clock, maxBytes: 240_000 });
  const cont = createAntigravityContinuation(store, { now: () => clock });
  const opaque = "R".repeat(12_000);
  const staleProof = { fingerprint: "kept", issued: [{ id: "old" }], value: "s".repeat(6_000) };
  let reader;
  try {
    // Scope A: protected unsettled tool_wait proof.
    const contentsA = [{ role: "user", parts: [{ text: "run protected tool" }] }];
    const turn1 = cont.prepare("protected", owner, { contents: contentsA }, [], false, undefined, { model: "copilot:gemini-4-neon", upstreamModel: "gemini-4-neon" });
    const chat1 = antigravityToChat(turn1.request, { model: "gemini-4-neon", verifyTools: turn1.verifyTools });
    turn1.begin(chat1.chat);
    turn1.finish([{ id: "call_wal", name: "read_file", args: { path: "/tmp/wal.txt" } }], { value: opaque, ids: ["call_wal"], model: "gemini-4-neon" });
    turn1.end();

    // Keep total below the 80% trigger (192 KB) while seeding "expired" (t=100d) and "stale" (t=105d)
    // so the timed foreground write at t=192d BOTH prunes "expired" (triggering foreground maintainStorage)
    // AND crosses 80% (triggering background scheduleOpaqueReclaim -> maintainStorage({ truncateWal: true })).
    store.change("expired", owner, db => {
      for (let i = 0; i < 2; i++) db.put("tools", `exp-${i}`, "verified", staleProof);
    });
    clock += 5 * day;
    store.change("stale", owner, db => {
      for (let i = 0; i < 18; i++) db.put("tools", `st-${i}`, "verified", staleProof);
    });

    // Pin the WAL with a second SQLite connection holding a read transaction.
    const file = path.join(path.dirname(accessSettingsPath(config)), "antigravity-continuation.sqlite");
    reader = new DatabaseSync(file);
    reader.exec("BEGIN; SELECT count(*) FROM records;");

    // Advance to t=192d so "expired" (92d > 91d) is pruned in this exact store.change(), triggering maintainStorage(),
    // AND storage > 80% triggers background scheduleOpaqueReclaim -> maintainStorage({ truncateWal: true }).
    clock += 87 * day;
    const writeStart = performance.now();
    store.change("foreground", owner, db => {
      for (let i = 0; i < 6; i++) db.put("tools", `fg-${i}`, "verified", staleProof);
    });
    const writeElapsed = performance.now() - writeStart;
    assert.equal(store.view("expired", owner, db => db.get("tools", "exp-0")), undefined,
      "expired scope must have been pruned during the timed foreground write so maintainStorage() definitely ran");
    assert.ok(writeElapsed < 350, `foreground write must not block on held WAL reader (took ${writeElapsed.toFixed(1)} ms)`);

    // Background reclaim + vacuum maintenance must also complete without hitting the 500 ms busy_timeout.
    let maxTickGap = 0;
    let lastTick = performance.now();
    const probe = setInterval(() => {
      const nowTick = performance.now();
      maxTickGap = Math.max(maxTickGap, nowTick - lastTick);
      lastTick = nowTick;
    }, 20);
    try {
      const deadline = performance.now() + 3000;
      while (store.view("stale", owner, db => db.get("tools", "st-0")?.value?.value) !== null && performance.now() < deadline) {
        await delay(20);
      }
      await delay(140);
    } finally {
      clearInterval(probe);
    }
    assert.equal(store.view("stale", owner, db => db.get("tools", "st-0")?.value?.value), null);
    assert.ok(maxTickGap < 350, `background WAL maintenance must not stall event loop on held reader (max gap ${maxTickGap.toFixed(1)} ms)`);

    reader.exec("COMMIT;");
    reader.close();
    reader = undefined;

    // Verify protected continuation proof is intact and still reattaches exact reasoning_opaque.
    contentsA.push(
      { role: "model", parts: [{ functionCall: { id: "call_wal", name: "read_file", args: { path: "/tmp/wal.txt" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "call_wal", name: "read_file", response: { content: "ok" } } }] },
    );
    const turn2 = cont.prepare("protected", owner, { contents: contentsA }, [], false, undefined, { model: "copilot:gemini-4-neon", upstreamModel: "gemini-4-neon" });
    const chat2 = antigravityToChat(turn2.request, { model: "gemini-4-neon", verifyTools: turn2.verifyTools });
    const withReasoning = turn2.attachReasoning(chat2.chat);
    assert.equal(withReasoning.messages.find(m => m.role === "assistant")?.reasoning_opaque, opaque);
  } finally {
    try { reader?.exec("ROLLBACK;"); } catch {}
    reader?.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("physical-only over-budget triggers background reclaim, incremental vacuum, and WAL truncation while logical bytes stay under 80%", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-phys-reclaim-"));
  const config = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const owner = "owner", day = 86_400_000;
  let clock = 10 * day;
  const maxBytes = 360_000;
  const store = createAntigravityContinuationStore(config, { now: () => clock, maxBytes });
  // ~2,700 B raw -> ~3,700 B sealed, spilling across 4 KiB SQLite pages so physical exceeds 80% while logical stays below 80%.
  const proof = { fingerprint: "kept", issued: [{ id: "phys" }], value: "p".repeat(2_700) };
  const file = path.join(path.dirname(accessSettingsPath(config)), "antigravity-continuation.sqlite");
  const totalFilesBytes = () => ["", "-wal", "-shm"].reduce((sum, s) => {
    try { return sum + fs.statSync(file + s).size; } catch { return sum; }
  }, 0);
  try {
    store.change("old-phys", owner, db => {
      for (let i = 0; i < 66; i++) db.put("tools", `p-${i}`, "verified", proof);
    });
    const beforeInspect = inspectAntigravityContinuationStorage(config, { maxBytes, now: () => clock });
    const beforeLivePhysical = Math.max(0, beforeInspect.pageCount - beforeInspect.freelistPages - 16) * beforeInspect.pageSize;
    assert.ok(beforeInspect.logicalBytes < Math.floor(maxBytes * 0.8),
      `logical bytes (${beforeInspect.logicalBytes}) must stay under 80% trigger (${Math.floor(maxBytes * 0.8)})`);
    assert.ok(beforeLivePhysical > Math.floor(maxBytes * 0.8),
      `live physical bytes (${beforeLivePhysical}) must exceed 80% trigger (${Math.floor(maxBytes * 0.8)})`);

    clock += 2 * day;
    store.change("current-phys", owner, db => {
      db.put("tools", "cur-0", "verified", proof);
    });
    const beforeTotalBytes = totalFilesBytes();

    const deadline = performance.now() + 4000;
    while (store.view("old-phys", owner, db => db.get("tools", "p-0")?.value?.value) !== null && performance.now() < deadline) {
      await delay(20);
    }
    assert.equal(store.view("old-phys", owner, db => db.get("tools", "p-0")?.value?.value), null);
    // Allow background incremental_vacuum + WAL truncate steps to settle.
    const settleDeadline = performance.now() + 3000;
    while ((totalFilesBytes() >= beforeTotalBytes || inspectAntigravityContinuationStorage(config, { maxBytes }).walBytes > 0) && performance.now() < settleDeadline) {
      await delay(25);
    }
    const afterInspect = inspectAntigravityContinuationStorage(config, { maxBytes, now: () => clock });
    assert.ok(afterInspect.bytes < beforeTotalBytes, `expected physical size (${afterInspect.bytes}) to shrink below ${beforeTotalBytes}`);
    assert.equal(afterInspect.walBytes, 0, "background maintenance must truncate the WAL file when unblocked");
    assert.equal(store.view("current-phys", owner, db => db.get("tools", "cur-0")?.value?.value), proof.value);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("physical >100% overflow tier reclaims <24h inactive scopes while preserving current scope and unsettled active scopes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-phys-overflow-"));
  const config = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const owner = "owner", hour = 3_600_000, day = 24 * hour;
  let clock = 50 * day;
  const maxBytes = 320_000;
  const store = createAntigravityContinuationStore(config, { now: () => clock, maxBytes });
  const cont = createAntigravityContinuation(store, { now: () => clock });
  const opaque = "Q".repeat(8_000);
  // ~2,700 B raw -> ~3,700 B sealed; on 4 KiB pages each row spills onto an overflow page (~1.7x physical vs logical).
  const recentProof = { fingerprint: "kept", issued: [{ id: "ov" }], value: "o".repeat(2_700) };
  try {
    // Active protected scope with unsettled tool_wait.
    const turn = cont.prepare("protected-ov", owner, { contents: [{ role: "user", parts: [{ text: "tool" }] }] }, [], false, undefined, {
      model: "copilot:gemini-4-neon", upstreamModel: "gemini-4-neon",
    });
    const chat = antigravityToChat(turn.request, { model: "gemini-4-neon", verifyTools: turn.verifyTools });
    turn.begin(chat.chat);
    turn.finish([{ id: "call_ov", name: "read_file", args: { path: "/tmp/ov.txt" } }], { value: opaque, ids: ["call_ov"], model: "gemini-4-neon" });
    turn.end();

    // Recent (<24h) inactive scope and current scope push live physical > 100% while logical stays <= maxBytes.
    clock += hour;
    store.change("recent-inactive", owner, db => {
      for (let i = 0; i < 50; i++) db.put("tools", `ri-${i}`, "verified", recentProof);
    });
    clock += hour;
    store.change("current-ov", owner, db => {
      for (let i = 0; i < 20; i++) db.put("tools", `co-${i}`, "verified", recentProof);
    });
    const mid = inspectAntigravityContinuationStorage(config, { maxBytes, now: () => clock });
    const midLivePhysical = Math.max(0, mid.pageCount - mid.freelistPages - 16) * mid.pageSize;
    assert.ok(mid.logicalBytes <= maxBytes, `logical (${mid.logicalBytes}) must stay <= maxBytes (${maxBytes})`);
    assert.ok(midLivePhysical > maxBytes, `live physical (${midLivePhysical}) must exceed maxBytes (${maxBytes})`);

    const deadline = performance.now() + 4000;
    while (store.view("recent-inactive", owner, db => db.get("tools", "ri-0")?.value?.value) !== null && performance.now() < deadline) {
      await delay(20);
    }
    assert.equal(store.view("recent-inactive", owner, db => db.get("tools", "ri-0")?.value?.value), null,
      "tier-1 physical overflow must trim oldest <24h inactive scope");
    assert.equal(store.view("current-ov", owner, db => db.get("tools", "co-0")?.value?.value), recentProof.value,
      "current scope must stay untouched");
    const protectedProof = store.view("protected-ov", owner, db => db.list("tools", ["verified"])[0]?.value?.value);
    assert.equal(protectedProof, opaque, "unsettled active scope must never be trimmed");

    // Repeated physical >100% overflow within 1 hour of a successful tier-1 reclaim must NOT be blocked
    // by tier-0's exhaustion backoff; tier-1 should reclaim the next oldest <24h inactive scope immediately.
    clock += 5 * 60_000;
    store.change("recent-inactive-2", owner, db => {
      for (let i = 0; i < 45; i++) db.put("tools", `ri2-${i}`, "verified", recentProof);
    });
    clock += 5 * 60_000;
    store.change("current-ov-2", owner, db => {
      for (let i = 0; i < 25; i++) db.put("tools", `co2-${i}`, "verified", recentProof);
    });
    const secondDeadline = performance.now() + 4000;
    while (store.view("current-ov", owner, db => db.get("tools", "co-0")?.value?.value) !== null && performance.now() < secondDeadline) {
      await delay(20);
    }
    assert.equal(store.view("current-ov", owner, db => db.get("tools", "co-0")?.value?.value), null,
      "a second physical >100% overflow within 1 hour must immediately trigger tier-1 reclaim");
    assert.equal(store.view("current-ov-2", owner, db => db.get("tools", "co2-0")?.value?.value), recentProof.value,
      "the active write scope on the second overflow must stay untouched");
    assert.equal(store.view("protected-ov", owner, db => db.list("tools", ["verified"])[0]?.value?.value), opaque,
      "unsettled active scope must remain protected across repeated tier-1 passes");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectAntigravityContinuationStorage and migrateAntigravityContinuationStorage compact bloated auto_vacuum=2 DBs and count stale recoveries", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-compact-"));
  const config = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const owner = "owner", day = 86_400_000;
  let clock = 10 * day;
  const store = createAntigravityContinuationStore(config, { now: () => clock });
  const cont = createAntigravityContinuation(store, { now: () => clock });
  const proof = { fingerprint: "kept", issued: [{ id: "c" }], value: "c".repeat(6_000) };
  try {
    // Seed one stale tool_wait (at t=10d) and one fresh tool_wait (at t=17d) plus bloat.
    const t1 = cont.prepare("stale-conv", owner, { contents: [{ role: "user", parts: [{ text: "old" }] }] });
    t1.begin({ messages: [{ role: "user", content: "old" }] });
    t1.finish([{ id: "call_old", name: "read_file", args: { path: "a" } }]);
    t1.end();

    store.change("bloat", owner, db => {
      for (let i = 0; i < 40; i++) db.put("tools", `b-${i}`, "verified", proof);
    });

    clock = 17 * day;
    const t2 = cont.prepare("fresh-conv", owner, { contents: [{ role: "user", parts: [{ text: "new" }] }] });
    t2.begin({ messages: [{ role: "user", content: "new" }] });
    t2.finish([{ id: "call_new", name: "read_file", args: { path: "b" } }]);
    t2.end();
    store.close();

    // Delete the bloat rows directly without incremental_vacuum so freelist + WAL remain stranded.
    const file = path.join(path.dirname(accessSettingsPath(config)), "antigravity-continuation.sqlite");
    const raw = new DatabaseSync(file);
    try {
      raw.exec("DELETE FROM records WHERE id LIKE 'b-%';");
    } finally {
      raw.close();
    }

    const inspectAt = 18 * day;
    const inspected = inspectAntigravityContinuationStorage(config, { maxBytes: 120_000, now: () => inspectAt });
    assert.equal(inspected.exists, true);
    assert.equal(inspected.valid, true);
    assert.equal(inspected.autoVacuum, 2);
    assert.equal(inspected.needsVacuumMigration, false);
    assert.equal(inspected.overBudget, true);
    assert.equal(inspected.needsCompaction, true);
    assert.equal(inspected.staleRecoveryCount, 1);
    assert.ok(inspected.freelistBytes > 0);
    assert.ok(inspected.logicalBytes > 0);

    // Default compact: false keeps auto_vacuum=2 unchanged for backward compatibility.
    const unchanged = migrateAntigravityContinuationStorage(config, { compact: false, maxBytes: 120_000 });
    assert.equal(unchanged.status, "unchanged");
    assert.equal(unchanged.changed, false);

    // compact: true runs VACUUM + WAL truncate and shrinks well below budget.
    const compacted = migrateAntigravityContinuationStorage(config, { compact: true, maxBytes: 200_000 });
    assert.equal(compacted.status, "fixed_verified");
    assert.equal(compacted.changed, true);
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.overBudget, false);
    assert.ok(compacted.afterBytes < compacted.beforeBytes);

    const postInspect = inspectAntigravityContinuationStorage(config, { maxBytes: 200_000, now: () => inspectAt });
    assert.equal(postInspect.freelistPages, 0);
    assert.equal(postInspect.walBytes, 0);
    assert.equal(postInspect.staleRecoveryCount, 1);

    // Honest needs_review when physical bytes still exceed maxBytes after compaction.
    const stillOver = migrateAntigravityContinuationStorage(config, { compact: true, maxBytes: 8_000 });
    assert.equal(stillOver.status, "needs_review");
    assert.equal(stillOver.compacted, true);
    assert.equal(stillOver.overBudget, true);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

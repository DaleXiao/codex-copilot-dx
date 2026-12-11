import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { accessSettingsPath } from "../src/access-settings.mjs";
import { parseAntigravityJSON, antigravityToChat } from "../src/antigravity-chat-bridge.mjs";
import {
  createAntigravityContinuationStore,
  inspectAntigravityContinuationStorage,
  migrateAntigravityContinuationStorage,
} from "../src/antigravity-continuation-store.mjs";
import { CCDX_COMPACTION_PREFIX, CCDX_COMPACTION_V2_PREFIX, sealContextCompaction } from "../src/context-compaction-seal.mjs";
import { createAntigravityContinuation } from "../src/antigravity-continuation.mjs";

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

test("continuation store compresses large records with v2 seals while reading legacy v1 rows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cont-v2-"));
  const options = { env: { XDG_CONFIG_HOME: dir }, home: dir };
  const store = createAntigravityContinuationStore(options);
  let rawDb;
  try {
    const payload = { text: "repeated continuation proof data ".repeat(400) };
    store.change("scope-v2", "owner-1", db => db.put("tools", "rec-v2", "verified", payload));
    const file = path.join(path.dirname(accessSettingsPath(options)), "antigravity-continuation.sqlite");
    const key = fs.readFileSync(path.join(path.dirname(accessSettingsPath(options)), "antigravity-continuation.key"), "utf8");
    rawDb = new DatabaseSync(file);
    const row = rawDb.prepare("SELECT scope, body FROM records WHERE id = ?").get("rec-v2");
    assert.ok(row.body.startsWith(CCDX_COMPACTION_V2_PREFIX));
    assert.ok(row.body.length < JSON.stringify(payload).length * 0.25);

    // Inject a legacy uncompressed v1 row directly and verify store reads it seamlessly.
    const binding = JSON.stringify(["antigravity-continuation", row.scope, "tools", "rec-v1", "verified"]);
    const legacyBody = sealContextCompaction(JSON.stringify(payload), { key, scope: binding, compress: false });
    assert.ok(legacyBody.startsWith(CCDX_COMPACTION_PREFIX));
    rawDb.prepare("INSERT INTO records VALUES (?, 'tools', 'rec-v1', 'verified', ?)").run(row.scope, legacyBody);

    const readBack = store.view("scope-v2", "owner-1", db => ({
      v2: db.get("tools", "rec-v2")?.value,
      v1: db.get("tools", "rec-v1")?.value,
    }));
    assert.deepEqual(readBack.v2, payload);
    assert.deepEqual(readBack.v1, payload);
  } finally {
    rawDb?.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

    const migrated = migrateAntigravityContinuationStorage(options);
    assert.equal(migrated.status, "fixed_verified");
    assert.equal(migrated.changed, true);
    assert.equal(migrated.autoVacuum, 2);
    assert.ok(migrated.afterBytes < migrated.beforeBytes, `expected shrink: ${migrated.beforeBytes} -> ${migrated.afterBytes}`);

    const after = inspectAntigravityContinuationStorage(options);
    assert.equal(after.autoVacuum, 2);
    assert.equal(after.needsVacuumMigration, false);

    // Second migration is idempotent.
    const repeat = migrateAntigravityContinuationStorage(options);
    assert.equal(repeat.status, "unchanged");
    assert.equal(repeat.changed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

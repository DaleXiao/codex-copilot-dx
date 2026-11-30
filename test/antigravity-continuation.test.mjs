import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createAntigravityContinuationStore } from "../src/antigravity-continuation-store.mjs";
import { createAntigravityContinuation, antigravityHistoryDigests } from "../src/antigravity-continuation.mjs";
import { createAntigravityToolBatches } from "../src/antigravity-tool-batches.mjs";
import { antigravityToChat } from "../src/antigravity-chat-bridge.mjs";

const user = text => ({ role: "user", parts: [{ text }] });
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-continuation-"));
  const options = { home, env: {} }, stores = [];
  t.after(() => {
    for (const storage of stores) storage.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { options, open() {
    const storage = createAntigravityContinuationStore(options);
    stores.push(storage);
    return storage;
  } };
}

test("committed pre-dispatch state survives abrupt process exit and fences late output", t => {
  const { options, open } = fixture(t), owner = "fixture-owner", scope = "fixture-scope";
  const moduleUrl = new URL("../src/antigravity-continuation-store.mjs", import.meta.url).href;
  const engineUrl = new URL("../src/antigravity-continuation.mjs", import.meta.url).href;
  const request = { contents: [user("interrupted test message")] };
  const source = `
    import {createAntigravityContinuationStore} from ${JSON.stringify(moduleUrl)};
    import {createAntigravityContinuation} from ${JSON.stringify(engineUrl)};
    const journal = createAntigravityContinuationStore(${JSON.stringify(options)});
    const context = createAntigravityContinuation(journal).prepare(${JSON.stringify(scope)}, ${JSON.stringify(owner)}, ${JSON.stringify(request)});
    context.begin({messages: []});
    if (process.platform === "win32") process.exit(19);
    else process.kill(process.pid, "SIGKILL");
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], { cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: "utf8" });
  assert.ok(result.status === 19 || result.signal === "SIGKILL", result.stderr);
  const storage = open();
  const engine = createAntigravityContinuation(storage);
  const [interrupted] = engine.recoveryRows(owner);
  assert.equal(interrupted.state, "upstream");
  assert.deepEqual(engine.recoveryRows("other-owner"), []);
  assert.throws(() => engine.arm("other-owner", interrupted.id), { code: "ccdx_antigravity_continuation_recovery_expired" });
  assert.throws(() => engine.prepare(scope, owner, request), { code: "ccdx_antigravity_continuation_outcome_unknown" });
  engine.arm(owner, interrupted.id);
  assert.throws(() => engine.prepare(scope, owner, request), { code: "ccdx_antigravity_continuation_outcome_unknown" });
  const fresh = engine.prepare(scope, owner, { contents: [...request.contents, user("continue safely")] });
  assert.equal(fresh.request.toolConfig.functionCallingConfig.mode, "NONE");
  fresh.begin({ messages: [] });
  const peer = createAntigravityContinuation(storage);
  peer.arm(owner, fresh.id);
  assert.throws(() => fresh.finish([]), { code: "ccdx_antigravity_continuation_outcome_unknown" });
});

test("1.5.7 submitted and interrupted attempts retain authority after signature repartition", t => {
  const { open } = fixture(t), owner = "fixture-owner", scope = "fixture-scope";
  const storage = open(), engine = createAntigravityContinuation(storage);
  const model = (...parts) => ({ role: "model", parts });
  const contents = [user("initial"), model({ text: "previous answer", thoughtSignature: "old" }), user("follow up")];
  const fingerprint = antigravityHistoryDigests(contents, [contents.length]).get(contents.length);
  const id = storage.fingerprint("attempt", scope + "\0" + fingerprint);
  const record = { checkpoint: contents.length, fingerprint, at: Date.now() };
  storage.change(scope, owner, db => db.put("attempt", id, "complete", record));
  const repackaged = [user("initial"), model({ text: "previous " }), model({ text: "answer" }), model({ thought_signature: "moved" }), user("follow up")];
  assert.throws(() => engine.prepare(scope, owner, { contents: repackaged }), { code: "ccdx_antigravity_continuation_already_sent" });
  storage.change(scope, owner, db => db.put("attempt", id, "unknown", record));
  assert.throws(() => engine.prepare(scope, owner, { contents: repackaged }), { code: "ccdx_antigravity_continuation_outcome_unknown" });
  engine.arm(owner, id);
  const recovery = engine.prepare(scope, owner, { contents: [...repackaged, model({ text: "unconfirmed" }), user("continue safely")] });
  assert.equal(recovery.request.toolConfig.functionCallingConfig.mode, "NONE");
  assert.deepEqual(recovery.request.contents, [user("initial"), model({ text: "previous answer" }), user("follow up"), user("continue safely")]);
  recovery.begin({ messages: [] });
  recovery.finish([]);
  recovery.end();
  assert.throws(() => engine.prepare(scope, owner, { contents: repackaged }), { code: "ccdx_antigravity_continuation_already_sent" });
});

test("old signed output and tool receipts survive many turns and a reopened store", t => {
  const { options, open } = fixture(t), owner = "fixture-owner";
  let storage = open();
  let engine = createAntigravityContinuation(storage);
  const identity = storage.conversation(owner, "fixture-model", ["cascade:root", "session:app"]);
  const { scope } = identity;
  const contents = [], signed = { text: "verified first answer", thoughtSignature: "app-metadata" };
  for (let turn = 0; turn < 40; turn++) {
    contents.push(user("round " + turn));
    const context = engine.prepare(scope, owner, { contents }, turn === 0 ? identity.aliases : []);
    const returned = turn ? [{ role: "tool", tool_call_id: "call-" + (turn - 1), content: "{}" }] : [];
    if (turn) assert.equal(context.verifyTools(contents.at(-3).parts), true);
    context.begin({ messages: returned });
    const call = { id: "call-" + turn, name: "lookup", args: { turn } };
    context.finish([call], { value: "private-fixture-reasoning-" + turn, ids: [call.id] });
    context.end();
    contents.push({ role: "model", parts: [...(!turn ? [signed] : []), { functionCall: call }] },
      { role: "user", parts: [{ functionResponse: { name: call.name, id: call.id, response: {} } }] });
  }
  storage.close();
  storage = open();
  engine = createAntigravityContinuation(storage);
  assert.equal(storage.conversation(owner, "fixture-model", ["session:app"]).scope, scope);
  assert.notEqual(storage.conversation("other-owner", "fixture-model", ["session:app"]).scope, scope);
  const context = engine.prepare(scope, owner, { contents });
  assert.equal(context.verifyTools(contents[1].parts), true);
  assert.equal(context.verifyTools([{ functionCall: { ...contents[1].parts[1].functionCall, args: { turn: 123 } } }]), null);
  const chat = { messages: [{ role: "assistant", tool_calls: [{ id: "call-0" }] }] };
  assert.equal(context.attachReasoning(chat).messages[0].reasoning_opaque, "private-fixture-reasoning-0");
  assert.throws(() => context.begin({ messages: [{ role: "tool", tool_call_id: "call-0", content: "{}" }] }),
    { code: "ccdx_antigravity_continuation_already_sent" });
  const foreign = storage.conversation(owner, "another-model", ["session:app"]);
  const withoutSignature = { contents: [{ role: "model", parts: [{ functionCall: { id: "call-0", name: "lookup", args: { turn: 0 } } }] }, user("fixture")] };
  assert.throws(() => engine.prepare(foreign.scope, owner, withoutSignature, foreign.aliases)
    .begin({ messages: [{ role: "tool", tool_call_id: "call-0", content: "{}" }] }),
    { code: "ccdx_antigravity_continuation_tool_origin" });
  const files = fs.readdirSync(options.home, { recursive: true }).filter(file => /continuation.sqlite(?:-wal)?$/.test(file));
  assert.ok(files.length);
  for (const file of files) assert.equal(fs.readFileSync(path.join(options.home, file)).includes("private-fixture-reasoning-0"), false);
});

test("a completed serial batch can be restored after 26 batches, compaction, and reopen", t => {
  const { open } = fixture(t), owner = "fixture-owner", scope = "fixture-scope";
  let storage = open(), engine = createAntigravityContinuation(storage), batches = createAntigravityToolBatches(storage);
  const launch = {}, contents = [], idless = (call, result) => [
    { role: "model", parts: [{ functionCall: { name: call.name, args: call.args } }] },
    { role: "user", parts: [{ functionResponse: { name: call.name, response: { result } } }] },
  ];
  const convert = (context, batch) => antigravityToChat(batch.request, {
    model: "fixture-chat", verifyGatewayTools: parts => context.verifyTools(parts, batch.verifies?.(parts)),
  }).chat;
  for (let turn = 0; turn < 26; turn++) {
    contents.push(user("round " + turn));
    const root = engine.prepare(scope, owner, { contents });
    const calls = ["a","b"].map((suffix, index) => ({ id: `call-${turn}-${suffix}`, name: "lookup", args: { turn, index } }));
    root.begin({ messages: [] });
    root.finish(calls, { value: `opaque-${turn}`, ids: calls.map(call => call.id) },
      (db, id) => batches.stage(launch, scope, root.anchor, calls, undefined, { records:db, id }));
    root.end();
    contents.push(...idless(calls[0], "first-" + turn));
    const step = engine.prepare(scope, owner, { contents }), next = batches.resume(launch, scope, step.request, owner);
    assert.equal(next.call.id, calls[1].id);
    next.claim();
    contents.push(...idless(calls[1], "second-" + turn));
    const continuation = engine.prepare(scope, owner, { contents }), batch = batches.resume(launch, scope, continuation.request, owner);
    const chat = convert(continuation, batch);
    continuation.begin(chat, batch.claim);
    continuation.finish([]);
    continuation.end();
    contents.push({ role:"model", parts:[{ text: "answer " + turn }] });
  }
  storage.close();
  storage = open();
  engine = createAntigravityContinuation(storage);
  batches = createAntigravityToolBatches(storage);
  const compacted = { contents: [user("summary"), ...contents.slice(1,5), user("use the first tool results")] };
  const context = engine.prepare(scope, owner, compacted);
  const batch = batches.resume({}, scope, context.request, owner);
  const chat = context.attachReasoning(convert(context, batch));
  assert.deepEqual(chat.messages.filter(part=>part.role==="tool").map(part=>part.tool_call_id),["call-0-a","call-0-b"]);
  assert.equal(chat.messages.find(part=>part.tool_calls).reasoning_opaque,"opaque-0");
  compacted.contents[4] = structuredClone(compacted.contents[4]);
  compacted.contents[4].parts[0].functionResponse.response.result = "changed";
  const changed = engine.prepare(scope, owner, compacted);
  assert.throws(() => convert(changed,batches.resume({},scope,changed.request,owner)),
    { code:"ccdx_antigravity_continuation_tool_origin" });
});

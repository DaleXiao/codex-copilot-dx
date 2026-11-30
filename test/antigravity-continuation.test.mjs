import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createAntigravityContinuationStore } from "../src/antigravity-continuation-store.mjs";
import { createAntigravityContinuation, antigravityTextProof } from "../src/antigravity-continuation.mjs";

const user = text => ({ role: "user", parts: [{ text }] });
const emptyProof = () => antigravityTextProof().finish();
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
  assert.throws(() => fresh.finish(emptyProof(), [], undefined), { code: "ccdx_antigravity_continuation_outcome_unknown" });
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
    if (turn) assert.equal(context.prove(contents.at(-3).parts).tools, true);
    context.begin({ messages: returned });
    const call = { id: "call-" + turn, name: "lookup", args: { turn } };
    const text = antigravityTextProof();
    if (!turn) text.add(signed);
    context.finish(text.finish(), [call], { value: "private-fixture-reasoning-" + turn, ids: [call.id] });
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
  assert.equal(context.prove(contents[1].parts).textVerified, true);
  assert.equal(context.prove(contents[1].parts).tools, true);
  assert.equal(context.prove([{ ...signed, text: "different answer" }]).textVerified, false);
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

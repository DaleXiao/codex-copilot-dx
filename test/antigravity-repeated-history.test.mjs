import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAntigravityContinuationStore } from "../src/antigravity-continuation-store.mjs";
import { createAntigravityContinuation } from "../src/antigravity-continuation.mjs";
import { createAntigravityToolBatches } from "../src/antigravity-tool-batches.mjs";
import { antigravityToChat } from "../src/antigravity-chat-bridge.mjs";

const user = text => ({ role: "user", parts: [{ text }] });
const owner = "owner", scope = "scope";
const statusCall = id => ({ id, name: "manage_task", args: { Action: "status", TaskId: "fixture-task" } });
const append = (contents, call, result) => contents.push(
  { role: "model", parts: [{ functionCall: { name: call.name, args: structuredClone(call.args) } }] },
  { role: "user", parts: [{ functionResponse: { name: call.name, response: { result } } }] },
);
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-repeated-history-"));
  const stores = [];
  const open = () => {
    const store = createAntigravityContinuationStore({ home, env: {} }); stores.push(store);
    return { store, engine: createAntigravityContinuation(store), batches: createAntigravityToolBatches(store), launch: {} };
  };
  t.after(() => { for (const store of stores) store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { ...open(), reopen: open, contents: [user("check task progress")] };
}
function prepare(f, contents = f.contents) {
  const context = f.engine.prepare(scope, owner, { contents });
  const batch = f.batches.resume(f.launch, scope, context.request, owner);
  const chat = () => antigravityToChat(batch.request, {
    model: "fixture", verifyGatewayTools: parts => context.verifyTools(parts, batch.verifies?.(parts)),
  }).chat;
  return { context, batch, chat };
}
function issue(f, call) {
  const { context, batch, chat } = prepare(f);
  context.begin(chat(), batch.claim, { atDispatch: true });
  context.finish([call]); context.end();
}
function repeat(f) {
  issue(f, statusCall("call-first")); append(f.contents, statusCall("call-first"), "running");
  issue(f, statusCall("call-second")); append(f.contents, statusCall("call-second"), "completed");
}
const ids = chat => chat.messages.flatMap(message => message.tool_calls?.map(call => call.id) || []);

test("repeated idless task-status calls retain distinct issued IDs across restart", t => {
  const f = fixture(t); repeat(f);
  const { context, batch, chat } = prepare(f);
  assert.deepEqual(ids(chat()), ["call-first", "call-second"]);
  context.begin(chat(), batch.claim, { atDispatch: true }); context.finish([]); context.end();
  f.contents.push({ role: "model", parts: [{ text: "finished" }] }, user("confirm progress"));
  Object.assign(f, f.reopen());
  assert.deepEqual(ids(prepare(f).chat()), ["call-first", "call-second"]);
});

test("repeated idless calls still match original positions after serial batches are collapsed", t => {
  const f = fixture(t);
  const root = f.engine.prepare(scope, owner, { contents: f.contents });
  const calls = [0, 1, 2].map(n => ({ id: "setup-" + n, name: "read_file", args: { Path: "fixture-" + n } }));
  root.begin({ messages: [] });
  root.finish(calls, undefined, (db, id) => f.batches.stage(f.launch, scope, root.anchor, calls, undefined, { records: db, id }));
  root.end();
  for (let n = 0; n < calls.length; n++) {
    append(f.contents, calls[n], "read-" + n);
    if (n + 1 < calls.length) {
      const { batch } = prepare(f); assert.equal(batch.call.id, calls[n + 1].id); batch.claim();
    }
  }
  repeat(f);
  const { batch, chat } = prepare(f);
  assert.ok(batch.request.contents.length < f.contents.length);
  assert.deepEqual(ids(chat()), ["setup-0", "setup-1", "setup-2", "call-first", "call-second"]);
});

test("ambiguous payloads require the recorded prefix and position, not just matching arguments", t => {
  const f = fixture(t); repeat(f);
  const cases = [
    contents => { contents[0].parts[0].text = "different original task"; },
    contents => { contents[1].parts[0].functionCall.args.TaskId = "different-task"; },
    contents => { contents[1].parts[0].functionCall.id = "unissued-id"; },
    contents => { contents.splice(1, 0, user("inserted before tool")); },
  ];
  for (const change of cases) {
    const contents = structuredClone(f.contents); change(contents);
    assert.throws(() => prepare(f, contents).chat(), { code: "ccdx_antigravity_continuation_tool_origin" });
  }
  const { context } = prepare(f);
  assert.equal(context.verifyTools(structuredClone(context.request.contents[1].parts)), null);
});

test("retired tool evidence cannot be restored by a matching historical prefix", t => {
  const f = fixture(t); repeat(f);
  f.store.change(scope, owner, db => {
    for (const proof of db.list("tools")) db.put("tools", proof.id, "abandoned", proof.value);
  });
  assert.throws(() => prepare(f).chat(), { code: "ccdx_antigravity_continuation_tool_origin" });
});

test("the Message 118 failure stays fixed after 58 completed tool turns", t => {
  const f = fixture(t);
  for (let n = 0; n < 58; n++) {
    const call = { id: "history-" + n, name: "read_file", args: { Path: "file-" + n } };
    issue(f, call); append(f.contents, call, "verified-" + n);
  }
  repeat(f);
  const { context, batch, chat } = prepare(f);
  assert.equal(context.request.contents[117].parts[0].functionCall.name, "manage_task");
  const converted = chat();
  assert.deepEqual(ids(converted).slice(-2), ["call-first", "call-second"]);
  context.begin(converted, batch.claim, { atDispatch: true }); context.finish([]); context.end();
});

test("idless history opens the two matching attempts without reading all completed turns", t => {
  const f = fixture(t); repeat(f);
  const { context, batch, chat } = prepare(f);
  context.begin(chat(), batch.claim, { atDispatch: true }); context.finish([]); context.end();
  f.contents.push({ role: "model", parts: [{ text: "finished" }] }, user("confirm progress"));
  const attemptReads = [];
  f.engine = createAntigravityContinuation({ ...f.store,
    view(scope, owner, inspect) {
      return f.store.view(scope, owner, db => inspect({ ...db,
        list(kind, states) {
          assert.ok(kind !== "attempt" || !states?.includes("complete"), "completed attempts must use indexed reads");
          return db.list(kind, states);
        },
        get(kind, id) {
          const record = db.get(kind, id);
          if (kind === "attempt") attemptReads.push(record?.value?.ids);
          return record;
        },
      }));
    },
  });
  assert.deepEqual(ids(prepare(f).chat()), ["call-first", "call-second"]);
  assert.deepEqual(attemptReads, [["call-first"], ["call-second"]]);
});

test("restored historical tool IDs still reject changes to an already submitted result", t => {
  const f = fixture(t); repeat(f);
  const changed = structuredClone(f.contents);
  changed[2].parts[0].functionResponse.response.result = "forged result";
  const { context, batch, chat } = prepare(f, changed);
  assert.throws(() => context.begin(chat(), batch.claim, { atDispatch: true }), error => [
    "ccdx_antigravity_continuation_tool_result_conflict", "ccdx_antigravity_continuation_tool_origin",
    "ccdx_antigravity_continuation_history_unverified",
  ].includes(error.code));
});

test("an anchored historical tool result requires its original submitted receipt", t => {
  const f = fixture(t); repeat(f);
  const completed = prepare(f);
  completed.context.begin(completed.chat(), completed.batch.claim, { atDispatch: true });
  completed.context.finish([]); completed.context.end();
  f.contents.push({ role: "model", parts: [{ text: "finished" }] }, user("confirm progress"));
  f.store.change(scope, owner, db => db.remove("submitted", f.store.fingerprint("submitted-call", "call-second")));
  const changed = structuredClone(f.contents);
  changed[4].parts[0].functionResponse.response.result = "unverified historical result";
  const { context, batch, chat } = prepare(f, changed);
  const converted = chat();
  assert.deepEqual(ids(converted), ["call-first", "call-second"]);
  assert.throws(() => context.begin(converted, batch.claim, { atDispatch: true }), {
    code: "ccdx_antigravity_continuation_tool_receipt_missing",
  });
});

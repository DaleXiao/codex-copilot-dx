import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { accessSettingsPath } from "../src/access-settings.mjs";
import {
  createAntigravityContinuationStore,
  inspectAntigravityContinuationStorage,
  migrateAntigravityContinuationStorage,
} from "../src/antigravity-continuation-store.mjs";
import {
  DEFAULT_ANTIGRAVITY_ZERO_DELIVERY_RETRIES,
  createAntigravityContinuation,
  antigravityHistoryDigests,
  parseAntigravityZeroDeliveryRetries,
  prepareAntigravityCopilotHistory,
} from "../src/antigravity-continuation.mjs";
import {
  createHistoryDigestTape,
  historyDigestTape,
  historyDigests,
  recoveryHistoryItem,
} from "../src/antigravity-continuation-digest.mjs";
import { canonicalAntigravityJSON } from "../src/antigravity-history.mjs";
import { createAntigravityToolBatches } from "../src/antigravity-tool-batches.mjs";
import { antigravityToChat } from "../src/antigravity-chat-bridge.mjs";

const user = text => ({ role: "user", parts: [{ text }] });
const modelText = text => ({ role: "model", parts: [{ text }] });
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-continuation-"));
  const options = { home, env: {} }, stores = [];
  t.after(() => {
    for (const storage of stores) storage.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { options, open(extra) {
    const storage = createAntigravityContinuationStore(options, extra);
    stores.push(storage);
    return storage;
  } };
}

test("pre-header recovery permits only one proven undispatched retry and reports a terminal conflict otherwise", t => {
  const { open } = fixture(t), owner = "owner", scope = "scope";
  const engine = createAntigravityContinuation(open());
  const request = { contents: [user("fixture")] };
  const first = engine.prepare(scope,owner,request,[],true,"dispatch-key");
  first.begin({messages:[]});
  first.end({ preHeaderFailure: "timeout" });
  assert.throws(
    ()=>engine.prepare(scope,owner,request,[],true,"changed-key"),
    { statusCode: 409, code: "ccdx_antigravity_continuation_header_timeout", noRetry: true, origin: "transport", message: /timed out before the source responded/ },
  );
  const retry=engine.prepare(scope,owner,request,[],true,"dispatch-key");
  retry.begin({messages:[]});
  retry.end({ preHeaderFailure: "disconnected" });
  assert.throws(
    ()=>engine.prepare(scope,owner,request,[],true,"dispatch-key"),
    { statusCode: 409, code: "ccdx_antigravity_continuation_header_timeout", noRetry: true, origin: "transport", message: /connection to the source dropped before response headers arrived/ },
  );
});

test("in-flight turns do not hide an older actionable recovery", t => {
  const { open } = fixture(t), owner = "owner";
  const engine = createAntigravityContinuation(open());
  const request = { contents: [user("fixture")] };
  const interrupted = engine.prepare("older",owner,request,[],true,"older-key");
  interrupted.begin({messages:[]},undefined,{atDispatch:true});
  interrupted.end();
  const active = Array.from({length:20},(_,index)=>{
    const turn=engine.prepare("active-"+index,owner,request,[],true,"key-"+index);
    turn.begin({messages:[]},undefined,{atDispatch:true});
    return turn;
  });
  assert.deepEqual(engine.recoveryRows(owner).map(row=>row.id),[interrupted.id]);
  active.forEach(turn=>turn.end());
  assert.equal(engine.recoveryRows(owner).length,20);
});

test("owner migration preserves the original scope and rejects mixed or already transferred ownership", t => {
  const { open } = fixture(t), store = open(), model = "fixture";
  const seed = (owner, id) => {
    const identity = store.conversation(owner, model, [id]);
    store.change(identity.scope, owner, db => {
      db.put("submitted", "receipt", "sent", { digest: id });
      db.bindAliases(identity.aliases);
    });
    return identity.scope;
  };
  const prior = seed("credential", "session:legacy");
  const current = seed("account", "session:current");
  const conflict = { code: "ccdx_antigravity_continuation_conversation_conflict" };
  assert.throws(() => store.conversation("account", model, ["session:legacy", "session:current"], "credential"), conflict);
  assert.equal(store.conversation("account", model, ["session:current"]).scope, current);
  assert.equal(store.conversation("account", model, ["session:legacy"], "credential").scope, prior);
  assert.equal(store.conversation("account", model, ["session:legacy"]).scope, prior);
  assert.equal(store.view(prior,"account",db=>db.get("submitted","receipt")).value.digest,"session:legacy");
  assert.throws(() => store.conversation("other-account", model, ["session:legacy"], "credential"), conflict);
});

test("a shared Copilot conversation has one new scope and rejects conflicting legacy aliases", t => {
  const store = fixture(t).open(), owner = "owner", channel = "github-copilot";
  const ids = ["session:fixture"], carbon = "carbon", hydrogen = "hydrogen";
  assert.equal(store.conversation(owner, carbon, ids, undefined, { channel }).scope,
    store.conversation(owner, hydrogen, ids, undefined, { channel }).scope);
  const save = (model, options) => {
    const value = store.conversation(owner, model, ids, undefined, options);
    store.change(value.scope, owner, db => db.bindAliases(value.aliases, { createScope: true }));
  };
  save(carbon);
  save(hydrogen);
  const conflict = { code: "ccdx_antigravity_continuation_conversation_conflict" };
  assert.throws(() => store.conversation(owner, "other-model", ids, undefined, { channel, legacyModels: [carbon, hydrogen] }), conflict);
  save(carbon, { channel });
  assert.throws(() => store.conversation(owner, hydrogen, ids, undefined, { channel }), conflict);
});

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
  assert.throws(() => engine.prepare(scope, owner, request), /Send a new message/);
  const fresh = engine.prepare(scope, owner, { contents: [...request.contents, user("continue safely")] }, [], true);
  const concurrent = engine.prepare(scope, owner, { contents: [...request.contents, user("a competing continuation")] }, [], true);
  assert.equal(fresh.recovering.toolMayHaveRun, false);
  assert.equal(fresh.request.toolConfig, undefined);
  fresh.begin({ messages: [] });
  assert.throws(() => concurrent.begin({ messages: [] }), { code: "ccdx_antigravity_continuation_outcome_unknown" });
  const peer = createAntigravityContinuation(storage);
  assert.deepEqual(peer.recoveryRows(owner), []);
  assert.throws(() => peer.arm(owner, fresh.id), /still running/);
  assert.throws(() => peer.prepare(scope, owner, { contents: [...request.contents, user("new input during stream")] }, [], true), /still running/);
  fresh.finish([]);
  fresh.end();
  assert.throws(() => engine.prepare(scope, owner, request), { code: "ccdx_antigravity_continuation_already_sent" });
});

test("an interrupted legacy recovery requires confirmation before another dispatch", t => {
  const { open } = fixture(t), owner = "legacy-owner", scope = "verified-bound-scope";
  const engine = createAntigravityContinuation(open()), args = { legacyRecovery: true };
  const contents = [user("old user text"), { role: "model", parts: [{ functionCall: { id: "old-call", name: "read_file", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "old-call", name: "read_file", response: { ok: true } } }] },
    modelText("old visible response"), user("continue in this conversation")];
  const prepare = history => engine.prepare(scope, owner, { contents: history }, [], true, undefined, args);
  const first = prepare(contents);
  assert.equal(first.request.toolConfig.functionCallingConfig.mode, "NONE");
  first.begin(antigravityToChat(first.request, { model: "fixture" }).chat, undefined, { atDispatch: true });
  first.end();
  assert.throws(() => prepare([...contents, user("App retry after the interrupted stream")]),
    { code: "ccdx_antigravity_continuation_legacy_recovery_pending" });
  const normal = engine.prepare("unrelated-scope", owner, { contents: [user("unrelated input")] });
  normal.begin({ messages: [] });normal.end();
  assert.throws(() => engine.arm(owner, normal.id, { legacyOnly: true }),
    { code: "ccdx_antigravity_continuation_recovery_expired" });
  assert.equal(engine.recoveryRows(owner, { legacyOnly: true }).length, 1);
  const [interrupted] = engine.recoveryRows(owner, { legacyOnly: true });
  assert.equal(interrupted.id, first.id);
  engine.arm(owner, interrupted.id, { legacyOnly: true });
  const pendingReply = modelText("unconfirmed reply from the interrupted request");
  const recoveryInput = [user("explicit recovery after confirmation"), user("context appended by the App")];
  const history = [...contents, pendingReply, ...recoveryInput];
  const resumed = prepare(history);
  assert.deepEqual(resumed.request.contents.slice(-2), recoveryInput);
  assert.ok(!resumed.request.contents.some(item => item.parts[0]?.text === pendingReply.parts[0].text));
  assert.equal(resumed.request.toolConfig.functionCallingConfig.mode, "NONE");
  const { chat } = antigravityToChat(resumed.request, { model: "fixture" });
  assert.deepEqual(chat.messages.slice(-2).map(item => item.content), recoveryInput.map(item => item.parts[0].text));
  resumed.begin(chat, undefined, { atDispatch: true });
  resumed.finish([]);resumed.end();
  assert.throws(() => prepare(history), { code: "ccdx_antigravity_continuation_already_sent" });
  const next = prepare([...history, modelText("confirmed"), user("use a new tool")]);
  assert.deepEqual(next.request.contents.slice(-4, -2), recoveryInput);
  assert.ok(!next.request.contents.some(item => item.parts[0]?.text === pendingReply.parts[0].text));
  assert.equal(next.request.toolConfig, undefined);
});

test("recovery keeps the latest framed App turn with its attached context", t => {
  const { open } = fixture(t), owner = "owner", scope = "scope";
  const engine = createAntigravityContinuation(open());
  const initial = [user("confirmed question"), modelText("confirmed answer"), user("interrupted request")];
  const prepare = contents => engine.prepare(scope, owner, { contents }, [], true);
  const earlier = prepare(initial);
  earlier.begin({ messages: [] });
  earlier.end();
  engine.arm(owner, earlier.id);
  const authored = model => user(`<USER_REQUEST>\nRepeated question\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nApp metadata\n</ADDITIONAL_METADATA>\n\n<USER_SETTINGS_CHANGE>\n${model}\n</USER_SETTINGS_CHANGE>`);
  const old = [authored("Select Argon Low"), user("<SYSTEM_MESSAGE>Context for the old attempt</SYSTEM_MESSAGE>")];
  const current = [authored("Select Carbon High"), user("<SYSTEM_MESSAGE>Context for the latest request</SYSTEM_MESSAGE>")];
  const history = [...initial, modelText("unfinished reply"), ...old, ...current];
  const resumed = prepare(history);
  assert.deepEqual(resumed.request.contents, [...initial, ...current]);
  assert.equal(resumed.recovering.toolMayHaveRun, false);
  assert.equal(resumed.request.toolConfig, undefined);
  resumed.begin(antigravityToChat(resumed.request, { model: "fixture" }).chat);
  resumed.finish([]);
  resumed.end();
  assert.throws(() => prepare(history), { code: "ccdx_antigravity_continuation_already_sent" });
  const next = [modelText("confirmed reply"), user("next user turn")];
  assert.deepEqual(prepare([...history, ...next]).request.contents, [...initial, ...current, ...next]);
});

test("an interrupted turn resumes only from a new supported message and an exact checkpoint", t => {
  const { open } = fixture(t), owner = "owner", scope = "scope";
  const engine = createAntigravityContinuation(open());
  const initial = user("initial");
  const previous = engine.prepare(scope, owner, { contents: [initial] });
  previous.begin({ messages: [] });
  previous.end();
  assert.throws(() => engine.prepare(scope, owner, { contents: [initial] }, [], true), /Send a new message/);
  assert.throws(() => engine.prepare(scope, owner, { contents: [user("unmatched history"), user("continue")] }, [], true),
    { code: "ccdx_antigravity_continuation_history_unverified" });
  const toolResult = { role: "user", parts: [{ functionResponse: { name: "unknown", response: {} } }] };
  assert.throws(() => engine.prepare(scope, owner, { contents: [initial, toolResult] }, [], true),
    { code: "ccdx_antigravity_continuation_outcome_unknown" });
  const image = { role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "Zg==" } }] };
  const context = engine.prepare(scope, owner, { contents: [initial,
    { role: "model", parts: [{ text: "unfinished reply", thoughtSignature: "metadata" }] }, image] }, [], true);
  assert.deepEqual(context.request.contents, [initial, image]);
  assert.equal(context.recovering.toolMayHaveRun, false);
  assert.equal(context.request.toolConfig, undefined);
  const { chat } = antigravityToChat(context.request, { model: "fixture-chat" });
  assert.equal(chat.messages.at(-1).content[0].type, "image_url");
  context.begin(chat);
  context.finish([]);
  context.end();
  assert.deepEqual(engine.recoveryRows(owner), []);
});

test("an undelivered reply resumes after reopening with regrouped settled receipts", t => {
  const { open } = fixture(t), owner = "owner", scope = "scope";
  const tools = [{ functionDeclarations: [{ name: "read_file" }] }];
  const prepare = (engine, contents) => engine.prepare(scope, owner, { contents, tools }, [], true, undefined, { codeAssist: true });
  const send = (attempt, requestId) => attempt.begin(antigravityToChat(attempt.restoreSettledHistory(attempt.request), {
    model: "fixture-chat", verifyTools: parts => attempt.verifyTools(parts),
  }).chat, undefined, { requestId });
  const engine = createAntigravityContinuation(open());
  const initial = user("find two files");
  const first = prepare(engine, [initial]);
  const calls = ["a", "b"].map(id => ({ id: "file-" + id, name: "read_file", args: { path: id } }));
  const replies = calls.map(call => ({ id: call.id, name: call.name, response: { contents: call.args.path } }));
  const message = (role, key, values) => ({ role, parts: values.map(value => ({ [key]: value })) });
  send(first, "first");first.finish(calls);
  const lost = prepare(engine, [initial, message("model", "functionCall", calls), message("user", "functionResponse", replies)]);
  send(lost, "original");lost.deliveryLost();lost.end();
  const reopened = createAntigravityContinuation(open());
  reopened.arm(owner, lost.id);
  const fresh = user("<USER_REQUEST>Continue</USER_REQUEST><ADDITIONAL_METADATA>New turn</ADDITIONAL_METADATA>");
  const split = [initial, ...calls.flatMap((call, i) => [message("model", "functionCall", [call]),
    message("user", "functionResponse", [replies[i]])]), fresh];
  const edited = structuredClone(split);
  edited[2].parts[0].functionResponse.response.contents = "changed";
  assert.throws(() => prepare(reopened, edited), { code: "ccdx_antigravity_continuation_history_unverified" });
  const withoutIds = values => values.map(({ id, ...value }) => value);
  const idless = [initial, message("model", "functionCall", withoutIds(calls)),
    message("user", "functionResponse", withoutIds(replies)), fresh];
  const resumedIdless = prepare(reopened, idless);
  assert.equal(resumedIdless.recovering.id, lost.id);
  assert.equal(resumedIdless.recovering.normalTools, true);
  assert.deepEqual(resumedIdless.request.tools, tools);
  assert.equal(resumedIdless.request.toolConfig, undefined);
  const resumed = prepare(reopened, split);
  assert.equal(resumed.recovering.id, lost.id);
  assert.equal(resumed.recovering.normalTools, true);
  assert.deepEqual(resumed.request.tools, tools);
  assert.equal(resumed.request.toolConfig, undefined);
  assert.equal(resumed.request.contents.at(-1), fresh);
  // An unframed user tail without an authored App turn must stay text-only even after verified regrouping.
  const unframedSplit = [...split.slice(0, -1), user("Continue without App framing")];
  const unframedResumed = prepare(reopened, unframedSplit);
  assert.equal(unframedResumed.recovering.normalTools, false);
  assert.deepEqual(unframedResumed.request.tools, []);
  assert.equal(unframedResumed.request.toolConfig.functionCallingConfig.mode, "NONE");
  send(resumed, "resumed");resumed.finish([]);
  assert.throws(() => prepare(reopened, split), { code: "ccdx_antigravity_continuation_already_sent" });
});

test("explicit recovery uses the confirmed checkpoint before changed settled tool results", t => {
  const { open } = fixture(t), owner = "owner", scope = "scope";
  const store = open(), engine = createAntigravityContinuation(store);
  const prepare = contents => engine.prepare(scope, owner, { contents, tools: [{ functionDeclarations: [{ name: "read_file" }] }] },
    [], true, undefined, { codeAssist: true });
  const convert = attempt => antigravityToChat(attempt.restoreSettledHistory(attempt.request), {
    model: "fixture-chat", verifyTools: parts => attempt.verifyTools(parts),
  }).chat;
  const prefix = [user("confirmed context"), modelText("previous reply"), user("read files")];
  const calls = ["a", "b"].map(id => ({ id: "file-" + id, name: "read_file", args: { path: id } }));
  const toolTurn = { role: "model", parts: calls.map(functionCall => ({ functionCall })) };
  const results = { role: "user", parts: calls.map(call => ({ functionResponse: {
    id: call.id, name: call.name, response: { content: call.args.path },
  } })) };
  const first = prepare(prefix);
  first.begin(convert(first));first.finish(calls);
  const lost = prepare([...prefix, toolTurn, results]);
  lost.begin(convert(lost), undefined, { requestId: "lost-request" });lost.deliveryLost();lost.end();
  const committedReceipts = store.view(scope, owner, db => db.list("submitted"));
  assert.equal(committedReceipts.length, 2);

  const changedResults = structuredClone(results);
  changedResults.parts[0].functionResponse.response.content = "changed on reopen";
  const authored = text => user(`<USER_REQUEST>${text}</USER_REQUEST><ADDITIONAL_METADATA>App turn</ADDITIONAL_METADATA>`);
  const fresh = authored("Continue from what is confirmed");
  const reopened = [...prefix, toolTurn, changedResults, authored("Earlier retry"), fresh];
  const unverified = { code: "ccdx_antigravity_continuation_history_unverified" };
  assert.throws(() => prepare(reopened), unverified);
  engine.arm(owner, lost.id);
  const changedCall = structuredClone(reopened);
  changedCall[3].parts[0].functionCall.args.path = "changed";
  assert.throws(() => prepare(changedCall), unverified);

  const resumed = prepare(reopened);
  assert.deepEqual(resumed.request.contents, [...prefix, fresh]);
  assert.equal(resumed.request.toolConfig.functionCallingConfig.mode, "NONE");
  assert.equal(resumed.recovering.toolMayHaveRun, true);
  const chat = convert(resumed);
  assert.ok(chat.messages.every(message => message.role !== "tool" && !message.tool_calls));
  const [receipt] = committedReceipts;
  store.change(scope, owner, db => db.put("submitted", receipt.id, "abandoned", receipt.value));
  assert.throws(() => resumed.begin(chat), /conversation changed/);
  store.change(scope, owner, db => db.put("submitted", receipt.id, receipt.state, receipt.value));
  resumed.begin(chat);resumed.finish([]);
  assert.deepEqual(store.view(scope, owner, db => db.list("submitted")), committedReceipts);
  assert.throws(() => prepare(reopened), { code: "ccdx_antigravity_continuation_already_sent" });
  const next = prepare([...reopened, modelText("recovered"), authored("Check current state")]);
  assert.deepEqual(next.request.contents.slice(0, prefix.length + 1), [...prefix, fresh]);
  assert.ok(next.request.tools.length);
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
  storage.change(scope, owner, db => db.put("attempt", id, "sent", record));
  const recovery = engine.prepare(scope, owner, { contents: [...repackaged, model({ text: "unconfirmed" }), user("continue safely")] }, [], true);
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

test("an older recovery with changed App settings can resume from its confirmed cut", t => {
  const { open } = fixture(t), owner = "owner", scope = "scope";
  const engine = createAntigravityContinuation(open());
  const prepare = (contents, codeAssist = true) => engine.prepare(scope, owner, { contents }, [], true, null,
    { legacyRecovery: true, codeAssist });
  const interrupted = contents => {
    const request = prepare(contents, false);
    request.begin(antigravityToChat(request.request, { model: "fixture" }).chat, undefined, { atDispatch: true });
    request.end();
    return request.id;
  };
  const framed = (message, metadata, notice = "") => user(
    `<USER_REQUEST>${message}</USER_REQUEST>\n<ADDITIONAL_METADATA>${metadata}</ADDITIONAL_METADATA>${notice}`);
  const initial = [user("initial request"),
    { role: "model", parts: [{ functionCall: { id: "legacy", name: "lookup", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "legacy", name: "lookup", response: { data: "old" } } }] },
    { role: "model", parts: [{ text: "confirmed answer" }] }, user("first recovery anchor")];
  const first = interrupted(initial);
  engine.arm(owner, first, { legacyOnly: true });
  const hint = user("Retry the first recovery.");
  const previous = framed("prior recovery", "16:30", "\n<USER_SETTINGS_CHANGE>previous notice</USER_SETTINGS_CHANGE>");
  const second = interrupted([...initial, hint, previous]);
  const refreshed = [...initial, hint, framed("prior recovery", "16:30")];
  const replay = [...refreshed, user("Retry the previous recovery.")];
  const incoming = [...replay, framed("a new real message", "16:41"), user("new user context")];

  assert.throws(() => prepare(incoming), { code: "ccdx_antigravity_continuation_legacy_recovery_pending" });
  engine.arm(owner, second, { legacyOnly: true });
  assert.throws(() => prepare(replay), { code: "ccdx_antigravity_continuation_outcome_unknown" });
  const changedPrefix = [...incoming];
  changedPrefix[initial.length] = user("unverified old context");
  assert.throws(() => prepare(changedPrefix), { code: "ccdx_antigravity_continuation_history_unverified" });

  const resumed = prepare(incoming);
  const { chat } = antigravityToChat(resumed.request, { model: "fixture" });
  assert.equal(chat.tools, undefined);
  assert.deepEqual(chat.messages.map(message => message.content), [
    "initial request", "confirmed answer", "first recovery anchor", incoming.at(-2).parts[0].text, "new user context",
  ]);
  resumed.begin(chat, undefined, { atDispatch: true });
  resumed.finish([]);
  resumed.end();
  assert.throws(() => prepare(incoming), { code: "ccdx_antigravity_continuation_already_sent" });
  assert.throws(() => prepare([...incoming, user("Retry.")]), { code: "ccdx_antigravity_continuation_already_sent" });
});

test("Code Assist recovery does not carry earlier failed recovery inputs into a fresh turn", t => {
  const { open } = fixture(t), owner = "owner", scope = "scope";
  const engine = createAntigravityContinuation(open());
  const prepare = (contents, codeAssist = true) => engine.prepare(scope, owner, { contents }, [], true, null,
    { legacyRecovery: true, codeAssist });
  const dispatch = (turn, complete = false) => {
    turn.begin(antigravityToChat(turn.request, { model: "fixture" }).chat, undefined, { atDispatch: true });
    if (complete) turn.finish([]);
    turn.end();
  };
  const authored = (text, time) => user(`<USER_REQUEST>${text}</USER_REQUEST><ADDITIONAL_METADATA>${time}</ADDITIONAL_METADATA>`);
  const oldTool = { functionCall: { id: "legacy", name: "lookup", args: {} } };
  const oldResult = { functionResponse: { id: "legacy", name: "lookup", response: { result: "old" } } };
  const firstInput = [user("Earlier question"), { role: "model", parts: [oldTool] },
    { role: "user", parts: [oldResult] }, modelText("Confirmed answer"),
    authored("First recovery", "16:10")];
  const first = prepare(firstInput, false);
  dispatch(first);
  engine.arm(owner, first.id, { legacyOnly: true });

  const secondInput = [...firstInput, modelText("Partial reply"), authored("Second recovery", "16:20"), user("App context")];
  const second = prepare(secondInput, false);
  dispatch(second);
  engine.arm(owner, second.id, { legacyOnly: true });

  const stale = authored("Rejected before dispatch", "16:25");
  const thirdInput = [...secondInput, user("App retry"), stale, authored("Third recovery", "16:30")];
  const third = prepare(thirdInput, false);
  dispatch(third);
  const fresh = authored("Continue from confirmed progress", "16:40"), attached = user("Current App context");
  const current = [...thirdInput, user("App retry"), fresh, attached];
  const resumed = prepare(current);
  assert.deepEqual(resumed.request.contents, [firstInput[0], firstInput[3], firstInput[4], fresh, attached]);
  dispatch(resumed, true);
  assert.throws(() => prepare([...current, user("App retry")]),
    { code: "ccdx_antigravity_continuation_already_sent" });

  const later = [modelText("Confirmed recovery reply"), authored("Next question", "16:45")];
  assert.deepEqual(prepare([...current, ...later]).request.contents, [...resumed.request.contents, ...later]);
});

test("a completed serial batch can be restored after 26 batches, compaction, and reopen", t => {
  const { open } = fixture(t), owner = "fixture-owner", scope = "fixture-scope";
  let storage = open(), engine = createAntigravityContinuation(storage), batches = createAntigravityToolBatches(storage);
  const launch = {}, contents = [], idless = (call, result) => [
    { role: "model", parts: [{ functionCall: { name: call.name, args: call.args } }] },
    { role: "user", parts: [{ functionResponse: { name: call.name, response: { result } } }] },
  ];
  const convert = (context, batch) => antigravityToChat(batch.request, {
    model: "fixture-chat", verifyTools: parts => context.verifyTools(parts, batch.verifies?.(parts)),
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

test("a new message cannot retire a serial batch if another request just delivered its next call", t => {
  const { open } = fixture(t), owner = "fixture-owner", scope = "fixture-scope", launch = {};
  const storage = open(), engine = createAntigravityContinuation(storage), batches = createAntigravityToolBatches(storage);
  const start = user("start");
  const calls = ["a","b"].map((id, index) => ({ id, name: "lookup", args: { index } }));
  const first = engine.prepare(scope, owner, { contents: [start] });
  first.begin({ messages: [] });
  first.finish(calls, undefined, (db, id) => batches.stage(launch, scope, first.anchor, calls, undefined, { records:db, id }));
  first.end();

  const recorded = [start, { role: "model", parts: [{ functionCall: calls[0] }] },
    { role: "user", parts: [{ functionResponse: { name: "lookup", response: {} } }] }];
  const request = { contents: [...recorded, user("new request")] };
  const interruption = engine.prepare(scope, owner, request);
  const decision = batches.resume(launch, scope, interruption.request, owner, undefined, interruption.legacyHistory, true).interruption;
  interruption.interruptSerialBatch(decision);
  const next = batches.resume(launch, scope, { contents: recorded }, owner);
  assert.equal(next.call.id, "b");
  next.claim();
  assert.throws(() => interruption.begin({ messages: [] }), { code: "ccdx_antigravity_tool_batch_delivery_changed" });
  assert.equal(engine.recoveryRows(owner)[0].id, first.id);

  const fresh = engine.prepare(scope, owner, request);
  const retry = batches.resume(launch, scope, fresh.request, owner, undefined, fresh.legacyHistory, true).interruption;
  assert.equal(retry.toolMayHaveRun, true);
  fresh.interruptSerialBatch(retry);
  fresh.begin({ messages: [] });
  fresh.finish([]);
  fresh.end();
  assert.deepEqual(engine.recoveryRows(owner), []);
});

test("parallel tool interruption and historical result receipts remain safe after reopening", t => {
  const { open } = fixture(t), owner = "fixture-owner";
  let storage = open(), engine = createAntigravityContinuation(storage);
  const start = user("start");
  const calls = ["a","b"].map((id, index) => ({ id, name: "lookup_" + id, args: { index } }));
  const issued = { role: "model", parts: calls.map(functionCall => ({ functionCall })) };
  const prepare = (scope, contents) => engine.prepare(scope, owner, { contents }, [], true);
  const convert = context => antigravityToChat(context.request, {
    model: "fixture-chat", verifyTools: parts => context.verifyTools(parts),
  }).chat;
  for (const scope of ["interrupt", "partial", "complete"]) {
    const first = prepare(scope, [start]);
    first.begin(convert(first));
    first.finish(calls);
    first.end();
  }
  storage.close();
  storage = open();
  engine = createAntigravityContinuation(storage);

  const forged = structuredClone(issued);
  forged.parts[0].functionCall.args.index = 3;
  assert.throws(() => convert(prepare("interrupt", [start, forged, user("new message")])),
    { code: "ccdx_antigravity_continuation_tool_origin" });

  const interrupted = prepare("interrupt", [start, issued, user("new message")]);
  assert.deepEqual(interrupted.request.contents, [start, user("new message")]);
  assert.equal(interrupted.request.toolConfig.functionCallingConfig.mode, "NONE");
  interrupted.begin(convert(interrupted));
  interrupted.finish([]);
  interrupted.end();
  assert.throws(() => prepare("interrupt", [start, issued, user("new message")]),
    { code: "ccdx_antigravity_continuation_already_sent" });

  const results = { role: "user", parts: calls.map(({ id, name }) => ({ functionResponse: { id, name, response: { ok: true } } })) };
  const partialResult = { role: "user", parts: [{ functionResponse: { name: calls[0].name, response: { ok: true } } }] };
  const partialHistory = [start, issued, partialResult, user("interrupt with one result")];
  const partial = prepare("partial", partialHistory);
  assert.equal(partial.request.toolConfig.functionCallingConfig.mode, "NONE");
  const partialChat = convert(partial);
  assert.deepEqual(partialChat.messages.filter(message => message.role === "tool").map(message => message.tool_call_id), [calls[0].id]);
  partial.begin(partialChat);
  partial.finish([]);
  partial.end();

  const complete = prepare("complete", [start, issued, results, user("use the results")]);
  complete.begin(convert(complete));
  complete.finish([]);
  complete.end();
  storage.close();
  storage = open();
  engine = createAntigravityContinuation(storage);

  const after = [{ role: "model", parts: [{ text: "done" }] }, user("continue")];
  const late = [...partialHistory.slice(0, 2), results, partialHistory.at(-1), ...after];
  assert.throws(() => convert(prepare("partial", late)), { code: "ccdx_antigravity_continuation_tool_origin" });
  const nextPartial = prepare("partial", [...partialHistory, ...after]);
  const nextPartialChat = convert(nextPartial);
  assert.deepEqual(nextPartialChat.messages.filter(message => message.role === "tool").map(message => message.tool_call_id), [calls[0].id]);
  nextPartial.begin(nextPartialChat);
  nextPartial.finish([]);
  nextPartial.end();

  const prior = [start, issued, results, user("use the results"), { role: "model", parts: [{ text: "done" }] }];
  const changed = structuredClone(prior);
  changed[2].parts[0].functionResponse.response.ok = false;
  const tampered = prepare("complete", [...changed, user("continue")]);
  assert.throws(() => tampered.begin(convert(tampered)), { code: "ccdx_antigravity_continuation_tool_result_conflict" });
  const next = prepare("complete", [...prior, user("continue")]);
  next.begin(convert(next));
  next.finish([]);
  next.end();
});

test("a completed gateway tool batch split at message 92 can replay after restart", t => {
  const { open } = fixture(t), owner = "fixture-owner", scope = "long-thread";
  let storage = open(), engine = createAntigravityContinuation(storage);
  const prefix = Array.from({ length: 91 }, (_, index) => (index % 2 ? modelText : user)("synthetic-" + index));
  const calls = ["a","b"].map((id, index) => ({ id, name: "lookup_" + id, args: { index } }));
  const callRow = call => ({ role: "model", parts: [{ functionCall: call }] });
  const result = ({ id, name }) => ({ functionResponse: { id, name, response: { ok: true } } });
  const resultRow = call => ({ role: "user", parts: [result(call)] });
  const prepare = contents => engine.prepare(scope, owner, { contents }, [], true);
  const convert = context => antigravityToChat(context.restoreSettledHistory(context.request), {
    model: "fixture-chat", verifyTools: parts => context.verifyTools(parts),
  }).chat;
  const first = prepare(prefix);
  first.begin(convert(first));
  first.finish(calls, { ids: ["a","b"], value: "fixture-opaque" });
  first.end();
  const settled = prepare([...prefix, { role: "model", parts: calls.map(functionCall => ({ functionCall })) },
    { role: "user", parts: calls.map(result) }]);
  settled.begin(convert(settled));
  settled.finish([]);
  settled.end();
  storage.close();
  storage = open();
  engine = createAntigravityContinuation(storage);

  const split = [...prefix, callRow(calls[0]), resultRow(calls[0]), callRow(calls[1]), resultRow(calls[1]),
    modelText("previous reply"), user("new input")];
  for (const change of ["arguments","result"]) {
    const forged = structuredClone(split);
    if (change === "arguments") forged[91].parts[0].functionCall.args.index = 9;
    else forged[92].parts[0].functionResponse.response.ok = false;
    assert.throws(() => convert(prepare(forged)), { code: "ccdx_antigravity_continuation_tool_origin" });
  }
  const resumed = prepare(split), chat = convert(resumed);
  assert.deepEqual(chat.messages.filter(message => message.role === "tool").map(message => message.tool_call_id), ["a","b"]);
  const reassembled = resumed.attachReasoning(chat).messages.find(message => message.tool_calls?.length === 2);
  assert.equal(reassembled.reasoning_opaque, "fixture-opaque");
  resumed.begin(chat);
  resumed.finish([]);
  resumed.end();
  assert.throws(() => prepare(split), { code: "ccdx_antigravity_continuation_already_sent" });
});

test("a compacted conversation can keep verified progress without replaying pending tools", t => {
  const { open } = fixture(t), owner = "fixture-owner", storage = open();
  const prefix = Array.from({ length: 15 }, (_, index) => (index % 2 ? modelText : user)("fixture-" + index));
  const calls = ["a","b"].map((id, index) => ({ id, name: "lookup_" + id, args: { index } }));
  const group = { role: "model", parts: calls.map(functionCall => ({ functionCall })) };
  const receipt = { role: "user", parts: [{ functionResponse: { id: "a", name: "lookup_a", response: { result: "done" } } }] };
  const summary = user("synthetic compacted history"), followup = user("continue safely");
  for (const legacy of [false,true]) {
    const scope = "compaction-" + legacy, engine = createAntigravityContinuation(storage);
    const prepare = contents => engine.prepare(scope, owner, { contents }, [], true);
    const convert = context => antigravityToChat(context.request, {
      model: "fixture-chat", verifyTools: parts => context.verifyTools(parts),
    }).chat;
    const first = prepare(prefix);
    first.begin(convert(first));
    first.finish(calls);
    first.end();
    if (legacy) storage.change(scope, owner, db => {
      const current = db.get("attempt", first.id);
      const { tail, ...beforeTailSchema } = current.value;
      db.put("attempt", first.id, current.state, beforeTailSchema);
    });

    const missing = prepare([summary, followup]);
    assert.throws(() => missing.begin(convert(missing)), error => {
      assert.equal(error.code, "ccdx_antigravity_continuation_outcome_unknown");
      assert.equal(error.noRetry, true);
      assert.doesNotMatch(error.message, /ccdx app antigravity recover/);
      assert.match(error.message, /Start a new Antigravity conversation/);
      return true;
    });
    const intactMissing = engine.prepare(scope, owner, { contents: [...prefix, followup] }, [], false);
    assert.throws(() => intactMissing.begin(convert(intactMissing)), error => {
      assert.equal(error.code, "ccdx_antigravity_continuation_outcome_unknown");
      assert.equal(error.noRetry, true);
      assert.match(error.message, new RegExp("ccdx app antigravity recover --id " + first.id.slice(0, 8)));
      return true;
    });
    const compacted = [summary, ...(legacy ? [] : prefix.slice(-3)), group, receipt, followup];
    const resumed = prepare(compacted);
    assert.equal(resumed.request.toolConfig.functionCallingConfig.mode, "NONE");
    const chat = convert(resumed);
    assert.deepEqual(chat.messages.filter(message => message.role === "tool").map(message => message.tool_call_id), ["a"]);
    assert.deepEqual(chat.messages.filter(message => message.tool_calls).flatMap(message => message.tool_calls.map(call => call.id)), ["a"]);
    resumed.begin(chat);
    resumed.finish([]);
    resumed.end();
  }
});

test("continuation conflicts expose the prior request ID for diagnostics", t => {
  const { open } = fixture(t), storage = open(), engine = createAntigravityContinuation(storage);
  const owner = "fixture-owner", req = { contents: [user("same turn")] };

  const active = engine.prepare("active-scope", owner, req, [], true, "dispatch-1");
  active.begin({ messages: [{ role: "user", content: "same turn" }] }, undefined, { requestId: "req-active-1" });
  assert.throws(
    () => engine.prepare("active-scope", owner, req, [], true, "dispatch-1"),
    { code: "ccdx_antigravity_continuation_header_busy", statusCode: 503, reconnectRequestId: "req-active-1" },
  );
  active.dispatched();
  active.headersReceived();
  assert.throws(
    () => engine.prepare("active-scope", owner, req, [], true, "dispatch-1"),
    error => error.code === "ccdx_antigravity_continuation_outcome_unknown" && error.statusCode === 409
      && error.reconnectRequestId === "req-active-1" && error.noRetry === undefined,
  );
  active.end();
  assert.throws(
    () => engine.prepare("active-scope", owner, req, [], true, "dispatch-1"),
    { code: "ccdx_antigravity_continuation_outcome_unknown", statusCode: 409, reconnectRequestId: "req-active-1", noRetry: true },
  );

  const done = engine.prepare("done-scope", owner, req, [], true, "dispatch-2");
  done.begin({ messages: [{ role: "user", content: "same turn" }] }, undefined, { requestId: "req-done-1" });
  done.headersReceived();
  done.finish([]);
  done.end();
  assert.throws(
    () => engine.prepare("done-scope", owner, req, [], true, "dispatch-2"),
    { code: "ccdx_antigravity_continuation_already_sent", statusCode: 409, reconnectRequestId: "req-done-1" },
  );
});

test("an interrupted 1.6.2 gateway legacy recovery resumes on a new authored turn without manual arming", t => {
  const { open } = fixture(t), owner = "gateway-owner", scope = "pre-fix-legacy-scope";
  const engine = createAntigravityContinuation(open());
  const framed = (text, time) => user(`<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nCurrent local time: ${time}\n</ADDITIONAL_METADATA>`);
  const history = [
    user("earlier question"),
    { role: "model", parts: [{ functionCall: { id: "old-call", name: "lookup", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "old-call", name: "lookup", response: { ok: true } } }] },
    modelText("earlier answer"),
  ];
  // Simulate 1.6.2 standalone GenAI gateway writing the interrupted legacy recovery with codeAssist: false.
  const firstContents = [...history, framed("continue after upgrade", "14:40")];
  const first = engine.prepare(scope, owner, { contents: firstContents }, [], true, undefined, { legacyRecovery: true, codeAssist: false });
  first.begin(antigravityToChat(first.request, { model: "fixture" }).chat, undefined, { atDispatch: true, requestId: "req-bf111360" });
  first.end();

  // After upgrade (codeAssist: true), an automatic retry still asks for a new message (no WebUI code), carrying reconnectRequestId.
  assert.throws(
    () => engine.prepare(scope, owner, { contents: [...firstContents, user("The generation failed. Try again.")] }, [], true, undefined, { legacyRecovery: true, codeAssist: true }),
    { code: "ccdx_antigravity_continuation_outcome_unknown", reconnectRequestId: "req-bf111360" },
  );

  // Sending a distinct framed user turn immediately recovers without calling engine.arm().
  const nextTurn = framed("continue now", "14:44");
  const resumed = engine.prepare(scope, owner, { contents: [...firstContents, user("The generation failed. Try again."), nextTurn] }, [], true, undefined, { legacyRecovery: true, codeAssist: true });
  assert.equal(resumed.request.toolConfig.functionCallingConfig.mode, "NONE");
  const { chat } = antigravityToChat(resumed.request, { model: "fixture" });
  resumed.begin(chat, undefined, { atDispatch: true });
  resumed.finish([]);
  resumed.end();
});

test("continuation storage.bytes tracks records, account_links, and aliases across updates/deletes and recalibrates legacy DBs on open", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { accessSettingsPath } = await import("../src/access-settings.mjs");
  const { options, open } = fixture(t);
  const store = open();
  const identity = store.conversation("cred-old", "model-a", ["session:s1", "session:s2"]);
  store.change(identity.scope, "cred-old", db => {
    db.put("attempt", "a1", "complete", { at: 1 });
    db.bindAliases(identity.aliases, { createScope: true });
  });
  // Trigger owner migration -> creates account_links row and extra aliases
  store.conversation("acct-new", "model-a", ["session:s1", "session:s3"], "cred-old");
  store.close();

  const dbPath = path.join(path.dirname(accessSettingsPath(options)), "antigravity-continuation.sqlite");
  const expectedBytes = raw => raw.prepare(`
    SELECT
      COALESCE((SELECT SUM(length(body) + 256) FROM records), 0) +
      COALESCE((SELECT SUM(length(body) + 256) FROM account_links), 0) +
      COALESCE((SELECT SUM(length(id) + length(scope) + length(conversation) + 64) FROM aliases), 0) AS total
  `).get().total;

  // Verify live triggers stay exact across UPDATE and DELETE on account_links and aliases
  const raw = new DatabaseSync(dbPath);
  try {
    assert.equal(raw.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes, expectedBytes(raw));
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.prepare("UPDATE account_links SET body = body || 'extra'").run();
    assert.equal(raw.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes, expectedBytes(raw));
    raw.prepare("UPDATE aliases SET conversation = conversation || '-updated'").run();
    assert.equal(raw.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes, expectedBytes(raw));
    raw.prepare("DELETE FROM account_links").run();
    assert.equal(raw.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes, expectedBytes(raw));

    // Simulate pre-fix 1.6.4 database: drop the 5 new triggers and corrupt storage.bytes to a drifted value
    for (const name of ["account_link_update", "account_link_delete", "alias_insert", "alias_update", "alias_delete"]) {
      raw.exec(`DROP TRIGGER ${name};`);
    }
    raw.prepare("UPDATE storage SET bytes = 99999999 WHERE id=1").run();
  } finally {
    raw.close();
  }

  // Reopening store installs the missing triggers and recalibrates storage.bytes atomically
  const reopened = open();
  reopened.view(identity.scope, "acct-new", db => db.get("attempt", "a1"));
  reopened.close();

  const verified = new DatabaseSync(dbPath);
  try {
    assert.equal(verified.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes, expectedBytes(verified));
    // Cascade delete of scope clears both records and aliases -> storage.bytes returns to 0
    verified.exec("PRAGMA foreign_keys = ON;");
    verified.prepare("DELETE FROM scopes").run();
    assert.equal(verified.prepare("SELECT bytes FROM storage WHERE id=1").get().bytes, 0);
  } finally {
    verified.close();
  }
});

test("unframed Code Assist and Chat retries retain the text-only recovery policy", t => {
  const { open } = fixture(t), engine = createAntigravityContinuation(open()), owner = "owner";
  const input = { contents: [user("Initial text")], tools: [{ functionDeclarations: [{ name: "lookup" }] }] };
  for (const [scope, allowUnframedRecoveryTools] of [["code-assist-or-chat", false], ["standalone-genai", true]]) {
    const prepare = request => engine.prepare(scope, owner, request, [], true, undefined,
      { codeAssist: true, allowUnframedRecoveryTools });
    const initial = prepare(input);
    initial.begin({ messages: [] }, undefined, { atDispatch: true });
    initial.generationFailed();
    initial.end();
    const retry = prepare({ ...input, contents: [...input.contents, user("The generation failed. Try again.")] });
    if (allowUnframedRecoveryTools) {
      assert.deepEqual(retry.request.tools, input.tools);
    } else {
      assert.deepEqual(retry.request.tools, []);
      assert.equal(retry.request.toolConfig.functionCallingConfig.mode, "NONE");
    }
  }
});

test("deliveryLost surfaces 409 reply_not_delivered across exact, repackaged, and unframed retries while keeping one-turn recovery", t => {
  const { open } = fixture(t), engine = createAntigravityContinuation(open()), owner = "owner", scope = "delivery-loss-scope";
  const framed = (text, time) => user(`<USER_REQUEST>\n${text}\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nCurrent local time: ${time}\n</ADDITIONAL_METADATA>`);
  const tools = [{ functionDeclarations: [{ name: "lookup" }] }];
  const turn1 = [framed("summarize repo", "10:00")];
  const prepare = contents => engine.prepare(scope, owner, { contents, tools }, [], true, "dispatch-key", { codeAssist: true });

  const initial = prepare(turn1);
  initial.begin({ messages: [] }, undefined, { atDispatch: true, requestId: "req-zero-timeout" });
  initial.headersReceived();
  initial.deliveryLost();
  initial.end();

  assert.throws(
    () => prepare(turn1),
    { statusCode: 409, code: "ccdx_antigravity_continuation_reply_not_delivered", reconnectRequestId: "req-zero-timeout", noRetry: true, origin: "transport" },
  );
  assert.throws(
    () => prepare([...turn1, user("The generation failed. Try again.")]),
    { statusCode: 409, code: "ccdx_antigravity_continuation_reply_not_delivered", reconnectRequestId: "req-zero-timeout", noRetry: true, origin: "transport" },
  );
  // Same authored USER_REQUEST + metadata with appended settings context still maps to reply_not_delivered via attempt-index.
  assert.throws(
    () => prepare([user(`${turn1[0].parts[0].text}\n\n<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>`)]),
    { statusCode: 409, code: "ccdx_antigravity_continuation_reply_not_delivered", reconnectRequestId: "req-zero-timeout", noRetry: true, origin: "transport" },
  );

  const recovered = prepare([...turn1, user("The generation failed. Try again."), framed("try again cleanly", "10:02")]);
  assert.deepEqual(recovered.request.tools, tools);
  recovered.begin({ messages: [] }, undefined, { atDispatch: true });
  recovered.finish([]);
  recovered.end();
});

function incompressibleText(seed, length) {
  let out = "";
  for (let i = 0; out.length < length; i++) {
    out += createHash("sha256").update(`${seed}:${i}`).digest("base64url");
  }
  return out.slice(0, length);
}

test("capacity reclamation keeps recent settled proofs and overdue unresolved turns", t => {
  const { open } = fixture(t);
  const day = 24 * 60 * 60 * 1000;
  let clock = day;
  const store = open({ now: () => clock, maxBytes: 11_200 });
  const owner = "owner", payload = { blob: incompressibleText("cap", 2_500) };
  store.change("expired", owner, db => db.put("attempt", "done", "complete", payload));
  store.change("waiting", owner, db => db.put("attempt", "tool", "tool_wait", payload));
  clock += 91 * day - 1;
  store.change("recent", owner, db => db.put("tools", "proof", "verified", payload));
  clock += 2;
  // The daily prune already ran. Capacity can reclaim the now-expired scope.
  store.change("current", owner, db => db.put("attempt", "sent", "sent", payload));
  assert.equal(store.view("expired", owner, db => db.get("attempt", "done")), undefined);
  assert.deepEqual(store.view("waiting", owner, db => db.get("attempt", "tool").value), payload);
  assert.deepEqual(store.view("recent", owner, db => db.get("tools", "proof").value), payload);
  assert.throws(() => store.change("current", owner, db => db.put("attempt", "more", "sent", payload)),
    { statusCode: 503, code: "ccdx_antigravity_continuation_capacity" });
  assert.deepEqual(store.view("recent", owner, db => db.get("tools", "proof").value), payload);
});

test("capacity error rolls back atomically and preserves existing records when nothing can be reclaimed", t => {
  const { open } = fixture(t);
  const store = open({ maxBytes: 4_000 });
  const owner = "owner";
  const first = incompressibleText("first", 1_000);
  const second = incompressibleText("second", 3_500);
  store.change("protected", owner, db => db.put("attempt", "a1", "sent", { info: first }));
  assert.throws(
    () => store.change("protected", owner, db => db.put("attempt", "a2", "sent", { info: second })),
    { statusCode: 503, code: "ccdx_antigravity_continuation_capacity" },
  );
  assert.equal(store.view("protected", owner, db => db.get("attempt", "a1")?.value.info.length), 1_000);
  assert.equal(store.view("protected", owner, db => db.get("attempt", "a2")), undefined);
});

test("capacity pressure preserves completed scopes inside the retention window", t => {
  const { open } = fixture(t);
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;
  let clock = 10 * day;
  const store = open({ now: () => clock, maxBytes: 11_200 });
  const owner = "owner";
  const blob = seed => ({ blob: incompressibleText(seed, 2_500) });

  store.change("oldest-done", owner, db => db.put("attempt", "a1", "complete", blob("oldest")));
  clock += day;
  store.change("waiting-scope", owner, db => db.put("attempt", "w1", "tool_wait", blob("waiting")));
  clock += 3 * day + 23 * hour;
  store.change("recent-done", owner, db => db.put("tools", "t1", "verified", blob("recent")));
  clock += hour;
  assert.throws(() => store.change("current", owner, db => db.put("attempt", "c1", "sent", blob("current"))),
    { statusCode: 503, code: "ccdx_antigravity_continuation_capacity" });

  assert.equal(store.view("oldest-done", owner, db => db.get("attempt", "a1"))?.state, "complete");
  assert.equal(store.view("waiting-scope", owner, db => db.get("attempt", "w1"))?.state, "tool_wait");
  assert.equal(store.view("recent-done", owner, db => db.get("tools", "t1"))?.state, "verified");
  assert.equal(store.view("current", owner, db => db.get("attempt", "c1")), undefined);
});

test("proofLookup invalidates across external SQLite connections via data_version and on transaction rollback", t => {
  const { open } = fixture(t);
  const storeA = open();
  const storeB = open();
  const owner = "owner", scope = "shared-scope";

  storeA.change(scope, owner, db => {
    db.put("tools", "k1", "verified", { fingerprint: "v1" });
    db.put("wire-model", "model", "verified", { id: "model-v1" });
  });
  // Warm storeA's proofLookup and referencedModels caches.
  assert.deepEqual(storeA.view(scope, owner, db => db.get("tools", "k1")?.value), { fingerprint: "v1" });
  assert.deepEqual(storeA.view(scope, owner, db => db.getMany("tools", ["k1"]).get("k1")?.value), { fingerprint: "v1" });
  assert.deepEqual(storeA.referencedModels(), ["model-v1"]);

  // External connection updates tools & wire-model.
  storeB.change(scope, owner, db => {
    db.put("tools", "k1", "verified", { fingerprint: "v2" });
    db.put("wire-model", "model", "verified", { id: "model-v2" });
  });

  // storeA detects PRAGMA data_version change and returns fresh values.
  assert.deepEqual(storeA.view(scope, owner, db => db.get("tools", "k1")?.value), { fingerprint: "v2" });
  assert.deepEqual(storeA.view(scope, owner, db => db.getMany("tools", ["k1"]).get("k1")?.value), { fingerprint: "v2" });
  assert.deepEqual(storeA.referencedModels(), ["model-v2"]);

  // Rolled-back transaction must not leak uncommitted proofLookup entries.
  assert.throws(() => storeA.change(scope, owner, db => {
    db.put("tools", "k2", "verified", { fingerprint: "temp" });
    assert.deepEqual(db.get("tools", "k2")?.value, { fingerprint: "temp" });
    throw new Error("abort-tx");
  }));
  assert.equal(storeA.view(scope, owner, db => db.get("tools", "k2")), undefined);
});

test("HistoryDigestTape matches reference historyDigests across strides, recovery items, slices, and non-enumerable attachment", () => {
  const contents = [];
  for (let i = 0; i < 40; i++) {
    const suffix = i === 18 ? "\n\n<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>" : "";
    contents.push(user(`<USER_REQUEST>\nTurn ${i}\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nt=${i}\n</ADDITIONAL_METADATA>${suffix}`));
    contents.push({
      role: "model",
      parts: [
        { text: `think-${i}-a`, thought: true, thoughtSignature: "sig-a" },
        { text: `think-${i}-b`, thought: true },
        { text: `answer-${i}-a`, thought_signature: "sig-b" },
        { text: `answer-${i}-b` },
        ...(i % 5 === 0 ? [{ functionCall: { id: `call-${i}`, name: "lookup", args: { z: 2, a: 1, nested: { b: true, a: [3, 2, 1] } } } }] : []),
      ],
    });
    if (i % 5 === 0) {
      contents.push({ role: "user", parts: [{ functionResponse: { id: `call-${i}`, name: "lookup", response: { ok: true, i } } }] });
    }
  }
  const lengths = [-1, 0, 1, 15, 16, 17, 31, 32, 33, 47, 48, 64, contents.length, contents.length + 5];
  const expected = antigravityHistoryDigests(contents, lengths.filter(n => n >= 0));
  const tape = createHistoryDigestTape(contents);

  // Query partial, then full, then out-of-order subsets against checkpointed tape.
  assert.deepEqual(tape.digests([17, 1, 0, -1, 16, contents.length + 5]), antigravityHistoryDigests(contents, [0, 1, 16, 17]));
  assert.deepEqual(tape.digests(lengths), expected);
  assert.deepEqual(tape.digests([64, 32, 15, 33]), antigravityHistoryDigests(contents, [15, 32, 33, 64]));
  for (const len of [0, 1, 15, 16, 17, 32, 48, contents.length]) {
    assert.equal(tape.digestAt(len), expected.get(len));
  }

  // Slice digest parity (used by checkpointTail, durableRecoveryCut, compactedBoundary, historyTails).
  for (const [from, to] of [[0, 1], [0, 3], [14, 18], [contents.length - 3, contents.length]]) {
    assert.equal(tape.sliceDigest(from, to), antigravityHistoryDigests(contents.slice(from, to), [to - from]).get(to - from));
  }

  // Recovery digest parity across <USER_SETTINGS_CHANGE> boundary.
  const expectedRecovery = historyDigests(contents, [0, 16, 36, 40, contents.length], recoveryHistoryItem);
  assert.deepEqual(tape.recoveryDigests([contents.length, 40, 36, 16, 0, -2]), expectedRecovery);

  // prepareAntigravityCopilotHistory attaches tape non-enumerably without altering public keys.
  const prepared = prepareAntigravityCopilotHistory(contents);
  assert.deepEqual(Object.keys(prepared).sort(), ["boundaries", "contents", "digest"]);
  assert.ok(historyDigestTape(prepared));
  assert.equal(prepared.digest, antigravityHistoryDigests(prepared.contents, [prepared.contents.length]).get(prepared.contents.length));
});

test("large inline-image items keep prefix and slice digests after the tape exceeds its cache budget", () => {
  const contents = [user("first turn"), {
    role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "a".repeat(3 * 1024 * 1024) } }],
  }, user("follow-up")];
  const tape = createHistoryDigestTape(contents);
  assert.deepEqual(tape.digests([1, 2, 3]), antigravityHistoryDigests(contents, [1, 2, 3]));
  assert.equal(tape.sliceDigest(1, 3), antigravityHistoryDigests(contents.slice(1), [2]).get(2));
  assert.equal(tape.digestAt(2), antigravityHistoryDigests(contents, [2]).get(2));
});

test("canonicalAntigravityJSON matches replacer-sorted JSON across rawJSON, toJSON, and own __proto__ properties", () => {
  const reference = value => JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item) || JSON.isRawJSON?.(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
  const protoCarrier = Object.create(null);
  protoCarrier.z = 1;
  protoCarrier["__proto__"] = { b: 2, a: 1 };
  protoCarrier.a = "first";
  const samples = [
    null,
    true,
    42,
    "hello",
    undefined,
    [3, { b: 1, a: 2 }, undefined, null],
    { z: 1, a: { d: 4, c: undefined, b: [1, { y: 2, x: 1 }] }, m: JSON.rawJSON("9007199254740993123456") },
    { toJSON() { return { z: 9, a: 1 }; } },
    { nested: { date: new Date("2026-01-02T03:04:05.000Z"), raw: JSON.rawJSON("1.00") } },
    protoCarrier,
  ];
  for (const sample of samples) {
    assert.equal(canonicalAntigravityJSON(sample), reference(sample));
  }
});

test("parallel tool interruption with multi-message trailing user input keeps parallelParts and scopeForChat works after abandoned tool cut", t => {
  const { open } = fixture(t);
  const store = open();
  const continuation = createAntigravityContinuation(store);
  const owner = "owner", model = "ccdx-copilot-gemini-4-carbon-high";
  const conv = store.conversation(owner, model, ["chat:parallel-multi-user"]);
  const scope = conv.scope;
  const calls = [
    { id: "call-a", name: "read_file", args: { path: "a.txt" } },
    { id: "call-b", name: "read_file", args: { path: "b.txt" } },
  ];
  const turn1 = continuation.prepare(scope, owner, { contents: [user("start")] }, conv.aliases, false, undefined, {
    model, upstreamModel: "gemini-4-carbon",
  });
  turn1.begin({ messages: [{ role: "user", content: "start" }] });
  turn1.finish(calls, { value: "opaque-1", ids: ["call-a", "call-b"], model: "gemini-4-carbon" });

  // User interrupts after call-a returns with TWO trailing user items (e.g. user prompt + attached context).
  const interrupted = continuation.prepare(scope, owner, {
    contents: [
      user("start"),
      { role: "model", parts: calls.map(functionCall => ({ functionCall })) },
      { role: "user", parts: [{ functionResponse: { id: "call-a", name: "read_file", response: { output: "plain text ok" } } }] },
      user("change plan"),
      user("extra context item"),
    ],
  }, [], true, undefined, { model, upstreamModel: "gemini-4-carbon" });
  assert.equal(interrupted.request.contents.length, 5);
  assert.equal(interrupted.verifyTools(interrupted.request.contents[1].parts, [calls[0]]) !== null, true);
  interrupted.begin({
    messages: [
      { role: "user", content: "start" },
      { role: "assistant", content: null, tool_calls: [{ id: "call-a", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
      { role: "tool", tool_call_id: "call-a", content: "plain text ok" },
      { role: "user", content: "change plan" },
      { role: "user", content: "extra context item" },
    ],
  });
  interrupted.finish([]);

  // The abandoned original 2-call group can still identify the conversation in scopeForChat.
  assert.equal(continuation.scopeForChat(owner, model, [calls], { acceptCopilotModel: true }), scope);
});

test("continuation store avoids per-call existsSync checks after opening the database", t => {
  const { open, options } = fixture(t);
  const store = open();
  assert.deepEqual(store.linkedCredentials("owner"), []);
  assert.deepEqual(store.referencedModels(), []);
  assert.deepEqual(store.recoveryRows("owner"), []);
  assert.equal(fs.existsSync(path.join(options.home, ".config", "codex-copilot-dx", "antigravity-continuation.sqlite")), false);

  store.conversation("owner", "ccdx-copilot-gemini-4-carbon-high", ["chat:open-once"]);
  const spy = t.mock.method(fs, "existsSync");
  assert.deepEqual(store.linkedCredentials("owner"), []);
  assert.deepEqual(store.referencedModels(), []);
  assert.deepEqual(store.recoveryRows("owner"), []);
  assert.equal(spy.mock.callCount(), 0);
});

test("zeroDeliveryTransportFailed bounds retries, unwinds tool_wait state, persists across restarts, and stops at cap", t => {
  assert.equal(DEFAULT_ANTIGRAVITY_ZERO_DELIVERY_RETRIES, 2);
  assert.equal(parseAntigravityZeroDeliveryRetries(undefined), 2);
  assert.equal(parseAntigravityZeroDeliveryRetries("0"), 0);
  assert.equal(parseAntigravityZeroDeliveryRetries("3"), 3);
  assert.equal(parseAntigravityZeroDeliveryRetries(5), 5);
  assert.equal(parseAntigravityZeroDeliveryRetries("-1"), 2);
  assert.equal(parseAntigravityZeroDeliveryRetries("99"), 2);
  assert.equal(parseAntigravityZeroDeliveryRetries("invalid"), 2);

  const { open } = fixture(t), owner = "owner", scope = "zero-retry-scope";
  const store1 = open();
  const engine1 = createAntigravityContinuation(store1);

  // Turn 1 issues a tool call so turn 2 is a tool-result continuation with reversible state.
  const turn1Req = { contents: [user("read file")] };
  const turn1 = engine1.prepare(scope, owner, turn1Req, [], true, "key-1");
  turn1.begin({ messages: [{ role: "user", content: "read file" }] }, undefined, { atDispatch: true });
  turn1.headersReceived();
  turn1.finish([{ id: "call-1", name: "read_file", args: { path: "a.txt" } }]);

  const turn2Req = {
    contents: [
      user("read file"),
      { role: "model", parts: [{ functionCall: { id: "call-1", name: "read_file", args: { path: "a.txt" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "call-1", name: "read_file", response: { content: "hello" } } }] },
    ],
  };
  const turn2Chat = {
    messages: [
      { role: "user", content: "read file" },
      { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
      { role: "tool", tool_call_id: "call-1", content: '{"content":"hello"}' },
    ],
  };

  // Attempt 1 fails mid-stream after headers with zero output -> unwound (retry count = 1).
  const attempt1 = engine1.prepare(scope, owner, turn2Req, [], true, "key-2");
  assert.equal(Boolean(attempt1.verifyTools(turn2Req.contents[1].parts)), true);
  attempt1.begin(turn2Chat, undefined, { atDispatch: true });
  attempt1.headersReceived();
  assert.equal(attempt1.zeroDeliveryTransportFailed(), true);
  assert.equal(attempt1.recoveryCode(), null);
  attempt1.end();

  // Attempt 2 runs on a freshly opened store/engine to prove retry count and unwound tool_wait survive restarts.
  const engine2 = createAntigravityContinuation(open());
  const attempt2 = engine2.prepare(scope, owner, turn2Req, [], true, "key-2");
  assert.equal(Boolean(attempt2.verifyTools(turn2Req.contents[1].parts)), true);
  attempt2.begin(turn2Chat, undefined, { atDispatch: true });
  attempt2.headersReceived();
  assert.equal(attempt2.zeroDeliveryTransportFailed(), true);
  attempt2.end();

  // Attempt 3 hits the cap (prior = 2 >= 2) -> zeroDeliveryTransportFailed returns false and end() marks unknown.
  const attempt3 = engine2.prepare(scope, owner, turn2Req, [], true, "key-2");
  assert.equal(Boolean(attempt3.verifyTools(turn2Req.contents[1].parts)), true);
  attempt3.begin(turn2Chat, undefined, { atDispatch: true });
  attempt3.headersReceived();
  assert.equal(attempt3.zeroDeliveryTransportFailed(), false);
  attempt3.end();

  // Attempt 4 is fenced with 409 outcome_unknown (noRetry).
  assert.throws(
    () => engine2.prepare(scope, owner, turn2Req, [], true, "key-2"),
    { statusCode: 409, code: "ccdx_antigravity_continuation_outcome_unknown", noRetry: true },
  );

  // Strict mode (zeroDeliveryRetries: 0) refuses to unwind on the very first failure.
  const strictEngine = createAntigravityContinuation(open(), { zeroDeliveryRetries: 0 });
  const strictReq = { contents: [user("strict mode")] };
  const strictAttempt = strictEngine.prepare("strict-scope", owner, strictReq, [], true, "strict-key");
  strictAttempt.begin({ messages: [{ role: "user", content: "strict mode" }] }, undefined, { atDispatch: true });
  strictAttempt.headersReceived();
  assert.equal(strictAttempt.zeroDeliveryTransportFailed(), false);
  strictAttempt.end();
  assert.throws(
    () => strictEngine.prepare("strict-scope", owner, strictReq, [], true, "strict-key"),
    { statusCode: 409, code: "ccdx_antigravity_continuation_outcome_unknown", noRetry: true },
  );
});

test("pre-header tracking without dispatchIdentity surfaces header_busy and header_timeout across exact, repackaged, and unframed retries", t => {
  const { open } = fixture(t), engine = createAntigravityContinuation(open()), owner = "owner", scope = "google-preheader-scope";
  const framed = (text, time) => user(`<USER_REQUEST>\n${text}\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nCurrent local time: ${time}\n</ADDITIONAL_METADATA>`);
  const tools = [{ functionDeclarations: [{ name: "lookup" }] }];
  const turn1 = [framed("check workspace", "10:00")];
  const repackagedTurn1 = [user(`${turn1[0].parts[0].text}\n\n<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>`)];
  const syntheticRetry = [...turn1, user("The generation failed. Try again.")];
  const prepare = contents => engine.prepare(scope, owner, { contents, tools }, [], true, undefined, {
    codeAssist: true,
    trackResponseHeaders: true,
  });

  const initial = prepare(turn1);
  initial.begin({ messages: [] }, undefined, { atDispatch: true, requestId: "req-google-preheader" });

  // While in flight before headers arrive, exact and repackaged retries surface 503 header_busy.
  assert.throws(
    () => prepare(turn1),
    { statusCode: 503, code: "ccdx_antigravity_continuation_header_busy", reconnectRequestId: "req-google-preheader" },
  );
  assert.throws(
    () => prepare(repackagedTurn1),
    { statusCode: 503, code: "ccdx_antigravity_continuation_header_busy", reconnectRequestId: "req-google-preheader" },
  );

  initial.end({ preHeaderFailure: "disconnected" });

  // After pre-header failure, exact, synthetic, and repackaged retries all report 409 header_timeout (transport, noRetry).
  const expected = {
    statusCode: 409,
    code: "ccdx_antigravity_continuation_header_timeout",
    reconnectRequestId: "req-google-preheader",
    noRetry: true,
    origin: "transport",
    message: /connection to the source dropped before response headers arrived/,
  };
  assert.throws(() => prepare(turn1), expected);
  assert.throws(() => prepare(syntheticRetry), expected);
  assert.throws(() => prepare(repackagedTurn1), expected);

  // Sending a distinct framed user turn recovers cleanly with tools intact.
  const recovered = prepare([...syntheticRetry, framed("continue after drop", "10:01")]);
  assert.deepEqual(recovered.request.tools, tools);
  recovered.begin({ messages: [] }, undefined, { atDispatch: true, requestId: "req-google-postheader" });
  recovered.headersReceived();
  recovered.end({ preHeaderFailure: "disconnected" });

  // Once headers were received, an interrupted turn reports outcome_unknown instead of header_timeout.
  assert.throws(
    () => prepare([...syntheticRetry, framed("continue after drop", "10:01")]),
    { statusCode: 409, code: "ccdx_antigravity_continuation_outcome_unknown", reconnectRequestId: "req-google-postheader", noRetry: true },
  );
});

test("stale recovery classification, arm/tool-recovery refresh, dismiss canonical abandonment, and dismissStale safety", t => {
  const { open, options } = fixture(t), owner = "owner", model = "ccdx-copilot-gemini-4-carbon-high";
  const day = 86_400_000;
  let clock = 100 * day;

  // Dismiss on a non-existent database throws recovery_expired without creating sqlite files on disk.
  const emptyStore = open({ now: () => clock });
  const emptyEngine = createAntigravityContinuation(emptyStore, { now: () => clock });
  assert.throws(() => emptyEngine.dismiss(owner, "a".repeat(64)), { code: "ccdx_antigravity_continuation_recovery_expired" });
  assert.equal(fs.existsSync(path.join(options.home, ".config", "codex-copilot-dx", "antigravity-continuation.sqlite")), false);

  const store = open({ now: () => clock });
  const engine = createAntigravityContinuation(store, { now: () => clock });

  // Scope 1: stale tool_wait with opaque proof, staged checkpoint, and pending batch.
  const convStale = store.conversation(owner, model, ["chat:stale-tool"]);
  const staleCall = { id: "call_stale_1", name: "read_file", args: { path: "stale.txt" } };
  const turnStale = engine.prepare(convStale.scope, owner, { contents: [user("run stale")] }, convStale.aliases, false, undefined, {
    model, upstreamModel: "gemini-4-carbon",
  });
  turnStale.begin({ messages: [{ role: "user", content: "run stale" }] });
  turnStale.finish([staleCall], { value: "opaque-stale", ids: ["call_stale_1"], model: "gemini-4-carbon" }, (db, attemptId) => {
    db.put("checkpoint", attemptId, "pending", { messages: [{ role: "user", content: "run stale" }] });
    db.put("batch", attemptId, "pending", {
      key: attemptId,
      scope: convStale.scope,
      members: [{ id: "call_stale_1", name: "read_file", argumentsDigest: "d" }],
      ids: JSON.stringify(["call_stale_1"]),
      reasoning: "opaque-stale",
      calls: [staleCall],
      issued: 1,
      results: [],
    });
  });
  turnStale.end();

  // Scope 2: stale interrupted upstream turn (will be refreshed by arm()).
  const turnArmed = engine.prepare("scope-armed", owner, { contents: [user("armed turn")] });
  turnArmed.begin({ messages: [{ role: "user", content: "armed turn" }] });
  turnArmed.headersReceived();
  turnArmed.end();

  // Scope 3: stale tool_wait refreshed by markToolRecoveryNeeded().
  const turnFlagged = engine.prepare("scope-flagged", owner, { contents: [user("flagged tool")] });
  turnFlagged.begin({ messages: [{ role: "user", content: "flagged tool" }] });
  turnFlagged.finish([{ id: "call_flag_1", name: "read_file", args: { path: "f.txt" } }]);
  turnFlagged.end();

  // Scope 4: fresh tool_wait (<7d old at t=108d).
  clock = 106 * day;
  const turnFresh = engine.prepare("scope-fresh", owner, { contents: [user("fresh tool")] });
  turnFresh.begin({ messages: [{ role: "user", content: "fresh tool" }] });
  turnFresh.finish([{ id: "call_fresh_1", name: "read_file", args: { path: "n.txt" } }]);
  turnFresh.end();

  // Scope 5: live in-flight attempt (must never be listed or dismissed).
  clock = 108 * day;
  const turnLive = engine.prepare("scope-live", owner, { contents: [user("live turn")] });
  turnLive.begin({ messages: [{ role: "user", content: "live turn" }] });

  // At t=108d: scopes 1, 2, 3 are stale (8d >= 7d); scope 4 is fresh (2d); scope 5 is live.
  const rows1 = engine.recoveryRows(owner);
  assert.equal(rows1.find(r => r.id === turnStale.id)?.stale, true);
  assert.equal(rows1.find(r => r.id === turnArmed.id)?.stale, true);
  assert.equal(rows1.find(r => r.id === turnFlagged.id)?.stale, true);
  assert.equal(rows1.find(r => r.id === turnFresh.id)?.stale, false);
  assert.equal(rows1.some(r => r.id === turnLive.id), false);
  assert.equal(engine.countStaleRecoveries(owner), 3);

  // Live attempt refuses dismissal with stillRunning.
  assert.throws(() => engine.dismiss(owner, turnLive.id), { code: "ccdx_antigravity_continuation_outcome_unknown" });

  // arm() refreshes activity timestamp so armed recovery is no longer stale.
  engine.arm(owner, turnArmed.id);
  assert.equal(engine.recoveryRows(owner).find(r => r.id === turnArmed.id)?.stale, false);
  assert.equal(engine.countStaleRecoveries(owner), 2);

  // markToolRecoveryNeeded() refreshes activity timestamp on scope-flagged.
  const prepFlagged = engine.prepare("scope-flagged", owner, {
    contents: [
      user("flagged tool"),
      { role: "model", parts: [{ functionCall: { id: "call_flag_1", name: "read_file", args: { path: "f.txt" } } }] },
    ],
  });
  prepFlagged.markToolRecoveryNeeded();
  assert.equal(engine.recoveryRows(owner).find(r => r.id === turnFlagged.id)?.stale, false);
  assert.equal(engine.countStaleRecoveries(owner), 1);

  // dismissStale retires ONLY scope 1 (stale-tool) and preserves armed, flagged, fresh, and live scopes.
  const pruned = engine.dismissStale(owner);
  assert.deepEqual(pruned, { dismissed: 1 });
  assert.equal(engine.countStaleRecoveries(owner), 0);
  const remaining = engine.recoveryRows(owner);
  assert.equal(remaining.some(r => r.id === turnStale.id), false);
  assert.equal(remaining.some(r => r.id === turnArmed.id), true);
  assert.equal(remaining.some(r => r.id === turnFlagged.id), true);
  assert.equal(remaining.some(r => r.id === turnFresh.id), true);

  // Verify canonical abandonment of attempt, checkpoint, batch, and tools proof on scope 1.
  store.view(convStale.scope, owner, db => {
    assert.equal(db.get("attempt", turnStale.id)?.state, "abandoned");
    assert.equal(db.get("checkpoint", turnStale.id), undefined);
    const batch = db.get("batch", turnStale.id);
    assert.equal(batch?.state, "abandoned");
    assert.equal(batch?.value.calls, null);
    assert.deepEqual(batch?.value.members, []);
    assert.equal(batch?.value.reasoning, null);
    const [toolsRow] = db.list("tools", ["abandoned"]);
    assert.ok(toolsRow);
    assert.equal(toolsRow.value.value, undefined);
    assert.equal(toolsRow.value.issued.length, 1);
    assert.equal(typeof toolsRow.value.fingerprint, "string");
  });

  // scopeForChat still recognizes the abandoned tool group while replaying that tool result fails closed.
  assert.equal(engine.scopeForChat(owner, model, [[staleCall]], { acceptCopilotModel: true }), convStale.scope);
  const replayTurn = engine.prepare(convStale.scope, owner, {
    contents: [
      user("run stale"),
      { role: "model", parts: [{ functionCall: staleCall }] },
      { role: "user", parts: [{ functionResponse: { id: "call_stale_1", name: "read_file", response: { output: "ok" } } }] },
    ],
  }, [], false, undefined, { model, upstreamModel: "gemini-4-carbon" });
  assert.equal(replayTurn.verifyTools(replayTurn.request.contents[1].parts), null);
  assert.throws(
    () => antigravityToChat(replayTurn.request, { model: "gemini-4-carbon", verifyTools: replayTurn.verifyTools }),
    { statusCode: 400, code: "ccdx_antigravity_continuation_tool_origin" },
  );

  // Explicit single dismiss retires fresh recovery and second dismiss reports recovery_expired.
  engine.dismiss(owner, turnFresh.id);
  assert.equal(engine.recoveryRows(owner).some(r => r.id === turnFresh.id), false);
  assert.throws(() => engine.dismiss(owner, turnFresh.id), { code: "ccdx_antigravity_continuation_recovery_expired" });

  // Dismissed scope is unpinned and pruned once past 91-day retention window.
  clock = 200 * day;
  store.change("scope-trigger-prune", owner, db => { db.put("wire-model", "model", "verified", { id: model }); });
  assert.equal(store.view(convStale.scope, owner, db => db.get("attempt", turnStale.id)), undefined);

  turnLive.end();
});

test("fresher scopeAccessed protects an older tool_wait from stale classification and dismissStale pruning", t => {
  const { open } = fixture(t), owner = "owner";
  const day = 86_400_000;
  let clock = 100 * day;
  const store = open({ now: () => clock });
  const engine = createAntigravityContinuation(store, { now: () => clock });

  const turnCheckpointed = engine.prepare("scope-checkpointed", owner, { contents: [user("checkpointed tool")] });
  turnCheckpointed.begin({ messages: [{ role: "user", content: "checkpointed tool" }] });
  turnCheckpointed.finish([{ id: "call_cp_1", name: "read_file", args: { path: "cp.txt" } }]);
  turnCheckpointed.end();

  // Write a checkpoint 5 days later: attempt timestamps stay at day 100, while scopes.accessed advances to day 105.
  clock = 105 * day;
  store.change("scope-checkpointed", owner, db => {
    db.put("checkpoint", turnCheckpointed.id, "verified", { marker: "cp-1", messages: [{ role: "user", content: "checkpointed tool" }] });
  });

  // At day 108: attempt.finishedAt is 8d old (>= 7d), but scopeAccessed is only 3d old (< 7d).
  clock = 108 * day;
  assert.equal(engine.recoveryRows(owner).find(r => r.id === turnCheckpointed.id)?.stale, false);
  assert.equal(engine.countStaleRecoveries(owner), 0);
  assert.deepEqual(engine.dismissStale(owner), { dismissed: 0 });

  // Once scopeAccessed also crosses the 7d threshold (day 113, 8d after checkpoint), it becomes stale and prunable.
  clock = 113 * day;
  assert.equal(engine.recoveryRows(owner).find(r => r.id === turnCheckpointed.id)?.stale, true);
  assert.equal(engine.countStaleRecoveries(owner), 1);
  assert.deepEqual(engine.dismissStale(owner), { dismissed: 1 });
  assert.equal(engine.recoveryRows(owner).some(r => r.id === turnCheckpointed.id), false);
});

test("countStaleRecoveries streams with backlog > 20 and invalidates cache across local writes, peer writers, and clock transitions", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-ag-stale-cache-"));
  const day = 86_400_000;
  let clock = 100 * day;
  const owner = "github-credential:stale-cache-owner";
  const store = createAntigravityContinuationStore({ home: dir, env: {} }, { now: () => clock });
  const peerStore = createAntigravityContinuationStore({ home: dir, env: {} }, { now: () => clock });
  t.after(() => {
    store.close();
    peerStore.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  let scans = 0;
  const instrumentedStore = {
    ...store,
    countStaleRecoveries(...args) {
      scans += 1;
      return store.countStaleRecoveries(...args);
    },
  };
  const engine = createAntigravityContinuation(instrumentedStore, { now: () => clock });
  const peerEngine = createAntigravityContinuation(peerStore, { now: () => clock });

  // Seed 12 stale unsettled scopes at day 100, then 25 fresh unsettled scopes at day 106 (37 > 20).
  const staleIds = [];
  for (let i = 0; i < 12; i++) {
    const turn = engine.prepare(`scope-stale-${i}`, owner, { contents: [user(`stale-${i}`)] });
    turn.begin({ messages: [{ role: "user", content: `stale-${i}` }] });
    turn.headersReceived();
    turn.end();
    staleIds.push(turn.id);
  }
  clock = 106 * day;
  for (let i = 0; i < 25; i++) {
    const turn = engine.prepare(`scope-fresh-${i}`, owner, { contents: [user(`fresh-${i}`)] });
    turn.begin({ messages: [{ role: "user", content: `fresh-${i}` }] });
    turn.headersReceived();
    turn.end();
  }

  // At day 108: visible capped list has 20 fresh rows (0 stale), while total stale count is 12.
  clock = 108 * day;
  const visible = engine.recoveryRows(owner);
  assert.equal(visible.length, 20);
  assert.equal(visible.filter(r => r.stale).length, 0);

  assert.equal(engine.countStaleRecoveries(owner), 12);
  assert.equal(scans, 1);

  // Repeated calls before the next staleness boundary hit the cache without re-scanning SQLite.
  assert.equal(engine.countStaleRecoveries(owner), 12);
  clock = 112 * day;
  assert.equal(engine.countStaleRecoveries(owner), 12);
  assert.equal(scans, 1);

  // Advancing past the 7-day boundary of the 25 fresh rows invalidates the cache without any DB write.
  clock = 113 * day;
  assert.equal(engine.countStaleRecoveries(owner), 37);
  assert.equal(scans, 2);
  assert.equal(engine.countStaleRecoveries(owner), 37);
  assert.equal(scans, 2);

  // Moving back to day 108 invalidates the cache and returns 12.
  clock = 108 * day;
  assert.equal(engine.countStaleRecoveries(owner), 12);
  assert.equal(scans, 3);

  // External peer writer dismissing 2 stale recoveries invalidates via PRAGMA data_version.
  peerEngine.dismiss(owner, staleIds[0]);
  peerEngine.dismiss(owner, staleIds[1]);
  assert.equal(engine.countStaleRecoveries(owner), 10);
  assert.equal(scans, 4);
  assert.equal(engine.countStaleRecoveries(owner), 10);
  assert.equal(scans, 4);

  // External peer writer adding another stale recovery invalidates via PRAGMA data_version.
  const peerOldStore = createAntigravityContinuationStore({ home: dir, env: {} }, { now: () => 99 * day });
  try {
    const peerOldEngine = createAntigravityContinuation(peerOldStore, { now: () => 99 * day });
    const extra = peerOldEngine.prepare("scope-peer-stale", owner, { contents: [user("peer-stale")] });
    extra.begin({ messages: [{ role: "user", content: "peer-stale" }] });
    extra.headersReceived();
    extra.end();
  } finally {
    peerOldStore.close();
  }
  assert.equal(engine.countStaleRecoveries(owner), 11);
  assert.equal(scans, 5);

  // Local write invalidates cache immediately.
  engine.dismiss(owner, staleIds[2]);
  assert.equal(engine.countStaleRecoveries(owner), 10);
  assert.equal(scans, 6);
});

test("an interrupted turn after a functionResponse recovers when Antigravity appends a SYSTEM_MESSAGE suffix", t => {
  const { open } = fixture(t), owner = "owner", scope = "scope-sysmsg";
  const store = open(), engine = createAntigravityContinuation(store);
  const tools = [{ functionDeclarations: [{ name: "run_command" }] }];
  const prepare = contents => engine.prepare(scope, owner, { contents, tools }, [], true, undefined, { codeAssist: true });
  const convert = attempt => antigravityToChat(attempt.restoreSettledHistory(attempt.request), {
    model: "fixture-chat", verifyTools: parts => attempt.verifyTools(parts),
  }).chat;
  const authored = (text, time = "2026-12-24T10:05:59+08:00") => user(
    `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${time}.\n</ADDITIONAL_METADATA>`,
  );
  const preamble = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";
  const sysMsg = `${preamble}\n\n<SYSTEM_MESSAGE>\n[Message] task-501 finished with exit code 1.\n</SYSTEM_MESSAGE>`;

  const prefix = [
    user("confirmed context 1"),
    modelText("ack 1"),
    user("confirmed context 2"),
    modelText("ack 2"),
    user("run the background command"),
  ];
  const call = { id: "call_bg_501", name: "run_command", args: { CommandLine: "gh auth status" } };
  const callTurn = { role: "model", parts: [{ functionCall: call }] };
  const originalOutput = "Tool is running as a background task with task id: task-501\nLog output:\nok\r\n";
  const resultTurn = { role: "user", parts: [{ functionResponse: { id: call.id, name: call.name, response: { output: originalOutput } } }] };

  const first = prepare(prefix);
  first.begin(convert(first), undefined, { requestId: "req-1" });
  first.finish([call]);

  // Turn after background task tool response enters unknown state (no tools issued, no replyNotDelivered).
  const interrupted = prepare([...prefix, callTurn, resultTurn]);
  interrupted.begin(convert(interrupted), undefined, { requestId: "req-2" });
  interrupted.headersReceived();
  interrupted.end();

  // Antigravity appends <SYSTEM_MESSAGE> directly onto the trailing functionResponse output.
  const mutatedResult = {
    role: "user",
    parts: [{ functionResponse: { id: call.id, name: call.name, response: { output: `${originalOutput}\n\n${sysMsg}` } } }],
  };

  // 1) Wakeup turn with only the mutated functionResponse still asks for a new user message.
  assert.throws(() => prepare([...prefix, callTurn, mutatedResult]), {
    code: "ccdx_antigravity_continuation_outcome_unknown",
    reconnectRequestId: "req-2",
  });

  // 2) Tampering with original tool output before <SYSTEM_MESSAGE> is still rejected.
  const fresh = authored("这是怎么了", "2026-12-24T10:05:59+08:00");
  const tamperedPrefix = structuredClone(mutatedResult);
  tamperedPrefix.parts[0].functionResponse.response.output = `TAMPERED\n\n${sysMsg}`;
  assert.throws(() => prepare([...prefix, callTurn, tamperedPrefix, fresh]), {
    code: "ccdx_antigravity_continuation_history_unverified",
  });

  // 3) Arbitrary non-SYSTEM_MESSAGE suffix is still rejected.
  const nonSysSuffix = structuredClone(resultTurn);
  nonSysSuffix.parts[0].functionResponse.response.output = `${originalOutput}\n\nArbitrary extra text`;
  assert.throws(() => prepare([...prefix, callTurn, nonSysSuffix, fresh]), {
    code: "ccdx_antigravity_continuation_history_unverified",
  });

  // 4) Unframed user message recovers text-only; framed App turn recovers with full tools.
  const unframed = prepare([...prefix, callTurn, mutatedResult, user("continue without framing")]);
  assert.equal(unframed.recovering.id, interrupted.id);
  assert.equal(unframed.recovering.normalTools, false);
  assert.equal(unframed.request.toolConfig.functionCallingConfig.mode, "NONE");

  const resumed = prepare([...prefix, callTurn, mutatedResult, authored("earlier failed msg", "2026-12-24T10:05:59+08:00"), fresh]);
  assert.equal(resumed.recovering.id, interrupted.id);
  assert.equal(resumed.recovering.normalTools, true);
  assert.deepEqual(resumed.request.tools, tools);
  assert.equal(resumed.request.toolConfig, undefined);
  assert.deepEqual(resumed.request.contents, [
    ...prefix,
    callTurn,
    resultTurn,
    { role: "user", parts: [{ text: sysMsg }] },
    fresh,
  ]);
  resumed.begin(convert(resumed), undefined, { requestId: "req-3" });
  resumed.finish([]);

  // 5) Subsequent normal turn keeps projecting the split cleanly without tool_result_conflict.
  const followUp = authored("继续提交 PR", "2026-12-24T10:06:30+08:00");
  const next = prepare([...prefix, callTurn, mutatedResult, authored("earlier failed msg", "2026-12-24T10:05:59+08:00"), fresh, modelText("已恢复"), followUp]);
  assert.deepEqual(next.request.contents, [
    ...prefix,
    callTurn,
    resultTurn,
    { role: "user", parts: [{ text: sysMsg }] },
    fresh,
    modelText("已恢复"),
    followUp,
  ]);
  next.begin(convert(next), undefined, { requestId: "req-4" });
  next.finish([]);

  // 6) Compaction dropping early turns still locates and applies the splitSystemMessage rewrite.
  const compacted = prepare([
    user("compacted summary"),
    ...prefix.slice(2),
    callTurn,
    mutatedResult,
    authored("earlier failed msg", "2026-12-24T10:05:59+08:00"),
    fresh,
    modelText("已恢复"),
    followUp,
    modelText("done"),
    authored("post-compaction check", "2026-12-24T10:07:00+08:00"),
  ]);
  assert.equal(compacted.request.contents[5].parts[0].functionResponse.response.output, originalOutput);
  assert.equal(compacted.request.contents[6].parts[0].text, sysMsg);
  compacted.begin(convert(compacted), undefined, { requestId: "req-5" });
  compacted.finish([]);

  // 7) Multiple concatenated <SYSTEM_MESSAGE> blocks + compacted tail recovery before recovery turn.
  const scope2 = "scope-sysmsg-compacted";
  const prepare2 = contents => engine.prepare(scope2, owner, { contents, tools }, [], true, undefined, { codeAssist: true });
  const first2 = prepare2(prefix);
  first2.begin(convert(first2), undefined, { requestId: "req-c1" });
  first2.finish([call]);
  const interrupted2 = prepare2([...prefix, callTurn, resultTurn]);
  interrupted2.begin(convert(interrupted2), undefined, { requestId: "req-c2" });
  interrupted2.headersReceived();
  interrupted2.end();
  const sysMsg2 = `${preamble}\n\n<SYSTEM_MESSAGE>\n[Message] task-502 finished.\n</SYSTEM_MESSAGE>`;
  const doubleMutated = {
    role: "user",
    parts: [{ functionResponse: { id: call.id, name: call.name, response: { output: `${originalOutput}\n\n${sysMsg}\n\n${sysMsg2}` } } }],
  };
  const compactedFresh = authored("compacted recovery", "2026-12-24T10:08:00+08:00");
  // Drop first 2 turns of prefix so checkpoint(7) no longer matches, forcing tail(3) match.
  const compactedResumed = prepare2([prefix[2], prefix[3], prefix[4], callTurn, doubleMutated, compactedFresh]);
  assert.equal(compactedResumed.recovering.id, interrupted2.id);
  assert.equal(compactedResumed.recovering.normalTools, false);
  assert.equal(compactedResumed.request.contents[4].parts[0].functionResponse.response.output, originalOutput);
  assert.equal(compactedResumed.request.contents[5].parts[0].text, `${sysMsg}\n\n${sysMsg2}`);
  compactedResumed.begin(convert(compactedResumed), undefined, { requestId: "req-c3" });
  compactedResumed.finish([]);
});

function createLegacyContinuationDb(options, { wal = true, autoVacuum = "NONE" } = {}) {
  const file = path.join(path.dirname(accessSettingsPath(options)), "antigravity-continuation.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`PRAGMA auto_vacuum = ${autoVacuum};`);
    if (wal) {
      writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    }
    writer.exec("CREATE TABLE records (id INTEGER PRIMARY KEY, body TEXT);");
    writer.exec("INSERT INTO records VALUES (1, 'base-row');");
    if (wal) {
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      writer.exec("INSERT INTO records VALUES (2, 'wal-only-row');");
      // Opening and closing a read-only handle after closing writer keeps uncheckpointed WAL frames on disk.
      const reader = new DatabaseSync(file, { readOnly: true });
      try {
        reader.prepare("SELECT COUNT(*) AS count FROM records").get();
      } finally {
        writer.close();
        reader.close();
      }
      return file;
    }
  } finally {
    try { writer.close(); } catch {}
  }
  return file;
}

test("migrateAntigravityContinuationStorage snapshots WAL data into a 0o600 backup before migrating and cleans up on success", t => {
  const { options } = fixture(t);
  const file = createLegacyContinuationDb(options, { wal: true, autoVacuum: "NONE" });
  const dir = path.dirname(file);
  assert.ok(fs.statSync(file + "-wal").size > 0, "fixture should have uncheckpointed WAL frames");

  let observedBackupPath = null;
  let observedBackupMode = null;
  let observedBackupRows = null;
  let observedSourceAutoVacuumBeforeMutate = null;

  const result = migrateAntigravityContinuationStorage(options, {
    beforeMutate({ backupPath }) {
      observedBackupPath = backupPath;
      const stat = fs.lstatSync(backupPath);
      assert.equal(stat.isFile(), true);
      assert.ok(stat.size > 0);
      if (process.platform !== "win32") {
        observedBackupMode = stat.mode & 0o777;
      }
      const backupDb = new DatabaseSync(backupPath, { readOnly: true });
      try {
        observedBackupRows = backupDb.prepare("SELECT id, body FROM records ORDER BY id").all();
      } finally {
        backupDb.close();
      }
      const sourceDb = new DatabaseSync(file, { readOnly: true });
      try {
        observedSourceAutoVacuumBeforeMutate = sourceDb.prepare("PRAGMA auto_vacuum").get().auto_vacuum;
      } finally {
        sourceDb.close();
      }
    },
  });

  assert.equal(result.status, "fixed_verified");
  assert.equal(result.changed, true);
  assert.equal(result.autoVacuum, 2);
  assert.equal(result.backupPath, null);
  assert.ok(observedBackupPath, "pre-migration backup must be created before mutation");
  if (process.platform !== "win32") {
    assert.equal(observedBackupMode, 0o600);
  }
  assert.equal(observedSourceAutoVacuumBeforeMutate, 0, "source DB must remain unmutated until after backup completes");
  assert.deepEqual(observedBackupRows.map(r => [r.id, r.body]), [
    [1, "base-row"],
    [2, "wal-only-row"],
  ]);
  assert.equal(fs.existsSync(observedBackupPath), false, "temporary backup file must be removed after verified migration");
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes("pre-migrate-backup")), []);

  const verifyDb = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(verifyDb.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
    assert.deepEqual(verifyDb.prepare("SELECT id, body FROM records ORDER BY id").all().map(r => [r.id, r.body]), [
      [1, "base-row"],
      [2, "wal-only-row"],
    ]);
  } finally {
    verifyDb.close();
  }

  // No-op paths (auto_vacuum=2 without compact, and auto_vacuum=FULL) must not create backups.
  let noOpCalled = false;
  const unchanged = migrateAntigravityContinuationStorage(options, {
    beforeMutate() { noOpCalled = true; },
  });
  assert.equal(unchanged.status, "unchanged");
  assert.equal(unchanged.backupPath, null);
  assert.equal(noOpCalled, false);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes("pre-migrate-backup")), []);

  const fullFixture = fixture(t);
  const fullFile = createLegacyContinuationDb(fullFixture.options, { wal: false, autoVacuum: "FULL" });
  const preserved = migrateAntigravityContinuationStorage(fullFixture.options, {
    beforeMutate() { noOpCalled = true; },
  });
  assert.equal(preserved.status, "preserved");
  assert.equal(preserved.autoVacuum, 1);
  assert.equal(preserved.backupPath, null);
  assert.equal(noOpCalled, false);
  assert.deepEqual(fs.readdirSync(path.dirname(fullFile)).filter(name => name.includes("pre-migrate-backup")), []);
});

test("migrateAntigravityContinuationStorage fails closed with backup_failed when pre-migration backup cannot be created", t => {
  const { options } = fixture(t);
  const file = createLegacyContinuationDb(options, { wal: true, autoVacuum: "NONE" });
  const dir = path.dirname(file);

  // 1. Missing parent directory for backupPath fails closed without mutating source DB.
  const missingTarget = path.join(dir, "nonexistent-dir", "backup.sqlite");
  let mutated = false;
  const missingRes = migrateAntigravityContinuationStorage(options, {
    backupPath: missingTarget,
    beforeMutate() { mutated = true; },
  });
  assert.equal(missingRes.status, "backup_failed");
  assert.equal(missingRes.changed, false);
  assert.equal(missingRes.autoVacuum, 0);
  assert.equal(missingRes.afterBytes, missingRes.beforeBytes);
  assert.equal(missingRes.backupPath, null);
  assert.equal(mutated, false);

  // 2. Existing file at backupPath fails closed and does not clobber or delete the existing file.
  const sentinel = path.join(dir, "existing-sentinel.sqlite");
  fs.writeFileSync(sentinel, "do-not-overwrite", { mode: 0o600 });
  const collisionRes = migrateAntigravityContinuationStorage(options, {
    backupPath: sentinel,
    beforeMutate() { mutated = true; },
  });
  assert.equal(collisionRes.status, "backup_failed");
  assert.equal(collisionRes.changed, false);
  assert.equal(collisionRes.autoVacuum, 0);
  assert.equal(collisionRes.backupPath, null);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "do-not-overwrite");
  assert.equal(mutated, false);

  // 3. Read-only parent directory on non-root POSIX fails closed with default backup path.
  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    const roFixture = fixture(t);
    const roFile = createLegacyContinuationDb(roFixture.options, { wal: false, autoVacuum: "NONE" });
    const roDir = path.dirname(roFile);
    fs.chmodSync(roDir, 0o500);
    try {
      const roRes = migrateAntigravityContinuationStorage(roFixture.options, {
        beforeMutate() { mutated = true; },
      });
      assert.equal(roRes.status, "backup_failed");
      assert.equal(roRes.changed, false);
      assert.equal(roRes.autoVacuum, 0);
      assert.equal(roRes.afterBytes, roRes.beforeBytes);
      assert.equal(roRes.backupPath, null);
      assert.equal(mutated, false);
    } finally {
      fs.chmodSync(roDir, 0o700);
    }
    assert.deepEqual(fs.readdirSync(roDir).filter(name => name.includes("pre-migrate-backup")), []);
    const roVerify = new DatabaseSync(roFile, { readOnly: true });
    try {
      assert.equal(roVerify.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 0);
      assert.deepEqual(roVerify.prepare("SELECT id, body FROM records ORDER BY id").all().map(r => [r.id, r.body]), [
        [1, "base-row"],
      ]);
    } finally {
      roVerify.close();
    }
  }

  // Verify source DB is completely unchanged and no partial backup files remain.
  assert.equal(inspectAntigravityContinuationStorage(options).autoVacuum, 0);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes("pre-migrate-backup")), []);
  const verifyDb = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(verifyDb.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 0);
    assert.deepEqual(verifyDb.prepare("SELECT id, body FROM records ORDER BY id").all().map(r => [r.id, r.body]), [
      [1, "base-row"],
      [2, "wal-only-row"],
    ]);
  } finally {
    verifyDb.close();
  }

  // 4. Compaction (auto_vacuum=2, compact: true) also fails closed when backup creation fails.
  const compactFixture = fixture(t);
  const compactFile = createLegacyContinuationDb(compactFixture.options, { wal: true, autoVacuum: "INCREMENTAL" });
  const compactRes = migrateAntigravityContinuationStorage(compactFixture.options, {
    compact: true,
    backupPath: path.join(path.dirname(compactFile), "missing-dir", "compact-backup.sqlite"),
    beforeMutate() { mutated = true; },
  });
  assert.equal(compactRes.status, "backup_failed");
  assert.equal(compactRes.changed, false);
  assert.equal(compactRes.autoVacuum, 2);
  assert.equal(compactRes.backupPath, null);
  assert.equal(mutated, false);

  // 5. Mid-backup SQLite failure (corrupt data page during VACUUM INTO) cleans up partial backup and fails closed.
  const corruptFixture = fixture(t);
  const corruptFile = path.join(path.dirname(accessSettingsPath(corruptFixture.options)), "antigravity-continuation.sqlite");
  fs.mkdirSync(path.dirname(corruptFile), { recursive: true, mode: 0o700 });
  const cdb = new DatabaseSync(corruptFile);
  cdb.exec("PRAGMA auto_vacuum = NONE; CREATE TABLE records (id INTEGER PRIMARY KEY, body TEXT);");
  const ins = cdb.prepare("INSERT INTO records VALUES (?, ?)");
  for (let i = 0; i < 40; i++) ins.run(i, "z".repeat(500));
  cdb.close();
  const fd = fs.openSync(corruptFile, "r+");
  try {
    fs.writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, 8192);
  } finally {
    fs.closeSync(fd);
  }
  const corruptRes = migrateAntigravityContinuationStorage(corruptFixture.options);
  assert.equal(corruptRes.status, "backup_failed");
  assert.equal(corruptRes.changed, false);
  assert.equal(corruptRes.autoVacuum, 0);
  assert.equal(corruptRes.backupPath, null);
  assert.deepEqual(fs.readdirSync(path.dirname(corruptFile)).filter(name => name.includes("pre-migrate-backup")), []);
});

test("migrateAntigravityContinuationStorage preserves intact readable backup on post-backup migration failure", t => {
  const { options } = fixture(t);
  const file = createLegacyContinuationDb(options, { wal: true, autoVacuum: "NONE" });

  const failed = migrateAntigravityContinuationStorage(options, {
    beforeMutate() {
      throw new Error("simulated post-backup vacuum failure");
    },
  });
  assert.equal(failed.status, "needs_review");
  assert.equal(failed.changed, false);
  assert.equal(typeof failed.backupPath, "string");
  assert.ok(fs.existsSync(failed.backupPath), "verified pre-migration backup must remain on disk on failure");
  const stat = fs.lstatSync(failed.backupPath);
  assert.equal(stat.isFile(), true);
  assert.ok(stat.size > 0);
  if (process.platform !== "win32") {
    assert.equal(stat.mode & 0o777, 0o600);
  }

  const backupDb = new DatabaseSync(failed.backupPath, { readOnly: true });
  try {
    assert.deepEqual(backupDb.prepare("SELECT id, body FROM records ORDER BY id").all().map(r => [r.id, r.body]), [
      [1, "base-row"],
      [2, "wal-only-row"],
    ]);
  } finally {
    backupDb.close();
  }

  const sourceDb = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(sourceDb.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 0);
    assert.deepEqual(sourceDb.prepare("SELECT id, body FROM records ORDER BY id").all().map(r => [r.id, r.body]), [
      [1, "base-row"],
      [2, "wal-only-row"],
    ]);
  } finally {
    sourceDb.close();
  }
});

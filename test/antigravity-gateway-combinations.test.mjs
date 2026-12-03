import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { createAntigravityRuntime } from "../src/antigravity-runtime.mjs";
import { createAntigravityContinuationStore } from "../src/antigravity-continuation-store.mjs";
import { createSourceAdmission } from "../src/source-admission.mjs";
import { SOURCE_HTTP_CONTEXT } from "../src/source-response.mjs";
import { sourceTransport } from "../src/source-transport.mjs";
import { githubTokenFingerprint } from "../src/github-identity.mjs";
import { writeGithubTokenMetadata } from "../src/auth-credentials.mjs";

const copilotModel = "ccdx-copilot-gemini-4-carbon-high";
const nativeSource = "api_fixture", nativeProfile = "native-fixture-profile", nativeModel = "fixture-native";
const nativeAlias = "ccdx-gemini-" + nativeSource + "-" + nativeModel;
const catalog = { data: [{ id: "gemini-4-carbon", supported_endpoints: ["/chat/completions"], capabilities: { supports: { reasoning_effort: ["high"] } } }] };
const user = text => ({ role: "user", parts: [{ text }] });
const assistant = text => ({ role: "model", parts: [{ text }] });
const cpReply = text => Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
const cpCalls = calls => Response.json({ choices: [{ message: { tool_calls: calls }, finish_reason: "tool_calls" }] });
const frame = value => "data: " + JSON.stringify(value) + "\n\n";
const candidate = (index, text, finishReason) => ({ candidates: [{ index, content: assistant(text), finishReason }] });
const credential = token => "github-credential:" + githubTokenFingerprint(token);
const issuedCalls = response => JSON.parse(response.text).candidates[0].content.parts.flatMap(part => part.functionCall ? [part.functionCall] : []);
const receipt = ({ id, name }) => ({ role: "user", parts: [{ functionResponse: { id, name, response: { ok: true } } }] });
const tools = names => [{ functionDeclarations: names.map(name => ({ name })) }];
const toolIds = body => body.messages.filter(message => message.role === "tool").map(message => message.tool_call_id);

function fixture(t, { chat, gemini, readToken = () => "synthetic-gateway-test" } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "ccdx-gateway-combinations-")), env = {};
  const journal = createAntigravityContinuationStore({ home, env });
  let runtime, listener;
  const options = { home, env, readToken, models: () => catalog, client: { chatCompletions: chat }, recordUsageFn() {},
    nativeSources: () => [{ id: nativeSource, name: "Fixture", models: [{ id: nativeModel }] }],
    getSource: () => ({ profileId: () => nativeProfile, client: { gemini } }),
    applicationControl: { snapshot: () => ({}), check: async () => {},
      openStandaloneAntigravity: async prepare => { listener = await prepare({ version: "2.37.0" });return { status: "opened" }; } },
  };
  t.after(() => { runtime?.close();journal.close();rmSync(home, { recursive: true, force: true }); });
  const wire = (route, value, onData) => new Promise((resolve, reject) => {
    const env = listener.environment;
    const req = httpsRequest(new URL(route, env.AGY_LLM_GATEWAY_URL),
      { ca: readFileSync(env.AGY_LLM_GATEWAY_CA_CERT), agent: false, method: value ? "POST" : "GET",
        signal: AbortSignal.timeout(6000),
        headers: { authorization: "Bearer " + env.AGY_LLM_GATEWAY_API_KEY, ...(value ? { "content-type": "application/json" } : {}) } }, response => {
        let text = "";response.setEncoding("utf8");response.on("data", chunk => { text += chunk;onData?.(text); });
        response.once("aborted", () => resolve({ status: response.statusCode, text, interrupted: true }));
        response.on("error", error => { if (!response.aborted) reject(error); });
        response.on("end", () => resolve({ status: response.statusCode, text, interrupted: false }));
      });
    req.on("error", reject);req.end(value ? JSON.stringify(value) : undefined);
  });
  const generation = (alias, method, input, onData) => wire("/v1beta/" + alias + ":" + method, input, onData);
  return { home, journal, async boot() {
    runtime?.close();
    runtime = createAntigravityRuntime(options);
    await runtime.action({ action: "enable", accept_background_copilot: true });
    await runtime.action({ action: "models", native_source: nativeSource });
    await runtime.action({ action: "gateway-open" });
    const aliases = JSON.parse((await wire("/v1beta/models")).text).models.map(model => model.name);
    const native = aliases.find(alias => alias.startsWith("models/ccdx-gemini-"));
    assert.ok(native && aliases.includes("models/" + copilotModel));
    return { copilot: (input, stream = false, onData) => generation("models/" + copilotModel, stream ? "streamGenerateContent" : "generateContent", input, onData),
      gemini: (input, stream = false) => generation(native, stream ? "streamGenerateContent" : "generateContent", input) };
  } };
}

function journalFor(journal, owner, model, ids) {
  const identity = journal.conversation(owner, model, ids);
  return journal.view(identity.scope, owner, db => ({
    ...identity, attempts: db.list("attempt").map(row => row.state), receipts: db.list("submitted"),
  }));
}

test("the standalone gateway restores repeated idless tools after restarting its listener", async t => {
  const token = "fixture-repeated-history", dispatched = [];
  const f = fixture(t, { readToken: () => token, chat: async (body, options) => {
    await options.onUpstreamStart();dispatched.push(body);
    if (dispatched.length <= 2) return cpCalls([{ id: `status-${dispatched.length}`, type: "function",
      function: { name: "manage_task", arguments: '{"Action":"status","TaskId":"fixture"}' } }]);
    return cpReply("continued after restart");
  } });
  let gateway = await f.boot();
  const sessionId = "repeated-idless-history", contents = [user("check status")];
  const request = () => ({ sessionId, contents, tools: tools(["manage_task"]) });
  for (const [index, result] of [[1, "running"], [2, "done"]]) {
    const reply = await gateway.copilot(request());
    assert.equal(reply.status, 200, reply.text);
    const [call] = issuedCalls(reply);
    assert.equal(call.id, `status-${index}`);
    contents.push({ role: "model", parts: [{ functionCall: { name: call.name, args: call.args } }] },
      { role: "user", parts: [{ functionResponse: { name: call.name, response: { result } } }] });
  }
  gateway = await f.boot();
  const resumed = await gateway.copilot(request());
  assert.equal(resumed.status, 200, resumed.text);
  assert.match(resumed.text, /continued after restart/);
  assert.deepEqual(toolIds(dispatched.at(-1)), ["status-1", "status-2"]);
  const replay = await gateway.copilot(request());
  assert.equal(replay.status, 409);
  assert.equal(dispatched.length, 3);
  const state = journalFor(f.journal, credential(token), copilotModel, ["session:" + sessionId]);
  assert.deepEqual(state.attempts, ["complete", "complete", "complete"]);
  assert.equal(state.receipts.length, 2);
  f.journal.change(state.scope, credential(token), db => db.remove("submitted", f.journal.fingerprint("submitted-call", "status-2")));
  const missingReceipt = structuredClone(request());
  missingReceipt.contents.at(-1).parts[0].functionResponse.response.result = "unverified historical result";
  missingReceipt.contents.push(assistant("continued after restart"), user("continue"));
  const refused = await gateway.copilot(missingReceipt);
  assert.equal(refused.status, 409, refused.text);
  assert.match(refused.text, /could not verify the submitted result/);
  assert.equal(dispatched.length, 3);
});

test("known incomplete Copilot turns preserve their terminal without issuing partial tools", async t => {
  const token = "fixture-copilot-incomplete", dispatched = [];
  const partial = { id: "partial-tool", type: "function", function: { name: "lookup", arguments: '{"unfinished":' } };
  const f = fixture(t, { readToken: () => token, chat: async (body, options) => {
    await options.onUpstreamStart();dispatched.push(body);
    const finish_reason = body.messages.at(-1).content;
    if (finish_reason === "continue") return body.stream
      ? new Response(frame({ choices: [{ delta: { content: "continued" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n")
      : cpReply("continued");
    if (!body.stream) return Response.json({ choices: [{ message: { content: "partial answer", tool_calls: [partial] }, finish_reason }] });
    return new Response(frame({ choices: [{ delta: { content: "partial answer", tool_calls: [{ ...partial, index: 0 }] }, finish_reason }] })
      + "data: [DONE]\n\n");
  } });
  const gateway = await f.boot();
  for (const stream of [false, true]) for (const [reason, terminal] of [["length", "MAX_TOKENS"], ["content_filter", "SAFETY"]]) {
    const sessionId = `${reason}-${stream}`, ids = ["session:" + sessionId];
    const request = { sessionId, contents: [user(reason)], tools: tools(["lookup"]) };
    const before = dispatched.length;
    const first = await gateway.copilot(request, stream);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.interrupted, false);
    assert.match(first.text, new RegExp(`"finishReason":"${terminal}"`));
    assert.match(first.text, /partial answer/);
    assert.doesNotMatch(first.text, /functionCall|partial-tool/);
    assert.equal((await gateway.copilot(request, stream)).status, 409);
    assert.equal(dispatched.length, before + 1);
    const next = await gateway.copilot({ ...request, contents: [...request.contents, assistant("partial answer"), user("continue")] }, stream);
    assert.equal(next.status, 200, next.text);
    assert.match(next.text, /continued/);
    assert.equal(dispatched.length, before + 2);
    const state = journalFor(f.journal, credential(token), copilotModel, ids);
    assert.deepEqual(state.attempts, ["complete", "complete"]);
    assert.deepEqual(state.receipts, []);
  }
});

test("Gemini's omitted candidate index counts as zero when both candidates finish", async t => {
  const f = fixture(t, { gemini: async (_body, options) => {
    await options.onUpstreamStart();
    return new Response(frame(candidate(undefined, "first candidate", "STOP")) + frame(candidate(1, "second candidate", "STOP")),
      { headers: { "content-type": "text/event-stream" } });
  } });
  const gateway = await f.boot(), sessionId = "default-candidate-index";
  const reply = await gateway.gemini({ sessionId, contents: [user("two answers")], generationConfig: { candidateCount: 2 } }, true);
  assert.equal(reply.status, 200);
  assert.equal(reply.interrupted, false);
  assert.match(reply.text, /first candidate/);
  assert.match(reply.text, /second candidate/);
  assert.deepEqual(journalFor(f.journal, nativeProfile, nativeAlias, ["session:" + sessionId]).attempts, ["complete"]);
});

test("pre-dispatch queue refusal frees source selection, and a dispatched request establishes it", async t => {
  const admission = createSourceAdmission({ initialLimit: 1, maxQueued: 0 });
  const descriptor = () => ({ source: "github", account: "fixture" });
  const occupied = Promise.withResolvers(), held = admission.run(descriptor(), () => occupied.promise, { bytes: 0, bodyText: "" });
  t.after(() => { occupied.resolve(Response.json({}));admission.close(); });
  let copilotDispatches = 0, nativeDispatches = 0;
  const token = "synthetic-queue-credential";
  const f = fixture(t, { readToken: () => token,
    chat: (body, options) => sourceTransport({ ...options, [SOURCE_HTTP_CONTEXT]: { scheduler: admission, descriptor } },
      { model: body.model, bodyText: "fixture", bodyBytes: 7, args: [], send() { copilotDispatches++;return cpReply("copilot reply"); } }),
    gemini: async (_body, options) => { await options.onUpstreamStart();nativeDispatches++;return Response.json(candidate(0, "native reply", "STOP")); },
  });
  const gateway = await f.boot(), sessionId = "queue-before-source-binding", ids = ["session:" + sessionId];
  const initial = { sessionId, contents: [user("first input")] };
  const failed = await gateway.copilot(initial);
  assert.equal(failed.status, 503, failed.text);assert.match(failed.text, /ccdx_source_queue_full/);
  assert.equal(copilotDispatches, 0);assert.equal(nativeDispatches, 0);
  assert.deepEqual(journalFor(f.journal, credential(token), copilotModel, ids).attempts, []);
  const accepted = await gateway.gemini(initial);
  assert.equal(accepted.status, 200, accepted.text);
  assert.match(accepted.text, /native reply/);assert.doesNotMatch(accepted.text, /functionCall/);
  assert.equal(nativeDispatches, 1);
  assert.deepEqual(journalFor(f.journal, nativeProfile, nativeAlias, ids).attempts, ["complete"]);
  assert.deepEqual(journalFor(f.journal, nativeProfile, nativeAlias, ids).receipts, []);
  occupied.resolve(Response.json({}));await (await held).text();
  const wrongSource = await gateway.copilot({ ...initial, contents: [user("continue")] });
  assert.equal(wrongSource.status, 409, wrongSource.text);assert.match(wrongSource.text, /ccdx_conversation_source_changed/);
  assert.equal(copilotDispatches, 0);assert.equal(nativeDispatches, 1);
  assert.deepEqual(journalFor(f.journal, credential(token), copilotModel, ids).attempts, []);
});

test("account verification and credential rotation keep both originally issued conversation identifiers", async t => {
  let token = "synthetic-prior-credential";
  const sent = [];
  const f = fixture(t, { readToken: () => token,
    chat: async (body, options) => {
      await options.onUpstreamStart();sent.push(body);
      return sent.length === 1 ? cpCalls([{ id: "issued-before-verification", function: { name: "lookup", arguments: "{}" } }]) : cpReply("continued");
    },
  });
  let gateway = await f.boot();
  const sessionId = "known-session", labels = { root_cascade_id: "known-root" };
  const initial = { sessionId, labels, contents: [user("fixture")], tools: tools(["lookup"]) };
  const original = await gateway.copilot(initial);
  assert.equal(original.status, 200, original.text);
  const [call] = issuedCalls(original);
  assert.equal(call.id, "issued-before-verification");
  const old = journalFor(f.journal, credential(token), copilotModel, ["session:" + sessionId]);
  assert.deepEqual(old.attempts, ["tool_wait"]);assert.equal(sent.length, 1);
  writeGithubTokenMetadata({ login: "fixture-owner", id: 942 }, f.home, token);
  const withReceipt = [...initial.contents, { role: "model", parts: [{ functionCall: call }] }, receipt(call)];
  const migrated = await gateway.copilot({ sessionId, tools: initial.tools, contents: withReceipt });
  assert.equal(migrated.status, 200, migrated.text);
  assert.deepEqual(toolIds(sent[1]), [call.id]);
  const account = "github-account:942", afterMigration = journalFor(f.journal, account, copilotModel, ["session:" + sessionId]);
  assert.equal(afterMigration.scope, old.scope);assert.deepEqual(afterMigration.attempts, ["complete", "complete"]);
  assert.equal(afterMigration.receipts.length, 1);
  token = "synthetic-renewed-credential";
  writeGithubTokenMetadata({ login: "fixture-owner", id: 942 }, f.home, token);
  gateway = await f.boot();
  const continued = { labels, tools: initial.tools, contents: [...withReceipt, assistant("continued"), user("new turn")] };
  const result = await gateway.copilot(continued);
  assert.equal(result.status, 200, result.text);assert.match(result.text, /continued/);
  assert.deepEqual(toolIds(sent[2]), [call.id]);
  assert.equal((await gateway.copilot(continued)).status, 409);
  const afterRotation = journalFor(f.journal, account, copilotModel, ["cascade:" + labels.root_cascade_id]);
  assert.equal(afterRotation.scope, old.scope);assert.deepEqual(afterRotation.attempts, ["complete", "complete", "complete"]);
  assert.deepEqual(afterRotation.receipts, afterMigration.receipts);
  token = "synthetic-unrelated-credential";
  writeGithubTokenMetadata({ login: "other-owner", id: 943 }, f.home, token);
  const unauthorized = await gateway.copilot({ labels, contents: [user("other account")] });
  assert.equal(unauthorized.status, 409, unauthorized.text);assert.equal(sent.length, 3);
});

test("recovered parallel tool history remains usable after later compaction", async t => {
  const sent = [], token = "synthetic-recovery-credential";
  const f = fixture(t, { readToken: () => token,
    chat: async (body, options) => {
      await options.onUpstreamStart();sent.push(body);
      return sent.length === 1 ? cpCalls([
        { id: "kept", function: { name: "lookup", arguments: "{}" } },
        { id: "retired", function: { name: "inspect", arguments: "{}" } },
      ]) : cpReply("from confirmed progress");
    },
  });
  const gateway = await f.boot(), owner = credential(token);
  const contents = Array.from({ length: 103 }, (_, index) => index % 2 ? assistant("model " + index) : user("input " + index));
  for (const legacy of [false, true]) {
    sent.length = 0;
    const sessionId = "completed-recovery-" + legacy, ids = ["session:" + sessionId];
    const initial = { sessionId, contents, tools: tools(["lookup", "inspect"]) };
    const original = await gateway.copilot(initial);
    assert.equal(original.status, 200, original.text);
    const calls = issuedCalls(original);
    assert.deepEqual(calls.map(call => call.id), ["kept", "retired"]);
    const recoveredHistory = [{ role: "model", parts: calls.map(functionCall => ({ functionCall })) }, receipt(calls[0]), user("interrupt")];
    const recovered = await gateway.copilot({ ...initial, contents: [...contents, ...recoveredHistory] });
    assert.equal(recovered.status, 200, recovered.text);assert.deepEqual(toolIds(sent[1]), ["kept"]);
    const before = journalFor(f.journal, owner, copilotModel, ids);
    assert.deepEqual(before.attempts, ["abandoned", "complete"]);assert.equal(before.receipts.length, 1);
    if (legacy) f.journal.change(before.scope, owner, db => {
      const row = db.list("rewrite")[0], { window, ...prior } = row.value;
      db.put("rewrite", row.id, row.state, prior);
    });
    const compacted = { ...initial, contents: [user("summarized"), ...contents.slice(-3), ...recoveredHistory,
      assistant("from confirmed progress"), user("continue after compaction")] };
    const tampered = structuredClone(compacted);
    tampered.contents[5].parts[0].functionResponse.response.ok = false;
    assert.equal((await gateway.copilot(tampered)).status, 400);
    const ambiguous = { ...compacted, contents: [...compacted.contents.slice(0, -1), ...contents.slice(-3),
      ...recoveredHistory, assistant("from confirmed progress"), user("ambiguous history")] };
    assert.equal((await gateway.copilot(ambiguous)).status, 409);
    assert.equal(sent.length, 2);
    const next = await gateway.copilot(compacted);
    assert.equal(next.status, 200, next.text);assert.match(next.text, /from confirmed progress/);
    assert.deepEqual(toolIds(sent[2]), ["kept"]);
    assert.equal((await gateway.copilot(compacted)).status, 409);
    const after = journalFor(f.journal, owner, copilotModel, ids);
    assert.deepEqual(after.attempts, ["abandoned", "complete", "complete"]);
    assert.deepEqual(after.receipts, before.receipts);
    assert.equal(sent.length, 3);
  }
});

test("interrupted Copilot streams fail on the wire and retain the continuation fence", async t => {
  const delta = (value, finish) => frame({ choices: [{ delta: value, finish_reason: finish }] });
  const partial = delta({ content: "partial Copilot reply" });
  const complete = delta({ content: "completed Copilot reply" }, "stop") + "data: [DONE]\n\n";
  const failures = {
    eof: "",
    missing_done: delta({}, "stop"),
    upstream_error: frame({ error: { code: "server_error", message: "fixture failure" } }),
    incomplete_tool: delta({ tool_calls: [{ index: 0, id: "unissued", function: { name: "lookup", arguments: "{}" } }] }, "tool_calls"),
  };
  let dispatches = 0;
  let visible;
  const headers = { "content-type": "text/event-stream" };
  const token = "fixture-copilot-stream-token", owner = credential(token);
  const f = fixture(t, { readToken: () => token, chat: async (body, options) => {
    await options.onUpstreamStart();
    dispatches++;
    const last = body.messages.at(-1).content;
    if (last === "rejected") return new Response(null, { status: 429, headers: { "Retry-After": "15" } });
    if (!Object.hasOwn(failures, last)) return new Response(complete, { headers });
    const stream = new ReadableStream({ async start(controller) {
      controller.enqueue(Buffer.from(partial));
      await visible.promise;
      if (failures[last]) controller.enqueue(Buffer.from(failures[last]));
      controller.close();
    } });
    return new Response(stream, { headers });
  } });
  const gateway = await f.boot();
  for (const failure of Object.keys(failures)) {
    const start = dispatches;
    const input = { sessionId: failure, contents: [user(failure)], tools: tools(["lookup"]) };
    const state = () => journalFor(f.journal, owner, copilotModel, ["session:" + failure]);
    visible = Promise.withResolvers();
    const cut = await gateway.copilot(input, true, text => {
      if (text.includes("partial Copilot reply")) visible.resolve();
    });
    assert.equal(cut.status, 200);
    assert.match(cut.text, /partial Copilot reply/);
    assert.equal(cut.interrupted, true, failure);
    assert.doesNotMatch(cut.text, /finishReason|functionCall/);
    assert.deepEqual(state().attempts, ["unknown"]);
    assert.deepEqual(state().receipts, []);
    const replay = await gateway.copilot(input, true);
    assert.equal(replay.status, 409, replay.text);
    assert.equal(replay.interrupted, false);
    assert.equal(dispatches, start + 1);
    const next = await gateway.copilot({ ...input, contents: [...input.contents, user("continue")] }, true);
    assert.equal(next.status, 200);
    assert.equal(next.interrupted, false);
    assert.match(next.text, /"finishReason":"STOP"/);
    assert.equal(dispatches, start + 2);
    assert.deepEqual(state().attempts, ["abandoned", "complete"]);
  }
  const rejected = await gateway.copilot({ sessionId: "refused", contents: [user("rejected")] }, true);
  assert.equal(rejected.status, 429);
  assert.equal(rejected.interrupted, false);
  assert.match(rejected.text, /HTTP 429/);
});

test("native gateway streams finish without a continuation identity", async t => {
  let dispatches = 0;
  const f = fixture(t, { gemini: async (_body, options) => {
    await options.onUpstreamStart();
    dispatches++;
    return new Response(frame(candidate(0, "native terminal", "STOP")),
      { headers: { "content-type": "text/event-stream" } });
  } });
  const gateway = await f.boot();
  const input = { contents: [user("unscoped request")] };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await gateway.gemini(input, true);
    assert.equal(response.status, 200);
    assert.equal(response.interrupted, false);
    assert.match(response.text, /native terminal/);
    assert.match(response.text, /"finishReason":"STOP"/);
  }
  assert.equal(dispatches, 2);
});

test("truncated single and multiple native candidate streams fail on the wire and cannot replay upstream", async t=>{
  let dispatches=0;
  const f=fixture(t,{gemini:async(body,options)=>{
    await options.onUpstreamStart();dispatches++;
    const incomplete=body.request.contents.at(-1).parts[0].text==="incomplete";
    const multiple=body.request.generationConfig?.candidateCount===2;
    const wire=frame(candidate(0,"candidate zero",multiple||!incomplete?"STOP":undefined))+
      (multiple?frame(candidate(1,"candidate one",incomplete?undefined:"STOP")):"");
    let timer;
    const stream=new ReadableStream({
      start(controller){
        controller.enqueue(new TextEncoder().encode(wire));
        timer=setTimeout(()=>controller.close(),15);
      },
      cancel(){clearTimeout(timer);},
    });
    return new Response(stream,{headers:{"content-type":"text/event-stream"}});
  }});
  const gateway=await f.boot();
  const states=entry=>journalFor(f.journal,nativeProfile,nativeAlias,["session:"+entry.sessionId]);
  for(const count of [1,2]){
    const start=dispatches;
    const input=(sessionId,text)=>({sessionId:sessionId+"-"+count,contents:[user(text)],
      ...(count===2?{generationConfig:{candidateCount:2}}:{})});
    const partial=input("partial-candidates","incomplete"),control=input("all-candidates","complete");
    const failed=await gateway.gemini(partial,true);
    assert.equal(failed.status,200);assert.equal(failed.interrupted,true);assert.match(failed.text,/candidate zero/);
    if(count===2)assert.match(failed.text,/candidate one/);
    assert.doesNotMatch(failed.text,/functionCall/);
    assert.equal((failed.text.match(/"finishReason":"STOP"/g)||[]).length,count-1);
    const replay=await gateway.gemini(partial,true);
    assert.equal(replay.status,409,replay.text);assert.equal(replay.interrupted,false);
    assert.match(replay.text,/unfinished turn/);
    assert.equal(dispatches,start+1);
    assert.deepEqual(states(partial).attempts,["unknown"]);assert.deepEqual(states(partial).receipts,[]);
    const complete=await gateway.gemini(control,true);
    assert.equal((complete.text.match(/"finishReason":"STOP"/g)||[]).length,count);
    assert.equal(complete.interrupted,false);assert.doesNotMatch(complete.text,/"error"/);
    assert.deepEqual(states(control).attempts,["complete"]);
    const continued=await gateway.gemini({...partial,contents:[...partial.contents,user("next request")]},true);
    assert.equal(continued.interrupted,false);assert.doesNotMatch(continued.text,/"error"/);
    assert.deepEqual(states(partial).attempts,["abandoned","complete"]);
    assert.deepEqual(states(partial).receipts,[]);assert.equal(dispatches,start+3);
  }
});

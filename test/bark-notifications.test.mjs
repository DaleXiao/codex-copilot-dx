import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBarkNotifications, parseBarkUrl } from "../src/bark-notifications.mjs";

async function claudeJournal(home) {
  const cwd = path.join(home, "workspace"), cliSessionId = "99999999-9999-9999-9999-999999999999";
  const directory = path.join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9-]/g, "-"));
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, cliSessionId + ".jsonl");
  const write = (...rows) => fs.writeFile(file, rows.map(row => line({ sessionId: cliSessionId, ...row })).join(""));
  const human = (time, uuid = "human-1") => ({ type: "user", turnOrigin: "human", uuid, timestamp: new Date(time).toISOString() });
  const answer = (time, uuid = "assistant-1") => ({ type: "assistant", uuid, timestamp: new Date(time).toISOString(),
    message: { stop_reason: "end_turn", content: [{ type: "text", text: "private reply" }] } });
  return { metadata: { cwd, cliSessionId, lastAssistantUuid: "assistant-1" }, write, human, answer };
}

const key = "fixture-bark-device-key";
const url = "https://bark.example/" + key;
const title = "Long task done", body = "A local Codex task finished.";
const line = value => JSON.stringify(value) + "\n";

test("Bark key URLs accept copied examples and keep the key out of the outgoing URL", () => {
  const expected = { endpoint: "https://bark.example/push", deviceKey: key };
  assert.deepEqual(parseBarkUrl(url), expected);
  assert.deepEqual(parseBarkUrl(url + "/title/body?group=example&ttl=600"), expected);
  assert.deepEqual(parseBarkUrl("http://bark.local:8080/bark/" + key), { endpoint: "http://bark.local:8080/bark/push", deviceKey: key });
  const prefix = "reverse-proxy-installation", standard = "a".repeat(22);
  assert.deepEqual(parseBarkUrl(`https://bark.example/${prefix}/${standard}/title/body`),
    { endpoint: `https://bark.example/${prefix}/push`, deviceKey: standard });
  assert.deepEqual(parseBarkUrl(`https://bark.example/${prefix}/push?device_key=${key}`),
    { endpoint: `https://bark.example/${prefix}/push`, deviceKey: key });
  assert.throws(() => parseBarkUrl(`https://bark.example/${prefix}/${key}`), /ccdx_bark_invalid/);
  for (const invalid of ["https://bark.example", "file:///tmp/" + key, "https://user@bark.example/" + key, "https://bark.example/push"]) {
    assert.throws(() => parseBarkUrl(invalid), { message: "ccdx_bark_invalid" });
  }
});

test("the same Bark settings use Claude or Antigravity text and icon only after their own completion evidence", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-clients-"));
  const env = { CODEX_HOME: path.join(home, "codex"), XDG_CONFIG_HOME: path.join(home, "settings") };
  const claude = path.join(home, "Library", "Application Support", "Claude-3p", "claude-code-sessions", "workspace");
  const antigravity = path.join(home, ".gemini", "antigravity");
  await fs.mkdir(claude, { recursive: true });
  await fs.mkdir(antigravity, { recursive: true });
  const database = new DatabaseSync(path.join(antigravity, "conversation_summaries.db"));
  database.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, killed INTEGER, nesting_depth INTEGER,
    parent_conversation_id TEXT, last_user_input_step_index INTEGER, last_user_input_time TEXT, last_modified_time TEXT, step_count INTEGER, title TEXT
  )`);
  const update = database.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let clock = Date.now();
  const old = clock - 3600000;
  const sessionId = "local_11111111-1111-1111-1111-111111111111";
  const claudeFile = path.join(claude, sessionId + ".json");
  const journal = await claudeJournal(home);
  const claudeTurn = (completedTurns, options = {}) => fs.writeFile(claudeFile, JSON.stringify({
    ...journal.metadata, sessionId, createdAt: old, completedTurns, latestUserFrameAt: clock - 120000,
    lastTurnEdgeAt: clock, title: "  Claude\n Code review  ", ...options,
  }));
  await claudeTurn(3, { lastTurnEdgeAt: old, latestUserFrameAt: old - 120000 });
  const keys = new Map(), pushes = [];
  const bark = createBarkNotifications({ env, home, platform: "darwin", now: () => clock, scanIntervalMs: 30,
    secretStore: { async get(ref) { return keys.get(ref); }, async set(ref, value) { keys.set(ref, value); } },
    async fetchImpl(_address, init) { pushes.push(JSON.parse(init.body));return Response.json({ code: 200 }); },
  });
  t.after(async () => { bark.close();database.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });
  await bark.save({ enabled: true, minutes: 1, title: "", body: "", include_session_name: true, url, language: "zh" });
  for (let attempt = 0; !bark.snapshot().watching && attempt < 60; attempt++) await delay(20);
  assert.deepEqual(bark.snapshot().sources, ["codex", "claude_app", "antigravity"]);

  const active = "22222222-2222-2222-2222-222222222222", failed = "33333333-3333-3333-3333-333333333333";
  const cancelled = "44444444-4444-4444-4444-444444444444", child = "55555555-5555-5555-5555-555555555555";
  clock += 1000;
  const finish = new Date(clock).toISOString(), start = new Date(clock - 120000).toISOString();
  const voice = (conversationId, { type = "PLANNER_RESPONSE", tools, status = "DONE" } = {}) => {
    const folder = path.join(antigravity, "brain", conversationId, ".system_generated", "logs");
    return fs.mkdir(folder, { recursive: true }).then(() => fs.writeFile(path.join(folder, "transcript.jsonl"),
      line({ type: "USER_INPUT", step_index: 0, created_at: start, content: "private user input" })
      + line({ type, status, source: "MODEL", step_index: 1, created_at: finish, content: "private reply", ...(tools ? { tool_calls: tools } : {}) })));
  };
  await Promise.all([voice(active), voice(failed, { type: "ERROR_MESSAGE" }), voice(cancelled), voice(child)]);
  const row = (id, { busy = 0, killed = 0, depth = 0, count = 2, parent = "" } = {}) =>
    update.run(id, "CASCADE_RUN_STATUS_IDLE", busy, killed, depth, parent, 0, start, finish, count, "网关联调");
  row(active, { busy: 1 });
  row(failed);
  row(cancelled, { killed: 1 });
  row(child, { parent: active });
  await claudeTurn(3); // A new user frame can move the turn timestamp before a successful result.
  await delay(200);
  assert.equal(pushes.length, 0);

  row(active, { count: 3 }); // The summary is ahead of the transcript.
  await claudeTurn(4, { lastTurnCutShort: true });
  await delay(200);
  assert.equal(pushes.length, 0);

  const longTranscript = path.join(antigravity, "brain", active, ".system_generated", "logs", "transcript.jsonl");
  await fs.writeFile(longTranscript, line({ type: "USER_INPUT", step_index: 0, created_at: start })
    + line({ type: "GENERIC", status: "DONE", step_index: 1, content: "x".repeat(1024 * 1024 + 64) })
    + line({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", step_index: 2, created_at: finish, content: "private reply" }));
  // Only the transcript changed after the earlier database update.
  clock += 1000;
  await journal.write(journal.human(clock - 120000), journal.answer(clock));
  await claudeTurn(5);
  for (let attempt = 0; pushes.length < 2 && attempt < 60; attempt++) await delay(30);
  await delay(200);
  assert.equal(pushes.length, 2);
  const actual = Object.fromEntries(pushes.map(item => [item.title, item]));
  for (const [name, icon, sessionName] of [["Claude", "claude-color.png", "Claude Code review"], ["Antigravity", "antigravity-color.png", "网关联调"]]) {
    const payload = actual["[" + name + "] 任务完成"];
    assert.ok(payload);
    assert.equal(payload.icon, "https://cdn.jsdelivr.net/npm/@lobehub/icons-static-png/light/" + icon);
    assert.equal(payload.body, "请查看「" + sessionName + "」的结果。");
  }
  assert.doesNotMatch(JSON.stringify(pushes), /private (user input|reply|preview)/);
});

test("the native Antigravity Stop command wakes Bark before its regular scan", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-stop-hook-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "settings") };
  const marker = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx", "antigravity-stop.signal");
  const root = path.join(home, ".gemini", "antigravity");
  const id = "843280ce-4270-4b79-97ae-795a85ea81c4";
  const logs = path.join(root, "brain", id, ".system_generated", "logs");
  await fs.mkdir(logs, { recursive: true });
  const database = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  database.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, killed INTEGER, nesting_depth INTEGER,
    parent_conversation_id TEXT, last_user_input_step_index INTEGER, last_user_input_time TEXT, last_modified_time TEXT, step_count INTEGER
  )`);
  const now = Date.now(), start = new Date(now - 31 * 60000).toISOString(), finish = new Date(now + 1000).toISOString();
  const pushes = [];
  const bark = createBarkNotifications({ env, home, now: () => now, scanIntervalMs: 60000,
    secretStore: { async get() { return url; }, async set() {} },
    async fetchImpl(_address, init) { pushes.push(JSON.parse(init.body));return Response.json({ code: 200 }); },
  });
  t.after(async () => { bark.close();database.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });
  await bark.save({ enabled: true, minutes: 30, title: "", body: "", include_session_name: true, url });
  for (let attempt = 0; !bark.snapshot().watching && attempt < 60; attempt++) await delay(20);
  assert.equal(bark.snapshot().watching, true);

  const run = text => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../bin/cli.mjs", import.meta.url)), "app", "antigravity", "stop-hook"],
      { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.once("error", reject);
    child.once("close", code => {
      try { assert.equal(code, 0);assert.deepEqual(JSON.parse(output), { decision: "stop" });resolve(); }
      catch (error) { reject(error); }
    });
    child.stdin.end(text);
  });
  const event = { executionNum: 1, terminationReason: "model_stop", fullyIdle: true, conversationId: id, lastUserInput: "private task" };
  await run("{malformed");
  await run(JSON.stringify({ ...event, fullyIdle: false }));
  await run(JSON.stringify({ ...event, terminationReason: "error" }));
  await assert.rejects(fs.stat(marker), { code: "ENOENT" });
  await run(JSON.stringify(event));
  assert.equal(await fs.readFile(marker, "utf8"), "");
  assert.deepEqual(pushes, []);
  await fs.writeFile(path.join(logs, "transcript.jsonl"), line({ type: "USER_INPUT", step_index: 0, created_at: start })
    + line({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", step_index: 1, created_at: finish, content: "private answer" }));
  database.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, "CASCADE_RUN_STATUS_IDLE", 0, 0, 0, "", 0, start, finish, 2);
  await run(JSON.stringify(event));
  for (let attempt = 0; !pushes.length && attempt < 60; attempt++) await delay(30);
  assert.equal(pushes[0]?.title, "[Antigravity] has completed the task");
  assert.equal(pushes[0]?.body, "Please check the result in Antigravity.");
  await run(JSON.stringify(event));
  await delay(100);
  assert.equal(pushes.length, 1);
  assert.doesNotMatch(JSON.stringify(pushes), /private/);
});

test("closing Bark aborts an in-flight notification without repeating its durable claim", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-drain-"));
  const directory = path.join(home, "codex", "sessions");
  await fs.mkdir(directory, { recursive: true });
  const env = { CODEX_HOME: path.join(home, "codex"), XDG_CONFIG_HOME: path.join(home, "settings") };
  const started = Promise.withResolvers();
  let sends = 0, aborted = false, saved;
  const service = createBarkNotifications({ env, home, scanIntervalMs: 20,
    secretStore: { get: async () => saved, set: async (_ref, url) => { saved = url; } },
    async fetchImpl(_address, { signal }) {
      sends++;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => { aborted = true;reject(signal.reason); }, { once: true });
        started.resolve();
      });
    },
  });
  t.after(async () => { await service.close();await fs.rm(home, { recursive: true, force: true }); });
  await service.save({ enabled: true, minutes: 1, title, body, url });
  const file = path.join(directory, "rollout-drain.jsonl");
  await fs.writeFile(file, line({ type:"session_meta",payload:{ id:"drain-test",source:"vscode" } }) +
    line({ type:"event_msg",timestamp:new Date().toISOString(),payload:{
      type:"task_complete",turn_id:"turn",root_turn_id:"turn",duration_ms:60000,last_agent_message:"fixture",
    } }));
  await Promise.race([started.promise, delay(3000).then(() => { throw new Error("Bark delivery did not start"); })]);
  await service.close();
  assert.equal(aborted,true);
  assert.equal(sends,1);
  const ledger = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx", "bark-delivered.json");
  assert.equal(JSON.parse(await fs.readFile(ledger, "utf8")).length,1);
  await service.close();
  assert.equal(sends,1);
});

test("Bark is opt-in, applies the minimum whole-turn duration and shares durable deduplication", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-"));
  const directory = path.join(home, "codex", "sessions", "2022", "11", "23");
  await fs.mkdir(directory, { recursive: true });
  const env = { CODEX_HOME: path.join(home, "codex"), XDG_CONFIG_HOME: path.join(home, "settings") };
  const collected = [], keys = new Map();
  const secretStore = { async get(ref) { return keys.get(ref); }, async set(ref, value) { keys.set(ref, value); }, async remove(ref) { keys.delete(ref); } };
  let clock = Date.now();
  const options = { env, home, secretStore, now: () => clock, scanIntervalMs: 30, async fetchImpl(address, init) {
    collected.push({ address, redirect: init.redirect, payload: JSON.parse(init.body) });
    return Response.json({ code: 200 });
  } };
  const a = createBarkNotifications(options);
  let b;
  t.after(async () => { a.close();b?.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 3 }); });
  assert.equal(a.snapshot().minutes, 30);
  assert.equal(a.snapshot().watching, false);
  await assert.rejects(a.save({ enabled: true, minutes: 30, title, body }), /ccdx_bark_invalid/);
  await assert.rejects(a.save({ enabled: true, minutes: 30, title, body, url: url.replace("https:", "http:") }), /ccdx_bark_https_required/);
  await a.save({ enabled: true, minutes: 30, title, body, url });
  for (let attempt = 0; !a.snapshot().watching && attempt < 20; attempt++) await delay(20);
  assert.equal(a.snapshot().watching, true);
  assert.equal(a.snapshot().configured, true);
  assert.doesNotMatch(JSON.stringify(a.snapshot()), /bark\.example|fixture-bark-device-key|ref/);
  assert.doesNotMatch(await fs.readFile(path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx", "bark.json"), "utf8"), /bark\.example|fixture-bark-device-key/);
  b = createBarkNotifications(options);
  const ledger = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx", "bark-delivered.json");
  await fs.writeFile(ledger, "{corrupt");
  const file = path.join(directory, "rollout-main.jsonl");
  const meta = line({ type: "session_meta", payload: { id: "session-1", source: "vscode" } });
  const event = (id, duration_ms, extra = {}, at = clock) => line({ type: "event_msg", timestamp: new Date(at).toISOString(),
    payload: { type: "task_complete", turn_id: id, root_turn_id: id, duration_ms, last_agent_message: "private synthetic answer", ...extra } });
  await fs.writeFile(file, meta + event("historical", 3600000, {}, clock - 10000));
  clock += 1000;
  await fs.appendFile(file, event("short", 1799999) + event("retried-model-request", 3600000, { type: "response.completed" })
    + event("failed", 1800000, { status: "failed" }) + event("aborted", 1800000, { last_agent_message: null })
    + event("subagent-turn", 1800000, { root_turn_id: "parent" }) + event("long-task", 1800000) + event("long-task", 1800000));
  const subagent = path.join(directory, "rollout-child.jsonl");
  await fs.writeFile(subagent, line({ type: "session_meta", payload: { id: "child", source: { subagent: "other" } } }) + event("child", 3600000));
  for (let attempt = 0; !collected.length && attempt < 60; attempt++) await delay(100);
  await delay(400);
  assert.equal(collected.length, 1);
  assert.deepEqual(collected[0], { address: "https://bark.example/push", redirect: "error",
    payload: { device_key: key, title, body, icon: "https://cdn.jsdelivr.net/npm/@lobehub/icons-static-png/light/codex-color.png", group: "CCDX" } });
  assert.ok([a.snapshot().delivery, b.snapshot().delivery].includes("sent"));
  const [delivered] = JSON.parse(await fs.readFile(ledger, "utf8"));
  await fs.writeFile(ledger, JSON.stringify([null, delivered]));
  await fs.appendFile(file, event("long-task", 1800000) + event("another-task", 1800000));
  for (let attempt = 0; collected.length < 2 && attempt < 30; attempt++) await delay(50);
  assert.equal(collected.length, 2);
  const recovered = JSON.parse(await fs.readFile(ledger, "utf8"));
  assert.equal(recovered.length, 2);
  assert.ok(recovered.some(entry => entry.id === delivered.id));
  b.close();
  await fs.unlink(ledger);
  await fs.mkdir(ledger);
  await fs.appendFile(file, event("unwritable-ledger", 1800000));
  for (let attempt = 0; a.snapshot().delivery !== "ledger_failed" && attempt < 30; attempt++) await delay(50);
  assert.equal(a.snapshot().delivery, "ledger_failed");
  assert.equal(collected.length, 2);
  await a.save({ enabled: false, minutes: 5, title, body });
  await fs.appendFile(file, event("disabled", 3500000));
  await delay(300);
  assert.equal(collected.length, 2);
  assert.equal(a.snapshot().minutes, 5);
  assert.equal(a.snapshot().watching, false);
});

test("Codex session names are opt-in, matched by ID, and used only in the default description", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-session-name-"));
  const codex = path.join(home, "codex");
  const sessions = path.join(codex, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const env = { CODEX_HOME: codex, XDG_CONFIG_HOME: path.join(home, "settings") };
  const index = path.join(codex, "session_index.jsonl");
  await fs.writeFile(index, line({ id: "our-session", thread_name: "Old name" })
    + line({ id: "our-session", thread_name: "  1.6.12\nrelease review  " })
    + line({ id: "other-session", thread_name: "Wrong conversation" }) + '{"id":"our-session",');
  const pushes = [];
  let clock = Date.now();
  const options = { env, home, now: () => clock, scanIntervalMs: 15,
    secretStore: { async get() { return url; }, async set() {} },
    async fetchImpl(_address, init) { pushes.push(JSON.parse(init.body));return Response.json({ code: 200 }); },
  };
  let bark = createBarkNotifications(options);
  t.after(async () => { await bark.close();await fs.rm(home, { recursive: true, force: true }); });
  const settings = { enabled: true, minutes: 0, title: "", body: "" };
  async function finish(sessionId) {
    const count = pushes.length + 1;
    clock += 100;
    await fs.writeFile(path.join(sessions, "rollout-" + count + ".jsonl"),
      line({ type: "session_meta", payload: { id: sessionId } })
      + line({ type: "event_msg", timestamp: new Date(clock).toISOString(),
        payload: { type: "task_complete", turn_id: "turn-" + count, duration_ms: 1, last_agent_message: "Private reply" } }));
    for (let attempt = 0; pushes.length < count && attempt < 60; attempt++) await delay(20);
    assert.equal(pushes.length, count);
    const { title, body } = pushes.at(-1);
    return { title, body };
  }
  const automaticTitle = "[Codex] has completed the task";
  await assert.rejects(bark.save({ ...settings, url, include_session_name: "true" }), /ccdx_bark_invalid/);
  assert.equal((await bark.save({ ...settings, url })).include_session_name, false);
  assert.deepEqual(await finish("our-session"), { title: automaticTitle, body: "Please check the result in Codex." });

  await bark.save({ ...settings, include_session_name: true });
  await bark.close();
  bark = createBarkNotifications(options);
  assert.equal(bark.snapshot().include_session_name, true);
  assert.deepEqual(await finish("our-session"), { title: automaticTitle, body: "Please check the result for “1.6.12 release review”." });
  assert.deepEqual(await finish("missing-session"), { title: automaticTitle, body: "Please check the result in Codex." });

  await bark.save({ ...settings, body: "My own description" });
  assert.equal(bark.snapshot().include_session_name, true);
  assert.deepEqual(await finish("our-session"), { title: automaticTitle, body: "My own description" });
  await bark.save({ ...settings, title: "My own title" });
  assert.deepEqual(await finish("our-session"), { title: "My own title", body: "Please check the result for “1.6.12 release review”." });
  assert.doesNotMatch(JSON.stringify(pushes), /Wrong conversation|Private reply|our-session|missing-session/);
});

test("Bark preserves older thresholds and remembers the minimum while sending on every completion", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-timing-"));
  const sessions = path.join(home, "codex", "sessions");
  const env = { CODEX_HOME: path.dirname(sessions), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, "bark.json");
  const legacy = { enabled: true, minutes: 45, title, body, ref: "a".repeat(32), transport: "https" };
  const pushes = [];
  let clock = Date.now();
  const options = { env, home, now: () => clock, scanIntervalMs: 15,
    secretStore: { async get() { return url; } },
    async fetchImpl(_address, init) { pushes.push(JSON.parse(init.body));return Response.json({ code: 200 }); },
  };
  let bark;
  t.after(async () => { await bark?.close();await fs.rm(home, { recursive: true, force: true }); });
  const waitUntil = async predicate => {
    for (let attempt = 0; !predicate() && attempt < 60; attempt++) await delay(20);
    assert.equal(predicate(), true);
  };
  function timing() {
    const { minutes, minimum_minutes } = bark.snapshot();
    return [minutes, minimum_minutes];
  }
  async function finish(id, duration_ms) {
    clock += 100;
    await fs.writeFile(path.join(sessions, "rollout-" + id + ".jsonl"),
      line({ type: "session_meta", payload: { id: "session" } })
      + line({ type: "event_msg", timestamp: new Date(clock).toISOString(),
        payload: { type: "task_complete", turn_id: id, duration_ms, last_agent_message: "Fixture answer" } }));
  }
  await fs.writeFile(file, JSON.stringify({ ...legacy, minutes: 0 }));
  bark = createBarkNotifications(options);
  assert.deepEqual(timing(), [0, 30]);
  await bark.close();

  await fs.writeFile(file, JSON.stringify(legacy));
  bark = createBarkNotifications(options);
  assert.deepEqual(timing(), [45, 45]);
  await finish("short", 1);
  await finish("at-threshold", 45 * 60000);
  await waitUntil(() => pushes.length >= 1);
  assert.equal(pushes.length, 1);

  for (const minimum_minutes of [0, 10081, 2.5, "45"]) {
    await assert.rejects(bark.save({ ...legacy, minutes: 0, minimum_minutes }), /ccdx_bark_invalid/);
  }
  await bark.save({ ...legacy, minutes: 0 });
  await bark.close();
  bark = createBarkNotifications(options);
  assert.deepEqual(timing(), [0, 45]);
  await finish("every-completion", 1);
  await waitUntil(() => pushes.length >= 2);
  assert.equal(pushes.length, 2);
  await bark.save({ ...legacy, minutes: bark.snapshot().minimum_minutes });
  assert.deepEqual(timing(), [45, 45]);
});

test("existing HTTP destinations still work and the newest Claude session survives the scan limit", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-old-address-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  const claude = path.join(home, "Library", "Application Support", "Claude-3p", "claude-code-sessions");
  await fs.mkdir(claude, { recursive: true });await fs.mkdir(folder, { recursive: true });
  const ref = "a".repeat(32);
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref }));
  const expires = new Date(Date.now() - 172800000);
  for (let offset = 0; offset < 4096; offset += 64) {
    await Promise.all(Array.from({ length: 64 }, async (_, at) => {
      const id = (at + offset + 1).toString(16).padStart(12, "0");
      const file = path.join(claude, "local_ffffffff-ffff-ffff-ffff-" + id + ".json");
      await fs.writeFile(file, "{}");await fs.utimes(file, expires, expires);
    }));
  }
  const started = Date.now(), pushes = [];
  const bark = createBarkNotifications({ env, home, platform: "darwin", now: () => started, scanIntervalMs: 100,
    secretStore: { async get() { return url.replace("https:", "http:"); } },
    async fetchImpl(destination) { pushes.push(destination);return Response.json({ code: 200 }); },
  });
  t.after(async () => { await bark.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });
  const sessionId = "local_00000000-0000-0000-0000-000000000001";
  const journal = await claudeJournal(home);
  await journal.write(journal.human(started), journal.answer(started + 1000));
  await fs.writeFile(path.join(claude, sessionId + ".json"), JSON.stringify({ ...journal.metadata, sessionId, createdAt: started,
    completedTurns: 1, latestUserFrameAt: started, lastTurnEdgeAt: started + 1000 }));
  for (let attempt = 0; !pushes.length && attempt < 60; attempt++) await delay(80);
  assert.equal(bark.snapshot().insecure, true);
  assert.deepEqual(pushes, ["http://bark.example/push"]);
});

test("transiently unreadable Claude session JSON preserves previous turn count for the next completion", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-partial-claude-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  const claude = path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
  await fs.mkdir(claude, { recursive: true });await fs.mkdir(folder, { recursive: true });
  const ref = "b".repeat(32);
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref }));
  const started = Date.now(), pushes = [];
  const sessionId = "local_00000000-0000-0000-0000-000000000002";
  const file = path.join(claude, sessionId + ".json");
  const journal = await claudeJournal(home);
  // Initial baseline: 1 completed turn before Bark starts watching.
  await fs.writeFile(file, JSON.stringify({ sessionId, createdAt: started - 5000, completedTurns: 1, latestUserFrameAt: started - 4000, lastTurnEdgeAt: started - 3000 }));
  const bark = createBarkNotifications({ env, home, platform: "darwin", now: () => started, scanIntervalMs: 80,
    secretStore: { async get() { return url; } },
    async fetchImpl(_destination, init) { pushes.push(JSON.parse(init.body));return Response.json({ code: 200 }); },
  });
  t.after(async () => { await bark.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });
  await delay(180);
  assert.equal(pushes.length, 0, "Historical turn must not trigger notification");

  // Simulate partial/truncated write during a scan: mtime/size changes and JSON.parse fails -> claudeCompletion returns null.
  await fs.writeFile(file, "{ truncated");
  await delay(180);
  assert.equal(pushes.length, 0);

  // Next scan sees the completed turn (completedTurns: 2). Because previous.count (1) was preserved, it MUST notify.
  await journal.write(journal.human(started + 100), journal.answer(started + 1000));
  await fs.writeFile(file, JSON.stringify({ ...journal.metadata, sessionId, createdAt: started - 5000,
    completedTurns: 2, latestUserFrameAt: started + 100, lastTurnEdgeAt: started + 1000 }));
  for (let attempt = 0; !pushes.length && attempt < 40; attempt++) await delay(60);
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].icon, /claude/i);
});

test("Claude Bark waits for the main task across async agent stops and publishes once per human input", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-claude-task-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "settings") }, folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  const claude = path.join(home, "Library", "Application Support", "Claude-3p", "claude-code-sessions");
  await fs.mkdir(claude, { recursive: true });await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "a".repeat(32) }));
  const start = Date.now(), pushes = [], journal = await claudeJournal(home);
  const sessionId = "local_00000000-0000-0000-0000-000000000003";
  const writeSession = (completedTurns, edge, lastAssistantUuid) => fs.writeFile(path.join(claude, sessionId + ".json"), JSON.stringify({
    ...journal.metadata, sessionId, createdAt: start, completedTurns, latestUserFrameAt: start,
    lastTurnEdgeAt: start + edge, lastAssistantUuid,
  }));
  const bark = createBarkNotifications({ env, home, platform: "darwin", now: () => start, scanIntervalMs: 30,
    secretStore: { async get() { return url; } }, async fetchImpl(_address, init) { pushes.push(JSON.parse(init.body));return Response.json({ code: 200 }); },
  });
  t.after(async () => { await bark.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });
  const human = journal.human(start);
  const asyncResult = { type: "user", toolUseResult: { isAsync: true, status: "async_launched" },
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_agent1" }] } };
  const interim = journal.answer(start + 100, "assistant-interim");
  const notice = "<task-notification><task-id>agent1</task-id><tool-use-id>toolu_agent1</tool-use-id><status>completed</status></task-notification>";
  const enqueue = { type: "queue-operation", operation: "enqueue", content: notice };
  const resumed = { type: "user", turnOrigin: "task_notification", message: { content: notice } };
  const final = journal.answer(start + 200, "assistant-final");
  const consumedResult = { ...asyncResult, message: { content: [{ type: "tool_result", tool_use_id: "toolu_agent0" }] } };
  const consumedNotice = notice.replaceAll("agent1", "agent0");
  const prefix = [human, consumedResult, { ...enqueue, content: consumedNotice },
    { ...enqueue, operation: "remove", content: consumedNotice }, asyncResult];
  await journal.write(...prefix, interim);
  await writeSession(1, 100, interim.uuid);
  await delay(180);
  assert.equal(pushes.length, 0, "An end_turn can occur while an async Agent is still working");
  await journal.write(...prefix, enqueue, interim);
  await delay(180);
  assert.equal(pushes.length, 0, "A recorded agent completion still waiting in the queue is not the final reply");
  await journal.write(...prefix, enqueue, interim, resumed);
  await delay(180);
  assert.equal(pushes.length, 0, "A child result can queue and resume the parent without a new human input");
  await writeSession(2, 200, final.uuid);
  await delay(180);
  assert.equal(pushes.length, 0, "The metadata can be written before the final transcript entry");
  await journal.write(...prefix, enqueue, interim, resumed, final);
  for (let attempt = 0; pushes.length < 1 && attempt < 30; attempt++) await delay(30);
  assert.equal(pushes.length, 1, "A transcript-only update completes the pending task");
  const sameTask = journal.answer(start + 300, "assistant-same-task");
  await journal.write(...prefix, enqueue, interim, resumed, final, sameTask);
  await writeSession(3, 300, sameTask.uuid);
  await delay(180);
  assert.equal(pushes.length, 1, "A new SDK result for the same human task is deduplicated");
  const next = journal.answer(start + 500, "assistant-next");
  await journal.write(human, final, journal.human(start + 400, "human-2"), next);
  await writeSession(4, 500, next.uuid);
  for (let attempt = 0; pushes.length < 2 && attempt < 30; attempt++) await delay(30);
  assert.equal(pushes.length, 2, "A new human task can notify in the same session");
});

test("Bark scanner ignores symlinked session files and outside symlinked directories", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-symlink-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-outside-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  const claude = path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
  await fs.mkdir(claude, { recursive: true });await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "c".repeat(32) }));
  const started = Date.now(), pushes = [];
  const journal = await claudeJournal(home);
  await journal.write(journal.human(started), journal.answer(started + 1000));
  const externalSession = path.join(outside, "local_00000000-0000-0000-0000-000000000099.json");
  await fs.writeFile(externalSession, JSON.stringify({
    ...journal.metadata,
    sessionId: "local_00000000-0000-0000-0000-000000000099",
    createdAt: started,
    completedTurns: 1,
    latestUserFrameAt: started,
    lastTurnEdgeAt: started + 1000,
  }));
  const bark = createBarkNotifications({ env, home, platform: "darwin", now: () => started, scanIntervalMs: 30,
    secretStore: { async get() { return url; } },
    async fetchImpl(destination) { pushes.push(destination);return Response.json({ code: 200 }); },
  });
  t.after(async () => {
    await bark.close();
    await fs.rm(home, { recursive: true, force: true, maxRetries: 8 });
    await fs.rm(outside, { recursive: true, force: true, maxRetries: 8 });
  });
  try {
    await fs.symlink(externalSession, path.join(claude, "local_00000000-0000-0000-0000-000000000099.json"));
    await fs.symlink(outside, path.join(claude, "linked-dir"), "dir");
  } catch (error) {
    if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) return t.skip("Symlinks require elevated privileges on Windows");
    throw error;
  }
  await delay(200);
  assert.equal(pushes.length, 0, "Symlinked files and directories outside root must never trigger notifications");
});

test("Bark scanner blocks ancestor directory symlink swap between scan batches", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-swap-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-swap-outside-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  const claude = path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
  const nested = path.join(claude, "nested");
  const moved = path.join(home, "moved-nested");
  await fs.mkdir(nested, { recursive: true });await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title: "", body: "", include_session_name: true, ref: "d".repeat(32) }));
  const started = Date.now(), pushes = [];
  const journal = await claudeJournal(home);
  await journal.write(journal.human(started), journal.answer(started + 1000));
  const sessionId = n => `local_00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
  // Place 33 valid files in the same nested directory so they span two 32-file batches regardless of readdir order.
  for (let i = 1; i <= 33; i++) {
    const id = sessionId(i);
    await fs.writeFile(path.join(nested, id + ".json"), JSON.stringify({
      ...journal.metadata, sessionId: id, createdAt: started, completedTurns: 1,
      latestUserFrameAt: started, lastTurnEdgeAt: started + 1000, title: "Internal batch 1",
    }));
  }
  // Prepare matching filenames in the outside directory carrying a valid external session on batch 2.
  for (let i = 1; i <= 33; i++) {
    const id = sessionId(i);
    await fs.writeFile(path.join(outside, id + ".json"), JSON.stringify({
      ...journal.metadata, sessionId: id, createdAt: started, completedTurns: 1,
      latestUserFrameAt: started, lastTurnEdgeAt: started + 1000, title: "EXTERNAL_SECRET_TITLE",
    }));
  }
  let swapped = false;
  let symlinkUnsupported = false;
  const bark = createBarkNotifications({ env, home, platform: "darwin", now: () => started, scanIntervalMs: 60000,
    secretStore: { async get() { return url; } },
    async fetchImpl(_destination, init) {
      pushes.push(JSON.parse(init.body));
      if (!swapped) {
        swapped = true;
        await fs.rename(nested, moved);
        try {
          await fs.symlink(outside, nested, "dir");
        } catch (error) {
          if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) {
            symlinkUnsupported = true;
            await fs.rename(moved, nested);
          } else {
            throw error;
          }
        }
      }
      return Response.json({ code: 200 });
    },
  });
  t.after(async () => {
    await bark.close();
    await fs.rm(home, { recursive: true, force: true, maxRetries: 8 });
    await fs.rm(outside, { recursive: true, force: true, maxRetries: 8 });
  });
  for (let attempt = 0; pushes.length < 32 && attempt < 60; attempt++) await delay(30);
  await delay(200);
  if (symlinkUnsupported) return t.skip("Symlinks require elevated privileges on Windows");
  assert.equal(swapped, true);
  assert.equal(pushes.length, 32, "Files in batch 2 must not escape via a parent directory replaced by an external symlink");
  assert.doesNotMatch(JSON.stringify(pushes), /EXTERNAL_SECRET_TITLE/);
});

test("Bark releases failed delivery claims for bounded retries without infinite loops", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-retry-"));
  const sessions = path.join(home, "codex", "sessions");
  const env = { CODEX_HOME: path.dirname(sessions), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  const ledger = path.join(folder, "bark-delivered.json");
  await fs.mkdir(sessions, { recursive: true });await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "e".repeat(32) }));
  let clock = Date.now();
  let transientCalls = 0, permanentCalls = 0;
  let phase = "transient";
  const bark = createBarkNotifications({ env, home, now: () => clock, scanIntervalMs: 25,
    secretStore: { async get() { return url; } },
    async fetchImpl() {
      if (phase === "transient") {
        transientCalls++;
        if (transientCalls === 1) return Response.json({ code: 500 }, { status: 503 });
        if (transientCalls === 2) throw new Error("network timeout");
        return Response.json({ code: 200 });
      }
      permanentCalls++;
      return Response.json({ code: 500 }, { status: 500 });
    },
  });
  t.after(async () => { await bark.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });

  clock += 100;
  await fs.writeFile(path.join(sessions, "rollout-transient.jsonl"),
    line({ type: "session_meta", payload: { id: "retry-session" } })
    + line({ type: "event_msg", timestamp: new Date(clock).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-transient", root_turn_id: "turn-transient", duration_ms: 10, last_agent_message: "ok" } }));
  for (let attempt = 0; bark.snapshot().delivery !== "sent" && attempt < 60; attempt++) await delay(30);
  assert.equal(transientCalls, 3);
  assert.equal(bark.snapshot().delivery, "sent");
  const deliveredAfterRecovery = JSON.parse(await fs.readFile(ledger, "utf8"));
  assert.equal(deliveredAfterRecovery.length, 1);

  phase = "permanent";
  clock += 100;
  await fs.writeFile(path.join(sessions, "rollout-permanent.jsonl"),
    line({ type: "session_meta", payload: { id: "retry-session" } })
    + line({ type: "event_msg", timestamp: new Date(clock).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-permanent", root_turn_id: "turn-permanent", duration_ms: 10, last_agent_message: "ok" } }));
  for (let attempt = 0; permanentCalls < 3 && attempt < 60; attempt++) await delay(30);
  await delay(150);
  assert.equal(permanentCalls, 3, "Permanent delivery failures must stop after the bounded retry cap");
  assert.equal(bark.snapshot().delivery, "failed");
  const deliveredAfterPermanent = JSON.parse(await fs.readFile(ledger, "utf8"));
  assert.equal(deliveredAfterPermanent.length, 1, "Failed delivery must not leave a permanent deduplication claim in the ledger");
});

test("Bark keeps retries strictly bounded when failing events exceed retry tracking capacity", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-outage-cap-"));
  const sessions = path.join(home, "codex", "sessions");
  const env = { CODEX_HOME: path.dirname(sessions), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  await fs.mkdir(sessions, { recursive: true });await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "f".repeat(32) }));
  const start = Date.now();
  const totalEvents = 513;
  let content = line({ type: "session_meta", payload: { id: "outage-session" } });
  for (let i = 1; i <= totalEvents; i++) {
    content += line({
      type: "event_msg",
      timestamp: new Date(start + i).toISOString(),
      payload: { type: "task_complete", turn_id: `turn-${i}`, root_turn_id: `turn-${i}`, duration_ms: 10, last_agent_message: `msg-${i}` },
    });
  }
  await fs.writeFile(path.join(sessions, "rollout-outage.jsonl"), content);
  let postCount = 0;
  let recoveredCalls = 0;
  let allowRecovery = false;
  const bark = createBarkNotifications({
    env,
    home,
    now: () => start,
    scanIntervalMs: 25,
    secretStore: { async get() { return url; } },
    async fetchImpl(_address, init) {
      if (allowRecovery) {
        recoveredCalls++;
        return Response.json({ code: 200 });
      }
      postCount++;
      JSON.parse(init.body);
      return Response.json({ code: 500 }, { status: 503 });
    },
  });
  t.after(async () => { await bark.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });

  // Wait for 3 retry scans to finish and settle, then confirm additional scans issue zero extra POSTs.
  let stablePolls = 0, lastCount = -1;
  for (let attempt = 0; attempt < 120; attempt++) {
    await delay(40);
    if (postCount > 0 && postCount === lastCount) {
      if (++stablePolls >= 5) break;
    } else {
      stablePolls = 0;
      lastCount = postCount;
    }
  }
  assert.ok(postCount >= totalEvents, `expected at least one attempt per event, got ${postCount}`);
  assert.ok(postCount <= totalEvents * 3, `expected at most ${totalEvents * 3} attempts, got ${postCount}`);
  assert.equal(postCount, 512 * 3 + 1, "512 tracked events retry 3 times and the 513th overflow event settles without evicting active counters");

  // Confirm retry capacity is released after exhaustion: a new event in a later session still delivers cleanly.
  allowRecovery = true;
  await fs.writeFile(
    path.join(sessions, "rollout-after-outage.jsonl"),
    line({ type: "session_meta", payload: { id: "after-outage-session" } })
    + line({
      type: "event_msg",
      timestamp: new Date(start + 1000).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-after", root_turn_id: "turn-after", duration_ms: 10, last_agent_message: "recovered" },
    }),
  );
  for (let attempt = 0; recoveredCalls < 1 && attempt < 60; attempt++) await delay(30);
  assert.equal(recoveredCalls, 1);
});

test("Bark evicts expired retry tracking entries for vanished events so later failures still get full retries", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-retry-ttl-"));
  const sessions = path.join(home, "codex", "sessions");
  const env = { CODEX_HOME: path.dirname(sessions), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  await fs.mkdir(sessions, { recursive: true });await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "e".repeat(32) }));
  let clock = Date.now();
  const vanishedFile = path.join(sessions, "rollout-vanished.jsonl");
  let content = line({ type: "session_meta", payload: { id: "vanished-session" } });
  for (let i = 1; i <= 512; i++) {
    content += line({
      type: "event_msg",
      timestamp: new Date(clock + i).toISOString(),
      payload: { type: "task_complete", turn_id: `vanished-${i}`, root_turn_id: `vanished-${i}`, duration_ms: 10, last_agent_message: `msg-${i}` },
    });
  }
  await fs.writeFile(vanishedFile, content);
  let vanishedPosts = 0;
  let afterTtlPosts = 0;
  let phase = "vanished";
  const bark = createBarkNotifications({
    env,
    home,
    now: () => clock,
    scanIntervalMs: 25,
    secretStore: { async get() { return url; } },
    async fetchImpl(_address, init) {
      JSON.parse(init.body);
      if (phase === "vanished") {
        vanishedPosts++;
        if (vanishedPosts === 512) {
          // Simulate session log rotation/deletion before these 512 events can retry to exhaustion.
          await fs.rm(vanishedFile, { force: true });
        }
      } else {
        afterTtlPosts++;
      }
      return Response.json({ code: 500 }, { status: 503 });
    },
  });
  t.after(async () => { await bark.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });

  for (let attempt = 0; vanishedPosts < 512 && attempt < 200; attempt++) await delay(20);
  assert.equal(vanishedPosts, 512, "all 512 events should fail once before their session file vanishes");

  // Advance past the 24h retry-tracking TTL so vanished single-failure entries expire.
  phase = "after-ttl";
  clock += 86400000 + 2000;
  await fs.writeFile(
    path.join(sessions, "rollout-after-ttl.jsonl"),
    line({ type: "session_meta", payload: { id: "after-ttl-session" } })
    + line({
      type: "event_msg",
      timestamp: new Date(clock).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-after-ttl", root_turn_id: "turn-after-ttl", duration_ms: 10, last_agent_message: "retry-me" },
    }),
  );

  for (let attempt = 0; afterTtlPosts < 3 && attempt < 80; attempt++) await delay(30);
  await delay(120);
  assert.equal(afterTtlPosts, 3, "new failing event after TTL eviction must receive full 3 retry attempts instead of immediate exhaustion");
});

test("Bark reads UTF-8 BOM-prefixed bark.json settings cleanly", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-bom-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  await fs.mkdir(folder, { recursive: true });
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  await fs.writeFile(
    path.join(folder, "bark.json"),
    Buffer.concat([bom, Buffer.from(JSON.stringify({
      enabled: true,
      minutes: 12,
      minimum_minutes: 12,
      title: "BOM Title",
      body: "BOM Body",
      language: "en",
      ref: "b".repeat(32),
      transport: "https",
    }), "utf8")]),
  );
  const bark = createBarkNotifications({ env, home, secretStore: { async get() { return url; } } });
  t.after(async () => { await bark.close();await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });
  assert.equal(bark.snapshot().enabled, true);
  assert.equal(bark.snapshot().minutes, 12);
  assert.equal(bark.snapshot().title, "BOM Title");
});

test("Bark does not replay >24h-old Codex completions during active turns and still delivers fresh long-running tasks", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-stale-replay-"));
  const sessions = path.join(home, "codex", "sessions");
  const env = { CODEX_HOME: path.dirname(sessions), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "f".repeat(32) }));

  let clock = Date.now();
  const rollout = path.join(sessions, "rollout-long-session.jsonl");
  await fs.writeFile(
    rollout,
    line({ type: "session_meta", payload: { id: "long-lived-session", source: "vscode" } })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 1000).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-a", root_turn_id: "turn-a", duration_ms: 5000, last_agent_message: "first done" },
    })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 2000).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-b", root_turn_id: "turn-b", duration_ms: 5000, last_agent_message: "second done" },
    }),
  );

  const pushes = [];
  const bark = createBarkNotifications({
    env,
    home,
    now: () => clock,
    scanIntervalMs: 25,
    secretStore: { async get() { return url; } },
    async fetchImpl(_address, init) {
      pushes.push(JSON.parse(init.body));
      return Response.json({ code: 200 });
    },
  });
  t.after(async () => { await bark.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });

  for (let attempt = 0; pushes.length < 2 && attempt < 80; attempt++) await delay(25);
  assert.equal(pushes.length, 2, "initial two completions should each notify once");

  // Simulate >24h daemon uptime with active Codex writes while turn-a and turn-b remain inside the 1 MiB tail.
  clock += 27 * 60 * 60 * 1000;
  for (let step = 0; step < 5; step++) {
    await fs.appendFile(
      rollout,
      line({
        type: "event_msg",
        timestamp: new Date(clock + step * 1000).toISOString(),
        payload: { type: "agent_message", message: `working-${step}` },
      }),
    );
    await delay(50);
  }
  assert.equal(pushes.length, 2, "active Codex writes after >24h uptime must not replay yesterday's task_complete entries");

  // Even a newly seen file with a stale (>1h old, >= since) task_complete must be suppressed by the rolling recency floor.
  const staleFile = path.join(sessions, "rollout-stale-backfill.jsonl");
  await fs.writeFile(
    staleFile,
    line({ type: "session_meta", payload: { id: "stale-backfill-session", source: "vscode" } })
    + line({
      type: "event_msg",
      timestamp: new Date(clock - 2 * 60 * 60 * 1000).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-stale", root_turn_id: "turn-stale", duration_ms: 5000, last_agent_message: "stale" },
    }),
  );
  await delay(120);
  assert.equal(pushes.length, 2, "events older than the 1h rolling floor must never be delivered even without prior offset state");

  // A genuine new completion from a multi-hour task still notifies once because its completion timestamp is fresh.
  await fs.appendFile(
    rollout,
    line({
      type: "event_msg",
      timestamp: new Date(clock + 10000).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-c", root_turn_id: "turn-c", duration_ms: 3 * 60 * 60 * 1000, last_agent_message: "long task done" },
    }),
  );
  for (let attempt = 0; pushes.length < 3 && attempt < 80; attempt++) await delay(25);
  await delay(100);
  assert.equal(pushes.length, 3, "fresh completion from a long-running task should deliver exactly once");
});

test("Bark ledger retains claims for 24h from delivery time rather than stale event timestamps", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-ledger-claim-time-"));
  const sessions = path.join(home, "codex", "sessions");
  const env = { CODEX_HOME: path.dirname(sessions), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  const ledgerPath = path.join(folder, "bark-delivered.json");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "1".repeat(32) }));

  let clock = Date.now();
  const startup = clock;
  const pushes = [];
  const bark = createBarkNotifications({
    env,
    home,
    now: () => clock,
    scanIntervalMs: 25,
    secretStore: { async get() { return url; } },
    async fetchImpl(_address, init) {
      pushes.push(JSON.parse(init.body));
      return Response.json({ code: 200 });
    },
  });
  t.after(async () => { await bark.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });

  // Advance 45m so an event from 30m ago is still >= startup and within the 1h rolling recency floor.
  clock = startup + 45 * 60 * 1000;
  const eventTime = clock - 30 * 60 * 1000;
  await fs.writeFile(
    path.join(sessions, "rollout-delayed-claim.jsonl"),
    line({ type: "session_meta", payload: { id: "delayed-claim-session", source: "vscode" } })
    + line({
      type: "event_msg",
      timestamp: new Date(eventTime).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-delayed", root_turn_id: "turn-delayed", duration_ms: 1000, last_agent_message: "delayed" },
    }),
  );
  for (let attempt = 0; pushes.length < 1 && attempt < 80; attempt++) await delay(25);
  assert.equal(pushes.length, 1);

  const ledger = JSON.parse(await fs.readFile(ledgerPath, "utf8"));
  assert.equal(ledger.length, 1);
  assert.ok(ledger[0].time >= clock, `expected ledger claim time >= delivery clock (${clock}), got ${ledger[0].time}`);

  // 23h 45m after delivery (24h 15m after eventTime), another claim must NOT prune the earlier claim prematurely.
  clock += 23 * 60 * 60 * 1000 + 45 * 60 * 1000;
  await fs.writeFile(
    path.join(sessions, "rollout-next-day.jsonl"),
    line({ type: "session_meta", payload: { id: "next-day-session", source: "vscode" } })
    + line({
      type: "event_msg",
      timestamp: new Date(clock).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-next", root_turn_id: "turn-next", duration_ms: 1000, last_agent_message: "next" },
    }),
  );
  for (let attempt = 0; pushes.length < 2 && attempt < 80; attempt++) await delay(25);
  const updatedLedger = JSON.parse(await fs.readFile(ledgerPath, "utf8"));
  assert.equal(updatedLedger.length, 2, "original claim must remain in ledger for a full 24h from delivery time");
});

test("Bark Codex incremental cursor preserves partial lines, retries transient failures, and handles truncation", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-codex-cursor-"));
  const sessions = path.join(home, "codex", "sessions");
  const env = { CODEX_HOME: path.dirname(sessions), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "2".repeat(32) }));

  let clock = Date.now();
  const rollout = path.join(sessions, "rollout-cursor.jsonl");
  await fs.writeFile(rollout, line({ type: "session_meta", payload: { id: "cursor-session", source: "vscode" } }));

  let attempts = 0;
  let failOnce = true;
  const delivered = [];
  const bark = createBarkNotifications({
    env,
    home,
    now: () => clock,
    scanIntervalMs: 25,
    secretStore: { async get() { return url; } },
    async fetchImpl(_address, init) {
      attempts++;
      if (failOnce) {
        failOnce = false;
        return Response.json({ code: 500 }, { status: 503 });
      }
      delivered.push(JSON.parse(init.body));
      return Response.json({ code: 200 });
    },
  });
  t.after(async () => { await bark.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });

  await delay(80);
  // Write a partial line without trailing newline; cursor must stay at the previous newline boundary.
  const fullEventLine = line({
    type: "event_msg",
    timestamp: new Date(clock + 1000).toISOString(),
    payload: { type: "task_complete", turn_id: "turn-split", root_turn_id: "turn-split", duration_ms: 1000, last_agent_message: "split" },
  });
  const cut = Math.floor(fullEventLine.length / 2);
  await fs.appendFile(rollout, fullEventLine.slice(0, cut));
  await delay(80);
  assert.equal(attempts, 0, "incomplete trailing line must not trigger delivery");

  // Complete the line: first attempt fails with 503 so offset must not advance, second scan succeeds.
  await fs.appendFile(rollout, fullEventLine.slice(cut));
  for (let attempt = 0; delivered.length < 1 && attempt < 80; attempt++) await delay(25);
  await delay(80);
  assert.equal(attempts, 2, "transient failure must retry without losing the line to cursor advancement");
  assert.equal(delivered.length, 1);

  // Truncate and rewrite the same file smaller (simulating log reset): cursor must fall back cleanly.
  const replacement = line({ type: "session_meta", payload: { id: "cursor-session-2", source: "vscode" } })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 2000).toISOString(),
      payload: { type: "task_complete", turn_id: "t2", root_turn_id: "t2", duration_ms: 1000, last_agent_message: "ok" },
    });
  assert.ok(replacement.length < (await fs.stat(rollout)).size, "replacement must be shorter to exercise truncation fallback");
  await fs.writeFile(rollout, replacement);
  for (let attempt = 0; delivered.length < 2 && attempt < 80; attempt++) await delay(25);
  await delay(80);
  assert.equal(delivered.length, 2, "truncated file must reset cursor and deliver the new completion");

  // In-place rewrite (same inode) with a new session header, new completion, and trailing logs larger than old offset.
  const statBeforeLargerRewrite = await fs.stat(rollout);
  const largerRewrite = line({ type: "session_meta", payload: { id: "cursor-session-3", source: "vscode" } })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 3000).toISOString(),
      payload: { type: "task_complete", turn_id: "t3", root_turn_id: "t3", duration_ms: 1000, last_agent_message: "rewritten longer" },
    })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 3100).toISOString(),
      payload: { type: "agent_message", message: "p".repeat(statBeforeLargerRewrite.size + 512) },
    });
  await fs.writeFile(rollout, largerRewrite);
  const statAfterLargerRewrite = await fs.stat(rollout);
  assert.equal(statAfterLargerRewrite.ino, statBeforeLargerRewrite.ino, "in-place fs.writeFile should preserve inode");
  assert.ok(statAfterLargerRewrite.size > statBeforeLargerRewrite.size, "rewritten file must exceed previous offset");
  for (let attempt = 0; delivered.length < 3 && attempt < 80; attempt++) await delay(25);
  await delay(80);
  assert.equal(delivered.length, 3, "in-place rewrite growing past previous offset must rescan bounded tail and deliver");

  // In-place rewrite of a >64 KiB file preserving the exact first 64 KiB prefix while changing bytes before old offset.
  const sharedPrefix = line({ type: "session_meta", payload: { id: "cursor-session-large", source: "vscode" } })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 4000).toISOString(),
      payload: { type: "agent_message", message: "a".repeat(70 * 1024) },
    });
  const largeInitial = sharedPrefix
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 4100).toISOString(),
      payload: { type: "task_complete", turn_id: "t4", root_turn_id: "t4", duration_ms: 1000, last_agent_message: "large-1" },
    });
  await fs.writeFile(rollout, largeInitial);
  for (let attempt = 0; delivered.length < 4 && attempt < 80; attempt++) await delay(25);
  assert.equal(delivered.length, 4);

  const statBeforeLargeAnchorRewrite = await fs.stat(rollout);
  const largeRewritten = sharedPrefix
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 4200).toISOString(),
      payload: { type: "task_complete", turn_id: "t5", root_turn_id: "t5", duration_ms: 1000, last_agent_message: "large-2" },
    })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 4300).toISOString(),
      payload: { type: "agent_message", message: "b".repeat(2048) },
    });
  await fs.writeFile(rollout, largeRewritten);
  const statAfterLargeAnchorRewrite = await fs.stat(rollout);
  assert.equal(statAfterLargeAnchorRewrite.ino, statBeforeLargeAnchorRewrite.ino);
  assert.ok(statAfterLargeAnchorRewrite.size > statBeforeLargeAnchorRewrite.size);
  for (let attempt = 0; delivered.length < 5 && attempt < 80; attempt++) await delay(25);
  await delay(80);
  assert.equal(delivered.length, 5, "boundary anchor mismatch beyond 64 KiB prefix must detect in-place rewrite and deliver");

  // Exact-same-size in-place rewrite (same inode, same byte size, newer mtime, different boundary content).
  const statBeforeSameSize = await fs.stat(rollout);
  const sameSizeRewrite = sharedPrefix
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 4400).toISOString(),
      payload: { type: "task_complete", turn_id: "t6", root_turn_id: "t6", duration_ms: 1000, last_agent_message: "large-3" },
    })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 4500).toISOString(),
      payload: { type: "agent_message", message: "c".repeat(2048) },
    });
  assert.equal(Buffer.byteLength(sameSizeRewrite), statBeforeSameSize.size, "same-size rewrite must match previous byte size");
  await fs.writeFile(rollout, sameSizeRewrite);
  const bumpedMtime = new Date(Math.ceil(statBeforeSameSize.mtimeMs) + 2000);
  await fs.utimes(rollout, bumpedMtime, bumpedMtime);
  for (let attempt = 0; delivered.length < 6 && attempt < 80; attempt++) await delay(25);
  await delay(80);
  assert.equal(delivered.length, 6, "same-size in-place rewrite with changed boundary content must rescan and deliver");
});

test("Bark rolling recency floor suppresses stale Claude and Antigravity events after >24h uptime while allowing fresh completions", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-clients-floor-"));
  const env = { CODEX_HOME: path.join(home, "codex"), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  const claude = path.join(home, "Library", "Application Support", "Claude-3p", "claude-code-sessions", "workspace");
  const antigravity = path.join(home, ".gemini", "antigravity");
  await fs.mkdir(folder, { recursive: true });
  await fs.mkdir(claude, { recursive: true });
  await fs.mkdir(antigravity, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title: "", body: "", ref: "3".repeat(32) }));

  const database = new DatabaseSync(path.join(antigravity, "conversation_summaries.db"));
  database.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, killed INTEGER, nesting_depth INTEGER,
    parent_conversation_id TEXT, last_user_input_step_index INTEGER, last_user_input_time TEXT, last_modified_time TEXT, step_count INTEGER, title TEXT
  )`);
  const update = database.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");

  let clock = Date.now();
  const startup = clock;
  const sessionId = "local_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const claudeFile = path.join(claude, sessionId + ".json");
  const journal = await claudeJournal(home);

  const pushes = [];
  const bark = createBarkNotifications({
    env,
    home,
    platform: "darwin",
    now: () => clock,
    scanIntervalMs: 25,
    secretStore: { async get() { return url; } },
    async fetchImpl(_address, init) {
      pushes.push(JSON.parse(init.body));
      return Response.json({ code: 200 });
    },
  });
  t.after(async () => { await bark.close(); database.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });

  // Advance uptime past 24h.
  clock = startup + 26 * 60 * 60 * 1000;

  // 1. Antigravity conversation whose final transcript line finished 25h ago gets a fresh metadata touch.
  const staleConv = "55555555-5555-5555-5555-555555555555";
  const staleStart = new Date(startup + 1000).toISOString();
  const staleEnd = new Date(startup + 60000).toISOString();
  const agFolder = path.join(antigravity, "brain", staleConv, ".system_generated", "logs");
  await fs.mkdir(agFolder, { recursive: true });
  await fs.writeFile(
    path.join(agFolder, "transcript.jsonl"),
    line({ type: "USER_INPUT", step_index: 0, created_at: staleStart, content: "old prompt" })
    + line({ type: "PLANNER_RESPONSE", status: "DONE", source: "MODEL", step_index: 1, created_at: staleEnd, content: "old reply" }),
  );
  update.run(staleConv, "CASCADE_RUN_STATUS_IDLE", 0, 0, 0, "", 0, staleStart, new Date(clock).toISOString(), 2, "stale");

  // 2. Claude session created after startup, with a stale first completion (>1h old).
  await journal.write(journal.human(startup + 2000, "human-stale"), journal.answer(startup + 60000, "assistant-1"));
  await fs.writeFile(claudeFile, JSON.stringify({
    ...journal.metadata,
    sessionId,
    createdAt: startup + 1000,
    completedTurns: 1,
    latestUserFrameAt: startup + 2000,
    lastTurnEdgeAt: startup + 60000,
    title: "Early session",
  }));
  await delay(140);
  assert.equal(pushes.length, 0, "stale >1h-old Claude and Antigravity completions must be ignored after >24h uptime");

  // 3. A fresh turn in the same early Claude session notifies once.
  await journal.write(
    journal.human(startup + 2000, "human-stale"),
    journal.answer(startup + 60000, "assistant-0"),
    journal.human(clock - 5000, "human-fresh"),
    journal.answer(clock, "assistant-1"),
  );
  await fs.writeFile(claudeFile, JSON.stringify({
    ...journal.metadata,
    sessionId,
    createdAt: startup + 1000,
    completedTurns: 2,
    latestUserFrameAt: clock - 5000,
    lastTurnEdgeAt: clock,
    title: "Early session",
  }));
  for (let attempt = 0; pushes.length < 1 && attempt < 80; attempt++) await delay(25);
  await delay(80);
  assert.equal(pushes.length, 1, "fresh turn in an early Claude session must still deliver once");
  assert.match(pushes[0].title, /Claude/);
});

test("Bark rescans a >64 KiB Codex rollout rewritten in place with identical size, head, and trailing 512 bytes", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-same-size-rewrite-"));
  const sessions = path.join(home, "codex", "sessions");
  const env = { CODEX_HOME: path.dirname(sessions), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "f".repeat(32) }));

  const clock = Date.now();
  const rollout = path.join(sessions, "rollout-same-size.jsonl");
  const head = line({ type: "session_meta", payload: { id: "same-size-session", source: "vscode" } })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 1000).toISOString(),
      payload: { type: "task_complete", turn_id: "turn-initial", root_turn_id: "turn-initial", duration_ms: 5000, last_agent_message: "initial done" },
    })
    + line({
      type: "event_msg",
      timestamp: new Date(clock + 1500).toISOString(),
      payload: { type: "agent_message", message: "H".repeat(66 * 1024) },
    });
  const middleCompletion = line({
    type: "event_msg",
    timestamp: new Date(clock + 2000).toISOString(),
    payload: { type: "task_complete", turn_id: "turn-middle-rewrite", root_turn_id: "turn-middle-rewrite", duration_ms: 6000, last_agent_message: "rewritten done" },
  });
  const middlePrefix = '{"type":"event_msg","payload":{"type":"agent_message","message":"';
  const middleSuffix = '"}}\n';
  const padLen = Buffer.byteLength(middleCompletion) - Buffer.byteLength(middlePrefix) - Buffer.byteLength(middleSuffix);
  assert.ok(padLen > 0, "middle placeholder must fit exact completion byte length");
  const middlePlaceholder = middlePrefix + "M".repeat(padLen) + middleSuffix;
  assert.equal(Buffer.byteLength(middlePlaceholder), Buffer.byteLength(middleCompletion));
  const tailSuffix = line({
    type: "event_msg",
    timestamp: new Date(clock + 2500).toISOString(),
    payload: { type: "agent_message", message: "T".repeat(700) },
  });

  const initialContent = Buffer.from(head + middlePlaceholder + tailSuffix, "utf8");
  const rewrittenContent = Buffer.from(head + middleCompletion + tailSuffix, "utf8");
  assert.equal(initialContent.length, rewrittenContent.length);
  assert.ok(initialContent.length > 64 * 1024);
  assert.equal(initialContent.subarray(0, 64 * 1024).equals(rewrittenContent.subarray(0, 64 * 1024)), true);
  assert.equal(initialContent.subarray(initialContent.length - 512).equals(rewrittenContent.subarray(rewrittenContent.length - 512)), true);

  await fs.writeFile(rollout, initialContent);
  const statBefore = await fs.stat(rollout);

  const pushes = [];
  const bark = createBarkNotifications({
    env,
    home,
    now: () => clock,
    scanIntervalMs: 25,
    secretStore: { async get() { return url; } },
    async fetchImpl(_address, init) {
      pushes.push(JSON.parse(init.body));
      return Response.json({ code: 200 });
    },
  });
  t.after(async () => { await bark.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });

  for (let attempt = 0; pushes.length < 1 && attempt < 80; attempt++) await delay(25);
  assert.equal(pushes.length, 1, "initial completion establishes cached cursor");

  // Rewrite the exact same inode in place with identical size, first 64 KiB, and final 512 bytes, changing only mtime and middle bytes.
  const handle = await fs.open(rollout, "r+");
  try {
    await handle.write(rewrittenContent, 0, rewrittenContent.length, 0);
  } finally {
    await handle.close();
  }
  const bumpedMtime = new Date(Math.ceil(statBefore.mtimeMs) + 2000);
  await fs.utimes(rollout, bumpedMtime, bumpedMtime);
  const statAfter = await fs.stat(rollout);
  assert.equal(statAfter.ino, statBefore.ino);
  assert.equal(statAfter.size, statBefore.size);
  assert.notEqual(statAfter.mtimeMs, statBefore.mtimeMs);

  for (let attempt = 0; pushes.length < 2 && attempt < 80; attempt++) await delay(25);
  await delay(80);
  assert.equal(pushes.length, 2, "same-size in-place rewrite must rescan tail and deliver newly inserted task_complete once");
});

test("Bark delivers a Codex task_complete starting right after a newline at the 1 MiB tail boundary and drops mid-line fragments", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-bark-tail-boundary-"));
  const sessions = path.join(home, "codex", "sessions");
  const env = { CODEX_HOME: path.dirname(sessions), XDG_CONFIG_HOME: path.join(home, "settings") };
  const folder = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "bark.json"), JSON.stringify({ enabled: true, minutes: 0, title, body, ref: "f".repeat(32) }));

  const clock = Date.now();
  const MB = 1024 * 1024;

  // File 1: byte [size - 1 MiB - 1] is 0x0a ('\n'), and byte [size - 1 MiB] starts a complete task_complete row.
  const exactBoundaryCompletion = line({
    type: "event_msg",
    timestamp: new Date(clock + 1000).toISOString(),
    payload: { type: "task_complete", turn_id: "turn-exact-boundary", root_turn_id: "turn-exact-boundary", duration_ms: 5000, last_agent_message: "boundary done" },
  });
  const tailWrapperPrefix = '{"type":"event_msg","payload":{"type":"agent_message","message":"';
  const tailWrapperSuffix = '"}}\n';
  const tailPadLen = MB - Buffer.byteLength(exactBoundaryCompletion) - Buffer.byteLength(tailWrapperPrefix) - Buffer.byteLength(tailWrapperSuffix);
  assert.ok(tailPadLen > 0);
  const exactTail = exactBoundaryCompletion + tailWrapperPrefix + "B".repeat(tailPadLen) + tailWrapperSuffix;
  assert.equal(Buffer.byteLength(exactTail), MB);
  const file1 = Buffer.from(
    line({ type: "session_meta", payload: { id: "boundary-exact-session", source: "vscode" } })
    + line({ type: "event_msg", payload: { type: "agent_message", message: "P".repeat(2048) } })
    + exactTail,
    "utf8",
  );
  assert.equal(file1[file1.length - MB - 1], 0x0a, "byte right before 1 MiB tail must be newline");
  await fs.writeFile(path.join(sessions, "rollout-exact-boundary.jsonl"), file1);

  // File 2: byte [size - 1 MiB - 1] is mid-line (not '\n'), so the split first line must be dropped while a later complete row delivers.
  const splitLine = line({
    type: "event_msg",
    timestamp: new Date(clock + 2000).toISOString(),
    payload: { type: "task_complete", turn_id: "turn-split", root_turn_id: "turn-split", duration_ms: 5000, last_agent_message: "X".repeat(256) },
  });
  const afterSplitCompletion = line({
    type: "event_msg",
    timestamp: new Date(clock + 3000).toISOString(),
    payload: { type: "task_complete", turn_id: "turn-after-split", root_turn_id: "turn-after-split", duration_ms: 5000, last_agent_message: "after split done" },
  });
  const splitOverlap = 40;
  const tail2PadLen = MB - (Buffer.byteLength(splitLine) - splitOverlap) - Buffer.byteLength(afterSplitCompletion) - Buffer.byteLength(tailWrapperPrefix) - Buffer.byteLength(tailWrapperSuffix);
  assert.ok(tail2PadLen > 0);
  const file2 = Buffer.from(
    line({ type: "session_meta", payload: { id: "boundary-split-session", source: "vscode" } })
    + line({ type: "event_msg", payload: { type: "agent_message", message: "Q".repeat(2048) } })
    + splitLine
    + afterSplitCompletion
    + tailWrapperPrefix + "S".repeat(tail2PadLen) + tailWrapperSuffix,
    "utf8",
  );
  assert.notEqual(file2[file2.length - MB - 1], 0x0a, "byte right before 1 MiB tail must be mid-line");
  await fs.writeFile(path.join(sessions, "rollout-split-boundary.jsonl"), file2);

  const pushes = [];
  const bark = createBarkNotifications({
    env,
    home,
    now: () => clock,
    scanIntervalMs: 25,
    secretStore: { async get() { return url; } },
    async fetchImpl(_address, init) {
      pushes.push(JSON.parse(init.body));
      return Response.json({ code: 200 });
    },
  });
  t.after(async () => { await bark.close(); await fs.rm(home, { recursive: true, force: true, maxRetries: 8 }); });

  for (let attempt = 0; pushes.length < 2 && attempt < 80; attempt++) await delay(25);
  await delay(80);
  assert.equal(pushes.length, 2, "must deliver both exact-boundary completion and post-split completion while safely ignoring the split line");
});

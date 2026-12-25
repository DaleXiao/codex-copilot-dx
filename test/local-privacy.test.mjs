import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { userSettingsPath, readUserSettings } from "../src/user-settings.mjs";
import { createStreamPerformanceMetrics } from "../src/stream-performance.mjs";
import { runWithRequestContext } from "../src/request-context.mjs";

function fixture(t, extra = {}, privacyOptions = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-")), options = { home, env: {} }, file = userSettingsPath(options);
  fs.mkdirSync(path.dirname(file), { recursive: true });fs.writeFileSync(file, JSON.stringify({ terminal_color_theme: "pink", future: "retained" }));
  let state = "not_downloaded", calls = 0, fail = false;
  const model = { snapshot: () => ({ state }), installed: async () => state !== "not_downloaded", download: async () => { if (fail) throw Error("offline");state = "installed"; }, load: async () => { state = "ready"; },
    find: async texts => { calls++;if (fail) throw Error("offline");return texts.map(() => []); }, stop: () => { state = "installed"; }, remove: async () => { state = "not_downloaded"; }, close() {}, busy: () => false, ...extra };
  const privacy = createLocalPrivacy({ ...options, model, ...privacyOptions });t.after(() => { privacy.close();fs.rmSync(home, { recursive: true, force: true }); });
  return { privacy, model, file, options, calls: () => calls, fail: value => { fail = value; } };
}
async function waitForJobs(jobs, count) {
  for (let attempt = 0; attempt < 30 && jobs.length < count; attempt++) await new Promise(setImmediate);
  assert.equal(jobs.length, count);
}
async function enable(f, mode) {
  await f.privacy.action({ action: "enable", ...(mode ? { mode } : {}), revision: f.privacy.snapshot().revision });
  for (let i = 0; i < 40 && f.privacy.snapshot().action_pending; i++) await new Promise(resolve => setTimeout(resolve, 5));
}
test("protocol adapters can own a masking session and release its restoration map", async t => {
  const f=fixture(t);await enable(f);
  const token="ghp_"+"a".repeat(36),body={messages:[{role:"user",content:token}]};
  const session=await f.privacy.prepareSession(body,{protocol:"chat",client:"gemini"});
  assert.ok(session.count>0);assert.equal(body.messages[0].content,token);
  const masked=session.body.messages[0].content;assert.notEqual(masked,token);assert.equal(session.restoreText(masked),token);
  session.release();assert.equal(session.restoreText(masked),masked);
});
test("concurrent long-text checks keep rule-cache keys and restoration scoped to each request", async t => {
  const jobs = [], f = fixture(t, { find: (texts, options) => new Promise(resolve => jobs.push({ texts, options, resolve })) });
  await enable(f);
  const inputs = ["ordinary text ".repeat(50) + " password=first-private-value", "another passage ".repeat(70) + " password=second-private-value"];
  const pending = inputs.map(input => f.privacy.prepareSession({ input }, { protocol: "responses", client: "codex" }));
  await waitForJobs(jobs, 2);
  for (const job of jobs.toReversed()) job.resolve(job.texts.map(() => []));
  const sessions = await Promise.all(pending);
  for (let i = 0; i < sessions.length; i++) {
    assert.ok(!sessions[i].body.input.includes(i ? "second-private-value" : "first-private-value"));
    assert.equal(sessions[i].restoreText(sessions[i].body.input), inputs[i]);sessions[i].release();
  }
  for (const input of inputs) {
    const session = await f.privacy.prepareSession({ input }, { protocol: "responses", client: "codex" });
    assert.equal(session.restoreText(session.body.input), input);assert.notEqual(session.body.input, input);session.release();
  }
  assert.equal(jobs.length, 2, "Hot histories keep the existing detection cache");
});
test("cold detection gets a bounded longer wait while exact hot history submits no new work", async t => {
  const f = fixture(t);await enable(f, "strict");
  const input = Array.from({ length: 2200 }, (_, i) => "ordinary history line " + i + " with additional text 中文\n").join("");
  const metrics = createStreamPerformanceMetrics();
  const observe = async () => {
    const tracker = metrics.begin("responses", { requestId: "isolated" });
    await runWithRequestContext({ streamPerformance: tracker }, () => f.privacy.prepare({ input }, { protocol: "responses" }));
    tracker.finish({ statusCode: 200 });return metrics.snapshot().recent_requests.at(-1).context;
  };
  const cold = await observe(), before = f.calls();
  assert.ok(cold.privacy_pending_bytes >= 64 * 1024);assert.equal(cold.privacy_wait_budget_ms, 60000);
  const hot = await observe();assert.equal(hot.privacy_pending_bytes, 0);assert.equal(hot.privacy_wait_budget_ms, 15000);
  assert.equal(f.calls(), before);
});

test("explicit detector wait budgets remain authoritative for isolated timeout and recovery tests", async t => {
  const f = fixture(t, {}, { checkTimeoutMs: 500 });await enable(f);
  const input = Array.from({ length: 1500 }, (_, i) => "varied ordinary line " + i + " ".repeat(40) + "\n").join("");
  const metrics = createStreamPerformanceMetrics(), tracker = metrics.begin("responses", { requestId: "isolated" });
  await runWithRequestContext({ streamPerformance: tracker }, () => f.privacy.prepare({ input }, { protocol: "responses" }));
  tracker.finish({ statusCode: 200 });
  assert.equal(metrics.snapshot().recent_requests.at(-1).context.privacy_wait_budget_ms, 500);
});

test("production wait covers uncached texts between one native batch and the old 64 KiB cutoff", async t => {
  const jobs=[];const f=fixture(t,{find:(texts,options)=>new Promise(resolve=>jobs.push({texts,options,resolve}))});await enable(f,"strict");
  t.mock.timers.enable({apis:["setTimeout"]});
  const input=Array.from({length:480},(_,i)=>"line "+i+" contains ordinary sample text for an isolated history.\n").join("");
  assert.ok(Buffer.byteLength(input)>16*1024&&Buffer.byteLength(input)<64*1024);
  let forwarded=0;const wrapped=f.privacy.wrap(async()=>{forwarded++;return "ok";},{protocol:"responses"});
  const result=wrapped({input});await waitForJobs(jobs,1);t.mock.timers.tick(18000);await new Promise(setImmediate);
  assert.equal(forwarded,0,"provider must await the complete protected check");
  jobs[0].resolve([[]]);assert.equal(await result,"ok");assert.equal(forwarded,1);assert.equal(f.privacy.snapshot().last_check.wait_budget_ms,60000);
});

test("Windows Antigravity returns a retryable privacy timeout and reuses its in-flight work", async t => {
  const jobs = [];
  const f = fixture(t, {
    find: (texts, options) => new Promise(resolve => jobs.push({ texts, options, resolve })),
  }, { platform: "win32" });
  await enable(f, "strict");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const body = { messages: [{ role: "user", content: "synthetic history\n".repeat(1200) }] };
  let dispatched = 0;
  const invoke = f.privacy.wrap(async value => { dispatched++;return value; }, { protocol: "chat", client: "gemini" });
  const check = assert.rejects(invoke(body), { code: "ccdx_privacy_check_timeout", statusCode: 503, retryAfter: 5 });
  await waitForJobs(jobs, 1);
  t.mock.timers.tick(45_001);
  await check;
  assert.equal(dispatched, 0);
  assert.equal(f.privacy.snapshot().last_check.wait_budget_ms, 45_000);
  assert.equal(jobs[0].options.workSignal.aborted, false);
  const retry = invoke(body);
  jobs[0].resolve([[]]);
  assert.equal(await retry, body);
  assert.equal(jobs.length, 1);
  assert.equal(dispatched, 1);

  const controller = new AbortController();
  const other = { messages: [{ role: "user", content: body.messages[0].content + "different" }] };
  const cancelled = assert.rejects(invoke(other, { signal: controller.signal }), { name: "AbortError" });
  await waitForJobs(jobs, 2);
  controller.abort();
  await cancelled;
  assert.equal(jobs[1].options.workSignal.aborted, true);
  assert.equal(dispatched, 1);
  jobs[1].resolve([[]]);
});

test("Windows Copilot masks the entire changed history after reusing long pieces", async t => {
  const chunks = [];
  const marker = "synthetic private specimen";
  const f = fixture(t, { find: async texts => texts.map(text => {
    chunks.push(text);
    const start = Buffer.from(text).indexOf(marker);
    return start < 0 ? [] : [{ start, end: start + Buffer.byteLength(marker), label: "common_secret", score: 0.96 }];
  }) }, { platform: "win32", env: { CCDX_ANTIGRAVITY_PRIVACY_PIECES: "1" } });
  await enable(f);
  const input = marker + Array.from({ length: 2200 }, (_, i) => `\nHistory line ${i} 中文😀 ${"synthetic ".repeat(5)}`).join("");
  const prepare = content => f.privacy.prepareSession({ messages: [{ role: "user", content }] }, { protocol: "chat", client: "gemini" });
  for (const content of [input, input.slice(0, -4700)]) {
    const session = await prepare(content);
    const masked = session.body.messages[0].content;
    assert.ok(!masked.includes(marker));
    assert.equal(session.restoreText(masked), content);
    session.release();
  }
  assert.ok(chunks.length >= 3 && chunks.every(piece => Buffer.byteLength(piece) <= 32 * 1024));
  assert.equal(chunks.length, new Set(chunks).size, "unchanged native jobs are submitted only once");

  const defaultInputs = [];
  const defaults = fixture(t, { find: async texts => texts.map(text => { defaultInputs.push(text);return []; }) }, { platform: "win32" });
  await enable(defaults);
  await defaults.privacy.prepare({ messages: [{ role: "user", content: input }] }, { protocol: "chat", client: "gemini" });
  assert.deepEqual(defaultInputs, [input]);

  const geminiChunks = [];
  const geminiPieces = fixture(t, { find: async texts => texts.map(text => {
    geminiChunks.push(text);
    const start = Buffer.from(text).indexOf(marker);
    return start < 0 ? [] : [{ start, end: start + Buffer.byteLength(marker), label: "common_secret", score: 0.96 }];
  }) }, { platform: "win32", env: { CCDX_ANTIGRAVITY_PRIVACY_PIECES: "1" } });
  await enable(geminiPieces);
  const geminiSession = await geminiPieces.privacy.prepareSession(
    { request: { contents: [{ role: "user", parts: [{ text: input }] }] } },
    { protocol: "gemini", client: "gemini" },
  );
  assert.ok(!geminiSession.body.request.contents[0].parts[0].text.includes(marker));
  assert.equal(geminiSession.restoreText(geminiSession.body.request.contents[0].parts[0].text), input);
  geminiSession.release();
  assert.ok(geminiChunks.length >= 3 && geminiChunks.every(piece => Buffer.byteLength(piece) <= 32 * 1024));
});

test("Windows Antigravity 45s timeout continues warming queued batches for the retry instead of dropping them", async t => {
  const jobs = [];
  const f = fixture(t, {
    find: (texts, options) => new Promise(resolve => jobs.push({ texts, options, resolve })),
  }, { platform: "win32", batchBytes: 1024, maxConcurrent: 1 });
  await enable(f, "strict");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const body = {
    messages: [
      { role: "user", content: "first-chunk-".repeat(1500) },
      { role: "assistant", content: "second-chunk-".repeat(1500) },
    ],
  };
  const first = assert.rejects(
    f.privacy.prepare(body, { protocol: "chat", client: "gemini" }),
    { code: "ccdx_privacy_check_timeout", statusCode: 503, retryAfter: 5 },
  );
  await waitForJobs(jobs, 1);
  t.mock.timers.tick(45_001);
  await first;
  assert.equal(jobs[0].options.workSignal.aborted, false);
  // First batch finishes while Antigravity waits Retry-After: 5 -> queued second batch runs and warms cache.
  jobs[0].resolve([[]]);
  await waitForJobs(jobs, 2);
  jobs[1].resolve([[]]);
  for (let i = 0; i < 10 && f.privacy.snapshot().detection.pending_texts > 0; i++) await new Promise(setImmediate);
  assert.equal(f.privacy.snapshot().detection.skipped_texts, 0);
  // Retry completes immediately from cache without resubmitting either batch.
  assert.equal(await f.privacy.prepare(body, { protocol: "chat", client: "gemini" }), body);
  assert.equal(jobs.length, 2);
});

test("compact multi-window native plans extend the default budget while short checks retain 15 seconds", async t => {
  const jobs=[];const f=fixture(t,{find:(texts,options)=>new Promise(resolve=>jobs.push({texts,options,resolve}))});await enable(f,"strict");
  t.mock.timers.enable({apis:["setTimeout"]});
  const long=f.privacy.prepare({input:"compact model input"},{protocol:"responses"});await waitForJobs(jobs,1);
  jobs[0].options.onPlan({text_index:0,pending_windows:3,total_windows:4});
  let finished=false;long.finally(()=>{finished=true;}).catch(()=>{});t.mock.timers.tick(15001);await new Promise(setImmediate);assert.equal(finished,false);
  jobs[0].resolve([[]]);await long;assert.equal(f.privacy.snapshot().last_check.wait_budget_ms,60000);
  const short=f.privacy.prepare({input:"another short input"},{protocol:"responses"});await waitForJobs(jobs,2);
  const failed=assert.rejects(short,{code:"ccdx_privacy_check_timeout"});t.mock.timers.tick(15001);await failed;jobs[1].resolve([[]]);
});

test("explicit wait limits cannot be overridden by native planning", async t => {
  const jobs=[];const f=fixture(t,{find:(texts,options)=>new Promise(resolve=>jobs.push({texts,options,resolve}))},{checkTimeoutMs:500});await enable(f,"strict");
  t.mock.timers.enable({apis:["setTimeout"]});
  const result=f.privacy.prepare({input:"compact input"},{protocol:"responses"});await waitForJobs(jobs,1);
  jobs[0].options.onPlan({text_index:0,pending_windows:20,total_windows:20});
  const failed=assert.rejects(result,{code:"ccdx_privacy_check_timeout"});t.mock.timers.tick(501);await failed;jobs[0].resolve([[]]);
  assert.equal(f.privacy.snapshot().last_check.wait_budget_ms,500);
});
test("default-off requests keep identity and never load the model or write settings", async t => {
  const f = fixture(t), before = fs.readFileSync(f.file), value = { model: "one", input: "api_key=private-value" };
  assert.equal(await f.privacy.prepare(value, { protocol: "responses" }), value);assert.equal(f.calls(), 0);
  assert.deepEqual(fs.readFileSync(f.file), before);assert.equal(fs.existsSync(path.join(path.dirname(f.file), "privacy-key")), false);
});

test("enable becomes effective after preparation, retains configuration, and reuses detection results", async t => {
  const f = fixture(t);await enable(f);assert.equal(f.privacy.snapshot().enabled, true);
  const value = { model: "one", input: "api_key=private-value" };
  const first = await f.privacy.prepare(value, { protocol: "responses", client: "codex" });assert.notEqual(first.input, value.input);
  const second = await f.privacy.prepare(value, { protocol: "responses", client: "codex" });assert.equal(second.input, first.input);assert.equal(f.calls(), 1);
  const saved = readUserSettings(f.options);assert.equal(saved.terminal_color_theme, "pink");assert.equal(saved.future, "retained");
  await f.privacy.action({ action: "disable", revision: f.privacy.snapshot().revision });
  assert.equal(await f.privacy.prepare(value, { protocol: "responses" }), value);
});
test("download failure never activates protection or overwrites saved preferences", async t => {
  const f = fixture(t), before = fs.readFileSync(f.file);f.fail(true);await enable(f);
  assert.equal(f.privacy.snapshot().enabled, false);assert.deepEqual(fs.readFileSync(f.file), before);assert.equal(f.privacy.snapshot().error, "ccdx_privacy_unavailable");
});
test("preparing a component upgrade does not demote working compatible protection when downloading fails", async t => {
  let state = "ready";
  const f = fixture(t, { snapshot: () => ({ state }), installed: async () => false, load: async () => {},
    download: async options => { if (!options?.background) state = "error";throw Object.assign(Error("download failed"), { code: "ccdx_privacy_download_unavailable" }); } });
  fs.writeFileSync(f.file, JSON.stringify({ privacy_enabled: true }));
  await f.privacy.action({ action: "enable", revision: f.privacy.snapshot().revision });await new Promise(setImmediate);
  assert.equal(f.privacy.snapshot().enabled, true);assert.equal(f.privacy.snapshot().effective_enabled, true);
  assert.equal(f.privacy.snapshot().error, "ccdx_privacy_download_unavailable");
  assert.deepEqual(await f.privacy.prepare({ input: "synthetic continued protection" }, { protocol: "responses" }), { input: "synthetic continued protection" });
});
test("a successful detector recovery clears a stale startup error without changing saved intent", async t => {
  let ready = false;
  const f = fixture(t, { snapshot: () => ({ state: ready ? "ready" : "error" }), load: async () => { if (!ready) throw Error("startup unavailable"); },
    find: async texts => { ready = true;return texts.map(() => []); } });
  fs.writeFileSync(f.file, JSON.stringify({ privacy_enabled: true }));f.privacy.settingsChanged();await new Promise(setImmediate);
  assert.equal(f.privacy.snapshot().error, "ccdx_privacy_unavailable");
  await f.privacy.prepare({ input: "synthetic recovery" }, { protocol: "responses" });
  assert.equal(f.privacy.snapshot().error, undefined);assert.equal(f.privacy.snapshot().effective_enabled, true);
});
test("failed checks never invoke the provider and stale settings cannot be applied", async t => {
  const f = fixture(t);await enable(f, "strict");f.fail(true);let calls = 0;
  const invoke = f.privacy.wrap(async () => { calls++; }, { protocol: "responses", client: "codex" });
  await assert.rejects(invoke({ input: "new text" }));assert.equal(calls, 0);
  await assert.rejects(f.privacy.action({ action: "disable", revision: "stale" }), { code: "ccdx_privacy_settings_changed" });
  assert.equal(f.privacy.snapshot().enabled, true);
});
test("cancellation detaches one waiter while shared local detection can finish for another", async t => {
  let resolve;const f = fixture(t, { find: () => new Promise(done => { resolve = done; }) });await enable(f);
  const controller = new AbortController(), value = { input: "new text" };
  const one = f.privacy.prepare(value, { protocol: "responses", signal: controller.signal });
  const two = f.privacy.prepare(value, { protocol: "responses" });controller.abort(Error("cancelled"));
  await assert.rejects(one, /cancelled/);resolve([[]]);assert.equal(await two, value);
});
test("the final waiter leaves submitted work available to retries and the completion cache", async t => {
  const jobs = [];
  const f = fixture(t, { find: texts => new Promise(resolve => { jobs.push({ texts, resolve }); }) });await enable(f);
  const abort = new AbortController(), value = { input: "unshared synthetic text" };
  const pending = f.privacy.prepare(value, { protocol: "responses", signal: abort.signal });await new Promise(setImmediate);
  abort.abort(Error("cancelled"));await assert.rejects(pending, /cancelled/);
  const next = f.privacy.prepare(value, { protocol: "responses" });await new Promise(setImmediate);assert.equal(jobs.length, 1);
  jobs[0].resolve([[]]);assert.equal(await next, value);
  assert.equal(await f.privacy.prepare(value, { protocol: "responses" }), value);assert.equal(jobs.length, 1);
});

test("a slow check survives the request deadline and warms the next attempt without upstream disclosure", async t => {
  let calls = 0, upstream = 0, finish;
  const f = fixture(t, { find: () => { calls++;return new Promise(resolve => { finish = resolve; }); } }, { checkTimeoutMs: 10 });await enable(f, "strict");
  const value = { input: "long synthetic history" }, invoke = f.privacy.wrap(async body => { upstream++;return body; }, { protocol: "responses" });
  const keepAlive = setTimeout(() => {}, 1000);t.after(() => clearTimeout(keepAlive));
  await assert.rejects(invoke(value), error => error.code === "ccdx_privacy_check_timeout" && error.retryAfter === 5 && /still running/.test(error.message));
  assert.equal(upstream, 0);assert.equal(calls, 1);finish([[]]);await new Promise(setImmediate);
  assert.equal(await invoke(value), value);assert.equal(calls, 1);assert.equal(upstream, 1);
});

test("invalid detector results never poison a text's cache and failures can recover", async t => {
  let calls = 0;
  const f = fixture(t, { find: async texts => { calls++;return calls === 1 ? [[{ start: 0, end: 9999, label: "common_secret", score: .99 }]] : texts.map(() => null); } });await enable(f, "strict");
  const value = { input: "synthetic text" };
  await assert.rejects(f.privacy.prepare(value, { protocol: "responses" }), { code: "ccdx_privacy_engine_invalid" });
  assert.equal(await f.privacy.prepare(value, { protocol: "responses" }), value);assert.equal(calls, 2);
  assert.equal(await f.privacy.prepare(value, { protocol: "responses" }), value);assert.equal(calls, 2);
});

test("cancelled histories retain completed batches and skip work that was not submitted", async t => {
  const jobs = [], f = fixture(t, { find: texts => new Promise(resolve => { jobs.push({ texts, resolve }); }) }, { batchBytes: 16 });await enable(f, "strict");
  const value = { messages: ["first whole text", "second whole text", "third whole text"].map(content => ({ role: "user", content })) }, abort = new AbortController();
  const pending = f.privacy.prepare(value, { protocol: "messages", signal: abort.signal });await new Promise(setImmediate);assert.equal(jobs.length, 1);
  abort.abort(Error("cancelled"));await assert.rejects(pending, /cancelled/);
  jobs[0].resolve([[]]);await new Promise(setImmediate);assert.equal(jobs.length, 1);
  const retry = f.privacy.prepare(value, { protocol: "messages" });await waitForJobs(jobs, 2);assert.deepEqual(jobs[1].texts, ["second whole text"]);
  jobs[1].resolve([[]]);await waitForJobs(jobs, 3);assert.deepEqual(jobs[2].texts, ["third whole text"]);
  jobs[2].resolve([[]]);assert.equal(await retry, value);
  assert.equal(await f.privacy.prepare(value, { protocol: "messages" }), value);assert.equal(jobs.length, 3);
});

test("one caller leaving does not discard an unsubmitted text still needed by another", async t => {
  const jobs = [], f = fixture(t, { find: texts => new Promise(resolve => { jobs.push({ texts, resolve }); }) }, { batchBytes: 16 });await enable(f, "strict");
  const abort = new AbortController(), first = f.privacy.prepare({ messages: ["first whole text", "second whole text", "shared whole text"].map(content => ({ role: "user", content })) }, { protocol: "messages", signal: abort.signal });
  await new Promise(setImmediate);
  const second = f.privacy.prepare({ input: "shared whole text" }, { protocol: "responses" });
  abort.abort(Error("cancelled"));await assert.rejects(first, /cancelled/);jobs[0].resolve([[]]);await new Promise(setImmediate);
  await waitForJobs(jobs, 2);assert.deepEqual(jobs[1].texts, ["shared whole text"]);jobs[1].resolve([[]]);await second;assert.equal(jobs.length, 2);
});

test("a request pins protection across an off switch while a later request keeps the original provider function", async t => {
  const f = fixture(t);await enable(f);
  const res = { write: () => true, end() {}, writeHead() {}, removeHeader() {}, getHeader() {}, once() {} };
  const fn = async body => body, context = { res, protocol: "responses", client: "codex" };
  const protectedCall = f.privacy.wrap(fn, context);
  await f.privacy.action({ action: "disable", revision: f.privacy.snapshot().revision });
  assert.match((await protectedCall({ input: "api_key=private-value" })).input, /\{\{CCDX_/);
  assert.match((await f.privacy.wrap(fn, context)({ input: "api_key=another-value" })).input, /\{\{CCDX_/);
  assert.equal(f.privacy.wrap(fn, { ...context, res: {} }), fn);
});


test("a fresh request sees external privacy policy edits, replacements and invalid settings", t => {
  const f = fixture(t), fn = async body => body, next = () => f.privacy.wrap(fn, { res: {}, protocol: "responses" });
  assert.equal(next(), fn);
  fs.writeFileSync(f.file, '{"privacy_enabled":true}');
  assert.notEqual(next(), fn);
  const original = fs.statSync(f.file);
  fs.writeFileSync(f.file, '{"privacy_enabled":  0}');
  fs.utimesSync(f.file, original.atime, original.mtime);
  assert.throws(next, /privacy_enabled must be a boolean/);
  fs.writeFileSync(f.file + ".replacement", '{"privacy_enabled":false}');
  fs.renameSync(f.file + ".replacement", f.file);
  assert.equal(next(), fn);
  fs.unlinkSync(f.file);assert.equal(next(), fn);
});

test("restoreToolValue restores masked tokens in kept keys and wrap marks the privacy request phase", async t => {
  const f = fixture(t);await enable(f);
  const secret = "ghp_" + "d".repeat(36);
  const res = { write: () => true, end() {}, writeHead() {}, removeHeader() {}, getHeader() {}, once() {} };
  const metrics = createStreamPerformanceMetrics(), tracker = metrics.begin("responses", { requestId: "phase-test" });
  let maskedToken, restoredTool;
  await runWithRequestContext({ streamPerformance: tracker }, async () => {
    const wrapped = f.privacy.wrap(async body => {
      assert.equal(metrics.snapshot().active_requests[0].phase, "privacy");
      maskedToken = body.messages[0].content;
      restoredTool = f.privacy.restoreToolValue(res, { url: maskedToken, name: `n ${maskedToken}` });
      return Response.json({ ok: true });
    }, { res, protocol: "messages", client: "claude_app" });
    await wrapped({ messages: [{ role: "user", content: secret }] });
    tracker.finish({ statusCode: 200 });
  });
  assert.notEqual(maskedToken, secret);
  assert.deepEqual(restoredTool, { url: secret, name: `n ${secret}` });
});

test("legacy configs remain strict, and opting into balanced mode preserves completed results and tightens the busy budget", async t => {
  let clock = 100_000;
  const jobs = [];
  const f = fixture(t, {
    find: texts => new Promise(resolve => jobs.push({ texts, resolve })),
  }, { batchBytes: 24, maxConcurrent: 1, now: () => clock, balancedWaitMs: 15_000, behindWaitMs: 2_000, behindDurationMs: 60_000 });
  fs.writeFileSync(f.file, JSON.stringify({ privacy_enabled: true }));
  assert.equal(f.privacy.snapshot().mode, "strict");
  await f.privacy.action({ action: "mode", mode: "balanced", revision: f.privacy.snapshot().revision });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ruleToken = "ghp_" + "z".repeat(36);
  const newestText = "Latest prompt mentions private-codename-alpha";
  const body = {
    messages: [
      { role: "user", content: `Old history secret ${ruleToken}` },
      { role: "user", content: newestText },
    ],
  };
  const metrics = createStreamPerformanceMetrics();
  const tracker1 = metrics.begin("responses", { requestId: "balanced-timeout-1" });
  const req1 = runWithRequestContext({ streamPerformance: tracker1 }, () => f.privacy.prepareSession(body, { protocol: "messages", client: "gemini" }));

  // Newest message is submitted first and AI-checked before the 15s budget expires.
  await waitForJobs(jobs, 1);
  assert.deepEqual(jobs[0].texts, [newestText]);
  const spanStart = Buffer.byteLength("Latest prompt mentions ");
  const spanEnd = spanStart + Buffer.byteLength("private-codename-alpha");
  jobs[0].resolve([[{ start: spanStart, end: spanEnd, label: "common_secret", score: 0.95 }]]);
  await waitForJobs(jobs, 2);

  // 15s deadline expires while old history is still scanning -> returns 200 partial with BOTH AI finding and rule masking.
  t.mock.timers.tick(15_001);
  const session1 = await req1;
  tracker1.finish({ statusCode: 200 });
  assert.ok(!session1.body.messages[0].content.includes(ruleToken), "deterministic rules must still mask unread history");
  assert.ok(!session1.body.messages[1].content.includes("private-codename-alpha"), "AI finding on newest message must be applied");
  assert.equal(session1.restoreText(session1.body.messages[0].content), body.messages[0].content);
  assert.equal(session1.restoreText(session1.body.messages[1].content), newestText);
  session1.release();

  const ctx1 = metrics.snapshot().recent_requests.at(-1).context;
  assert.equal(ctx1.privacy_state, "partial");
  assert.equal(ctx1.privacy_checked_texts, 1);
  assert.equal(ctx1.privacy_fallback_texts, 1);
  assert.equal(ctx1.privacy_wait_budget_ms, 15_000);
  assert.equal(f.privacy.snapshot().behind_remaining_ms, 60_000);

  // Background warming finishes old history -> next request reuses cache cleanly.
  jobs[1].resolve([[]]);
  for (let i = 0; i < 10 && f.privacy.snapshot().detection.pending_texts > 0; i++) await new Promise(setImmediate);

  // New uncached request during the 60s behind window uses tightened 2s wait budget.
  clock += 10_000;
  const tracker2 = metrics.begin("responses", { requestId: "balanced-behind-2" });
  const req2 = runWithRequestContext({ streamPerformance: tracker2 }, () => f.privacy.prepare({ messages: [{ role: "user", content: "Another slow uncached prompt" }] }, { protocol: "messages" }));
  await waitForJobs(jobs, 3);
  t.mock.timers.tick(2_001);
  await req2;
  tracker2.finish({ statusCode: 200 });
  const ctx2 = metrics.snapshot().recent_requests.at(-1).context;
  assert.equal(ctx2.privacy_state, "rules_only");
  assert.equal(ctx2.privacy_wait_budget_ms, 2_000);
  jobs[2].resolve([[]]);

  // After 60s expires, normal 15s wait budget is restored.
  clock += 65_000;
  assert.equal(f.privacy.snapshot().behind_remaining_ms, 0);
  const tracker3 = metrics.begin("responses", { requestId: "balanced-recovered-3" });
  const req3 = runWithRequestContext({ streamPerformance: tracker3 }, () => f.privacy.prepare({ messages: [{ role: "user", content: "Fresh post-cooldown prompt" }] }, { protocol: "messages" }));
  await waitForJobs(jobs, 4);
  jobs[3].resolve([[]]);
  await req3;
  tracker3.finish({ statusCode: 200 });
  assert.equal(metrics.snapshot().recent_requests.at(-1).context.privacy_wait_budget_ms, 15_000);
  assert.equal(metrics.snapshot().recent_requests.at(-1).context.privacy_state, "checked");
});

test("balanced mode falls back to rules_only during engine crash/cooldown while strict mode fails closed, and mode actions persist cleanly", async t => {
  const f = fixture(t, {
    find: async () => { throw Object.assign(new Error("cooling down"), { code: "ccdx_privacy_engine_unavailable", retryAfter: 30 }); },
  });
  await enable(f, "balanced");
  assert.equal(f.privacy.snapshot().mode, "balanced");

  const token = "ghp_" + "m".repeat(36);
  const metrics = createStreamPerformanceMetrics();
  const tracker = metrics.begin("responses", { requestId: "balanced-cooldown" });
  const session = await runWithRequestContext({ streamPerformance: tracker }, () => f.privacy.prepareSession({ input: `key ${token}` }, { protocol: "responses" }));
  tracker.finish({ statusCode: 200 });
  assert.ok(!session.body.input.includes(token), "rules must mask tokens even while AI engine is in cooldown");
  assert.equal(session.restoreText(session.body.input), `key ${token}`);
  session.release();
  const ctx = metrics.snapshot().recent_requests.at(-1).context;
  assert.equal(ctx.privacy_state, "rules_only");
  assert.equal(ctx.privacy_error, "ccdx_privacy_engine_unavailable");

  // Preview ("try") still fails closed when the detector fails.
  await assert.rejects(f.privacy.action({ action: "try", text: "sample" }), { code: "ccdx_privacy_engine_unavailable" });

  // Switch to strict via action("mode") -> persisted and fails closed.
  await assert.rejects(f.privacy.action({ action: "mode", mode: "invalid", revision: f.privacy.snapshot().revision }), { code: "ccdx_privacy_action_invalid" });
  await f.privacy.action({ action: "mode", mode: "strict", revision: f.privacy.snapshot().revision });
  assert.equal(f.privacy.snapshot().mode, "strict");
  assert.equal(readUserSettings(f.options).privacy_mode, "strict");
  await assert.rejects(f.privacy.prepare({ input: `key ${token}` }, { protocol: "responses" }), { code: "ccdx_privacy_engine_unavailable" });
});

test("balanced mode blocks invalid detector results before calling the provider", async t => {
  const f = fixture(t, { find: async () => [[{ start: 0, end: 999, label: "common_secret", score: 0.95 }]] });
  await enable(f, "balanced");
  let calls = 0;
  const invoke = f.privacy.wrap(async () => { calls++; }, { protocol: "responses", client: "codex" });
  await assert.rejects(invoke({ input: "synthetic input" }), { code: "ccdx_privacy_engine_invalid" });
  assert.equal(calls, 0);
});

test("repeated short conversation texts between 32 and 255 chars reuse rule_cache via detection digests", async t => {
  const f = fixture(t);
  await enable(f);
  const shortPrompt = "Check git status and run unit tests for src/adapter.mjs";
  assert.ok(shortPrompt.length >= 32 && shortPrompt.length < 256);
  const first = await f.privacy.prepareSession({ input: shortPrompt }, { protocol: "responses", client: "codex" });
  first.release();
  const afterFirst = f.privacy.snapshot().rule_cache;
  assert.equal(afterFirst.scans, 1);
  assert.equal(afterFirst.hits, 0);
  const second = await f.privacy.prepareSession({ input: shortPrompt }, { protocol: "responses", client: "codex" });
  second.release();
  const afterSecond = f.privacy.snapshot().rule_cache;
  assert.equal(afterSecond.scans, 1);
  assert.equal(afterSecond.hits, 1);
});

test("wrap and attachSession do not retain request bodies during streaming while restoration keeps working", t => {
  const f = fixture(t);
  const localPrivacyUrl = new URL("../src/local-privacy.mjs", import.meta.url).href;
  const userSettingsUrl = new URL("../src/user-settings.mjs", import.meta.url).href;
  execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { EventEmitter } from "node:events";
    import fs from "node:fs";
    import { createLocalPrivacy } from ${JSON.stringify(localPrivacyUrl)};
    import { userSettingsPath } from ${JSON.stringify(userSettingsUrl)};

    const options = { home: ${JSON.stringify(f.options.home)}, env: {} };
    fs.writeFileSync(userSettingsPath(options), JSON.stringify({ privacy_enabled: true }));
    const model = {
      snapshot: () => ({ state: "ready" }),
      installed: async () => true,
      download: async () => {},
      load: async () => {},
      find: async texts => texts.map(() => []),
      stop() {},
      remove: async () => {},
      close() {},
      busy: () => false,
    };
    const privacy = createLocalPrivacy({ ...options, model });
    try {
      const secret = "ghp_" + "r".repeat(36);
      const chunks = [];
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        headersSent: false,
        writeHead(code) { this.statusCode = code; this.headersSent = true; return this; },
        write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
        end(chunk) { if (chunk !== undefined) chunks.push(Buffer.from(chunk)); this.emit("finish"); },
        removeHeader() {},
        getHeader() {},
      });
      let originalRef, maskedRef, placeholder;
      const wrapped = privacy.wrap(async (masked) => {
        maskedRef = new WeakRef(masked);
        const match = masked.input.match(/\\{\\{CCDX_[a-f0-9]{24}\\}\\}/);
        assert.ok(match, "expected masked placeholder token");
        placeholder = match[0];
        return { ok: true };
      }, { res, protocol: "responses", client: "codex" });

      await (async () => {
        const original = {
          model: "gpt-5.6-sol",
          stream: true,
          instructions: "P".repeat(2 * 1024 * 1024),
          input: "secret=" + secret,
        };
        originalRef = new WeakRef(original);
        const reply = await wrapped(original, { bodyText: "B".repeat(2 * 1024 * 1024) });
        assert.equal(reply.ok, true);
      })();

      // Keep the streaming response open while verifying neither request body is pinned.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (let i = 0; i < 30; i++) {
        await new Promise(setImmediate);
        global.gc();
      }
      assert.equal(originalRef.deref(), undefined, "wrap retained original request body during open stream");
      assert.equal(maskedRef.deref(), undefined, "attachSession/wrap retained masked request body during open stream");

      // Restoration must still work on both live SSE writes and restoreResponse().
      const restoredObj = privacy.restoreResponse(res, {
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "val=" + placeholder }] }],
      });
      assert.equal(restoredObj.output[0].content[0].text, "val=" + secret);

      const sseEvent = { type: "response.output_text.delta", delta: "stream=" + placeholder };
      res.write("event: response.output_text.delta\\ndata: " + JSON.stringify(sseEvent) + "\\n\\n");
      res.end();
      const streamed = Buffer.concat(chunks).toString("utf8");
      assert.ok(streamed.includes("stream=" + secret), "SSE stream restoration failed");
      assert.ok(!streamed.includes(placeholder), "placeholder leaked into restored stream");
    } finally {
      privacy.close();
    }
  `], { timeout: 15_000, stdio: "pipe" });
});

test("prepareSession releases inner session body once caller clears session.body while preserving restoration", t => {
  const f = fixture(t);
  const localPrivacyUrl = new URL("../src/local-privacy.mjs", import.meta.url).href;
  const userSettingsUrl = new URL("../src/user-settings.mjs", import.meta.url).href;
  execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { createLocalPrivacy } from ${JSON.stringify(localPrivacyUrl)};
    import { userSettingsPath } from ${JSON.stringify(userSettingsUrl)};

    const options = { home: ${JSON.stringify(f.options.home)}, env: {} };
    fs.writeFileSync(userSettingsPath(options), JSON.stringify({ privacy_enabled: true }));
    const model = {
      snapshot: () => ({ state: "ready" }),
      installed: async () => true,
      download: async () => {},
      load: async () => {},
      find: async texts => texts.map(() => []),
      stop() {},
      remove: async () => {},
      close() {},
      busy: () => false,
    };
    const privacy = createLocalPrivacy({ ...options, model });
    try {
      const secret = "ghp_" + "s".repeat(36);
      let session, maskedRef, placeholder;
      await (async () => {
        const original = {
          request: {
            contents: [{ role: "user", parts: [{ text: "token=" + secret }, { text: "X".repeat(2 * 1024 * 1024) }] }],
          },
        };
        session = await privacy.prepareSession(original, { protocol: "gemini", client: "gemini" });
        assert.ok(session.count > 0);
        assert.ok(session.body?.request?.contents?.[0]?.parts?.[0]?.text);
        maskedRef = new WeakRef(session.body);
        placeholder = session.body.request.contents[0].parts[0].text.match(/\\{\\{CCDX_[a-f0-9]{24}\\}\\}/)[0];
        // Caller drops session.body after handing payload to upstream (matching antigravity-handler).
        session.body = null;
      })();

      for (let i = 0; i < 30; i++) {
        await new Promise(setImmediate);
        global.gc();
      }
      assert.equal(maskedRef.deref(), undefined, "observed prepareSession wrapper retained inner session.body");
      assert.equal(session.restoreText("got=" + placeholder), "got=" + secret);
      assert.deepEqual(session.restoreValue({ text: placeholder }), { text: secret });
      session.release();
    } finally {
      privacy.close();
    }
  `], { timeout: 15_000, stdio: "pipe" });
});

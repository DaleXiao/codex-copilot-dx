import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createPrivacyModel, privacyPaths, PRIVACY_COMPONENT_RELEASE, PRIVACY_COMPONENT_ABI, PRIVACY_MODEL_REVISION } from "../src/privacy-model.mjs";

test("new native component target stays on the previous release for Intel Macs", () => {
  assert.equal(privacyPaths({ platform: "darwin", arch: "x64" }).release, "1.3.13");
  for (const [platform, arch] of [["darwin", "arm64"], ["win32", "x64"], ["win32", "arm64"]]) {
    assert.equal(privacyPaths({ platform, arch }).release, PRIVACY_COMPONENT_RELEASE);
  }
});

const sha = value => createHash("sha256").update(value).digest("hex");
async function fixture(t, { legacy = false, offline = false, release = legacy ? "1.3.6" : PRIVACY_COMPONENT_RELEASE, holdDownload = false, windowSupport = false, planSupport = false, cpuBatchSupport = false, spawnImpl } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-unit-"));
  const weights = Buffer.from("synthetic weights"), runner = Buffer.from("synthetic runner"), requests = [], jobs = [];
  let child, spawned, killed = 0, spawns = 0, releaseDownload;
  const gate = holdDownload ? new Promise(resolve => { releaseDownload = resolve; }) : Promise.resolve();
  const model = createPrivacyModel({ home, env: {}, modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
    fetchImpl: async url => { requests.push(url);if (offline) throw Error("offline");await gate;return new Response(url.endsWith("SHA256SUMS") ? `${sha(runner)}  ${model.paths.name}\n` : runner); },
    spawnImpl: spawnImpl || (file => { spawned = file;spawns++;child = new EventEmitter();child.stdout = new PassThrough();child.stdin = new Writable({ write(bytes, _encoding, done) { jobs.push(JSON.parse(bytes));done(); } });child.kill = () => { killed++; };setImmediate(() => child.stdout.write(JSON.stringify({ready:true,backend:"CPU",window_cache:windowSupport,window_plan:planSupport,cancel_between_windows:windowSupport,cpu_short_batch:cpuBatchSupport})+"\n"));return child; }),
  });
  t.after(async () => { model.close();await fs.rm(home, { recursive: true, force: true }); });
  await fs.mkdir(model.paths.model, { recursive: true });await fs.writeFile(path.join(model.paths.model, "model"), weights);
  const file = legacy ? model.paths.legacyRunner : path.join(model.paths.components, release, model.paths.name), receipt = file + ".json";
  await fs.mkdir(path.dirname(file), { recursive: true });await fs.writeFile(file, runner);await fs.writeFile(receipt, JSON.stringify({ release, sha256: sha(runner),
    ...(["1.3.6", "1.3.9"].includes(release) ? {} : { abi: PRIVACY_COMPONENT_ABI, model_revision: PRIVACY_MODEL_REVISION }) }));
  return { model, requests, jobs, receipt, releaseDownload, spawned: () => spawned, spawns: () => spawns, killed: () => killed,
    reply: (id, found = [[]], extra = {}) => child.stdout.write(JSON.stringify({ id, found, ...extra }) + "\n") };
}

test("stopping an unready worker settles the load even when the child stays silent", async t => {
  const started = Promise.withResolvers();
  let stopped = 0;
  const f = await fixture(t, { spawnImpl() {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => { stopped++; };
    started.resolve();
    return child;
  } });
  const pending = f.model.load();
  const rejected = assert.rejects(pending, { code: "ccdx_privacy_cancelled" });
  await started.promise;
  f.model.stop();
  await rejected;
  assert.equal(stopped, 1);
});

test("versioned compatible components survive an unavailable upgrade without pretending to be current", async t => {
  const f = await fixture(t, { release: "1.3.9", offline: true });assert.equal(await f.model.installed({ current: true }), false);
  await f.model.load();await f.model.download({ background: true }).catch(() => {});
  assert.equal(f.model.snapshot().state, "ready");assert.equal(f.model.snapshot().component_release, "1.3.9");
});

test("a verified 1.6.7 component stays usable until the 1.6.8 artifact is available", async t => {
  const f = await fixture(t, { release: "1.6.7", holdDownload: true });
  await f.model.load();
  const previousRunner = f.spawned();
  assert.equal(f.model.snapshot().component_release, "1.6.7");
  assert.equal(await f.model.installed({ current: true }), false);
  f.releaseDownload();
  await f.model.download({ background: true });
  await f.model.load();
  assert.equal(f.model.snapshot().component_release, PRIVACY_COMPONENT_RELEASE);
  await fs.access(previousRunner);
});

test("CPU short-batch capability and work counters remain compatible with older components", async t => {
  const legacy = await fixture(t);await legacy.model.load();assert.equal(legacy.model.snapshot().cpu_short_batch, false);
  const current = await fixture(t, { windowSupport: true, cpuBatchSupport: true });await current.model.load();
  assert.equal(current.model.snapshot().cpu_short_batch, true);
  const observed = [], pending = current.model.find(["left field", "right field"], { onWindowWork: value => observed.push(value) });
  await new Promise(setImmediate);
  const work = { evaluated: 2, hits: 0, shared: 0, total: 2, cpu_batch_groups: 1, cpu_batch_windows: 2 };
  current.reply(current.jobs[0].id, [[], []], { window_work: { ...work, text: "discarded" } });
  assert.deepEqual(await pending, [[], []]);assert.deepEqual(observed, [work]);
  assert.deepEqual(current.model.snapshot().last_window_work, work);assert.equal(current.model.snapshot().pending_checks, 0);
});

test("window cancellation keeps its native slot until acknowledgement and reports work without values", async t => {
  const f = await fixture(t, { windowSupport: true });await f.model.load();
  const controller = new AbortController(), work = [];
  const pending = f.model.find(["synthetic input"], { workSignal: controller.signal, onWindowWork: value => work.push(value) });
  await new Promise(setImmediate);let settled = false;pending.finally(() => { settled = true; }).catch(() => {});
  controller.abort(Error("waiter left"));await new Promise(setImmediate);
  assert.equal(settled, false);assert.equal(f.model.snapshot().pending_checks, 1);
  assert.ok(f.jobs.some(job => job.cancel_id === f.jobs[0].id));
  f.reply(f.jobs[0].id, null, { complete: false, error: "cancelled", window_work: { evaluated: 1, hits: 0, shared: 0, total: 4 }, window_cache_entries: 1, window_cache_bytes: 256 });
  await assert.rejects(pending, { code: "ccdx_privacy_cancelled" });
  assert.equal(f.model.snapshot().pending_checks, 0);assert.deepEqual(work, [{ evaluated: 1, hits: 0, shared: 0, total: 4 }]);
});

test("a work lease does not send unsupported cancellation commands to legacy components", async t => {
  const f = await fixture(t);await f.model.load();const controller = new AbortController();
  const pending = f.model.find(["synthetic input"], { workSignal: controller.signal });await new Promise(setImmediate);
  controller.abort(Error("waiter left"));await new Promise(setImmediate);
  assert.equal(f.jobs.length, 1);f.reply(f.jobs[0].id);assert.deepEqual(await pending, [[]]);
});

test("a negotiated window plan does not finish or release the native job", async t => {
  const f = await fixture(t, { planSupport: true });await f.model.load();const plans = [];
  const pending = f.model.find(["compact unicode history"], { onPlan: plan => plans.push(plan) });await new Promise(setImmediate);
  assert.equal(f.jobs[0].plan_windows, true);
  f.reply(f.jobs[0].id, undefined, { phase: "plan", text_index: 0, pending_windows: 8, total_windows: 10 });
  assert.equal(f.model.snapshot().pending_checks, 1);assert.deepEqual(plans, [{ text_index: 0, pending_windows: 8, total_windows: 10 }]);
  f.reply(f.jobs[0].id);assert.deepEqual(await pending, [[]]);assert.equal(f.model.snapshot().pending_checks, 0);
});

test("legacy components never receive unsupported window planning requests", async t => {
  const f = await fixture(t);await f.model.load();let plans = 0;
  const pending = f.model.find(["synthetic"], { onPlan: () => plans++ });await new Promise(setImmediate);
  assert.equal(f.jobs[0].plan_windows, undefined);f.reply(f.jobs[0].id);await pending;assert.equal(plans, 0);
});

test("invalid window plans fail closed while observer errors cannot consume completion", async t => {
  const f = await fixture(t, { planSupport: true });await f.model.load();
  const invalid = f.model.find(["synthetic"], { onPlan() {} });await new Promise(setImmediate);
  f.reply(f.jobs[0].id, undefined, { phase: "plan", text_index: 1, pending_windows: 1, total_windows: 2 });await assert.rejects(invalid);
  await f.model.load();const valid = f.model.find(["synthetic"], { onPlan() { throw Error("observer"); } });await new Promise(setImmediate);
  const id = f.jobs.at(-1).id;f.reply(id, undefined, { phase: "plan", text_index: 0, pending_windows: 1, total_windows: 2 });
  assert.equal(f.model.snapshot().pending_checks, 1);f.reply(id);assert.deepEqual(await valid, [[]]);
});

test("modern component compatibility is bound to the protocol ABI and model revision", async t => {
  const f = await fixture(t, { release: "1.3.8", offline: true });assert.equal(await f.model.installed(), true);
  const receipt = JSON.parse(await fs.readFile(f.receipt, "utf8"));
  await fs.writeFile(f.receipt, JSON.stringify({ ...receipt, abi: PRIVACY_COMPONENT_ABI + 1 }));assert.equal(await f.model.installed(), false);
  await fs.writeFile(f.receipt, JSON.stringify({ ...receipt, model_revision: "foreign model" }));assert.equal(await f.model.installed(), false);assert.equal(f.spawns(), 0);
});

test("a staged engine is adopted only at an idle detection boundary, never by killing active checks", async t => {
  const f = await fixture(t, { legacy: true, holdDownload: true });await f.model.load();
  const first = f.model.find(["first"]);await new Promise(setImmediate);f.releaseDownload();await f.model.download({ background: true });
  const second = f.model.find(["second"]);await new Promise(setImmediate);assert.equal(f.spawns(), 1);assert.equal(f.killed(), 0);
  f.reply(f.jobs[0].id);f.reply(f.jobs[1].id);await Promise.all([first, second]);
  const next = f.model.find(["next"]), deadline = Date.now() + 2000;
  while (f.jobs.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.spawns(), 2);assert.equal(f.killed(), 1);assert.equal(f.model.snapshot().component_release, PRIVACY_COMPONENT_RELEASE);
  f.reply(f.jobs[2].id);await next;assert.equal(f.model.snapshot().component_update, null);
});
test("cancelled native work retains admission slots until physical acknowledgement", async t => {
  const f = await fixture(t), abort = new AbortController();await f.model.load();
  const pending = f.model.find(["synthetic"], { signal: abort.signal });await new Promise(setImmediate);abort.abort(Error("cancelled"));
  await assert.rejects(pending, /cancelled/);assert.equal(f.model.snapshot().pending_checks, 1);assert.equal(f.model.snapshot().cancelled_checks, 1);
  f.reply(f.jobs[0].id);assert.equal(f.model.snapshot().pending_checks, 0);
  const calls = Array.from({ length: 8 }, () => f.model.find(["synthetic"]));await new Promise(setImmediate);
  await assert.rejects(f.model.find(["overflow"]), { code: "ccdx_privacy_busy" });
  for (const job of f.jobs.slice(1)) f.reply(job.id);await Promise.all(calls);
});
test("legacy protection remains ready when a background component upgrade fails", async t => {
  const f = await fixture(t, { legacy: true, offline: true });assert.equal(await f.model.installed({ current: true }), false);
  await f.model.load();await f.model.download({ background: true }).catch(() => {});assert.equal(f.spawned(), f.model.paths.legacyRunner);
  assert.equal(f.model.snapshot().state, "ready");assert.equal(f.model.snapshot().component_update, "error");
  const pending = f.model.find(["synthetic"]);await new Promise(setImmediate);f.reply(f.jobs[0].id);assert.deepEqual(await pending, [[]]);
});
test("a verified component stages separately and reuses unchanged model weights", async t => {
  const f = await fixture(t, { legacy: true });const before = await fs.readFile(f.model.paths.legacyRunner);
  await f.model.load();await f.model.download({ background: true });assert.equal(f.model.snapshot().state, "ready");
  assert.equal(await f.model.installed({ current: true }), true);assert.deepEqual(await fs.readFile(f.model.paths.legacyRunner), before);
  assert.equal(f.requests.length, 2);assert.equal(f.requests.some(url => url.includes("huggingface")), false);
  f.model.stop();await f.model.load();assert.equal(f.spawned(), f.model.paths.runner);assert.equal(f.model.snapshot().component_release, PRIVACY_COMPONENT_RELEASE);
  await fs.writeFile(f.model.paths.runner, "corrupt");f.model.stop();assert.equal(await f.model.installed({ current: true }), false);assert.equal(await f.model.installed(), true);
});

test("destroyed worker stdin fails detection cleanly without hanging", async t => {
  let childRef;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-stdin-"));
  const weights = Buffer.from("synthetic weights"), runner = Buffer.from("synthetic runner");
  const model = createPrivacyModel({ home, env: {}, modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
    spawnImpl: () => {
      const child = new EventEmitter();child.stdout = new PassThrough();
      child.stdin = new Writable({ write(_bytes, _enc, done) { done(); } });child.kill = () => {};
      childRef = child;
      setImmediate(() => child.stdout.write(JSON.stringify({ ready: true, backend: "CPU" }) + "\n"));
      return child;
    } });
  t.after(async () => { model.close();await fs.rm(home, { recursive: true, force: true }); });
  await fs.mkdir(model.paths.model, { recursive: true });await fs.writeFile(path.join(model.paths.model, "model"), weights);
  const file = path.join(model.paths.components, PRIVACY_COMPONENT_RELEASE, model.paths.name);
  await fs.mkdir(path.dirname(file), { recursive: true });await fs.writeFile(file, runner);
  await fs.writeFile(file + ".json", JSON.stringify({ release: PRIVACY_COMPONENT_RELEASE, sha256: sha(runner), abi: PRIVACY_COMPONENT_ABI, model_revision: PRIVACY_MODEL_REVISION }));
  await model.load();
  childRef.stdin.destroy();
  await assert.rejects(model.find(["synthetic"]), { code: "ccdx_privacy_engine_unavailable" });
});

test("circuit breaker backs off exponentially on repeated crashes and resets on explicit load", async t => {
  let clock = 10_000, spawns = 0, shouldCrash = true;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-backoff-"));
  const weights = Buffer.from("synthetic weights"), runner = Buffer.from("synthetic runner");
  const model = createPrivacyModel({
    home, env: {}, now: () => clock, retryBaseMs: 30_000, retryMaxMs: 90_000,
    modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
    spawnImpl: () => {
      spawns++;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new Writable({ write(bytes, _enc, done) { const req = JSON.parse(bytes); setImmediate(() => child.stdout.write(JSON.stringify({ id: req.id, found: req.texts.map(() => []) }) + "\n")); done(); } });
      child.kill = () => {};
      setImmediate(() => {
        if (shouldCrash) child.emit("exit", 1);
        else child.stdout.write(JSON.stringify({ ready: true, backend: "CPU" }) + "\n");
      });
      return child;
    },
  });
  t.after(async () => { model.close();await fs.rm(home, { recursive: true, force: true }); });
  await fs.mkdir(model.paths.model, { recursive: true });await fs.writeFile(path.join(model.paths.model, "model"), weights);
  const file = path.join(model.paths.components, PRIVACY_COMPONENT_RELEASE, model.paths.name);
  await fs.mkdir(path.dirname(file), { recursive: true });await fs.writeFile(file, runner);
  await fs.writeFile(file + ".json", JSON.stringify({ release: PRIVACY_COMPONENT_RELEASE, sha256: sha(runner), abi: PRIVACY_COMPONENT_ABI, model_revision: PRIVACY_MODEL_REVISION }));

  // First failure -> 30s cooldown.
  await assert.rejects(model.find(["first"]), { code: "ccdx_privacy_engine_unavailable" });
  assert.equal(spawns, 1);
  assert.equal(model.snapshot().consecutive_failures, 1);
  assert.equal(model.snapshot().retry_after_ms, 30_000);

  // During cooldown, find() fails fast without spawning a new process.
  clock += 10_000;
  await assert.rejects(model.find(["during-cooldown"]), error => error.code === "ccdx_privacy_engine_unavailable" && error.retryAfter === 20);
  assert.equal(spawns, 1);

  // After 30s cooldown expires, second failure doubles backoff to 60s.
  clock += 20_000;
  await assert.rejects(model.find(["second-try"]), { code: "ccdx_privacy_engine_unavailable" });
  assert.equal(spawns, 2);
  assert.equal(model.snapshot().consecutive_failures, 2);
  assert.equal(model.snapshot().retry_after_ms, 60_000);

  // Third failure caps at retryMaxMs (90s).
  clock += 60_000;
  await assert.rejects(model.find(["third-try"]), { code: "ccdx_privacy_engine_unavailable" });
  assert.equal(spawns, 3);
  assert.equal(model.snapshot().retry_after_ms, 90_000);

  // Explicit load() (e.g. user Retry) bypasses backoff and resets failure counter on ready.
  shouldCrash = false;
  await model.load();
  assert.equal(spawns, 4);
  assert.equal(model.snapshot().consecutive_failures, 0);
  assert.equal(model.snapshot().retry_after_ms, 0);
  assert.deepEqual(await model.find(["recovered"]), [[]]);
});

test("single-job timeout cancels cleanly without killing healthy sibling jobs, and only kills wedged workers past grace", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-isolate-"));
  const weights = Buffer.from("synthetic weights"), runner = Buffer.from("synthetic runner");
  const jobs = [];
  let child, spawns = 0, killed = 0;
  const model = createPrivacyModel({
    home, env: {}, jobTimeoutMs: 50, cancelGraceMs: 100,
    modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
    spawnImpl: () => {
      spawns++;
      child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new Writable({ write(bytes, _enc, done) { jobs.push(JSON.parse(bytes));done(); } });
      child.kill = () => { killed++; };
      setImmediate(() => child.stdout.write(JSON.stringify({ ready: true, backend: "CPU", window_cache: true, cancel_between_windows: true }) + "\n"));
      return child;
    },
  });
  t.after(async () => { model.close();await fs.rm(home, { recursive: true, force: true }); });
  await fs.mkdir(model.paths.model, { recursive: true });await fs.writeFile(path.join(model.paths.model, "model"), weights);
  const file = path.join(model.paths.components, PRIVACY_COMPONENT_RELEASE, model.paths.name);
  await fs.mkdir(path.dirname(file), { recursive: true });await fs.writeFile(file, runner);
  await fs.writeFile(file + ".json", JSON.stringify({ release: PRIVACY_COMPONENT_RELEASE, sha256: sha(runner), abi: PRIVACY_COMPONENT_ABI, model_revision: PRIVACY_MODEL_REVISION }));

  await model.load();
  const slow = model.find(["slow"]);
  await new Promise(setImmediate);
  t.mock.timers.tick(20);
  const healthy = model.find(["healthy"]);
  await new Promise(setImmediate);
  assert.equal(jobs.length, 2);

  // Job 1 hits 50ms timeout -> sends cancel_id, worker stays alive, Job 2 completes normally.
  t.mock.timers.tick(31);
  await assert.rejects(slow, { code: "ccdx_privacy_check_timeout" });
  assert.equal(killed, 0);
  assert.ok(jobs.some(item => item.cancel_id === jobs[0].id));
  child.stdout.write(JSON.stringify({ id: jobs[1].id, found: [[]] }) + "\n");
  assert.deepEqual(await healthy, [[]]);

  // Worker acknowledges cancellation within grace -> worker survives intact.
  child.stdout.write(JSON.stringify({ id: jobs[0].id, complete: false, error: "cancelled" }) + "\n");
  await new Promise(setImmediate);
  assert.equal(killed, 0);
  assert.equal(model.snapshot().pending_checks, 0);
  assert.equal(model.snapshot().consecutive_failures, 0);
  assert.equal(spawns, 1);

  // Now simulate a truly wedged worker that never acknowledges cancel_id -> killed after cancelGraceMs.
  const wedged = model.find(["wedged"]);
  await new Promise(setImmediate);
  t.mock.timers.tick(51);
  await assert.rejects(wedged, { code: "ccdx_privacy_check_timeout" });
  assert.equal(killed, 0);
  t.mock.timers.tick(101);
  assert.equal(killed, 1);
  assert.equal(model.snapshot().consecutive_failures, 1);
});

test("stop+reload during async load never spawns duplicate workers or clobbers the newer load", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-gen-"));
  const weights = Buffer.from("synthetic weights"), runner = Buffer.from("synthetic runner");
  const children = [];
  const model = createPrivacyModel({
    home, env: {},
    modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
    spawnImpl: () => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stdin = new Writable({ write(bytes, _enc, done) {
        const req = JSON.parse(bytes);
        setImmediate(() => proc.stdout.write(JSON.stringify({ id: req.id, found: req.texts.map(() => []) }) + "\n"));
        done();
      } });
      proc.killed = false;
      proc.kill = () => { proc.killed = true;setImmediate(() => proc.emit("exit", 0)); };
      children.push(proc);
      setImmediate(() => proc.stdout.write(JSON.stringify({ ready: true, backend: "CPU" }) + "\n"));
      return proc;
    },
  });
  t.after(async () => { model.close();await fs.rm(home, { recursive: true, force: true }); });
  await fs.mkdir(model.paths.model, { recursive: true });await fs.writeFile(path.join(model.paths.model, "model"), weights);
  const file = path.join(model.paths.components, PRIVACY_COMPONENT_RELEASE, model.paths.name);
  await fs.mkdir(path.dirname(file), { recursive: true });await fs.writeFile(file, runner);
  await fs.writeFile(file + ".json", JSON.stringify({ release: PRIVACY_COMPONENT_RELEASE, sha256: sha(runner), abi: PRIVACY_COMPONENT_ABI, model_revision: PRIVACY_MODEL_REVISION }));

  // Start load #1, immediately stop() while installed() is in flight, then start load #2.
  const first = model.load();
  model.stop();
  const second = model.load();
  await assert.rejects(first, { code: "ccdx_privacy_cancelled" });
  await second;
  assert.equal(children.length, 1, "cancelled first load must not spawn an orphaned worker");
  assert.deepEqual(await model.find(["ok"]), [[]]);
  assert.equal(model.snapshot().state, "ready");
});

test("installing the current component prunes superseded versions older than N-1 while preserving rollback", async t => {
  const f = await fixture(t, { release: "1.6.7" });
  for (const old of ["1.3.8", "1.3.9", "1.3.13"]) {
    await fs.mkdir(path.join(f.model.paths.components, old), { recursive: true });
    await fs.writeFile(path.join(f.model.paths.components, old, f.model.paths.name), "old");
  }
  await f.model.download();
  const remaining = (await fs.readdir(f.model.paths.components)).sort();
  assert.deepEqual(remaining, ["1.6.7", PRIVACY_COMPONENT_RELEASE].sort());
});

test("idle snapshot caches filesystem probes within TTL and invalidates on managed transitions", async t => {
  let clock = 10_000;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-snap-ttl-"));
  const weights = Buffer.from("synthetic weights"), runner = Buffer.from("synthetic runner");
  const model = createPrivacyModel({
    home, env: {}, now: () => clock,
    modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
  });
  t.after(async () => { model.close();await fs.rm(home, { recursive: true, force: true }); });

  assert.equal(model.snapshot().state, "not_downloaded");
  // External files appear on disk: cached within TTL, detected once TTL expires.
  await fs.mkdir(model.paths.model, { recursive: true });
  await fs.writeFile(path.join(model.paths.model, "model"), weights);
  await fs.mkdir(path.dirname(model.paths.runner), { recursive: true });
  await fs.writeFile(model.paths.runner, runner);
  clock += 1_000;
  assert.equal(model.snapshot().state, "not_downloaded");
  clock += 1_000;
  assert.equal(model.snapshot().state, "installed");
  // Managed removal invalidates the snapshot cache immediately without waiting for TTL.
  await model.remove();
  assert.equal(model.snapshot().state, "not_downloaded");
});

test("macOS arm64 model isolates CFFIXED_USER_HOME, performs one-shot ANE self-heal on missing device, and gracefully closes stdin on stop", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-e5-heal-"));
  const weights = Buffer.from("synthetic weights"), runner = Buffer.from("synthetic runner");
  const spawnEnvs = [];
  const pruneCalls = [];
  let spawns = 0, endedStdin = 0, killed = 0;
  const model = createPrivacyModel({
    home,
    env: {},
    platform: "darwin",
    arch: "arm64",
    shutdownGraceMs: 200,
    modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
    pruneE5rtCache: async opts => {
      pruneCalls.push(opts);
      if (opts.purgeMissingAnalytics) return { removedMissingAnalytics: 1, removedEntries: 1, removedBytes: 2800 };
      return { removedMissingAnalytics: 0, removedEntries: 0, removedBytes: 0 };
    },
    spawnImpl: (_file, _args, spawnOpts) => {
      spawns++;
      spawnEnvs.push(spawnOpts.env);
      const proc = new EventEmitter();
      proc.pid = 50000 + spawns;
      proc.stdout = new PassThrough();
      proc.stdin = new Writable({
        write(_bytes, _enc, done) { done(); },
        final(done) { endedStdin++;setImmediate(() => proc.emit("exit", 0));done(); },
      });
      proc.kill = () => { killed++;setImmediate(() => proc.emit("exit", 0)); };
      // First spawn reports CoreML with empty device -> triggers one-shot self-heal; second recovers Neural Engine.
      const device = spawns === 1 ? "" : "Neural Engine";
      setImmediate(() => proc.stdout.write(JSON.stringify({ ready: true, backend: "CoreML", device, window_cache: true }) + "\n"));
      return proc;
    },
  });
  t.after(async () => { model.close();await fs.rm(home, { recursive: true, force: true }); });
  await fs.mkdir(model.paths.model, { recursive: true });
  await fs.writeFile(path.join(model.paths.model, "model"), weights);
  const file = path.join(model.paths.components, PRIVACY_COMPONENT_RELEASE, model.paths.name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, runner);
  await fs.writeFile(file + ".json", JSON.stringify({ release: PRIVACY_COMPONENT_RELEASE, sha256: sha(runner), abi: PRIVACY_COMPONENT_ABI, model_revision: PRIVACY_MODEL_REVISION }));

  await model.load();
  assert.equal(spawns, 2);
  assert.equal(spawnEnvs[0].CFFIXED_USER_HOME, home);
  assert.equal(model.snapshot().backend, "CoreML");
  assert.equal(model.snapshot().device, "Neural Engine");
  assert.ok(pruneCalls.some(call => call.purgeMissingAnalytics === true));
  assert.equal(endedStdin, 1);
  assert.equal(killed, 0);

  // Graceful stop closes stdin cleanly without immediate kill.
  model.stop();
  await new Promise(setImmediate);
  assert.equal(endedStdin, 2);
  assert.equal(killed, 0);

  // remove() purges e5rt cache root.
  await model.remove();
  assert.ok(pruneCalls.some(call => call.purgeAll === true));
});

test("macOS arm64 ANE self-heal does not restart when no incomplete CoreML bundles exist", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-e5-noheal-"));
  const weights = Buffer.from("synthetic weights"), runner = Buffer.from("synthetic runner");
  let spawns = 0;
  const model = createPrivacyModel({
    home,
    env: {},
    platform: "darwin",
    arch: "arm64",
    modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
    pruneE5rtCache: async () => ({ removedMissingAnalytics: 0, removedEntries: 0, removedBytes: 0 }),
    spawnImpl: () => {
      spawns++;
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stdin = new PassThrough();
      proc.kill = () => {};
      setImmediate(() => proc.stdout.write(JSON.stringify({ ready: true, backend: "CoreML", device: "" }) + "\n"));
      return proc;
    },
  });
  t.after(async () => { model.close();await fs.rm(home, { recursive: true, force: true }); });
  await fs.mkdir(model.paths.model, { recursive: true });
  await fs.writeFile(path.join(model.paths.model, "model"), weights);
  const file = path.join(model.paths.components, PRIVACY_COMPONENT_RELEASE, model.paths.name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, runner);
  await fs.writeFile(file + ".json", JSON.stringify({ release: PRIVACY_COMPONENT_RELEASE, sha256: sha(runner), abi: PRIVACY_COMPONENT_ABI, model_revision: PRIVACY_MODEL_REVISION }));

  await model.load();
  assert.equal(spawns, 1);
  assert.equal(model.snapshot().backend, "CoreML");
  assert.equal(model.snapshot().device, null);
});

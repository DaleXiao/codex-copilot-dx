import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createPrivacyModel, privacyPaths, PRIVACY_COMPONENT_RELEASE, PRIVACY_COMPONENT_ABI, PRIVACY_MODEL_REVISION } from "../src/privacy-model.mjs";

test("new native component target stays on the previous release for Intel Macs and declares image masking support explicitly", () => {
  assert.equal(PRIVACY_COMPONENT_RELEASE, "1.7.4");
  const intel = privacyPaths({ platform: "darwin", arch: "x64" });
  assert.equal(intel.release, "1.3.13");
  assert.equal(intel.imageMaskingSupported, false);
  assert.equal(intel.ppocrSupported, false);
  for (const [platform, arch] of [["darwin", "arm64"], ["win32", "x64"], ["win32", "arm64"]]) {
    const p = privacyPaths({ platform, arch });
    assert.equal(p.release, PRIVACY_COMPONENT_RELEASE);
    assert.equal(p.imageMaskingSupported, true);
    assert.equal(p.ppocrSupported, platform === "win32");
    assert.ok(p.runner.endsWith(path.join("components", "1.7.4", p.name)));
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

test("a verified 1.6.8 component stays usable until the matching update is available", async t => {
  const f = await fixture(t, { release: "1.6.8", holdDownload: true });
  await f.model.load();
  const previousRunner = f.spawned();
  assert.equal(f.model.snapshot().component_release, "1.6.8");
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

test("model snapshot surfaces bounded device_error from native ready payload and clears it on stop", async t => {
  let payload = { ready: true, backend: "CoreML", device: "", device_error: "  the compute plan places no operation  " };
  const f = await fixture(t, {
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new Writable({ write(_bytes, _enc, done) { done(); } });
      child.kill = () => {};
      setImmediate(() => child.stdout.write(JSON.stringify(payload) + "\n"));
      return child;
    },
  });
  await f.model.load();
  assert.equal(f.model.snapshot().backend, "CoreML");
  assert.equal(f.model.snapshot().device, null);
  assert.equal(f.model.snapshot().device_error, "the compute plan places no operation");

  f.model.stop();
  assert.equal(f.model.snapshot().device_error, null);

  payload = { ready: true, backend: "CoreML", device_error: f.model.paths.model + " Bearer synthetic-secret" };
  await f.model.load();
  assert.match(f.model.snapshot().device_error, /^\[privacy cache\]/);
  assert.match(f.model.snapshot().device_error, /Bearer \[redacted\]/);
  assert.ok(!f.model.snapshot().device_error.includes(f.model.paths.root));
  f.model.stop();

  payload = { ready: true, backend: "CoreML", device: "Neural Engine" };
  await f.model.load();
  assert.equal(f.model.snapshot().device, "Neural Engine");
  assert.equal(f.model.snapshot().device_error, null);
});

test("removing the shared install waits for another instance's active download", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-download-lease-"));
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const weights = Buffer.from("synthetic weights"), runner = Buffer.from("synthetic runner");
  const options = { home, env: {}, modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }] };
  const installer = createPrivacyModel({ ...options, fetchImpl: async url => {
    if (url.endsWith("SHA256SUMS")) {
      entered.resolve();
      await resume.promise;
      return new Response(sha(runner) + "  " + installer.paths.name + "\n");
    }
    return new Response(url.endsWith("/model") ? weights : runner);
  } });
  const other = createPrivacyModel(options);
  t.after(async () => {
    installer.close();other.close();
    await fs.rm(home, { recursive: true, force: true });
  });

  const download = installer.download();
  download.catch(() => {});
  await entered.promise;
  try {
    await assert.rejects(other.remove(), { code: "ccdx_privacy_shared_cache_busy" });
  } finally {
    resume.resolve();
    await download.catch(() => {});
  }
  assert.equal(await installer.installed(), true);
  await other.remove();
  assert.equal(await installer.installed(), false);
});

test("stop, crash, and remove clear image OCR capability state while idle component switch preserves active PP-OCRv6 download", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-model-img-state-"));
  const weights = Buffer.from("synthetic weights"), runner16 = Buffer.from("runner-1.6.16"), runnerNew = Buffer.from("runner-new");
  const detBytes = Buffer.from("det-onnx");
  const ocrEntered = Promise.withResolvers(), ocrRelease = Promise.withResolvers();
  let childRef = null;
  const model = createPrivacyModel({
    home, env: {}, platform: "win32", arch: "x64",
    modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
    ocrModelFiles: [{ name: "det.onnx", url: "https://huggingface.co/test/resolve/main/det.onnx", bytes: detBytes.length, sha256: sha(detBytes) }],
    fetchImpl: async url => {
      if (url.includes("det.onnx")) {
        ocrEntered.resolve();
        await ocrRelease.promise;
        const res = new Response(detBytes, { status: 200 });
        Object.defineProperty(res, "url", { value: url });
        return res;
      }
      if (url.endsWith("SHA256SUMS")) return new Response(`${sha(runnerNew)}  ${model.paths.name}\n`);
      return new Response(runnerNew);
    },
    spawnImpl: file => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new Writable({ write(_b, _e, done) { done(); } });
      child.kill = () => {};
      childRef = child;
      const isNew = file.includes(PRIVACY_COMPONENT_RELEASE);
      setImmediate(() => child.stdout.write(JSON.stringify({
        ready: true, backend: "CPU",
        ...(isNew ? { image_masking: true, system_ocr: "winocr", ocr_engines: ["winocr", "ppocr"] } : {}),
      }) + "\n"));
      return child;
    },
  });
  t.after(async () => { model.close(); await fs.rm(home, { recursive: true, force: true }); });

  await fs.mkdir(model.paths.model, { recursive: true });
  await fs.writeFile(path.join(model.paths.model, "model"), weights);
  const legacyFile = path.join(model.paths.components, "1.6.16", model.paths.name);
  await fs.mkdir(path.dirname(legacyFile), { recursive: true });
  await fs.writeFile(legacyFile, runner16);
  await fs.writeFile(legacyFile + ".json", JSON.stringify({
    release: "1.6.16", sha256: sha(runner16), abi: PRIVACY_COMPONENT_ABI, model_revision: PRIVACY_MODEL_REVISION,
  }));

  await model.load();
  assert.equal(model.snapshot().component_release, "1.6.16");
  assert.equal(model.snapshot().image_masking, false);
  await model.download({ background: true });
  assert.equal(model.snapshot().component_update, "staged");

  // Start PP-OCRv6 download, then trigger idle component switch via load(); PP-OCRv6 download must NOT be aborted.
  const ocrDl = model.downloadOcr();
  await ocrEntered.promise;
  await model.load();
  assert.equal(model.snapshot().component_release, PRIVACY_COMPONENT_RELEASE);
  assert.equal(model.snapshot().image_masking, true);
  assert.equal(model.snapshot().system_ocr, "winocr");
  assert.equal(model.snapshot().ppocr_supported, true);
  ocrRelease.resolve();
  await ocrDl;
  assert.equal(model.snapshot().ocr_model.state, "installed");

  // Unexpected worker crash clears image_masking & system_ocr immediately.
  childRef.emit("exit", 1);
  assert.equal(model.snapshot().state, "error");
  assert.equal(model.snapshot().image_masking, false);
  assert.equal(model.snapshot().system_ocr, null);
  assert.deepEqual(model.snapshot().ocr_engines, []);

  // Reload confirms capability again, then stop() clears capability state.
  await model.load();
  assert.equal(model.snapshot().image_masking, true);
  model.stop();
  assert.equal(model.snapshot().image_masking, false);
  assert.equal(model.snapshot().system_ocr, null);
});

test("installed 1.7.0 and 1.7.3 components upgrade cleanly to 1.7.4 across macOS and Windows targets while preserving N-1 rollback", async t => {
  for (const [previousRelease, supersededRelease] of [["1.7.0", "1.6.16"], ["1.7.3", "1.7.0"]]) {
    for (const { platform, arch, systemOcr } of [
      { platform: "darwin", arch: "arm64", systemOcr: "vision" },
      { platform: "win32", arch: "x64", systemOcr: "winocr" },
      { platform: "win32", arch: "arm64", systemOcr: "winocr" },
    ]) {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), `ccdx-upgrade-${previousRelease}-${platform}-${arch}-`));
      t.after(async () => { await fs.rm(home, { recursive: true, force: true }); });
      const weights = Buffer.from("synthetic weights");
      const runnerPrev = Buffer.from(`synthetic runner ${previousRelease} ${platform}-${arch}`);
      const runnerTarget = Buffer.from(`synthetic runner ${PRIVACY_COMPONENT_RELEASE} ${platform}-${arch}`);
      const requests = [];
      const spawned = [];
      let downloadMode = "offline";

      const model = createPrivacyModel({
        home,
        env: {},
        platform,
        arch,
        modelFiles: [{ name: "model", bytes: weights.length, sha256: sha(weights) }],
        fetchImpl: async url => {
          requests.push(url);
          if (downloadMode === "offline") throw Error("simulated offline");
          if (url.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/SHA256SUMS`)) {
            return new Response(`${sha(runnerTarget)}  ${model.paths.name}\n`, { status: 200 });
          }
          if (url.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/${model.paths.name}`)) {
            return new Response(downloadMode === "corrupt" ? Buffer.from("corrupt-target") : runnerTarget, { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
        spawnImpl: file => {
          spawned.push(file);
          const isTarget = file.includes(PRIVACY_COMPONENT_RELEASE);
          const child = new EventEmitter();
          child.stdout = new PassThrough();
          child.stdin = new Writable({
            write(chunk, _enc, done) {
              const msg = JSON.parse(chunk.toString("utf8"));
              if (Array.isArray(msg.texts)) {
                setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, found: msg.texts.map(() => []) }) + "\n"));
              }
              done();
            },
          });
          child.kill = () => {};
          setImmediate(() => child.stdout.write(JSON.stringify({
            ready: true,
            backend: "CPU",
            image_masking: true,
            system_ocr: systemOcr,
            ocr_engines: platform === "win32" || !isTarget ? [systemOcr, "ppocr"] : [systemOcr],
          }) + "\n"));
          return child;
        },
      });
      t.after(() => model.close());

      const expectedAsset = `ccdx-privacy-guard-${PRIVACY_COMPONENT_ABI}-${platform}-${arch}${platform === "win32" ? ".exe" : ""}`;
      assert.equal(model.paths.release, "1.7.4");
      assert.equal(model.paths.name, expectedAsset);

      await fs.mkdir(model.paths.model, { recursive: true });
      await fs.writeFile(path.join(model.paths.model, "model"), weights);
      const runnerPrevPath = path.join(model.paths.components, previousRelease, expectedAsset);
      await fs.mkdir(path.dirname(runnerPrevPath), { recursive: true });
      await fs.writeFile(runnerPrevPath, runnerPrev, { mode: 0o700 });
      await fs.writeFile(runnerPrevPath + ".json", JSON.stringify({
        release: previousRelease,
        abi: PRIVACY_COMPONENT_ABI,
        model_revision: PRIVACY_MODEL_REVISION,
        sha256: sha(runnerPrev),
      }));
      const supersededDir = path.join(model.paths.components, supersededRelease);
      await fs.mkdir(supersededDir, { recursive: true });
      await fs.writeFile(path.join(supersededDir, expectedAsset), `old-${supersededRelease}`);

      assert.equal(await model.installed({ current: false }), true);
      assert.equal(await model.installed({ current: true }), false);

      // Offline/corrupt 1.7.4 download preserves verified previous worker without writing 1.7.4 runner.
      await model.load();
      await model.download({ background: true }).catch(() => {});
      assert.equal(model.snapshot().state, "ready");
      assert.equal(model.snapshot().component_release, previousRelease);
      assert.equal(model.snapshot().target_component_release, "1.7.4");
      assert.equal(model.snapshot().image_masking, true);
      assert.equal(model.snapshot().system_ocr, systemOcr);
      assert.equal(model.snapshot().ppocr_supported, platform === "win32");
      assert.equal(model.snapshot().component_update, "error");
      assert.equal(model.snapshot().component_update_error, "ccdx_privacy_download_unavailable");
      await assert.rejects(fs.access(model.paths.runner));

      downloadMode = "corrupt";
      await model.download({ background: true }).catch(() => {});
      assert.equal(model.snapshot().component_release, previousRelease);
      assert.equal(model.snapshot().component_update, "error");
      assert.equal(model.snapshot().component_update_error, "ccdx_privacy_download_invalid");
      await assert.rejects(fs.access(model.paths.runner));

      // Valid 1.7.4 download stages 1.7.4 from /v1.7.4/ without re-downloading HF weights, keeps previous rollback, prunes superseded.
      requests.length = 0;
      downloadMode = "valid";
      await model.download({ background: true });
      assert.equal(model.snapshot().component_update, "staged");
      assert.equal(model.snapshot().component_release, previousRelease);
      assert.deepEqual(requests, [
        `https://github.com/DaleXiao/codex-copilot-dx/releases/download/v1.7.4/SHA256SUMS`,
        `https://github.com/DaleXiao/codex-copilot-dx/releases/download/v1.7.4/${expectedAsset}`,
      ]);
      assert.equal(await model.installed({ current: true }), true);
      assert.deepEqual((await fs.readdir(model.paths.components)).sort(), [previousRelease, "1.7.4"]);

      // Idle boundary switches live worker from previous to 1.7.4.
      assert.deepEqual(await model.find(["ordinary check"]), [[]]);
      assert.equal(spawned.length, 2);
      assert.equal(spawned[0], runnerPrevPath);
      assert.equal(spawned[1], model.paths.runner);
      assert.equal(model.snapshot().component_release, "1.7.4");
      assert.equal(model.snapshot().component_update, null);
      assert.equal(model.snapshot().component_update_error, null);
      assert.equal(model.snapshot().image_masking, true);
      assert.equal(model.snapshot().system_ocr, systemOcr);
      assert.equal(model.snapshot().ppocr_supported, platform === "win32");
      assert.deepEqual(model.snapshot().ocr_engines, platform === "win32" ? [systemOcr, "ppocr"] : [systemOcr]);
      assert.deepEqual(await fs.readFile(runnerPrevPath), runnerPrev);
      if (platform === "darwin") {
        await assert.rejects(model.downloadOcr(), { code: "ccdx_privacy_ocr_platform_unsupported", statusCode: 503 });
      }
    }
  }
});

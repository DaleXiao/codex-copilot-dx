import test from "node:test";
import assert from "node:assert/strict";
import { createPrivacyDetection, validatePrivacyFindings } from "../src/privacy-detection.mjs";
import { privacyFailure } from "../src/privacy-model.mjs";
const tick = () => new Promise(setImmediate);
async function waitFor(check) { for (let at=0;at<60&&!check();at++) await tick();assert.ok(check()); }

test("whole-text hot memoization and shared work retain legacy component behavior", async t => {
  const calls=[];const detection=createPrivacyDetection({find: (texts,options) => new Promise(resolve=>calls.push({texts,options,resolve}))});t.after(()=>detection.close());
  const abort=new AbortController(), first=detection.find(["ordinary sample"],{signal:abort.signal});
  abort.abort(Error("cancelled"));await assert.rejects(first);
  assert.equal(calls.length,1);assert.equal(calls[0].options.workSignal.aborted,true);
  const retry=detection.find(["ordinary sample"]);calls[0].resolve([[]]);assert.deepEqual(await retry,[[]]);
  assert.deepEqual(await detection.find(["ordinary sample"]),[[]]);assert.equal(calls.length,1);
});

test("large text pieces preserve UTF-8 positions and cache both whole and trimmed inputs", async t => {
  const tokens = ["DEMO_相邻😀片段", "DEMO_跨界😀片段"];
  const prefix = "a".repeat(30 * 1024) + tokens[0];
  const crossing = prefix + "b".repeat(32 * 1024 - Buffer.byteLength(prefix) - 8) + tokens[1];
  const tail = Array.from({ length: 1600 }, (_, i) => `\ncase ${i} 中文😀 ${"synthetic ".repeat(5)}`).join("");
  const input = crossing + tail, trimmed = input.slice(0, -9000);
  const calls = [];
  const detection = createPrivacyDetection({
    find: async texts => texts.map(text => {
      calls.push(text);
      assert.ok(!text.includes("\uFFFD"));
      const bytes = Buffer.from(text);
      return tokens.flatMap(token => {
        const start = bytes.indexOf(token);
        return start < 0 ? [] : [{ start, end: start + Buffer.byteLength(token), label: "common_secret", score: 0.9 }];
      });
    }),
  });
  t.after(() => detection.close());
  const spans = tokens.map(token => {
    const start = Buffer.from(input).indexOf(token);
    return { start, end: start + Buffer.byteLength(token), label: "common_secret", score: 0.9 };
  });
  const options = { splitLargeTexts: true };
  assert.deepEqual(await detection.find([input], options), [spans]);
  assert.ok(calls.length >= 3 && calls.every(piece => Buffer.byteLength(piece) <= 32 * 1024));
  const cold = calls.length;
  assert.deepEqual(await detection.find([input], options), [spans]);
  assert.equal(calls.length, cold);
  assert.deepEqual(await detection.find([trimmed], options), [spans]);
  assert.ok(calls.length > cold && calls.length - cold < cold);
  assert.deepEqual(await detection.find([input]), [spans]);
  assert.equal(calls.at(-1), input, "the whole-text route does not reuse piece output");
});

test("a waiter joining a canceling window job resumes after acknowledgement rather than duplicating physical work", async t => {
  const calls=[];const detection=createPrivacyDetection({find:(texts,options)=>new Promise((resolve,reject)=>calls.push({texts,options,resolve,reject}))});t.after(()=>detection.close());
  const abort=new AbortController(), first=detection.find(["same full text"],{signal:abort.signal});abort.abort(Error("cancelled"));await assert.rejects(first);
  const retry=detection.find(["same full text"]);assert.equal(calls.length,1);
  calls[0].reject(privacyFailure("cancelled"));await waitFor(()=>calls.length===2);
  assert.equal(calls[1].options.workSignal.aborted,false);calls[1].resolve([[]]);assert.deepEqual(await retry,[[]]);assert.equal(detection.busy(),false);
});

test("one caller leaving does not cancel a batch another caller still needs", async t => {
  const calls=[];const detection=createPrivacyDetection({find:(texts,options)=>new Promise(resolve=>calls.push({texts,options,resolve}))});t.after(()=>detection.close());
  const abort=new AbortController(), first=detection.find(["shared"],{signal:abort.signal}), second=detection.find(["shared"]);
  abort.abort(Error("cancelled"));await assert.rejects(first);assert.equal(calls[0].options.workSignal.aborted,false);
  calls[0].resolve([[]]);await second;assert.equal(calls.length,1);
});

test("a short request runs beside a long one while native admission remains bounded", async t => {
  const calls=[];const detection=createPrivacyDetection({find:texts=>new Promise(resolve=>calls.push({texts,resolve}))});t.after(()=>detection.close());
  const first=detection.find(["long ".repeat(5000)]), second=detection.find(["short"]), third=detection.find(["third"]);
  assert.equal(calls.length,2);assert.deepEqual(calls[1].texts,["short"]);
  calls[1].resolve([[]]);await second;await waitFor(()=>calls.length===3);calls[2].resolve([[]]);calls[0].resolve([[]]);await first;await third;
});

test("queued and running detection time are observed separately for a cancelled request", async t => {
  const now = t.mock.method(performance, "now");
  let time = 0;
  now.mock.mockImplementation(() => time);
  const calls = [];
  const detection = createPrivacyDetection({ find: texts => new Promise(resolve => calls.push({ texts, resolve })) }, { maxConcurrent: 1 });
  t.after(() => detection.close());
  const running = detection.find(["first"]);
  const controller = new AbortController();
  const observed = [];
  const waiting = detection.find(["second"], { signal: controller.signal, onWait: value => observed.push(value) });
  time = 30;
  calls[0].resolve([[]]);
  await running;
  await waitFor(() => calls.length === 2);
  time = 45;
  const rejected = assert.rejects(waiting, { name: "AbortError" });
  controller.abort();
  await rejected;
  assert.deepEqual(observed, [{ queueMs: 30, engineMs: 15 }]);
  calls[1].resolve([[]]);
});

test("multi-batch idle request reports engine time rather than self-queueing", async t => {
  const now = t.mock.method(performance, "now");
  let time = 0;
  now.mock.mockImplementation(() => time);
  const calls = [];
  const detection = createPrivacyDetection(
    { find: texts => new Promise(resolve => calls.push({ texts, resolve })) },
    { maxConcurrent: 1, batchBytes: 8 },
  );
  t.after(() => detection.close());
  const observed = [];
  const multi = detection.find(["aaaaaaaa", "bbbbbbbb", "cccccccc"], { onWait: value => observed.push(value) });
  await waitFor(() => calls.length === 1);
  time = 40;
  calls[0].resolve([[]]);
  await waitFor(() => calls.length === 2);
  time = 80;
  calls[1].resolve([[]]);
  await waitFor(() => calls.length === 3);
  time = 120;
  calls[2].resolve([[]]);
  await multi;
  assert.deepEqual(observed, [{ queueMs: 0, engineMs: 120 }]);

  // When a multi-batch request starts behind an active caller, only the initial wait is queueMs.
  const observedContended = [];
  const blocker = detection.find(["blocker1"]);
  await waitFor(() => calls.length === 4);
  const queued = detection.find(["dddddddd", "eeeeeeee"], { onWait: value => observedContended.push(value) });
  time = 145;
  calls[3].resolve([[]]);
  await blocker;
  await waitFor(() => calls.length === 5);
  time = 185;
  calls[4].resolve([[]]);
  await waitFor(() => calls.length === 6);
  time = 225;
  calls[5].resolve([[]]);
  await queued;
  assert.deepEqual(observedContended, [{ queueMs: 25, engineMs: 80 }]);
});

test("invalid UTF-8 boundaries and invalid engine findings never become reusable", async t => {
  assert.throws(()=>validatePrivacyFindings(["中文"],[[{start:1,end:3,label:"private_person",score:0.9}]]),{code:"ccdx_privacy_engine_invalid"});
  let calls=0;const detection=createPrivacyDetection({find:async texts=>{calls++;return calls===1?[[{start:0,end:999,label:"common_secret",score:0.9}]]:texts.map(()=>[]);}});t.after(()=>detection.close());
  await assert.rejects(detection.find(["short"]),{code:"ccdx_privacy_engine_invalid"});assert.deepEqual(await detection.find(["short"]),[[]]);assert.equal(calls,2);
});

test("pending and cache budgets remain bounded and snapshots contain no text", async t => {
  const detection=createPrivacyDetection({find:()=>new Promise(()=>{})},{maxPendingBytes:16,maxPendingEntries:2});t.after(()=>detection.close());
  await assert.rejects(detection.find(["x".repeat(17)]),{code:["ccdx","privacy","busy"].join("_")});assert.equal(detection.snapshot().pending_texts,0);
  assert.ok(!JSON.stringify(detection.snapshot()).includes("xxxxxxxx"));
  const small=createPrivacyDetection({find:async texts=>texts.map(()=>[])},{maxCacheBytes:256,maxCacheEntries:1});t.after(()=>small.close());await small.find(["one"]);await small.find(["two"]);
  assert.ok(small.snapshot().cache_bytes<=256);assert.ok(small.snapshot().cache_entries<=1);
});

test("native window work counts are separate from submitted whole-text bytes", async t => {
  const detection=createPrivacyDetection({find:async(texts,options)=>{options.onSubmitted();options.onWindowWork({evaluated:2,hits:3,shared:1,total:6,cpu_batch_groups:1,cpu_batch_windows:2});return texts.map(()=>[]);}});t.after(()=>detection.close());
  await detection.find(["ordinary full text"]);const stats=detection.snapshot();assert.equal(stats.window_evaluations,2);assert.equal(stats.window_hits,3);assert.equal(stats.window_shared,1);assert.equal(stats.submitted_batches,1);assert.equal(stats.cpu_batch_groups,1);assert.equal(stats.cpu_batch_windows,2);
});

test("window plans reach each active shared waiter and later joiners without another native call", async t => {
  const calls=[],a=[],b=[],c=[];const detection=createPrivacyDetection({find:(texts,options)=>new Promise(resolve=>calls.push({texts,options,resolve}))});t.after(()=>detection.close());
  const first=detection.find(["same history"],{onPlan:value=>a.push(value)}),second=detection.find(["same history"],{onPlan:value=>b.push(value)});
  calls[0].options.onPlan({text_index:0,pending_windows:4,total_windows:6});
  const third=detection.find(["same history"],{onPlan:value=>c.push(value)});
  for(const values of [a,b,c])assert.deepEqual(values.at(-1),{pending_windows:4,total_windows:6});
  calls[0].resolve([[]]);await Promise.all([first,second,third]);assert.equal(calls.length,1);
});

test("fully cached checks skip persistence and waiting setup while honoring cancellation", async t => {
  let calls=0, policyReads=0;
  const detection=createPrivacyDetection({find:async texts=>{calls++;return texts.map(()=>[]);}}, {
    getPersistencePolicyState() { policyReads++;return { allowed: false, policyEpoch: 0 }; },
  });
  t.after(()=>detection.close());
  await detection.find(["hot text"]);const controller=new AbortController();let listeners=0;
  const readsAfterFirstCheck=policyReads;
  assert.equal(readsAfterFirstCheck,1);
  const original=controller.signal.addEventListener.bind(controller.signal);controller.signal.addEventListener=(...args)=>{listeners++;return original(...args);};
  assert.deepEqual(await detection.find(["hot text"],{signal:controller.signal}),[[]]);assert.equal(listeners,0);assert.equal(calls,1);
  assert.equal(policyReads,readsAfterFirstCheck);
  const canceled=detection.find(["hot text"],{signal:controller.signal});controller.abort(Error("caller canceled"));await assert.rejects(canceled,/caller canceled/);
});

test("disconnect ends timed-out prewarming but preserves work needed by an attached retry", async t => {
  const jobs = [];
  const detection = createPrivacyDetection({
    find: (texts, options) => new Promise(resolve => jobs.push({ texts, options, resolve })),
  }, { batchBytes: 10, maxConcurrent: 1 });
  t.after(() => detection.close());
  const deadline = new AbortController(), connection = new AbortController();
  let subscriptions = 0;
  const slow = detection.find(["aaaaaaaaaa", "bbbbbbbbbb"], {
    signal: deadline.signal,
    keepActiveAfterTimeout: () => 45_000,
    subscribeWarmCancel(cancel) {
      subscriptions++;
      connection.signal.addEventListener("abort", cancel);
      return () => { subscriptions--;connection.signal.removeEventListener("abort", cancel); };
    },
  });
  await waitFor(() => jobs.length === 1);
  deadline.abort(privacyFailure("check_timeout", "waiting"));
  await assert.rejects(slow, { code: "ccdx_privacy_check_timeout" });
  assert.equal(subscriptions, 1);
  const retry = detection.find(["aaaaaaaaaa"]);
  connection.abort();
  assert.equal(subscriptions, 0);
  assert.equal(jobs[0].options.workSignal.aborted, false);
  jobs[0].resolve([[]]);
  assert.deepEqual(await retry, [[]]);
  await waitFor(() => !detection.busy());
  assert.equal(jobs.length, 1);
  assert.equal(detection.snapshot().pending_texts, 0);
});

test("keepActiveAfterTimeout warms queued batches within a bounded grace window and cancels cleanly on expiry or cancelQueued", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const detection = createPrivacyDetection(
    { find: (texts, options) => new Promise((resolve, reject) => calls.push({ texts, options, resolve, reject })) },
    { batchBytes: 10, maxConcurrent: 1 },
  );
  t.after(() => detection.close());

  const timeout = new AbortController();
  const first = detection.find(["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"], {
    signal: timeout.signal,
    keepActiveAfterTimeout: () => 5_000,
  });
  await waitFor(() => calls.length === 1);
  timeout.abort(privacyFailure("check_timeout", "waiting"));
  await assert.rejects(first, { code: "ccdx_privacy_check_timeout" });
  assert.equal(calls[0].options.workSignal.aborted, false);
  assert.equal(calls[0].options.isNeeded(), true);

  // Batch 1 finishes during grace window -> queued batch 2 and batch 3 continue warming the cache.
  calls[0].resolve([[]]);
  await waitFor(() => calls.length === 2);
  assert.deepEqual(calls[1].texts, ["bbbbbbbbbb"]);
  assert.equal(calls[1].options.isNeeded(), true);
  calls[1].resolve([[]]);
  await waitFor(() => calls.length === 3);
  assert.deepEqual(calls[2].texts, ["cccccccccc"]);
  calls[2].resolve([[]]);
  await waitFor(() => !detection.busy());
  assert.equal(detection.snapshot().skipped_texts, 0);
  // Retry hits cache immediately with no new engine calls.
  assert.deepEqual(await detection.find(["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"]), [[], [], []]);
  assert.equal(calls.length, 3);

  // Expiry cancels remaining unsubmitted entries and aborts warming-only in-flight work.
  const timeout2 = new AbortController();
  const second = detection.find(["dddddddddd", "eeeeeeeeee"], {
    signal: timeout2.signal,
    keepActiveAfterTimeout: () => 5_000,
  });
  await waitFor(() => calls.length === 4);
  timeout2.abort(privacyFailure("check_timeout", "waiting"));
  await assert.rejects(second, { code: "ccdx_privacy_check_timeout" });
  t.mock.timers.tick(5_001);
  assert.equal(calls[3].options.workSignal.aborted, true);
  assert.equal(calls[3].options.isNeeded(), false);
  calls[3].reject(privacyFailure("cancelled"));
  await waitFor(() => !detection.busy());
  assert.equal(calls.length, 4);
  assert.equal(detection.snapshot().pending_texts, 0);
  assert.equal(detection.snapshot().skipped_texts, 1);

  // cancelQueued aborts warming-only work immediately (e.g. privacy disabled).
  const timeout3 = new AbortController();
  const third = detection.find(["ffffffffff", "gggggggggg"], {
    signal: timeout3.signal,
    keepActiveAfterTimeout: () => 5_000,
  });
  await waitFor(() => calls.length === 5);
  timeout3.abort(privacyFailure("check_timeout", "waiting"));
  await assert.rejects(third, { code: "ccdx_privacy_check_timeout" });
  detection.cancelQueued();
  assert.equal(calls[4].options.workSignal.aborted, true);
  calls[4].reject(privacyFailure("cancelled"));
  await waitFor(() => !detection.busy());
  assert.equal(calls.length, 5);
});

test("shortest foreground requests jump ahead of larger queued turns and always preempt background warming", async t => {
  const calls = [];
  const detection = createPrivacyDetection(
    { find: (texts, options) => new Promise(resolve => calls.push({ texts, options, resolve })) },
    { batchBytes: 20, maxConcurrent: 1 },
  );
  t.after(() => detection.close());

  // Occupy the single concurrency slot with a timed-out warming turn that still has a second queued batch.
  const timeout = new AbortController();
  const warming = detection.find(["warm-batch-1-aaaaaaa", "warm-batch-2-bbbbbbb"], {
    signal: timeout.signal,
    keepActiveAfterTimeout: () => 30_000,
  });
  await waitFor(() => calls.length === 1);
  timeout.abort(privacyFailure("check_timeout", "waiting"));
  await assert.rejects(warming, { code: "ccdx_privacy_check_timeout" });

  // While warm-batch-1 is running, queue a large foreground turn and then a tiny foreground turn.
  const largeFg = detection.find(["large-foreground-chunk-1", "large-foreground-chunk-2"]);
  const tinyFg = detection.find(["tiny"]);

  // Release warm-batch-1 -> tiny foreground MUST run before large foreground, and both before warm-batch-2!
  calls[0].resolve([[]]);
  await waitFor(() => calls.length === 2);
  assert.deepEqual(calls[1].texts, ["tiny"]);
  calls[1].resolve([[]]);
  assert.deepEqual(await tinyFg, [[]]);

  await waitFor(() => calls.length === 3);
  assert.deepEqual(calls[2].texts, ["large-foreground-chunk-1"]);
  calls[2].resolve([[]]);
  await waitFor(() => calls.length === 4);
  assert.deepEqual(calls[3].texts, ["large-foreground-chunk-2"]);
  calls[3].resolve([[]]);
  assert.deepEqual(await largeFg, [[], []]);

  // Only after all foreground work drains does background warm-batch-2 resume.
  await waitFor(() => calls.length === 5);
  assert.deepEqual(calls[4].texts, ["warm-batch-2-bbbbbbb"]);
  calls[4].resolve([[]]);
  await waitFor(() => !detection.busy());
});

test("bounded background warming evicts oldest warming requests and trims oversized unsubmitted tails", async t => {
  const calls = [];
  const detection = createPrivacyDetection(
    { find: (texts, options) => new Promise((resolve, reject) => calls.push({ texts, options, resolve, reject })) },
    { batchBytes: 12, maxConcurrent: 1, maxWarmRequests: 2, maxWarmBytes: 30 },
  );
  t.after(() => detection.close());

  // Request 1: submitted batch (12B) + 3 unsubmitted batches (12B each = 48B total > maxWarmBytes 30B)
  // -> trims tail beyond 30B on timeout.
  const t1 = new AbortController();
  const r1 = detection.find(["req1-chunk01", "req1-chunk02", "req1-chunk03", "req1-chunk04"], {
    signal: t1.signal,
    keepActiveAfterTimeout: () => 30_000,
  });
  await waitFor(() => calls.length === 1);
  t1.abort(privacyFailure("check_timeout", "waiting"));
  await assert.rejects(r1, { code: "ccdx_privacy_check_timeout" });
  assert.ok(detection.snapshot().warm_bytes <= 30, `warm_bytes ${detection.snapshot().warm_bytes} should stay <= 30`);
  assert.equal(detection.snapshot().skipped_texts, 2);

  // Request 2 & Request 3 time out while req1-chunk01 still occupies the slot -> Request 1 is evicted.
  const t2 = new AbortController();
  const r2 = detection.find(["req2-chunk01"], { signal: t2.signal, keepActiveAfterTimeout: () => 30_000 });
  t2.abort(privacyFailure("check_timeout", "waiting"));
  await assert.rejects(r2, { code: "ccdx_privacy_check_timeout" });

  const t3 = new AbortController();
  const r3 = detection.find(["req3-chunk01"], { signal: t3.signal, keepActiveAfterTimeout: () => 30_000 });
  t3.abort(privacyFailure("check_timeout", "waiting"));
  await assert.rejects(r3, { code: "ccdx_privacy_check_timeout" });

  assert.ok(detection.snapshot().warm_requests <= 2);
  assert.ok(detection.snapshot().warm_bytes <= 30);
  assert.ok(detection.snapshot().evicted_warm_requests >= 1);
  assert.equal(calls[0].options.workSignal.aborted, true);
  calls[0].reject(privacyFailure("cancelled"));
  await waitFor(() => calls.length === 2);
  calls[1].resolve([[]]);
  await waitFor(() => calls.length === 3);
  calls[2].resolve([[]]);
  await waitFor(() => !detection.busy());
});

test("newestFirst scans latest uncached texts first and allowPartial returns completed findings on timeout, engine failure, or busy overflow", async t => {
  const jobs = [];
  const detection = createPrivacyDetection(
    { find: texts => new Promise((resolve, reject) => jobs.push({ texts, resolve, reject })) },
    { batchBytes: 12, maxConcurrent: 1, maxPendingEntries: 4 },
  );
  t.after(() => detection.close());

  const newestSpan = [{ start: 0, end: 6, label: "common_secret", score: 0.95 }];
  const deadline = new AbortController();
  let partialInfo = null;
  const pending = detection.find(["older-alpha-1", "middle-beta-2", "newest-gamma-3"], {
    newestFirst: true,
    allowPartial: true,
    createSignal: () => deadline.signal,
    onPartial: info => { partialInfo = info; },
    keepActiveAfterTimeout: () => 5000,
  });

  await waitFor(() => jobs.length === 1);
  assert.deepEqual(jobs[0].texts, ["newest-gamma-3"], "newestFirst should submit newest text first");
  jobs[0].resolve([newestSpan]);
  await waitFor(() => jobs.length === 2);
  assert.deepEqual(jobs[1].texts, ["middle-beta-2"]);

  // Deadline fires while middle/older are still unfinished -> returns partial findings without throwing.
  deadline.abort(Object.assign(new Error("timeout"), { code: "ccdx_privacy_check_timeout" }));
  const partialResult = await pending;
  assert.deepEqual(partialResult, [[], [], newestSpan]);
  assert.equal(partialInfo.state, "partial");
  assert.equal(partialInfo.reason, "timeout");
  assert.equal(partialInfo.checked_texts, 1);
  assert.equal(partialInfo.fallback_texts, 2);

  // Warming continues for remaining batches -> resolves cache for next call.
  jobs[1].resolve([[]]);
  await waitFor(() => jobs.length === 3);
  jobs[2].resolve([[]]);
  await waitFor(() => !detection.busy());

  // Engine failure with allowPartial returns cached findings + rules fallback for new text.
  let enginePartial = null;
  const onFailure = detection.find(["newest-gamma-3", "brand-new-text"], {
    allowPartial: true,
    onPartial: info => { enginePartial = info; },
  });
  await waitFor(() => jobs.length === 4);
  jobs[3].reject(Object.assign(new Error("down"), { code: "ccdx_privacy_engine_unavailable" }));
  assert.deepEqual(await onFailure, [newestSpan, []]);
  assert.equal(enginePartial.state, "partial");
  assert.equal(enginePartial.reason, "engine_error");
  assert.equal(enginePartial.error_code, "ccdx_privacy_engine_unavailable");

  // Caller disconnect still rejects even when allowPartial is enabled.
  const caller = new AbortController();
  const aborted = detection.find(["caller-abort-text"], {
    signal: caller.signal,
    allowPartial: true,
  });
  await waitFor(() => jobs.length === 5);
  caller.abort(new Error("client_gone"));
  await assert.rejects(aborted, /client_gone/);
  jobs[4].resolve([[]]);
  await waitFor(() => !detection.busy());
});

test("model-side cancellation during disable does not retry and respawn the worker", async t => {
  let calls = 0;
  const detection = createPrivacyDetection({
    find: () => { calls++;return Promise.reject(privacyFailure("cancelled")); },
  }, { maxConcurrent: 1 });
  t.after(() => detection.close());
  await assert.rejects(detection.find(["hello"]), { code: "ccdx_privacy_cancelled" });
  assert.equal(calls, 1);
});

test("shared waiters report accurate wait timing even when an earlier waiter omitted onWait", async t => {
  const now = t.mock.method(performance, "now");
  let time = 0;
  now.mock.mockImplementation(() => time);
  const calls = [];
  const detection = createPrivacyDetection({ find: texts => new Promise(resolve => calls.push({ texts, resolve })) }, { maxConcurrent: 1 });
  t.after(() => detection.close());
  const blocker = detection.find(["blocker"]);
  const firstNoWait = detection.find(["shared-text"]);
  time = 10;
  const observed = [];
  const secondWithWait = detection.find(["shared-text"], { onWait: value => observed.push(value) });
  time = 30;
  calls[0].resolve([[]]);
  await blocker;
  await waitFor(() => calls.length === 2);
  time = 55;
  calls[1].resolve([[]]);
  await Promise.all([firstNoWait, secondWithWait]);
  assert.deepEqual(observed, [{ queueMs: 20, engineMs: 25 }]);
});

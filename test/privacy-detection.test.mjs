import test from "node:test";
import assert from "node:assert/strict";
import { createPrivacyDetection } from "../src/privacy-detection.mjs";
import { validatePrivacyFindings } from "../src/privacy-findings.mjs";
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

test("fully cached checks do not submit or attach a waiting listener, but still honor cancellation", async t => {
  let calls=0;const detection=createPrivacyDetection({find:async texts=>{calls++;return texts.map(()=>[]);}});t.after(()=>detection.close());
  await detection.find(["hot text"]);const controller=new AbortController();let listeners=0;
  const original=controller.signal.addEventListener.bind(controller.signal);controller.signal.addEventListener=(...args)=>{listeners++;return original(...args);};
  assert.deepEqual(await detection.find(["hot text"],{signal:controller.signal}),[[]]);assert.equal(listeners,0);assert.equal(calls,1);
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

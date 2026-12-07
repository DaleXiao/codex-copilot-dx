import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPrivacyDetection, splitPrivacyPieces } from "../src/privacy-detection.mjs";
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

test("oversized texts split into line-aligned overlapping UTF-8 pieces, merge spans, and reuse partial progress", async t => {
  const lines = Array.from({ length: 1800 }, (_, i) => `line-${String(i).padStart(4, "0")} 中文😀 payload ${"x".repeat(45)}\n`);
  const secretMarker = "PRIVATE_BOUNDARY_TOKEN";
  lines[720] = `line-0720 中文😀 ${secretMarker} tail\n`;
  const fullText = lines.join("");
  const pieces = splitPrivacyPieces(fullText);
  assert.ok(pieces && pieces.length >= 3);
  const fullBuf = Buffer.from(fullText, "utf8");
  const expectedStart = fullBuf.indexOf(Buffer.from(secretMarker, "utf8"));
  const expectedEnd = expectedStart + Buffer.byteLength(secretMarker);

  const calls = [];
  const detection = createPrivacyDetection({
    find: async texts => {
      calls.push(...texts);
      return texts.map(piece => {
        const buf = Buffer.from(piece, "utf8");
        const idx = buf.indexOf(Buffer.from(secretMarker, "utf8"));
        return idx >= 0 ? [{ start: idx, end: idx + Buffer.byteLength(secretMarker), label: "common_secret", score: 0.95 }] : [];
      });
    },
  });
  t.after(() => detection.close());

  const [found] = await detection.find([fullText]);
  assert.deepEqual(found, [{ start: expectedStart, end: expectedEnd, label: "common_secret", score: 0.95 }]);
  const firstRunCalls = calls.length;

  // A trimmed retry (like context summarization dropping tail lines) reuses
  // every unchanged leading piece instead of rescanning from scratch.
  const trimmed = lines.slice(0, 1200).join("");
  const [trimmedFound] = await detection.find([trimmed]);
  assert.deepEqual(trimmedFound, [{ start: expectedStart, end: expectedEnd, label: "common_secret", score: 0.95 }]);
  assert.ok(calls.length - firstRunCalls < splitPrivacyPieces(trimmed).length, "unchanged leading pieces must hit piece cache");
});

test("disk-persisted detection cache survives restarts without storing plaintext", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-disk-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, "detection-cache.json");
  const sample = "secret-holder-plaintext-never-saved";
  let calls = 0;

  const first = createPrivacyDetection({
    find: async texts => {
      calls++;
      return texts.map(() => [{ start: 0, end: 6, label: "common_secret", score: 0.92 }]);
    },
  }, { cacheFile, cacheSaveDelayMs: 10 });
  const [res1] = await first.find([sample]);
  assert.equal(res1.length, 1);
  first.close();

  const onDisk = fs.readFileSync(cacheFile, "utf8");
  assert.equal(onDisk.includes(sample), false, "disk cache must never persist plaintext");

  const second = createPrivacyDetection({
    find: async () => { calls++;return [[]]; },
  }, { cacheFile });
  t.after(() => second.close());
  const [res2] = await second.find([sample]);
  assert.deepEqual(res2, res1);
  assert.equal(calls, 1, "restarted detector must hit persisted disk cache");
});

test("keepRunningOnAbort preserves an active native batch on wait timeout while explicit cancel aborts it", async t => {
  const calls = [];
  const detection = createPrivacyDetection({
    find: (texts, options) => new Promise(resolve => calls.push({ texts, options, resolve })),
  });
  t.after(() => detection.close());

  const timeoutAbort = new AbortController();
  const timed = detection.find(["slow batch"], { signal: timeoutAbort.signal, keepRunningOnAbort: () => true });
  timeoutAbort.abort(privacyFailure("check_timeout", "waiting"));
  await assert.rejects(timed, { code: "ccdx_privacy_check_timeout" });
  assert.equal(calls[0].options.workSignal.aborted, false, "timeout should let the in-flight batch finish and warm cache");
  calls[0].resolve([[]]);
  await tick();
  assert.deepEqual(await detection.find(["slow batch"]), [[]]);
  assert.equal(calls.length, 1);
});

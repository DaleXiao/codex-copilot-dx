import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildResponsesUsageRecord,
  buildMessagesUsageRecord,
  formatUsageSummary,
  flushUsageWrites,
  flushUsageWritesForTests,
  printUsageSummary,
  readUsageRecords,
  recordUsage,
  runtimeUsageSnapshot,
  summarizeUsage,
  summarizeUsageLogs,
  usageLogPath,
  usageLoggingStats,
  usageCacheHitRate,
} from "../src/usage.mjs";
import { normalizeChatUsage, normalizeMessagesUsage, normalizeResponsesUsage } from "../src/usage-normalization.mjs";

const usageWriterFixture = fileURLToPath(new URL("./fixtures/usage-writer.mjs", import.meta.url));

test("usage keeps unknown counts absent, retains zero and normalizes cache exactly once", () => {
  const cached = {prompt_tokens:7,completion_tokens:2,total_tokens:12,prompt_tokens_details:{cached_tokens:3}};
  assert.deepEqual(normalizeChatUsage(cached),{input_tokens:10,cached_input_tokens:3,output_tokens:2,total_tokens:12});
  assert.deepEqual(normalizeChatUsage({...cached,total_tokens:9}),{input_tokens:7,cached_input_tokens:3,output_tokens:2,total_tokens:9});
  assert.equal(normalizeChatUsage(cached,{cacheIncluded:true}).input_tokens,7);
  assert.equal(normalizeChatUsage({prompt_tokens:-1,completion_tokens:NaN}),undefined);
  assert.deepEqual(normalizeResponsesUsage({input_tokens:0,input_tokens_details:{cached_tokens:0}}),{input_tokens:0,cached_input_tokens:0});
  assert.deepEqual(normalizeMessagesUsage({input_tokens:7,cache_read_input_tokens:3,cache_creation_input_tokens:2,output_tokens:0}),{
    usage:{input_tokens:12,cached_input_tokens:3,cache_write_input_tokens:2,output_tokens:0,total_tokens:12},
    anthropic_usage:{input_tokens:7,cache_read_input_tokens:3,cache_creation_input_tokens:2,output_tokens:0},
  });
});

test("usage queues bound queued and in-flight bytes/records, report drops, and recover", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-bound-"));
  const oldPath = process.env.CCDX_USAGE_PATH;
  process.env.CCDX_USAGE_PATH = path.join(dir, "usage.jsonl");
  const warnings = [];
  const originalError = console.error;
  console.error = message => warnings.push(message);
  const gate = Promise.withResolvers();
  const originalAppend = fs.appendFile;
  t.mock.method(fs, "appendFile", async (...args) => { await gate.promise; return originalAppend(...args); });
  const before = usageLoggingStats().dropped_records;
  const writes = [];
  try {
    writes.push(recordUsage({ model: "fixture", usage: { total_tokens: 1 } }));
    await new Promise(resolve => setTimeout(resolve, 20));
    for (let index = 0; index < 5000; index += 1) writes.push(recordUsage({ model: "fixture", usage: { total_tokens: 1 } }));
    const pressure = usageLoggingStats();
    assert.equal(pressure.pending_records, pressure.max_records);
    assert.ok(pressure.pending_bytes <= pressure.max_bytes);
    assert.ok(pressure.dropped_records > before);
    writes.push(recordUsage({ model: 'large fixture '.repeat(400000) }));
    assert.ok(usageLoggingStats().pending_bytes <= pressure.max_bytes);
    assert.equal(warnings.length, 1);
    gate.resolve();
    await Promise.all(writes);
    assert.equal(usageLoggingStats().pending_records, 0);
    assert.equal(usageLoggingStats().pending_bytes, 0);
    await recordUsage({ model: "recovered", usage: { total_tokens: 1 } });
    const records = await readUsageRecords(process.env.CCDX_USAGE_PATH);
    assert.equal(records.length, pressure.max_records + 1);
    assert.equal(records.at(-1).model, "recovered");
  } finally {
    gate.resolve(); await Promise.all(writes); console.error = originalError;
    if (oldPath === undefined) delete process.env.CCDX_USAGE_PATH;
    else process.env.CCDX_USAGE_PATH = oldPath;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function waitForChildMessage(child, expected) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off("message", onMessage);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const onMessage = (message) => {
      if (message !== expected) return;
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`usage writer exited before ${expected}: code=${code} signal=${signal}`));
    };
    child.on("message", onMessage);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function waitForChildExit(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`usage writer failed: code=${code} signal=${signal}`));
    });
  });
}

test("buildResponsesUsageRecord: captures response and Copilot token usage", () => {
  const record = buildResponsesUsageRecord({
    surface: "responses",
    mode: "stream",
    event: {
      response: {
        id: "resp_1",
        model: "gpt-5.5",
        usage: {
          input_tokens: 100,
          output_tokens: 12,
          total_tokens: 112,
          input_tokens_details: { cached_tokens: 80 },
        },
      },
      copilot_usage: {
        token_details: [
          { token_type: "input", token_count: 20 },
          { token_type: "cache_read", token_count: 80 },
          { token_type: "output", token_count: 12 },
        ],
        total_nano_aiu: 123,
      },
    },
  });

  assert.equal(record.model, "gpt-5.5");
  assert.equal(record.response_id, "resp_1");
  assert.equal(record.usage.input_tokens, 100);
  assert.equal(record.usage.cached_input_tokens, 80);
  assert.equal(record.copilot_usage.cache_read_tokens, 80);
  assert.equal(record.copilot_usage.total_tokens, 112);
  assert.equal(record.copilot_usage.total_nano_aiu, 123);
});

test("recordUsage: rotates at the configured size and streaming summary includes both files", async () => {
  const oldPath = process.env.CCDX_USAGE_PATH;
  const oldMax = process.env.CCDX_USAGE_MAX_BYTES;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-rotate-"));
  const filePath = path.join(dir, "usage.jsonl");
  process.env.CCDX_USAGE_PATH = filePath;
  process.env.CCDX_USAGE_MAX_BYTES = "180";
  try {
    const first = recordUsage({ ts: "2026-01-01T00:00:00.000Z", model: "a", usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } });
    const second = recordUsage({ ts: "2026-01-01T00:00:01.000Z", model: "b", usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } });
    await Promise.all([first, second]);
    await flushUsageWritesForTests();
    assert.equal(await fs.stat(`${filePath}.1`).then(() => true), true);
    assert.deepEqual([
      ...(await readUsageRecords(`${filePath}.1`)),
      ...(await readUsageRecords(filePath)),
    ].map((record) => record.model), ["a", "b"]);
    const summary = await summarizeUsageLogs(filePath);
    assert.equal(summary.requests, 2);
    assert.equal(summary.totals.total_tokens, 12);
    assert.equal(summary.byModel.a.requests, 1);
    assert.equal(summary.byModel.b.requests, 1);
  } finally {
    if (oldPath === undefined) delete process.env.CCDX_USAGE_PATH;
    else process.env.CCDX_USAGE_PATH = oldPath;
    if (oldMax === undefined) delete process.env.CCDX_USAGE_MAX_BYTES;
    else process.env.CCDX_USAGE_MAX_BYTES = oldMax;
  }
});

test("recordUsage: a live cross-process lock fails one pending batch within one lock timeout", async () => {
  const oldPath = process.env.CCDX_USAGE_PATH;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-live-lock-"));
  const filePath = path.join(dir, "usage.jsonl");
  const lockPath = `${path.resolve(filePath)}.lock`;
  const originalError = console.error;
  const errors = [];
  process.env.CCDX_USAGE_PATH = filePath;
  await fs.writeFile(lockPath, JSON.stringify({
    pid: process.pid,
    owner: "live-usage-writer",
    created_at: new Date().toISOString(),
  }));
  console.error = (message) => errors.push(message);
  const startedAt = Date.now();
  try {
    await Promise.all([
      recordUsage({ model: "blocked-a", usage: { total_tokens: 1 } }),
      recordUsage({ model: "blocked-b", usage: { total_tokens: 1 } }),
    ]);
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs >= 900, `lock wait ended too early: ${elapsedMs}ms`);
    assert.ok(elapsedMs < 2_000, `pending records waited more than one lock timeout: ${elapsedMs}ms`);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /usage log write failed: Timed out waiting for lock/);
    await assert.rejects(fs.stat(filePath), (error) => error.code === "ENOENT");
  } finally {
    console.error = originalError;
    await fs.rm(lockPath, { force: true });
    if (oldPath === undefined) delete process.env.CCDX_USAGE_PATH;
    else process.env.CCDX_USAGE_PATH = oldPath;
  }
});

test("flushUsageWrites: production flush has a total deadline while a live lock is pending", async () => {
  const oldPath = process.env.CCDX_USAGE_PATH;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-flush-timeout-"));
  const filePath = path.join(dir, "usage.jsonl");
  const lockPath = `${path.resolve(filePath)}.lock`;
  const warnings = [];
  process.env.CCDX_USAGE_PATH = filePath;
  await fs.writeFile(lockPath, JSON.stringify({
    pid: process.pid,
    owner: "live-usage-writer",
    created_at: new Date().toISOString(),
  }));
  const pending = recordUsage({ model: "delayed", usage: { total_tokens: 1 } });
  const startedAt = Date.now();
  try {
    await flushUsageWrites({ timeoutMs: 25, warn: (message) => warnings.push(message) });
    assert.ok(Date.now() - startedAt < 250);
    assert.deepEqual(warnings, ["codex-copilot-dx usage log flush timed out after 25ms"]);
    await fs.rm(lockPath, { force: true });
    await pending;
    assert.deepEqual((await readUsageRecords(filePath)).map((record) => record.model), ["delayed"]);
  } finally {
    await fs.rm(lockPath, { force: true });
    if (oldPath === undefined) delete process.env.CCDX_USAGE_PATH;
    else process.env.CCDX_USAGE_PATH = oldPath;
  }
});

test("recordUsage: serializes rotation and append across processes", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-processes-"));
  const filePath = path.join(dir, "usage.jsonl");
  const initial = {
    ts: "2026-01-01T00:00:00.000Z",
    model: `initial-${"x".repeat(1_900)}`,
    usage: { total_tokens: 1 },
  };
  const initialLine = `${JSON.stringify(initial)}\n`;
  await fs.writeFile(filePath, initialLine);

  const models = Array.from({ length: 12 }, (_, index) => `writer-${String(index).padStart(2, "0")}`);
  const writers = models.map((model) => {
    const child = fork(usageWriterFixture, [model], {
      env: {
        ...process.env,
        CCDX_USAGE_PATH: filePath,
        CCDX_USAGE_MAX_BYTES: String(Buffer.byteLength(initialLine) + 1),
      },
    });
    return { child, ready: waitForChildMessage(child, "ready") };
  });
  const children = writers.map(({ child }) => child);
  t.after(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });

  await Promise.all(writers.map(({ ready }) => ready));
  const completed = children.map((child) => waitForChildMessage(child, "done"));
  const exited = children.map(waitForChildExit);
  for (const child of children) child.send("write");
  await Promise.all(completed);
  await Promise.all(exited);

  const rotated = await readUsageRecords(`${filePath}.1`);
  const current = await readUsageRecords(filePath);
  assert.equal(rotated.length, 1);
  assert.equal(rotated[0].model, initial.model);
  assert.deepEqual(current.map((record) => record.model).sort(), models);
  assert.deepEqual((await fs.readdir(dir)).sort(), ["usage.jsonl", "usage.jsonl.1"]);
});

test("readUsageRecords: skips invalid lines, preserves valid records, and warns once safely", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-invalid-"));
  const filePath = path.join(dir, process.platform === "win32" ? "usage-log\u009b\u202e.jsonl" : "usage\nlog\u009b\u202e.jsonl");
  const warnings = [];
  await fs.writeFile(filePath, [
    JSON.stringify({ model: "first", usage: { total_tokens: 1 } }),
    "{broken\u001b[2J\nforged warning",
    "null",
    "[]",
    JSON.stringify({ model: "later", usage: { total_tokens: 2 } }),
    "",
  ].join("\n"));

  const records = await readUsageRecords(filePath, { warn: (message) => warnings.push(message) });

  assert.deepEqual(records.map((record) => record.model), ["first", "later"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ignored 4 invalid records/);
  assert.doesNotMatch(warnings[0], /broken|forged warning|\u001b/);
  assert.doesNotMatch(warnings[0], /\u009b|\u202e/);
  assert.ok(warnings[0].includes(process.platform === "win32" ? "usage-log" : "usage\\nlog"));
});

test("summarizeUsageLogs: invalid rotated lines do not hide valid totals from either file", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-invalid-rotate-"));
  const filePath = path.join(dir, "usage.jsonl");
  const warnings = [];
  await fs.writeFile(`${filePath}.1`, [
    JSON.stringify({ model: "rotated", usage: { total_tokens: 3 } }),
    "{truncated",
  ].join("\n"));
  await fs.writeFile(filePath, `${JSON.stringify({ model: "current", usage: { total_tokens: 5 } })}\n`);

  const summary = await summarizeUsageLogs(filePath, { warn: (message) => warnings.push(message) });

  assert.equal(summary.requests, 2);
  assert.equal(summary.totals.total_tokens, 8);
  assert.equal(summary.byModel.rotated.requests, 1);
  assert.equal(summary.byModel.current.requests, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ignored 1 invalid record/);
  assert.ok(warnings[0].includes(JSON.stringify(`${filePath}.1`)));
});

test("buildResponsesUsageRecord: skips absent usage while preserving explicitly reported zero", () => {
  const record = buildResponsesUsageRecord({
    response: { id: "resp_1", model: "gpt-5.5", usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } },
  });
  assert.deepEqual(record.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 });
  assert.equal(buildResponsesUsageRecord({ response: { usage: {} } }), null);
  const cached = buildResponsesUsageRecord({ response: { usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100, input_tokens_details: { cached_tokens: 95 } } } });
  assert.equal(cached.usage.output_tokens, 0);assert.equal(usageCacheHitRate(cached.usage), .95);
  for (const usage of [{ input_tokens: 100 }, { output_tokens: 20 }]) {
    const partial = buildResponsesUsageRecord({ response: { usage } });assert.equal(partial.usage.total_tokens, undefined);
  }
});

test("cache hit rate preserves explicit zero reports and distinguishes missing data", () => {
  const zero = buildResponsesUsageRecord({ response: {
    model: "zero", usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
  } });
  assert.equal(zero.usage.cached_input_tokens, 0);
  assert.equal(usageCacheHitRate(summarizeUsage([zero]).totals), 0);
  const absent = buildResponsesUsageRecord({ response: { usage: { input_tokens: 10 } } });
  assert.equal(absent.usage.cached_input_tokens, undefined);
  assert.equal(usageCacheHitRate(summarizeUsage([absent]).totals), null);
});

test("cache aliases within one report are deduplicated and conflicting reports remain unknown", () => {
  const record = { model: "fixture", usage: { input_tokens: 100, cached_input_tokens: 80, cache_read_input_tokens: 80 } };
  assert.equal(usageCacheHitRate(record.usage), .8);
  const summary = summarizeUsage([record]);assert.equal(summary.totals.cached_input_tokens, 80);assert.equal(usageCacheHitRate(summary.totals), .8);
  const conflict = summarizeUsage([{ ...record, usage: { ...record.usage, cache_read_input_tokens: 20 } }]);
  assert.equal(usageCacheHitRate(conflict.totals), null);assert.equal(conflict.totals.cached_input_tokens, undefined);
  assert.equal(conflict.totals.cache_hit_invalid_requests, 1);assert.equal(conflict.totals.cache_hit_unknown_requests, 1);
});

test("M365 Messages retain raw counts and separate total input from cache-hit evidence", async t => {
  const raw = { input_tokens: 100, cache_read_input_tokens: 95000, cache_creation_input_tokens: 4900, output_tokens: 23 };
  const known = buildMessagesUsageRecord({ provider: "m365", client: "claude_app", model: "claude-test", usage: raw });
  assert.deepEqual(known.anthropic_usage, raw);
  assert.equal(known.usage.input_tokens, 100000);assert.equal(known.usage.total_tokens, 100023);
  const unknown = buildMessagesUsageRecord({ provider: "m365", model: "claude-test", usage: { input_tokens: 900000, output_tokens: 7 } });
  const summary = summarizeUsage([known, unknown], { provider: "m365" });
  assert.equal(summary.totals.input_tokens, 1000000);assert.equal(summary.totals.output_tokens, 30);
  assert.equal(summary.totals.cache_hit_known_requests, 1);assert.equal(summary.totals.cache_hit_unknown_requests, 1);
  assert.equal(summary.totals.cache_hit_input_tokens, 100000);assert.equal(summary.totals.cache_hit_read_tokens, 95000);
  assert.equal(usageCacheHitRate(summary.totals), .95);
  assert.equal(usageCacheHitRate(summary.bySourceModel["m365 / claude-test"]), .95);
  const zero = buildMessagesUsageRecord({ provider: "m365", usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } });
  assert.equal(zero.usage.total_tokens, 0);assert.equal(usageCacheHitRate(zero.usage), null);
  const old = process.env.CCDX_DISABLE_USAGE;process.env.CCDX_DISABLE_USAGE = "1";
  t.after(() => { if (old === undefined) delete process.env.CCDX_DISABLE_USAGE;else process.env.CCDX_DISABLE_USAGE = old; });
  await recordUsage({ ...known, provider: "m365_paired_fixture" });await recordUsage({ ...unknown, provider: "m365_paired_fixture" });
  const { runtimeUsageSnapshot } = await import("../src/usage-store.mjs");
  const runtime = runtimeUsageSnapshot().by_provider.m365_paired_fixture;
  assert.equal(runtime.input_tokens, 1000000);assert.equal(runtime.cache_hit_rate, .95);
  assert.equal(runtime.cache_hit_input_tokens, 100000);assert.equal(runtime.cache_hit_read_tokens, 95000);
  assert.equal(runtime.cache_hit_rate_partial, true);
});

test("cache hit rate weights paired evidence without diluting it with unknown history", () => {
  const records = [
    { model: "a", usage: { input_tokens: 10, cached_input_tokens: 10 } },
    { model: "b", usage: { input_tokens: 90, cache_read_input_tokens: 0 } },
  ];
  const summary = summarizeUsage(records);
  assert.equal(usageCacheHitRate(summary.totals), 0.1);
  assert.equal(usageCacheHitRate(summary.byModel.a), 1);
  assert.equal(usageCacheHitRate(summary.byModel.b), 0);
  for (const [usage, expected] of [
    [undefined, 0.1], [null, 0.1], [{ input_tokens: 30 }, 0.1], [{ cached_input_tokens: 3 }, 0.1],
  ]) {
    const partial = summarizeUsage([...records, { model: "partial", usage }]);
    assert.equal(usageCacheHitRate(partial.totals), expected);
    assert.equal(partial.totals.cache_hit_unknown_requests, 1);
    assert.match(formatUsageSummary(partial, { format: "plain", filePath: "fixture" }), /Cache hit: ~/);
  }
  for (const usage of [
    { input_tokens: 10, cached_input_tokens: -1 },
    { input_tokens: 10, cached_input_tokens: 11 },
    { input_tokens: Infinity, cached_input_tokens: 1 },
    { input_tokens: 10, cached_input_tokens: NaN },
    { input_tokens: -10, cached_input_tokens: 0 },
  ]) {
    assert.equal(usageCacheHitRate(summarizeUsage([...records, { model: "bad", usage }]).totals), 0.1);
  }
  assert.equal(usageCacheHitRate({ input_tokens: 0, cached_input_tokens: 0 }), null);
});

test("cache hit rate aggregates paired counts across current and rotated logs", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-hit-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "usage.jsonl");
  await fs.writeFile(`${filePath}.1`, `${JSON.stringify({ model: "a", usage: { input_tokens: 10, cached_input_tokens: 10 } })}\n`);
  await fs.writeFile(filePath, `${JSON.stringify({ model: "a", usage: { input_tokens: 90, cache_read_input_tokens: 0 } })}\n`);
  const summary = await summarizeUsageLogs(filePath);
  assert.equal(usageCacheHitRate(summary.totals), 0.1);
  assert.equal(usageCacheHitRate(summary.byModel.a), 0.1);
  await fs.appendFile(filePath, `${JSON.stringify({ model: "a", usage: { input_tokens: 3 } })}\n`);
  const incomplete = await summarizeUsageLogs(filePath);
  assert.equal(usageCacheHitRate(incomplete.totals), 0.1);
  assert.equal(usageCacheHitRate(incomplete.byModel.a), 0.1);
  assert.match(formatUsageSummary(incomplete, { format: "plain", filePath }), /Cache hit: ~10\.0%/);
});

test("recordUsage: appends JSONL records to CCDX_USAGE_PATH", async () => {
  const oldPath = process.env.CCDX_USAGE_PATH;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-"));
  process.env.CCDX_USAGE_PATH = path.join(dir, "usage.jsonl");
  try {
    await recordUsage({ ts: "2026-01-01T00:00:00.000Z", model: "m", usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } });
    await flushUsageWritesForTests();
    const records = await readUsageRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].model, "m");
    assert.deepEqual(records[0].usage, { input_tokens: 1, output_tokens: 2, total_tokens: 3 });
  } finally {
    if (oldPath === undefined) delete process.env.CCDX_USAGE_PATH;
    else process.env.CCDX_USAGE_PATH = oldPath;
  }
});

test("summarizeUsage: aggregates totals and per-model rows", () => {
  const summary = summarizeUsage([
    { model: "a", usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } },
    { model: "a", usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } },
    { model: "b", usage: { output_tokens: 6, total_tokens: 6 } },
  ]);
  assert.equal(summary.requests, 3);
  assert.equal(summary.totals.input_tokens, 5);
  assert.equal(summary.totals.output_tokens, 13);
  assert.equal(summary.totals.total_tokens, 18);
  assert.equal(summary.byModel.a.requests, 2);
  assert.equal(summary.byModel.a.total_tokens, 12);
  assert.equal(summary.byModel.b.requests, 1);
});

test("formatUsageSummary: plain layout remains compatible and combines cache fields", () => {
  const summary = summarizeUsage([
    { model: "b", usage: { input_tokens: 4, cached_input_tokens: 2, output_tokens: 1, total_tokens: 5 } },
    { model: "a", usage: { input_tokens: 8, cache_read_input_tokens: 3, output_tokens: 2, total_tokens: 10 } },
  ]);
  assert.equal(formatUsageSummary(summary, {
    filePath: "/tmp/usage.jsonl",
    format: "plain",
    output: { isTTY: true, columns: 120 },
  }), [
    "Usage log: /tmp/usage.jsonl",
    "Records: 2",
    "Tokens: input=12 cache_read=5 cache_write=— output=3 total=15",
    "Cache hit: 41.7% (cached/input tokens; valid paired records only)",
    "",
    "By model:",
    "  b: records=1 input=4 cache_read=2 cache_write=— output=1 total=5 cache_hit=50.0%",
    "  a: records=1 input=8 cache_read=3 cache_write=— output=2 total=10 cache_hit=37.5%",
  ].join("\n"));
});

test("formatUsageSummary: auto uses a full table on a wide TTY and sorts models by total", () => {
  const summary = summarizeUsage([
    { model: "small", usage: { input_tokens: 2, cached_input_tokens: 1, output_tokens: 1, total_tokens: 3 } },
    { model: "large-b", usage: { input_tokens: 6, cache_read_input_tokens: 2, output_tokens: 4, total_tokens: 10 } },
    { model: "large-a", usage: { input_tokens: 7, cached_input_tokens: 3, output_tokens: 3, total_tokens: 10 } },
  ]);
  const output = formatUsageSummary(summary, {
    filePath: "/tmp/usage.jsonl",
    format: "auto",
    output: { isTTY: true, columns: 120 },
  });
  assert.match(output, /^Usage log: \/tmp\/usage\.jsonl\n\nMODEL\s+RECORDS\s+INPUT\s+CACHE READ\s+CACHE WRITE\s+OUTPUT\s+TOTAL\s+HIT %/m);
  assert.ok(output.indexOf("TOTAL") < output.indexOf("large-a"));
  assert.ok(output.indexOf("large-a") < output.indexOf("large-b"));
  assert.ok(output.indexOf("large-b") < output.indexOf("small"));
  assert.match(output, /TOTAL\s+3\s+15\s+6\s+—\s+8\s+23\s+40\.0%/);
});

test("formatUsageSummary: large totals still fit a standard 80-column terminal", () => {
  const summary = summarizeUsage([{
    model: "gpt-5.5-2026-04-23",
    usage: {
      input_tokens: 7_104_928_038,
      cached_input_tokens: 6_881_800_221,
      output_tokens: 21_566_984,
      total_tokens: 7_126_495_022,
    },
  }]);
  const output = formatUsageSummary(summary, {
    filePath: "/tmp/usage.jsonl",
    format: "auto",
    output: { isTTY: true, columns: 80 },
  });
  assert.match(output, /MODEL\s+RECORDS\s+INPUT\s+CACHE READ\s+OUTPUT\s+TOTAL/);
  assert.doesNotMatch(output, /Details:/);
  assert.match(output, /Cache hit \(cached\/input tokens\):\nTOTAL: 96\.9%/);
});

test("formatUsageSummary: both formats combine cache fields and use dashes for missing values", () => {
  const summary = summarizeUsage([
    { model: "mixed", usage: { cached_input_tokens: 5, total_tokens: 5 } },
    { model: "mixed", usage: { cache_read_input_tokens: 7, total_tokens: 7 } },
    { model: "missing", usage: { output_tokens: 2, total_tokens: 2 } },
  ]);
  const output = formatUsageSummary(summary, {
    filePath: "/tmp/usage.jsonl",
    format: "table",
    output: { isTTY: false, columns: 120 },
  });
  assert.match(output, /mixed\s+2\s+—\s+12\s+—\s+—\s+12\s+—/);
  assert.match(output, /missing\s+1\s+—\s+—\s+—\s+2\s+2\s+—/);
  assert.match(formatUsageSummary(summary, {
    filePath: "/tmp/usage.jsonl",
    format: "plain",
    output: { isTTY: true, columns: 120 },
  }), /Tokens: input=— cache_read=12 cache_write=— output=2 total=14/);
});

test("formatUsageSummary: auto keeps plain output when stdout is not a TTY", () => {
  const summary = summarizeUsage([{ model: "m", usage: { total_tokens: 1 } }]);
  const output = formatUsageSummary(summary, {
    filePath: "/tmp/usage.jsonl",
    format: "auto",
    output: { isTTY: false, columns: 120 },
  });
  assert.match(output, /^Usage log: \/tmp\/usage\.jsonl\nRecords: 1\nTokens:/);
  assert.doesNotMatch(output, /MODEL\s+RECORDS/);
});

test("formatUsageSummary: compact table preserves totals and appends omitted token details", () => {
  const summary = summarizeUsage([
    { model: "wide-model-name", usage: { input_tokens: 123456, cached_input_tokens: 100000, output_tokens: 789, total_tokens: 124245 } },
  ]);
  const output = formatUsageSummary(summary, {
    filePath: "/tmp/usage.jsonl",
    format: "table",
    output: { isTTY: true, columns: 48 },
  });
  assert.match(output, /MODEL\s+RECORDS\s+TOTAL/);
  assert.doesNotMatch(output, /CACHE READ/);
  assert.match(output, /wide-model-name\s+1\s+124,245/);
  assert.match(output, /Details:/);
  assert.match(output, /wide-model-name: input=123,456 cache_read=100,000 cache_write=— output=789/);
  assert.match(output, /wide-model-name: .*cache_hit=81\.0%/);
});

test("formatUsageSummary: auto falls back to plain when even the compact table cannot fit", () => {
  const summary = summarizeUsage([{ model: "very-long-model-name\u001b[2J\n[OK] injected", usage: { total_tokens: 1 } }]);
  const output = formatUsageSummary(summary, {
    filePath: "/tmp/usage.jsonl",
    format: "auto",
    output: { isTTY: true, columns: 8 },
  });
  assert.match(output, /^Usage log: \/tmp\/usage\.jsonl\nRecords: 1\nTokens:/);
  assert.doesNotMatch(output, /MODEL\s+RECORDS/);
  assert.doesNotMatch(output, /\u001b/);
  assert.doesNotMatch(output, /\n\[OK\] injected/);
  assert.match(output, /very-long-model-name \[OK\] injected/);
});

test("formatUsageSummary: empty table mode preserves the existing empty state", () => {
  assert.equal(formatUsageSummary(summarizeUsage([]), {
    filePath: "/tmp/usage.jsonl",
    format: "table",
    output: { isTTY: true, columns: 120 },
  }), "Usage log: /tmp/usage.jsonl\nNo usage records yet.");
});

test("printUsageSummary: uses the injected output only for format selection", async () => {
  const filePath = path.join(os.tmpdir(), `ccdx-usage-missing-${process.pid}-${Date.now()}.jsonl`);
  let logged = "";
  await printUsageSummary({
    filePath,
    format: "auto",
    output: { isTTY: true, columns: 80 },
    log(value) { logged = value; },
  });
  assert.equal(logged, `Usage log: ${filePath}\nNo usage records yet.`);
});

test("historical provider identities and same-name model totals remain separate", () => {
  const records = ["github", "retired", "third"].map((provider, i) => ({ provider, model: "same", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: i, total_tokens: 10 + i } }));
  const all = summarizeUsage(records);
  assert.equal(all.requests, 3);assert.equal(all.byModel.same.requests, 3);
  assert.equal(all.bySourceModel["retired / same"].requests, 1);
  assert.equal(all.providers.third, 1);
  assert.equal(summarizeUsage(records, { provider: "retired" }).requests, 1);
  assert.throws(() => summarizeUsage(records, { provider: "constructor" }), /valid provider ID/);
});

test("source-qualified rows retain invalid cache-count evidence after aggregation", () => {
  const summary = summarizeUsage([
    { provider: "third", model: "same", usage: { input_tokens: 10, cached_input_tokens: 20 } },
    { provider: "third", model: "same", usage: { input_tokens: 90, cached_input_tokens: 0 } },
  ]);
  assert.equal(summary.bySourceModel["third / same"].cache_hit_invalid_requests, 1);
  assert.equal(usageCacheHitRate(summary.bySourceModel["third / same"]), 0);
});

test("returned process usage separates source totals, partial evidence and snapshots without persistence", async t => {
  const { runtimeUsageSnapshot } = await import("../src/usage-store.mjs");
  const old = process.env.CCDX_DISABLE_USAGE;process.env.CCDX_DISABLE_USAGE = "1";
  t.after(() => { if (old === undefined) delete process.env.CCDX_DISABLE_USAGE;else process.env.CCDX_DISABLE_USAGE = old; });
  const before = runtimeUsageSnapshot();
  await recordUsage({ provider: "usage_fixture", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } });
  await recordUsage({ provider: "usage_fixture", usage: { input_tokens: 3 } });
  const after = runtimeUsageSnapshot();assert.equal(after.records, before.records + 2);
  assert.equal(after.by_provider.usage_fixture.records, 2);assert.equal(after.by_provider.usage_fixture.input_tokens, 13);
  assert.equal(after.by_provider.usage_fixture.partial_records, 1);assert.equal(after.by_provider.usage_fixture.cached_input_tokens, 0);
  after.by_provider.usage_fixture.records = 99;assert.equal(runtimeUsageSnapshot().by_provider.usage_fixture.records, 2);
});

test("current-run cache rate is token-weighted and separates zero, missing, partial and invalid evidence", async t => {
  const { runtimeUsageSnapshot } = await import("../src/usage-store.mjs");
  const old = process.env.CCDX_DISABLE_USAGE;process.env.CCDX_DISABLE_USAGE = "1";
  t.after(() => { if (old === undefined) delete process.env.CCDX_DISABLE_USAGE;else process.env.CCDX_DISABLE_USAGE = old; });
  const add = (provider, usage) => recordUsage({ provider, usage });
  await add("cache_weighted", { input_tokens: 100, cached_input_tokens: 90, output_tokens: 5 });
  await add("cache_weighted", { input_tokens: 900, cache_read_input_tokens: 90, output_tokens: 5 });
  await add("cache_zero", { input_tokens: 100, cached_input_tokens: 0, output_tokens: 5 });
  await add("cache_missing", { input_tokens: 100, output_tokens: 5 });
  await add("cache_partial", { input_tokens: 100, cached_input_tokens: 50, output_tokens: 5 });
  await add("cache_partial", { input_tokens: 100, output_tokens: 5 });
  await add("cache_bad", { input_tokens: 100, cached_input_tokens: 101, output_tokens: 5 });
  await add("cache_no_output", { input_tokens: 100, cached_input_tokens: 50 });
  const providers = runtimeUsageSnapshot().by_provider;
  assert.equal(providers.cache_weighted.cache_hit_rate, 0.18);
  assert.equal(providers.cache_weighted.cache_hit_rate_partial, false);
  assert.equal(providers.cache_zero.cache_hit_rate, 0);
  assert.equal(providers.cache_missing.cache_hit_rate, null);
  assert.equal(providers.cache_partial.cache_hit_rate, 0.5);assert.equal(providers.cache_partial.cache_hit_rate_partial, true);
  assert.equal(providers.cache_bad.cache_hit_rate, null);
  assert.equal(providers.cache_no_output.cache_hit_rate, 0.5);assert.equal(providers.cache_no_output.cache_hit_rate_partial, false);
});

test("explicit plain usage preserves record meaning without terminal injection", () => {
  const summary = summarizeUsage([{ model: "model\x1b[2J\nFORGED", usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } }]);
  const output = formatUsageSummary(summary, { format: "plain", filePath: "/tmp/usage.jsonl" });
  assert.match(output, /Records: 1/);
  assert.match(output, /Cache hit:/);
  assert.doesNotMatch(output, /\x1b|^FORGED/m);
});

test("repeated usage rotation seals complete history and an interrupted rotation does not double count", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-archive-"));
  const file = path.join(dir, "usage.jsonl");
  const { sealUsageBackup, usageArchiveFiles } = await import("../src/usage-archive.mjs");
  t.mock.method(console, "error", () => {});
  const beforePath = process.env.CCDX_USAGE_PATH, beforeMax = process.env.CCDX_USAGE_MAX_BYTES;
  process.env.CCDX_USAGE_PATH = file;
  process.env.CCDX_USAGE_MAX_BYTES = "100";
  try {
    for (let i = 1; i <= 5; i++) await recordUsage({ model: "fixture", usage: { total_tokens: i } });
    assert.equal((await usageArchiveFiles(file)).length, 3);
    await sealUsageBackup(file);
    assert.equal((await usageArchiveFiles(file)).length, 4);
    if (process.platform !== "win32") {
      const backup = await fs.stat(file + ".1", { bigint: true });
      await fs.chmod(file + ".1", 0o400);
      const changed = await fs.stat(file + ".1", { bigint: true });
      assert.notEqual(changed.ctimeNs, backup.ctimeNs);
      assert.equal(changed.mtimeNs, backup.mtimeNs);
      assert.equal((await summarizeUsageLogs(file)).totals.total_tokens, 15);
    }
    await sealUsageBackup(file);
    assert.equal((await usageArchiveFiles(file)).length, 4);
    assert.equal((await summarizeUsageLogs(file)).requests, 5);
    assert.equal((await summarizeUsageLogs(file)).totals.total_tokens, 15);
    await fs.appendFile(file, '{"partial":');
    await recordUsage({ model: "fixture", usage: { total_tokens: 6 } });
    assert.equal((await summarizeUsageLogs(file)).requests, 6);
    assert.equal((await summarizeUsageLogs(file)).totals.total_tokens, 21);
  } finally {
    if (beforePath === undefined) delete process.env.CCDX_USAGE_PATH;else process.env.CCDX_USAGE_PATH = beforePath;
    if (beforeMax === undefined) delete process.env.CCDX_USAGE_MAX_BYTES;else process.env.CCDX_USAGE_MAX_BYTES = beforeMax;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("summarizeUsageLogs destroys underlying plain and gzipped streams on early abort", async t => {
  const fsSync = await import("node:fs");
  const { gzipSync } = await import("node:zlib");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-abort-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "usage.jsonl");
  const archiveDir = path.join(dir, "usage-archive");
  await fs.mkdir(archiveDir, { recursive: true });
  const lines = Array.from({ length: 20 }, (_, i) => JSON.stringify({ ts: "2026-10-01T00:00:00Z", model: `m-${i}`, usage: { total_tokens: 1 } })).join("\n") + "\n";
  await fs.writeFile(file, lines);
  await fs.writeFile(path.join(archiveDir, "2026-10-01-0001.jsonl.gz"), gzipSync(Buffer.from(lines)));

  const opened = [];
  const orig = fsSync.default.createReadStream;
  t.mock.method(fsSync.default, "createReadStream", (...args) => {
    const stream = orig.apply(fsSync.default, args);
    opened.push(stream);
    return stream;
  });

  // Abort mid-stream on the gzipped archive first, then on plain file.
  const ac1 = new AbortController();
  await assert.rejects(
    summarizeUsageLogs(file, { signal: ac1.signal, onRecord() { ac1.abort(new Error("stop-archive")); } }),
    /stop-archive/,
  );
  assert.ok(opened.length >= 1);
  assert.ok(opened.every(stream => stream.destroyed), "aborted gzipped stream must be destroyed");

  await fs.rm(archiveDir, { recursive: true, force: true });
  opened.length = 0;
  const ac2 = new AbortController();
  await assert.rejects(
    summarizeUsageLogs(file, { signal: ac2.signal, onRecord() { ac2.abort(new Error("stop-plain")); } }),
    /stop-plain/,
  );
  assert.ok(opened.length >= 1);
  assert.ok(opened.every(stream => stream.destroyed), "aborted plain stream must be destroyed");
});

test("usageLogPath honors CCDX_USAGE_PATH and XDG_DATA_HOME, and node --test never writes default usage log", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-usage-path-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  assert.equal(
    usageLogPath({ CCDX_USAGE_PATH: path.join(dir, "explicit.jsonl"), XDG_DATA_HOME: path.join(dir, "xdg") }),
    path.join(dir, "explicit.jsonl"),
  );
  assert.equal(
    usageLogPath({ XDG_DATA_HOME: path.join(dir, "xdg") }),
    path.join(dir, "xdg", "codex-copilot-dx", "usage.jsonl"),
  );
  assert.equal(
    usageLogPath({}),
    path.join(os.homedir(), ".local", "share", "codex-copilot-dx", "usage.jsonl"),
  );

  // Under node --test (NODE_TEST_CONTEXT set) with no explicit CCDX_USAGE_PATH,
  // recordUsage updates in-memory runtime totals without polluting disk usage.jsonl.
  const prevPath = process.env.CCDX_USAGE_PATH;
  const prevXdg = process.env.XDG_DATA_HOME;
  const prevDisable = process.env.CCDX_DISABLE_USAGE;
  delete process.env.CCDX_USAGE_PATH;
  delete process.env.CCDX_DISABLE_USAGE;
  process.env.XDG_DATA_HOME = path.join(dir, "xdg-isolated");
  try {
    const beforeRecords = runtimeUsageSnapshot().records;
    await recordUsage({ model: "synthetic-test-isolation", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    await flushUsageWritesForTests();
    assert.equal(runtimeUsageSnapshot().records, beforeRecords + 1);
    const defaultTarget = usageLogPath();
    assert.equal(await fs.access(defaultTarget).then(() => true, () => false), false);
  } finally {
    if (prevPath === undefined) delete process.env.CCDX_USAGE_PATH; else process.env.CCDX_USAGE_PATH = prevPath;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevXdg;
    if (prevDisable === undefined) delete process.env.CCDX_DISABLE_USAGE; else process.env.CCDX_DISABLE_USAGE = prevDisable;
  }
});

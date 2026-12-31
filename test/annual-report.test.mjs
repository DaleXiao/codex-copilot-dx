import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createAdapterHandler } from "../src/adapter.mjs";
import { annualReportCopy, ANNUAL_REPORT_API, createAnnualReport } from "../src/annual-report.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

async function profile(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "ccdx-annual-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "usage.jsonl");
  const env = { CCDX_USAGE_PATH: file, XDG_CONFIG_HOME: path.join(home, "config") };
  return { home, env, file };
}

function fixture() {
  const months = Array.from({ length: 12 }, () => ({ records: 0, tokens: 0 }));
  months[10] = { records: 3, tokens: 90 };
  return { year: 2026, first: "2026-11-08", last: "2026-11-10", records: 3, days: 2, tokens: 90, months,
    hours: Array.from({ length: 24 }, (_, i) => i === 14 ? 3 : 0), period: 2, share: 100, models: [{ name: "fixture", count: 3 }],
    timeZone: "UTC", partial: false };
}

const input = { action: "generate", name: "Local display name", language: "zh" };
const generatedCopy = { summary: "你的记录集中在下午。", encouragement: "给自己留几个轻松的下午。" };
const result = () => Response.json({ output: [{ content: [{ type: "output_text", text: JSON.stringify(generatedCopy) }] }] });

test("one annual reservation covers concurrent services, restart, reopening and report deletion", async t => {
  const options = await profile(t);
  let now = Date.parse("2026-12-31T12:00Z");
  const claimed = Promise.withResolvers(), release = Promise.withResolvers();
  let calls = 0;
  Object.assign(options, {
    now: () => now,
    summarize: async () => fixture(),
    defaultModel: () => ({ model: "selected-model", protocol: "openai-responses", client: {
      async responses(body, settings) {
        calls++;
        settings.onUpstreamStart();
        assert.equal(settings.retryOptions.retries, 0);
        assert.equal(body.model, "selected-model");
        assert.equal(body.store, false);
        assert.doesNotMatch(body.input, /Local display name|fixture/);
        claimed.resolve();
        await release.promise;
        return result();
      },
    } }),
  });
  const first = createAnnualReport(options);
  assert.equal((await first.read()).status, "new");
  await first.action({ action: "dismiss" });
  assert.equal((await createAnnualReport(options).read()).seen, true);
  const started = first.action(input);
  try {
    await claimed.promise;
    const second = createAnnualReport(options);
    assert.deepEqual(await second.action({ ...input, name: "Another name" }), { seen: true, status: "generating" });
    assert.equal((await second.read()).status, "generating");
    assert.equal(calls, 1);
  } finally { release.resolve(); }
  const ready = await started;
  assert.deepEqual(ready.report.copy, generatedCopy);
  assert.equal(ready.report.name, input.name);
  const restarted = createAnnualReport(options);
  assert.deepEqual(await restarted.read(), ready);
  assert.deepEqual(await restarted.action({ ...input, language: "en" }), ready);
  await unlink(path.join(options.env.XDG_CONFIG_HOME, "codex-copilot-dx", "annual-report", "2026.report.json"));
  now += 60_000;
  const afterDeletion = await createAnnualReport(options).action(input);
  assert.equal(afterDeletion.status, "ready");
  assert.equal(afterDeletion.report.copySource, "local");
  assert.equal(calls, 1);
});

test("one-shot transport rejects a second dispatch and stores local copy after model failure", async t => {
  const options = await profile(t);
  let sends = 0;
  const target = { model: "selected", protocol: "openai-chat-completions", client: {
    async chatCompletions(body, settings) {
      assert.equal(body.model, "selected");
      assert.equal(settings.compatibilityRetried, true);
      settings.onUpstreamStart();
      sends++;
      settings.onUpstreamStart();
      sends++;
      return Response.json({ choices: [] });
    },
  } };
  await assert.rejects(annualReportCopy(target, "prompt", AbortSignal.timeout(1000)), /limited to one send/);
  assert.equal(sends, 1);
  const configuration = { ...options, summarize: async () => fixture(), defaultModel: () => target };
  const failed = await createAnnualReport(configuration).action(input);
  assert.equal(failed.report.copySource, "local");
  assert.deepEqual(await createAnnualReport(configuration).action(input), failed);
  assert.equal(sends, 2);
});

test("legacy report wording is refreshed locally without rewriting the report or reserving another call", async t => {
  const options = await profile(t);
  const folder = path.join(options.env.XDG_CONFIG_HOME, "codex-copilot-dx", "annual-report");
  const resultPath = path.join(folder, "2026.report.json");
  const claimPath = path.join(folder, "2026.claim.json");
  const legacy = { ...fixture(), first: "2026-11-11", last: "2026-12-31", days: 51,
    name: input.name, language: input.language, copy: generatedCopy, copySource: "model" };
  const original = JSON.stringify(legacy);
  const reservation = JSON.stringify({ until: 1, report: legacy });
  await mkdir(folder, { recursive: true });
  await writeFile(resultPath, original);
  await writeFile(claimPath, reservation);
  let modelSelections = 0;
  Object.assign(options, {
    summarize() { assert.fail("A saved report must not read the usage log again"); },
    defaultModel() { modelSelections++; },
  });
  const ready = await createAnnualReport(options).read();
  assert.equal(ready.status, "ready");
  assert.match(ready.report.copy.summary, /最后的 51 天.*轮到没做完的事学着等你。$/);
  assert.match(ready.report.copy.encouragement, /待办清单的第一行。$/);
  assert.equal(ready.report.copySource, "local");
  assert.equal(ready.report.name, legacy.name);
  assert.equal(ready.report.tokens, legacy.tokens);
  assert.deepEqual(await createAnnualReport(options).action(input), ready);
  assert.equal(await readFile(resultPath, "utf8"), original);
  await unlink(resultPath);
  assert.deepEqual(await createAnnualReport(options).action(input), ready);
  assert.equal(await readFile(claimPath, "utf8"), reservation);
  await assert.rejects(readFile(resultPath), { code: "ENOENT" });
  assert.equal(modelSelections, 0);
});

test("annual report status uses the default home directory in foreground service configuration", async t => {
  const { home, env } = await profile(t);
  const usageDirectory = path.join(home, ".local", "share", "codex-copilot-dx");
  await mkdir(usageDirectory, { recursive: true });
  await writeFile(path.join(usageDirectory, "usage.jsonl"), "{}\n");
  t.mock.method(os, "homedir", () => home);
  const dashboardEnv = { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME };
  const handler = createAdapterHandler({ env: dashboardEnv, dashboardOptions: {
    env: dashboardEnv, annualReportModel() { assert.fail("Reading status must not choose a model"); },
  } });
  t.after(() => handler.cleanup());
  const req = Readable.from([]);
  Object.assign(req, { method: "GET", url: ANNUAL_REPORT_API, headers: { host: "127.0.0.1:2026", "x-ccdx-dashboard": "1" }, socket: { remoteAddress: "127.0.0.1" } });
  const result = await invokeAdapterRequest({}, req, handler);
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.text), { seen: false, status: "new", available: true });
});

test("adapter report route requires the loopback dashboard and sends aggregates only on explicit POST", async t => {
  const { home, env, file } = await profile(t);
  const rows = [
    { ts: "2026-06-11T13:00:00Z", model: "sample", purpose: "conversation", usage: { total_tokens: 60 }, prompt: "private raw prompt" },
    { ts: "2026-06-11T11:00:00Z", model: "sample", purpose: "diagnostic", usage: { total_tokens: 100 } },
    { ts: "2025-11-11T13:00:00Z", model: "sample", usage: { total_tokens: 500 } },
  ];
  await writeFile(file, rows.map(row => JSON.stringify(row) + "\n").join(""));
  let sends = 0;
  const server = createAdapterHandler({ dashboardOptions: { home, env, annualReportModel: () => ({
    model: "default-model", protocol: "openai-responses", client: {
      async responses(body, settings) {
        settings.onUpstreamStart();
        sends++;
        assert.equal(body.model, "default-model");
        assert.doesNotMatch(body.input, /Local display name|private raw prompt|sample/);
        assert.match(body.input, /"totalTokens":160/);
        return result();
      },
    },
  }) } });
  t.after(() => server.cleanup());
  const route = (method, body, origin) => {
    const headers = { host: "127.0.0.1:2026", "content-type": "application/json", "x-ccdx-dashboard": "1" };
    if (origin) headers.origin = origin;
    const req = Readable.from([JSON.stringify(body ?? {})]);
    Object.assign(req, { method, url: ANNUAL_REPORT_API, headers, socket: { remoteAddress: "127.0.0.1" } });
    return invokeAdapterRequest({}, req, server);
  };
  assert.deepEqual(JSON.parse((await route("GET")).text), { seen: false, status: "new", available: true });
  assert.equal((await route("POST", input, "http://example.test")).status, 403);
  assert.equal((await route("POST", { ...input, model: "other" }, "http://127.0.0.1:2026")).status, 400);
  assert.equal(sends, 0);
  const generated = JSON.parse((await route("POST", input, "http://127.0.0.1:2026")).text);
  assert.equal(generated.report.records, 2);
  assert.equal(generated.report.hours.reduce((count, item) => count + item, 0), 1);
  assert.equal(generated.report.copySource, "model");
  assert.deepEqual(JSON.parse((await route("GET")).text), generated);
  assert.deepEqual(JSON.parse((await route("POST", input, "http://127.0.0.1:2026")).text), generated);
  assert.equal(sends, 1);
  for (const [url, pattern] of [["/", /annual-report-settings/], ["/report2026", /report-generate/]]) {
    const req = Readable.from([]);
    Object.assign(req, { method: "GET", url, headers: { host: "127.0.0.1:2026" }, socket: { remoteAddress: "127.0.0.1" } });
    const asset = await invokeAdapterRequest({}, req, server);
    assert.equal(asset.status, 200);
    assert.match(asset.text, pattern);
    assert.equal(asset.headers["Cache-Control"], "no-store");
  }
  assert.equal(sends, 1);
});

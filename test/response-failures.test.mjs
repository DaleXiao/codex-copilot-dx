import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFailureHistory } from "../src/failure-history.mjs";
import {
  createResponseFailureDiagnostics,
  formatResponseFailureLog,
  responseFailureDetails,
  buildHttpFailureDetails,
  upstreamErrorEvidence,
  requestOptionsEvidence,
  createHttpFailureDiagnostics,
} from "../src/response-failures.mjs";

test("hourly inference failure evidence survives restart without storing messages or count-token failures", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-failure-history-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, "history.json");
  let at = Date.parse("2026-11-20T01:00:00Z");
  const create = () => createFailureHistory({ file, now: () => at });
  const history = create(), d = createHttpFailureDiagnostics({ history });
  for (let i = 0; i < 25; i++) d.record({ application: "gemini_app", route: "antigravity", model: "gemini-4-carbon",
    http_status: 504, upstream_attempts: 1, code: "upstream_timeout", attempt_timings: [{ body_sent_ms: 10, headers_ms: null }],
    message: "private diagnostic value" });
  d.record({ application: "claude_app", route: "messages_count_tokens", http_status: 404, upstream_attempts: 0 });
  await history.flush();
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /private diagnostic value|messages_count_tokens/);
  const readback = create().snapshot();
  assert.equal(readback.total, 25);
  assert.equal(readback.groups[0].phase, "headers");
  assert.equal(readback.groups[0].count, 25);
  at += 24 * 3600000;
  assert.equal(create().snapshot().total, 0);
});

test("a local response-header timeout describes the missing upstream response", () => {
  const error = buildHttpFailureDetails({ route: "antigravity", statusCode: 504, code: "upstream_timeout",
    origin: "transport", upstream_attempts: 1, attempt_timings: [{ headers_ms: null, body_sent_ms: 22 }] });
  assert.match(error.message, /waiting for the model source/);
  assert.doesNotMatch(error.message, /preserved/);
});

test("only known local GET/HEAD discovery replies are separated from failures", () => {
  const d = createHttpFailureDiagnostics();
  for (const [method, target, statusCode] of [["GET", "/mcp/image", 405], ["HEAD", "/.well-known/oauth-protected-resource", 404]]) {
    d.record(buildHttpFailureDetails({ method, target, statusCode, route: target === "/mcp/image" ? "image_mcp" : "not_found", upstream_attempts: 0 }));
  }
  let state = d.snapshot();assert.equal(state.discovery_total, 2);assert.equal(state.total, 2);
  assert.equal(state.actionable_recent.length, 0);assert.equal(state.protocol_recent.length, 0);assert.equal(state.route_recent.length, 0);
  for (const [method, target, statusCode, route] of [["POST", "/mcp/image", 405, "image_mcp"], ["GET", "/mcp/image", 403, "image_mcp"],
    ["GET", "/unknown", 404, "not_found"], ["POST", "/v1/responses", 401, "responses"]]) {
    d.record(buildHttpFailureDetails({ method, target, statusCode, route, upstream_attempts: 0 }));
  }
  state = d.snapshot();assert.equal(state.discovery_total, 2);assert.equal(state.total, 6);
  assert.equal(state.protocol_recent.length, 1);assert.equal(state.route_recent.length, 1);
  assert.ok(state.actionable_recent.some(row => row.http_status === 403));assert.ok(state.actionable_recent.some(row => row.http_status === 401));
});

test("only status-compatible sanitized source codes reach local diagnostics", () => {
  const text = JSON.stringify({ error: { code: "ccdx_api_http_429", upstream_code: "credit_balance_exhausted", message: "safe" } });
  const accepted = upstreamErrorEvidence(text, { status: 429 });
  assert.equal(accepted.upstream_code, "credit_balance_exhausted");
  const record = buildHttpFailureDetails({ statusCode: 429, route: "responses", ...accepted });
  assert.equal(record.upstream_code, "credit_balance_exhausted");
  assert.equal(upstreamErrorEvidence(text, { status: 502 }).upstream_code, undefined);
  assert.equal(buildHttpFailureDetails({ statusCode: 502, route: "responses", ...accepted }).upstream_code, undefined);
  assert.equal(upstreamErrorEvidence(JSON.stringify({ error: { code: "insufficient_quota" } }), { status: 429 }).upstream_code, "insufficient_quota");
});

test("HTTP evidence is bounded technical metadata; arbitrary prose requires explicit opt-in", () => {
  const body = JSON.stringify({ error: { code: "unsupported_value", type: "invalid_request_error", param: "reasoning.effort", message: 'Rejected. prompt="private prompt" Bearer secret-token' } });
  assert.deepEqual(upstreamErrorEvidence(body), { error_body: "structured", code: "unsupported_value", error_type: "invalid_request_error", parameter: "reasoning.effort" });
  assert.doesNotMatch(JSON.stringify(upstreamErrorEvidence(body, { includeMessage: true })), /private prompt|secret-token/);
  assert.deepEqual(upstreamErrorEvidence("  "), { error_body: "empty" });
  assert.deepEqual(upstreamErrorEvidence("private html response"), { error_body: "unstructured" });
  assert.doesNotMatch(JSON.stringify(upstreamErrorEvidence('error: prompt="private html response"', { includeMessage: true })), /private html response/);
  for (const param of ['prompt=secret', 'input[0].content[1].text value', 'cookie', 'x'.repeat(300)]) {
    assert.equal(upstreamErrorEvidence(JSON.stringify({ error: { param } })).parameter, undefined);
  }
  const options = requestOptionsEvidence({ reasoning: { effort: "low", summary: "private" }, text: { format: { type: "json_schema", schema: { private: "secret" } } }, input: ["private prompt"], tools: [{ name: "secret" }], max_output_tokens: 128 });
  assert.deepEqual(options, { reasoning_effort: "low", output_format: "json_schema", max_output_tokens: 128, tools: 1, input_items: 1 });
  assert.doesNotMatch(JSON.stringify(options), /private|secret/);
});

test("inference errors survive route and MCP method noise without unbounded retention", () => {
  const diagnostics = createHttpFailureDiagnostics({ maxEntries: 2 });
  diagnostics.record({ route: "responses", http_status: 400, code: "invalid_parameter" });
  for (let i = 0; i < 30; i++) {
    diagnostics.record({ route: "not_found", http_status: 404 });
    diagnostics.record({ route: "image_mcp", http_status: 405 });
  }
  const result = diagnostics.snapshot();
  assert.equal(result.total, 61); assert.equal(result.recent.length, 2);
  assert.equal(result.actionable_recent[0].code, "invalid_parameter");
  assert.equal(result.protocol_recent.length, 8);
  assert.deepEqual(result.by_category, { inference: 1, capability: 0, protocol: 30, route: 30, other: 0 });
  result.actionable_recent[0].code = "changed";
  assert.equal(diagnostics.snapshot().actionable_recent[0].code, "invalid_parameter");
});

test("Antigravity generation timeouts retain app attribution and count as inference failures", () => {
  const diagnostics = createHttpFailureDiagnostics();
  diagnostics.record(buildHttpFailureDetails({ route: "antigravity", application: "gemini_app", statusCode: 504,
    code: "upstream_timeout", origin: "transport", model: "gemini-4-carbon", upstream_attempts: 1 }));
  const { by_category, actionable_recent } = diagnostics.snapshot();
  assert.equal(by_category.inference, 1);
  assert.equal(by_category.other, 0);
  assert.equal(actionable_recent[0].application, "gemini_app");
  assert.equal(actionable_recent[0].code, "upstream_timeout");
});

test("response failure diagnostics retain a bounded, redacted runtime history", () => {
  const diagnostics = createResponseFailureDiagnostics({ maxEntries: 2, now: () => "2026-09-14T00:00:00.000Z" });
  const details = responseFailureDetails({
    type: "response.failed",
    response: {
      id: "resp_failure",
      model: "gpt-5.6-sol",
      error: {
        code: "invalid_request_body",
        message: `Encrypted content ${"A".repeat(120)} could not be decrypted.\nRetry.`,
      },
    },
  }, "response.failed", {
    headers: new Headers({ "X-Request-Id": "request-123" }),
    retried: true,
    retryPolicy: "encrypted-replay-rejected",
  });

  diagnostics.record(details);
  diagnostics.record({ ...details, code: "second" });
  diagnostics.record({ ...details, code: "third", retried: false });
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.total, 3);
  assert.equal(snapshot.retried, 2);
  assert.deepEqual(snapshot.recent.map(({ code }) => code), ["second", "third"]);
  assert.doesNotMatch(details.message, /A{24}|\n/);
  assert.match(details.message, /\[redacted\]/);
  assert.equal(details.upstream_request_id, "request-123");
  assert.match(formatResponseFailureLog(details), /retry=encrypted-replay-rejected/);
});

test("HTTP diagnostics retain status and safe codes but no original error body", () => {
  for (const code of ["quota_exceeded", "prompt=private input", undefined, { toString: "hostile code" }]) {
    const details = buildHttpFailureDetails({ statusCode: 429, route: "responses", requestId: "local-id", model: "gpt-6.1-sol",
      code, origin: "upstream_http", headers: new Headers({ "x-request-id": "upstream-id" }) });
    assert.equal(details.http_status, 429);assert.equal(details.route, "responses");assert.equal(details.request_id, "local-id");
    assert.equal(details.upstream_request_id, "upstream-id");assert.equal(details.origin, "upstream_http");
    assert.equal(details.code, code === "quota_exceeded" ? code : "http_429");
    assert.doesNotMatch(JSON.stringify(details), /private input/);
  }
});
test("privacy failures and explicit client tool errors retain their own diagnostic meaning", () => {
  const failure = buildHttpFailureDetails({ statusCode: 503, route: "messages", requestId: "fixture", model: "fixture",
    code: "ccdx_privacy_stream_invalid", origin: "privacy" });
  assert.equal(failure.origin, "privacy");assert.match(failure.message, /Local privacy processing/);
  assert.doesNotMatch(failure.message, /original response was preserved|Nothing was sent/);
  const body = { input: [{ type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "one" }, { type: "custom", name: "two" }] }] }],
    messages: [{ role: "user", content: [{ type: "tool_result", is_error: true, content: "private text" }, { type: "tool_result", is_error: false }] }] };
  assert.deepEqual(requestOptionsEvidence(body), { tools: 2, client_tool_errors_received: 1, input_items: 1 });
  assert.doesNotMatch(JSON.stringify(requestOptionsEvidence(body)), /private text/);
});

test("failure diagnostics redact short credential forms and labelled upstream input echoes", () => {
  for (const message of [
    'Bearer fixture-private-token', 'api_key="fixture-private-key"',
    `ghp_${'A'.repeat(36)}`, 'prompt="fixture-private-prompt"', 'input=fixture-private-input',
  ]) {
    const details = responseFailureDetails({ type: "response.failed", response: {
      id: "resp_fixture", error: { code: "invalid_request", message },
    } });
    assert.match(details.message, /redacted/);
    assert.doesNotMatch(JSON.stringify(details), /fixture-private|ghp_A/);
    assert.equal(details.code, "invalid_request");
    assert.equal(details.response_id, "resp_fixture");
  }
});

test('count endpoint absence is a separate capability notice while access and server failures stay actionable',()=>{
 const d=createHttpFailureDiagnostics();
 for(const status of [404,405,401,403,429,503])d.record(buildHttpFailureDetails({statusCode:status,route:'messages_count_tokens',model:'example-model',origin:'upstream_http'}));
 const s=d.snapshot();assert.equal(s.by_category.inference,0);assert.equal(s.by_category.capability,6);assert.equal(s.capability_recent.length,6);
 assert.deepEqual(s.actionable_recent.map(x=>x.http_status),[401,403,429,503]);
});

test("HTTP failure details retain allowlisted reconnect request IDs and omit unsafe values", () => {
  const valid = buildHttpFailureDetails({ statusCode: 504, route: "antigravity", requestId: "retry-1",
    model: "gemini-4-carbon", code: "ccdx_antigravity_continuation_reply_not_delivered", origin: "transport",
    reconnect_request_id: "3d11d67c-61b2-4d5f-a7af-337e2529d910" });
  assert.equal(valid.reconnect_request_id, "3d11d67c-61b2-4d5f-a7af-337e2529d910");
  for (const unsafe of ["prompt=secret", "bad space", "x".repeat(81), 123, null]) {
    const details = buildHttpFailureDetails({ statusCode: 504, route: "antigravity", requestId: "retry-2",
      model: "gemini-4-carbon", code: "ccdx_antigravity_continuation_reply_not_delivered", origin: "transport",
      reconnect_request_id: unsafe });
    assert.equal(details.reconnect_request_id, undefined);
  }
});

test("model catalog availability failures use explicit local messages distinct from per-model selection reasons", () => {
  const unavailable = buildHttpFailureDetails({
    statusCode: 503, route: "models", target: "/v1/models",
    code: "ccdx_model_catalog_unavailable", origin: "local_transport", upstream_attempts: 1,
  });
  assert.equal(unavailable.code, "ccdx_model_catalog_unavailable");
  assert.equal(unavailable.target, "/v1/models");
  assert.equal(unavailable.message, "The model catalog is temporarily unavailable.");

  const empty = buildHttpFailureDetails({
    statusCode: 502, route: "models", target: "/v1/models",
    code: "ccdx_model_catalog_empty", origin: "local_transport", upstream_attempts: 1,
  });
  assert.equal(empty.code, "ccdx_model_catalog_empty");
  assert.equal(empty.message, "The model source returned no valid models.");

  const singleModel = buildHttpFailureDetails({
    statusCode: 400, route: "responses", target: "/v1/responses",
    code: "ccdx_api_model_unavailable", reason: "ccdx_model_catalog_unavailable",
    origin: "client_validation", upstream_attempts: 0,
  });
  assert.equal(singleModel.message, "The selected model is not currently available in its source catalog.");
});

test("failure history requeues pending writes after a transient I/O error and bounds flush on permanently unwritable paths", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-failure-retry-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const blockingPath = path.join(dir, "blocker");
  await fs.writeFile(blockingPath, "occupied");
  const file = path.join(blockingPath, "history.json");
  let at = Date.parse("2026-11-20T05:00:00Z");
  const history = createFailureHistory({ file, now: () => at });

  // 1. Write fails while parent is a regular file; flush() must resolve promptly without spinning and keep batch queued.
  history.record({
    application: "claude_app",
    model: "mai-code-2.1",
    origin: "upstream_event",
    http_status: 200,
    upstream_attempts: 1,
  });
  await history.flush();
  assert.equal(history.snapshot().total, 1);

  // 2. Once the path becomes writable again, a subsequent flush persists the requeued batch without data loss.
  await fs.rm(blockingPath, { force: true });
  await fs.mkdir(blockingPath, { recursive: true });
  await history.flush();
  const reloaded = createFailureHistory({ file, now: () => at }).snapshot();
  assert.equal(reloaded.total, 1);
  assert.equal(reloaded.groups[0].application, "claude_app");
  assert.equal(reloaded.groups[0].phase, "stream");
});

test("failure history never double-counts and requires confirmed directory sync durability", async t => {
  const { atomicWriteFile } = await import("../src/atomic-file.mjs");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-failure-idempotent-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  let at = Date.parse("2026-11-20T06:00:00Z");
  const event = { application: "claude_app", model: "mai-code-2.1", origin: "upstream_event", http_status: 200, upstream_attempts: 1 };

  // Case 1a: persistent post-rename directory sync EIO via syncDirectory option retries within budget and reports false.
  const filePersistentSync = path.join(dir, "persistent-sync-history.json");
  let syncAttempts = 0;
  let allowSync = false;
  const hPersistent = createFailureHistory({
    file: filePersistentSync,
    now: () => at,
    syncDirectory: async () => {
      syncAttempts++;
      if (!allowSync) {
        const error = new Error("simulated persistent post-rename dir sync EIO");
        error.code = "EIO";
        throw error;
      }
    },
  });
  hPersistent.record(event);
  assert.equal(await hPersistent.flush(), false);
  assert.equal(syncAttempts, 2);
  assert.equal(createFailureHistory({ file: filePersistentSync, now: () => at }).snapshot().total, 1);
  // Once directory sync recovers, durability is confirmed without double-counting.
  allowSync = true;
  assert.equal(await hPersistent.flush(), true);
  assert.equal(syncAttempts, 3);
  assert.equal(createFailureHistory({ file: filePersistentSync, now: () => at }).snapshot().total, 1);

  // Case 1b: persistent post-rename directory sync EIO injected through custom writeFile also reports false.
  const filePersistentCustomWrite = path.join(dir, "persistent-custom-write-history.json");
  let customWriteCalls = 0;
  let failCustomSync = true;
  const hCustomPersistent = createFailureHistory({
    file: filePersistentCustomWrite,
    now: () => at,
    writeFile: (target, data, opts) => {
      customWriteCalls++;
      return atomicWriteFile(target, data, {
        ...opts,
        syncDirectory: async () => {
          if (failCustomSync) {
            const error = new Error("simulated persistent custom writeFile dir sync EIO");
            error.code = "EIO";
            throw error;
          }
        },
      });
    },
  });
  hCustomPersistent.record(event);
  assert.equal(await hCustomPersistent.flush(), false);
  assert.equal(customWriteCalls, 2);
  assert.equal(createFailureHistory({ file: filePersistentCustomWrite, now: () => at }).snapshot().total, 1);
  failCustomSync = false;
  assert.equal(await hCustomPersistent.flush(), true);
  assert.equal(createFailureHistory({ file: filePersistentCustomWrite, now: () => at }).snapshot().total, 1);

  // Case 1c: transient post-rename directory sync EIO recovers on retry and reports true without double-counting.
  const fileTransient = path.join(dir, "transient-sync-history.json");
  let failSyncOnce = true;
  const hTransient = createFailureHistory({
    file: fileTransient,
    now: () => at,
    syncDirectory: async () => {
      if (failSyncOnce) {
        failSyncOnce = false;
        const error = new Error("simulated transient post-rename dir sync EIO");
        error.code = "EIO";
        throw error;
      }
    },
  });
  hTransient.record(event);
  assert.equal(await hTransient.flush(), true);
  assert.equal(createFailureHistory({ file: fileTransient, now: () => at }).snapshot().total, 1);
  hTransient.record(event);
  assert.equal(await hTransient.flush(), true);
  assert.equal(createFailureHistory({ file: fileTransient, now: () => at }).snapshot().total, 2);

  // Case 2: unmarked post-rename EIO followed by 64 more failed attempted flushes while history file is
  // temporarily unavailable recovers exact count (65, never 66) once the original history file is restored.
  const fileBacklog = path.join(dir, "backlog-dedup-history.json");
  const fileBacklogBackup = path.join(dir, "backlog-dedup-history.json.bak");
  let mode = "commit_then_throw_unmarked";
  let committedFirst = false;
  const hBacklog = createFailureHistory({
    file: fileBacklog,
    now: () => at,
    writeFile: async (target, data, opts) => {
      if (mode === "commit_then_throw_unmarked") {
        mode = "fail";
        await atomicWriteFile(target, data, opts);
        committedFirst = true;
        const error = new Error("simulated unmarked post-rename EIO");
        error.code = "EIO";
        throw error;
      }
      if (mode === "fail") {
        const error = new Error("simulated unavailable disk EIO");
        error.code = "EIO";
        throw error;
      }
      await atomicWriteFile(target, data, opts);
    },
  });
  hBacklog.record(event);
  // First write commits batch 1 to disk then throws unmarked EIO; retry fails because mode switched to "fail".
  assert.equal(await hBacklog.flush(), false);
  assert.equal(committedFirst, true);
  assert.equal(createFailureHistory({ file: fileBacklog, now: () => at }).snapshot().total, 1);
  // Make original committed history file temporarily unavailable while 64 more failures arrive as separate attempts.
  await fs.rename(fileBacklog, fileBacklogBackup);
  for (let i = 0; i < 64; i++) {
    at += 1000;
    hBacklog.record(event);
    assert.equal(await hBacklog.flush(), false);
  }
  // Restore original committed history file and allow writes again.
  await fs.rename(fileBacklogBackup, fileBacklog);
  mode = "allow";
  assert.equal(await hBacklog.flush(), true);
  assert.equal(hBacklog.snapshot().total, 65);
  assert.equal(createFailureHistory({ file: fileBacklog, now: () => at }).snapshot().total, 65);

  // Case 3: independent writers sharing one history file accumulate without double-counting each other.
  const fileShared = path.join(dir, "shared-writers-history.json");
  const writerA = createFailureHistory({ file: fileShared, now: () => at });
  const writerB = createFailureHistory({ file: fileShared, now: () => at });
  writerA.record(event);
  assert.equal(await writerA.flush(), true);
  writerB.record(event);
  writerB.record(event);
  assert.equal(await writerB.flush(), true);
  writerA.record(event);
  assert.equal(await writerA.flush(), true);
  assert.equal(createFailureHistory({ file: fileShared, now: () => at }).snapshot().total, 4);

  // Case 4: long-running writer resuming after >32 short-lived writers evict its disk receipt never replays confirmed counts.
  const fileEviction = path.join(dir, "evicted-writer-receipt-history.json");
  let evictionClock = Date.parse("2026-11-20T06:00:00Z");
  const longLived = createFailureHistory({ file: fileEviction, now: () => evictionClock });
  longLived.record(event);
  assert.equal(await longLived.flush(), true);
  for (let i = 0; i < 32; i++) {
    evictionClock += 1000;
    const shortLived = createFailureHistory({ file: fileEviction, now: () => evictionClock });
    shortLived.record(event);
    assert.equal(await shortLived.flush(), true);
  }
  assert.equal(createFailureHistory({ file: fileEviction, now: () => evictionClock }).snapshot().total, 33);
  evictionClock += 1000;
  longLived.record(event);
  assert.equal(await longLived.flush(), true);
  assert.equal(createFailureHistory({ file: fileEviction, now: () => evictionClock }).snapshot().total, 34);
  // Recording a different model/group after another full receipt eviction also avoids replaying earlier confirmed groups.
  for (let i = 0; i < 32; i++) {
    evictionClock += 1000;
    const shortLived = createFailureHistory({ file: fileEviction, now: () => evictionClock });
    shortLived.record(event);
    assert.equal(await shortLived.flush(), true);
  }
  evictionClock += 1000;
  longLived.record({ ...event, model: "gpt-5.6-sol" });
  assert.equal(await longLived.flush(), true);
  assert.equal(createFailureHistory({ file: fileEviction, now: () => evictionClock }).snapshot().total, 67);

  // Case 5: post-rename dir sync EIO (error.committed === true) followed by 32 other writers evicting the receipt
  // still preserves the confirmed baseline and never replays the committed count on retry.
  const fileCommittedEviction = path.join(dir, "committed-evicted-receipt-history.json");
  let committedClock = Date.parse("2026-11-20T06:00:00Z");
  let allowCommittedSync = false;
  const longLivedSync = createFailureHistory({
    file: fileCommittedEviction,
    now: () => committedClock,
    syncDirectory: async () => {
      if (!allowCommittedSync) {
        const error = new Error("simulated post-rename dir sync EIO before eviction");
        error.code = "EIO";
        throw error;
      }
    },
  });
  longLivedSync.record(event);
  assert.equal(await longLivedSync.flush(), false);
  for (let i = 0; i < 32; i++) {
    committedClock += 1000;
    const shortLived = createFailureHistory({ file: fileCommittedEviction, now: () => committedClock });
    shortLived.record(event);
    assert.equal(await shortLived.flush(), true);
  }
  assert.equal(createFailureHistory({ file: fileCommittedEviction, now: () => committedClock }).snapshot().total, 33);
  allowCommittedSync = true;
  committedClock += 1000;
  longLivedSync.record(event);
  assert.equal(await longLivedSync.flush(), true);
  assert.equal(createFailureHistory({ file: fileCommittedEviction, now: () => committedClock }).snapshot().total, 34);

  // Case 6: unmarked post-rename EIO while committed file is hidden (preventing immediate read-back), followed by
  // restoring the file and 32 other writers evicting writer A's receipt, must not double-count on A's next flush.
  const fileUnmarkedEviction = path.join(dir, "unmarked-evicted-receipt-history.json");
  const fileUnmarkedHidden = path.join(dir, "unmarked-evicted-receipt-history.json.hidden");
  let unmarkedClock = Date.parse("2026-11-20T06:00:00Z");
  let unmarkedMode = "commit_hide_and_throw";
  let writerAId = null;
  const writerUnmarked = createFailureHistory({
    file: fileUnmarkedEviction,
    now: () => unmarkedClock,
    writeFile: async (target, data, opts) => {
      if (unmarkedMode === "commit_hide_and_throw") {
        unmarkedMode = "fail_before_write";
        await atomicWriteFile(target, data, opts);
        writerAId = JSON.parse(data).writers[0].id;
        await fs.rename(target, fileUnmarkedHidden);
        const error = new Error("simulated unmarked post-rename EIO with hidden file");
        error.code = "EIO";
        throw error;
      }
      if (unmarkedMode === "fail_before_write") {
        const error = new Error("simulated pre-write retry failure");
        error.code = "EIO";
        throw error;
      }
      await atomicWriteFile(target, data, opts);
    },
  });
  writerUnmarked.record(event);
  assert.equal(await writerUnmarked.flush(), false);
  assert.ok(writerAId);
  await fs.rename(fileUnmarkedHidden, fileUnmarkedEviction);
  for (let i = 0; i < 32; i++) {
    unmarkedClock += 1000;
    const shortLived = createFailureHistory({ file: fileUnmarkedEviction, now: () => unmarkedClock });
    shortLived.record(event);
    assert.equal(await shortLived.flush(), true);
  }
  const beforeResume = JSON.parse(await fs.readFile(fileUnmarkedEviction, "utf8"));
  assert.equal(beforeResume.writers.length, 32);
  assert.equal(beforeResume.writers.some(entry => entry.id === writerAId), false);
  assert.equal(createFailureHistory({ file: fileUnmarkedEviction, now: () => unmarkedClock }).snapshot().total, 33);
  unmarkedMode = "allow";
  unmarkedClock += 1000;
  assert.equal(await writerUnmarked.flush(), true);
  assert.equal(createFailureHistory({ file: fileUnmarkedEviction, now: () => unmarkedClock }).snapshot().total, 33);
  // A subsequent new event recorded by writer A still persists cleanly (33 -> 34).
  unmarkedClock += 1000;
  writerUnmarked.record(event);
  assert.equal(await writerUnmarked.flush(), true);
  assert.equal(createFailureHistory({ file: fileUnmarkedEviction, now: () => unmarkedClock }).snapshot().total, 34);

  // Case 7: explicit pre-rename failure (error.committed === false) followed by 32 other writers causing eviction
  // still persists the genuinely uncommitted count once writes succeed.
  const filePreRenameEviction = path.join(dir, "pre-rename-evicted-history.json");
  let preRenameClock = Date.parse("2026-11-20T06:00:00Z");
  let failPreRename = true;
  const writerPreRename = createFailureHistory({
    file: filePreRenameEviction,
    now: () => preRenameClock,
    writeFile: async (target, data, opts) => {
      if (failPreRename) {
        const error = new Error("simulated pre-rename EACCES");
        error.code = "EACCES";
        error.committed = false;
        throw error;
      }
      await atomicWriteFile(target, data, opts);
    },
  });
  writerPreRename.record(event);
  assert.equal(await writerPreRename.flush(), false);
  for (let i = 0; i < 33; i++) {
    preRenameClock += 1000;
    const shortLived = createFailureHistory({ file: filePreRenameEviction, now: () => preRenameClock });
    shortLived.record(event);
    assert.equal(await shortLived.flush(), true);
  }
  assert.equal(createFailureHistory({ file: filePreRenameEviction, now: () => preRenameClock }).snapshot().total, 33);
  failPreRename = false;
  preRenameClock += 1000;
  assert.equal(await writerPreRename.flush(), true);
  assert.equal(createFailureHistory({ file: filePreRenameEviction, now: () => preRenameClock }).snapshot().total, 34);
});

test("failure history flush reports false when lock contention exceeds retry budget and true once persisted", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-failure-lock-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, "history.json");
  const lockPath = file + ".lock";
  let at = Date.parse("2026-11-20T07:00:00Z");
  await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, owner: "held-by-test", created_at: new Date().toISOString() }));
  const history = createFailureHistory({ file, now: () => at, lockTimeoutMs: 40 });
  history.record({ application: "claude_app", model: "mai-code-2.1", origin: "upstream_event", http_status: 200, upstream_attempts: 1 });
  assert.equal(await history.flush({ lockTimeoutMs: 40 }), false);
  await fs.rm(lockPath, { force: true });
  assert.equal(await history.flush({ lockTimeoutMs: 200 }), true);
  assert.equal(createFailureHistory({ file, now: () => at }).snapshot().total, 1);
});

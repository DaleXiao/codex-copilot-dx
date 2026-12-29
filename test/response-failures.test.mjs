import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createClaudeGatewayHandler } from "../src/claude-gateway.mjs";
import { createFailureHistory } from "../src/failure-history.mjs";
import { createRequestAdmission, REQUEST_ADMISSION_ERROR_CODES } from "../src/request-admission.mjs";
import { runWithRequestContext } from "../src/request-context.mjs";
import { classifyUpstreamError } from "../src/safe-upstream-error.mjs";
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

test("failure history preserves specialized quota reason codes from upstream 429 responses", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-failure-quota-codes-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, "history.json");
  let at = Date.parse("2026-11-20T05:00:00Z");
  const history = createFailureHistory({ file, now: () => at });
  for (const upstreamCode of ["model_quota_exceeded", "quota_exhausted", "enforced_spend_limit_reached"]) {
    const classified = classifyUpstreamError({ error: { code: upstreamCode, message: "quota reached" } }, 429);
    assert.equal(classified?.code, upstreamCode);
    const details = buildHttpFailureDetails({
      statusCode: 429,
      route: "messages",
      requestId: `req-${upstreamCode}`,
      model: `claude-${upstreamCode}`,
      application: "claude_app",
      code: upstreamCode,
      upstream_code: upstreamCode,
      error_type: "rate_limit_error",
      origin: "upstream_http",
      upstream_attempts: 1,
    });
    assert.equal(details.upstream_code, upstreamCode);
    history.record(details);
    at += 1000;
  }
  await history.flush();
  const snap = history.snapshot();
  const reasons = snap.groups.map(group => group.last?.reason).sort();
  assert.deepEqual(reasons, ["enforced_spend_limit_reached", "model_quota_exceeded", "quota_exhausted"]);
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

  // Case 8: unmarked plain EIO before changing an empty history file, followed by 33 other writers whose first
  // receipt is evicted (newer than A's attempt), must NOT mistake another writer's eviction for A's commit.
  const fileUnmarkedNoCommit = path.join(dir, "unmarked-no-commit-eviction-history.json");
  let noCommitClock = Date.parse("2026-11-20T06:00:00Z");
  let failNoCommit = true;
  const writerNoCommit = createFailureHistory({
    file: fileUnmarkedNoCommit,
    now: () => noCommitClock,
    writeFile: async (target, data, opts) => {
      if (failNoCommit) {
        const error = new Error("simulated plain pre-write EIO");
        error.code = "EIO";
        throw error;
      }
      await atomicWriteFile(target, data, opts);
    },
  });
  writerNoCommit.record(event);
  assert.equal(await writerNoCommit.flush(), false);
  for (let i = 0; i < 33; i++) {
    noCommitClock += 1000;
    const shortLived = createFailureHistory({ file: fileUnmarkedNoCommit, now: () => noCommitClock });
    shortLived.record(event);
    assert.equal(await shortLived.flush(), true);
  }
  const noCommitState = JSON.parse(await fs.readFile(fileUnmarkedNoCommit, "utf8"));
  assert.equal(noCommitState.writers.length, 32);
  assert.equal(noCommitState.evicted_writers.length, 1);
  assert.equal(createFailureHistory({ file: fileUnmarkedNoCommit, now: () => noCommitClock }).snapshot().total, 33);
  failNoCommit = false;
  noCommitClock += 1000;
  assert.equal(await writerNoCommit.flush(), true);
  assert.equal(createFailureHistory({ file: fileUnmarkedNoCommit, now: () => noCommitClock }).snapshot().total, 34);

  // Case 9: same-millisecond frozen clock — writer A commits seq 1, then fails unmarked on seq 2 while file is
  // hidden; restoring the file and evicting A's seq 1 receipt still persists seq 2 (total 34, never drops to 33).
  const fileSameMsSeq = path.join(dir, "same-ms-seq-eviction-history.json");
  const fileSameMsHidden = path.join(dir, "same-ms-seq-eviction-history.json.hidden");
  let sameMsClock = Date.parse("2026-11-20T06:00:00Z");
  let sameMsMode = "allow";
  const writerSameMs = createFailureHistory({
    file: fileSameMsSeq,
    now: () => sameMsClock,
    writeFile: async (target, data, opts) => {
      if (sameMsMode === "fail_unmarked") {
        const error = new Error("simulated plain EIO while hidden");
        error.code = "EIO";
        throw error;
      }
      await atomicWriteFile(target, data, opts);
    },
  });
  writerSameMs.record(event);
  assert.equal(await writerSameMs.flush(), true);
  await fs.rename(fileSameMsSeq, fileSameMsHidden);
  sameMsMode = "fail_unmarked";
  writerSameMs.record(event);
  assert.equal(await writerSameMs.flush(), false);
  await fs.rename(fileSameMsHidden, fileSameMsSeq);
  for (let i = 0; i < 32; i++) {
    sameMsClock += 1000;
    const shortLived = createFailureHistory({ file: fileSameMsSeq, now: () => sameMsClock });
    shortLived.record(event);
    assert.equal(await shortLived.flush(), true);
  }
  assert.equal(createFailureHistory({ file: fileSameMsSeq, now: () => sameMsClock }).snapshot().total, 33);
  sameMsMode = "allow";
  assert.equal(await writerSameMs.flush(), true);
  assert.equal(createFailureHistory({ file: fileSameMsSeq, now: () => sameMsClock }).snapshot().total, 34);

  // Case 10: when bounded evicted_writers overflows past an unmarked uncertain write, flush neither double-counts
  // nor silently reports success (returns false), while an explicitly marked pre-rename error still persists cleanly.
  const overflowBaseClock = Date.parse("2026-11-20T06:00:00Z");
  const buildOverflowFixture = (target, extraRowCount, baseTs) => {
    const hourTs = Math.floor(baseTs / 3600000) * 3600000;
    const makeId = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const evicted = [];
    for (let i = 1; i <= 512; i++) evicted.push([makeId(i), baseTs + i, 1]);
    const active = [];
    for (let i = 513; i <= 544; i++) {
      active.push({ id: makeId(i), at: baseTs + i, seq: 1, rows: [[hourTs, "claude_app", "mai-code-2.1", "stream", 1]] });
    }
    return fs.writeFile(target, JSON.stringify({
      rows: [{
        hour: hourTs,
        application: "claude_app",
        model: "mai-code-2.1",
        phase: "stream",
        count: extraRowCount,
        last: { at: baseTs + 544, status: 200, request_id: null, client_request_id: null },
      }],
      writers: active,
      evicted_writers: evicted,
    }));
  };

  // 10a: unmarked pre-rename EIO + evicted_writers overflow reports unconfirmed (false), never silent true.
  const fileOverflowUnmarked = path.join(dir, "overflow-unmarked-history.json");
  let overflowClockA = overflowBaseClock;
  let failOverflowA = true;
  const writerOverflowA = createFailureHistory({
    file: fileOverflowUnmarked,
    now: () => overflowClockA,
    writeFile: async (target, data, opts) => {
      if (failOverflowA) {
        const error = new Error("simulated plain EIO before overflow");
        error.code = "EIO";
        throw error;
      }
      await atomicWriteFile(target, data, opts);
    },
  });
  writerOverflowA.record(event);
  assert.equal(await writerOverflowA.flush(), false);
  await buildOverflowFixture(fileOverflowUnmarked, 544, overflowBaseClock);
  overflowClockA = overflowBaseClock + 600;
  const triggerOverflowA = createFailureHistory({ file: fileOverflowUnmarked, now: () => overflowClockA });
  triggerOverflowA.record(event);
  assert.equal(await triggerOverflowA.flush(), true);
  const overflowDiskA = JSON.parse(await fs.readFile(fileOverflowUnmarked, "utf8"));
  assert.ok(overflowDiskA.evicted_writers_overflow_at >= overflowBaseClock);
  failOverflowA = false;
  assert.equal(await writerOverflowA.flush(), false);
  assert.equal(createFailureHistory({ file: fileOverflowUnmarked, now: () => overflowClockA }).snapshot().total, 545);

  // 10b: explicitly marked pre-rename error (committed: false) + evicted_writers overflow still persists cleanly.
  const fileOverflowMarked = path.join(dir, "overflow-marked-history.json");
  let overflowClockB = overflowBaseClock;
  let failOverflowB = true;
  const writerOverflowB = createFailureHistory({
    file: fileOverflowMarked,
    now: () => overflowClockB,
    writeFile: async (target, data, opts) => {
      if (failOverflowB) {
        const error = new Error("simulated marked pre-rename EACCES before overflow");
        error.code = "EACCES";
        error.committed = false;
        throw error;
      }
      await atomicWriteFile(target, data, opts);
    },
  });
  writerOverflowB.record(event);
  assert.equal(await writerOverflowB.flush(), false);
  await buildOverflowFixture(fileOverflowMarked, 544, overflowBaseClock);
  overflowClockB = overflowBaseClock + 600;
  const triggerOverflowB = createFailureHistory({ file: fileOverflowMarked, now: () => overflowClockB });
  triggerOverflowB.record(event);
  assert.equal(await triggerOverflowB.flush(), true);
  failOverflowB = false;
  assert.equal(await writerOverflowB.flush(), true);
  assert.equal(createFailureHistory({ file: fileOverflowMarked, now: () => overflowClockB }).snapshot().total, 546);

  // 10c: unmarked post-rename commit with hidden file + evicted_writers overflow never double-counts and returns false.
  const fileOverflowPostRename = path.join(dir, "overflow-post-rename-history.json");
  const fileOverflowPostHidden = path.join(dir, "overflow-post-rename-history.json.hidden");
  let overflowClockC = overflowBaseClock;
  let overflowModeC = "commit_hide_and_throw";
  const writerOverflowC = createFailureHistory({
    file: fileOverflowPostRename,
    now: () => overflowClockC,
    writeFile: async (target, data, opts) => {
      if (overflowModeC === "commit_hide_and_throw") {
        overflowModeC = "fail_before_write";
        await atomicWriteFile(target, data, opts);
        await fs.rename(target, fileOverflowPostHidden);
        const error = new Error("simulated unmarked post-rename EIO before overflow");
        error.code = "EIO";
        throw error;
      }
      if (overflowModeC === "fail_before_write") {
        const error = new Error("simulated pre-write retry EIO");
        error.code = "EIO";
        throw error;
      }
      await atomicWriteFile(target, data, opts);
    },
  });
  writerOverflowC.record(event);
  assert.equal(await writerOverflowC.flush(), false);
  await fs.rm(fileOverflowPostHidden, { force: true });
  await buildOverflowFixture(fileOverflowPostRename, 545, overflowBaseClock);
  overflowClockC = overflowBaseClock + 600;
  const triggerOverflowC = createFailureHistory({ file: fileOverflowPostRename, now: () => overflowClockC });
  triggerOverflowC.record(event);
  assert.equal(await triggerOverflowC.flush(), true);
  overflowModeC = "allow";
  assert.equal(await writerOverflowC.flush(), false);
  assert.equal(createFailureHistory({ file: fileOverflowPostRename, now: () => overflowClockC }).snapshot().total, 546);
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

test("failure history strictly caps total serialized JSON within 512 KiB and preserves unreadable or oversized files", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-failure-byte-cap-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const baseAt = Date.parse("2026-11-21T00:00:00Z");
  const maxBytes = 512 * 1024;
  const makeId = n => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  // 1. Worst-case 24h x 32 long-model rows + heavy active writers + 512 evicted writers must stay <= 512 KiB
  //    and remain readable on subsequent opens/flushes without resetting history.
  const denseFile = path.join(dir, "dense-history.json");
  const longModel = "m".repeat(110);
  const rows = [];
  const writerRows = [];
  for (let h = 0; h < 24; h++) {
    const hourTs = baseAt - (23 - h) * 3600000;
    for (let g = 0; g < 31; g++) {
      const model = `${longModel}-${String(g).padStart(2, "0")}`;
      rows.push({
        hour: hourTs,
        application: "claude_app",
        model,
        phase: "upstream",
        count: 2,
        last: { at: hourTs + 1000, status: 504, request_id: makeId(h * 100 + g + 1), client_request_id: makeId(h * 100 + g + 5000) },
      });
      writerRows.push([hourTs, "claude_app", model, "upstream", 1]);
    }
  }
  const writers = [];
  for (let w = 1; w <= 6; w++) {
    writers.push({ id: makeId(9000 + w), at: baseAt - (10 - w) * 1000, seq: 1, rows: writerRows });
  }
  const evicted = [];
  for (let e = 1; e <= 512; e++) evicted.push([makeId(20000 + e), baseAt - (600 - e) * 1000, 1]);
  // Seed a legacy pre-fix oversized (>512 KiB, <1 MiB) history file to verify recovery & compaction back <= 512 KiB.
  const seeded = JSON.stringify({ rows, writers, evicted_writers: evicted });
  assert.ok(Buffer.byteLength(seeded) > maxBytes, "seeded fixture should exceed legacy 512 KiB read cap");
  await fs.writeFile(denseFile, seeded);

  const expectedInitialTotal = rows.reduce((sum, row) => sum + row.count, 0);
  const reader = createFailureHistory({ file: denseFile, now: () => baseAt });
  assert.equal(reader.snapshot().total, expectedInitialTotal);
  reader.record({ application: "claude_app", model: `${longModel}-00`, origin: "upstream_http", http_status: 504, upstream_attempts: 1 });
  assert.equal(await reader.flush(), true);
  const compactedRaw = await fs.readFile(denseFile, "utf8");
  assert.ok(Buffer.byteLength(compactedRaw) <= maxBytes, `compacted history must be <= 512 KiB, got ${Buffer.byteLength(compactedRaw)}`);
  assert.equal(createFailureHistory({ file: denseFile, now: () => baseAt }).snapshot().total, expectedInitialTotal + 1);

  // 2. A file exceeding even the 1 MiB read cap must NOT be wiped/overwritten on flush.
  const hugeFile = path.join(dir, "huge-history.json");
  const hugeContent = JSON.stringify({ rows: [], padding: "x".repeat(1024 * 1024 + 64) });
  await fs.writeFile(hugeFile, hugeContent);
  const writerOnHuge = createFailureHistory({ file: hugeFile, now: () => baseAt });
  writerOnHuge.record({ application: "claude_app", model: "mai-code-2.1", origin: "upstream_http", http_status: 504, upstream_attempts: 1 });
  assert.equal(await writerOnHuge.flush(), false);
  assert.equal((await fs.stat(hugeFile)).size, Buffer.byteLength(hugeContent));
});

test("failure history persists low-cardinality error reasons, rejects arbitrary upstream strings, stays backward compatible, and fits 512 KiB", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-failure-reasons-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const baseAt = Date.parse("2026-11-22T08:00:00Z");
  const file = path.join(dir, "history.json");
  let at = baseAt;

  // 1. Seed legacy row without last.reason and a tampered row with an unsafe secret-like reason.
  await fs.writeFile(file, JSON.stringify({
    rows: [
      {
        hour: baseAt,
        application: "codex_cli",
        model: "gpt-legacy",
        phase: "upstream",
        count: 1,
        last: { at: baseAt + 1000, status: 502, request_id: null, client_request_id: null },
      },
      {
        hour: baseAt,
        application: "codex_cli",
        model: "gpt-tampered",
        phase: "upstream",
        count: 1,
        last: { at: baseAt + 2000, status: 500, request_id: null, client_request_id: null, reason: "Bearer secret_token_xyz" },
      },
    ],
    writers: [],
  }));

  const history = createFailureHistory({ file, now: () => at });
  const initialGroups = new Map(history.snapshot().groups.map(group => [group.model, group]));
  assert.equal(initialGroups.get("gpt-legacy").last.reason, undefined, "legacy rows without reason remain readable");
  assert.equal(initialGroups.get("gpt-tampered").last.reason, undefined, "unsafe persisted reasons are stripped on load");

  // 2. Record representative transport, timeout, safe upstream, empty-body, spoofed upstream, privacy, admission, and stream failures.
  const cases = [
    { model: "m-econnreset", details: { application: "codex_app", model: "m-econnreset", origin: "transport", code: "ccdx_api_network_unavailable", http_status: 502, upstream_attempts: 1, transport: { code: "ECONNRESET" } }, expected: "transport_econnreset" },
    { model: "m-hdr-timeout", details: { application: "codex_app", model: "m-hdr-timeout", origin: "transport", code: "upstream_timeout", http_status: 504, upstream_attempts: 1, attempt_timings: [{ body_sent_ms: 12, headers_ms: null }], transport: { code: "UND_ERR_HEADERS_TIMEOUT" } }, expected: "transport_und_err_headers_timeout" },
    { model: "m-abort-timeout", details: { application: "codex_app", model: "m-abort-timeout", origin: "transport", code: "upstream_timeout", http_status: 504, upstream_attempts: 1, attempt_timings: [{ body_sent_ms: 12, headers_ms: null }], transport: { code: "unknown" } }, expected: "upstream_timeout" },
    { model: "m-transport-generic", details: { application: "codex_app", model: "m-transport-generic", origin: "transport", code: "ccdx_api_network_unavailable", http_status: 502, upstream_attempts: 1, transport: { code: "unknown" } }, expected: "transport_error" },
    { model: "m-quota", details: { application: "claude_code", model: "m-quota", origin: "upstream_http", http_status: 429, upstream_code: "credit_balance_exhausted", code: "vendor_x", upstream_attempts: 1 }, expected: "credit_balance_exhausted" },
    { model: "m-empty-body", details: { application: "claude_code", model: "m-empty-body", origin: "upstream_http", http_status: 502, error_body: "empty", upstream_attempts: 1 }, expected: "ccdx_upstream_empty_error_body" },
    { model: "m-overloaded-type", details: { application: "claude_code", model: "m-overloaded-type", origin: "upstream_http", http_status: 529, code: "upstream_error", error_type: "overloaded_error", upstream_attempts: 1 }, expected: "overloaded_error" },
    { model: "m-spoofed-local", details: { application: "claude_code", model: "m-spoofed-local", origin: "upstream_http", http_status: 500, code: "ccdx_privacy_busy", upstream_attempts: 1 }, expected: "http_500" },
    { model: "m-arbitrary-secret", details: { application: "claude_code", model: "m-arbitrary-secret", origin: "upstream_http", http_status: 503, code: "req_user_secret_99999", upstream_attempts: 1 }, expected: "http_503" },
    { model: "m-privacy", details: { application: "codex_app", model: "m-privacy", origin: "privacy", http_status: 503, code: "ccdx_privacy_check_timeout", upstream_attempts: 0 }, expected: "ccdx_privacy_check_timeout" },
    { model: "m-admission", details: { application: "claude_app", model: "m-admission", origin: "source_admission", http_status: 503, code: "ccdx_source_queue_full", upstream_attempts: 0 }, expected: "ccdx_source_queue_full" },
    { model: "m-stream-drop", details: { application: "gemini_app", model: "m-stream-drop", origin: "upstream_event", http_status: 200, upstream_attempts: 1, transport: { code: "ERR_STREAM_PREMATURE_CLOSE" } }, expected: "transport_err_stream_premature_close" },
    { model: "m-stream-unknown", details: { application: "gemini_app", model: "m-stream-unknown", origin: "upstream_event", http_status: 200, code: "vendor_custom_987", upstream_attempts: 1 }, expected: "upstream_stream_error" },
  ];
  for (const item of cases) {
    at += 1000;
    history.record(item.details);
  }
  assert.equal(await history.flush(), true);

  const rawText = await fs.readFile(file, "utf8");
  assert.doesNotMatch(rawText, /secret_token_xyz|req_user_secret_99999|vendor_custom_987/);
  const reloaded = new Map(createFailureHistory({ file, now: () => at }).snapshot().groups.map(group => [group.model, group]));
  for (const item of cases) {
    assert.equal(reloaded.get(item.model)?.last?.reason, item.expected, `reason mismatch for ${item.model}`);
  }

  // 3. Worst-case 24h x 31 long-model rows carrying the longest valid reason still compact strictly <= 512 KiB.
  const denseReasonFile = path.join(dir, "dense-reason-history.json");
  const makeId = n => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const longModel = `gpt-5.4-codex.${"preview.".repeat(12)}v`;
  const longestReason = "ccdx_antigravity_continuation_checkpoint_pending_tools";
  const rows = [];
  const writerRows = [];
  for (let h = 0; h < 24; h++) {
    const hourTs = baseAt - (23 - h) * 3600000;
    for (let g = 0; g < 31; g++) {
      const model = `${longModel}-${String(g).padStart(2, "0")}`;
      rows.push({
        hour: hourTs,
        application: "gemini_app",
        model,
        phase: "local",
        count: 3,
        last: { at: hourTs + 1000, status: 409, request_id: makeId(h * 100 + g + 1), client_request_id: makeId(h * 100 + g + 5000), reason: longestReason },
      });
      writerRows.push([hourTs, "gemini_app", model, "local", 1]);
    }
  }
  const writers = Array.from({ length: 5 }, (_, i) => ({ id: makeId(9000 + i), at: baseAt - (10 - i) * 1000, seq: 1, rows: writerRows }));
  const evicted = Array.from({ length: 512 }, (_, i) => [makeId(20000 + i), baseAt - (600 - i) * 1000, 1]);
  await fs.writeFile(denseReasonFile, JSON.stringify({ rows, writers, evicted_writers: evicted }));

  const denseReader = createFailureHistory({ file: denseReasonFile, now: () => baseAt });
  denseReader.record({ application: "gemini_app", model: `${longModel}-00`, origin: "client_validation", code: longestReason, http_status: 409, upstream_attempts: 0 });
  assert.equal(await denseReader.flush(), true);
  const compacted = await fs.readFile(denseReasonFile, "utf8");
  assert.ok(Buffer.byteLength(compacted) <= 512 * 1024, `compacted reason history must be <= 512 KiB, got ${Buffer.byteLength(compacted)}`);
  const verified = createFailureHistory({ file: denseReasonFile, now: () => baseAt }).snapshot();
  assert.equal(verified.groups.find(g => g.model === `${longModel}-00`)?.last?.reason, longestReason);
});

test("failure history preserves real local request/supplemental admission and gateway 503 rejection reasons", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-admission-reasons-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, "history.json");
  let at = Date.parse("2026-11-22T10:00:00Z");
  const history = createFailureHistory({ file, now: () => at });
  const httpErrors = createHttpFailureDiagnostics({ history, now: () => at });

  const recordThroughGatewayPath = (model, error, { route = "messages", origin = "transport" } = {}) => {
    at += 1000;
    httpErrors.record(buildHttpFailureDetails({
      statusCode: error.statusCode,
      route,
      model,
      code: error.code,
      origin,
      upstream_attempts: 0,
      application: "claude_code",
    }));
  };

  // 1. Trigger all 8 real request & supplemental admission rejections using createRequestAdmission.
  const observedCodes = new Set();
  const fullPool = createRequestAdmission({ maxBytes: 1024, maxSupplementalBytes: 1024, maxQueued: 1, waitTimeoutMs: 5000 });
  const holdReq = { headers: { "content-length": "1024" } };
  const releaseActive = await fullPool(holdReq);
  const queuedMain = fullPool(holdReq);
  await assert.rejects(fullPool(holdReq), err => {
    observedCodes.add(err.code);
    recordThroughGatewayPath(`m-${err.code}`, err);
    return err.statusCode === 503 && err.code === "ccdx_request_queue_full";
  });

  const holdDecomp = await releaseActive.acquireDecompression();
  const queuedDecomp = releaseActive.acquireDecompression();
  await assert.rejects(releaseActive.acquireDecompression(), err => {
    observedCodes.add(err.code);
    recordThroughGatewayPath(`m-${err.code}`, err);
    return err.statusCode === 503 && err.code === "ccdx_decompression_queue_full";
  });
  holdDecomp();
  (await queuedDecomp)();

  const holdDecoded = await releaseActive.reserveDecodedBody(1024);
  const queuedDecoded = releaseActive.reserveDecodedBody(1024);
  await assert.rejects(releaseActive.reserveDecodedBody(1024), err => {
    observedCodes.add(err.code);
    recordThroughGatewayPath(`m-${err.code}`, err);
    return err.statusCode === 503 && err.code === "ccdx_decoded_body_queue_full";
  });
  holdDecoded();
  (await queuedDecoded)();

  const holdHistory = await releaseActive.reserveResponseHistory(1024);
  const queuedHistory = releaseActive.reserveResponseHistory(1024);
  await assert.rejects(releaseActive.reserveResponseHistory(1024), err => {
    observedCodes.add(err.code);
    recordThroughGatewayPath(`m-${err.code}`, err, { route: "responses" });
    return err.statusCode === 503 && err.code === "ccdx_response_history_queue_full";
  });
  holdHistory();
  (await queuedHistory)();

  releaseActive();
  (await queuedMain)();

  const timeoutPool = createRequestAdmission({ maxBytes: 1024, maxSupplementalBytes: 1024, maxQueued: 2, waitTimeoutMs: 15 });
  const keepAlive = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(keepAlive));
  const holdTimeout = await timeoutPool(holdReq);
  await assert.rejects(timeoutPool(holdReq), err => {
    observedCodes.add(err.code);
    recordThroughGatewayPath(`m-${err.code}`, err);
    return err.statusCode === 503 && err.code === "ccdx_request_admission_timeout";
  });
  const holdDecompTimeout = await holdTimeout.acquireDecompression();
  await assert.rejects(holdTimeout.acquireDecompression(), err => {
    observedCodes.add(err.code);
    recordThroughGatewayPath(`m-${err.code}`, err);
    return err.statusCode === 503 && err.code === "ccdx_decompression_admission_timeout";
  });
  holdDecompTimeout();
  const holdDecodedTimeout = await holdTimeout.reserveDecodedBody(1024);
  await assert.rejects(holdTimeout.reserveDecodedBody(1024), err => {
    observedCodes.add(err.code);
    recordThroughGatewayPath(`m-${err.code}`, err);
    return err.statusCode === 503 && err.code === "ccdx_decoded_body_admission_timeout";
  });
  holdDecodedTimeout();
  const holdHistoryTimeout = await holdTimeout.reserveResponseHistory(1024);
  await assert.rejects(holdTimeout.reserveResponseHistory(1024), err => {
    observedCodes.add(err.code);
    recordThroughGatewayPath(`m-${err.code}`, err, { route: "responses" });
    return err.statusCode === 503 && err.code === "ccdx_response_history_admission_timeout";
  });
  holdHistoryTimeout();
  holdTimeout();
  clearTimeout(keepAlive);

  assert.deepEqual([...observedCodes].sort(), [...REQUEST_ADMISSION_ERROR_CODES].sort());

  // 2. End-to-end through the real Claude gateway error handler -> onHttpError -> buildHttpFailureDetails -> history.
  const apiKey = "k".repeat(40);
  const gatewayAdmission = createRequestAdmission({ maxBytes: 1024, maxQueued: 1, waitTimeoutMs: 5000 });
  const gwHold = await gatewayAdmission({ headers: { "content-length": "1024" } });
  const gwQueued = gatewayAdmission({ headers: { "content-length": "1024" } });
  const gateway = createClaudeGatewayHandler({
    provider: { id: "m365", models: () => [], client: { messages: async () => { throw new Error("should not call upstream"); } } },
    apiKey,
    acquireRequest: gatewayAdmission,
  });
  let gwEvidence = {};
  let gwStatus = 0;
  let gwBody = "";
  const req = Object.assign(new PassThrough(), {
    method: "POST",
    url: "/v1/messages",
    headers: {
      host: "127.0.0.1:2026",
      "x-api-key": apiKey,
      "content-type": "application/json",
      "content-length": "1024",
      "x-ccdx-client": "claude-code",
    },
    socket: { remoteAddress: "127.0.0.1" },
  });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {},
    writeHead(status) { gwStatus = status; this.statusCode = status; this.headersSent = true; },
    end(chunk) { if (chunk) gwBody += String(chunk); this.writableEnded = true; this.emit("finish"); },
  });
  const gwContext = {
    requestId: "30000000-0000-4000-8000-000000000001",
    model: "claude-gw-queue-full",
    onHttpError: ev => { gwEvidence = { ...gwEvidence, ...ev }; },
  };
  await runWithRequestContext(gwContext, () => gateway(req, res));
  gwHold();
  (await gwQueued)();
  assert.equal(gwStatus, 503);
  assert.equal(JSON.parse(gwBody).error.code, "ccdx_request_queue_full");
  assert.equal(gwEvidence.origin, "transport");
  assert.equal(gwEvidence.code, "ccdx_request_queue_full");
  at += 1000;
  httpErrors.record(buildHttpFailureDetails({
    ...gwEvidence,
    statusCode: gwStatus,
    route: "messages",
    requestId: gwContext.requestId,
    model: gwContext.model,
    upstream_attempts: 0,
    application: gwContext.application,
  }));

  // 3. Abort timeout reasons are preserved; uncoded transport/validation fallbacks keep origin defaults; upstream spoofing is rejected.
  for (const timeoutReason of ["stream_handshake_timeout", "stream_idle_timeout", "messages_prepare_timeout", "responses_prepare_timeout", "compaction_idle_timeout"]) {
    at += 1000;
    httpErrors.record(buildHttpFailureDetails({
      statusCode: 504,
      route: "messages",
      model: `m-${timeoutReason}`,
      code: timeoutReason,
      origin: "transport",
      upstream_attempts: timeoutReason.includes("stream") ? 1 : 0,
      application: "claude_code",
    }));
  }
  at += 1000;
  httpErrors.record(buildHttpFailureDetails({
    statusCode: 502,
    route: "messages",
    model: "m-uncoded-transport",
    origin: "transport",
    upstream_attempts: 1,
    application: "claude_code",
  }));
  at += 1000;
  httpErrors.record(buildHttpFailureDetails({
    statusCode: 400,
    route: "messages",
    model: "m-uncoded-validation",
    origin: "client_validation",
    upstream_attempts: 0,
    application: "claude_code",
  }));
  at += 1000;
  httpErrors.record(buildHttpFailureDetails({
    statusCode: 503,
    route: "messages",
    model: "m-upstream-spoof-queue-full",
    code: "ccdx_request_queue_full",
    origin: "upstream_http",
    upstream_attempts: 1,
    application: "claude_code",
  }));

  assert.equal(await history.flush(), true);
  const reloaded = new Map(createFailureHistory({ file, now: () => at }).snapshot().groups.map(group => [group.model, group]));
  for (const code of REQUEST_ADMISSION_ERROR_CODES) {
    const group = reloaded.get(`m-${code}`);
    assert.equal(group?.phase, "local", `phase mismatch for ${code}`);
    assert.equal(group?.last?.status, 503, `status mismatch for ${code}`);
    assert.equal(group?.last?.reason, code, `reason mismatch for ${code}`);
  }
  const gwGroup = reloaded.get("claude-gw-queue-full");
  assert.equal(gwGroup?.phase, "local");
  assert.equal(gwGroup?.last?.status, 503);
  assert.equal(gwGroup?.last?.reason, "ccdx_request_queue_full");

  for (const timeoutReason of ["stream_handshake_timeout", "stream_idle_timeout", "messages_prepare_timeout", "responses_prepare_timeout", "compaction_idle_timeout"]) {
    assert.equal(reloaded.get(`m-${timeoutReason}`)?.last?.reason, timeoutReason);
  }
  assert.equal(reloaded.get("m-uncoded-transport")?.last?.reason, "transport_error");
  assert.equal(reloaded.get("m-uncoded-validation")?.last?.reason, "client_validation_error");
  assert.equal(reloaded.get("m-upstream-spoof-queue-full")?.last?.reason, "http_503");
});

test("upstreamErrorEvidence classifies prose context-window rejections without leaking upstream messages", async t => {
  const copilotBody = JSON.stringify({
    error: {
      code: "invalid_request_body",
      message: 'Your input exceeds the context window of this model. prompt="private-secret"',
    },
  });
  const evidence = upstreamErrorEvidence(copilotBody, { status: 400 });
  assert.equal(evidence.error_body, "structured");
  assert.equal(evidence.code, "invalid_request_body");
  assert.equal(evidence.upstream_code, "context_length_exceeded");
  assert.equal(evidence.diagnostic_message, undefined);
  assert.doesNotMatch(JSON.stringify(evidence), /private-secret/);

  // Specific context overflow takes precedence over generic invalid_request_error type.
  const genericTyped = upstreamErrorEvidence(JSON.stringify({
    error: {
      type: "invalid_request_error",
      code: "invalid_request_body",
      message: "Your input exceeds the context window of this model.",
    },
  }), { status: 400 });
  assert.equal(genericTyped.upstream_code, "context_length_exceeded");

  // Unstructured text overflow records only the fixed upstream_code without leaking prose.
  const unstructured = upstreamErrorEvidence("Your input exceeds the context window; private-secret", { status: 400 });
  assert.deepEqual(unstructured, { error_body: "unstructured", upstream_code: "context_length_exceeded" });

  // Non-context invalid_request_body stays unclassified.
  const unrelated = upstreamErrorEvidence(JSON.stringify({
    error: { code: "invalid_request_body", message: "Missing required parameter 'model'" },
  }), { status: 400 });
  assert.equal(unrelated.upstream_code, undefined);

  // Content policy rejection always takes priority over overflow prose and conflicting upstream_code aliases.
  const policyWithPromptProse = upstreamErrorEvidence(JSON.stringify({
    error: {
      type: "invalid_request_error",
      message: "Your request was rejected by the content policy. The prompt is too long to scan safely.",
    },
  }), { status: 400 });
  assert.equal(policyWithPromptProse.upstream_code, "content_policy_violation");

  const conflictingAlias = upstreamErrorEvidence(JSON.stringify({
    error: {
      code: "content_filter",
      upstream_code: "context_length_exceeded",
      message: "Request blocked by content policy.",
    },
  }), { status: 400 });
  assert.equal(conflictingAlias.upstream_code, "content_policy_violation");

  // Failure history records context_length_exceeded instead of generic http_400.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-failure-context-overflow-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, "history.json");
  const at = Date.parse("2026-12-29T05:31:00Z");
  const history = createFailureHistory({ file, now: () => at });
  const diagnostics = createHttpFailureDiagnostics({ history });
  diagnostics.record(buildHttpFailureDetails({
    statusCode: 400,
    route: "responses",
    requestId: "req-ctx",
    model: "gpt-6.2-sol",
    application: "codex_app",
    origin: "upstream_http",
    upstream_attempts: 1,
    ...evidence,
  }));
  assert.equal(await history.flush(), true);
  const reloaded = createFailureHistory({ file, now: () => at }).snapshot();
  assert.equal(reloaded.groups[0]?.last?.reason, "context_length_exceeded");

  // Translated streaming HTTP 200 SSE response.failed retains upstream HTTP status, upstream_code, and upstream failure history phase/status.
  const translatedDetails = buildHttpFailureDetails({
    statusCode: 200,
    upstream_http_status: 400,
    route: "responses",
    requestId: "req-ctx-stream",
    model: "gpt-6.2-sol",
    application: "codex_app",
    origin: "upstream_http",
    model_error: true,
    upstream_attempts: 1,
    ...evidence,
  });
  assert.equal(translatedDetails.http_status, 200);
  assert.equal(translatedDetails.upstream_http_status, 400);
  assert.equal(translatedDetails.code, "invalid_request_body");
  assert.equal(translatedDetails.upstream_code, "context_length_exceeded");
  assert.equal(translatedDetails.event_type, "model.error");
  assert.match(translatedDetails.message, /context is too long/i);

  const plain413Details = buildHttpFailureDetails({
    statusCode: 200,
    upstream_http_status: 413,
    route: "responses",
    requestId: "req-ctx-413",
    model: "gpt-6.2-sol",
    application: "codex_app",
    origin: "upstream_http",
    model_error: true,
    upstream_attempts: 1,
    ...upstreamErrorEvidence("Your input exceeds the context window of this model.", { status: 413 }),
  });
  assert.equal(plain413Details.code, "http_413");
  assert.equal(plain413Details.upstream_code, "context_length_exceeded");
  assert.equal(plain413Details.upstream_http_status, 413);

  const streamHistory = createFailureHistory({ now: () => at });
  const streamDiagnostics = createHttpFailureDiagnostics({ history: streamHistory });
  streamDiagnostics.record(translatedDetails);
  const streamGroup = streamHistory.snapshot().groups[0];
  assert.equal(streamGroup?.phase, "upstream");
  assert.equal(streamGroup?.last?.status, 400);
  assert.equal(streamGroup?.last?.reason, "context_length_exceeded");
});

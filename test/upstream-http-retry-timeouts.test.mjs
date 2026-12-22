import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fetchCopilotUpstream } from "../src/copilot.mjs";
import { fetchGithubIdentity } from "../src/auth.mjs";
import {
  DEFAULT_UPSTREAM_ERROR_BODY_TIMEOUT_MS,
  DEFAULT_UPSTREAM_RETRY_DRAIN_TIMEOUT_MS,
  discardBoundedResponseBody,
  readBoundedErrorBodyText,
  readBoundedResponseText,
} from "../src/upstream-body.mjs";

const execFileAsync = promisify(execFile);

function stalledStreamResponse(status = 502, onCancel = () => {}) {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("partial error "));
    },
    pull() {
      return new Promise(() => {});
    },
    cancel(reason) {
      onCancel(reason);
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "text/plain" } });
}

test("fetchCopilotUpstream honors X-Should-Retry: false on retryable GET statuses", async () => {
  let forbiddenAttempts = 0;
  const forbidden = await fetchCopilotUpstream("https://api.githubcopilot.com/models", { method: "GET" }, {
    retries: 2,
    retryDelayMs: 1,
    fetchImpl: async () => {
      forbiddenAttempts += 1;
      return new Response("overloaded", {
        status: 503,
        headers: { "X-Should-Retry": " False " },
      });
    },
  });
  assert.equal(forbidden.status, 503);
  assert.equal(forbiddenAttempts, 1);

  let allowedAttempts = 0;
  const allowed = await fetchCopilotUpstream("https://api.githubcopilot.com/models", { method: "GET" }, {
    retries: 2,
    retryDelayMs: 1,
    fetchImpl: async () => {
      allowedAttempts += 1;
      if (allowedAttempts === 1) {
        return new Response("try again", { status: 503, headers: { "X-Should-Retry": "true" } });
      }
      return Response.json({ data: [] });
    },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowedAttempts, 2);
});

test("fetchGithubIdentity sends standard GitHub REST Accept and API version headers", async () => {
  let seenHeaders;
  const identity = await fetchGithubIdentity("ghu_test_token", {
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.github.com/user");
      seenHeaders = init.headers;
      return Response.json({ login: "octocat", id: 42 });
    },
  });
  assert.equal(identity.ok, true);
  assert.equal(identity.login, "octocat");
  assert.equal(seenHeaders.Accept, "application/vnd.github+json");
  assert.equal(seenHeaders["X-GitHub-Api-Version"], "2022-11-28");
  assert.equal(seenHeaders.Authorization, "token ghu_test_token");
});

test("readBoundedResponseText and readBoundedErrorBodyText bound stalled upstream bodies cleanly", async () => {
  assert.equal(DEFAULT_UPSTREAM_ERROR_BODY_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_UPSTREAM_RETRY_DRAIN_TIMEOUT_MS, 2_000);

  let streamCancelled = false;
  await assert.rejects(
    readBoundedResponseText(stalledStreamResponse(502, () => { streamCancelled = true; }), {
      maxBytes: 1024,
      label: "Stalled body",
      timeoutMs: 30,
    }),
    (error) => error?.code === "ccdx_upstream_body_timeout" && error.statusCode === 504,
  );
  assert.equal(streamCancelled, true);

  // Also bounds responses without a web stream body (fallback .text()).
  await assert.rejects(
    readBoundedResponseText({ text: () => new Promise(() => {}) }, {
      maxBytes: 1024,
      label: "Stalled text fallback",
      timeoutMs: 30,
    }),
    (error) => error?.code === "ccdx_upstream_body_timeout",
  );

  // readBoundedErrorBodyText returns empty string on stalled body timeout without hanging,
  // and notifies callers opting into onTimeout.
  let errorCancelled = false;
  let timeoutNotified = null;
  const started = Date.now();
  const timedOutText = await readBoundedErrorBodyText(
    stalledStreamResponse(502, () => { errorCancelled = true; }),
    { timeoutMs: 30, onTimeout: error => { timeoutNotified = error; } },
  );
  assert.equal(timedOutText, "");
  assert.equal(errorCancelled, true);
  assert.equal(timeoutNotified?.code, "ccdx_upstream_body_timeout");
  assert.ok(Date.now() - started < 1000);

  // Normal error bodies are still read verbatim.
  const okErrorText = await readBoundedErrorBodyText(
    new Response('{"error":{"message":"bad request"}}', { status: 400 }),
    { timeoutMs: 1000 },
  );
  assert.equal(okErrorText, '{"error":{"message":"bad request"}}');

  // Caller cancellation still rejects instead of returning empty text.
  const caller = new AbortController();
  const pending = readBoundedErrorBodyText(stalledStreamResponse(502), {
    signal: caller.signal,
    timeoutMs: 5000,
  });
  setTimeout(() => caller.abort(new Error("caller aborted")), 15);
  await assert.rejects(pending, /caller aborted/);

  // Oversized error bodies still throw ccdx_upstream_response_too_large.
  await assert.rejects(
    readBoundedErrorBodyText(new Response("x".repeat(64), { status: 500 }), {
      maxBytes: 16,
      timeoutMs: 1000,
    }),
    (error) => error?.code === "ccdx_upstream_response_too_large",
  );
});

test("discardBoundedResponseBody bounds stalled retry drains and preserves numeric maxBytes compatibility", async () => {
  assert.equal(await discardBoundedResponseBody(new Response("short"), 64), true);
  assert.equal(await discardBoundedResponseBody(new Response("x".repeat(128)), 16), false);

  let cancelled = false;
  const started = Date.now();
  const drained = await discardBoundedResponseBody(
    stalledStreamResponse(503, () => { cancelled = true; }),
    { maxBytes: 1024, timeoutMs: 30 },
  );
  assert.equal(drained, false);
  assert.equal(cancelled, true);
  assert.ok(Date.now() - started < 1000);
});

test("bounded body timeouts settle in an isolated process without unrelated referenced handles", async () => {
  const moduleUrl = new URL("../src/upstream-body.mjs", import.meta.url).href;
  const script = `
    import { readBoundedErrorBodyText, discardBoundedResponseBody } from ${JSON.stringify(moduleUrl)};
    const stalled = () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }), { status: 502 });
    const text = await readBoundedErrorBodyText(stalled(), { timeoutMs: 30 });
    const drained = await discardBoundedResponseBody(stalled(), { maxBytes: 1024, timeoutMs: 30 });
    if (text !== "" || drained !== false) process.exit(2);
    console.log("SETTLED_OK");
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], { timeout: 5000 });
  assert.equal(stdout.trim(), "SETTLED_OK");
});

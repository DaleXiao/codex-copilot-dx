import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCopilotTokenSession } from "../src/copilot-token-session.mjs";

function makeSession(t, { fetchImpl, now }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-proactive-token-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tokenPath = path.join(home, "github_token");
  fs.writeFileSync(tokenPath, "ghu_fixture_token", { mode: 0o600 });
  return createCopilotTokenSession({
    profile: "codex",
    home,
    tokenPath,
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "fixture-user", id: 7 }),
    tokenFetchImpl: fetchImpl,
    defaultApiBase: "https://api.githubcopilot.com",
    parseApiBase: () => "https://api.githubcopilot.com",
    fetchCopilotUpstream: (url, init, options) => options.fetchImpl(url, init),
    now,
  });
}

function tokenResponse(token, expiresAtSec) {
  return Response.json({
    token,
    expires_at: expiresAtSec,
    endpoints: { api: "https://api.githubcopilot.com" },
  });
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("proactive refresh triggers singleflight background renewal without blocking callers", async (t) => {
  const origLog = console.log;
  console.log = () => {};
  t.after(() => { console.log = origLog; });

  let clock = 1_700_000_000_000;
  let calls = 0;
  const secondRefresh = deferred();
  const session = makeSession(t, {
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return tokenResponse("tok_v1", Math.floor(clock / 1000) + 1800);
      await secondRefresh.promise;
      return tokenResponse("tok_v2", Math.floor(clock / 1000) + 1800);
    },
  });

  // Initial cold start
  assert.equal(await session.getToken(), "tok_v1");
  assert.equal(calls, 1);

  // Still well outside the 5-minute proactive lead (10 minutes remaining): no background refresh
  clock += 20 * 60 * 1000;
  assert.equal(await session.getToken(), "tok_v1");
  assert.equal(calls, 1);
  assert.equal(session.runtimeStatus().token_refresh_in_flight, false);

  // Enter the proactive window (4 minutes remaining, still > 60s sync lead):
  // returns tok_v1 immediately while a singleflight background refresh runs.
  clock += 6 * 60 * 1000;
  const [r1, r2, r3] = await Promise.all([session.getToken(), session.getToken(), session.getToken()]);
  assert.deepEqual([r1, r2, r3], ["tok_v1", "tok_v1", "tok_v1"]);
  assert.equal(calls, 2);
  assert.equal(session.runtimeStatus().token_refresh_in_flight, true);

  // Complete the background refresh; next request gets tok_v2 immediately.
  secondRefresh.resolve();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(session.runtimeStatus().token_refresh_in_flight, false);
  assert.equal(await session.getToken(), "tok_v2");
  assert.equal(calls, 2);
});

test("foreground caller inside sync window joins in-flight proactive refresh and survives caller abort", async (t) => {
  const origLog = console.log;
  console.log = () => {};
  t.after(() => { console.log = origLog; });

  let clock = 1_700_000_000_000;
  let calls = 0;
  let refreshAborted = false;
  const bgRefresh = deferred();
  const session = makeSession(t, {
    now: () => clock,
    fetchImpl: async (_url, init) => {
      calls += 1;
      if (calls === 1) return tokenResponse("tok_v1", Math.floor(clock / 1000) + 1800);
      init?.signal?.addEventListener("abort", () => { refreshAborted = true; });
      await bgRefresh.promise;
      return tokenResponse("tok_v2", Math.floor(clock / 1000) + 1800);
    },
  });

  assert.equal(await session.getToken(), "tok_v1");

  // Trigger proactive refresh at 3 minutes remaining
  clock += 27 * 60 * 1000;
  assert.equal(await session.getToken(), "tok_v1");
  assert.equal(calls, 2);

  // Advance into hard sync window (30s remaining): foreground caller joins the same singleflight.
  clock += 2.5 * 60 * 1000;
  const abortController = new AbortController();
  const abortedWaiter = session.getToken({ signal: abortController.signal });
  const waitingCaller = session.getToken();
  assert.equal(calls, 2);

  // Aborting one foreground caller rejects only that waiter without aborting the shared background flight.
  abortController.abort();
  await assert.rejects(abortedWaiter, { name: "AbortError" });
  assert.equal(refreshAborted, false);

  bgRefresh.resolve();
  assert.equal(await waitingCaller, "tok_v2");
  assert.equal(calls, 2);
});

test("proactive refresh failure backs off silently without evicting valid token or hiding sync 401", async (t) => {
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  t.after(() => { console.log = origLog; console.warn = origWarn; });

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let clock = 1_700_000_000_000;
  let calls = 0;
  const session = makeSession(t, {
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return tokenResponse("tok_v1", Math.floor(clock / 1000) + 1800);
      if (calls === 2) return new Response("unavailable", { status: 503 });
      return new Response("unauthorized", { status: 401 });
    },
  });

  assert.equal(await session.getToken(), "tok_v1");

  // Enter proactive window: triggers silent refresh #2 (fails 503), still returns tok_v1 immediately.
  clock += 26 * 60 * 1000;
  assert.equal(await session.getToken(), "tok_v1");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2);
  assert.equal(unhandled.length, 0);
  assert.equal(session.runtimeStatus().token_cached, true);
  assert.equal(session.runtimeStatus().token_refresh_backoff_ms, 0);

  // Within the 15s proactive retry backoff: does not hammer GitHub.
  clock += 5 * 1000;
  assert.equal(await session.getToken(), "tok_v1");
  assert.equal(calls, 2);

  // Once inside the < 60s sync window: foreground refresh runs and surfaces 401 (never hidden).
  clock += 3.5 * 60 * 1000;
  await assert.rejects(session.getToken(), /Failed to get Copilot token: 401/);
  assert.equal(calls, 3);
  assert.equal(unhandled.length, 0);
});

test("invalidateCredentials and resetForTests discard stale in-flight proactive refresh results", async (t) => {
  const origLog = console.log;
  console.log = () => {};
  t.after(() => { console.log = origLog; });

  for (const method of ["invalidateCredentials", "resetForTests"]) {
    let clock = 1_700_000_000_000;
    let calls = 0;
    let signalAborted = false;
    const staleRefresh = deferred();
    const session = makeSession(t, {
      now: () => clock,
      fetchImpl: async (_url, init) => {
        calls += 1;
        if (calls === 1) return tokenResponse("tok_old", Math.floor(clock / 1000) + 1800);
        init?.signal?.addEventListener("abort", () => { signalAborted = true; });
        // Deliberately ignore abort signal and resolve late with a stale token.
        await staleRefresh.promise;
        return tokenResponse("tok_stale", Math.floor(clock / 1000) + 1800);
      },
    });

    assert.equal(await session.getToken(), "tok_old");
    clock += 27 * 60 * 1000;
    assert.equal(await session.getToken(), "tok_old");
    assert.equal(calls, 2);

    session[method]();
    assert.equal(signalAborted, true);
    assert.equal(session.runtimeStatus().token_cached, false);

    staleRefresh.resolve();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Stale refresh must NOT repopulate cache.
    assert.equal(session.runtimeStatus().token_cached, false);
    assert.equal(session.runtimeStatus().token_refresh_in_flight, false);
  }
});

test("short-TTL or clock-skewed tokens clamp proactive refresh lead and never spin-refresh", async (t) => {
  const origLog = console.log;
  console.log = () => {};
  t.after(() => { console.log = origLog; });

  // 1) Very short TTL (3 minutes, less than default 5-minute proactive lead):
  // must NOT trigger proactive refresh loop on every call; sync refresh handles < 60s.
  let clock = 1_700_000_000_000;
  let calls = 0;
  const shortSession = makeSession(t, {
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return tokenResponse(`tok_short_${calls}`, Math.floor(clock / 1000) + 180);
    },
  });
  assert.equal(await shortSession.getToken(), "tok_short_1");
  assert.equal(calls, 1);
  // Repeated calls immediately and at +60s (120s left) must NOT start proactive refresh.
  for (let i = 0; i < 5; i++) {
    assert.equal(await shortSession.getToken(), "tok_short_1");
    await new Promise((r) => setImmediate(r));
  }
  clock += 60 * 1000;
  assert.equal(await shortSession.getToken(), "tok_short_1");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  assert.equal(shortSession.runtimeStatus().token_refresh_in_flight, false);
  // Entering the 60s sync window refreshes normally once.
  clock += 70 * 1000;
  assert.equal(await shortSession.getToken(), "tok_short_2");
  assert.equal(calls, 2);

  // 2) Medium-short TTL (8 minutes = 480s): proportional 25% lead = 120s (> 60s sync lead).
  clock = 1_700_000_000_000;
  let medCalls = 0;
  const medSession = makeSession(t, {
    now: () => clock,
    fetchImpl: async () => {
      medCalls += 1;
      return tokenResponse(`tok_med_${medCalls}`, Math.floor(clock / 1000) + 480);
    },
  });
  assert.equal(await medSession.getToken(), "tok_med_1");
  assert.equal(medCalls, 1);
  // At 4 minutes remaining (would trigger un-clamped 5m lead, but outside clamped 2m lead): no refresh.
  clock += 4 * 60 * 1000;
  assert.equal(await medSession.getToken(), "tok_med_1");
  assert.equal(medCalls, 1);
  // At 90 seconds remaining (inside clamped 2m lead, outside 60s sync lead): triggers background refresh once.
  clock += 2.5 * 60 * 1000;
  assert.equal(await medSession.getToken(), "tok_med_1");
  assert.equal(medCalls, 2);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(await medSession.getToken(), "tok_med_2");
  assert.equal(medCalls, 2);
});

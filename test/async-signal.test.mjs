import { test } from "node:test";
import assert from "node:assert/strict";
import { abortError, isAbortError, sleep, waitForSingleflight } from "../src/async-signal.mjs";

test("abortError preserves custom Error reason and tags default AbortError", () => {
  const custom = new Error("custom abort");
  const c1 = new AbortController();
  c1.abort(custom);
  assert.equal(abortError(c1.signal), custom);

  const c2 = new AbortController();
  c2.abort("plain reason");
  const err = abortError(c2.signal, "Cancelled");
  assert.equal(err.name, "AbortError");
  assert.equal(err.code, "ABORT_ERR");
  assert.equal(err.message, "Cancelled");
  assert.equal(isAbortError(err), true);
  assert.equal(isAbortError(new Error("other"), c2.signal), true);
  assert.equal(isAbortError(new Error("other")), false);
});

test("sleep resolves normally and aborts promptly on signal cancellation", async () => {
  await sleep(1);

  const pre = new AbortController();
  pre.abort("cancelled");
  await assert.rejects(() => sleep(5000, { signal: pre.signal, message: "Cancelled" }), {
    name: "AbortError",
    code: "ABORT_ERR",
    message: "Cancelled",
  });

  const live = new AbortController();
  const pending = sleep(5000, { signal: live.signal });
  live.abort(new Error("stopped"));
  await assert.rejects(() => pending, { message: "stopped" });
});

test("waitForSingleflight shares results and only aborts the flight when all waiters leave", async () => {
  let resolveFlight;
  const flight = {
    waiters: 0,
    settled: false,
    controller: new AbortController(),
    promise: new Promise((resolve) => { resolveFlight = resolve; }),
  };

  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = waitForSingleflight(flight, c1.signal);
  const p2 = waitForSingleflight(flight, c2.signal);
  assert.equal(flight.waiters, 2);

  c1.abort();
  await assert.rejects(() => p1, { name: "AbortError" });
  assert.equal(flight.waiters, 1);
  assert.equal(flight.controller.signal.aborted, false);

  flight.settled = true;
  resolveFlight("ok");
  assert.equal(await p2, "ok");
  assert.equal(flight.waiters, 0);

  // When the sole waiter aborts an unsettled flight, the flight controller aborts.
  const flight2 = {
    waiters: 0,
    settled: false,
    controller: new AbortController(),
    promise: new Promise(() => {}),
  };
  const c3 = new AbortController();
  const p3 = waitForSingleflight(flight2, c3.signal);
  c3.abort();
  await assert.rejects(() => p3, { name: "AbortError" });
  assert.equal(flight2.waiters, 0);
  assert.equal(flight2.controller.signal.aborted, true);
});

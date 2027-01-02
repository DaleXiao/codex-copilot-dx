import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ccuiThreadAssetDirectory,
  createCcuiAssetStore,
  writeCcuiAssetReceipt,
} from "../src/ccui/assets.mjs";
import {
  CCUI_MAX_WAITERS_PER_PANEL,
  createCcuiPanels,
  extractCcuiRequestContinuation,
} from "../src/ccui/panels.mjs";
import { createCcuiProjection } from "../src/ccui/stream.mjs";
import {
  createPanelHarness,
  findAll,
  hostCall,
  hostCalls,
  hostReply,
  loadPanelHtml as panelHtml,
  mountDynamic,
  plain,
  publish,
  settle,
} from "../test-support/ccui-harness.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZcAAAAASUVORK5CYII=",
  "base64",
);

const findUiNode = (root, uiId) => findAll(root, node => node.getAttribute?.("data-ui-id") === uiId)[0];
const metricText = (root, uiId) => {
  const tile = findUiNode(root, uiId);
  assert.ok(tile, `metric node ${uiId} should be rendered`);
  const valueEl = findAll(tile, node => node.className === "ui-metric-value")[0];
  assert.ok(valueEl, `metric node ${uiId} should have a value element`);
  return valueEl.textContent;
};

async function mountWithLongPoll(html, data, options = {}) {
  const harness = createPanelHarness(html, options);
  // Defining `window` enables `canLongPoll` inside panel.html's `follow()`
  harness.context.window = harness.context;
  const init = harness.sent.find(msg => msg.method === "ui/initialize");
  harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });
  await Promise.resolve();
  harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data } });
  await settle();
  return harness;
}

// ---------------------------------------------------------------------------
// B1: follow() busy-poll spin loop, program budget rejection, blocked backoff
// ---------------------------------------------------------------------------

test("B1: follow() advances revision on no-op catch-up and stays on 50ms long-poll cadence", async () => {
  const html = await panelHtml();
  const ui = [
    { id: "s1", type: "slider", key: "x", label: "X", min: 0, max: 10, step: 1, value: 5 },
  ];
  const harness = await mountWithLongPoll(html, {
    job: "job-b1-noop",
    title: "No-op Catch-up",
    status: "live",
    revision: 0,
    ui,
    state: { x: 5 },
  });
  try {
    // Poll 1: initial long-poll catches up from rev 0 -> 1 with identical ui/state
    const poll1 = hostCall(harness, "read_updates");
    assert.equal(poll1.params.arguments.since, 0);
    assert.equal(poll1.params.arguments.waitMs, 12000);
    hostReply(harness, poll1, {
      patches: [],
      ui,
      state: { x: 5 },
      status: "live",
      revision: 1,
    });
    await settle();

    assert.equal(harness.api.getRevision(), 1, "initial no-op catch-up must advance revision to 1");
    assert.ok(harness.scheduledMs().includes(50), "caught-up long-poll should use 50ms cadence");
    assert.ok(!harness.scheduledMs().includes(300), "caught-up long-poll should not back off to 300ms");

    // Poll 2: server transitioned x: 5 -> 6 -> 5 before client polled since=1
    harness.advanceTimers(50);
    await settle();
    const poll2 = hostCall(harness, "read_updates");
    assert.equal(poll2.params.arguments.since, 1);
    hostReply(harness, poll2, {
      patches: [],
      ui,
      state: { x: 5 },
      status: "live",
      revision: 3,
    });
    await settle();

    assert.equal(harness.api.getRevision(), 3, "no-op catch-up must advance revision to server dataRev");
    assert.ok(harness.scheduledMs().includes(50), "caught-up long-poll should use 50ms cadence");
    assert.ok(!harness.scheduledMs().includes(300), "caught-up long-poll should not back off to 300ms");

    // Poll 3: next poll uses since=3 (no busy-poll loop on stale since=1); state-only no-op catch-up
    harness.advanceTimers(50);
    await settle();
    const poll3 = hostCall(harness, "read_updates");
    assert.equal(poll3.params.arguments.since, 3);
    hostReply(harness, poll3, {
      patches: [],
      state: { x: 5 },
      status: "live",
      revision: 4,
    });
    await settle();
    assert.equal(harness.api.getRevision(), 4, "state-only no-op catch-up must advance revision");
    assert.ok(harness.scheduledMs().includes(50));

    // Poll 4: empty state object catch-up
    harness.advanceTimers(50);
    await settle();
    const poll4 = hostCall(harness, "read_updates");
    assert.equal(poll4.params.arguments.since, 4);
    hostReply(harness, poll4, {
      patches: [],
      state: {},
      status: "complete",
      revision: 5,
    });
    await settle();
    assert.equal(harness.api.getRevision(), 5);
  } finally {
    harness.cleanup();
  }
});

test("B1: follow() rejects over-budget data.program without leaking filteredState or advancing revision, and backs off to 300ms", async () => {
  const html = await panelHtml();
  const ui = [
    { id: "s1", type: "slider", key: "existing", label: "Existing", min: 0, max: 100, step: 1, value: 1 },
  ];
  const harness = await mountWithLongPoll(html, {
    job: "job-b1-prog-budget",
    title: "Program Budget Reject",
    status: "live",
    revision: 0,
    ui,
    state: { existing: 1 },
  });
  try {
    // Establish rev 1 first
    const poll1 = hostCall(harness, "read_updates");
    hostReply(harness, poll1, { patches: [], ui, state: { existing: 1 }, status: "live", revision: 1 });
    await settle();
    assert.equal(harness.api.getRevision(), 1);

    harness.advanceTimers(50);
    await settle();
    const poll2 = hostCall(harness, "read_updates");
    assert.equal(poll2.params.arguments.since, 1);

    const overBudgetKeys = Array.from({ length: 65 }, (_, i) => `k${i}`);
    hostReply(harness, poll2, {
      patches: [],
      program: { version: 2, keys: overBudgetKeys, ranges: [], body: [] },
      state: { existing: 99, leaked: 42 },
      status: "live",
      revision: 5,
    });
    await settle();

    assert.equal(harness.api.getRevision(), 1, "revision must not advance when program is budget-rejected");
    assert.equal(harness.api.getState().existing, 1, "filteredState must not overwrite old panel state when program is rejected");
    assert.equal(harness.api.getState().leaked, undefined, "filteredState keys must not leak into old panel when program is rejected");
    assert.ok(harness.scheduledMs().includes(300), "budget-rejected poll must back off to 300ms");
    assert.ok(!harness.scheduledMs().includes(50), "budget-rejected poll must not spin at 50ms");
  } finally {
    harness.cleanup();
  }
});

test("B1: follow() does not advance revision when state or patch is blocked, and backs off to 300ms", async () => {
  const html = await panelHtml();
  const ui = [
    { id: "s1", type: "slider", key: "x", label: "X", min: 0, max: 10, step: 1, value: 5 },
  ];
  const harness = await mountWithLongPoll(html, {
    job: "job-b1-blocked",
    title: "Blocked Backoff",
    status: "live",
    revision: 0,
    ui,
    state: { x: 5 },
  });
  try {
    // Establish rev 1
    const poll1 = hostCall(harness, "read_updates");
    hostReply(harness, poll1, { patches: [], ui, state: { x: 5 }, status: "live", revision: 1 });
    await settle();
    assert.equal(harness.api.getRevision(), 1);

    // Make x dirty with a local user edit
    harness.api.uiSetState("x", 8);
    assert.deepEqual(plain(harness.api.getDirty()), ["x"]);

    harness.advanceTimers(50);
    await settle();
    const poll2 = hostCall(harness, "read_updates");
    hostReply(harness, poll2, {
      patches: [],
      ui,
      state: { x: 2 },
      status: "live",
      revision: 4,
    });
    await settle();

    assert.equal(harness.api.getRevision(), 1, "revision must not advance while incoming state is blocked by dirty edit");
    assert.equal(harness.api.getState().x, 8, "dirty local edit must be preserved");
    assert.ok(harness.scheduledMs().includes(300), "blocked poll must back off to 300ms instead of 50ms");
    assert.ok(!harness.scheduledMs().includes(50), "blocked poll must not spin at 50ms");

    // Verify advancing 300ms resumes polling cleanly and a blocked patch in data.patches also holds revision & backs off
    const countBefore = hostCalls(harness, "read_updates").length;
    harness.advanceTimers(300);
    await settle();
    assert.equal(hostCalls(harness, "read_updates").length, countBefore + 1);

    const poll3 = hostCall(harness, "read_updates");
    hostReply(harness, poll3, {
      patches: [{ revision: 5, key: "x", label: "X", value: 2 }],
      ui,
      state: {},
      status: "live",
      revision: 5,
    });
    await settle();
    assert.equal(harness.api.getRevision(), 1, "revision must not advance when data.patches had a blocked patch");
    assert.ok(harness.scheduledMs().includes(300), "blocked patch poll must back off to 300ms");
    assert.ok(!harness.scheduledMs().includes(50), "blocked patch poll must not spin at 50ms");
  } finally {
    harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// B5: stream.mjs finishJsxLine() restores 64-char JSX streaming throttle
// ---------------------------------------------------------------------------

test("B5: finishJsxLine publishes on first tag and throttles short lines until >=64 chars accumulate", () => {
  const published = [];
  const warnings = [];
  const proj = createCcuiProjection({
    claim: () => true,
    patch: (job, payload) => published.push({ job, ...payload }),
    warn: (job, code) => warnings.push({ job, code }),
  });

  const job = "00000000-0000-4000-8000-0000000000b5";
  const lines = [
    `\`\`\`ccui-jsx ${job}\n`,
    "<Stack>\n",          // 8 chars, contains '>' and jsxLastPublishedLen === 0 -> publish #1
    "  <Text>1</Text>\n", // +17 (delta 17 < 64) -> suppressed
    "  <Text>2</Text>\n", // +17 (delta 34 < 64) -> suppressed
    "  <Text>3</Text>\n", // +17 (delta 51 < 64) -> suppressed
    "  <Text>4</Text>\n", // +17 (delta 68 >= 64) -> publish #2
    "  <Text>5</Text>\n", // +17 (delta 17 < 64) -> suppressed
    "</Stack>\n",         // +9  (delta 26 < 64) -> suppressed
    "```\n",              // closing fence -> publish #3 (jsxFinal: true)
  ];

  for (const delta of lines) {
    proj.event("response.output_text.delta", { delta });
  }
  proj.event("response.output_text.done", { text: lines.join("") });

  assert.equal(warnings.length, 0);
  const partials = published.filter(p => !p.jsxFinal);
  const finals = published.filter(p => p.jsxFinal);
  assert.equal(partials.length, 2, "expected 1 first-tag publish + 1 throttled >=64-char publish, not 1 per line");
  assert.equal(partials[0].jsx, "<Stack>\n");
  assert.equal(finals.length, 1, "expected 1 final publish on closing fence");
  assert.ok(finals[0].jsx.includes("<Text>5</Text>") && finals[0].jsx.includes("</Stack>"));

  // Also verify unclosed JSX fence still flushes full buffer at EOF with unclosed_fence warning
  const unclosedPublished = [];
  const unclosedWarnings = [];
  const proj2 = createCcuiProjection({
    claim: () => true,
    patch: (j, payload) => unclosedPublished.push({ job: j, ...payload }),
    warn: (j, code) => unclosedWarnings.push({ job: j, code }),
  });
  const unclosedText = `\`\`\`ccui-jsx ${job}\n<Stack>\n  <Text>tail</Text>`;
  proj2.event("response.output_text.delta", { delta: unclosedText });
  proj2.event("response.output_text.done", { text: unclosedText });
  assert.ok(unclosedPublished.at(-1).jsx.includes("<Text>tail</Text>"));
  assert.ok(unclosedWarnings.some(w => w.code === "unclosed_fence"));
});

// ---------------------------------------------------------------------------
// B6: panels.mjs rollbackJsxFence() filters JSX-only / invalid values on JSON UI rollback
// ---------------------------------------------------------------------------

test("B6: rollbackJsxFence drops JSX array and invalid values when rolling back to a JSON UI baseline", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Rollback Guard",
    ui: [
      { id: "sQty", type: "slider", key: "qty", label: "Qty", min: 1, max: 10, step: 1, value: 3 },
      { id: "selPlan", type: "select", key: "plan", label: "Plan", value: "pro", options: [
        { label: "Basic", value: "basic" },
        { label: "Pro", value: "pro" },
      ] },
      { id: "inTags", type: "input", key: "tags", label: "Tags", value: "alpha" },
      { id: "inNote", type: "input", key: "note", label: "Note", value: "init" },
    ],
  });
  const proj = panels.projection();

  // Start a partial JSX fence that activates JSX mode (saving JSON UI baseline)
  proj.event("response.output_text.delta", {
    delta: `\`\`\`ccui-jsx ${panel.job}\n<Stack><Text>{state.note}</Text>\n`,
  });
  assert.ok(panels.read(panel.job, 0).program, "JSX partial fence should activate program mode");

  // Save JSX-legal values that are invalid or incompatible with the JSON UI baseline, plus one valid scalar edit
  panels.saveState(panel.job, {
    tags: ["x", "y"],   // array: invalid in JSON UI
    plan: "INVALID",    // not an allowed select option
    qty: "oops",        // non-numeric for JSON UI slider
    note: "kept",       // valid scalar for JSON UI text input
  });

  // Overflow the JSX fence (>48 KiB) to trigger rollbackJsxFence
  proj.event("response.output_text.delta", { delta: "a".repeat(50 * 1024) + "\n```\n" });
  proj.finish("complete");

  const snap = panels.read(panel.job, 0);
  assert.equal(snap.program, undefined, "rolled-back panel must clear JSX program");
  assert.ok(Array.isArray(snap.ui), "rolled-back panel must restore JSON UI baseline");
  assert.equal(snap.state.tags, "alpha", "JSX array value must not leak into restored JSON UI state");
  assert.equal(snap.state.plan, "pro", "invalid choice value must not overwrite baseline choice");
  assert.equal(snap.state.qty, 3, "non-numeric slider value must not overwrite baseline slider value");
  assert.equal(snap.state.note, "kept", "valid scalar user edit should be preserved across rollback");

  // Subsequent saveState and panel.html render must work cleanly with restored state
  const saved = panels.saveState(panel.job, { qty: 7 });
  assert.equal(saved.status, "complete");
  const afterSave = panels.read(panel.job, 0);
  assert.equal(afterSave.state.qty, 7);
  assert.equal(afterSave.state.tags, "alpha");

  const harness = await mountDynamic(html, { ...panel, ...afterSave });
  try {
    assert.deepEqual(plain(harness.api.getState()), {
      qty: 7,
      plan: "pro",
      tags: "alpha",
      note: "kept",
    });
  } finally {
    harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// B17: lifecycle hardening (observeResponse, raw.ui metric sync, readWait cap, retry rollback, assets)
// ---------------------------------------------------------------------------

test("B17: observeResponse does not overwrite an unexpired claimed entry even within the same scope and session", () => {
  const panels = createCcuiPanels();
  const scope = { sourceScope: "github:codex", sessionId: "session:same" };
  const args1 = { title: "First Panel", ui: [{ id: "t1", type: "text", text: "One" }] };
  const args2 = { title: "Hijack Panel", ui: [{ id: "t2", type: "text", text: "Two" }] };

  panels.observeResponse(scope, {
    id: "resp_1",
    status: "completed",
    output: [{ type: "function_call", call_id: "call_dup", name: "mcp__ccui__open_panel", arguments: JSON.stringify(args1) }],
  });
  const { job: job1 } = panels.open(args1);

  // Claim job1 via call_dup (marks pendingOpenCalls.get("call_dup").claimedPanelJob = job1)
  const contOrig = extractCcuiRequestContinuation({
    ...scope,
    input: [{ type: "function_call_output", call_id: "call_dup", output: JSON.stringify({ job: job1, title: "First Panel" }) }],
  });
  panels.projection(contOrig).finish("retry");

  // Re-observing the same call_id in the SAME sourceScope & sessionId must NOT clobber claimedPanelJob
  panels.observeResponse(scope, {
    id: "resp_2",
    status: "completed",
    output: [{ type: "function_call", call_id: "call_dup", name: "mcp__ccui__open_panel", arguments: JSON.stringify(args2) }],
  });
  const { job: job2 } = panels.open(args2);

  // Trying to claim job2 using call_dup must fail closed
  const contHijack = extractCcuiRequestContinuation({
    ...scope,
    input: [{ type: "function_call_output", call_id: "call_dup", output: JSON.stringify({ job: job2, title: "Hijack Panel" }) }],
  });
  panels.projection(contHijack).finish("complete");
  assert.equal(panels.read(job2, 0).status, "live", "re-observed same-scope call_id must not rebind to a second panel");

  // Original claimed job1 still claims and completes cleanly
  panels.projection(contOrig).finish("complete");
  assert.equal(panels.read(job1, 0).status, "complete", "original claimed panel must remain intact");
});

test("B17: raw.ui updates sync non-interactive metric scalar literals consistently while respecting explicit raw.state and interactive keys", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const baseUi = [
    { id: "qty", type: "slider", key: "quantity", label: "Quantity", min: 1, max: 10, step: 1, value: 2 },
    { id: "mPrice", type: "metric", key: "price", label: "Price", value: 10 },
    { id: "mShared", type: "metric", key: "quantity", label: "Qty Display" },
    { id: "mTotal", type: "metric", label: "Total", value: { op: "multiply", args: [{ ref: "price" }, { ref: "quantity" }] } },
  ];
  const panel = panels.open({ title: "UI Metric Sync", ui: baseUi });
  const proj = panels.projection();
  const harness = await mountDynamic(html, panel);

  async function pollOnce() {
    const req = hostCall(harness, "read_updates");
    hostReply(harness, req, panels.read(panel.job, req.params.arguments.since));
    await settle();
  }

  try {
    const root = harness.elements.get("ui-root");
    await pollOnce();
    assert.equal(metricText(root, "mPrice"), "10");
    assert.equal(metricText(root, "mTotal"), "20");

    // 1. raw.ui updates mPrice literal 10 -> 25 (and tries to set mShared literal for interactive key `quantity`)
    const uiUpdated = [
      { id: "qty", type: "slider", key: "quantity", label: "Quantity", min: 1, max: 10, step: 1, value: 2 },
      { id: "mPrice", type: "metric", key: "price", label: "Price", value: 25 },
      { id: "mShared", type: "metric", key: "quantity", label: "Qty Display", value: 9 },
      { id: "mTotal", type: "metric", label: "Total", value: { op: "multiply", args: [{ ref: "price" }, { ref: "quantity" }] } },
    ];
    const revBefore = panels.read(panel.job, 0).revision;
    publish(proj, panel.job, { ui: uiUpdated });
    const afterLiteral = panels.read(panel.job, revBefore);
    assert.equal(afterLiteral.state?.price, 25, "raw.ui metric scalar literal update must sync panel.state and bump stateRevision");
    assert.equal(afterLiteral.state?.quantity, 2, "metric sharing an interactive key must not overwrite interactive state");

    harness.advanceTimers(300); await settle();
    await pollOnce();
    assert.equal(metricText(root, "mPrice"), "25");
    assert.equal(metricText(root, "mTotal"), "50");

    // 2. Updating state.price to 30, then changing ONLY mPrice.label via raw.ui (value stays 25) must NOT clobber state.price or bump stateRevision
    publish(proj, panel.job, { state: { price: 30 } });
    const revAfterState = panels.read(panel.job, 0).revision;
    const uiLabelOnly = uiUpdated.map(n => (n.id === "mPrice" ? { ...n, label: "Unit Price" } : n));
    publish(proj, panel.job, { ui: uiLabelOnly });
    const incrementalLabel = panels.read(panel.job, revAfterState);
    assert.equal(incrementalLabel.state, undefined, "label-only raw.ui change must not bump stateRevision");
    assert.equal(panels.read(panel.job, 0).state.price, 30, "unchanged metric literal must not overwrite newer state");

    // 3. Explicit raw.state overrides raw.ui metric literal in the same record
    const uiWithNewLiteral = uiLabelOnly.map(n => (n.id === "mPrice" ? { ...n, value: 40 } : n));
    publish(proj, panel.job, { ui: uiWithNewLiteral, state: { price: 77 } });
    assert.equal(panels.read(panel.job, 0).state.price, 77, "explicit raw.state must win over raw.ui metric literal");
  } finally {
    harness.cleanup();
  }
});

test("B17: readWait caps concurrent waiters per panel by cleanly resolving oldest waiters", async () => {
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Waiter Cap",
    ui: [{ id: "t1", type: "text", text: "Live" }],
  });
  const since = panels.read(panel.job, 0).revision;
  const total = CCUI_MAX_WAITERS_PER_PANEL + 4;
  const resolved = new Array(total).fill(false);
  const promises = [];

  for (let i = 0; i < total; i++) {
    const p = panels.readWait(panel.job, since, 30_000).then(snap => {
      resolved[i] = true;
      return snap;
    });
    promises.push(p);
  }

  await settle();
  // Oldest 4 should have been evicted & resolved immediately; newest 16 stay pending
  for (let i = 0; i < 4; i++) {
    assert.equal(resolved[i], true, `oldest waiter #${i} should be evicted cleanly once cap (${CCUI_MAX_WAITERS_PER_PANEL}) is reached`);
  }
  for (let i = 4; i < total; i++) {
    assert.equal(resolved[i], false, `active waiter #${i} within cap should remain pending`);
  }

  // Trigger a panel update to wake all remaining waiters cleanly
  const proj = panels.projection();
  publish(proj, panel.job, { ui: [{ id: "t1", type: "text", text: "Updated" }] });
  const snapshots = await Promise.all(promises);
  assert.ok(resolved.every(Boolean), "all remaining waiters must wake cleanly on update");
  assert.equal(snapshots.at(-1).ui[0].text, "Updated");
});

test("B17: finish(\"retry\") rolls back an active partial JSX fence and wakes waiters cleanly", async () => {
  const panels = createCcuiPanels();
  const scope = { sourceScope: "github:codex", sessionId: "session:retry-jsx" };
  const openArgs = {
    title: "Retry Rollback",
    ui: [{ id: "t1", type: "text", text: "Baseline UI" }],
    state: { count: 1 },
  };
  panels.observeResponse(scope, {
    id: "resp_retry",
    status: "completed",
    output: [{ type: "function_call", call_id: "call_retry", name: "mcp__ccui__open_panel", arguments: JSON.stringify(openArgs) }],
  });
  const { job } = panels.open(openArgs);
  const cont = extractCcuiRequestContinuation({
    ...scope,
    input: [{ type: "function_call_output", call_id: "call_retry", output: JSON.stringify({ job, title: "Retry Rollback" }) }],
  });

  // Attempt 1 opens a partial JSX fence and then triggers retry
  const proj1 = panels.projection(cont);
  proj1.event("response.output_text.delta", {
    delta: `\`\`\`ccui-jsx ${job}\n<Stack><Text>Partial attempt 1</Text>\n`,
  });
  const midSnap = panels.read(job, 0);
  assert.ok(midSnap.program, "attempt 1 should temporarily activate JSX mode");

  let waiterResolved = false;
  const waiter = panels.readWait(job, midSnap.revision, 30_000).then(snap => {
    waiterResolved = true;
    return snap;
  });
  await settle();
  assert.equal(waiterResolved, false);

  proj1.finish("retry");
  const rolledBack = await waiter;
  assert.equal(waiterResolved, true, "finish(\"retry\") rollback must wake pending waiters");
  assert.equal(rolledBack.status, "live", "retry must keep panel live");
  assert.equal(rolledBack.program, undefined, "retry must roll back active partial JSX fence");
  assert.equal(rolledBack.ui[0].text, "Baseline UI", "retry must restore baseline JSON UI");
  assert.equal(rolledBack.state.count, 1);

  // Attempt 2 re-claims and streams a fresh JSX fence cleanly without stale jsxBaseline
  const proj2 = panels.projection(cont);
  proj2.event("response.output_text.delta", {
    delta: `\`\`\`ccui-jsx ${job}\n<Stack><Text>Retried JSX</Text></Stack>\n\`\`\`\n`,
  });
  proj2.finish("complete");
  const finalSnap = panels.read(job, 0);
  assert.equal(finalSnap.status, "complete");
  assert.ok(finalSnap.program, "retried stream should compile and complete cleanly");
});

test("B17: assets.mjs skips repeat disk verification via assetLookup fast-path and fails closed on corrupt sharp errors", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-ccui-b17-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const codexHome = path.join(home, ".codex");
  const generatedRoot = path.join(codexHome, "generated_images", "ccdx");
  fs.mkdirSync(generatedRoot, { recursive: true });

  const threadId = "thread-b17-assets";
  const dir = ccuiThreadAssetDirectory(generatedRoot, threadId);
  fs.mkdirSync(dir, { recursive: true });

  // 1. registerPaths fast-path: repeat call with already-registered raw path skips resolveAllowedFileSync
  const smallPath = path.join(dir, "small.png");
  fs.writeFileSync(smallPath, PNG_1X1);
  await writeCcuiAssetReceipt({
    generatedRoot,
    threadId,
    callId: "call_small",
    savedPath: smallPath,
    bytes: PNG_1X1,
  });

  const store = createCcuiAssetStore({ home, env: {} });
  let lookupSetCalls = 0;
  const trackedLookup = new Map();
  const origSet = trackedLookup.set.bind(trackedLookup);
  trackedLookup.set = (k, v) => { lookupSetCalls += 1; return origSet(k, v); };
  const panel = {
    scope: { sessionId: threadId },
    assets: new Map(),
    assetLookup: trackedLookup,
  };

  store.registerPaths(panel, [{ callId: "call_small", savedPath: smallPath }]);
  assert.equal(panel.assets.size, 1);
  const initialSetCalls = lookupSetCalls;
  assert.ok(initialSetCalls >= 1);

  // Repeat registration for the same savedPath must hit fast-path before resolveAllowedFileSync (0 new lookup sets)
  store.registerPaths(panel, [{ callId: "call_small", savedPath: smallPath }]);
  assert.equal(lookupSetCalls, initialSetCalls, "already-registered savedPath must short-circuit via panel.assetLookup");

  // Even if file is temporarily removed, fast-path does not touch disk or alter panel.assets
  fs.unlinkSync(smallPath);
  store.registerPaths(panel, [{ callId: "call_small", savedPath: smallPath }]);
  assert.equal(panel.assets.size, 1);
  assert.equal(lookupSetCalls, initialSetCalls);

  // 2. readAsset fails closed cleanly when sharp throws on a >256 KiB corrupt image
  const corruptBytes = Buffer.concat([PNG_1X1, Buffer.alloc(260 * 1024, 0xaa)]);
  const corruptPath = path.join(dir, "corrupt.png");
  fs.writeFileSync(corruptPath, corruptBytes);
  await writeCcuiAssetReceipt({
    generatedRoot,
    threadId,
    callId: "call_corrupt",
    savedPath: corruptPath,
    bytes: corruptBytes,
  });

  let sharpInvoked = false;
  const throwingSharpStore = createCcuiAssetStore({
    home,
    env: {},
    sharpLoader: async () => () => ({
      resize() { return this; },
      webp() { return this; },
      async toBuffer() {
        sharpInvoked = true;
        throw new Error("Input buffer contains unsupported image format");
      },
    }),
  });

  const panels = createCcuiPanels(Date.now, { assetStore: throwingSharpStore });
  const scope = { sourceScope: "github:codex", sessionId: threadId };
  const openArgs = { title: "Corrupt Image", ui: [{ id: "t1", type: "text", text: "img" }] };
  panels.observeResponse(scope, {
    id: "resp_img",
    status: "completed",
    output: [{ type: "function_call", call_id: "call_open_img", name: "mcp__ccui__open_panel", arguments: JSON.stringify(openArgs) }],
  });
  const opened = panels.open(openArgs);
  const directPanel = { scope: { sessionId: threadId } };
  throwingSharpStore.registerPaths(directPanel, [{ callId: "call_corrupt", savedPath: corruptPath }]);
  const assetId = [...directPanel.assets.keys()][0];
  assert.ok(assetId, "corrupt >256 KiB PNG with valid magic header & receipt should register");

  const readResult = await throwingSharpStore.readAsset(directPanel, assetId);
  assert.equal(sharpInvoked, true, "sharp should be invoked for >256 KiB asset");
  assert.equal(readResult, null, "corrupt sharp error must fail closed by returning null");

  // Also verify via createCcuiPanels.readAsset (clean not-found error instead of uncaught sharp throw)
  const cont = extractCcuiRequestContinuation({
    ...scope,
    input: [
      { type: "function_call_output", call_id: "call_open_img", output: JSON.stringify({ job: opened.job, title: "Corrupt Image" }) },
      { type: "function_call_output", call_id: "call_corrupt", output: JSON.stringify({ saved_path: corruptPath }) },
    ],
  });
  panels.projection(cont);
  await assert.rejects(() => panels.readAsset(opened.job, "corrupt.png"), /not found/i);
});

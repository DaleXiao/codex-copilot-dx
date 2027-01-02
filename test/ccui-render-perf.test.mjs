import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { compileCcuiJsx } from "../src/ccui/compiler.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import {
  createPanelHarness,
  findAll,
  hostCall,
  hostCalls,
  hostReply,
  loadPanelHtml,
  mountDynamic,
  plain,
  publish,
  publishJsx,
  settle,
} from "../test-support/ccui-harness.mjs";

const require = createRequire(import.meta.url);
const sharedCore = require("../src/ccui/shared-core.cjs");

async function mountPerf(html, data, options = {}) {
  const harness = await mountDynamic(html, data, options);
  await settle();
  return harness;
}

test("button.action.set evaluates against a pre-mutation snapshot (swap/rotation) in a single render and save timer", async () => {
  const html = await loadPanelHtml();
  const h = await mountPerf(html, {
    job: "job-swap",
    title: "Swap",
    ui: [
      { id: "ma", type: "metric", label: "A", key: "a", value: 1 },
      { id: "mb", type: "metric", label: "B", key: "b", value: 2 },
      { id: "mc", type: "metric", label: "C", key: "c", value: 3 },
      { id: "flag", type: "checkbox", label: "Flag", key: "flag", value: false },
      {
        id: "swap",
        type: "button",
        label: "Swap",
        action: { set: { a: { ref: "b" }, b: { ref: "a" } } },
      },
      {
        id: "rotate",
        type: "button",
        label: "Rotate",
        action: {
          set: {
            a: { ref: "b" },
            b: { ref: "c" },
            c: { op: "add", args: [{ ref: "a" }, 10] },
          },
          toggle: "flag",
        },
      },
    ],
    state: { a: 1, b: 2, c: 3, flag: false },
  });
  try {
    const beforeSwapRenders = h.api.getRenderSeq();
    h.resetSetTimeoutCount();

    await h.api.uiAction({ set: { a: { ref: "b" }, b: { ref: "a" } } });
    assert.deepEqual(plain(h.api.getState()), { a: 2, b: 1, c: 3, flag: false });
    assert.equal(h.api.getRenderSeq() - beforeSwapRenders, 1, "multi-key action.set must trigger exactly 1 render pass");
    assert.equal(h.getSetTimeoutCount(), 1, "multi-key action.set must schedule exactly 1 debounced save timer");

    const metrics = findAll(h.elements.get("ui-root"), n => n.className === "ui-metric-value").map(n => n.textContent);
    assert.deepEqual(metrics, ["2", "1", "3"]);

    // 3-way rotation + toggle: expressions read pre-mutation snapshot (a=2, b=1, c=3), then toggle flag
    const beforeRotateRenders = h.api.getRenderSeq();
    h.resetSetTimeoutCount();
    await h.api.uiAction({
      set: {
        a: { ref: "b" },
        b: { ref: "c" },
        c: { op: "add", args: [{ ref: "a" }, 10] },
      },
      toggle: "flag",
    });
    assert.deepEqual(plain(h.api.getState()), { a: 1, b: 3, c: 12, flag: true });
    assert.equal(h.api.getRenderSeq() - beforeRotateRenders, 1, "action.set + action.toggle must batch into 1 render pass");
    assert.equal(h.getSetTimeoutCount(), 1, "action.set + action.toggle must schedule 1 save timer");

    // Verify all dirty keys flush in a single save_state request
    h.advanceTimers(250);
    const saveReq = hostCall(h, "save_state");
    assert.ok(saveReq);
    assert.deepEqual(plain(saveReq.params.arguments.state), { a: 1, b: 3, c: 12, flag: true });

    // Invalid action.set values must trigger 0 renders and 0 save timers
    const beforeInvalidRenders = h.api.getRenderSeq();
    h.resetSetTimeoutCount();
    await h.api.uiAction({ set: { bad1: NaN, bad2: { nested: true } } });
    assert.equal(h.api.getRenderSeq(), beforeInvalidRenders);
    assert.equal(h.getSetTimeoutCount(), 0);
  } finally {
    h.cleanup();
  }
});

test("scheduleRenderDynamic coalesces rapid updates into 1 rAF, cancels on sync renderDynamic, and cancels on teardown", async () => {
  const html = await loadPanelHtml();
  const h = await mountPerf(html, {
    job: "job-raf",
    title: "rAF Coalescing",
    ui: [
      { id: "sl", type: "slider", label: "Rate", key: "rate", min: 0, max: 100, step: 1, value: 10 },
      { id: "num", type: "input", inputType: "number", label: "Qty", key: "qty", min: 0, max: 100, step: 1, value: 7 },
      { id: "out", type: "metric", label: "Sum", value: { op: "add", args: [{ ref: "rate" }, { ref: "qty" }] } },
    ],
    state: { rate: 10, qty: 7 },
  }, { withRaf: true });
  try {
    const seqAfterMount = h.api.getRenderSeq();
    const rafBefore = h.getRafStats().scheduled;

    // 10 rapid uiSetState updates within the same frame -> 1 rAF callback, 0 sync renders
    for (let i = 1; i <= 10; i++) {
      h.api.uiSetState("rate", 10 + i);
    }
    assert.equal(h.api.getRenderSeq(), seqAfterMount, "rAF updates must not render synchronously");
    assert.equal(h.getRafStats().scheduled - rafBefore, 1, "10 rapid updates must schedule only 1 rAF");
    assert.equal(h.api.isRenderPending(), true);

    assert.equal(h.flushRaf(), 1);
    assert.equal(h.api.getRenderSeq(), seqAfterMount + 1, "flushing rAF executes exactly 1 render pass");
    assert.equal(h.api.isRenderPending(), false);
    const metricEl = findAll(h.elements.get("ui-root"), n => n.className === "ui-metric-value")[0];
    assert.equal(metricEl.textContent, "27");

    // Synchronous renderDynamic() cancels pending rAF without double-rendering
    const seqBeforeSync = h.api.getRenderSeq();
    const canceledBefore = h.getRafStats().canceled;
    h.api.uiSetState("rate", 50);
    h.api.uiSetState("rate", 60);
    assert.equal(h.api.isRenderPending(), true);
    h.api.renderDynamic();
    assert.equal(h.api.isRenderPending(), false);
    assert.equal(h.getRafStats().canceled, canceledBefore + 1, "sync renderDynamic must cancel pending rAF");
    assert.equal(h.api.getRenderSeq(), seqBeforeSync + 1);
    assert.equal(h.flushRaf(), 0);
    assert.equal(metricEl.textContent, "67");

    // Teardown cancels any pending rAF
    h.api.uiSetState("rate", 70);
    assert.equal(h.api.isRenderPending(), true);
    const seqBeforeTeardown = h.api.getRenderSeq();
    h.postFromParent({ jsonrpc: "2.0", id: 99, method: "ui/resource-teardown", params: {} });
    assert.equal(h.api.isRenderPending(), false);
    assert.equal(h.flushRaf(), 0);
    assert.equal(h.api.getRenderSeq(), seqBeforeTeardown);
  } finally {
    h.cleanup();
  }
});

test("ResizeObserver coalesces rapid callbacks into 1 rAF and deduplicates identical Math.ceil dimensions", async () => {
  const html = await loadPanelHtml();

  // Mode 1: with requestAnimationFrame (real browser)
  const h = createPanelHarness(html, { withRaf: true, viewportWidth: 320, viewportHeight: 120 });
  try {
    const observer = h.resizeObservers[0];
    assert.ok(observer);
    const sizeMessages = () => h.sent.filter(msg => msg.method === "ui/notifications/size-changed");

    // 4 rapid resize callbacks in one frame -> 1 rAF -> 1 postMessage with Math.ceil(final size)
    h.setViewport(320, 125.1);
    observer.trigger();
    h.setViewport(320, 140.4);
    observer.trigger();
    h.setViewport(320, 180.2);
    observer.trigger();
    h.setViewport(320, 180.6);
    observer.trigger();

    assert.equal(sizeMessages().length, 0, "ResizeObserver must defer postMessage to rAF");
    assert.equal(h.rafQueue.size, 1, "rapid ResizeObserver callbacks must coalesce into 1 rAF");

    h.flushRaf();
    assert.equal(sizeMessages().length, 1);
    assert.deepEqual(plain(sizeMessages()[0].params), { width: 320, height: 181 });

    // Subpixel jitter with identical Math.ceil -> skipped
    h.setViewport(319.3, 180.1);
    observer.trigger();
    h.flushRaf();
    assert.equal(sizeMessages().length, 1, "identical Math.ceil dimensions must be deduplicated");

    // Transient resize that returns to last sent size before rAF fires -> skipped
    h.setViewport(320, 250);
    observer.trigger();
    h.setViewport(320, 180.9);
    observer.trigger();
    h.flushRaf();
    assert.equal(sizeMessages().length, 1, "returning to last sent dimensions within frame must skip postMessage");

    // Actual size change -> posts once
    h.setViewport(480.2, 240.3);
    observer.trigger();
    h.flushRaf();
    assert.equal(sizeMessages().length, 2);
    assert.deepEqual(plain(sizeMessages()[1].params), { width: 481, height: 241 });

    // Teardown cancels pending resize rAF and disconnects observer
    h.setViewport(500, 300);
    observer.trigger();
    h.postFromParent({ jsonrpc: "2.0", id: 77, method: "ui/resource-teardown", params: {} });
    assert.equal(observer.disconnected, true);
    h.flushRaf();
    assert.equal(sizeMessages().length, 2);
  } finally {
    h.cleanup();
  }

  // Mode 2: without requestAnimationFrame (sync fallback still deduplicates)
  const syncH = createPanelHarness(html, { withRaf: false, viewportWidth: 320, viewportHeight: 100.2 });
  try {
    const observer = syncH.resizeObservers[0];
    const sizeMessages = () => syncH.sent.filter(msg => msg.method === "ui/notifications/size-changed");

    observer.trigger();
    assert.equal(sizeMessages().length, 1);
    assert.deepEqual(plain(sizeMessages()[0].params), { width: 320, height: 101 });

    syncH.setViewport(320, 100.9);
    observer.trigger();
    assert.equal(sizeMessages().length, 1, "sync ResizeObserver must deduplicate identical Math.ceil dimensions");

    syncH.setViewport(320, 101.1);
    observer.trigger();
    assert.equal(sizeMessages().length, 2);
    assert.deepEqual(plain(sizeMessages()[1].params), { width: 320, height: 102 });
  } finally {
    syncH.cleanup();
  }
});

test("shared-core WeakMap tree index caches choices, numerics, interactive keys, and derived values and refreshes on panel.ui change", async () => {
  const html = await loadPanelHtml();
  let optionsReadsV1 = 0;
  let derivedReadsV1 = 0;
  const selectNodeV1 = { id: "sel", type: "select", label: "Mode", key: "mode", value: "a" };
  const rawOptsV1 = [{ label: "A", value: "a" }, { label: "B", value: "b" }];
  Object.defineProperty(selectNodeV1, "options", {
    enumerable: true,
    get() { optionsReadsV1++; return rawOptsV1; },
  });
  const derivedNodeV1 = { id: "dbl", type: "metric", label: "Double", key: "dbl" };
  const derivedExprV1 = { op: "multiply", args: [{ ref: "n" }, 2] };
  Object.defineProperty(derivedNodeV1, "value", {
    enumerable: true,
    get() { derivedReadsV1++; return derivedExprV1; },
  });
  const uiV1 = [
    {
      id: "wrap",
      type: "stack",
      children: [
        selectNodeV1,
        { id: "sl", type: "slider", label: "N", key: "n", min: 0, max: 10, step: 1, value: 2 },
        derivedNodeV1,
        { id: "out", type: "metric", label: "Plus1", value: { op: "add", args: [{ ref: "dbl" }, 1] } },
      ],
    },
  ];

  // Verify Node shared-core WeakMap caching for interactiveKeys, choices, numerics, and derivedCcuiValue
  const nodeChoice1 = sharedCore.collectCcuiChoiceControls(uiV1);
  const nodeKeys1 = sharedCore.interactiveCcuiUiKeys(uiV1);
  const readsAfterNodeIndex = optionsReadsV1;
  const derivedReadsAfterNodeIndex = derivedReadsV1;
  assert.strictEqual(sharedCore.collectCcuiChoiceControls(uiV1), nodeChoice1);
  assert.strictEqual(sharedCore.interactiveCcuiUiKeys(uiV1), nodeKeys1);
  assert.equal(nodeKeys1.has("mode"), true);
  assert.equal(nodeKeys1.has("n"), true);
  assert.equal(nodeKeys1.has("dbl"), false);
  for (let i = 0; i < 30; i++) {
    assert.equal(sharedCore.evaluateCcuiExpression({ ref: "dbl" }, { n: 3 }, uiV1), 6);
    assert.deepEqual(plain(sharedCore.tryNormalizeCcuiStateValue("n", 4, uiV1)), { ok: true, value: 4 });
  }
  assert.equal(optionsReadsV1, readsAfterNodeIndex, "shared-core Node calls must hit WeakMap with 0 re-traversals");
  assert.equal(derivedReadsV1, derivedReadsAfterNodeIndex, "shared-core derivedCcuiValue must hit WeakMap with 0 re-traversals");

  // Verify browser panel.html reuses __ccuiCore WeakMap tree index and refreshes on panel.ui change
  const h = await mountPerf(html, { job: "job-cache", title: "Cache", ui: uiV1, state: { mode: "a", n: 2 } });
  try {
    const readsAfterMount = optionsReadsV1;
    const derivedAfterMount = derivedReadsV1;
    const map1 = h.api.uiCollectChoiceControls(uiV1);
    const map2 = h.api.uiCollectChoiceControls(uiV1);
    assert.strictEqual(map1, map2, "uiCollectChoiceControls must return cached WeakMap entry");
    assert.strictEqual(h.api.uiInteractiveKeys(uiV1), h.api.uiInteractiveKeys(uiV1), "uiInteractiveKeys must return cached WeakMap Set");

    for (let i = 0; i < 40; i++) {
      assert.deepEqual(plain(h.api.uiTryNormalizeStateValue("mode", i % 2 === 0 ? "a" : "b", uiV1)), { ok: true, value: i % 2 === 0 ? "a" : "b" });
      assert.deepEqual(plain(h.api.uiTryNormalizeStateValue("mode", "invalid", uiV1)), { ok: false, reason: "choice" });
      assert.deepEqual(plain(h.api.uiTryNormalizeStateValue("n", 3, uiV1)), { ok: true, value: 3 });
    }
    h.api.uiMergeState({ mode: "b", n: 4 });
    assert.equal(optionsReadsV1, readsAfterMount, "repeated normalization & choice checks on same panel.ui must perform 0 tree traversals");
    assert.equal(derivedReadsV1, derivedAfterMount, "derived expression evaluation on same panel.ui must hit WeakMap");

    // Replace panel.ui with a new nodes array -> cache computes fresh entry with new allowed options
    let optionsReadsV2 = 0;
    const selectNodeV2 = { id: "sel", type: "select", label: "Mode", key: "mode", value: "x" };
    const rawOptsV2 = [{ label: "X", value: "x" }, { label: "Y", value: "y" }];
    Object.defineProperty(selectNodeV2, "options", {
      enumerable: true,
      get() { optionsReadsV2++; return rawOptsV2; },
    });
    const uiV2 = [selectNodeV2];
    assert.equal(h.api.uiApplyPanel({ ui: uiV2 }), true);

    assert.equal(h.api.uiTryNormalizeStateValue("mode", "b").ok, false, "old option must be rejected after panel.ui replacement");
    assert.deepEqual(plain(h.api.uiTryNormalizeStateValue("mode", "y")), { ok: true, value: "y" }, "new option must be accepted after panel.ui replacement");
    const readsAfterV2 = optionsReadsV2;
    for (let i = 0; i < 20; i++) h.api.uiTryNormalizeStateValue("mode", "x");
    assert.equal(optionsReadsV2, readsAfterV2, "new panel.ui must also be cached in WeakMap");
  } finally {
    h.cleanup();
  }
});

test("hot render paths (select/tabs/radio/table/chart/diagram) and follow() eliminate redundant JSON.stringify", async () => {
  const html = await loadPanelHtml();
  const ui = [
    { id: "sl", type: "slider", label: "X", key: "x", min: 1, max: 10, step: 1, value: 2 },
    { id: "sel", type: "select", label: "Select", key: "s", options: ["a", "b"], value: "a" },
    { id: "tabs", type: "tabs", label: "Tabs", key: "t", options: ["t1", "t2"], value: "t1" },
    { id: "rad", type: "radio", label: "Radio", key: "r", options: ["r1", "r2"], value: "r1" },
    { id: "stbl", type: "table", label: "Static Table", columns: [{ key: "k", label: "K" }], rows: [{ k: "fixed" }] },
    { id: "dtbl", type: "table", label: "Dynamic Table", columns: [{ key: "k", label: "K" }], rows: [{ k: { op: "multiply", args: [{ ref: "x" }, 10] } }] },
    { id: "schart", type: "chart", kind: "bar", label: "Static Chart", labels: ["A", "B"], series: [{ label: "S", values: [1, 2] }] },
    { id: "dchart", type: "chart", kind: "line", label: "Dynamic Chart", labels: ["A", "B"], series: [{ label: "D", values: [{ ref: "x" }, 5] }] },
    { id: "diag", type: "diagram", label: "Flow", nodes: [{ id: "n1", label: "N1", x: 10, y: 10 }, { id: "n2", label: "N2", x: 120, y: 10 }], edges: [{ from: "n1", to: "n2" }] },
  ];
  const h = await mountPerf(html, {
    job: "job-sig",
    title: "No Stringify",
    ui,
    state: { x: 2, s: "a", t: "t1", r: "r1" },
  }, { trackStringify: true });
  try {
    const root = h.elements.get("ui-root");
    const selectEl = findAll(root, n => n.tagName === "SELECT")[0];
    const staticTableBody = findAll(root, n => n.tagName === "TBODY")[0];
    const dynTableBody = findAll(root, n => n.tagName === "TBODY")[1];
    const staticChartSvg = findAll(root, n => n.tagName === "SVG")[0];

    const selReplacesBefore = selectEl.replaceChildrenCount;
    const stblReplacesBefore = staticTableBody.replaceChildrenCount;
    const schartReplacesBefore = staticChartSvg.replaceChildrenCount;

    // 1. Hot-path state updates + renders perform ZERO JSON.stringify calls and skip static DOM rebuilds
    h.resetStringifyCalls();
    for (let x = 3; x <= 7; x++) {
      h.api.uiSetState("x", x);
    }
    assert.equal(h.getStringifyCalls(), 0, "hot-path dynamic renders must perform 0 JSON.stringify calls");
    assert.equal(selectEl.replaceChildrenCount, selReplacesBefore, "unchanged select must not rebuild options DOM");
    assert.equal(staticTableBody.replaceChildrenCount, stblReplacesBefore, "static table must not rebuild DOM on state changes");
    assert.equal(staticChartSvg.replaceChildrenCount, schartReplacesBefore, "static chart must not rebuild SVG on state changes");
    assert.equal(findAll(dynTableBody, n => n.tagName === "TD")[0].textContent, "70", "dynamic table cells must still update");

    // 2. follow() with an unchanged UI clone stringifies data.ui ONCE (not twice!)
    const read1 = hostCall(h, "read_updates");
    assert.ok(read1);
    const clonedUi = plain(ui);
    h.resetStringifyCalls();
    hostReply(h, read1, { patches: [], status: "live", revision: 1, ui: clonedUi, state: { x: 7, s: "a", t: "t1", r: "r1" } });
    await settle();
    assert.equal(h.getStringifyCalls(), 1, "follow() must stringify unchanged data.ui only once");

    // 3. Re-sending the exact same UI reference hits the reference fast-path with 0 JSON.stringify calls
    h.advanceTimers(300);
    await settle();
    const read2 = hostCall(h, "read_updates");
    assert.ok(read2 && read2.id !== read1.id);
    h.resetStringifyCalls();
    hostReply(h, read2, { patches: [], status: "complete", revision: 2, ui: clonedUi, state: { x: 7, s: "a", t: "t1", r: "r1" } });
    await settle();
    assert.equal(h.getStringifyCalls(), 0, "follow() with same data.ui reference must perform 0 JSON.stringify calls");
  } finally {
    h.cleanup();
  }
});

test("panels.mjs shared-core interactiveCcuiUiKeys and cached uiSig stay accurate across patches, replacements, JSX transitions, and metric mirroring", () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Interactive Cache",
    ui: [
      {
        id: "wrap",
        type: "stack",
        children: [
          { id: "m_rev", type: "metric", label: "Revenue", key: "rev", value: 100 },
          { id: "m_extra", type: "metric", label: "Extra", key: "extra", value: 1 },
          { id: "s_rate", type: "slider", label: "Rate", key: "rate", min: 0, max: 100, step: 1, value: 10 },
        ],
      },
    ],
  });
  const projection = panels.projection();
  assert.ok(projection);

  // 1. Initial state: "rev" is non-interactive (mirrors), "rate" is interactive (protected)
  publish(projection, opened.job, { key: "rev", label: "Revenue", value: 250 });
  publish(projection, opened.job, { key: "rate", label: "Rate", value: 99 });
  let snap = panels.read(opened.job, 0);
  assert.equal(snap.state.rev, 250, "non-interactive metric key must mirror into state");
  assert.equal(snap.state.rate, 10, "interactive slider key must not be overwritten by legacy metric");

  // 2. Patch slider key from "rate" -> "rev" -> WeakMap indexes fresh nodes: "rev" protected, "rate" mirrorable
  publish(projection, opened.job, {
    patch: { id: "s_rate", set: { key: "rev", max: 1000, value: 250 } },
  });
  publish(projection, opened.job, { key: "rev", label: "Revenue", value: 999 });
  publish(projection, opened.job, { key: "rate", label: "Rate", value: 42 });
  snap = panels.read(opened.job, 0);
  assert.equal(snap.state.rev, 250, "after retargeting slider to rev via patch, legacy metric must no longer overwrite rev");
  assert.equal(snap.state.rate, 42, "after retargeting slider off rate via patch, legacy metric must mirror into rate");

  // 3. Patch a non-interactive metric node's scalar value -> syncs state
  publish(projection, opened.job, { patch: { id: "m_extra", set: { value: 77 } } });
  snap = panels.read(opened.job, 0);
  assert.equal(snap.state.extra, 77, "patching non-interactive metric scalar value must sync state");

  // 4. Patch container children to add a button targeting "extra" & toggle "flag"
  publish(projection, opened.job, {
    patch: {
      id: "wrap",
      set: {
        children: [
          { id: "m_extra", type: "metric", label: "Extra", key: "extra", value: 77 },
          { id: "m_free", type: "metric", label: "Free", key: "free", value: 5 },
          { id: "btn", type: "button", label: "Go", action: { set: { extra: 500 }, toggle: "flag" } },
        ],
      },
    },
  });
  publish(projection, opened.job, { key: "extra", label: "Extra", value: 888 });
  publish(projection, opened.job, { key: "free", label: "Free", value: 15 });
  snap = panels.read(opened.job, 0);
  assert.equal(snap.state.extra, 77, "key targeted by button.action.set after container patch must be protected");
  assert.equal(snap.state.free, 15, "non-interactive key after container patch must mirror");

  // 5. Rejected patch must NOT corrupt valid state or cached uiSig
  const revBeforeReject = snap.revision;
  publish(projection, opened.job, { patch: { id: "nonexistent-id", set: { label: "Nope" } } });
  publish(projection, opened.job, { key: "extra", label: "Extra", value: 999 });
  publish(projection, opened.job, { key: "free", label: "Free", value: 25 });
  snap = panels.read(opened.job, 0);
  assert.ok(snap.revision > revBeforeReject);
  assert.equal(snap.state.extra, 77);
  assert.equal(snap.state.free, 25);

  // 6. Full UI replacement, unchanged UI dedup via cached uiSig, and JSX -> JSON switch
  publishJsx(projection, opened.job, `const [x, setX] = useValue("x", 1); return <Text>{String(x)}</Text>;`);
  const nextUi = [
    { id: "m_free", type: "metric", label: "Free", key: "free", value: 25 },
    { id: "s_lock", type: "slider", label: "Lock", key: "locked", min: 0, max: 100, step: 1, value: 33 },
  ];
  publish(projection, opened.job, { ui: nextUi });
  const revAfterSwitch = panels.read(opened.job, 0).revision;
  publish(projection, opened.job, { ui: plain(nextUi) });
  assert.equal(panels.read(opened.job, 0).revision, revAfterSwitch, "identical raw.ui must be deduplicated via cached uiSig");

  publish(projection, opened.job, { key: "locked", label: "Lock", value: 99 });
  publish(projection, opened.job, { key: "free", label: "Free", value: 35 });
  snap = panels.read(opened.job, 0);
  assert.equal(snap.state.locked, 33, "interactive key after JSX -> JSON switch must be protected");
  assert.equal(snap.state.free, 35, "non-interactive key after JSX -> JSON switch must mirror");

  // 7. Burst of 200 legacy metric updates hits shared-core WeakMap interactiveCcuiUiKeys cleanly
  for (let i = 1; i <= 200; i++) {
    publish(projection, opened.job, { key: "free", label: "Free", value: i });
    publish(projection, opened.job, { key: "locked", label: "Lock", value: i });
  }
  snap = panels.read(opened.job, 0);
  assert.equal(snap.state.free, 200);
  assert.equal(snap.state.locked, 33);
  projection.finish("complete");
});

// ---------------------------------------------------------------------------
// Combined Regressions: PR #219 render pipeline + #220 follow() + #223 shared-core
// ---------------------------------------------------------------------------

test("combined regression (rejected programs): over-budget & invalid programs hold revision, avoid state leak & re-render churn, back off to 300ms, and recover cleanly", async () => {
  const html = await loadPanelHtml();
  const ui = [
    { id: "s1", type: "slider", key: "existing", label: "Existing", min: 0, max: 100, step: 1, value: 1 },
  ];
  const h = await mountPerf(html, {
    job: "job-comb-reject",
    title: "Combined Reject Program",
    status: "live",
    revision: 0,
    ui,
    state: { existing: 1 },
  }, { withRaf: true, longPoll: true, trackStringify: true });
  try {
    // Establish rev 1 cleanly
    const poll1 = hostCall(h, "read_updates");
    assert.equal(poll1.params.arguments.waitMs, 12000);
    hostReply(h, poll1, { patches: [], ui, state: { existing: 1 }, status: "live", revision: 1 });
    await settle();
    assert.equal(h.api.getRevision(), 1);
    assert.ok(h.scheduledMs().includes(50));

    // 1. Over-budget program (65 keys) with attempted state leak -> rejected, 0 dynamic renders, 300ms backoff
    h.advanceTimers(50);
    await settle();
    const poll2 = hostCall(h, "read_updates");
    assert.equal(poll2.params.arguments.since, 1);
    const rendersBeforeReject = h.api.getRenderSeq();
    const overBudgetKeys = Array.from({ length: 65 }, (_, i) => `k${i}`);
    hostReply(h, poll2, {
      patches: [],
      program: { version: 2, keys: overBudgetKeys, ranges: [], body: [] },
      state: { existing: 99, leaked: 42 },
      status: "live",
      revision: 5,
    });
    await settle();

    assert.equal(h.api.getRevision(), 1, "rejected over-budget program must not advance revision");
    assert.deepEqual(plain(h.api.getState()), { existing: 1 }, "rejected program must not leak filteredState");
    assert.equal(h.api.getRenderSeq(), rendersBeforeReject, "rejected program must trigger 0 redundant dynamic re-renders");
    assert.ok(h.scheduledMs().includes(300), "rejected program must back off to 300ms");
    assert.ok(!h.scheduledMs().includes(50), "rejected program must not spin on 50ms cadence");

    // 2. Second rejection (invalid program version) -> still 0 re-renders, still 300ms backoff
    h.advanceTimers(300);
    await settle();
    const poll3 = hostCall(h, "read_updates");
    assert.equal(poll3.params.arguments.since, 1);
    hostReply(h, poll3, {
      patches: [],
      program: { version: 99, keys: ["existing"], ranges: [], body: [] },
      state: { existing: 50 },
      status: "live",
      revision: 6,
    });
    await settle();

    assert.equal(h.api.getRevision(), 1);
    assert.deepEqual(plain(h.api.getState()), { existing: 1 });
    assert.equal(h.api.getRenderSeq(), rendersBeforeReject, "repeated rejected program must trigger 0 redundant dynamic re-renders");
    assert.ok(h.scheduledMs().includes(300));
    assert.ok(!h.scheduledMs().includes(50));

    // 3. Recovery: valid JSX v2 program arrives -> applies cleanly in 1 render (not 2!), advances revision, returns to 50ms
    const valid = compileCcuiJsx(`
      const [existing, setExisting] = useValue("existing", 1);
      return <Stack gap={8}><Text>{"val:" + String(existing)}</Text></Stack>;
    `, { final: true });
    assert.equal(valid.ok, true, valid.error);

    h.advanceTimers(300);
    await settle();
    const poll4 = hostCall(h, "read_updates");
    assert.equal(poll4.params.arguments.since, 1);
    const rendersBeforeValid = h.api.getRenderSeq();
    hostReply(h, poll4, {
      patches: [],
      program: valid.program,
      state: { existing: 7 },
      status: "live",
      revision: 7,
    });
    await settle();

    assert.equal(h.api.getRevision(), 7, "valid recovery program must advance revision");
    assert.equal(h.api.getState().existing, 7);
    assert.equal(h.api.getRenderSeq() - rendersBeforeValid, 1, "applying program + state in follow() must render exactly once");
    assert.equal(findAll(h.elements.get("ui-root"), n => n.tagName === "P")[0].textContent, "val:7");
    assert.ok(h.scheduledMs().includes(50), "recovered follow() must return to 50ms cadence");
    assert.ok(!h.scheduledMs().includes(300));

    // 4. Same program ref + over-budget >64-key state -> rejected without advancing revision or churning renders
    h.advanceTimers(50);
    await settle();
    const poll5 = hostCall(h, "read_updates");
    assert.equal(poll5.params.arguments.since, 7);
    const rendersBeforeStateOverflow = h.api.getRenderSeq();
    const overBudgetState = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`s${i}`, i]));
    hostReply(h, poll5, {
      patches: [],
      program: valid.program,
      state: overBudgetState,
      status: "live",
      revision: 8,
    });
    await settle();

    assert.equal(h.api.getRevision(), 7, "over-budget state on unchanged program must not advance revision");
    assert.equal(h.api.getRenderSeq(), rendersBeforeStateOverflow, "over-budget state must trigger 0 redundant renders");
    assert.ok(h.scheduledMs().includes(300), "over-budget state must back off to 300ms");
    assert.ok(!h.scheduledMs().includes(50));
  } finally {
    h.cleanup();
  }
});

test("combined regression (no-op revision advancement): JSON UI & JSX v2 advance revisions on 50ms cadence with 0 redundant renders and minimal stringify", async () => {
  const html = await loadPanelHtml();
  const ui = [
    { id: "sl", type: "slider", key: "x", label: "X", min: 0, max: 20, step: 1, value: 5 },
    { id: "m", type: "metric", label: "X", value: { ref: "x" } },
  ];
  const h = await mountPerf(html, {
    job: "job-comb-noop",
    title: "Combined No-op Catch-up",
    status: "live",
    revision: 0,
    ui,
    state: { x: 5 },
  }, { withRaf: true, longPoll: true, trackStringify: true });
  try {
    // 1. JSON UI deep-cloned identical UI no-op (rev 0 -> 2): 1 stringify, 0 renders, 50ms cadence
    const poll1 = hostCall(h, "read_updates");
    assert.equal(poll1.params.arguments.since, 0);
    const clonedUi = plain(ui);
    const rendersBefore1 = h.api.getRenderSeq();
    h.resetStringifyCalls();
    hostReply(h, poll1, { patches: [], ui: clonedUi, state: { x: 5 }, status: "live", revision: 2 });
    await settle();

    assert.equal(h.api.getRevision(), 2, "cloned-UI no-op catch-up must advance revision");
    assert.equal(h.getStringifyCalls(), 1, "cloned-UI no-op catch-up must stringify data.ui once");
    assert.equal(h.api.getRenderSeq(), rendersBefore1, "no-op catch-up must trigger 0 redundant dynamic renders");
    assert.ok(h.scheduledMs().includes(50));
    assert.ok(!h.scheduledMs().includes(300));

    // 2. JSON UI same-reference no-op (rev 2 -> 4): 0 stringify, 0 renders, 50ms cadence
    h.advanceTimers(50);
    await settle();
    const poll2 = hostCall(h, "read_updates");
    assert.equal(poll2.params.arguments.since, 2);
    const rendersBefore2 = h.api.getRenderSeq();
    h.resetStringifyCalls();
    hostReply(h, poll2, { patches: [], ui: clonedUi, state: { x: 5 }, status: "live", revision: 4 });
    await settle();

    assert.equal(h.api.getRevision(), 4, "same-ref no-op catch-up must advance revision");
    assert.equal(h.getStringifyCalls(), 0, "same-ref no-op catch-up must perform 0 JSON.stringify calls");
    assert.equal(h.api.getRenderSeq(), rendersBefore2, "same-ref no-op catch-up must trigger 0 redundant renders");
    assert.ok(h.scheduledMs().includes(50));

    // 3. State-only no-op (rev 4 -> 5): 0 stringify, 0 renders, 50ms cadence
    h.advanceTimers(50);
    await settle();
    const poll3 = hostCall(h, "read_updates");
    assert.equal(poll3.params.arguments.since, 4);
    h.resetStringifyCalls();
    hostReply(h, poll3, { patches: [], state: { x: 5 }, status: "live", revision: 5 });
    await settle();

    assert.equal(h.api.getRevision(), 5);
    assert.equal(h.getStringifyCalls(), 0);
    assert.equal(h.api.getRenderSeq(), rendersBefore2);
    assert.ok(h.scheduledMs().includes(50));

    // 4. Actual state change (rev 5 -> 6): exactly 1 render, metric updates
    h.advanceTimers(50);
    await settle();
    const poll4 = hostCall(h, "read_updates");
    assert.equal(poll4.params.arguments.since, 5);
    hostReply(h, poll4, { patches: [], state: { x: 8 }, status: "live", revision: 6 });
    await settle();

    assert.equal(h.api.getRevision(), 6);
    assert.equal(h.api.getRenderSeq(), rendersBefore2 + 1, "real state update must render exactly once");
    assert.equal(findAll(h.elements.get("ui-root"), n => n.className === "ui-metric-value")[0].textContent, "8");

    // 5. Switch to JSX v2 (rev 6 -> 7): exactly 1 render
    const compiled = compileCcuiJsx(`
      const [x, setX] = useValue("x", 8);
      return <Stack gap={8}><Text>{"jsx:" + String(x)}</Text></Stack>;
    `, { final: true });
    assert.equal(compiled.ok, true, compiled.error);

    h.advanceTimers(50);
    await settle();
    const poll5 = hostCall(h, "read_updates");
    const rendersBeforeJsx = h.api.getRenderSeq();
    hostReply(h, poll5, { patches: [], program: compiled.program, state: { x: 8 }, status: "live", revision: 7 });
    await settle();
    assert.equal(h.api.getRevision(), 7);
    assert.equal(h.api.getRenderSeq(), rendersBeforeJsx + 1);

    // 6. JSX v2 same-ref program + unchanged state no-op (rev 7 -> 9): 0 stringify, 0 renders, 50ms cadence
    h.advanceTimers(50);
    await settle();
    const poll6 = hostCall(h, "read_updates");
    assert.equal(poll6.params.arguments.since, 7);
    const rendersBeforeJsxNoop = h.api.getRenderSeq();
    h.resetStringifyCalls();
    hostReply(h, poll6, { patches: [], program: compiled.program, state: { x: 8 }, status: "live", revision: 9 });
    await settle();

    assert.equal(h.api.getRevision(), 9, "JSX same-ref no-op must advance revision");
    assert.equal(h.getStringifyCalls(), 0, "JSX same-ref no-op must perform 0 JSON.stringify calls");
    assert.equal(h.api.getRenderSeq(), rendersBeforeJsxNoop, "JSX no-op catch-up must trigger 0 redundant renders");
    assert.ok(h.scheduledMs().includes(50));

    // 7. JSX v2 cloned identical program + unchanged state no-op (rev 9 -> 10): 1 stringify, 0 renders
    h.advanceTimers(50);
    await settle();
    const poll7 = hostCall(h, "read_updates");
    const clonedProgram = plain(compiled.program);
    h.resetStringifyCalls();
    hostReply(h, poll7, { patches: [], program: clonedProgram, state: { x: 8 }, status: "complete", revision: 10 });
    await settle();

    assert.equal(h.api.getRevision(), 10);
    assert.equal(h.getStringifyCalls(), 1);
    assert.equal(h.api.getRenderSeq(), rendersBeforeJsxNoop);
  } finally {
    h.cleanup();
  }
});

test("combined regression (blocked update backoff): dirty local edits hold revision, back off to 300ms with 0 churn, and resume 50ms once unblocked", async () => {
  const html = await loadPanelHtml();
  const ui = [
    { id: "in_note", type: "input", inputType: "text", key: "note", label: "Note", value: "init" },
    { id: "sl_x", type: "slider", key: "x", label: "X", min: 0, max: 100, step: 1, value: 5 },
    { id: "m_x", type: "metric", label: "X", value: { ref: "x" } },
  ];
  const h = await mountPerf(html, {
    job: "job-comb-blocked",
    title: "Combined Blocked Backoff",
    status: "live",
    revision: 0,
    ui,
    state: { note: "init", x: 5 },
  }, { withRaf: true, longPoll: true, fakeClock: true });
  try {
    const root = h.elements.get("ui-root");
    const noteInput = findAll(root, n => n.tagName === "INPUT" && n.getAttribute("type") === "text")[0];
    assert.ok(noteInput);

    // User edits note and slider locally -> flush rAF so local edits are rendered
    noteInput.focus();
    noteInput.value = "local-draft";
    noteInput.dispatch("input");
    h.api.uiSetState("x", 7);
    assert.equal(h.flushRaf(), 1);
    assert.equal(h.api.getState().note, "local-draft");
    assert.equal(h.api.getState().x, 7);

    // 1. Poll receives conflicting authoritative state while local keys are dirty -> blocked, 300ms backoff, 0 churn
    const poll1 = hostCall(h, "read_updates");
    assert.equal(poll1.params.arguments.since, 0);
    const rendersBeforeBlockedState = h.api.getRenderSeq();
    hostReply(h, poll1, {
      patches: [],
      ui,
      state: { note: "server-stale", x: 5 },
      status: "live",
      revision: 3,
    });
    await settle();

    assert.equal(h.api.getRevision(), 0, "blocked state update must not advance revision");
    assert.equal(h.api.getState().note, "local-draft", "dirty local draft must remain intact");
    assert.equal(h.api.getState().x, 7);
    assert.equal(h.api.getRenderSeq(), rendersBeforeBlockedState, "blocked state poll must trigger 0 redundant renders");
    assert.ok(h.scheduledMs().includes(300), "blocked state poll must back off to 300ms");
    assert.ok(!h.scheduledMs().includes(50), "blocked state poll must not spin at 50ms");

    // 2. Next poll (after 300ms) receives a blocked legacy patch targeting dirty slider key x -> still blocked, 300ms backoff, 0 churn
    h.advanceTimers(300);
    await settle();
    const poll2 = hostCall(h, "read_updates");
    assert.equal(poll2.params.arguments.since, 0);
    hostReply(h, poll2, {
      patches: [{ key: "x", label: "X", value: 99, revision: 4 }],
      status: "live",
      revision: 4,
    });
    await settle();

    assert.equal(h.api.getRevision(), 0, "blocked patch must not advance revision");
    assert.equal(h.api.getState().x, 7, "blocked patch must not overwrite dirty local slider state");
    assert.equal(h.api.getRenderSeq(), rendersBeforeBlockedState, "blocked patch poll must trigger 0 redundant renders");
    assert.ok(h.scheduledMs().includes(300), "blocked patch poll must back off to 300ms");
    assert.ok(!h.scheduledMs().includes(50));

    // 3. Flush debounced save_state (250ms), acknowledge rev 5, clear grace window, then poll -> unblocks & returns to 50ms
    h.advanceTimers(250);
    await settle();
    const saveReq = hostCall(h, "save_state");
    assert.ok(saveReq);
    assert.deepEqual(plain(saveReq.params.arguments.state), { note: "local-draft", x: 7 });
    hostReply(h, saveReq, { status: "live", revision: 5 });
    await settle();

    h.advanceClock(1500);
    h.advanceTimers(300);
    await settle();
    const poll3 = hostCall(h, "read_updates");
    assert.equal(poll3.params.arguments.since, 0);
    hostReply(h, poll3, {
      patches: [],
      ui,
      state: { note: "local-draft", x: 7 },
      status: "live",
      revision: 5,
    });
    await settle();

    assert.equal(h.api.getRevision(), 5, "revision must advance once updates are unblocked");
    assert.ok(h.scheduledMs().includes(50), "unblocked poll must return to 50ms cadence");
    assert.ok(!h.scheduledMs().includes(300));
  } finally {
    h.cleanup();
  }
});

test("combined regression (rAF flush after editing JSON and JSX v2 fields): coalesces edits, preserves focus/caret/intermediate numbers, and flushes cleanly on blur", async () => {
  const html = await loadPanelHtml();

  // --- Part A: JSON UI fields (<input type="text">, <textarea>, <input type="number">) ---
  const jsonH = await mountPerf(html, {
    job: "job-raf-json-fields",
    title: "JSON rAF Fields",
    status: "live",
    revision: 0,
    ui: [
      { id: "t_in", type: "input", inputType: "text", key: "name", label: "Name", value: "hello" },
      { id: "a_in", type: "textarea", key: "notes", label: "Notes", value: "line1" },
      { id: "n_in", type: "input", inputType: "number", key: "qty", label: "Qty", min: 0, max: 100, step: 1, value: 7 },
      { id: "out_name", type: "text", text: { ref: "name" } },
      { id: "out_notes", type: "text", text: { ref: "notes" } },
      { id: "out_qty", type: "metric", label: "Qty", value: { ref: "qty" } },
    ],
    state: { name: "hello", notes: "line1", qty: 7 },
  }, { withRaf: true, longPoll: true, fakeClock: true });
  try {
    const root = jsonH.elements.get("ui-root");
    const textField = findAll(root, n => n.tagName === "INPUT" && n.getAttribute("type") === "text")[0];
    const areaField = findAll(root, n => n.tagName === "TEXTAREA")[0];
    const numField = findAll(root, n => n.tagName === "INPUT" && n.getAttribute("type") === "number")[0];
    const outTexts = () => findAll(root, n => n.className === "ui-node ui-text").map(n => n.textContent);
    const outQty = () => findAll(root, n => n.className === "ui-metric-value")[0].textContent;

    // 1. Rapid mid-string edits in JSON text input coalesce into 1 rAF & preserve focus + caret
    textField.focus();
    const seqBeforeText = jsonH.api.getRenderSeq();
    const rafBeforeText = jsonH.getRafStats().scheduled;
    textField.value = "heXllo";
    textField.setSelectionRange(3, 3);
    textField.dispatch("input");
    textField.value = "heXYllo";
    textField.setSelectionRange(4, 4);
    textField.dispatch("input");

    assert.equal(jsonH.api.getRenderSeq(), seqBeforeText, "JSON text edits must defer to rAF");
    assert.equal(jsonH.getRafStats().scheduled - rafBeforeText, 1, "multiple JSON text edits in same frame must coalesce into 1 rAF");
    assert.equal(jsonH.api.isRenderPending(), true);
    assert.equal(jsonH.api.getState().name, "heXYllo");

    const writesBeforeFlush = textField.valueWrites;
    assert.equal(jsonH.flushRaf(), 1);
    assert.equal(jsonH.api.getRenderSeq(), seqBeforeText + 1);
    assert.equal(outTexts()[0], "heXYllo", "rAF flush must render updated dependent text node");
    assert.strictEqual(jsonH.context.document.activeElement, textField, "rAF flush must keep focus on text input");
    assert.equal(textField.value, "heXYllo");
    assert.equal(textField.selectionStart, 4, "rAF flush must preserve mid-string caret");
    assert.equal(textField.selectionEnd, 4);
    assert.equal(textField.valueWrites, writesBeforeFlush, "rAF flush must not rewrite .value on active text input");

    // 2. JSON textarea mid-string edit + rAF flush preserves caret and updates dependent DOM
    areaField.focus();
    const seqBeforeArea = jsonH.api.getRenderSeq();
    areaField.value = "li+ne1";
    areaField.setSelectionRange(3, 3);
    areaField.dispatch("input");
    assert.equal(jsonH.api.getRenderSeq(), seqBeforeArea);
    assert.equal(jsonH.flushRaf(), 1);
    assert.equal(outTexts()[1], "li+ne1");
    assert.strictEqual(jsonH.context.document.activeElement, areaField);
    assert.equal(areaField.selectionStart, 3);

    // 3. JSON number input intermediate "8.0" preserved across rAF flush, and blur before rAF canonicalizes cleanly
    numField.focus();
    const seqBeforeNum = jsonH.api.getRenderSeq();
    numField.value = "8.0";
    numField.setSelectionRange(3, 3);
    numField.dispatch("input");
    assert.equal(jsonH.api.getRenderSeq(), seqBeforeNum);
    assert.equal(jsonH.api.getState().qty, 8);
    assert.equal(jsonH.flushRaf(), 1);
    assert.equal(numField.value, "8.0", "rAF flush must preserve intermediate JSON number text while focused");
    assert.equal(numField.selectionStart, 3);
    assert.equal(outQty(), "8");

    numField.value = "9.0";
    numField.dispatch("input");
    assert.equal(jsonH.api.isRenderPending(), true);
    numField.blur();
    assert.equal(numField.value, "9", "JSON number blur before rAF must canonicalize to latest bound value");
    assert.equal(jsonH.flushRaf(), 1);
    assert.equal(outQty(), "9");

    // 4. After saving & grace window, external model update via follow() syncs focused unedited JSON text input
    jsonH.advanceTimers(250);
    await settle();
    const saveJson = hostCall(jsonH, "save_state");
    hostReply(jsonH, saveJson, { status: "live", revision: 1 });
    await settle();
    jsonH.advanceClock(1500);

    textField.focus();
    const pollJson = hostCall(jsonH, "read_updates");
    hostReply(jsonH, pollJson, { patches: [], state: { name: "model-json" }, status: "complete", revision: 2 });
    await settle();
    assert.equal(textField.value, "model-json");
    assert.equal(outTexts()[0], "model-json");
    assert.strictEqual(jsonH.context.document.activeElement, textField);
  } finally {
    jsonH.cleanup();
  }

  // --- Part B: JSX v2 fields (<Input>, <Textarea>, <NumberInput>) + rAF flush ---
  const compiled = compileCcuiJsx(`
    const [title, setTitle] = useValue("title", "hello");
    const [notes, setNotes] = useValue("notes", "line1");
    const [qty, setQty] = useValue("qty", 7);
    const [count, setCount] = useState(0);
    return (
      <Stack gap={8}>
        <Button label="Burst" onClick={() => { setQty(q => q + 1); setCount(c => c + 1); }} />
        <Input label="Title" valueKey="title" />
        <Textarea label="Notes" valueKey="notes" />
        <NumberInput label="Qty" valueKey="qty" min={0} max={100} step={1} />
        <Text>{String(title) + "|" + String(notes) + "|" + String(qty) + "|" + String(count)}</Text>
      </Stack>
    );
  `, { final: true });
  assert.equal(compiled.ok, true, compiled.error);

  const jsxH = await mountPerf(html, {
    job: "job-raf-jsx-fields",
    title: "JSX rAF Fields",
    status: "live",
    revision: 0,
    program: compiled.program,
    state: { title: "hello", notes: "line1", qty: 7 },
  }, { withRaf: true, longPoll: true, fakeClock: true });
  try {
    const root = jsxH.elements.get("ui-root");
    const btn = findAll(root, n => n.tagName === "BUTTON")[0];
    const jsxInput = findAll(root, n => n.tagName === "INPUT" && n.type === "text")[0];
    const jsxArea = findAll(root, n => n.tagName === "TEXTAREA")[0];
    const jsxNum = findAll(root, n => n.tagName === "INPUT" && n.type === "number")[0];
    const summary = () => findAll(root, n => n.tagName === "P")[0].textContent;
    assert.equal(summary(), "hello|line1|7|0");

    // 1. Rapid onClick state burst coalesces useValue + useState into 1 rAF
    const seqBeforeBurst = jsxH.api.getRenderSeq();
    const rafBeforeBurst = jsxH.getRafStats().scheduled;
    btn.dispatch("click");
    assert.equal(jsxH.api.getRenderSeq(), seqBeforeBurst, "JSX onClick burst must defer to rAF");
    assert.equal(jsxH.getRafStats().scheduled - rafBeforeBurst, 1, "setQty + setCount must coalesce into 1 rAF");
    assert.equal(jsxH.flushRaf(), 1);
    assert.equal(jsxH.api.getRenderSeq(), seqBeforeBurst + 1);
    assert.equal(summary(), "hello|line1|8|1");

    // 2. JSX <Input> rapid mid-string edits coalesce into 1 rAF and preserve focus + caret
    jsxInput.focus();
    const seqBeforeIn = jsxH.api.getRenderSeq();
    const rafBeforeIn = jsxH.getRafStats().scheduled;
    jsxInput.value = "heXllo";
    jsxInput.setSelectionRange(3, 3);
    jsxInput.dispatch("input");
    jsxInput.value = "heXYllo";
    jsxInput.setSelectionRange(4, 4);
    jsxInput.dispatch("input");

    assert.equal(jsxH.api.getRenderSeq(), seqBeforeIn, "JSX <Input> edits must defer to rAF");
    assert.equal(jsxH.getRafStats().scheduled - rafBeforeIn, 1, "rapid JSX <Input> edits must coalesce into 1 rAF");
    const jsxInputWrites = jsxInput.valueWrites;
    assert.equal(jsxH.flushRaf(), 1);
    assert.equal(summary(), "heXYllo|line1|8|1");
    assert.strictEqual(jsxH.context.document.activeElement, jsxInput);
    assert.equal(jsxInput.value, "heXYllo");
    assert.equal(jsxInput.selectionStart, 4, "rAF flush must preserve JSX <Input> caret");
    assert.equal(jsxInput.selectionEnd, 4);
    assert.equal(jsxInput.valueWrites, jsxInputWrites);

    // 3. JSX <Textarea> mid-string edit + rAF flush preserves caret and updates DOM
    jsxArea.focus();
    const seqBeforeArea = jsxH.api.getRenderSeq();
    jsxArea.value = "li+ne1";
    jsxArea.setSelectionRange(3, 3);
    jsxArea.dispatch("input");
    assert.equal(jsxH.api.getRenderSeq(), seqBeforeArea);
    assert.equal(jsxH.flushRaf(), 1);
    assert.equal(summary(), "heXYllo|li+ne1|8|1");
    assert.strictEqual(jsxH.context.document.activeElement, jsxArea);
    assert.equal(jsxArea.selectionStart, 3);

    // 4. JSX <NumberInput> typing intermediate "12.0" batches via rAF AND preserves "12.0" + caret after rAF flush
    jsxNum.focus();
    const seqBeforeNum = jsxH.api.getRenderSeq();
    const rafBeforeNum = jsxH.getRafStats().scheduled;
    jsxNum.value = "12.0";
    jsxNum.setSelectionRange(4, 4);
    jsxNum.dispatch("input");

    assert.equal(jsxH.api.getRenderSeq(), seqBeforeNum, "JSX <NumberInput> edit must batch via rAF instead of forcing sync render");
    assert.equal(jsxH.getRafStats().scheduled - rafBeforeNum, 1);
    assert.equal(jsxH.api.isRenderPending(), true);
    assert.equal(jsxH.api.getState().qty, 12);

    const jsxNumWrites = jsxNum.valueWrites;
    assert.equal(jsxH.flushRaf(), 1);
    assert.equal(jsxH.api.getRenderSeq(), seqBeforeNum + 1);
    assert.equal(summary(), "heXYllo|li+ne1|12|1");
    assert.strictEqual(jsxH.context.document.activeElement, jsxNum);
    assert.equal(jsxNum.value, "12.0", "rAF flush must preserve intermediate JSX <NumberInput> value while focused");
    assert.equal(jsxNum.selectionStart, 4);
    assert.equal(jsxNum.valueWrites, jsxNumWrites);

    // 5. Blurring JSX <NumberInput> BEFORE rAF fires flushes pending render and canonicalizes to "15" (not stale "12")
    jsxNum.value = "15.0";
    jsxNum.dispatch("input");
    assert.equal(jsxH.api.isRenderPending(), true);
    jsxNum.blur();
    assert.equal(jsxH.api.isRenderPending(), false, "blurring JSX field with pending rAF must flush cleanly");
    assert.equal(jsxNum.value, "15", "blurring JSX <NumberInput> before rAF must canonicalize to latest value, not revert to stale prop");
    assert.equal(summary(), "heXYllo|li+ne1|15|1");

    // 6. Blurring JSX <Input> BEFORE rAF fires preserves edited value instead of reverting to stale latestPropVal
    jsxInput.focus();
    jsxInput.value = "final-title";
    jsxInput.dispatch("input");
    assert.equal(jsxH.api.isRenderPending(), true);
    jsxInput.blur();
    assert.equal(jsxH.api.isRenderPending(), false);
    assert.equal(jsxInput.value, "final-title", "blurring JSX <Input> before rAF must not revert to pre-edit prop");
    assert.equal(summary(), "final-title|li+ne1|15|1");

    // 7. Same-frame <NumberInput> edit + subsequent button onClick mutating same key before rAF syncs button value cleanly
    jsxNum.focus();
    jsxNum.value = "20.0";
    jsxNum.dispatch("input");
    assert.equal(jsxH.api.getState().qty, 20);
    btn.dispatch("click"); // increments qty 20 -> 21 in same frame before rAF
    assert.equal(jsxH.flushRaf(), 1);
    assert.equal(jsxH.api.getState().qty, 21);
    assert.equal(jsxNum.value, "21", "later same-frame event updating bound key must not be suppressed by earlier pendingInput");
    assert.equal(summary(), "final-title|li+ne1|21|2");

    // 8. After saving & grace window, external model update via follow() syncs focused unedited JSX <Input>
    jsxH.advanceTimers(250);
    await settle();
    const saveJsx = hostCall(jsxH, "save_state");
    assert.ok(saveJsx);
    hostReply(jsxH, saveJsx, { status: "live", revision: 1 });
    await settle();
    jsxH.advanceClock(1500);

    jsxInput.focus();
    const pollJsx = hostCall(jsxH, "read_updates");
    hostReply(jsxH, pollJsx, { patches: [], program: compiled.program, state: { title: "model-jsx" }, status: "complete", revision: 2 });
    await settle();
    assert.equal(jsxInput.value, "model-jsx");
    assert.equal(summary(), "model-jsx|li+ne1|21|2");
    assert.strictEqual(jsxH.context.document.activeElement, jsxInput);
    assert.equal(hostCalls(jsxH, "save_state").length, 1);
  } finally {
    jsxH.cleanup();
  }
});

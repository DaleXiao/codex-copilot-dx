import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { compileCcuiJsx } from "../src/ccui/compiler.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import {
  createStandaloneSandbox,
  createV2PanelHarness as createPanelHarness,
  findAll,
  hostCall,
  hostReply,
  loadPanelHtml,
  publish,
  settle,
} from "../test-support/ccui-harness.mjs";

const require = createRequire(import.meta.url);
const sharedCore = require("../src/ccui/shared-core.cjs");

async function mountJsx(jsx, initialState = {}, extraOptions = {}) {
  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Fix Test" });
  const proj = panels.projection();
  proj.event("response.output_text.delta", {
    delta: `\`\`\`ccui-jsx ${job}\n${jsx}\n\`\`\`\n`,
  });
  proj.finish("complete");
  if (Object.keys(initialState).length) {
    panels.saveState(job, initialState);
  }
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html, extraOptions);
  const snap = panels.read(job, 0);
  assert.ok(snap.program, `program did not compile: ${JSON.stringify(snap)}`);
  harness.postFromParent({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: { structuredContent: { job, title: "Fix Test", ...snap } },
  });
  await settle();
  const root = harness.elements.get("ui-root");
  return { panels, job, harness, root, snap };
}

test("B4 & B13: Chart line/area/scatter places overlay before circle dots so clicks work, hover works, and CSS rules exist", async () => {
  // B13: panel.html <style> defines legend/swatch/tooltip classes using theme tokens
  const html = fs.readFileSync(path.resolve("src/ccui/panel.html"), "utf8");
  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(styleMatch, "panel.html should contain a <style> block");
  const css = styleMatch[1];
  assert.match(css, /\.ui-chart-legend-btn\s*\{[^}]*var\(--surface\)/);
  assert.match(css, /\.ui-chart-legend-btn\[data-muted="true"\]\s*\{[^}]*var\(--muted\)/);
  assert.match(css, /\.ui-chart-swatch\s*\{/);
  assert.match(css, /\.ui-tooltip-wrap\s*\{/);

  // B4: overlay precedes dots in SVG DOM order; clicking dot fires onSelect once; svg pointermove/leave updates tooltip & guide
  for (const kind of ["line", "area", "scatter"]) {
    const { harness, root } = await mountJsx(`
      const [picked, setPicked] = useState("none");
      return (
        <Stack>
          <Text>{picked}</Text>
          <Chart
            kind="${kind}"
            labels={["Jan", "Feb", "Mar"]}
            series={[{ label: "Sales", values: [10, 25, 18] }]}
            onSelect={pt => setPicked(pt.label + ":" + pt.value)}
          />
        </Stack>
      );
    `);
    try {
      const svg = findAll(root, el => el.tagName === "SVG")[0];
      assert.ok(svg, `${kind}: svg should render`);
      const kids = svg.children;
      const overlayIdx = kids.findIndex(el => el.tagName === "RECT" && el.getAttribute("fill") === "transparent");
      const firstDotIdx = kids.findIndex(el => el.tagName === "CIRCLE" && el.getAttribute("class") === "ui-series-point");
      const guide = kids.find(el => el.tagName === "LINE" && el.getAttribute("pointer-events") === "none");
      assert.ok(overlayIdx >= 0, `${kind}: transparent overlay rect should exist`);
      assert.ok(firstDotIdx > overlayIdx, `${kind}: circle dots must be appended AFTER overlay (${firstDotIdx} > ${overlayIdx})`);
      assert.ok(guide, `${kind}: hover guide should have pointer-events=none`);

      // Click second data point dot
      const dots = kids.filter(el => el.tagName === "CIRCLE" && el.getAttribute("class") === "ui-series-point");
      assert.equal(dots.length, 3);
      dots[1].dispatch("click");
      await settle();
      const texts = findAll(root, el => el.className.includes("ui-text")).map(el => el.textContent);
      assert.ok(texts.includes("Feb:25"), `${kind}: clicking dot should trigger onSelect`);

      // Hover on svg shows tooltip and guide; pointerleave hides both
      const tip = findAll(root, el => el.className === "ui-chart-tooltip")[0];
      assert.equal(tip.hidden, true);
      svg.dispatch("pointermove", { clientX: 300 });
      assert.equal(tip.hidden, false);
      assert.equal(guide.getAttribute("visibility"), "visible");
      svg.dispatch("pointerleave");
      assert.equal(tip.hidden, true);
      assert.equal(guide.getAttribute("visibility"), "hidden");
    } finally {
      harness.cleanup();
    }
  }
});

test("B9: compiler static ranges validate bounds & omit conflicting/conditional sliders; runtime clears stale dynamic ranges and detects setter wrappers; slider aligns effectiveMax & decimal formatting", async () => {
  // 1. Single unconditional valid slider keeps static range
  const okSingle = compileCcuiJsx(`
    const [x, setX] = useValue("x", 5);
    return <Slider label="X" value={x} onChange={setX} min={0} max={10} step={2} />;
  `, { final: true });
  assert.equal(okSingle.ok, true);
  assert.deepEqual(okSingle.program.ranges, [{ key: "x", min: 0, max: 10, step: 2 }]);

  // 2. Invalid static bounds are excluded (min >= max, step <= 0, step > max - min, |bound| > 1e12)
  const badBounds = compileCcuiJsx(`
    const [a, setA] = useValue("a", 0);
    const [b, setB] = useValue("b", 0);
    const [c, setC] = useValue("c", 0);
    const [d, setD] = useValue("d", 0);
    return (
      <Stack>
        <Slider value={a} onChange={setA} min={10} max={5} step={1} />
        <Slider value={b} onChange={setB} min={0} max={10} step={0} />
        <Slider value={c} onChange={setC} min={0} max={10} step={20} />
        <Slider value={d} onChange={setD} min={0} max={2e12} step={1} />
      </Stack>
    );
  `, { final: true });
  assert.equal(badBounds.ok, true);
  assert.equal(badBounds.program.ranges, undefined);

  // 3. Conditional sliders & conflicting duplicate sliders omit static range for shared key, while preserving unrelated valid slider
  const condCompiled = compileCcuiJsx(`
    const [mode, setMode] = useValue("mode", "small");
    const [val, setVal] = useValue("val", 5);
    const [fixed, setFixed] = useValue("fixed", 2);
    return (
      <Stack>
        {mode === "small"
          ? <Slider label="Small" value={val} onChange={v => setVal(v)} min={0} max={10} step={1} />
          : <Slider label="Large" value={val} onChange={v => setVal(Number(v))} min={0} max={100} step={5} />}
        <Slider label="Fixed" value={fixed} onChange={setFixed} min={0} max={10} step={1} />
      </Stack>
    );
  `, { final: true });
  assert.equal(condCompiled.ok, true);
  assert.deepEqual(condCompiled.program.ranges, [{ key: "fixed", min: 0, max: 10, step: 1 }]);

  const conflictCompiled = compileCcuiJsx(`
    const [x, setX] = useValue("x", 5);
    return (
      <Stack>
        <Slider value={x} onChange={setX} min={0} max={10} step={1} />
        <Slider value={x} onChange={setX} min={0} max={100} step={1} />
      </Stack>
    );
  `, { final: true });
  assert.equal(conflictCompiled.ok, true);
  assert.equal(conflictCompiled.program.ranges, undefined);

  // 4. Runtime dynamic ranges: clearRanges clears stale bounds on branch switch & unmount; detects simple wrapper & valueKey
  const dynCompiled = compileCcuiJsx(`
    const [mode, setMode] = useValue("mode", "a");
    const [val, setVal] = useValue("val", 5);
    return (
      <Stack>
        {mode === "a" ? <Slider label="A" value={val} onChange={v => setVal(v)} min={0} max={10} step={1} /> : null}
        {mode === "b" ? <Slider label="B" valueKey="val" min={0} max={100} step={5} /> : null}
      </Stack>
    );
  `, { final: true });
  assert.equal(dynCompiled.ok, true);

  const sb = createStandaloneSandbox();
  const state = new Map([["mode", "a"], ["val", 5]]);
  const ranges = new Map();
  let clearCount = 0;
  const inst = sb.ctx.__ccuiSandbox.createInstance({
    readValue: k => state.get(k),
    writeValue: (k, v) => state.set(k, v),
    onAction: () => {},
    onRerender: () => {},
    registerRange: (k, spec) => ranges.set(k, spec),
    clearRanges: () => { clearCount++; ranges.clear(); },
  });

  assert.equal(inst.evaluate(dynCompiled.program).ok, true);
  assert.deepEqual({ ...ranges.get("val") }, { min: 0, max: 10, step: 1 });
  assert.equal(clearCount, 1);

  state.set("mode", "b");
  assert.equal(inst.evaluate(dynCompiled.program).ok, true);
  assert.deepEqual({ ...ranges.get("val") }, { min: 0, max: 100, step: 5 });
  assert.equal(clearCount, 2);

  state.set("mode", "none");
  assert.equal(inst.evaluate(dynCompiled.program).ok, true);
  assert.equal(ranges.has("val"), false);
  assert.equal(clearCount, 3);

  // 5. Primitives slider: effectiveMax alignment (min=0, max=10, step=3 -> max="9") & step-grid decimal formatting
  const { harness, root } = await mountJsx(`
    const [a, setA] = useValue("a", 6);
    const [b, setB] = useValue("b", 0.0000123);
    return (
      <Stack>
        <Slider label="Grid" value={a} onChange={setA} min={0} max={10} step={3} />
        <Slider label="Fine" value={b} onChange={setB} min={0} max={0.0001} step={0.0000001} />
      </Stack>
    );
  `);
  try {
    const sliders = findAll(root, el => el.tagName === "INPUT" && el.type === "range");
    const outputs = findAll(root, el => el.tagName === "OUTPUT");
    assert.equal(sliders.length, 2);
    assert.equal(sliders[0].max, "9", "slider max should align to reachable effectiveMax (9)");
    assert.equal(outputs[0].textContent, "6");
    assert.equal(outputs[1].textContent, "0.0000123", "slider output should preserve 7-decimal step precision");
  } finally {
    harness.cleanup();
  }
});

test("B10: useInterval reconciles without starvation, program switch clears stale slots, and composite widget state is isolated from user useState", () => {
  // 1. useInterval keeps existing interval handle across re-renders with same delay, updates fn ref, recreates on delay change, clears on error/reset/dispose
  const timerCompiled = compileCcuiJsx(`
    const [delay, setDelay] = useValue("delay", 200);
    const [tickCount, setTickCount] = useValue("ticks", 0);
    const [extra, setExtra] = useValue("extra", 0);
    useInterval(() => setTickCount(tickCount + 1), delay);
    return <Text>{tickCount + ":" + extra}</Text>;
  `, { final: true });
  assert.equal(timerCompiled.ok, true);
  const sb = createStandaloneSandbox({ initialState: { delay: 200, ticks: 0, extra: 0 } });
  assert.equal(sb.instance.evaluate(timerCompiled.program).ok, true);
  assert.equal(sb.intervals.length, 1);
  assert.equal(sb.intervals[0].ms, 200);
  assert.equal(sb.intervals[0].cleared, false);

  // Re-render due to unrelated state change MUST NOT clear or recreate the interval
  sb.state.set("extra", 1);
  assert.equal(sb.instance.evaluate(timerCompiled.program).ok, true);
  assert.equal(sb.intervals.length, 1, "unchanged delay should reuse existing interval without recreating");
  assert.equal(sb.intervals[0].cleared, false);

  // Callback ref sees latest closure state across re-renders
  sb.state.set("ticks", 41);
  assert.equal(sb.instance.evaluate(timerCompiled.program).ok, true);
  sb.intervals[0].fn();
  assert.equal(sb.state.get("ticks"), 42);

  // Changing delay tears down old interval and creates new one
  sb.state.set("delay", 500);
  assert.equal(sb.instance.evaluate(timerCompiled.program).ok, true);
  assert.equal(sb.intervals.length, 2);
  assert.equal(sb.intervals[0].cleared, true);
  assert.equal(sb.intervals[1].ms, 500);
  assert.equal(sb.intervals[1].cleared, false);

  // Error during evaluate clears active timers
  const failing = compileCcuiJsx(`const x = null; return <Text>{x.foo()}</Text>;`, { final: true });
  assert.equal(failing.ok, true);
  const failRes = sb.instance.evaluate(failing.program);
  assert.equal(failRes.ok, false);
  assert.equal(sb.intervals[1].cleared, true);

  // Dispose clears active timers
  assert.equal(sb.instance.evaluate(timerCompiled.program).ok, true);
  const latestTimer = sb.intervals.at(-1);
  assert.equal(latestTimer.cleared, false);
  sb.instance.dispose();
  assert.equal(latestTimer.cleared, true);

  // 2. Program switch clears memoSlots (always) and localSlots (on finalized program replacement), preserves localSlots across streaming refinement
  const progA = compileCcuiJsx(`
    const [n, setN] = useState(10);
    const computed = useMemo(() => "from-A:" + n, [n]);
    return <Stack><Text>{computed}</Text><Button label="Inc" onClick={() => setN(n + 1)} /></Stack>;
  `, { final: true }).program;
  const progB = compileCcuiJsx(`
    const [n, setN] = useState(99);
    const computed = useMemo(() => "from-B:" + n, [n]);
    return <Text>{computed}</Text>;
  `, { final: true }).program;
  const sbSwap = createStandaloneSandbox();
  const rA1 = sbSwap.instance.evaluate(progA);
  assert.equal(rA1.ok, true);
  // Click button to mutate localSlot[0] from 10 -> 11
  rA1.tree[0].children[1].props.onClick();
  const rA2 = sbSwap.instance.evaluate(progA);
  assert.equal(rA2.tree[0].children[0].props.text, "from-A:11");

  // Switching to a different finalized program clears BOTH memoSlots and localSlots
  const rB = sbSwap.instance.evaluate(progB);
  assert.equal(rB.ok, true);
  assert.equal(rB.tree[0].props.text, "from-B:99");

  // Streaming refinement preserves localSlots while clearing stale memoSlots
  const stream1 = compileCcuiJsx(`
    const [n, setN] = useState(1);
    const m = useMemo(() => "stream-1:" + n, [n]);
    <Stack><Text>{m}</Text><Button label="Inc" onClick={() => setN(n + 1)} />
  `, { final: false }).program;
  assert.equal(stream1.streaming, true);
  assert.equal(stream1.final, false);
  const stream2 = compileCcuiJsx(`
    const [n, setN] = useState(1);
    const m = useMemo(() => "stream-2:" + n, [n]);
    return <Stack><Text>{m}</Text></Stack>;
  `, { final: true }).program;
  const sbStream = createStandaloneSandbox();
  const rs1 = sbStream.instance.evaluate(stream1);
  rs1.tree[0].children[1].props.onClick();
  const rs2 = sbStream.instance.evaluate(stream2);
  assert.equal(rs2.ok, true);
  assert.equal(rs2.tree[0].children[0].props.text, "stream-2:2", "streaming refinement should keep localSlots and recompute memoSlots");

  // 3. Conditional Modal / Accordion / Carousel never shifts user useState or sibling composite widget state
  const widgetProg = compileCcuiJsx(`
    const [showFirst, setShowFirst] = useState(false);
    const [counter, setCounter] = useState(0);
    return (
      <Stack>
        <Button label="ToggleFirst" onClick={() => setShowFirst(!showFirst)} />
        <Button label="Bump" onClick={() => setCounter(counter + 1)} />
        {showFirst ? <Modal title="Warn"><Text>Body</Text></Modal> : null}
        {showFirst ? <Accordion title="First"><Text>A</Text></Accordion> : null}
        <Accordion title="Second"><Text>B</Text></Accordion>
        <Text>{"count=" + counter}</Text>
      </Stack>
    );
  `, { final: true }).program;
  const sbW = createStandaloneSandbox();
  let rw = sbW.instance.evaluate(widgetProg);
  assert.equal(rw.ok, true);
  // Bump user counter -> 1, open Second accordion
  rw.tree[0].children[1].props.onClick();
  rw.tree[0].children[2].props.onToggle(true);
  rw = sbW.instance.evaluate(widgetProg);
  assert.equal(rw.tree[0].children[2].props.open, true, "Second accordion should be open");
  assert.equal(rw.tree[0].children[3].props.text, "count=1");

  // Now conditionally mount Modal + First Accordion BEFORE Second Accordion
  rw.tree[0].children[0].props.onClick();
  rw = sbW.instance.evaluate(widgetProg);
  assert.equal(rw.ok, true);
  // children: [ToggleFirst, Bump, Modal, First Accordion, Second Accordion, Text]
  assert.equal(rw.tree[0].children[2].props.open, false, "newly mounted Modal starts closed");
  assert.equal(rw.tree[0].children[3].props.open, false, "newly mounted First accordion starts closed");
  assert.equal(rw.tree[0].children[4].props.open, true, "Second accordion keeps its open state");
  assert.equal(rw.tree[0].children[5].props.text, "count=1", "user useState counter is undisturbed");
});

test("B15: unicode/hex escapes, multi-declarator for loops, tryArrow backtracking/errors, member ++/--, Checkbox/Switch/ToggleButton valueKey, EditableList clean items", async () => {
  // 1. \xHH, \uHHHH, \u{H+} in strings, template literals, JSX props, and JSX text
  const escCompiled = compileCcuiJsx(`
    const s = "\\x41\\u0042\\u{1F600}";
    const t = \`\\x43\\u0044\\u{1F680}\`;
    return (
      <Stack>
        <Text>{s + "|" + t}</Text>
        <Badge label="\\x58\\u0059\\u{1F525}" />
        <Text>\\x48i \\u0057orld \\u{2728}</Text>
      </Stack>
    );
  `, { final: true });
  assert.equal(escCompiled.ok, true, escCompiled.error);
  const sbEsc = createStandaloneSandbox();
  const escRes = sbEsc.instance.evaluate(escCompiled.program);
  assert.equal(escRes.ok, true, escRes.error);
  assert.equal(escRes.tree[0].children[0].props.text, "AB\u{1F600}|CD\u{1F680}");
  assert.equal(escRes.tree[0].children[1].props.text, "XY\u{1F525}");
  assert.equal(escRes.tree[0].children[2].props.text, "Hi World \u{2728}");

  // Invalid hex/unicode escapes in strings fail compilation
  assert.equal(compileCcuiJsx(`const a = "\\xZZ"; return <Text>{a}</Text>;`, { final: true }).ok, false);
  assert.equal(compileCcuiJsx(`const a = "\\u{110000}"; return <Text>{a}</Text>;`, { final: true }).ok, false);

  // 2. Multi-declarator let/const and for (let i = 0, n = arr.length; i < n; i++) with comma updates
  const forCompiled = compileCcuiJsx(`
    const arr = [10, 20, 30, 40];
    let sum = 0, count = 0;
    for (let i = 0, n = arr.length; i < n; i++, count++) {
      sum += arr[i];
    }
    return <Text>{sum + "/" + count}</Text>;
  `, { final: true });
  assert.equal(forCompiled.ok, true, forCompiled.error);
  const sbFor = createStandaloneSandbox();
  const forRes = sbFor.instance.evaluate(forCompiled.program);
  assert.equal(forRes.ok, true, forRes.error);
  assert.equal(forRes.tree[0].props.text, "100/4");

  // 3. tryArrow: restores ctx on backtrack before =>, and does NOT swallow body syntax/security errors after =>
  const backtrack = compileCcuiJsx(`
    const a = 2, b = 3;
    const sum = (a + b) * 4;
    return <Text>{sum}</Text>;
  `, { final: true });
  assert.equal(backtrack.ok, true);
  assert.deepEqual(backtrack.program.keys, []);

  // Speculative default-param expression inside parens that turns out NOT to be an arrow must NOT leak keys/components
  const specLeak = compileCcuiJsx(`
    const f = x => x;
    const r = (f(1), 2);
    return <Text>{r}</Text>;
  `, { final: true });
  assert.equal(specLeak.ok, false);

  const arrowSecErr = compileCcuiJsx(`
    const fn = (x) => window.location;
    return <Text>hi</Text>;
  `, { final: true });
  assert.equal(arrowSecErr.ok, false);
  assert.match(arrowSecErr.error, /Disallowed identifier: window/);

  const arrowSyntaxErr = compileCcuiJsx(`
    const fn = (x) => { const y = ; return y; };
    return <Text>hi</Text>;
  `, { final: true });
  assert.equal(arrowSyntaxErr.ok, false);
  assert.doesNotMatch(arrowSyntaxErr.error, /Unexpected token "=>"/);

  // 4. Member ++/-- (prefix & postfix, single evaluation, security guards)
  const incCompiled = compileCcuiJsx(`
    const obj = { n: 5 };
    const arr = [10, 20];
    let idx = 0;
    const a = obj.n++;
    const b = ++obj.n;
    const c = arr[idx++]++;
    const d = --arr[1];
    return <Text>{[a, b, obj.n, c, arr[0], d, arr[1], idx].join(",")}</Text>;
  `, { final: true });
  assert.equal(incCompiled.ok, true, incCompiled.error);
  const sbInc = createStandaloneSandbox();
  const incRes = sbInc.instance.evaluate(incCompiled.program);
  assert.equal(incRes.ok, true, incRes.error);
  assert.equal(incRes.tree[0].props.text, "5,7,7,10,11,19,19,1");

  // Member ++/-- security invariants: forbidden prop, read-only/host object, optional chain
  assert.equal(compileCcuiJsx(`const o = {}; o.__proto__++; return <Text>x</Text>;`, { final: true }).ok, false);
  const frozenHost = compileCcuiJsx(`Math.PI++; return <Text>x</Text>;`, { final: true });
  assert.equal(frozenHost.ok, true);
  assert.equal(createStandaloneSandbox().instance.evaluate(frozenHost.program).ok, false);
  const optChain = compileCcuiJsx(`const o = { n: 1 }; o?.n++; return <Text>x</Text>;`, { final: true });
  assert.equal(optChain.ok, true);
  assert.equal(createStandaloneSandbox().instance.evaluate(optChain.program).ok, false);

  // 5. Checkbox / Switch / ToggleButton with valueKey read live state instead of default checked/pressed prop
  const boolCompiled = compileCcuiJsx(`
    return (
      <Stack>
        <Checkbox label="C" valueKey="c" checked={true} />
        <Switch label="S" valueKey="s" checked={true} />
        <ToggleButton label="T" valueKey="t" pressed={true} />
      </Stack>
    );
  `, { final: true });
  assert.equal(boolCompiled.ok, true);
  const sbBool = createStandaloneSandbox({ initialState: { c: false, s: false, t: false } });
  const boolRes = sbBool.instance.evaluate(boolCompiled.program);
  assert.equal(boolRes.ok, true);
  assert.equal(boolRes.tree[0].children[0].props.value, false, "Checkbox with valueKey should read live state false");
  assert.equal(boolRes.tree[0].children[1].props.value, false, "Switch with valueKey should read live state false");
  assert.equal(boolRes.tree[0].children[2].props.pressed, false, "ToggleButton with valueKey should read live state false");

  // 6. EditableList toggling done produces clean { id, text, done } accepted by server save_state (uiBoundedListItem)
  const { panels, job, harness, root } = await mountJsx(`
    const [items, setItems] = useValue("todos", [{ id: "1", text: "Ship PR", done: false, extra: "disallowed" }]);
    return <EditableList value={items} onChange={setItems} />;
  `);
  try {
    const chk = findAll(root, el => el.tagName === "INPUT" && el.type === "checkbox")[0];
    assert.ok(chk);
    chk.checked = true;
    chk.dispatch("change");
    await settle();
    for (const ms of harness.scheduledMs()) harness.advanceTimers(ms);
    await settle();
    const saveReq = hostCall(harness, "save_state");
    assert.ok(saveReq, "toggling EditableList item should trigger save_state");
    const savedTodos = JSON.parse(JSON.stringify(saveReq.params.arguments.state.todos));
    assert.deepEqual(savedTodos, [{ id: "1", text: "Ship PR", done: true }]);
    // Confirm server-side saveState rejects extra keys and accepts EditableList's cleaned item shape
    assert.throws(() => panels.saveState(job, { todos: [{ id: "1", text: "Ship PR", done: true, extra: "disallowed" }] }));
    const serverRes = panels.saveState(job, JSON.parse(JSON.stringify(saveReq.params.arguments.state)));
    assert.equal(serverRes.status, "complete");
    assert.deepEqual(panels.read(job, 0).state.todos, [{ id: "1", text: "Ship PR", done: true }]);
    hostReply(harness, saveReq, serverRes);
    await settle();
  } finally {
    harness.cleanup();
  }
});

test("B16: DataTable preserves search/sort/page on selectedRow update, Diagram uses unique marker IDs & layers cycles, NumberInput & box/field/switcher/radio fixes", async () => {
  // 1. DataTable preserves search, sort, and page when selectedRow changes
  const { harness: dtHarness, root: dtRoot } = await mountJsx(`
    const [sel, setSel] = useState(null);
    const rows = [
      { name: "Alpha-1", score: 10 },
      { name: "Alpha-2", score: 30 },
      { name: "Alpha-3", score: 20 },
      { name: "Alpha-4", score: 40 },
      { name: "Beta-1", score: 99 },
    ];
    return (
      <DataTable
        label="Scores"
        searchable={true}
        sortable={true}
        pageSize={2}
        columns={[{ key: "name", label: "Name" }, { key: "score", label: "Score" }]}
        rows={rows}
        selectedRow={sel}
        onSelect={(row, idx) => setSel(idx)}
      />
    );
  `);
  try {
    const search = findAll(dtRoot, el => el.className === "ui-table-search")[0];
    search.value = "Alpha";
    search.dispatch("input");

    // Sort by Score ascending -> Alpha-1(10), Alpha-3(20) on page 1; Alpha-2(30), Alpha-4(40) on page 2
    const sortBtns = findAll(dtRoot, el => el.className === "ui-sort-btn");
    sortBtns[1].dispatch("click");
    assert.match(findAll(dtRoot, el => el.className === "ui-sort-btn")[1].textContent, /▲/);

    // Navigate to page 2
    const nextBtn = findAll(dtRoot, el => el.tagName === "BUTTON" && el.textContent === "→")[0];
    nextBtn.dispatch("click");
    const pagerText = () => findAll(dtRoot, el => el.className === "ui-table-pager")[0].children.map(c => c.textContent).join(" ");
    assert.match(pagerText(), /2 \/ 2/);

    // Click first visible row on page 2 (Alpha-2, origIdx 1) -> triggers selectedRow state update
    const page2Rows = findAll(dtRoot, el => el.tagName === "TR").slice(1);
    assert.equal(page2Rows.length, 2);
    assert.match(page2Rows[0].children[0].textContent, /Alpha-2/);
    page2Rows[0].dispatch("click");
    await settle();

    // Verify search query, sort order, page 2, and exact TR DOM node are preserved, and dataset.selected is updated in-place!
    assert.equal(findAll(dtRoot, el => el.className === "ui-table-search")[0].value, "Alpha");
    assert.match(findAll(dtRoot, el => el.className === "ui-sort-btn")[1].textContent, /▲/);
    assert.match(pagerText(), /2 \/ 2/);
    const page2RowsAfter = findAll(dtRoot, el => el.tagName === "TR").slice(1);
    assert.equal(page2RowsAfter[0], page2Rows[0], "DataTable row DOM should update in-place without full rebuild");
    assert.equal(page2RowsAfter[0].dataset.selected, "true");
    assert.equal(page2RowsAfter[1].dataset.selected, undefined);
  } finally {
    dtHarness.cleanup();
  }

  // 2. Diagram: unique marker IDs across instances + progressive cycle layering (A -> B <-> C -> D)
  const { harness: diagHarness, root: diagRoot } = await mountJsx(`
    return (
      <Stack>
        <Diagram
          direction="LR"
          nodes={[{ id: "A", label: "A" }, { id: "B", label: "B" }, { id: "C", label: "C" }, { id: "D", label: "D" }]}
          edges={[{ from: "A", to: "B" }, { from: "B", to: "C" }, { from: "C", to: "B" }, { from: "C", to: "D" }]}
        />
        <Diagram
          direction="LR"
          nodes={[{ id: "X", label: "X" }, { id: "Y", label: "Y" }]}
          edges={[{ from: "X", to: "Y" }]}
        />
      </Stack>
    );
  `);
  try {
    const markers = findAll(diagRoot, el => el.tagName === "MARKER");
    assert.equal(markers.length, 2);
    const id1 = markers[0].getAttribute("id");
    const id2 = markers[1].getAttribute("id");
    assert.ok(id1 && id2 && id1 !== id2, `marker IDs must be unique (${id1} vs ${id2})`);

    const svgs = findAll(diagRoot, el => el.tagName === "SVG");
    const path1 = findAll(svgs[0], el => el.tagName === "PATH" && el.getAttribute("marker-end"))[0];
    const path2 = findAll(svgs[1], el => el.tagName === "PATH" && el.getAttribute("marker-end"))[0];
    assert.equal(path1.getAttribute("marker-end"), `url(#${id1})`);
    assert.equal(path2.getAttribute("marker-end"), `url(#${id2})`);

    // Check cycle nodes A, B, C, D have strictly progressive X positions in LR diagram
    const rects = findAll(svgs[0], el => el.tagName === "RECT");
    assert.equal(rects.length, 4);
    const xs = rects.map(r => Number(r.getAttribute("x")));
    assert.ok(xs[0] < xs[1] && xs[1] < xs[2] && xs[2] < xs[3], `cycle nodes A->B<->C->D should progress across layers: ${xs.join(", ")}`);
  } finally {
    diagHarness.cleanup();
  }

  // 3. NumberInput: step <= 0 defaults to 1, decimal-safe math without .toFixed(8), no mid-keystroke clamp, clamps on blur
  const { harness: numHarness, root: numRoot } = await mountJsx(`
    const [a, setA] = useValue("a", 0.1);
    const [b, setB] = useValue("b", 2000);
    const [c, setC] = useValue("c", 5);
    return (
      <Stack>
        <NumberInput label="Dec" value={a} onChange={setA} step={0.2} />
        <NumberInput label="Range" value={b} onChange={setB} min={1000} max={5000} step={100} />
        <NumberInput label="BadStep" value={c} onChange={setC} step={-3} />
      </Stack>
    );
  `);
  try {
    const inputs = findAll(numRoot, el => el.tagName === "INPUT" && el.type === "number");
    const incBtns = findAll(numRoot, el => el.tagName === "BUTTON" && el.textContent === "+");
    const decBtns = findAll(numRoot, el => el.tagName === "BUTTON" && el.textContent === "−");

    // 0.1 + 0.2 === 0.3 (exact decimal math)
    incBtns[0].dispatch("click");
    await settle();
    assert.equal(inputs[0].value, "0.3");

    // Negative step defaults to 1 (+ increments 5 -> 6, - decrements 6 -> 5)
    incBtns[2].dispatch("click");
    await settle();
    assert.equal(inputs[2].value, "6");
    decBtns[2].dispatch("click");
    await settle();
    assert.equal(inputs[2].value, "5");

    // Typing prefix "3" when min=1000 does NOT clamp mid-keystroke; finishing "3500" commits 3500; blurring "3" clamps to 1000
    inputs[1].focus();
    inputs[1].value = "3";
    inputs[1].dispatch("input");
    await settle();
    assert.equal(inputs[1].value, "3", "mid-keystroke prefix must not be clamped");

    inputs[1].value = "3500";
    inputs[1].dispatch("input");
    await settle();
    assert.equal(inputs[1].value, "3500");

    inputs[1].value = "3";
    inputs[1].dispatch("input");
    await settle();
    inputs[1].blur();
    inputs[1].dispatch("blur");
    await settle();
    assert.equal(inputs[1].value, "1000", "out-of-range numeric draft should clamp to min on blur");
  } finally {
    numHarness.cleanup();
  }

  // 4. box/field style & attr cleanup, align allowlist, tabs role/aria-disabled, radio fieldset disabled, typed option keys
  const { harness: primHarness, root: primRoot } = await mountJsx(`
    const [rich, setRich] = useState(true);
    const [tab, setTab] = useState(1);
    const [rad, setRad] = useState("1");
    return (
      <Stack>
        <Button label="Flip" onClick={() => setRich(!rich)} />
        <Row
          gap={rich ? 12 : undefined}
          align={rich ? "center" : "javascript:alert(1)"}
          justify={rich ? "between" : undefined}
          wrap={rich ? false : true}
        >
          <Input
            label="F"
            type="number"
            value="5"
            placeholder={rich ? "Enter" : undefined}
            min={rich ? 1 : undefined}
            max={rich ? 10 : undefined}
            step={rich ? 2 : undefined}
            onChange={() => {}}
          />
        </Row>
        <Tabs
          items={[{ label: "NumOne", value: 1 }, { label: "StrOne", value: "1" }, { label: "Off", value: 2, disabled: true }]}
          value={tab}
          onChange={setTab}
        />
        <RadioGroup
          label="Choice"
          disabled={rich}
          options={[{ label: "Num", value: 1 }, { label: "Str", value: "1" }]}
          value={rad}
          onChange={setRad}
        />
      </Stack>
    );
  `);
  try {
    const row = findAll(primRoot, el => el.className.includes("ui-row"))[0];
    const inp = findAll(primRoot, el => el.tagName === "INPUT" && el.type === "number")[0];
    assert.equal(row.style.gap, "12px");
    assert.equal(row.style.alignItems, "center");
    assert.equal(row.style.justifyContent, "space-between");
    assert.equal(row.style.flexWrap, "nowrap");
    assert.equal(inp.placeholder, "Enter");
    assert.equal(inp.min, "1");
    assert.equal(inp.max, "10");
    assert.equal(inp.step, "2");

    // Tabs have role="tab", aria-disabled on disabled item, and distinct buttons for 1 vs "1"
    const tabBtns = findAll(primRoot, el => el.getAttribute("role") === "tab");
    assert.equal(tabBtns.length, 3);
    assert.equal(tabBtns[0].getAttribute("aria-selected"), "true");
    assert.equal(tabBtns[1].getAttribute("aria-selected"), "false");
    assert.equal(tabBtns[2].getAttribute("aria-disabled"), "true");
    assert.equal(tabBtns[0].getAttribute("aria-disabled"), null);

    // Click string "1" tab -> selects "1" (not numeric 1)
    tabBtns[1].dispatch("click");
    await settle();
    assert.equal(tabBtns[0].getAttribute("aria-selected"), "false");
    assert.equal(tabBtns[1].getAttribute("aria-selected"), "true");

    // Radio fieldset disabled + typed option keys (1 vs "1")
    const fieldset = findAll(primRoot, el => el.tagName === "FIELDSET")[0];
    assert.equal(fieldset.disabled, true);
    const radios = findAll(fieldset, el => el.tagName === "INPUT" && el.type === "radio");
    assert.equal(radios.length, 2);
    assert.equal(radios[0].checked, false);
    assert.equal(radios[1].checked, true);

    // Flip rich -> false: removed styles/attrs must clear, invalid align must be rejected, fieldset re-enabled
    const flipBtn = findAll(primRoot, el => el.tagName === "BUTTON" && el.textContent === "Flip")[0];
    flipBtn.dispatch("click");
    await settle();
    assert.equal(row.style.gap, "8px");
    assert.equal(row.style.alignItems, "");
    assert.equal(row.style.justifyContent, "");
    assert.equal(row.style.flexWrap, "");
    assert.equal(inp.placeholder, "");
    assert.equal(inp.getAttribute("placeholder"), null);
    assert.equal(inp.min, "");
    assert.equal(inp.getAttribute("min"), null);
    assert.equal(inp.max, "");
    assert.equal(inp.getAttribute("max"), null);
    assert.equal(inp.step, "");
    assert.equal(inp.getAttribute("step"), null);
    assert.equal(fieldset.disabled, false);

    // Direct box primitive test: removing gap clears box.style.gap to ""
    const boxHost = { doc: primHarness.context.document, formatNumber: n => String(n), zh: false };
    const boxTarget = primHarness.context.document.createElement("div");
    const boxEntries = new Map();
    primHarness.context.__ccuiPrimitives.mountTree(boxTarget, [{ $p: "box", key: "b", props: { variant: "row", gap: 14, align: "center", justify: "end", wrap: false }, children: [] }], boxHost, boxEntries);
    const boxEl = boxTarget.children[0];
    assert.equal(boxEl.style.gap, "14px");
    primHarness.context.__ccuiPrimitives.mountTree(boxTarget, [{ $p: "box", key: "b", props: { variant: "row" }, children: [] }], boxHost, boxEntries);
    assert.equal(boxEl.style.gap, "");
    assert.equal(boxEl.style.alignItems, "");
    assert.equal(boxEl.style.justifyContent, "");
    assert.equal(boxEl.style.flexWrap, "");
  } finally {
    primHarness.cleanup();
  }
});

test("Review #1 (standalone): explicit final/programId lifecycle preserves useState across balanced-to-balanced, balanced-to-partial, and finalization updates, and resets on genuinely new programs", () => {
  // Exact reproduction from review: balanced button backed by useState(0) compiled with final: false
  const p1 = compileCcuiJsx(`
    const [count, setCount] = useState(0);
    return <Button label={"Count: " + count} onClick={() => setCount(count + 1)} />;
  `, { final: false });
  assert.equal(p1.ok, true);
  assert.equal(p1.program.streaming, false, "balanced JSX compiles with streaming: false");
  assert.equal(p1.program.final, false, "nonfinal compilation MUST carry explicit final: false");

  const sb = createStandaloneSandbox();
  let res = sb.instance.evaluate(p1.program);
  assert.equal(res.ok, true);
  assert.equal(res.tree[0].props.label, "Count: 0");

  // Click until label shows 1
  res.tree[0].props.onClick();
  res = sb.instance.evaluate(p1.program);
  assert.equal(res.tree[0].props.label, "Count: 1");

  // 1. Balanced-to-balanced nonfinal refinement of the same fence -> MUST stay 1
  const p2 = compileCcuiJsx(`
    const [count, setCount] = useState(0);
    return <Stack><Button label={"Count: " + count} onClick={() => setCount(count + 1)} /><Text>Draft v2</Text></Stack>;
  `, { final: false });
  assert.equal(p2.ok, true);
  assert.equal(p2.program.streaming, false);
  assert.equal(p2.program.final, false);
  res = sb.instance.evaluate(p2.program);
  assert.equal(res.ok, true);
  assert.equal(res.tree[0].children[0].props.label, "Count: 1", "balanced-to-balanced nonfinal update must preserve useState");

  // 2. Balanced-to-partial nonfinal refinement of the same fence -> MUST stay 1
  const p3 = compileCcuiJsx(`
    const [count, setCount] = useState(0);
    return <Stack><Button label={"Count: " + count} onClick={() => setCount(count + 1)} /><Text>Streaming partial
  `, { final: false });
  assert.equal(p3.ok, true);
  assert.equal(p3.program.streaming, true);
  assert.equal(p3.program.final, false);
  res = sb.instance.evaluate(p3.program);
  assert.equal(res.ok, true);
  assert.equal(res.tree[0].children[0].props.label, "Count: 1", "balanced-to-partial nonfinal update must preserve useState");

  // 3. Finalization of the same fence (final: true) -> MUST stay 1
  const p4 = compileCcuiJsx(`
    const [count, setCount] = useState(0);
    return <Stack><Button label={"Count: " + count} onClick={() => setCount(count + 1)} /><Text>Done</Text></Stack>;
  `, { final: true });
  assert.equal(p4.ok, true);
  assert.equal(p4.program.streaming, false);
  assert.equal(p4.program.final, true);
  res = sb.instance.evaluate(p4.program);
  assert.equal(res.ok, true);
  assert.equal(res.tree[0].children[0].props.label, "Count: 1", "finalization of in-progress fence must preserve useState");

  // 4. Genuinely new program after finalization (even if nonfinal) -> MUST reset to 0
  const pNewNonfinal = compileCcuiJsx(`
    const [count, setCount] = useState(0);
    return <Button label={"New: " + count} onClick={() => setCount(count + 1)} />;
  `, { final: false });
  assert.equal(pNewNonfinal.ok, true);
  res = sb.instance.evaluate(pNewNonfinal.program);
  assert.equal(res.ok, true);
  assert.equal(res.tree[0].props.label, "New: 0", "genuinely new program after finalized program must reset useState");

  // Click to 1 in the new nonfinal program, then replace with a different explicit programId -> MUST reset even though previous was nonfinal
  res.tree[0].props.onClick();
  res = sb.instance.evaluate(pNewNonfinal.program);
  assert.equal(res.tree[0].props.label, "New: 1");

  const withId1 = compileCcuiJsx(`
    const [count, setCount] = useState(0);
    return <Button label={"Fence1: " + count} onClick={() => setCount(count + 1)} />;
  `, { final: false, programId: 10 }).program;
  const withId1Next = compileCcuiJsx(`
    const [count, setCount] = useState(0);
    return <Button label={"Fence1b: " + count} onClick={() => setCount(count + 1)} />;
  `, { final: false, programId: 10 }).program;
  const withId2 = compileCcuiJsx(`
    const [count, setCount] = useState(0);
    return <Button label={"Fence2: " + count} onClick={() => setCount(count + 1)} />;
  `, { final: false, programId: 11 }).program;
  const sbId = createStandaloneSandbox();
  res = sbId.instance.evaluate(withId1);
  res.tree[0].props.onClick();
  res = sbId.instance.evaluate(withId1Next);
  assert.equal(res.tree[0].props.label, "Fence1b: 1", "same programId preserves useState");
  res = sbId.instance.evaluate(withId2);
  assert.equal(res.tree[0].props.label, "Fence2: 0", "different programId resets useState even when previous program was nonfinal");
});

test("Review #1 (end-to-end): streaming ccui-jsx fence preserves useState across balanced-to-balanced, balanced-to-partial, and fence close, and resets on a new fence", async () => {
  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Fence Lifecycle" });
  const proj = panels.projection();
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html, { fakeClock: true });

  const pollOnce = async () => {
    const req = hostCall(harness, "read_updates");
    assert.ok(req, "expected read_updates poll");
    hostReply(harness, req, panels.read(job, req.params.arguments.since));
    await settle();
  };

  try {
    // Initial mount with open panel (no program yet)
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job, title: "Fence Lifecycle", ...panels.read(job, 0) } },
    });
    await settle();
    await pollOnce();

    // Open Fence #1 with a balanced JSX chunk (>= 64 bytes so stream.mjs publishes nonfinal chunk immediately)
    proj.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${job}\nconst [count, setCount] = useState(0);\nreturn <Stack><Button label={"Count: " + count} onClick={() => setCount(count + 1)} /></Stack>;\n`,
    });
    const snap1 = panels.read(job, 0);
    assert.ok(snap1.program, "first balanced nonfinal chunk should compile");
    assert.equal(snap1.program.streaming, false);
    assert.equal(snap1.program.final, false);
    const fence1ProgramId = snap1.program.programId;
    assert.ok(Number.isInteger(fence1ProgramId) && fence1ProgramId >= 1);

    harness.advanceTimers(300);
    await settle();
    await pollOnce();

    const root = harness.elements.get("ui-root");
    const getButton = () => findAll(root, el => el.tagName === "BUTTON")[0];
    assert.equal(getButton().textContent, "Count: 0");

    // Click button so local widget state becomes 1
    getButton().dispatch("click");
    await settle();
    assert.equal(getButton().textContent, "Count: 1");

    // Balanced-to-balanced refinement in the SAME open fence (stays syntactically balanced with streaming: false, final: false)
    proj.event("response.output_text.delta", {
      delta: `const draftNote = "balanced refinement of same fence crossing 64 byte throttle";\n`,
    });
    const snap2 = panels.read(job, 0);
    assert.equal(snap2.program.programId, fence1ProgramId, "same open fence must keep the same programId");
    assert.equal(snap2.program.streaming, false, "balanced refinement still compiles with streaming: false");
    assert.equal(snap2.program.final, false, "open fence must remain final: false");

    harness.advanceTimers(300);
    await settle();
    await pollOnce();
    assert.equal(getButton().textContent, "Count: 1", "balanced-to-balanced update in same fence must keep count=1");

    // Balanced-to-partial refinement in the SAME open fence (unbalanced chunk -> streaming: true, final: false)
    proj.event("response.output_text.delta", {
      delta: `const partialTail = (<Stack><Text>partial streaming chunk crossing 64 byte throttle\n`,
    });
    const snap3 = panels.read(job, 0);
    assert.equal(snap3.program.programId, fence1ProgramId, "same open fence must keep programId across partial chunk");
    assert.equal(snap3.program.streaming, true, "unbalanced chunk compiles with streaming: true");
    assert.equal(snap3.program.final, false);

    harness.advanceTimers(300);
    await settle();
    await pollOnce();
    assert.equal(getButton().textContent, "Count: 1", "balanced-to-partial update in same fence must keep count=1");

    // Complete balanced lines and close Fence #1 cleanly -> final: true, SAME programId, preserves count=1
    proj.event("response.output_text.delta", { delta: `</Text></Stack>);\n\`\`\`\n` });
    const snapClosed = panels.read(job, 0);
    assert.equal(snapClosed.program.programId, fence1ProgramId);
    assert.equal(snapClosed.program.streaming, false);
    assert.equal(snapClosed.program.final, true, "closing fence must mark program.final = true");

    harness.advanceTimers(300);
    await settle();
    await pollOnce();
    assert.equal(getButton().textContent, "Count: 1", "finalizing same fence must keep count=1");

    // Now stream Fence #2 (a genuinely new program — even with IDENTICAL JSX!) -> MUST allocate new programId and reset to 0!
    proj.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${job}\nconst [count, setCount] = useState(0);\nreturn <Stack><Button label={"Count: " + count} onClick={() => setCount(count + 1)} /></Stack>;\n\`\`\`\n`,
    });
    const snapFence2 = panels.read(job, 0);
    assert.ok(snapFence2.program.programId > fence1ProgramId, "second fence must allocate a strictly newer programId");
    assert.equal(snapFence2.program.final, true);

    harness.advanceTimers(300);
    await settle();
    await pollOnce();
    assert.equal(getButton().textContent, "Count: 0", "second fence must reset useState back to 0");

    // Also verify unclosed fence on output_index 1 followed by a new fence on output_index 2 (same live panel) resets useState!
    const unclosedDelta = `\`\`\`ccui-jsx ${job}\nconst [count, setCount] = useState(0);\nreturn <Stack><Button label={"Count: " + count} onClick={() => setCount(count + 1)} /></Stack>;\n`;
    proj.event("response.output_text.delta", { output_index: 1, delta: unclosedDelta });
    harness.advanceTimers(300);
    await settle();
    await pollOnce();
    assert.equal(getButton().textContent, "Count: 0");
    getButton().dispatch("click");
    await settle();
    assert.equal(getButton().textContent, "Count: 1");
    const fence3ProgramId = panels.read(job, 0).program.programId;

    // Close output_index 1 with an unclosed fence (triggers warn("unclosed_fence") while panel stays live)
    proj.event("response.output_text.done", { output_index: 1, text: unclosedDelta });
    assert.equal(panels.read(job, 0).unclosed, true);

    // Next output item opens a brand-new fence -> MUST allocate a strictly newer programId and reset to 0!
    proj.event("response.output_text.delta", {
      output_index: 2,
      delta: `\`\`\`ccui-jsx ${job}\nconst [count, setCount] = useState(0);\nreturn <Stack><Button label={"Count: " + count} onClick={() => setCount(count + 1)} /></Stack>;\n\`\`\`\n`,
    });
    proj.finish("complete");
    assert.ok(panels.read(job, 0).program.programId > fence3ProgramId, "fence after unclosed fence must get a new programId");

    harness.advanceTimers(300);
    await settle();
    await pollOnce();
    assert.equal(getButton().textContent, "Count: 0", "new fence after unclosed fence must reset useState to 0");
  } finally {
    harness.cleanup();
  }
});

test("Review #2 (compiler): sliders reachable only after a conditional early return omit static ranges while unconditional sliders keep them", () => {
  // 1. Exact review case with valueKey="x"
  const earlyRetValueKey = compileCcuiJsx(`
    const [show] = useValue("show", true);
    const [x] = useValue("x", 3);
    if (show) {
      return <Metric label="Value" value={x} />;
    }
    return <Slider label="X" valueKey="x" min={10} max={20} step={1} />;
  `, { final: true });
  assert.equal(earlyRetValueKey.ok, true, earlyRetValueKey.error);
  assert.equal(earlyRetValueKey.program.ranges, undefined, "slider after conditional early return (valueKey) must NOT emit static range");

  // 2. Exact review case with value={x} onChange={setX} and wrapper onChange={v => setX(v)}
  const earlyRetSetter = compileCcuiJsx(`
    const [show] = useValue("show", true);
    const [x, setX] = useValue("x", 3);
    if (show) {
      return <Metric label="Value" value={x} />;
    }
    return <Slider label="X" value={x} onChange={setX} min={10} max={20} step={1} />;
  `, { final: true });
  assert.equal(earlyRetSetter.ok, true, earlyRetSetter.error);
  assert.equal(earlyRetSetter.program.ranges, undefined, "slider after conditional early return (value+onChange) must NOT emit static range");

  // 3. Nested block, else-if chain, loop early return, if/else both returning, and dead code after unconditional return
  for (const [label, src] of [
    ["nested block", `
      const [show] = useValue("show", true);
      const [x, setX] = useValue("x", 3);
      { if (show) { return <Metric label="Value" value={x} />; } }
      return <Slider label="X" value={x} onChange={setX} min={10} max={20} step={1} />;
    `],
    ["else-if chain", `
      const [a] = useValue("a", false);
      const [b] = useValue("b", true);
      const [x, setX] = useValue("x", 3);
      if (a) { return <Text>A</Text>; } else if (b) { return <Metric label="Value" value={x} />; }
      return <Slider label="X" value={x} onChange={setX} min={10} max={20} step={1} />;
    `],
    ["loop early return", `
      const [x, setX] = useValue("x", 3);
      for (const item of [1, 2]) {
        if (item === 1) return <Metric label="Value" value={x} />;
      }
      return <Slider label="X" value={x} onChange={setX} min={10} max={20} step={1} />;
    `],
    ["if/else both returning", `
      const [show] = useValue("show", true);
      const [x, setX] = useValue("x", 3);
      if (show) {
        return <Metric label="Value" value={x} />;
      } else {
        return <Slider label="X" value={x} onChange={setX} min={10} max={20} step={1} />;
      }
    `],
    ["unreachable after unconditional return", `
      const [x, setX] = useValue("x", 3);
      return <Metric label="Always" value={x} />;
      return <Slider label="X" value={x} onChange={setX} min={10} max={20} step={1} />;
    `],
  ]) {
    const compiled = compileCcuiJsx(src, { final: true });
    assert.equal(compiled.ok, true, `${label}: ${compiled.error}`);
    assert.equal(compiled.program.ranges, undefined, `${label}: must NOT emit static range`);
  }

  // 4. Negative controls: helper function return & non-returning if MUST NOT suppress static ranges on unconditional sliders
  const unconditional = compileCcuiJsx(`
    const [show] = useValue("show", true);
    const [x, setX] = useValue("x", 15);
    function helper(v) {
      if (v > 10) return v;
      return 10;
    }
    let title = "X";
    if (show) { title = "Shown"; }
    return <Slider label={title} value={x} onChange={setX} min={10} max={20} step={1} />;
  `, { final: true });
  assert.equal(unconditional.ok, true, unconditional.error);
  assert.deepEqual(unconditional.program.ranges, [{ key: "x", min: 10, max: 20, step: 1 }]);
});

test("Review #2 (server + client both branches): slider after conditional early return preserves x=3 when show=true across initial open, streaming patch, and revisioned toggles", async () => {
  const jsx = `
    const [show] = useValue("show", true);
    const [x, setX] = useValue("x", 3);
    if (show) {
      return <Metric label="Value" value={x} />;
    }
    return <Slider label="X" value={x} onChange={setX} min={10} max={20} step={1} />;
  `;

  // 1. Direct open_panel with initial state { show: true, x: 3 }
  const panels = createCcuiPanels();
  const opened = panels.open({ title: "Conditional Early Return", jsx, state: { show: true, x: 3 } });
  assert.equal(opened.program.ranges, undefined);
  assert.equal(opened.state.show, true);
  assert.equal(opened.state.x, 3, "server initial state must preserve x=3 without clamping to 10");
  assert.equal(panels.read(opened.job, 0).state.x, 3);

  const proj = panels.projection();
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html, { fakeClock: true });

  const pollOnce = async () => {
    const req = hostCall(harness, "read_updates");
    assert.ok(req, "expected read_updates poll");
    hostReply(harness, req, panels.read(opened.job, req.params.arguments.since));
    await settle();
  };

  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: opened },
    });
    await settle();
    await pollOnce();

    const root = harness.elements.get("ui-root");
    // Branch 1 (show = true): Metric renders "3", state remains x=3, no slider mounted
    assert.equal(harness.api.getState().x, 3, "client state must remain x=3 when show=true");
    assert.equal(findAll(root, el => el.tagName === "INPUT" && el.type === "range").length, 0);
    assert.ok(findAll(root, el => el.textContent === "3").length >= 1, "Metric should display value 3");

    // Server revisioned saveState while show=true still preserves values below slider min (3 and 4, NOT clamped to 10)
    const revBeforeSave = panels.read(opened.job, 0).revision;
    const saved4 = panels.saveState(opened.job, { x: 4 });
    assert.ok(saved4.revision > revBeforeSave, "saveState should advance server revision");
    assert.equal(panels.read(opened.job, 0).state.x, 4, "server revisioned saveState must preserve x=4 without clamping to 10");
    const saved3 = panels.saveState(opened.job, { x: 3 });
    assert.ok(saved3.revision > saved4.revision);
    assert.equal(panels.read(opened.job, 0).state.x, 3, "server revisioned saveState must preserve x=3");
    harness.advanceTimers(300);
    await settle();
    await pollOnce();
    assert.equal(harness.api.getState().x, 3);

    // Branch 2 (show = false): toggle show=false via server revisioned patch -> Slider mounts with bounds 10..20
    publish(proj, opened.job, { state: { show: false } });
    const revAfterHide = panels.read(opened.job, 0);
    assert.equal(revAfterHide.state.show, false);
    assert.equal(revAfterHide.state.x, 3, "server does not globally clamp conditional slider state");

    harness.advanceTimers(300);
    await settle();
    await pollOnce();

    const slider = findAll(root, el => el.tagName === "INPUT" && el.type === "range")[0];
    assert.ok(slider, "Slider should mount when show=false");
    assert.equal(slider.min, "10");
    assert.equal(slider.max, "20");
    assert.equal(slider.value, "10", "mounted Slider clamps rendered value into [10, 20]");
    assert.equal(harness.api.getState().x, 10, "mounted Slider normalizes local state into [10, 20]");

    // User adjusts mounted Slider to 15 -> saves to server & advances revision
    slider.value = "15";
    slider.dispatch("input");
    await settle();
    for (const ms of harness.scheduledMs()) harness.advanceTimers(ms);
    await settle();
    const saveReq = hostCall(harness, "save_state");
    assert.ok(saveReq, "dragging mounted Slider should persist state");
    assert.equal(saveReq.params.arguments.state.x, 15);
    const savedSlider = panels.saveState(opened.job, JSON.parse(JSON.stringify(saveReq.params.arguments.state)));
    assert.ok(savedSlider.revision > revAfterHide.revision);
    assert.equal(panels.read(opened.job, 0).state.x, 15);
    hostReply(harness, saveReq, savedSlider);
    await settle();

    // Advance past the 2s recent-edit grace window so incoming server state updates x directly
    harness.advanceClock(2500);

    // While show=false (Slider STILL mounted), server pushing x=3 gets dynamically clamped to 10 by the mounted Slider
    publish(proj, opened.job, { state: { x: 3 } });
    harness.advanceTimers(300);
    await settle();
    await pollOnce();
    assert.equal(panels.read(opened.job, 0).state.x, 3, "server keeps raw x=3 without static range");
    assert.equal(harness.api.getState().x, 10, "mounted Slider still clamps rendered/local state to 10 while show=false");

    // Branch 1 again (show = true, x = 3): revisioned server state switches back to Metric with x=3!
    // Stale dynamic v2Ranges from the previously mounted Slider MUST NOT clamp incoming x=3 -> 10!
    publish(proj, opened.job, { state: { show: true, x: 3 } });
    const revBackToMetric = panels.read(opened.job, 0);
    assert.equal(revBackToMetric.state.show, true);
    assert.equal(revBackToMetric.state.x, 3, "server revisioned state must store x=3 when returning to show=true");

    harness.advanceTimers(300);
    await settle();
    await pollOnce();

    assert.equal(harness.api.getState().x, 3, "client must accept incoming x=3 without stale dynamic slider range clamping it to 10");
    assert.equal(findAll(root, el => el.tagName === "INPUT" && el.type === "range").length, 0, "Slider should unmount when show=true");
    assert.ok(findAll(root, el => el.textContent === "3").length >= 1, "Metric should display 3 again after switching back");
  } finally {
    harness.cleanup();
  }

  // 2. Streaming ccui-jsx (both value+onChange and valueKey forms) onto a panel that already holds { show: true, x: 3 } must preserve x=3 on server
  for (const variantJsx of [
    jsx,
    `const [show] = useValue("show", true); const [x] = useValue("x", 3); if (show) { return <Metric label="Value" value={x} />; } return <Slider label="X" valueKey="x" min={10} max={20} step={1} />;`,
  ]) {
    const panels2 = createCcuiPanels();
    const opened2 = panels2.open({
      title: "Streamed Early Return",
      jsx: `const [x] = useValue("x", 3); return <Metric label="Loading" value={x} />;`,
      state: { show: true, x: 3 },
    });
    const proj2 = panels2.projection();
    proj2.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${opened2.job}\n${variantJsx}\n\`\`\`\n`,
    });
    proj2.finish("complete");
    const streamedSnap = panels2.read(opened2.job, 0);
    assert.equal(streamedSnap.program.ranges, undefined);
    assert.equal(streamedSnap.state.x, 3, "streaming conditional-return JSX onto existing x=3 panel must preserve x=3");
  }
});

test("shared-core addDecimal parity between Node and browser VM", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const browserCore = harness.context.__ccuiCore;
    assert.equal(typeof sharedCore.addDecimal, "function");
    assert.equal(typeof browserCore.addDecimal, "function");
    const pairs = [
      [0.1, 0.2, 0.3],
      [0.3, -0.1, 0.2],
      [0.0000001, 0.0000002, 0.0000003],
      [-0, 0, 0],
      [1.005, -0.005, 1],
    ];
    for (const [a, b, expected] of pairs) {
      assert.equal(sharedCore.addDecimal(a, b), expected);
      assert.equal(browserCore.addDecimal(a, b), expected);
      assert.equal(Object.is(sharedCore.addDecimal(a, b), -0), false);
      assert.equal(Object.is(browserCore.addDecimal(a, b), -0), false);
    }
  } finally {
    harness.cleanup();
  }
});

test("combined rAF + JSX field blur integration: pending render preserves draft, blur normalization commits once, invalid/IME drafts keep behavior, and dependent controls stay synced", async () => {
  const { harness, root } = await mountJsx(`
    const [qty, setQty] = useValue("qty", 10);
    const [note, setNote] = useValue("note", "init");
    const [flag, setFlag] = useState(0);
    const [commits, setCommits] = useState([]);
    const commitQty = v => {
      setCommits(prev => [...prev, v]);
      setQty(v);
    };
    return (
      <Stack gap={8}>
        <Button label="BumpFlag" onClick={() => setFlag(f => f + 1)} />
        <Button label="SetQty18" onClick={() => setQty(18)} />
        <NumberInput label="Qty" value={qty} onChange={commitQty} min={10} max={20} step={0.5} />
        <Slider label="Mirror" value={qty} onChange={setQty} min={10} max={20} step={0.5} />
        <Metric label="QtyMetric" value={qty} />
        <Input label="Note" value={note} onChange={setNote} />
        <Text>{"qty=" + qty + "|note=" + note + "|flag=" + flag + "|commits=" + commits.join(",")}</Text>
      </Stack>
    );
  `, {}, { withRaf: true });

  try {
    const numInput = findAll(root, el => el.tagName === "INPUT" && el.type === "number")[0];
    const slider = findAll(root, el => el.tagName === "INPUT" && el.type === "range")[0];
    const textInput = findAll(root, el => el.tagName === "INPUT" && el.type === "text")[0];
    const bumpBtn = findAll(root, el => el.tagName === "BUTTON" && el.textContent === "BumpFlag")[0];
    const set18Btn = findAll(root, el => el.tagName === "BUTTON" && el.textContent === "SetQty18")[0];
    const metricVal = () => findAll(root, el => el.className.includes("ui-metric-value"))[0]?.textContent;
    const summary = () => findAll(root, el => el.tagName === "P")[0]?.textContent;
    const commitsList = () => {
      const m = summary()?.match(/commits=(.*)$/);
      return m && m[1] ? m[1].split(",") : [];
    };

    assert.ok(numInput && slider && textInput && bumpBtn && set18Btn);
    assert.equal(numInput.value, "10");
    assert.equal(slider.value, "10");
    assert.equal(metricVal(), "10");
    assert.deepEqual(commitsList(), []);

    // 1. Queued unrelated render + out-of-range draft ("25") + blur BEFORE rAF:
    //    pending render must NOT overwrite "25" with "10"; blur clamps to 20 and commits ONCE;
    //    dependent controls reflect 20 immediately and after any frame flush.
    numInput.focus();
    bumpBtn.dispatch("click");
    assert.equal(harness.api.isRenderPending(), true);
    numInput.value = "25";
    numInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), true);
    assert.deepEqual(commitsList(), [], "out-of-range draft must not commit on input");

    const writesBeforeBlur1 = numInput.valueWrites;
    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false, "blur must flush both pre-blur and blur-triggered renders");
    assert.equal(numInput.value, "20");
    assert.equal(numInput.valueWrites, writesBeforeBlur1 + 1, "pending render must not write stale prop over draft before blur writes normalized value");
    assert.equal(harness.api.getState().qty, 20);
    assert.equal(slider.value, "20");
    assert.equal(metricVal(), "20");
    assert.equal(summary(), "qty=20|note=init|flag=1|commits=20");
    assert.equal(harness.flushRaf(), 0, "no stale rAF callback should remain after blur flush");
    assert.equal(numInput.value, "20");
    assert.equal(slider.value, "20");
    assert.equal(metricVal(), "20");

    // 2. Same-field valid edit ("15", queues rAF) -> out-of-range draft ("3") -> blur BEFORE rAF:
    //    pending render for 15 must NOT overwrite "3"; blur clamps "3" -> 10 ONCE;
    //    dependent controls immediately reflect 10.
    numInput.focus();
    numInput.value = "15";
    numInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), true);
    numInput.value = "3";
    numInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), true);

    const writesBeforeBlur2 = numInput.valueWrites;
    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "10");
    assert.equal(numInput.valueWrites, writesBeforeBlur2 + 1, "intermediate flush of 15 must not overwrite draft before blur writes clamped 10");
    assert.equal(harness.api.getState().qty, 10);
    assert.equal(slider.value, "10");
    assert.equal(metricVal(), "10");
    assert.deepEqual(commitsList(), ["20", "15", "10"], "15 committed once on valid input and 10 committed once on blur clamp");
    assert.equal(harness.flushRaf(), 0);

    // 3. Valid in-range numeric draft ("15.0", queues rAF) + blur BEFORE rAF:
    //    pending render flushes 15, canonicalizes input to "15", and does NOT double-commit on blur.
    numInput.focus();
    numInput.value = "15.0";
    numInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), true);

    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "15");
    assert.equal(harness.api.getState().qty, 15);
    assert.equal(slider.value, "15");
    assert.equal(metricVal(), "15");
    assert.deepEqual(commitsList(), ["20", "15", "10", "15"], "valid in-range value must commit exactly once");
    assert.equal(harness.flushRaf(), 0);

    // 4. In-range decimal ("12.34") snapped by shared Slider step grid (0.5 -> 12.5, queues rAF) + blur BEFORE rAF:
    //    must commit once on input (not re-invoke onBlur with 12.34), and canonicalize input & dependents to 12.5.
    numInput.focus();
    numInput.value = "12.34";
    numInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), true);
    assert.equal(harness.api.getState().qty, 12.5);

    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "12.5");
    assert.equal(harness.api.getState().qty, 12.5);
    assert.equal(slider.value, "12.5");
    assert.equal(metricVal(), "12.5");
    assert.deepEqual(commitsList(), ["20", "15", "10", "15", "12.34"], "snapped in-range edit must not double-commit on blur");
    assert.equal(harness.flushRaf(), 0);

    // 5. Out-of-range draft ("25") with NO prior pending render + blur (with rAF enabled):
    //    blur normalization commits 20 once and flushes its own render immediately.
    numInput.focus();
    numInput.value = "25";
    numInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), false);

    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "20");
    assert.equal(harness.api.getState().qty, 20);
    assert.equal(slider.value, "20");
    assert.equal(metricVal(), "20");
    assert.deepEqual(commitsList(), ["20", "15", "10", "15", "12.34", "20"]);
    assert.equal(harness.flushRaf(), 0);

    // 6. Invalid numeric drafts (badInput + non-numeric "--") + blur BEFORE rAF:
    //    retains existing behavior — no invalid commit, flushes pending valid state, reverts input to committed prop.
    numInput.focus();
    numInput.value = "14";
    numInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), true);
    numInput.validity = { badInput: true };
    numInput.value = "";
    numInput.dispatch("input");

    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "14");
    assert.equal(harness.api.getState().qty, 14);
    assert.equal(slider.value, "14");
    assert.equal(metricVal(), "14");
    assert.deepEqual(commitsList(), ["20", "15", "10", "15", "12.34", "20", "14"]);

    numInput.validity = { badInput: false };
    numInput.focus();
    bumpBtn.dispatch("click");
    assert.equal(harness.api.isRenderPending(), true);
    numInput.value = "--";
    numInput.dispatch("input");

    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "14");
    assert.equal(harness.api.getState().qty, 14);
    assert.equal(slider.value, "14");
    assert.equal(metricVal(), "14");
    assert.equal(summary(), "qty=14|note=init|flag=2|commits=20,15,10,15,12.34,20,14");

    // Empty numeric draft ("") with pending render + blur BEFORE rAF also retains existing behavior.
    numInput.focus();
    bumpBtn.dispatch("click");
    assert.equal(harness.api.isRenderPending(), true);
    numInput.value = "";
    numInput.dispatch("input");
    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "14");
    assert.equal(harness.api.getState().qty, 14);
    assert.equal(summary(), "qty=14|note=init|flag=3|commits=20,15,10,15,12.34,20,14");

    // 7. IME composing draft ("25" while composing) + blur BEFORE rAF:
    //    retains existing behavior — no blur normalization during IME composition, reverts to committed prop.
    numInput.focus();
    numInput.value = "16";
    numInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), true);
    numInput.dispatch("compositionstart");
    numInput.value = "25";
    numInput.dispatch("input", { isTrusted: true, isComposing: true });

    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "16");
    assert.equal(harness.api.getState().qty, 16);
    assert.equal(slider.value, "16");
    assert.equal(metricVal(), "16");
    assert.deepEqual(commitsList(), ["20", "15", "10", "15", "12.34", "20", "14", "16"]);
    assert.equal(harness.flushRaf(), 0);

    // Committed IME composition (compositionend with "25") + pending render + blur BEFORE rAF normalizes once to 20.
    numInput.focus();
    bumpBtn.dispatch("click");
    assert.equal(harness.api.isRenderPending(), true);
    numInput.dispatch("compositionstart");
    numInput.value = "25";
    numInput.dispatch("compositionend", { isTrusted: true, data: "25" });
    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "20");
    assert.equal(harness.api.getState().qty, 20);
    assert.equal(slider.value, "20");
    assert.equal(metricVal(), "20");
    assert.deepEqual(commitsList(), ["20", "15", "10", "15", "12.34", "20", "14", "16", "20"]);
    assert.equal(harness.flushRaf(), 0);

    // 8. Same-frame external mutation to qty after user edit + blur BEFORE rAF:
    //    external update (18) must win and NOT be overwritten back by stale DOM draft ("15").
    numInput.focus();
    numInput.value = "15";
    numInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), true);
    set18Btn.dispatch("click");
    numInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(numInput.value, "18");
    assert.equal(harness.api.getState().qty, 18);
    assert.equal(slider.value, "18");
    assert.equal(metricVal(), "18");
    assert.deepEqual(commitsList(), ["20", "15", "10", "15", "12.34", "20", "14", "16", "20", "15"]);
    assert.equal(harness.flushRaf(), 0);

    // 9. Text <Input> typing + blur BEFORE rAF preserves draft and updates dependent <Text>.
    textInput.focus();
    textInput.value = "committed-before-raf";
    textInput.dispatch("input");
    assert.equal(harness.api.isRenderPending(), true);
    textInput.blur();
    assert.equal(harness.api.isRenderPending(), false);
    assert.equal(textInput.value, "committed-before-raf");
    assert.equal(harness.api.getState().note, "committed-before-raf");
    assert.equal(summary(), "qty=18|note=committed-before-raf|flag=4|commits=20,15,10,15,12.34,20,14,16,20,15");
    assert.equal(harness.flushRaf(), 0);
  } finally {
    harness.cleanup();
  }
});

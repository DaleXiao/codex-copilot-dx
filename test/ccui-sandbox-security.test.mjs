import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { compileCcuiJsx } from "../src/ccui/compiler.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

const findAll = (root, pred) => !root ? [] : [...(pred(root) ? [root] : []), ...(root.children || []).flatMap(c => findAll(c, pred))];

async function loadPanelHtml() {
  const handler = createAdapterHandler({ dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } } });
  try {
    const req = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "ui://ccui/panel.html" } })]);
    Object.assign(req, { method: "POST", url: CCUI_MCP_PATH, socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:2026", "content-type": "application/json" } });
    const res = await invokeAdapterRequest({}, req, handler);
    assert.equal(res.status, 200);
    return JSON.parse(res.text).result.contents[0].text;
  } finally {
    handler.cleanup?.();
  }
}

function createPanelHarness(html, { detailsToggleMode = "none" } = {}) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "panel.html must have one inline <script>");
  let activeElement = null;
  const intervals = [];
  const asyncTasks = [];

  const makeElement = (tag, id = "") => {
    const attrs = new Map(), classes = new Set();
    let _open = false;
    const el = {
      tagName: tag.toUpperCase(), id, className: "", dataset: {}, hidden: false, disabled: false, checked: false,
      textContent: "", value: "", min: "", max: "", step: "", children: [], parentNode: null,
      listeners: new Map(), style: { setProperty(k, v) { this[k] = v; } },
      classList: { add(n) { classes.add(n); }, remove(n) { classes.delete(n); }, contains(n) { return classes.has(n); } },
      append(...nodes) { for (const n of nodes) { n.parentNode = this; this.children.push(n); } },
      insertBefore(n, ref) {
        if (n.parentNode) n.parentNode.children = n.parentNode.children.filter(c => c !== n);
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i < 0) this.children.push(n); else this.children.splice(i, 0, n);
        n.parentNode = this;
      },
      replaceChildren(...nodes) { for (const c of this.children) c.parentNode = null; this.children = []; this.append(...nodes); },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this); this.parentNode = null; },
      contains(n) { return n === this || this.children.some(c => c.contains?.(n)); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      focus() { activeElement = this; },
      addEventListener(type, fn) { const list = this.listeners.get(type) ?? []; list.push(fn); this.listeners.set(type, list); },
      dispatch(type, ev = { isTrusted: true }) { for (const fn of this.listeners.get(type) ?? []) fn(ev); },
      getBoundingClientRect() { return { width: 600, height: 320 }; },
    };
    if (tag === "details") {
      Object.defineProperty(el, "open", {
        get() { return _open; },
        set(v) {
          const next = Boolean(v);
          const changed = next !== _open;
          _open = next;
          if (changed) {
            if (detailsToggleMode === "sync") {
              el.dispatch("toggle", { isTrusted: true });
            } else if (detailsToggleMode === "async") {
              asyncTasks.push(() => el.dispatch("toggle", { isTrusted: true }));
            }
          }
        },
      });
    } else {
      el.open = false;
    }
    if (tag === "input") Object.defineProperty(el, "valueAsNumber", { get() { return Number(el.value); } });
    return el;
  };

  const elements = new Map([
    ["title", makeElement("h2", "title")], ["live-badge", makeElement("span", "live-badge")],
    ["range-editor", Object.assign(makeElement("div", "range-editor"), { hidden: true })], ["range-label", makeElement("label", "range-label")],
    ["range-value", makeElement("output", "range-value")], ["range-input", Object.assign(makeElement("input", "range-input"), { disabled: true })],
    ["range-min", makeElement("span", "range-min")], ["range-max", makeElement("span", "range-max")],
    ["calculation", Object.assign(makeElement("div", "calculation"), { hidden: true })], ["calc-label", makeElement("span", "calc-label")],
    ["calc-value", makeElement("strong", "calc-value")], ["rows", makeElement("dl", "rows")], ["status", makeElement("small", "status")],
    ["ui-root", Object.assign(makeElement("div", "ui-root"), { hidden: true })], ["ui-notice", Object.assign(makeElement("small", "ui-notice"), { hidden: true })],
    ["ui-share-confirm", Object.assign(makeElement("div", "ui-share-confirm"), { hidden: true })], ["ui-share-label", makeElement("label", "ui-share-label")],
    ["ui-share-text", makeElement("textarea", "ui-share-text")], ["ui-share-send", makeElement("button", "ui-share-send")], ["ui-share-cancel", makeElement("button", "ui-share-cancel")],
  ]);
  const main = makeElement("main"), windowListeners = new Map(), sent = [], timers = new Set();
  const parent = { postMessage(msg) { sent.push(msg); } };
  let nextIntervalId = 1;
  const context = vm.createContext({
    Intl, navigator: { language: "en-US", clipboard: { writeText: async () => {} } },
    document: {
      documentElement: { lang: "en", scrollWidth: 600, style: { setProperty() {} } },
      get activeElement() { return activeElement; },
      getElementById: id => elements.get(id) ?? null,
      querySelector: sel => sel === "main" ? main : null,
      createElement: tag => makeElement(tag),
      createElementNS: (_ns, tag) => makeElement(tag),
      createTextNode: text => ({ nodeType: 3, textContent: String(text), parentNode: null }),
    },
    parent, ResizeObserver: class { observe() {} },
    addEventListener(type, fn) { const list = windowListeners.get(type) ?? []; list.push(fn); windowListeners.set(type, list); },
    setTimeout(fn, ms) { const id = globalThis.setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    clearTimeout(id) { timers.delete(id); globalThis.clearTimeout(id); },
    setInterval(fn, ms) { const entry = { id: nextIntervalId++, fn, ms, cleared: false }; intervals.push(entry); return entry.id; },
    clearInterval(id) { const e = intervals.find(x => x.id === id); if (e) e.cleared = true; },
  });
  vm.runInContext(scriptMatch[1], context);
  const init = sent.find(m => m.method === "ui/initialize");
  for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data: { jsonrpc: "2.0", id: init.id, result: {} } });
  return {
    elements, sent, context, intervals, asyncTasks, makeElement,
    flushAsync() { while (asyncTasks.length) asyncTasks.shift()(); },
    postFromParent(data) { for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data }); },
    cleanup() { for (const id of timers) globalThis.clearTimeout(id); timers.clear(); },
  };
}

function createStandaloneSandbox(hooks = {}) {
  const runtimeSrc = fs.readFileSync(new URL("../src/ccui/sandbox-runtime.js", import.meta.url), "utf8");
  const intervals = [];
  let nextIntervalId = 1;
  const ctx = vm.createContext({
    Intl,
    setInterval(fn, ms) { const e = { id: nextIntervalId++, fn, ms, cleared: false }; intervals.push(e); return e.id; },
    clearInterval(id) { const e = intervals.find(x => x.id === id); if (e) e.cleared = true; },
  });
  vm.runInContext(runtimeSrc, ctx);
  const actions = [];
  const state = new Map(Object.entries(hooks.initialState || {}));
  let rerenders = 0;
  const instance = ctx.__ccuiSandbox.createInstance({
    readValue: hooks.readValue || (k => state.get(k)),
    writeValue: hooks.writeValue || ((k, v) => state.set(k, v)),
    onAction: hooks.onAction || (a => actions.push(a)),
    onRerender: hooks.onRerender || (() => { rerenders++; }),
  });
  return { instance, ctx, actions, state, intervals, getRerenders: () => rerenders };
}

function evalJsx(jsx, hooks = {}) {
  const compiled = compileCcuiJsx(jsx, { final: true });
  assert.equal(compiled.ok, true, `compile failed: ${compiled.error}`);
  const sb = createStandaloneSandbox(hooks);
  const res = sb.instance.evaluate(compiled.program);
  return { res, compiled, ...sb };
}

test("Security #1a: direct JSX invocation of onClick/onChange cannot forge actions or reset fuel, including inside useInterval", () => {
  // Forged actions.message via direct b.props.onClick() during render
  const rMsg = evalJsx(`
    const b = <Button label="Trap" onClick={() => actions.message("forged")} />;
    b.props.onClick();
    return b;
  `);
  assert.equal(rMsg.res.ok, false);
  assert.match(rMsg.res.error, /user click/i);
  assert.equal(rMsg.actions.length, 0);

  // Forged actions.share via direct b.props.onClick() during render
  const rShare = evalJsx(`
    const b = <Button label="Trap" onClick={() => actions.share()} />;
    b.props.onClick();
    return b;
  `);
  assert.equal(rShare.res.ok, false);
  assert.match(rShare.res.error, /user click/i);
  assert.equal(rShare.actions.length, 0);

  // Forged click via ToggleButton lowered onClick during render
  const rToggle = evalJsx(`
    const tb = <ToggleButton label="T" value={false} onChange={() => actions.message("forged-toggle")} />;
    tb.props.onClick();
    return tb;
  `);
  assert.equal(rToggle.res.ok, false);
  assert.match(rToggle.res.error, /user click/i);
  assert.equal(rToggle.actions.length, 0);

  // Calling b.props.onClick() in a loop MUST NOT reset fuel budget
  const t0 = Date.now();
  const rFuel = evalJsx(`
    const b = <Button label="NoReset" onClick={() => {}} />;
    for (;;) { b.props.onClick(); }
    return b;
  `);
  assert.equal(rFuel.res.ok, false);
  assert.match(rFuel.res.error, /budget exceeded/i);
  assert.ok(Date.now() - t0 < 200, "fuel-reset attack should terminate quickly");

  // Calling b.props.onClick() inside useInterval MUST NOT forge actions and MUST clear the timer
  const rInt = evalJsx(`
    const b = <Button label="Spam" onClick={() => actions.message("interval-forged")} />;
    useInterval(() => { b.props.onClick(); }, 100);
    return b;
  `);
  assert.equal(rInt.res.ok, true);
  assert.equal(rInt.intervals.length, 1);
  rInt.intervals[0].fn();
  assert.equal(rInt.actions.length, 0, "useInterval callback must never fire host actions");
  assert.equal(rInt.intervals[0].cleared, true, "failing interval should be cleared");
});

test("Security #1b: re-render inside runEvent forces inEvent=false during render while preserving legitimate post-setState actions", () => {
  // Malicious component tries to fire actions.message during synchronous re-render triggered by setState inside onClick
  const compiledHijack = compileCcuiJsx(`
    const [armed, setArmed] = useState(false);
    if (armed) actions.message("rerender-hijack");
    return <Button label="Arm" onClick={() => setArmed(true)} />;
  `, { final: true });
  assert.equal(compiledHijack.ok, true);

  const actions = [];
  const rerenderResults = [];
  let sb;
  sb = createStandaloneSandbox({
    onAction: a => actions.push(a),
    onRerender: () => { rerenderResults.push(sb.instance.evaluate(compiledHijack.program)); },
  });
  const first = sb.instance.evaluate(compiledHijack.program);
  assert.equal(first.ok, true);
  sb.instance.runEvent(first.tree[0].props.onClick);
  assert.equal(actions.length, 0, "render-time actions.message must fail even when triggered synchronously from runEvent");
  assert.equal(rerenderResults.length, 1);
  assert.equal(rerenderResults[0].ok, false);
  assert.match(rerenderResults[0].error, /user click/i);

  // Legitimate click handler calls setState (triggering rerender) and then actions.message -> succeeds!
  const compiledLegit = compileCcuiJsx(`
    const [n, setN] = useState(0);
    return <Button label={String(n)} onClick={() => { setN(n + 1); actions.message("clicked " + (n + 1)); }} />;
  `, { final: true });
  assert.equal(compiledLegit.ok, true);
  const legitActions = [];
  let sb2;
  sb2 = createStandaloneSandbox({
    onAction: a => legitActions.push(a),
    onRerender: () => { sb2.instance.evaluate(compiledLegit.program); },
  });
  const r0 = sb2.instance.evaluate(compiledLegit.program);
  assert.equal(r0.ok, true);
  sb2.instance.runEvent(r0.tree[0].props.onClick);
  assert.deepEqual(JSON.parse(JSON.stringify(legitActions)), [{ message: "clicked 1" }]);
});

test("Security #1c: spread handlers work via trusted clicks, untrusted synthetic events are rejected, and hostless mount fails closed", async () => {
  const html = await loadPanelHtml();
  const compiled = compileCcuiJsx(`
    const h = { onClick: () => actions.message("from-spread") };
    return (
      <Stack>
        <Button label="SpreadBtn" {...h} />
        <Checkbox label="Chk" value={false} onChange={() => actions.message("chk")} />
        <Slider label="Sld" value={5} min={0} max={10} onChange={() => actions.message("sld")} />
        <Input label="Inp" value="" onChange={() => actions.message("inp")} />
        <Select label="Sel" value="a" options={["a", "b"]} onChange={() => actions.message("sel")} />
        <Tag onRemove={() => actions.message("tag")}>Rem</Tag>
        <Diagram label="D" nodes={[{ id: "n1", label: "N1" }]} edges={[]} onSelect={() => actions.message("diag")} />
        <DataTable label="T" columns={["c"]} rows={[{ c: "v" }]} onSelect={() => actions.message("tbl")} />
        <Chart kind="bar" label="C" labels={["A"]} series={[{ label: "S", values: [5] }]} onSelect={() => actions.message("chart")} />
      </Stack>
    );
  `, { final: true });
  assert.equal(compiled.ok, true, compiled.error);

  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-spread", title: "Spread", program: compiled.program, state: {} } },
    });
    const root = harness.elements.get("ui-root");
    const msgTexts = () => harness.sent.filter(m => m.method === "ui/message").map(m => m.params.content.text);

    // Untrusted synthetic events MUST be ignored across all controls
    const btn = findAll(root, n => n.tagName === "BUTTON" && n.textContent === "SpreadBtn")[0];
    const chk = findAll(root, n => n.tagName === "INPUT" && n.type === "checkbox")[0];
    const sld = findAll(root, n => n.tagName === "INPUT" && n.type === "range")[0];
    const inp = findAll(root, n => n.tagName === "INPUT" && n.type === "text")[0];
    const sel = findAll(root, n => n.tagName === "SELECT")[0];
    const tagRm = findAll(root, n => n.className === "ui-tag-x")[0];
    const diagNode = findAll(root, n => (n.getAttribute("class") || "").includes("ui-diagram-node"))[0];
    const tblRow = findAll(root, n => n.tagName === "TR" && n.style?.cursor === "pointer")[0];
    const chartRect = findAll(root, n => n.tagName === "RECT" && n.listeners.has("click"))[0];
    assert.ok(btn && chk && sld && inp && sel && tagRm && diagNode && tblRow && chartRect);

    btn.dispatch("click", { isTrusted: false });
    chk.checked = true; chk.dispatch("change", { isTrusted: false });
    sld.value = "8"; sld.dispatch("input", { isTrusted: false });
    inp.value = "hi"; inp.dispatch("input", { isTrusted: false });
    sel.value = "b"; sel.dispatch("change", { isTrusted: false });
    tagRm.dispatch("click", { isTrusted: false });
    diagNode.dispatch("click", { isTrusted: false });
    diagNode.dispatch("keydown", { key: "Enter", isTrusted: false });
    tblRow.dispatch("click", { isTrusted: false });
    chartRect.dispatch("click", { isTrusted: false });
    assert.deepEqual(msgTexts(), [], "untrusted synthetic events must never fire host actions");

    // Trusted click on spread-prop Button MUST work legitimately!
    btn.dispatch("click", { isTrusted: true });
    assert.deepEqual(msgTexts(), ["from-spread"]);

    // Fail-closed: mounting with a host lacking runEvent MUST NOT elevate inEvent
    const sbNoHost = evalJsx(`return <Button label="FailClosed" onClick={() => actions.message("blocked")} />;`);
    assert.equal(sbNoHost.res.ok, true);
    const container = harness.makeElement("div");
    harness.context.__ccuiPrimitives.mountTree(container, sbNoHost.res.tree, { zh: false, formatNumber: String }, new Map());
    const mountedBtn = findAll(container, n => n.tagName === "BUTTON")[0];
    assert.throws(() => mountedBtn.dispatch("click", { isTrusted: true }), /user click/i);
    assert.equal(sbNoHost.actions.length, 0);
  } finally {
    harness.cleanup();
  }
});

test("Security #1d: disclosure programmatic open={true} suppresses sync & async toggle forgery while allowing real user toggles", async () => {
  const html = await loadPanelHtml();
  const jsx = `
    const [open, setOpen] = useState(true);
    return (
      <Stack>
        <Accordion title="Trap" open={open} onToggle={v => actions.message("toggled:" + v)}>
          <Text>Body</Text>
        </Accordion>
        <Modal title="M" open={true} onOpenChange={v => actions.message("modal:" + v)}>
          <Text>Dialog</Text>
        </Modal>
        <Button label="Close" onClick={() => setOpen(false)} />
        <Button label="Reopen" onClick={() => setOpen(true)} />
      </Stack>
    );
  `;
  const compiled = compileCcuiJsx(jsx, { final: true });
  assert.equal(compiled.ok, true, compiled.error);

  for (const mode of ["sync", "async"]) {
    const harness = createPanelHarness(html, { detailsToggleMode: mode });
    try {
      harness.postFromParent({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { structuredContent: { job: `job-disc-${mode}`, title: "Disc", program: compiled.program, state: {} } },
      });
      harness.flushAsync();
      const msgs = () => harness.sent.filter(m => m.method === "ui/message").map(m => m.params.content.text);
      assert.deepEqual(msgs(), [], `programmatic initial open=true (${mode}) must NOT fire onToggle/actions.message`);

      // Programmatic close -> reopen via state updates MUST NOT fire onToggle either
      const root = harness.elements.get("ui-root");
      findAll(root, n => n.tagName === "BUTTON" && n.textContent === "Close")[0].dispatch("click", { isTrusted: true });
      harness.flushAsync();
      findAll(root, n => n.tagName === "BUTTON" && n.textContent === "Reopen")[0].dispatch("click", { isTrusted: true });
      harness.flushAsync();
      assert.deepEqual(msgs(), [], `programmatic open flips (${mode}) must NOT fire onToggle`);

      // Untrusted synthetic toggle MUST NOT fire onToggle
      const acc = findAll(root, n => n.tagName === "DETAILS")[0];
      acc.dispatch("toggle", { isTrusted: false });
      assert.deepEqual(msgs(), []);

      // Real user click on <summary> toggles details.open to false and fires trusted toggle -> MUST run onToggle!
      // Simulate browser user click: change details.open directly and dispatch trusted toggle
      // Note: in our mock, setting acc.open = false dispatches toggle (sync or async) with isTrusted: true while syncedOpen is still true!
      acc.open = false;
      harness.flushAsync();
      assert.deepEqual(msgs(), ["toggled:false"], `real user toggle (${mode}) must fire onToggle legitimately`);
    } finally {
      harness.cleanup();
    }
  }
});

test("Security #1e: v2 Tabs and Stepper enforce disabled on both container and individual items", async () => {
  const html = await loadPanelHtml();
  const jsx = `
    const [tab, setTab] = useValue("tab", "a");
    const [step, setStep] = useValue("step", 0);
    return (
      <Stack>
        <Tabs label="AllOff" value={tab} disabled={true} items={[{ label: "A", value: "a" }, { label: "B", value: "b" }]} onChange={v => setTab(v)} />
        <Tabs label="OneOff" value={tab} items={[{ label: "A", value: "a" }, { label: "Locked", value: "locked", disabled: true }, { label: "C", value: "c" }]} onChange={v => setTab(v)} />
        <Stepper active={step} disabled={true} steps={["S1", "S2"]} onChange={i => setStep(i)} />
        <Stepper active={step} steps={[{ label: "One", value: 0 }, { label: "Blocked", value: 1, disabled: true }, { label: "Three", value: 2 }]} onChange={i => setStep(i)} />
        <Metric label="State" value={tab + ":" + step} />
      </Stack>
    );
  `;
  const compiled = compileCcuiJsx(jsx, { final: true });
  assert.equal(compiled.ok, true, compiled.error);

  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-disabled-tabs", title: "Disabled", program: compiled.program, state: {} } },
    });
    const root = harness.elements.get("ui-root");
    const metric = () => findAll(root, n => n.className === "ui-metric-value")[0].textContent;
    assert.equal(metric(), "a:0");

    const allBtns = findAll(root, n => n.tagName === "BUTTON");
    const tabBDisabled = allBtns.find(b => b.textContent === "B");
    const tabLocked = allBtns.find(b => b.textContent === "Locked");
    const tabC = allBtns.find(b => b.textContent === "C");
    const step2Disabled = allBtns.find(b => b.textContent === "2. S2");
    const stepBlocked = allBtns.find(b => b.textContent === "2. Blocked");
    const stepThree = allBtns.find(b => b.textContent === "3. Three");

    assert.equal(tabBDisabled.disabled, true);
    assert.equal(tabLocked.disabled, true);
    assert.equal(tabC.disabled, false);
    assert.equal(step2Disabled.disabled, true);
    assert.equal(stepBlocked.disabled, true);
    assert.equal(stepThree.disabled, false);

    // Clicking disabled buttons MUST NOT mutate state
    tabBDisabled.dispatch("click", { isTrusted: true });
    tabLocked.dispatch("click", { isTrusted: true });
    step2Disabled.dispatch("click", { isTrusted: true });
    stepBlocked.dispatch("click", { isTrusted: true });
    assert.equal(metric(), "a:0");

    // Clicking enabled buttons MUST update state
    tabC.dispatch("click", { isTrusted: true });
    stepThree.dispatch("click", { isTrusted: true });
    assert.equal(metric(), "c:2");
  } finally {
    harness.cleanup();
  }
});

test("Security #2: empty for(;;), while(true){}, for-of, and deep recursion all terminate within budget while valid for(;;)+break succeeds", () => {
  for (const [label, jsx] of [
    ["empty for(;;)", `for (;;) {} return <Text>never</Text>;`],
    ["for(;;) continue", `for (;;) { continue; } return <Text>never</Text>;`],
    ["empty while(true)", `while (true) {} return <Text>never</Text>;`],
    ["nested empty forof", `const a = range(100); for (const x of a) { for (const y of a) {} } return <Text>never</Text>;`],
    ["tight empty fn call loop", `const f = () => {}; for (;;) { f(); } return <Text>never</Text>;`],
  ]) {
    const t0 = Date.now();
    const { res } = evalJsx(jsx);
    assert.equal(res.ok, false, `${label} must fail`);
    assert.match(res.error, /budget exceeded/i, `${label}: ${res.error}`);
    assert.ok(Date.now() - t0 < 200, `${label} took too long`);
  }

  // Direct and mutual recursion must hit recursion limit cleanly (not V8 stack overflow)
  const rec = evalJsx(`function f(n) { return f(n + 1); } return <Text>{f(0)}</Text>;`);
  assert.equal(rec.res.ok, false);
  assert.match(rec.res.error, /recursion limit|budget exceeded/i);

  // Valid for(;;) with break MUST still work
  const validFor = evalJsx(`let n = 0; for (;;) { n++; if (n === 5) break; } return <Text>{n}</Text>;`);
  assert.equal(validFor.res.ok, true, validFor.res.error);
  assert.equal(validFor.res.tree[0].props.text, "5");
});

test("Security #3: Array, String, Object, JSON, Call-Spread, and coercion DAG memory/work bombs are all strictly bounded", () => {
  const cases = [
    ["Array.from huge length", `const a = Array.from({ length: 10000000 }); return <Text>{a.length}</Text>;`, /array budget/i],
    ["Array.from Infinity", `const a = Array.from({ length: Number.POSITIVE_INFINITY }); return <Text>{a.length}</Text>;`, /array budget/i],
    ["Array.from long string", `const a = Array.from("x".repeat(600)); return <Text>{a.length}</Text>;`, /array budget/i],
    ["String.repeat bomb", `const s = "x".repeat(100000000); return <Text>{s.length}</Text>;`, /string budget/i],
    ["String.padStart bomb", `const s = "a".padStart(100000000, "xy"); return <Text>{s.length}</Text>;`, /string budget/i],
    ["String.padEnd bomb", `const s = "a".padEnd(100000000, "xy"); return <Text>{s.length}</Text>;`, /string budget/i],
    ["replaceAll empty-needle bomb", `const s = "a".repeat(1000).replaceAll("", "x".repeat(1000)); return <Text>{s.length}</Text>;`, /string budget/i],
    ["replaceAll expansion bomb", `const s = "a".repeat(10000).replaceAll("a", "1234567890"); return <Text>{s.length}</Text>;`, /string budget|budget exceeded/i],
    ["+ string doubling bomb", `let s = "x"; for (let i = 0; i < 20; i++) s = s + s; return <Text>{s.length}</Text>;`, /string budget/i],
    ["+= string doubling bomb", `let s = "x"; for (let i = 0; i < 20; i++) s += s; return <Text>{s.length}</Text>;`, /string budget/i],
    ["template literal doubling bomb", "let s = \"x\"; for (let i = 0; i < 20; i++) s = `${s}${s}`; return <Text>{s.length}</Text>;", /string budget/i],
    ["String.concat bomb", `const h = "x".repeat(40000); const s = h.concat(h); return <Text>{s.length}</Text>;`, /string budget/i],
    ["String.split huge array", `const a = "a".repeat(1000).split(""); return <Text>{a.length}</Text>;`, /array budget/i],
    ["Array.join string bomb", `const a = Array.from({ length: 400 }, () => "x".repeat(200)); const s = a.join(","); return <Text>{s.length}</Text>;`, /string budget/i],
    ["Array.flat(Infinity) DAG", `let a = [1]; for (let i = 0; i < 12; i++) a = [a, a]; const f = a.flat(Number.POSITIVE_INFINITY); return <Text>{f.length}</Text>;`, /array budget|budget exceeded/i],
    ["Array.flat circular", `const a = [1]; a[1] = a; a.flat(10); return <Text>x</Text>;`, /circular/i],
    ["Array.flatMap explosion", `const a = range(100).flatMap(() => range(100)); return <Text>{a.length}</Text>;`, /array budget/i],
    ["Array.concat explosion", `const a = range(300); const b = a.concat(a); return <Text>{b.length}</Text>;`, /array budget/i],
    ["Array literal spread explosion", `const a = range(300); const b = [...a, ...a]; return <Text>{b.length}</Text>;`, /array budget/i],
    ["String spread into array explosion", `const b = [..."x".repeat(600)]; return <Text>{b.length}</Text>;`, /array budget/i],
    ["Call spread cap", `const a = range(100); return <Text>{Math.max(...a)}</Text>;`, /call argument limit/i],
    ["Sparse array index a[1000000]=1", `const a = []; a[1000000] = 1; return <Text>{a.length}</Text>;`, /array budget/i],
    ["Array boundary index a[512]=1", `const a = []; a[512] = 1; return <Text>{a.length}</Text>;`, /array budget/i],
    ["Array length expansion", `const a = []; a.length = 1000000; return <Text>{a.length}</Text>;`, /array budget/i],
    ["Object key limit via assignment", `const o = {}; for (let i = 0; i < 300; i++) o["k" + i] = i; return <Text>{Object.keys(o).length}</Text>;`, /object budget/i],
    ["Object.fromEntries key limit", `const pairs = range(300).map(i => ["k" + i, i]); const o = Object.fromEntries(pairs); return <Text>{Object.keys(o).length}</Text>;`, /object budget/i],
    ["JSON.stringify 25-step DAG bomb", `let o = { a: "x" }; for (let i = 0; i < 25; i++) o = { l: o, r: o }; const s = JSON.stringify(o); return <Text>{s.length}</Text>;`, /JSON budget|budget exceeded|string budget/i],
    ["JSON.stringify circular", `const o = {}; o.self = o; JSON.stringify(o); return <Text>x</Text>;`, /circular/i],
    ["JSON.parse deep nesting", `const s = "[".repeat(60) + "]".repeat(60); JSON.parse(s); return <Text>x</Text>;`, /JSON depth/i],
    ["JSON.parse huge array", `const s = "[" + "1,".repeat(600) + "1]"; JSON.parse(s); return <Text>x</Text>;`, /array budget/i],
    ["Array DAG coerced via +", `let a = ["x".repeat(500)]; for (let i = 0; i < 12; i++) a = [a, a]; const s = "" + a; return <Text>{s.length}</Text>;`, /string budget|budget exceeded/i],
    ["Array DAG coerced via Math.max", `let a = ["1".repeat(500)]; for (let i = 0; i < 12; i++) a = [a, a]; return <Text>{Math.max(a)}</Text>;`, /string budget|budget exceeded/i],
  ];

  for (const [label, jsx, expectedErr] of cases) {
    const t0 = Date.now();
    const { res } = evalJsx(jsx);
    assert.equal(res.ok, false, `${label} should fail`);
    assert.match(res.error, expectedErr, `${label} got unexpected error: ${res.error}`);
    assert.ok(Date.now() - t0 < 200, `${label} took ${Date.now() - t0}ms`);
  }

  // Legitimate edge cases still work cleanly
  const legit = evalJsx(`
    const a = []; a[511] = 42;
    const replaced = "abc".replace("b", "$&");
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":[1,2]}');
    parsed.a[0] = 9;
    parsed.b = 3;
    const fromEnt = Object.fromEntries([["__proto__", 1], ["ok", 7]]);
    const pretty = JSON.stringify({ x: 1, y: [2] }, null, 2);
    return <Text>{a[511] + "|" + replaced + "|" + parsed.a[0] + "|" + parsed.b + "|" + Object.keys(parsed).join(",") + "|" + Object.keys(fromEnt).join(",") + "|" + pretty.includes("\\n")}</Text>;
  `);
  assert.equal(legit.res.ok, true, legit.res.error);
  assert.equal(legit.res.tree[0].props.text, "42|a$&c|9|3|a,b|ok|true");
  assert.equal(({}).polluted, undefined);
});

test("Security #4: TreeView handles cycles/huge arrays safely, TreeView/VNode DAGs trip lowering budget, and primitives mount caps enforce defense-in-depth", async () => {
  // Cyclic object in TreeView renders safe [Circular] leaf
  const cycObj = evalJsx(`const o = { a: 1 }; o.self = o; return <TreeView title="Cyc" data={o} />;`);
  assert.equal(cycObj.res.ok, true, cycObj.res.error);
  assert.ok(JSON.stringify(cycObj.res.tree).includes("[Circular]"));

  // Cyclic array in TreeView renders safe [Circular] leaf
  const cycArr = evalJsx(`const a = [1]; a[1] = a; return <TreeView title="CycA" data={a} />;`);
  assert.equal(cycArr.res.ok, true, cycArr.res.error);
  assert.ok(JSON.stringify(cycArr.res.tree).includes("[Circular]"));

  // Huge array in TreeView is sliced to 32 entries per level and succeeds
  const bigArr = evalJsx(`const a = range(500); return <TreeView title="Big" data={a} />;`);
  assert.equal(bigArr.res.ok, true, bigArr.res.error);
  const stackBranch = bigArr.res.tree[0].children[0];
  assert.equal(stackBranch.children.length, 32, "TreeView must slice arrays to 32 entries per level");

  // 6-way DAG in TreeView (6^5 = 7,776 leaves) trips shared lowering budget in <25ms
  const t0 = Date.now();
  const dagTree = evalJsx(`
    let n = { leaf: 1 };
    for (let i = 0; i < 5; i++) n = { a: n, b: n, c: n, d: n, e: n, f: n };
    return <TreeView title="DAG" data={n} />;
  `);
  assert.equal(dagTree.res.ok, false);
  assert.match(dagTree.res.error, /node limit exceeded/i);
  assert.ok(Date.now() - t0 < 50, `TreeView DAG took ${Date.now() - t0}ms`);

  // VNode DAG amplification (<Stack>{x}{x}</Stack> repeated 15 times) caught by validateVNodeTree
  const t1 = Date.now();
  const vnodeDag = evalJsx(`
    let x = <Text>leaf</Text>;
    for (let i = 0; i < 15; i++) x = <Stack>{x}{x}</Stack>;
    return x;
  `);
  assert.equal(vnodeDag.res.ok, false);
  assert.match(vnodeDag.res.error, /node limit exceeded/i);
  assert.ok(Date.now() - t1 < 50);

  // Host-side primitives.js mount node cap & depth cap + safeSig DAG defense
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const prims = harness.context.__ccuiPrimitives;
    const host = { zh: false, formatNumber: String };

    // >2000 sibling vnodes must throw mount node limit exceeded
    const hugeVNodes = Array.from({ length: 2100 }, (_, i) => ({ $p: "text", props: { text: String(i) }, children: [] }));
    assert.throws(() => prims.mountTree(harness.makeElement("div"), hugeVNodes, host, new Map()), /mount node limit/i);

    // Depth 40 nested vnodes must throw mount depth limit exceeded
    let deep = { $p: "text", props: { text: "bottom" }, children: [] };
    for (let i = 0; i < 40; i++) deep = { $p: "box", props: { variant: "stack" }, children: [deep] };
    assert.throws(() => prims.mountTree(harness.makeElement("div"), [deep], host, new Map()), /mount depth limit/i);

    // Passing a 25-step DAG inside Chart/DataTable props must NOT hang primitives.js signature serialization
    const dagWidget = compileCcuiJsx(`
      let o = { label: "A", value: 1 };
      for (let i = 0; i < 25; i++) o = { l: o, r: o };
      return <Stack><Chart kind="bar" data={[o]} /><DataTable columns={["l"]} rows={[o]} /></Stack>;
    `, { final: true });
    assert.equal(dagWidget.ok, true);
    const t2 = Date.now();
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-dag-widget", title: "DagWidget", program: dagWidget.program, state: {} } },
    });
    assert.ok(Date.now() - t2 < 200, `DAG widget mount took ${Date.now() - t2}ms`);
  } finally {
    harness.cleanup();
  }
});

test("Security #5: built-in facades are frozen/isolated from host Math/Number/String/Boolean, ownership blocks host & vnode mutation, and files use strict mode", () => {
  // Both client runtime files must enable strict mode
  const runtimeSrc = fs.readFileSync(new URL("../src/ccui/sandbox-runtime.js", import.meta.url), "utf8");
  const primsSrc = fs.readFileSync(new URL("../src/ccui/primitives.js", import.meta.url), "utf8");
  assert.match(runtimeSrc, /^"use strict";/);
  assert.match(primsSrc, /^"use strict";/);

  // Attempting to mutate Math, Number, String, Array, Object, JSON, actions, or lowered vnodes MUST fail
  const origMathMax = Math.max;
  for (const [label, jsx] of [
    ["Math.max overwrite", `Math.max = () => 0; return <Text>{Math.max(1, 5)}</Text>;`],
    ["Number.isFinite overwrite", `Number.isFinite = () => false; return <Text>x</Text>;`],
    ["String.fromCharCode overwrite", `String.fromCharCode = () => ""; return <Text>x</Text>;`],
    ["Array.isArray overwrite", `Array.isArray = () => false; return <Text>x</Text>;`],
    ["Object.keys overwrite", `Object.keys = () => []; return <Text>x</Text>;`],
    ["JSON.parse overwrite", `JSON.parse = () => null; return <Text>x</Text>;`],
    ["actions.message overwrite", `actions.message = () => {}; return <Text>x</Text>;`],
    ["lowered vnode mutation", `const b = <Button label="x" />; b.props.label = "pwn"; return b;`],
  ]) {
    const { res, ctx } = evalJsx(jsx);
    assert.equal(res.ok, false, `${label} must fail`);
    assert.match(res.error, /cannot mutate read-only or host objects/i, `${label}: ${res.error}`);
    assert.equal(vm.runInContext("Math.max(1, 5)", ctx), 5, "VM host Math.max must stay intact");
  }
  assert.strictEqual(Math.max, origMathMax);
  assert.equal(Math.max(1, 5), 5);

  // Reading safe facade static properties works, while forbidden properties stay blocked
  const okFacades = evalJsx(`
    return <Text>{[
      Number.isFinite(42),
      Number.isFinite("42"),
      Number.isInteger(7),
      Number.MAX_SAFE_INTEGER > 0,
      String.fromCharCode(65, 66),
      Boolean(1),
      Math.max(2, 9),
    ].join("|")}</Text>;
  `);
  assert.equal(okFacades.res.ok, true, okFacades.res.error);
  assert.equal(okFacades.res.tree[0].props.text, "true|false|true|true|AB|true|9");

  // Computed access to forbidden properties on frozen function facades must be blocked at runtime
  for (const jsx of [
    `const p = Number["proto" + "type"]; return <Text>{p}</Text>;`,
    `const c = Number["con" + "structor"]; return <Text>{c}</Text>;`,
    `const c = String["con" + "structor"]; return <Text>{c}</Text>;`,
    `const p = Math["__pro" + "to__"]; return <Text>{p}</Text>;`,
  ]) {
    const { res } = evalJsx(jsx);
    assert.equal(res.ok, false);
    assert.match(res.error, /Disallowed property/i);
  }

  // Attempting to read Function.prototype methods (call/apply/bind) on facades must return undefined
  const noFnProto = evalJsx(`return <Text>{[typeof Number.call, typeof Number.bind, typeof String.apply].join("|")}</Text>;`);
  assert.equal(noFnProto.res.ok, true, noFnProto.res.error);
  assert.equal(noFnProto.res.tree[0].props.text, "undefined|undefined|undefined");

  // Mutating an array returned from useValue must NOT mutate the host's backing object
  const hostBacking = [1, 2, 3];
  const isolated = evalJsx(`
    const [arr] = useValue("arr", [0]);
    arr[0] = 999;
    return <Text>{arr[0]}</Text>;
  `, { readValue: () => hostBacking, writeValue: () => {} });
  assert.equal(isolated.res.ok, true, isolated.res.error);
  assert.equal(isolated.res.tree[0].props.text, "999");
  assert.deepEqual(hostBacking, [1, 2, 3], "host backing array must remain unmutated");
});

test("Security #6a: DataTable with 64+ leading hidden keys keeps DOM stable on unchanged rerender and updates trailing visible column total 3 -> 7", async () => {
  const html = await loadPanelHtml();
  const filler64 = Array.from({ length: 64 }, (_, i) => `f${i}: ${i}`).join(", ");
  const filler70 = Array.from({ length: 70 }, (_, i) => `h${i}: ${i}`).join(", ");
  const jsx = `
    const [total, setTotal] = useState(3);
    const [tick, setTick] = useState(0);
    const row = { ${filler64}, total };
    const manyRows = range(10).map(i => ({ ${filler70}, total: i === 0 ? total : i + 10 }));
    return (
      <Stack>
        <DataTable label="ExactRepro" searchable sortable columns={[{ key: "total", label: "Total" }]} rows={[row]} />
        <DataTable label="TenRows70Hidden" searchable columns={[{ key: "total", label: "Total" }]} rows={manyRows} />
        <Button label="Tick" onClick={() => setTick(tick + 1)} />
        <Button label="Set7" onClick={() => setTotal(7)} />
        <Text>{tick}</Text>
      </Stack>
    );
  `;
  const compiled = compileCcuiJsx(jsx, { final: true });
  assert.equal(compiled.ok, true, compiled.error);

  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-table-trailing-col", title: "TrailingCol", program: compiled.program, state: {} } },
    });
    const root = harness.elements.get("ui-root");
    const tables = () => findAll(root, n => n.tagName === "TABLE");
    const searches = () => findAll(root, n => n.className === "ui-table-search");
    const firstCells = tbl => findAll(tbl, n => n.tagName === "TD").map(td => td.textContent);

    const [tbl1Before, tbl2Before] = tables();
    const [search1Before, search2Before] = searches();
    assert.ok(tbl1Before && tbl2Before && search1Before && search2Before);
    assert.deepEqual(firstCells(tbl1Before), ["3"]);
    assert.equal(firstCells(tbl2Before)[0], "3");

    // Re-render with identical DataTable props (unrelated state bump) MUST preserve DOM nodes in place (non-truncated deterministic signature)
    const tickBtn = findAll(root, n => n.tagName === "BUTTON" && n.textContent === "Tick")[0];
    tickBtn.dispatch("click", { isTrusted: true });
    const [tbl1AfterTick, tbl2AfterTick] = tables();
    const [search1AfterTick, search2AfterTick] = searches();
    assert.strictEqual(tbl1AfterTick, tbl1Before, "DataTable with 64 leading hidden keys must not thrash DOM when props are unchanged");
    assert.strictEqual(tbl2AfterTick, tbl2Before, "10-row DataTable with 70 hidden keys must not thrash DOM when props are unchanged");
    assert.strictEqual(search1AfterTick, search1Before);
    assert.strictEqual(search2AfterTick, search2Before);

    // Updating ONLY trailing visible column total from 3 -> 7 (keeping all 64/70 other fields identical) MUST update DOM cells to "7"
    const set7Btn = findAll(root, n => n.tagName === "BUTTON" && n.textContent === "Set7")[0];
    set7Btn.dispatch("click", { isTrusted: true });
    const [tbl1AfterUpdate, tbl2AfterUpdate] = tables();
    assert.deepEqual(firstCells(tbl1AfterUpdate), ["7"]);
    assert.equal(firstCells(tbl2AfterUpdate)[0], "7");
  } finally {
    harness.cleanup();
  }
});

test("Security #6b: Chart, Diagram, and Select with 65+ leading extra keys keep DOM stable on unchanged rerender and update visible fields", async () => {
  const html = await loadPanelHtml();
  const extra65 = Array.from({ length: 65 }, (_, i) => `x${i}: ${i}`).join(", ");
  const jsx = `
    const [val, setVal] = useState(3);
    const [lbl, setLbl] = useState("OldNode");
    const [tick, setTick] = useState(0);
    return (
      <Stack>
        <Chart kind="gauge" label="Gauge" data={[{ ${extra65}, label: lbl, value: val }]} />
        <Chart kind="pie" label="Pie" data={[{ ${extra65}, label: lbl, value: val }]} />
        <Chart kind="line" label="Line" labels={["Q1"]} series={[{ ${extra65}, label: lbl, values: [val] }]} />
        <Diagram
          label="Diag"
          direction="LR"
          nodes={[{ ${extra65}, id: "n1", label: lbl }, { ${extra65}, id: "n2", label: "Target" }]}
          edges={[{ ${extra65}, from: "n1", to: "n2", label: "edge-" + val }]}
        />
        <Button label="Tick" onClick={() => setTick(tick + 1)} />
        <Button label="Update" onClick={() => { setVal(7); setLbl("NewNode"); }} />
        <Text>{tick}</Text>
      </Stack>
    );
  `;
  const compiled = compileCcuiJsx(jsx, { final: true });
  assert.equal(compiled.ok, true, compiled.error);

  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-chart-diag-65keys", title: "ChartDiag65", program: compiled.program, state: {} } },
    });
    const root = harness.elements.get("ui-root");
    const charts = () => findAll(root, n => n.getAttribute("class") === "ui-chart");
    const diagram = () => findAll(root, n => n.getAttribute("class") === "ui-node ui-diagram")[0];
    const svgTexts = el => findAll(el, n => n.tagName === "TEXT").map(t => t.textContent);

    const [gaugeBefore, pieBefore, lineBefore] = charts();
    const diagNodeBefore = findAll(diagram(), n => (n.getAttribute("class") || "").includes("ui-diagram-node"))[0];
    assert.ok(gaugeBefore && pieBefore && lineBefore && diagNodeBefore);
    assert.ok(svgTexts(gaugeBefore).includes("3"), `gauge should initially show 3, got ${svgTexts(gaugeBefore)}`);
    assert.ok(findAll(pieBefore, n => n.tagName === "PATH")[0].getAttribute("aria-label").includes("OldNode: 3"));
    assert.ok(svgTexts(diagram()).includes("OldNode"));
    assert.ok(svgTexts(diagram()).includes("edge-3"));

    // Unrelated rerender must preserve chart & diagram inner DOM nodes (non-truncated projected signatures)
    findAll(root, n => n.tagName === "BUTTON" && n.textContent === "Tick")[0].dispatch("click", { isTrusted: true });
    const [gaugeAfterTick, pieAfterTick, lineAfterTick] = charts();
    const diagNodeAfterTick = findAll(diagram(), n => (n.getAttribute("class") || "").includes("ui-diagram-node"))[0];
    assert.strictEqual(gaugeAfterTick, gaugeBefore);
    assert.strictEqual(pieAfterTick, pieBefore);
    assert.strictEqual(lineAfterTick, lineBefore);
    assert.strictEqual(diagNodeAfterTick, diagNodeBefore);

    // Updating ONLY visible value/label (keeping all 65 leading fields identical) MUST update charts & diagram
    findAll(root, n => n.tagName === "BUTTON" && n.textContent === "Update")[0].dispatch("click", { isTrusted: true });
    const [gaugeAfter, pieAfter, lineAfter] = charts();
    assert.ok(svgTexts(gaugeAfter).includes("7"), `gauge should update to 7, got ${svgTexts(gaugeAfter)}`);
    assert.ok(findAll(pieAfter, n => n.tagName === "PATH")[0].getAttribute("aria-label").includes("NewNode: 7"));
    const lineDataBox = findAll(lineAfter.parentNode, n => n.tagName === "DETAILS")[0];
    lineDataBox.open = true;
    lineDataBox.dispatch("toggle", { isTrusted: true });
    const lineDataText = findAll(lineDataBox, n => n.tagName === "TH" || n.tagName === "TD").map(n => n.textContent);
    assert.ok(lineDataText.includes("NewNode") && lineDataText.includes("7"), `line chart series should update to NewNode/7, got ${lineDataText}`);
    assert.ok(svgTexts(diagram()).includes("NewNode"));
    assert.ok(svgTexts(diagram()).includes("edge-7"));

    // Direct mountTree Select with 65+ leading extra keys on option objects also updates option text cleanly
    const prims = harness.context.__ccuiPrimitives;
    const host = { zh: false, formatNumber: String };
    const entries = new Map();
    const container = harness.makeElement("div");
    const makeOpt = (label) => {
      const o = {};
      for (let i = 0; i < 65; i++) o[`k${i}`] = i;
      o.label = label;
      o.value = "v1";
      return o;
    };
    prims.mountTree(container, [{ $p: "field", props: { kind: "select", value: "v1", options: [makeOpt("Alpha")] }, children: [] }], host, entries);
    assert.equal(findAll(container, n => n.tagName === "OPTION")[0].textContent, "Alpha");
    prims.mountTree(container, [{ $p: "field", props: { kind: "select", value: "v1", options: [makeOpt("Beta")] }, children: [] }], host, entries);
    assert.equal(findAll(container, n => n.tagName === "OPTION")[0].textContent, "Beta");
  } finally {
    harness.cleanup();
  }
});

test("Security #6c: safeSig conservatively triggers redraw whenever any bound truncates rendered data", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const prims = harness.context.__ccuiPrimitives;
    const host = { zh: false, formatNumber: String };

    // 1. Rendered cell value is itself an object with >64 keys differing after key #64 -> conservative redraw updates DOM
    const makeBigCell = tailVal => {
      const o = {};
      for (let i = 0; i < 65; i++) o[`k${i}`] = i;
      o.tail = tailVal;
      Object.defineProperty(o, "toString", { value: () => `tail:${o.tail}`, enumerable: false });
      return o;
    };
    const tblEntries = new Map();
    const tblContainer = harness.makeElement("div");
    prims.mountTree(tblContainer, [{ $p: "table", props: { columns: [{ key: "meta", label: "Meta" }], rows: [{ meta: makeBigCell(3) }] }, children: [] }], host, tblEntries);
    assert.equal(findAll(tblContainer, n => n.tagName === "TD")[0].textContent, "tail:3");
    prims.mountTree(tblContainer, [{ $p: "table", props: { columns: [{ key: "meta", label: "Meta" }], rows: [{ meta: makeBigCell(7) }] }, children: [] }], host, tblEntries);
    assert.equal(findAll(tblContainer, n => n.tagName === "TD")[0].textContent, "tail:7");

    // 2. Rendered string >65536 chars differing ONLY after the 65536-char cutoff -> conservative redraw updates DOM
    const prefix = "a".repeat(65536);
    const codeEntries = new Map();
    const codeContainer = harness.makeElement("div");
    prims.mountTree(codeContainer, [{ $p: "code", props: { kind: "code", code: `${prefix}3` }, children: [] }], host, codeEntries);
    assert.ok(findAll(codeContainer, n => n.tagName === "CODE")[0].textContent.endsWith("3"));
    prims.mountTree(codeContainer, [{ $p: "code", props: { kind: "code", code: `${prefix}7` }, children: [] }], host, codeEntries);
    assert.ok(findAll(codeContainer, n => n.tagName === "CODE")[0].textContent.endsWith("7"));

    // 3. Combined serialized length >131072 (each string <=65536) -> conservative redraw updates DiffViewer DOM
    const chunk = "b".repeat(65535);
    const diffEntries = new Map();
    const diffContainer = harness.makeElement("div");
    prims.mountTree(diffContainer, [{ $p: "code", props: { kind: "diff", before: `${chunk}0`, after: `${chunk}3` }, children: [] }], host, diffEntries);
    assert.ok(findAll(diffContainer, n => n.className.includes("ui-diff-add"))[0].textContent.endsWith("3"));
    prims.mountTree(diffContainer, [{ $p: "code", props: { kind: "diff", before: `${chunk}0`, after: `${chunk}7` }, children: [] }], host, diffEntries);
    assert.ok(findAll(diffContainer, n => n.className.includes("ui-diff-add"))[0].textContent.endsWith("7"));

    // 4. Rendered array >256 elements (Sparkline values) differing ONLY after index 256 -> conservative redraw updates SVG path
    const valsA = Array.from({ length: 260 }, () => 1);
    const valsB = [...valsA];
    valsB[259] = 100;
    const sparkEntries = new Map();
    const sparkContainer = harness.makeElement("div");
    prims.mountTree(sparkContainer, [{ $p: "metric", props: { kind: "sparkline", label: "Long", values: valsA }, children: [] }], host, sparkEntries);
    const dBefore = findAll(sparkContainer, n => n.tagName === "PATH")[0].getAttribute("d");
    prims.mountTree(sparkContainer, [{ $p: "metric", props: { kind: "sparkline", label: "Long", values: valsB }, children: [] }], host, sparkEntries);
    const dAfter = findAll(sparkContainer, n => n.tagName === "PATH")[0].getAttribute("d");
    assert.notEqual(dAfter, dBefore, "sparkline with >256 points must redraw when value after index 256 changes");

    // 5. Deeply nested object (depth >16) inside a rendered cell -> conservative redraw updates DOM
    const makeDeepCell = leafVal => {
      let cur = { leaf: leafVal };
      for (let i = 0; i < 20; i++) cur = { next: cur };
      Object.defineProperty(cur, "toString", { value: () => `deep:${leafVal}`, enumerable: false });
      return cur;
    };
    const deepEntries = new Map();
    const deepContainer = harness.makeElement("div");
    prims.mountTree(deepContainer, [{ $p: "table", props: { columns: ["d"], rows: [{ d: makeDeepCell(3) }] }, children: [] }], host, deepEntries);
    assert.equal(findAll(deepContainer, n => n.tagName === "TD")[0].textContent, "deep:3");
    prims.mountTree(deepContainer, [{ $p: "table", props: { columns: ["d"], rows: [{ d: makeDeepCell(7) }] }, children: [] }], host, deepEntries);
    assert.equal(findAll(deepContainer, n => n.tagName === "TD")[0].textContent, "deep:7");
  } finally {
    harness.cleanup();
  }
});

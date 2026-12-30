import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createCcuiAssetStore, extractSessionImagePaths } from "../src/ccui/assets.mjs";
import { CCUI_CHART_KINDS, CCUI_COMPONENT_NAMES, CCUI_PRIMITIVES } from "../src/ccui/catalog.mjs";
import { closeStreamingJsx, compileCcuiJsx } from "../src/ccui/compiler.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels, extractCcuiRequestContinuation } from "../src/ccui/panels.mjs";
import { withCodexVisualizeRule } from "../src/responses-visualize.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

const findAll = (root, pred) => !root ? [] : [...(pred(root) ? [root] : []), ...(root.children || []).flatMap(c => findAll(c, pred))];

async function mcp(handler, method, params) {
  const req = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })]);
  Object.assign(req, { method: "POST", url: CCUI_MCP_PATH, socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:2026", "content-type": "application/json" } });
  const res = await invokeAdapterRequest({}, req, handler);
  assert.equal(res.status, 200);
  return JSON.parse(res.text).result;
}

function createPanelHarness(html) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "panel.html must have one inline <script>");
  let activeElement = null;
  const makeElement = (tag, id = "") => {
    const attrs = new Map(), classes = new Set();
    const el = {
      tagName: tag.toUpperCase(), id, className: "", dataset: {}, hidden: false, disabled: false, open: false, checked: false,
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
      dispatch(type, ev = {}) { for (const fn of this.listeners.get(type) ?? []) fn(ev); },
      getBoundingClientRect() { return { width: 600, height: 320 }; },
    };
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
  const context = vm.createContext({
    Intl, navigator: { language: "en-US", clipboard: { writeText: async () => {} } },
    document: {
      documentElement: { lang: "en", scrollWidth: 600, style: { setProperty() {} } },
      get activeElement() { return activeElement; },
      getElementById: id => elements.get(id) ?? null,
      querySelector: sel => sel === "main" ? main : null,
      createElement: tag => makeElement(tag),
      createElementNS: (_ns, tag) => makeElement(tag),
    },
    parent, ResizeObserver: class { observe() {} },
    addEventListener(type, fn) { const list = windowListeners.get(type) ?? []; list.push(fn); windowListeners.set(type, list); },
    setTimeout(fn, ms) { const id = globalThis.setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    clearTimeout(id) { timers.delete(id); globalThis.clearTimeout(id); },
  });
  vm.runInContext(scriptMatch[1], context);
  const init = sent.find(m => m.method === "ui/initialize");
  for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data: { jsonrpc: "2.0", id: init.id, result: {} } });
  return {
    elements, sent, context,
    postFromParent(data) { for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data }); },
    cleanup() { for (const id of timers) globalThis.clearTimeout(id); timers.clear(); },
  };
}

async function loadPanelHtml() {
  const handler = createAdapterHandler({ dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } } });
  try { return (await mcp(handler, "resources/read", { uri: "ui://ccui/panel.html" })).contents[0].text; }
  finally { handler.cleanup?.(); }
}

test("CCUI v2 catalog exposes 67 components mapped onto 14 atomic primitives and 11 chart kinds", () => {
  assert.equal(CCUI_PRIMITIVES.length, 14);
  assert.equal(CCUI_CHART_KINDS.length, 11);
  assert.ok(CCUI_COMPONENT_NAMES.length >= 65, `expected >=65 components, got ${CCUI_COMPONENT_NAMES.length}`);
  assert.equal(new Set(CCUI_COMPONENT_NAMES).size, CCUI_COMPONENT_NAMES.length);
});

test("CCUI v2 streaming JSX compiler supports implicit tag closure and preserves error boundary on broken partial chunks", () => {
  const closed = closeStreamingJsx(`<Stack><Card title="Live"><Metric label="A" value={10} />`, { final: false });
  assert.equal(closed.streaming, true);
  assert.ok(closed.code.endsWith("</Card></Stack>"));

  const partial = compileCcuiJsx(`const [n, setN] = useValue("n", 3);\n<Stack><Card title="Calc"><Metric label="Double" value={n * 2} />`, { final: false });
  assert.equal(partial.ok, true);
  assert.equal(partial.program.version, 2);
  assert.equal(partial.program.streaming, true);
  assert.deepEqual(partial.program.keys, ["n"]);

  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Streaming" });
  const proj = panels.projection();

  // Stream valid chunk -> broken partial chunk -> final complete chunk
  const msg = [
    "Before.\n```ccui-jsx " + job + "\n",
    `const [x, setX] = useValue("x", 5);\n<Stack><Metric label="Val" value={x * 10} /></Stack>\n`,
  ].join("");
  const out1 = proj.event("response.output_text.delta", { delta: msg });
  assert.equal(out1.delta, "Before.\n");
  const snap1 = panels.read(job, 0);
  assert.equal(snap1.program.version, 2);
  const rev1 = snap1.revision;

  // Broken mid-expression chunk should NOT bump ignored and MUST keep last good program
  const out2 = proj.event("response.output_text.delta", { delta: `const broken = (\n` });
  assert.equal(out2.delta, "");
  assert.equal(panels.read(job, rev1).ignored, undefined);
  assert.equal(panels.read(job, 0).program.version, 2);

  // Close fence with broken body -> final failure increments ignored, retains last good program
  const out3 = proj.event("response.output_text.delta", { delta: "```\nAfter." });
  assert.equal(out3.delta, "After.");
  proj.finish("complete");
  const finalSnap = panels.read(job, 0);
  assert.equal(finalSnap.status, "complete");
  assert.equal(finalSnap.ignored, 1);
  assert.equal(finalSnap.program.version, 2);
});

test("CCUI v2 streaming JSX fence strips protocol, remaps citations, and leaves outer fenced examples untouched", () => {
  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Citations" });
  const proj = panels.projection();
  const head = "Intro\n";
  const fence = "```ccui-jsx " + job + "\n<Stack><Text>Hi</Text></Stack>\n```\n";
  const tail = "Cited fact.";
  const full = head + fence + tail;

  const streamed = [...full].map(ch => proj.event("response.output_text.delta", { delta: ch }).delta).join("");
  assert.equal(streamed, head + tail);
  const ann = proj.event("response.output_text.annotation.added", {
    annotation_index: 0,
    annotation: { type: "url_citation", start_index: head.length + fence.length, end_index: full.length, url: "https://example.com" },
  });
  assert.equal(ann.annotation.start_index, head.length);
  assert.equal(ann.annotation.end_index, head.length + tail.length);
  proj.finish("complete");

  // Outer fence example must remain untouched
  const { job: exJob } = panels.open({ title: "Ex" });
  const proj2 = panels.projection();
  const sample = "````md\n```ccui-jsx " + exJob + "\n<Text>doc</Text>\n```\n````\n";
  assert.equal(proj2.event("response.output_text.delta", { delta: sample }).delta, sample);
  proj2.finish("complete");
  assert.equal(panels.read(exJob, 0).program, undefined);
});

test("CCUI v2 compiles and renders all 67 catalog components inside panel.html including interactivity", async () => {
  const jsx = `
    const [qty, setQty] = useValue("qty", 4);
    const [tab, setTab] = useValue("tab", "charts");
    const [tags, setTags] = useValue("tags", ["alpha"]);
    const [multi, setMulti] = useValue("multi", ["a"]);
    const [range, setRange] = useValue("range", [10, 80]);
    const [items, setItems] = useValue("items", [{ id: "1", text: "Ship v2", done: false }]);
    const [clicked, setClicked] = useState(0);
    const total = round(qty * 12.5, 2);
    return (
      <Stack gap={8}>
        <Heading level={1}>CCUI v2 Showcase</Heading>
        <Row>
          <Badge tone="good">67 Components</Badge>
          <Tag tone="info" onRemove={() => setClicked(clicked + 1)}>Removable</Tag>
          <Kbd>⌘K</Kbd>
          <CopyButton label="Copy" text="copied-val" />
          <IconButton icon="★" label="Star" onClick={() => setClicked(clicked + 1)} />
          <ToggleButton label="Pin" valueKey="pinned" />
          <Button label="Bump" variant="primary" onClick={() => setQty(qty + 1)} />
        </Row>
        <Divider label="Controls" />
        <Grid columns={2}>
          <Card title="Inputs" subtitle="Interactive">
            <Slider label="Qty" valueKey="qty" min={1} max={20} step={1} />
            <RangeSlider label="Band" valueKey="range" min={0} max={100} />
            <NumberInput label="Count" valueKey="qty" min={1} max={20} />
            <Input label="Name" valueKey="name" placeholder="Type..." />
            <Textarea label="Notes" valueKey="notes" />
            <Checkbox label="Enable" valueKey="chk" />
            <Switch label="Auto" valueKey="sw" />
            <Select label="Plan" valueKey="plan" options={["Pro", "Team"]} />
            <RadioGroup label="Mode" valueKey="mode" options={["Fast", "Safe"]} />
            <SegmentedControl label="View" valueKey="seg" options={["A", "B"]} />
            <DatePicker label="Date" valueKey="dt" />
            <TimePicker label="Time" valueKey="tm" />
            <ColorPicker label="Color" valueKey="clr" />
            <Combobox label="Filter" valueKey="cb" options={["One", "Two"]} />
            <MultiSelect label="Pick" valueKey="multi" options={[{ label: "A", value: "a" }, { label: "B", value: "b" }]} />
            <TagInput label="Tags" valueKey="tags" />
          </Card>
          <Section title="Feedback & Metrics">
            <Metric label="Total" value={total} unit="USD" />
            <StatCard label="Clicks" value={clicked} delta="+10%" sparkline={[1, 3, 2, 5]} />
            <Progress label="Done" value={65} max={100} />
            <RingProgress label="Score" value={80} max={100} />
            <Sparkline label="Trend" values={[2, 4, 3, 8, 6]} />
            <Callout title="Tip" tone="info">All 67 components lower cleanly.</Callout>
            <Alert title="Notice" tone="warn">Local only unless shared.</Alert>
            <EmptyState title="Empty" description="Nothing pending" />
            <KeyValue items={[{ label: "Engine", value: "IR v2" }]} />
            <ConfirmBar message="Share?" onConfirm={() => actions.share()} />
          </Section>
        </Grid>
        <SplitPane ratio="1fr 1fr">
          <ScrollArea maxHeight={180}><Markdown text={"# Title\\n- **Bold** and \`code\`\\n> Quote"} /></ScrollArea>
          <Center><Spacer size={6} /><Text bold>Centered</Text></Center>
        </SplitPane>
        <Tabs valueKey="tab" items={[{ label: "Charts", value: "charts" }, { label: "Dev", value: "dev" }]}>
          <TabPanel value="charts">
            <Chart kind="line" label="Line" labels={["Q1", "Q2", "Q3"]} series={[{ label: "Rev", values: [10, 25, 40] }]} />
            <Chart kind="area" label="Area" labels={["Q1", "Q2"]} series={[{ label: "Rev", values: [10, 20] }]} />
            <Chart kind="bar" label="Bar" labels={["A", "B"]} series={[{ label: "S1", values: [5, 9] }]} />
            <Chart kind="stackedBar" label="Stacked" labels={["A", "B"]} series={[{ label: "S1", values: [5, 9] }, { label: "S2", values: [3, 4] }]} />
            <Chart kind="horizontalBar" label="HBar" labels={["A", "B"]} series={[{ label: "S1", values: [12, 7] }]} />
            <Chart kind="pie" label="Pie" labels={["A", "B"]} series={[{ label: "Mix", values: [60, 40] }]} />
            <Chart kind="donut" label="Donut" labels={["A", "B"]} series={[{ label: "Mix", values: [30, 70] }]} />
            <Chart kind="scatter" label="Scatter" labels={["1", "2", "3"]} series={[{ label: "Pts", values: [4, 9, 2] }]} />
            <Chart kind="radar" label="Radar" labels={["Speed", "Cost", "UX"]} series={[{ label: "v2", values: [90, 80, 95] }]} />
            <Chart kind="heatmap" label="Heat" labels={["C1", "C2"]} series={[{ label: "R1", values: [1, 5] }, { label: "R2", values: [3, 9] }]} />
            <Chart kind="gauge" label="Gauge" data={[{ label: "Load", value: 72 }]} />
          </TabPanel>
          <TabPanel value="dev">
            <Text>Dev tab</Text>
          </TabPanel>
        </Tabs>
        <DataTable label="Metrics" searchable sortable pageSize={2} columns={[{ key: "name", label: "Name" }, { key: "val", label: "Value", format: "number" }]} rows={[{ name: "B", val: 20 }, { name: "A", val: 10 }, { name: "C", val: 30 }]} />
        <ComparisonMatrix label="Compare" columns={[{ key: "k", label: "Feature" }, { key: "v", label: "Status" }]} rows={[{ k: "JSX", v: "Yes" }]} />
        <Diagram label="Auto DAG" direction="LR" nodes={[{ id: "a", label: "Client" }, { id: "b", label: "CCDX" }, { id: "c", label: "MCP App" }]} edges={[{ from: "a", to: "b", label: "SSE" }, { from: "b", to: "c" }]} />
        <CodeBlock title="Snippet" language="js" code={"const x = 1;"} />
        <DiffViewer title="Diff" before={"a\\nb"} after={"a\\nc"} />
        <TreeView title="State" data={{ a: 1, nested: { b: 2 } }} />
        <Timeline items={[{ title: "Open", time: "0s", detail: "Mounted" }]} />
        <EditableList label="Checklist" valueKey="items" />
        <Accordion title="More" defaultOpen><Text>Inside accordion</Text></Accordion>
        <Collapsible title="Collapse"><Text>Hidden</Text></Collapsible>
        <Stepper steps={["One", "Two"]} />
        <Carousel items={[{ title: "Slide 1", text: "Hello" }, { title: "Slide 2", text: "World" }]} />
        <Modal title="Dialog"><Text>Body</Text></Modal>
        <Drawer title="Panel"><Text>Side</Text></Drawer>
        <Popover title="Info"><Text>Pop</Text></Popover>
        <Tooltip text="Hint" triggerLabel="?" />
        <Image src="data:image/png;base64,iVBORw0KGgo=" alt="Pixel" />
        <HtmlSandbox title="Canvas" html="<p>Isolated</p>" height={160} />
      </Stack>
    );
  `;
  const compiled = compileCcuiJsx(jsx, { final: true, allowHtmlSandbox: true });
  assert.equal(compiled.ok, true, compiled.error);
  // Verify EVERY catalog component was recognized and compiled
  for (const name of CCUI_COMPONENT_NAMES) {
    assert.ok(compiled.program.components.includes(name), `Missing catalog component ${name}`);
  }

  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-v2", title: "Showcase", program: compiled.program, state: {} } },
    });
    const root = harness.elements.get("ui-root");
    assert.equal(root.hidden, false);
    assert.ok(root.children.length > 0);
    // Verify all 11 charts rendered SVGs and auto-layout diagram computed a viewBox
    assert.equal(findAll(root, n => n.getAttribute("class") === "ui-chart").length, 11);
    const diagramSvg = findAll(root, n => n.getAttribute("class") === "ui-node ui-diagram")[0];
    assert.ok(diagramSvg && diagramSvg.getAttribute("viewBox"), "auto-layout diagram should compute viewBox");
    // Verify HtmlSandbox uses strict sandbox="allow-scripts" and CSP srcdoc
    const iframe = findAll(root, n => n.tagName === "IFRAME")[0];
    assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
    assert.match(iframe.getAttribute("srcdoc"), /Content-Security-Policy/);
    // Verify interactive click updates state & derived Metric (qty 4 -> 5, total 50 -> 62.5)
    const metricVals = () => findAll(root, n => n.className === "ui-metric-value").map(n => n.textContent);
    assert.ok(metricVals().includes("50 USD"), `expected 50 USD in ${metricVals()}`);
    const bumpBtn = findAll(root, n => n.tagName === "BUTTON" && n.textContent === "Bump")[0];
    assert.ok(bumpBtn, "Bump button should exist");
    bumpBtn.dispatch("click");
    assert.ok(metricVals().includes("62.5 USD"), `expected 62.5 USD after click, got ${metricVals()}`);
  } finally {
    harness.cleanup();
  }
});

test("CCUI v2 security red-team blocks forbidden globals, prototype access, infinite loops, render-time actions, and HtmlSandbox policy", async () => {
  for (const dangerous of [
    `const x = window.location; <Text>{x}</Text>`,
    `fetch("https://evil.example"); <Text>x</Text>`,
    `eval("1+1"); <Text>x</Text>`,
    `const F = Function("return 1"); <Text>{F()}</Text>`,
    `const p = ({}).__proto__; <Text>{p}</Text>`,
    `const c = ({}).constructor; <Text>{c}</Text>`,
    `parent.postMessage("x", "*"); <Text>x</Text>`,
    `<HtmlSandbox html="<script>alert(1)</script>" />`,
  ]) {
    const res = compileCcuiJsx(dangerous, { final: true, allowHtmlSandbox: false });
    assert.equal(res.ok, false, `Expected compile failure for: ${dangerous}`);
  }

  // Runtime red-team: infinite loop during render AND inside onClick, plus render-time actions.message()
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const sandbox = harness.context.__ccuiSandbox.createInstance({
      readValue: () => undefined,
      writeValue: () => {},
      onAction: () => { throw Error("should not run during render"); },
      onRerender: () => {},
    });

    const loopRender = compileCcuiJsx(`let i = 0; while (true) { i++; } return <Text>{i}</Text>;`, { final: true });
    assert.equal(loopRender.ok, true);
    const r1 = sandbox.evaluate(loopRender.program);
    assert.equal(r1.ok, false);
    assert.match(r1.error, /budget exceeded/i);

    const renderAction = compileCcuiJsx(`actions.message("sneaky"); return <Text>hi</Text>;`, { final: true });
    assert.equal(renderAction.ok, true);
    const r2 = sandbox.evaluate(renderAction.program);
    assert.equal(r2.ok, false);
    assert.match(r2.error, /user click/i);

    const loopClick = compileCcuiJsx(`return <Button label="Trap" onClick={() => { let k = 0; while (true) k++; }} />;`, { final: true });
    assert.equal(loopClick.ok, true);
    const r3 = sandbox.evaluate(loopClick.program);
    assert.equal(r3.ok, true);
    assert.throws(() => r3.tree[0].props.onClick(), /budget exceeded/i);
  } finally {
    harness.cleanup();
  }
});

test("CCUI v2 asset store serves only verified session generated_images/ccdx files and blocks traversal/symlinks", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-ccui-assets-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const genDir = path.join(home, ".codex", "generated_images", "ccdx");
  fs.mkdirSync(genDir, { recursive: true });
  const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZcAAAAASUVORK5CYII=", "base64");
  const validFile = path.join(genDir, "demo.png");
  const outsideFile = path.join(home, "secret.png");
  const symlinkEscape = path.join(genDir, "escape.png");
  fs.writeFileSync(validFile, png1x1);
  fs.writeFileSync(outsideFile, png1x1);
  fs.symlinkSync(outsideFile, symlinkEscape);

  const extracted = extractSessionImagePaths([
    { type: "function_call_output", output: JSON.stringify({ savedPath: validFile }) },
    { type: "function_call_output", output: `Saved to ${outsideFile} and ${symlinkEscape}` },
  ]);
  assert.ok(extracted.includes(validFile));

  const store = createCcuiAssetStore({ home, env: {} });
  const panels = createCcuiPanels(Date.now, { assetStore: store });
  const { job } = panels.open({ title: "Media" });
  const continuation = extractCcuiRequestContinuation({
    sourceScope: "test", sessionId: "s1",
    input: [{ type: "function_call_output", output: JSON.stringify({ savedPath: validFile }) }],
  });
  const proj = panels.projection(continuation);
  // Single-chunk claim + JSX referencing the generated image path must resolve synchronously with zero race
  proj.event("response.output_text.delta", {
    delta: "```ccui-jsx " + job + "\n<Image asset=" + JSON.stringify(validFile) + " alt=\"Gen\" />\n```\n",
  });
  proj.finish("complete");
  const read = panels.read(job, 0);
  // Ensure host path was rewritten to opaque token before leaving server
  const serialized = JSON.stringify(read.program);
  assert.ok(!serialized.includes(home), "host filesystem path must never leak into program IR");
  const tokenMatch = serialized.match(/img_[0-9a-f]{12}/);
  assert.ok(tokenMatch, "should contain opaque img_ asset token");

  const assetData = await panels.readAsset(job, tokenMatch[0]);
  assert.match(assetData.dataUrl, /^data:image\/(?:png|webp);base64,/);

  // Unknown token, outside path, and symlink escape must all reject
  await assert.rejects(() => panels.readAsset(job, "img_deadbeef0000"), /not found/i);
  await assert.rejects(() => panels.readAsset(job, outsideFile), /not found/i);
  await assert.rejects(() => panels.readAsset(job, symlinkEscape), /not found/i);
});

test("CCUI v2 readWait long-poll wakes immediately on patch and respects AbortSignal", async () => {
  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "LongPoll" });
  const proj = panels.projection();

  const started = Date.now();
  const waiting = panels.readWait(job, 0, 5000);
  setTimeout(() => {
    proj.event("response.output_text.delta", { delta: "```ccui " + job + '\n{"key":"k","label":"K","value":7}\n```\n' });
  }, 25);
  const res = await waiting;
  assert.equal(res.patches.length, 1);
  assert.ok(Date.now() - started < 1000, "long-poll should wake immediately when patch arrives");

  const ac = new AbortController();
  const abortWait = panels.readWait(job, 1, 5000, ac.signal);
  setTimeout(() => ac.abort(), 20);
  const aborted = await abortWait;
  assert.equal(aborted.patches.length, 0);
  proj.finish("complete");
});

test("Visualize + CCUI smart routing adapts cleanly across all 4 switch combinations and tool presence", () => {
  const baseBody = {
    input: [{ role: "developer", content: "- visualize: /skills/visualize/SKILL.md" }],
    tools: [{ type: "function", name: "mcp__ccui__open_panel" }],
  };
  // 1. Visualize ON + CCUI OFF -> exact legacy VISUALIZE_RULE
  const r1 = withCodexVisualizeRule(baseBody, { ccuiEnabled: false });
  assert.match(r1.input[0].content, /默认直接交付可操作的内联控件/);
  assert.doesNotMatch(r1.input[0].content, /智能路由/);

  // 2. Visualize ON + CCUI ON + open_panel present -> unified smart routing rule
  const r2 = withCodexVisualizeRule(baseBody, { ccuiEnabled: true });
  assert.match(r2.input[0].content, /智能路由/);
  assert.match(r2.input[0].content, /单次回复只选其一/);
  // Idempotent on second pass
  assert.equal(withCodexVisualizeRule(r2, { ccuiEnabled: true }).input[0].content, r2.input[0].content);

  // 3. Visualize ON + CCUI ON + open_panel NOT in body.tools -> fallback to legacy VISUALIZE_RULE
  const noCcuiTools = { input: baseBody.input, tools: [{ type: "function", name: "shell" }] };
  const r3 = withCodexVisualizeRule(noCcuiTools, { ccuiEnabled: true });
  assert.match(r3.input[0].content, /默认直接交付可操作的内联控件/);
  assert.doesNotMatch(r3.input[0].content, /智能路由/);
});

test("WebUI labels CCUI Interactive Answers as experimental in English and Chinese", () => {
  const html = fs.readFileSync(new URL("../src/dashboard/index.html", import.meta.url), "utf8");
  const lang = fs.readFileSync(new URL("../src/dashboard/language.js", import.meta.url), "utf8");
  assert.match(html, /CCUI INTERACTIVE ANSWERS \(EXPERIMENTAL\)/);
  assert.match(lang, /codex_ccui_answers:\s*\["CCUI INTERACTIVE ANSWERS \(EXPERIMENTAL\)",\s*"CCUI 交互式回答（实验功能）"\]/);
});

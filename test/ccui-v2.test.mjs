import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { ccuiThreadAssetDirectory, createCcuiAssetStore, extractSessionImagePaths, writeCcuiAssetReceipt } from "../src/ccui/assets.mjs";
import { CCUI_CHART_KINDS, CCUI_COMPONENT_NAMES, CCUI_PRIMITIVES } from "../src/ccui/catalog.mjs";
import { CCUI_JSX_MAX_BYTES, closeStreamingJsx, compileCcuiJsx } from "../src/ccui/compiler.mjs";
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

test("CCUI v2 catalog exposes 66 components mapped onto 14 atomic primitives and 11 chart kinds without HtmlSandbox", () => {
  assert.equal(CCUI_PRIMITIVES.length, 14);
  assert.equal(CCUI_CHART_KINDS.length, 11);
  assert.equal(CCUI_COMPONENT_NAMES.length, 66);
  assert.equal(new Set(CCUI_COMPONENT_NAMES).size, CCUI_COMPONENT_NAMES.length);
  assert.equal(CCUI_COMPONENT_NAMES.includes("HtmlSandbox"), false);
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

test("CCUI v2 compiles and renders all 66 catalog components inside panel.html including interactivity", async () => {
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
          <Badge tone="good">66 Components</Badge>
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
            <Callout title="Tip" tone="info">All 66 components lower cleanly.</Callout>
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
      </Stack>
    );
  `;
  const compiled = compileCcuiJsx(jsx, { final: true });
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
    // Verify all 11 charts rendered SVGs, auto-layout diagram computed a viewBox, and zero iframes exist
    assert.equal(findAll(root, n => n.getAttribute("class") === "ui-chart").length, 11);
    assert.equal(findAll(root, n => n.tagName === "IFRAME").length, 0);
    const diagramSvg = findAll(root, n => n.getAttribute("class") === "ui-node ui-diagram")[0];
    assert.ok(diagramSvg && diagramSvg.getAttribute("viewBox"), "auto-layout diagram should compute viewBox");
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

test("CCUI v2 security red-team blocks forbidden globals, prototype access, infinite loops, render-time actions, and HtmlSandbox", async () => {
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
    const res = compileCcuiJsx(dangerous, { final: true });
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
  const genRoot = path.join(home, ".codex", "generated_images", "ccdx");
  const threadDir = ccuiThreadAssetDirectory(genRoot, "s1");
  fs.mkdirSync(threadDir, { recursive: true });
  const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZcAAAAASUVORK5CYII=", "base64");
  const validFile = path.join(threadDir, "demo.png");
  const unreceiptedFile = path.join(threadDir, "unreceipted.png");
  const outsideFile = path.join(home, "secret.png");
  const symlinkEscape = path.join(threadDir, "escape.png");
  fs.writeFileSync(validFile, png1x1);
  fs.writeFileSync(unreceiptedFile, png1x1);
  fs.writeFileSync(outsideFile, png1x1);
  fs.symlinkSync(outsideFile, symlinkEscape);
  await writeCcuiAssetReceipt({
    generatedRoot: genRoot,
    threadId: "s1",
    callId: "call_img_1",
    savedPath: validFile,
    bytes: png1x1,
  });

  const imagegenTurn = [
    { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_img_1", arguments: "{}" },
    { type: "function_call_output", call_id: "call_img_1", output: JSON.stringify({ savedPath: validFile }) },
    { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_img_no_receipt", arguments: "{}" },
    { type: "function_call_output", call_id: "call_img_no_receipt", output: JSON.stringify({ savedPath: unreceiptedFile }) },
    { type: "function_call", name: "shell", call_id: "call_sh_1", arguments: "{}" },
    { type: "function_call_output", call_id: "call_sh_1", output: `Saved to ${outsideFile} and ${symlinkEscape}` },
  ];
  const extracted = extractSessionImagePaths(imagegenTurn);
  assert.deepEqual(extracted, [validFile, unreceiptedFile]);

  const store = createCcuiAssetStore({ home, env: {} });
  const panels = createCcuiPanels(Date.now, { assetStore: store });
  const { job } = panels.open({ title: "Media" });
  const continuation = extractCcuiRequestContinuation({
    sourceScope: "test", sessionId: "s1",
    input: imagegenTurn,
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

  // Unknown token, unreceipted file, outside path, and symlink escape must all reject
  await assert.rejects(() => panels.readAsset(job, "img_deadbeef0000"), /not found/i);
  await assert.rejects(() => panels.readAsset(job, unreceiptedFile), /not found/i);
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

test("CCUI v2 persists MultiSelect bounded list state across save_state, remount, and explicit share", async () => {
  const panels = createCcuiPanels();
  const jsx = `
    const [pick, setPick] = useValue("pick", ["a"]);
    const [qty, setQty] = useValue("qty", 2);
    return (
      <Stack gap={8}>
        <MultiSelect label="Pick" valueKey="pick" options={[{ label: "A", value: "a" }, { label: "B", value: "b" }]} />
        <Slider label="Qty" valueKey="qty" min={1} max={20} step={1} />
        <Button label="Share" variant="primary" onClick={() => actions.share()} />
      </Stack>
    );
  `;
  const opened = panels.open({ title: "ListSync", jsx });
  const html = await loadPanelHtml();

  // 1. Mount panel, select "B" AND change qty -> 7, verify save_state persists BOTH
  const h1 = createPanelHarness(html);
  try {
    h1.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: opened } });
    const root1 = h1.elements.get("ui-root");
    const btnB = findAll(root1, n => n.tagName === "BUTTON" && n.textContent === "B")[0];
    const slider = findAll(root1, n => n.tagName === "INPUT" && n.type === "range")[0];
    assert.ok(btnB && slider);
    btnB.dispatch("click");
    slider.value = "7";
    slider.dispatch("input");

    await new Promise(resolve => setTimeout(resolve, 320));
    const saveCall = h1.sent.find(m => m.method === "tools/call" && m.params?.name === "save_state");
    assert.ok(saveCall, "debounced save_state should be sent");
    const saveStatePayload = JSON.parse(JSON.stringify(saveCall.params.arguments.state));
    assert.deepEqual(saveStatePayload, { pick: ["a", "b"], qty: 7 });

    const saved = panels.saveState(opened.job, saveStatePayload);
    h1.postFromParent({ jsonrpc: "2.0", id: saveCall.id, result: { structuredContent: saved } });
    assert.deepEqual(panels.read(opened.job, 0).state, { pick: ["a", "b"], qty: 7 });
  } finally {
    h1.cleanup();
  }

  // 2. Remount fresh panel from backend snapshot and verify "B" and qty=7 are restored + explicit share matches
  const snapshot = panels.read(opened.job, 0);
  const h2 = createPanelHarness(html);
  try {
    h2.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: opened.job, title: opened.title, program: snapshot.program, state: snapshot.state } },
    });
    const root2 = h2.elements.get("ui-root");
    const btnB2 = findAll(root2, n => n.tagName === "BUTTON" && n.textContent === "B")[0];
    const slider2 = findAll(root2, n => n.tagName === "INPUT" && n.type === "range")[0];
    assert.equal(btnB2.getAttribute("aria-pressed"), "true", "remount must preserve MultiSelect B selection");
    assert.equal(slider2.value, "7", "remount must preserve slider qty");

    // 2a. Explicit share via ui/update-model-context
    const shareBtn = findAll(root2, n => n.tagName === "BUTTON" && n.textContent === "Share")[0];
    shareBtn.dispatch("click");
    const ctxMsg = h2.sent.find(m => m.method === "ui/update-model-context");
    assert.ok(ctxMsg, "actions.share should send ui/update-model-context");
    assert.deepEqual(JSON.parse(JSON.stringify(ctxMsg.params.structuredContent.ccui.state)), { pick: ["a", "b"], qty: 7 });

    // 2b. Host declines update-model-context -> fallback ui/message text must also include B and qty=7
    h2.postFromParent({ jsonrpc: "2.0", id: ctxMsg.id, result: { isError: true } });
    await new Promise(resolve => setTimeout(resolve, 20));
    const fallbackMsg = h2.sent.find(m => m.method === "ui/message");
    assert.ok(fallbackMsg, "declined model-context should fall back to ui/message");
    assert.match(fallbackMsg.params.content.text, /pick=\[a, b\]/);
    assert.match(fallbackMsg.params.content.text, /qty=7/);
  } finally {
    h2.cleanup();
  }

  // 3. Oversized lists and arbitrary objects remain rejected
  assert.throws(() => panels.saveState(opened.job, { pick: Array.from({ length: 49 }, (_, i) => `v${i}`) }), /bounded list|list/i);
  assert.throws(() => panels.saveState(opened.job, { pick: [{ nested: { evil: true } }] }), /checklist|bounded/i);
});

test("CCUI v2 saveState validates 64-key quota atomically without mutating stateKeys on rejection", () => {
  const panels = createCcuiPanels();
  const initial = Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`k${i}`, i]));
  const opened = panels.open({ title: "Quota", jsx: `<Text>Quota</Text>`, state: initial });
  assert.equal(Object.keys(panels.read(opened.job, 0).state).length, 63);

  // Saving 2 new keys exceeds 64 -> must throw WITHOUT consuming the remaining 1-key slot
  assert.throws(() => panels.saveState(opened.job, { extra1: 1, extra2: 2 }), /64/);
  const afterReject = panels.read(opened.job, 0);
  assert.equal(afterReject.revision, 0);
  assert.equal(Object.keys(afterReject.state).length, 63);
  assert.equal(afterReject.state.extra1, undefined);

  // Subsequent valid 1-key save must still succeed
  const ok = panels.saveState(opened.job, { extra3: 3 });
  assert.equal(ok.revision, 1);
  const afterAccept = panels.read(opened.job, 0);
  assert.equal(Object.keys(afterAccept.state).length, 64);
  assert.equal(afterAccept.state.extra3, 3);
});

test("CCUI v2 reconciles JSX DOM in place preserving slider identity during drag and text input focus across streaming updates", async () => {
  const jsxV1 = `
    const [qty, setQty] = useValue("qty", 2);
    const [note, setNote] = useValue("note", "");
    return (
      <Stack gap={8}>
        <Slider label="Qty" valueKey="qty" min={1} max={10} step={1} />
        <Input label="Note" valueKey="note" placeholder="Type..." />
        <Metric label="Double" value={qty * 2} />
      </Stack>
    );
  `;
  const jsxV2 = `
    const [qty, setQty] = useValue("qty", 2);
    const [note, setNote] = useValue("note", "");
    return (
      <Stack gap={8}>
        <Alert title="Streaming">Inserted banner above live inputs</Alert>
        <Slider label="Qty" valueKey="qty" min={1} max={10} step={1} />
        <Input label="Note" valueKey="note" placeholder="Type..." />
        <Metric label="Double" value={qty * 2} />
      </Stack>
    );
  `;
  const c1 = compileCcuiJsx(jsxV1, { final: false });
  const c2 = compileCcuiJsx(jsxV2, { final: true });
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);

  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-reconcile", title: "Live", program: c1.program, state: {} } },
    });
    const root = harness.elements.get("ui-root");
    const sliderBefore = findAll(root, n => n.tagName === "INPUT" && n.type === "range")[0];
    const inputBefore = findAll(root, n => n.tagName === "INPUT" && n.type === "text")[0];
    assert.ok(sliderBefore && inputBefore);

    // Drag slider across 5 consecutive input events -> DOM node identity MUST remain identical
    for (const nextVal of [3, 4, 5, 6, 7]) {
      sliderBefore.value = String(nextVal);
      sliderBefore.dispatch("input");
      const sliderAfter = findAll(root, n => n.tagName === "INPUT" && n.type === "range")[0];
      assert.strictEqual(sliderAfter, sliderBefore, `slider DOM node replaced at value ${nextVal}`);
      const metricVal = findAll(root, n => n.className === "ui-metric-value")[0]?.textContent;
      assert.equal(metricVal, String(nextVal * 2));
    }

    // Focus text input, type into it, then deliver a streaming ccui-jsx update inserting <Alert> above it
    inputBefore.focus();
    inputBefore.value = "live typing";
    inputBefore.dispatch("input");
    assert.strictEqual(harness.context.document.activeElement, inputBefore);

    await new Promise(resolve => setTimeout(resolve, 10));
    const readCall = harness.sent.find(m => m.method === "tools/call" && m.params?.name === "read_updates");
    assert.ok(readCall, "panel should poll read_updates");
    harness.postFromParent({
      jsonrpc: "2.0",
      id: readCall.id,
      result: { structuredContent: { patches: [], status: "complete", revision: 2, program: c2.program } },
    });
    await new Promise(resolve => setTimeout(resolve, 20));

    const alertBanner = findAll(root, n => n.className?.includes("ui-alert"))[0];
    assert.ok(alertBanner, "streaming update should mount Alert banner");
    const sliderAfterStream = findAll(root, n => n.tagName === "INPUT" && n.type === "range")[0];
    const inputAfterStream = findAll(root, n => n.tagName === "INPUT" && n.type === "text")[0];
    assert.strictEqual(sliderAfterStream, sliderBefore, "slider DOM identity must survive streaming insert above it");
    assert.strictEqual(inputAfterStream, inputBefore, "text input DOM identity must survive streaming insert above it");
    assert.strictEqual(harness.context.document.activeElement, inputBefore, "text input focus must survive streaming insert");
    assert.equal(inputAfterStream.value, "live typing");
  } finally {
    harness.cleanup();
  }
});

test("CCUI v2 keeps distinct DOM identity and focus for sibling Slider and NumberInput sharing valueKey", async () => {
  const jsx = `
    const [qty, setQty] = useValue("qty", 2);
    return (
      <Row gap={8}>
        <Slider label="Qty" valueKey="qty" min={1} max={20} step={1} />
        <NumberInput label="Count" valueKey="qty" min={1} max={20} step={1} />
      </Row>
    );
  `;
  const compiled = compileCcuiJsx(jsx, { final: true });
  assert.equal(compiled.ok, true, compiled.error);

  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-shared-mixed", title: "SharedMixed", program: compiled.program, state: {} } },
    });
    const root = harness.elements.get("ui-root");
    const sliderBefore = findAll(root, n => n.tagName === "INPUT" && n.type === "range")[0];
    const numBefore = findAll(root, n => n.tagName === "INPUT" && n.type === "number")[0];
    assert.ok(sliderBefore && numBefore, "both Slider and NumberInput must render");
    assert.equal(sliderBefore.value, "2");
    assert.equal(numBefore.value, "2");

    // Focus slider and drag 2 -> 4 -> 7: BOTH controls must keep original DOM nodes & slider retains focus
    sliderBefore.focus();
    for (const nextVal of [4, 6, 7]) {
      sliderBefore.value = String(nextVal);
      sliderBefore.dispatch("input");
      const sliderNow = findAll(root, n => n.tagName === "INPUT" && n.type === "range")[0];
      const numNow = findAll(root, n => n.tagName === "INPUT" && n.type === "number")[0];
      assert.strictEqual(sliderNow, sliderBefore, `slider DOM replaced at ${nextVal}`);
      assert.strictEqual(numNow, numBefore, `number input DOM replaced at ${nextVal}`);
      assert.strictEqual(harness.context.document.activeElement, sliderBefore, `slider lost focus at ${nextVal}`);
      assert.ok(root.contains(sliderBefore), "slider must remain attached to ui-root");
      assert.equal(sliderNow.value, String(nextVal));
      assert.equal(numNow.value, String(nextVal));
    }

    // Incrementing via NumberInput "+" button must also sync back to slider without replacing either DOM node
    const incBtn = findAll(root, n => n.tagName === "BUTTON" && n.textContent === "+")[0];
    assert.ok(incBtn);
    incBtn.dispatch("click");
    assert.strictEqual(findAll(root, n => n.tagName === "INPUT" && n.type === "range")[0], sliderBefore);
    assert.strictEqual(findAll(root, n => n.tagName === "INPUT" && n.type === "number")[0], numBefore);
    assert.equal(sliderBefore.value, "8");
    assert.equal(numBefore.value, "8");
  } finally {
    harness.cleanup();
  }
});

test("CCUI v2 renders and syncs two sibling Sliders sharing the same valueKey in one Row", async () => {
  const jsx = `
    const [qty, setQty] = useValue("qty", 2);
    return (
      <Row gap={8}>
        <Slider label="Primary" valueKey="qty" min={1} max={20} step={1} />
        <Slider label="Mirror" valueKey="qty" min={1} max={20} step={1} />
      </Row>
    );
  `;
  const compiled = compileCcuiJsx(jsx, { final: true });
  assert.equal(compiled.ok, true, compiled.error);

  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-shared-sliders", title: "TwinSliders", program: compiled.program, state: {} } },
    });
    const root = harness.elements.get("ui-root");
    const slidersBefore = findAll(root, n => n.tagName === "INPUT" && n.type === "range");
    assert.equal(slidersBefore.length, 2, "both sibling sliders must render");
    const [firstBefore, secondBefore] = slidersBefore;
    assert.notStrictEqual(firstBefore, secondBefore);
    assert.equal(firstBefore.value, "2");
    assert.equal(secondBefore.value, "2");

    // Drag first slider 2 -> 7: both stay mounted with original DOM identity and sync to 7
    firstBefore.focus();
    firstBefore.value = "7";
    firstBefore.dispatch("input");
    const slidersAfterFirst = findAll(root, n => n.tagName === "INPUT" && n.type === "range");
    assert.equal(slidersAfterFirst.length, 2);
    assert.strictEqual(slidersAfterFirst[0], firstBefore);
    assert.strictEqual(slidersAfterFirst[1], secondBefore);
    assert.strictEqual(harness.context.document.activeElement, firstBefore);
    assert.equal(firstBefore.value, "7");
    assert.equal(secondBefore.value, "7");

    // Drag second slider 7 -> 4: both stay mounted with original DOM identity and sync to 4
    secondBefore.focus();
    secondBefore.value = "4";
    secondBefore.dispatch("input");
    const slidersAfterSecond = findAll(root, n => n.tagName === "INPUT" && n.type === "range");
    assert.equal(slidersAfterSecond.length, 2);
    assert.strictEqual(slidersAfterSecond[0], firstBefore);
    assert.strictEqual(slidersAfterSecond[1], secondBefore);
    assert.strictEqual(harness.context.document.activeElement, secondBefore);
    assert.equal(firstBefore.value, "4");
    assert.equal(secondBefore.value, "4");
  } finally {
    harness.cleanup();
  }
});

test("CCUI v2 keeps explicit keys collision-free and preserves focus on sibling sliders when streaming inserts above", async () => {
  // 1a: Explicit keys "line", "line", "line#1" must all render as 3 distinct inputs without colliding
  const dupKeysJsx = `
    const [a, setA] = useValue("a", "one");
    const [b, setB] = useValue("b", "two");
    const [c, setC] = useValue("c", "three");
    return (
      <Row gap={8}>
        <Input key="line" label="A" valueKey="a" />
        <Input key="line" label="B" valueKey="b" />
        <Input key="line#1" label="C" valueKey="c" />
      </Row>
    );
  `;
  const cDup = compileCcuiJsx(dupKeysJsx, { final: true });
  assert.equal(cDup.ok, true, cDup.error);
  const html = await loadPanelHtml();
  const h1 = createPanelHarness(html);
  try {
    h1.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-dup-keys", title: "DupKeys", program: cDup.program, state: {} } },
    });
    const root = h1.elements.get("ui-root");
    const inputs = findAll(root, n => n.tagName === "INPUT" && n.type === "text");
    assert.equal(inputs.length, 3, "all three sibling inputs with keys line / line / line#1 must render");
    assert.deepEqual(inputs.map(i => i.value), ["one", "two", "three"]);
    assert.notStrictEqual(inputs[0], inputs[1]);
    assert.notStrictEqual(inputs[1], inputs[2]);
    assert.notStrictEqual(inputs[0], inputs[2]);
  } finally {
    h1.cleanup();
  }

  // 1b: Focus on Second among sibling same-valueKey sliders stays on Second when streaming inserts Zero above them;
  //     and dynamic labels do NOT change DOM identity during slider drag.
  const slidersV1 = `
    const [qty, setQty] = useValue("qty", 3);
    return (
      <Stack gap={8}>
        <Slider label="First" valueKey="qty" min={0} max={10} step={1} />
        <Slider label="Second" valueKey="qty" min={0} max={10} step={1} />
        <Slider label={\`Dynamic \${qty}\`} valueKey="qty" min={0} max={10} step={1} />
      </Stack>
    );
  `;
  const slidersV2 = `
    const [qty, setQty] = useValue("qty", 3);
    return (
      <Stack gap={8}>
        <Slider label="Zero" valueKey="qty" min={0} max={10} step={1} />
        <Slider label="First" valueKey="qty" min={0} max={10} step={1} />
        <Slider label="Second" valueKey="qty" min={0} max={10} step={1} />
        <Slider label={\`Dynamic \${qty}\`} valueKey="qty" min={0} max={10} step={1} />
      </Stack>
    );
  `;
  const c1 = compileCcuiJsx(slidersV1, { final: false });
  const c2 = compileCcuiJsx(slidersV2, { final: true });
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);

  const h2 = createPanelHarness(html);
  try {
    h2.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-reorder-sliders", title: "ReorderSliders", program: c1.program, state: {} } },
    });
    const root = h2.elements.get("ui-root");
    const [firstBefore, secondBefore, dynBefore] = findAll(root, n => n.tagName === "INPUT" && n.type === "range");
    assert.ok(firstBefore && secondBefore && dynBefore);

    // Dragging dynamic-labeled slider must preserve its DOM identity even as its label text changes
    dynBefore.focus();
    dynBefore.value = "6";
    dynBefore.dispatch("input");
    assert.strictEqual(findAll(root, n => n.tagName === "INPUT" && n.type === "range")[2], dynBefore);

    // Focus Second, then stream an update inserting Zero before First and Second
    secondBefore.focus();
    assert.strictEqual(h2.context.document.activeElement, secondBefore);
    await new Promise(resolve => setTimeout(resolve, 10));
    const readCall = h2.sent.find(m => m.method === "tools/call" && m.params?.name === "read_updates");
    assert.ok(readCall);
    h2.postFromParent({
      jsonrpc: "2.0",
      id: readCall.id,
      result: { structuredContent: { patches: [], status: "complete", revision: 2, program: c2.program } },
    });
    await new Promise(resolve => setTimeout(resolve, 20));

    const slidersAfter = findAll(root, n => n.tagName === "INPUT" && n.type === "range");
    assert.equal(slidersAfter.length, 4);
    assert.strictEqual(slidersAfter[1], firstBefore, "First slider DOM node must be preserved");
    assert.strictEqual(slidersAfter[2], secondBefore, "Second slider DOM node must be preserved");
    assert.strictEqual(h2.context.document.activeElement, secondBefore, "Focus must remain on Second slider");
  } finally {
    h2.cleanup();
  }
});

test("CCUI v2 enforces 64-key and 48 KiB program budgets identically on streaming ccui-jsx and open_panel", () => {
  // 2a: 65 valid valueKeys must be rejected by open_panel AND by streaming ccui-jsx, retaining last valid program
  const jsx65 = `<Stack>\n${Array.from({ length: 65 }, (_, i) => `  <Input label="K${i}" valueKey="k${i}" />`).join("\n")}\n</Stack>`;
  const panels = createCcuiPanels();
  assert.throws(() => panels.open({ title: "Over64", jsx: jsx65 }), /64/);

  const validJsx = `<Stack><Text>Good V1</Text></Stack>`;
  const opened = panels.open({ title: "StreamBudget", jsx: validJsx, state: { keep: 1 } });
  const proj = panels.projection();
  const validRev = panels.read(opened.job, 0).revision;
  proj.event("response.output_text.delta", { delta: `\`\`\`ccui-jsx ${opened.job}\n${jsx65}\n\`\`\`\n` });
  const after65 = panels.read(opened.job, 0);
  assert.equal(after65.ignored, 1, "65-key streaming JSX must increment ignored");
  assert.equal(after65.state.keep, 1, "existing valid state must be preserved");
  assert.deepEqual(after65.program.keys, [], "last valid program must remain active");
  // Rejected 65-key JSX must NOT pollute stateKeys quota: adding 1 new key to the 1-key panel still succeeds
  assert.equal(panels.saveState(opened.job, { extra: 2 }).status, "live");
  assert.ok(after65.revision >= validRev);

  // Fresh panel receiving 65-key streaming JSX must not publish any partial or truncated program
  const fresh65 = panels.open({ title: "Fresh65" });
  const proj65 = panels.projection();
  proj65.event("response.output_text.delta", { delta: `\`\`\`ccui-jsx ${fresh65.job}\n${jsx65}\n\`\`\`\n` });
  proj65.finish("complete");
  const fresh65Read = panels.read(fresh65.job, 0);
  assert.equal(fresh65Read.ignored, 1, "fresh panel must reject 65-key streaming JSX");
  assert.equal(fresh65Read.program, null, "fresh panel must explicitly clear rolled-back 65-key partial");
  assert.ok(fresh65Read.revision > 0, "fresh panel rollback revision must remain monotonic");

  // 2b: 49,174-byte JSX payload (> 48 KiB) must be rejected via streaming (both single-line and multi-line)
  const singleLineBody = `<Stack><Text>${"a".repeat(CCUI_JSX_MAX_BYTES + 22 - "<Stack><Text></Text></Stack>".length)}</Text></Stack>`;
  assert.equal(Buffer.byteLength(singleLineBody), CCUI_JSX_MAX_BYTES + 22);
  assert.equal(compileCcuiJsx(singleLineBody, { final: true }).ok, false);
  proj.event("response.output_text.delta", { delta: `\`\`\`ccui-jsx ${opened.job}\n${singleLineBody}\n\`\`\`\n` });
  const afterSingleBig = panels.read(opened.job, 0);
  assert.equal(afterSingleBig.ignored, 2, "oversized single-line JSX must increment ignored");
  assert.deepEqual(afterSingleBig.program.components, ["Stack", "Text"]);
  assert.equal(afterSingleBig.state.keep, 1);

  const lines = ["<Stack>"];
  while (Buffer.byteLength(lines.join("\n") + "\n</Stack>") <= CCUI_JSX_MAX_BYTES + 22) {
    lines.push(`  <Text>${"b".repeat(120)}</Text>`);
  }
  lines.push("</Stack>");
  const multiLineBody = lines.join("\n");
  assert.ok(Buffer.byteLength(multiLineBody) > CCUI_JSX_MAX_BYTES);
  const fresh = panels.open({ title: "FreshBig" });
  const proj2 = panels.projection();
  proj2.event("response.output_text.delta", { delta: `\`\`\`ccui-jsx ${fresh.job}\n${multiLineBody}\n\`\`\`\n` });
  proj2.finish("complete");
  const afterMultiBig = panels.read(fresh.job, 0);
  assert.equal(afterMultiBig.ignored, 1, "oversized multi-line JSX must increment ignored");
  assert.equal(afterMultiBig.program, null, "oversized multi-line JSX must explicitly clear rolled-back partial");
  assert.ok(afterMultiBig.revision > 0, "oversized multi-line JSX rollback revision must remain monotonic");
  proj.finish("complete");
});

test("CCUI v2 delivers explicit clear update with monotonic revision when a blank panel rolls back an oversized JSX preview", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({ title: "BlankRollback" });
  const proj = panels.projection();
  const html = await loadPanelHtml();

  // 1. Mount blank panel, stream valid <Text>Partial view</Text>, verify panel reads and displays it
  const h1 = createPanelHarness(html);
  try {
    h1.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: opened } });
    proj.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${opened.job}\n<Text>Partial view</Text>\n`,
    });

    await new Promise(resolve => setTimeout(resolve, 15));
    const read1 = h1.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    assert.ok(read1, "mounted panel must poll read_updates");
    assert.equal(read1.params.arguments.since, 0);
    const snap1 = panels.read(opened.job, read1.params.arguments.since);
    assert.equal(snap1.program?.version, 2);
    const rev1 = snap1.revision;
    assert.ok(rev1 > 0);
    h1.postFromParent({ jsonrpc: "2.0", id: read1.id, result: { structuredContent: snap1 } });
    await new Promise(resolve => setTimeout(resolve, 15));

    const root1 = h1.elements.get("ui-root");
    assert.equal(root1.hidden, false);
    assert.ok(findAll(root1, n => n.textContent === "Partial view").length === 1, "panel must render streamed partial preview");

    // 2. Grow the SAME fence past 48 KiB and close it -> backend rolls back with monotonic revision and explicit clear
    const filler = Array.from({ length: 450 }, (_, i) => `<Text>${"x".repeat(115)}-${i}</Text>`).join("\n");
    assert.ok(Buffer.byteLength(filler) > CCUI_JSX_MAX_BYTES);
    proj.event("response.output_text.delta", { delta: `${filler}\n\`\`\`\n` });
    proj.finish("complete");

    await new Promise(resolve => setTimeout(resolve, 340));
    const read2 = h1.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    assert.ok(read2 && read2.id !== read1.id, "panel must poll again from last read revision");
    assert.equal(read2.params.arguments.since, rev1);
    const snap2 = panels.read(opened.job, read2.params.arguments.since);
    assert.equal(snap2.status, "complete");
    assert.equal(snap2.ignored, 1);
    assert.equal(snap2.program, null, "rollback from blank open must emit explicit program: null clear update");
    assert.ok(snap2.revision > rev1, `revision must advance monotonically (${snap2.revision} > ${rev1})`);

    h1.postFromParent({ jsonrpc: "2.0", id: read2.id, result: { structuredContent: snap2 } });
    await new Promise(resolve => setTimeout(resolve, 15));

    assert.equal(root1.hidden, true, "ui-root must be hidden after blank rollback");
    assert.equal(root1.children.length, 0, "rolled-back preview DOM must be cleared");
    assert.equal(findAll(root1, n => n.textContent === "Partial view").length, 0);
    assert.match(h1.elements.get("status").textContent, /Ignored 1 invalid update/i);
  } finally {
    h1.cleanup();
  }

  // 3. Fresh mount after over-budget rollback must render completely empty
  const hFresh = createPanelHarness(html);
  try {
    hFresh.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: opened } });
    await new Promise(resolve => setTimeout(resolve, 15));
    const readFresh = hFresh.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    assert.ok(readFresh);
    const snapFresh = panels.read(opened.job, readFresh.params.arguments.since);
    assert.equal(snapFresh.program, null);
    hFresh.postFromParent({ jsonrpc: "2.0", id: readFresh.id, result: { structuredContent: snapFresh } });
    await new Promise(resolve => setTimeout(resolve, 15));
    const rootFresh = hFresh.elements.get("ui-root");
    assert.equal(rootFresh.hidden, true);
    assert.equal(rootFresh.children.length, 0);
  } finally {
    hFresh.cleanup();
  }

  // 4. Panel with baseline layout (JSON UI) restores that baseline layout when streamed JSX overflows
  const baseOpened = panels.open({
    title: "BaselineUiRollback",
    ui: [{ id: "base-head", type: "heading", text: "Baseline Heading", level: 2 }],
  });
  const baseProj = panels.projection();
  const hBase = createPanelHarness(html);
  try {
    hBase.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: baseOpened } });
    const rootBase = hBase.elements.get("ui-root");
    assert.equal(findAll(rootBase, n => n.textContent === "Baseline Heading").length, 1);

    baseProj.event("response.output_text.delta", { delta: `\`\`\`ccui-jsx ${baseOpened.job}\n<Text>Temp JSX</Text>\n` });
    await new Promise(resolve => setTimeout(resolve, 15));
    const r1 = hBase.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    const s1 = panels.read(baseOpened.job, r1.params.arguments.since);
    hBase.postFromParent({ jsonrpc: "2.0", id: r1.id, result: { structuredContent: s1 } });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(findAll(rootBase, n => n.textContent === "Temp JSX").length, 1);

    const bigFiller = Array.from({ length: 450 }, (_, i) => `<Text>${"z".repeat(115)}-${i}</Text>`).join("\n");
    baseProj.event("response.output_text.delta", { delta: `${bigFiller}\n\`\`\`\n` });
    baseProj.finish("complete");
    await new Promise(resolve => setTimeout(resolve, 340));
    const r2 = hBase.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    const s2 = panels.read(baseOpened.job, r2.params.arguments.since);
    assert.ok(s2.revision > s1.revision);
    hBase.postFromParent({ jsonrpc: "2.0", id: r2.id, result: { structuredContent: s2 } });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(findAll(rootBase, n => n.textContent === "Temp JSX").length, 0);
    assert.equal(findAll(rootBase, n => n.textContent === "Baseline Heading").length, 1);
  } finally {
    hBase.cleanup();
  }
});

test("CCUI v2 prunes departed valueless keys on JSX layout swap while preserving data-before-control and unsaved edits", async () => {
  const html = await loadPanelHtml();

  // 1. Initial JSX declares 64 unevaluated conditional keys -> replaced with newQty slider + state.newQty=6
  const oldJsx64 = [
    "const show = false;",
    "return (",
    "  <Stack>",
    ...Array.from({ length: 64 }, (_, i) => `    {show && <Input label="K${i}" valueKey="k${i}" />}`),
    "  </Stack>",
    ");",
  ].join("\n");
  const newJsx = [
    `const [newQty, setNewQty] = useValue("newQty", 2);`,
    `return <Slider label="New Qty" valueKey="newQty" min={1} max={10} step={1} />;`,
  ].join("\n");

  const panels = createCcuiPanels();
  const opened = panels.open({ title: "SwapJsxKeys", jsx: oldJsx64 });
  assert.equal(opened.program.keys.length, 64);
  const proj = panels.projection();

  const h1 = createPanelHarness(html);
  try {
    h1.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: opened } });
    await new Promise(resolve => setTimeout(resolve, 15));
    const initRead = h1.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    assert.ok(initRead);
    h1.postFromParent({ jsonrpc: "2.0", id: initRead.id, result: { structuredContent: panels.read(opened.job, initRead.params.arguments.since) } });

    // Replace JSX with only newQty slider AND publish state.newQty = 6
    proj.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${opened.job}\n${newJsx}\n\`\`\`\n\`\`\`ccui ${opened.job}\n{"state":{"newQty":6}}\n\`\`\`\n`,
    });
    assert.equal(panels.read(opened.job, 0).state.newQty, 6);

    await new Promise(resolve => setTimeout(resolve, 340));
    const swapRead = h1.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    assert.ok(swapRead && swapRead.id !== initRead.id);
    const swapSnap = panels.read(opened.job, swapRead.params.arguments.since);
    h1.postFromParent({ jsonrpc: "2.0", id: swapRead.id, result: { structuredContent: swapSnap } });
    await new Promise(resolve => setTimeout(resolve, 15));

    const root1 = h1.elements.get("ui-root");
    const slider1 = findAll(root1, n => n.tagName === "INPUT" && n.type === "range")[0];
    assert.ok(slider1, "newQty slider must mount");
    assert.equal(slider1.value, "6", "slider must display published state.newQty=6 instead of default 2");

    // Edit slider 6 -> 7 -> save_state MUST emit { newQty: 7 }
    slider1.value = "7";
    slider1.dispatch("input");
    await new Promise(resolve => setTimeout(resolve, 300));
    const saveCall = h1.sent.filter(m => m.method === "tools/call" && m.params?.name === "save_state").at(-1);
    assert.ok(saveCall, "save_state must be emitted after editing newQty to 7");
    const payload = JSON.parse(JSON.stringify(saveCall.params.arguments.state));
    assert.deepEqual(payload, { newQty: 7 });
    const saved = panels.saveState(opened.job, payload);
    h1.postFromParent({ jsonrpc: "2.0", id: saveCall.id, result: { structuredContent: saved } });
    assert.equal(panels.read(opened.job, 0).state.newQty, 7);
  } finally {
    h1.cleanup();
    proj.finish("complete");
  }

  // Remount same panel from open + read_updates(since: 0) -> must restore 7
  const hRemount = createPanelHarness(html);
  try {
    hRemount.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: opened } });
    await new Promise(resolve => setTimeout(resolve, 15));
    const r0 = hRemount.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    hRemount.postFromParent({ jsonrpc: "2.0", id: r0.id, result: { structuredContent: panels.read(opened.job, r0.params.arguments.since) } });
    await new Promise(resolve => setTimeout(resolve, 15));
    const slider2 = findAll(hRemount.elements.get("ui-root"), n => n.tagName === "INPUT" && n.type === "range")[0];
    assert.ok(slider2);
    assert.equal(slider2.value, "7", "remount must restore saved newQty=7");
  } finally {
    hRemount.cleanup();
  }

  // 2. Data-before-control regression in JSX mode: state arrives before JSX binds price
  const pending = panels.open({ title: "DataFirstJsx", jsx: `<Text>Waiting</Text>` });
  const pendingProj = panels.projection();
  const hPending = createPanelHarness(html);
  try {
    hPending.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: pending } });
    pendingProj.event("response.output_text.delta", { delta: `\`\`\`ccui ${pending.job}\n{"state":{"price":19}}\n\`\`\`\n` });
    await new Promise(resolve => setTimeout(resolve, 15));
    const pRead1 = hPending.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    hPending.postFromParent({ jsonrpc: "2.0", id: pRead1.id, result: { structuredContent: panels.read(pending.job, pRead1.params.arguments.since) } });

    pendingProj.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${pending.job}\nconst [price] = useValue("price", 0);\nreturn <Metric label="Price" value={price} />;\n\`\`\`\n`,
    });
    pendingProj.finish("complete");
    await new Promise(resolve => setTimeout(resolve, 340));
    const pRead2 = hPending.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    hPending.postFromParent({ jsonrpc: "2.0", id: pRead2.id, result: { structuredContent: panels.read(pending.job, pRead2.params.arguments.since) } });
    await new Promise(resolve => setTimeout(resolve, 15));
    const metricVal = findAll(hPending.elements.get("ui-root"), n => n.className === "ui-metric-value")[0];
    assert.equal(metricVal?.textContent, "19", "JSX control mounted after state arrived must display 19");
  } finally {
    hPending.cleanup();
  }

  // 3. Unsaved user edit regression in JSX mode: backend-backed dirty edit survives layout replacement and still saves
  const dirtyJsx1 = `const [qty, setQty] = useValue("qty", 2);\nreturn <Slider label="Qty" valueKey="qty" min={1} max={10} step={1} />;`;
  const dirtyOpened = panels.open({ title: "DirtyJsx", jsx: dirtyJsx1, state: { qty: 2 } });
  const dirtyProj = panels.projection();
  const hDirty = createPanelHarness(html);
  try {
    hDirty.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: dirtyOpened } });
    await new Promise(resolve => setTimeout(resolve, 15));
    const dRead1 = hDirty.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    hDirty.postFromParent({ jsonrpc: "2.0", id: dRead1.id, result: { structuredContent: panels.read(dirtyOpened.job, dRead1.params.arguments.since) } });

    // Replace layout with heading (qty control leaves) while user has an unsaved edit qty=7
    dirtyProj.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${dirtyOpened.job}\n<Heading>Summary</Heading>\n\`\`\`\n`,
    });
    dirtyProj.finish("complete");
    await new Promise(resolve => setTimeout(resolve, 260));
    const dirtySlider = findAll(hDirty.elements.get("ui-root"), n => n.tagName === "INPUT" && n.type === "range")[0];
    assert.ok(dirtySlider);
    dirtySlider.value = "7";
    dirtySlider.dispatch("input");

    // Layout update arrives BEFORE debounced save_state fires (250ms debounce vs ~80ms remaining poll interval)
    await new Promise(resolve => setTimeout(resolve, 100));
    const dRead2 = hDirty.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    assert.ok(dRead2 && dRead2.id !== dRead1.id);
    hDirty.postFromParent({ jsonrpc: "2.0", id: dRead2.id, result: { structuredContent: panels.read(dirtyOpened.job, dRead2.params.arguments.since) } });

    // Debounced save_state must still fire with { qty: 7 } after layout swapped to <Heading>Summary</Heading>
    await new Promise(resolve => setTimeout(resolve, 220));
    const dirtySave = hDirty.sent.filter(m => m.method === "tools/call" && m.params?.name === "save_state").at(-1);
    assert.ok(dirtySave, "unsaved user edit on backend-backed key must still emit save_state after layout swap");
    const dirtyPayload = JSON.parse(JSON.stringify(dirtySave.params.arguments.state));
    assert.deepEqual(dirtyPayload, { qty: 7 });
    panels.saveState(dirtyOpened.job, dirtyPayload);
    assert.equal(panels.read(dirtyOpened.job, 0).state.qty, 7);
  } finally {
    hDirty.cleanup();
  }
});

test("CCUI v2 switches visibly from JSX to JSON ui updates and refreshes Diagram interactivity when onSelect toggles", async () => {
  // 3a: Panel starts with JSX, then receives full JSON {"ui":[...]} update via ccui fence -> must render JSON UI
  const panels = createCcuiPanels();
  const opened = panels.open({ title: "ModeSwitch", jsx: `<Stack><Heading>Old JSX View</Heading></Stack>` });
  const proj = panels.projection();
  const html = await loadPanelHtml();
  const h1 = createPanelHarness(html);
  try {
    h1.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: opened },
    });
    const root = h1.elements.get("ui-root");
    assert.ok(findAll(root, n => n.textContent === "Old JSX View").length === 1);

    const jsonUpdate = JSON.stringify({
      ui: [{ id: "new-head", type: "heading", text: "New JSON View", level: 2 }],
    });
    proj.event("response.output_text.delta", { delta: `\`\`\`ccui ${opened.job}\n${jsonUpdate}\n\`\`\`\n` });
    const afterSwitch = panels.read(opened.job, 0);
    assert.equal(afterSwitch.program, undefined, "backend must clear program when switching to JSON ui");
    assert.equal(afterSwitch.ui[0].text, "New JSON View");

    await new Promise(resolve => setTimeout(resolve, 10));
    const readCall = h1.sent.find(m => m.method === "tools/call" && m.params?.name === "read_updates");
    assert.ok(readCall);
    h1.postFromParent({
      jsonrpc: "2.0",
      id: readCall.id,
      result: { structuredContent: { ...panels.read(opened.job, 0), status: "complete" } },
    });
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(findAll(root, n => n.textContent === "Old JSX View").length, 0, "old JSX DOM must be cleared");
    assert.equal(findAll(root, n => n.textContent === "New JSON View").length, 1, "new JSON UI must be visible");
  } finally {
    h1.cleanup();
    proj.finish("complete");
  }

  // 3b: Read-only <Diagram> updated via streaming to add onSelect on identical nodes/edges must become interactive
  const diagReadOnly = `
    const [sel, setSel] = useValue("sel", "none");
    return (
      <Stack gap={8}>
        <Diagram label="Flow" nodes={[{ id: "a", label: "API" }, { id: "b", label: "DB" }]} edges={[{ from: "a", to: "b" }]} />
        <Metric label="Selected" value={sel} />
      </Stack>
    );
  `;
  const diagInteractive = `
    const [sel, setSel] = useValue("sel", "none");
    return (
      <Stack gap={8}>
        <Diagram label="Flow" nodes={[{ id: "a", label: "API" }, { id: "b", label: "DB" }]} edges={[{ from: "a", to: "b" }]} selectedId={sel} onSelect={id => setSel(id)} />
        <Metric label="Selected" value={sel} />
      </Stack>
    );
  `;
  const cRo = compileCcuiJsx(diagReadOnly, { final: false });
  const cInt = compileCcuiJsx(diagInteractive, { final: true });
  assert.equal(cRo.ok, true);
  assert.equal(cInt.ok, true);

  const h2 = createPanelHarness(html);
  try {
    h2.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-diag-select", title: "DiagSelect", program: cRo.program, state: {} } },
    });
    const root = h2.elements.get("ui-root");
    const isDiagramNode = n => (n.getAttribute("class") || "").includes("ui-diagram-node");
    const nodesBefore = findAll(root, isDiagramNode);
    assert.equal(nodesBefore.length, 2);
    assert.equal(nodesBefore[0].getAttribute("role"), null);
    assert.equal(nodesBefore[0].getAttribute("tabindex"), null);

    await new Promise(resolve => setTimeout(resolve, 10));
    const readCall = h2.sent.find(m => m.method === "tools/call" && m.params?.name === "read_updates");
    assert.ok(readCall);
    h2.postFromParent({
      jsonrpc: "2.0",
      id: readCall.id,
      result: { structuredContent: { patches: [], status: "live", revision: 2, program: cInt.program } },
    });
    await new Promise(resolve => setTimeout(resolve, 20));

    const nodesAfter = findAll(root, isDiagramNode);
    assert.equal(nodesAfter.length, 2);
    assert.equal(nodesAfter[0].getAttribute("role"), "button");
    assert.equal(nodesAfter[0].getAttribute("tabindex"), "0");
    nodesAfter[1].dispatch("click");
    const metricVal = findAll(root, n => n.className === "ui-metric-value")[0]?.textContent;
    assert.equal(metricVal, "b", "clicking newly interactive Diagram node must update bound Metric");

    // Removing onSelect again must drop role="button" and tabindex (harness poll interval is 300ms without window)
    await new Promise(resolve => setTimeout(resolve, 340));
    const readCall2 = h2.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates").at(-1);
    assert.ok(readCall2 && readCall2.id !== readCall.id);
    h2.postFromParent({
      jsonrpc: "2.0",
      id: readCall2.id,
      result: { structuredContent: { patches: [], status: "complete", revision: 3, program: cRo.program } },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    const nodesFinal = findAll(root, isDiagramNode);
    assert.equal(nodesFinal.length, 2);
    assert.equal(nodesFinal[0].getAttribute("role"), null);
    assert.equal(nodesFinal[0].getAttribute("tabindex"), null);
  } finally {
    h2.cleanup();
  }
});

test("CCUI v2 normalizes JSX Slider step-grid values consistently across range input, derived Metric, and save_state", async () => {
  const jsx = `
    const [v, setV] = useValue("v", 5);
    return (
      <Stack gap={8}>
        <Slider label="S" valueKey="v" min={1} max={10} step={3} />
        <Metric label="Double" value={v * 2} />
      </Stack>
    );
  `;
  const panels = createCcuiPanels();
  const opened = panels.open({ title: "SliderSnap", jsx, state: { v: 5 } });
  assert.equal(opened.state.v, 4, "open_panel must align initial JSX slider state 5 -> 4 on grid 1,4,7,10");
  panels.saveState(opened.job, { v: 5 });
  assert.equal(panels.read(opened.job, 0).state.v, 4, "backend saveState must align 5 -> 4 on step grid");

  // Also test dynamic step + initial useValue("v", 5) with NO initial server state
  const dynamicStepJsx = `
    const step = 3;
    const [v, setV] = useValue("v", 5);
    return (
      <Stack gap={8}>
        <Slider label="S" valueKey="v" min={1} max={10} step={step} />
        <Metric label="Double" value={v * 2} />
      </Stack>
    );
  `;
  const cDyn = compileCcuiJsx(dynamicStepJsx, { final: true });
  assert.equal(cDyn.ok, true, cDyn.error);

  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-slider-snap", title: "Snap", program: cDyn.program, state: {} } },
    });
    const root = harness.elements.get("ui-root");
    const slider = findAll(root, n => n.tagName === "INPUT" && n.type === "range")[0];
    const metricVal = findAll(root, n => n.className === "ui-metric-value")[0];
    assert.equal(slider.value, "4", "slider input value must snap 5 -> 4");
    assert.equal(metricVal.textContent, "8", "derived Metric must reflect snapped value 4 * 2 = 8");

    // Dispatching an off-grid input value (5) must snap back to 4 and persist 4 via save_state
    slider.value = "5";
    slider.dispatch("input");
    assert.equal(slider.value, "4");
    assert.equal(metricVal.textContent, "8");
    await new Promise(resolve => setTimeout(resolve, 320));
    const saveCall = harness.sent.find(m => m.method === "tools/call" && m.params?.name === "save_state");
    assert.ok(saveCall, "save_state must be dispatched");
    assert.deepEqual(JSON.parse(JSON.stringify(saveCall.params.arguments.state)), { v: 4 });
  } finally {
    harness.cleanup();
  }
});

test("CCUI v2 ignores stale out-of-order read_asset responses when an Image switches from asset A to asset B", async () => {
  const pngA = "data:image/png;base64,AAAA";
  const pngB = "data:image/png;base64,BBBB";
  const cA = compileCcuiJsx(`<Stack><Image asset="asset-A" alt="A" /></Stack>`, { final: false });
  const cB = compileCcuiJsx(`<Stack><Image asset="asset-B" alt="B" /></Stack>`, { final: true });
  assert.equal(cA.ok, true);
  assert.equal(cB.ok, true);

  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "job-img-race", title: "ImgRace", program: cA.program, state: {} } },
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    const reqA = harness.sent.find(m => m.method === "tools/call" && m.params?.name === "read_asset" && m.params?.arguments?.asset === "asset-A");
    const readCall = harness.sent.find(m => m.method === "tools/call" && m.params?.name === "read_updates");
    assert.ok(reqA && readCall, "must request asset-A and read_updates");

    // Stream update switching the same Image node to asset-B before asset-A resolves
    harness.postFromParent({
      jsonrpc: "2.0",
      id: readCall.id,
      result: { structuredContent: { patches: [], status: "complete", revision: 2, program: cB.program } },
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    const reqB = harness.sent.find(m => m.method === "tools/call" && m.params?.name === "read_asset" && m.params?.arguments?.asset === "asset-B");
    assert.ok(reqB, "must request asset-B");

    // Resolve B FIRST, then resolve stale A SECOND
    harness.postFromParent({ jsonrpc: "2.0", id: reqB.id, result: { structuredContent: { dataUrl: pngB, mimeType: "image/png" } } });
    await new Promise(resolve => setTimeout(resolve, 10));
    const img = findAll(harness.elements.get("ui-root"), n => n.tagName === "IMG")[0];
    assert.equal(img.getAttribute("src"), pngB);

    harness.postFromParent({ jsonrpc: "2.0", id: reqA.id, result: { structuredContent: { dataUrl: pngA, mimeType: "image/png" } } });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(img.getAttribute("src"), pngB, "stale asset-A response must NOT overwrite asset-B");
  } finally {
    harness.cleanup();
  }
});

test("CCUI v2 readWait acknowledges delivered warnings so unchanged cursors wait instead of busy-polling", async () => {
  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "WarnWait" });
  const proj = panels.projection();

  // Emit one invalid metric line -> ignored becomes 1
  proj.event("response.output_text.delta", { delta: `\`\`\`ccui ${job}\n{"key":"bad","label":"Bad","value":"not-a-number"}\n` });

  // First readWait returns immediately with ignored: 1
  const t0 = Date.now();
  const first = await panels.readWait(job, 0, 300);
  const dt1 = Date.now() - t0;
  assert.equal(first.ignored, 1);
  assert.equal(first.status, "live");
  assert.ok(dt1 < 120, `first readWait should deliver warning immediately (took ${dt1}ms)`);

  // Second readWait with unchanged cursor and NO new warnings MUST wait instead of spinning
  const t1 = Date.now();
  let watchdog;
  const second = await Promise.race([
    panels.readWait(job, 0, 180),
    new Promise((_, reject) => {
      // Unlike the production poll timer, the watchdog keeps this test process alive.
      watchdog = setTimeout(() => reject(Error("readWait did not settle after its configured timeout")), 1000);
    }),
  ]).finally(() => clearTimeout(watchdog));
  const dt2 = Date.now() - t1;
  assert.equal(second.ignored, 1);
  assert.equal(second.status, "live");
  assert.ok(dt2 >= 140, `second readWait should wait after warning acknowledgment (took ${dt2}ms)`);

  // Third readWait still wakes immediately when a NEW warning arrives
  const t2 = Date.now();
  const thirdPromise = panels.readWait(job, 0, 1500);
  setTimeout(() => {
    proj.event("response.output_text.delta", { delta: `{"key":"bad2","label":"Bad2","value":"still-bad"}\n\`\`\`\n` });
  }, 30);
  const third = await thirdPromise;
  const dt3 = Date.now() - t2;
  assert.equal(third.ignored, 2);
  assert.ok(dt3 < 500, `readWait should wake immediately on new warning (took ${dt3}ms)`);
  proj.finish("complete");
});

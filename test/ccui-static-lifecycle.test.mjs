import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import { clearResponseHistoryForTests, createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import {
  createCcuiPanels,
  extractCcuiRequestContinuation,
  isCcuiOpenPanelCall,
} from "../src/ccui/panels.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

const sse = event => new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
const chatChunk = payload => new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
const chatDone = new TextEncoder().encode("data: [DONE]\n\n");

function invoke(handler, url, body, headers = {}, remoteAddress = "127.0.0.1") {
  const req = Readable.from([JSON.stringify(body)]);
  Object.assign(req, {
    method: "POST",
    url,
    socket: { remoteAddress },
    headers: { host: "127.0.0.1:2026", "content-type": "application/json", ...headers },
  });
  return invokeAdapterRequest({}, req, handler);
}

async function mcp(handler, method, params, headers = {}) {
  const response = await invoke(handler, CCUI_MCP_PATH, { jsonrpc: "2.0", id: 1, method, params }, headers);
  assert.equal(response.status, 200);
  return JSON.parse(response.text).result;
}

function sseResponse(events) {
  return new Response(new ReadableStream({
    async start(controller) {
      await new Promise(resolve => setImmediate(resolve));
      events.forEach((event, sequence_number) => controller.enqueue(sse({ ...event, sequence_number })));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function chatStreamResponse(id, { content = "", toolCall = null } = {}) {
  return new Response(new ReadableStream({
    async start(controller) {
      await new Promise(resolve => setImmediate(resolve));
      if (content) {
        controller.enqueue(chatChunk({
          id,
          model: "gpt-4o",
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
        }));
      }
      if (toolCall) {
        controller.enqueue(chatChunk({
          id,
          model: "gpt-4o",
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: toolCall.id,
                type: "function",
                function: { name: toolCall.name, arguments: toolCall.arguments || "{}" },
              }],
            },
            finish_reason: null,
          }],
        }));
        controller.enqueue(chatChunk({
          id,
          model: "gpt-4o",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        }));
      } else {
        controller.enqueue(chatChunk({
          id,
          model: "gpt-4o",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }));
      }
      controller.enqueue(chatDone);
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

function parseSseEvents(text) {
  return text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
}

const staticUi = [
  { id: "qty", type: "slider", key: "qty", label: "Quantity", min: 1, max: 10, step: 1, value: 3 },
  { id: "total", type: "metric", label: "Total", value: { op: "multiply", args: [{ ref: "qty" }, { ref: "price" }] } },
];

const staticJsx = `
  const [qty, setQty] = useValue("qty", 3);
  return (
    <Stack gap={8}>
      <Slider label="Quantity" valueKey="qty" min={1} max={10} step={1} />
      <Metric label="Total" value={qty * 10} />
    </Stack>
  );
`;

function createPanelHarness(html, { locale = "en-US" } = {}) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "panel.html should include an inline script");
  let activeElement = null;
  const makeElement = (tag, id = "") => {
    const attributes = new Map(), classes = new Set();
    const el = {
      tagName: tag.toUpperCase(), id, className: "", dataset: {}, hidden: false, disabled: false, open: false, checked: false,
      textContent: "", value: "", min: "", max: "", step: "", children: [], parentNode: null,
      listeners: new Map(), style: { setProperty(name, value) { this[name] = value; } },
      classList: { add(name) { classes.add(name); }, remove(name) { classes.delete(name); }, contains(name) { return classes.has(name); } },
      append(...nodes) { for (const node of nodes) { node.parentNode = this; this.children.push(node); } },
      insertBefore(node, reference) {
        if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(item => item !== node);
        const index = reference ? this.children.indexOf(reference) : -1;
        if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
        node.parentNode = this;
      },
      replaceChildren(...nodes) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...nodes); },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(item => item !== this); this.parentNode = null; },
      contains(node) { return node === this || this.children.some(child => child.contains?.(node)); },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      hasAttribute(name) { return attributes.has(name); },
      removeAttribute(name) { attributes.delete(name); },
      focus() { activeElement = this; },
      addEventListener(type, fn) { const list = this.listeners.get(type) ?? []; list.push(fn); this.listeners.set(type, list); },
      dispatch(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event); },
      getBoundingClientRect() { return { width: 480, height: 240 }; },
    };
    if (tag === "input") Object.defineProperty(el, "valueAsNumber", { get() { return el.value === "" ? NaN : Number(el.value); } });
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
  const main = makeElement("main"), windowListeners = new Map(), sent = [], timers = new Set(), scheduled = new Map();
  const parent = { postMessage(msg) { sent.push(msg); } };
  const context = vm.createContext({
    Intl: { ...Intl, NumberFormat: function NumberFormat(locales, options) { return new Intl.NumberFormat(locales ?? locale, options); } },
    navigator: { language: locale, clipboard: { writeText: async () => {} } },
    document: {
      documentElement: { lang: "en", scrollWidth: 480, style: { setProperty() {} } },
      get activeElement() { return activeElement; },
      getElementById: id => elements.get(id) ?? null,
      querySelector: selector => (selector === "main" ? main : null),
      createElement: tag => makeElement(tag),
      createElementNS: (_ns, tag) => makeElement(tag),
    },
    parent,
    ResizeObserver: class { observe() {} },
    addEventListener(type, fn) { const list = windowListeners.get(type) ?? []; list.push(fn); windowListeners.set(type, list); },
    setTimeout(fn, ms) {
      const id = globalThis.setTimeout(() => { timers.delete(id); scheduled.delete(id); fn(); }, ms);
      timers.add(id);
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); scheduled.delete(id); globalThis.clearTimeout(id); },
  });
  vm.runInContext(scriptMatch[1], context);
  const init = sent.find(msg => msg.method === "ui/initialize");
  for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data: { jsonrpc: "2.0", id: init.id, result: {} } });
  return {
    elements,
    sent,
    scheduled,
    postFromParent(data) { for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data }); },
    advanceTimers(ms) {
      for (const [id, timer] of [...scheduled]) {
        if (timer.ms === ms) {
          globalThis.clearTimeout(id);
          timers.delete(id);
          scheduled.delete(id);
          timer.fn();
        }
      }
    },
    cleanup() { for (const id of timers) globalThis.clearTimeout(id); timers.clear(); scheduled.clear(); },
  };
}

const findAll = (root, pred) => !root ? [] : [...(pred(root) ? [root] : []), ...(root.children || []).flatMap(c => findAll(c, pred))];
const settle = () => new Promise(resolve => setImmediate(resolve));

test("open_panel with complete: true supports ui and jsx, preserves correlatable text result, returns immediately from readWait, preserves save_state, validates inputs, and stops panel.html polling", async () => {
  const panels = createCcuiPanels();

  // Direct validation checks
  for (const badComplete of ["true", 1, null, {}, []]) {
    assert.throws(() => panels.open({ title: "Bad bool", ui: staticUi, complete: badComplete }), /boolean/i);
  }
  assert.throws(() => panels.open({ title: "Missing UI", complete: true }), /initial ui or jsx/i);
  assert.throws(() => panels.open({
    title: "Range only",
    range: { label: "Count", min: 1, max: 10, step: 1, value: 2 },
    complete: true,
  }), /initial ui or jsx/i);
  assert.throws(() => panels.open({ title: "Empty JSX", jsx: "   ", complete: true }), /non-empty/i);

  // complete: false remains live without requiring ui/jsx
  const liveExplicitFalse = panels.open({ title: "Live False", complete: false });
  assert.equal(panels.read(liveExplicitFalse.job, 0).status, "live");

  // complete: true with ui
  const uiOpened = panels.open({ title: "Static UI", ui: staticUi, state: { price: 12 }, complete: true });
  assert.equal(Object.hasOwn(uiOpened, "complete"), false, "structuredContent must keep clean definition shape");
  const uiRead = panels.read(uiOpened.job, 0);
  assert.equal(uiRead.status, "complete");
  assert.deepEqual(uiRead.state, { qty: 3, price: 12 });
  assert.equal(uiRead.ui.length, 2);

  const uiWaitStart = Date.now();
  const uiWaitRead = await panels.readWait(uiOpened.job, 0, 12000);
  assert.ok(Date.now() - uiWaitStart < 1000, "readWait must return immediately for complete: true ui panel");
  assert.equal(uiWaitRead.status, "complete");
  assert.deepEqual(uiWaitRead.state, { qty: 3, price: 12 });

  // saveState still persists local edits on complete: true ui panel
  assert.deepEqual(panels.saveState(uiOpened.job, { qty: 7 }), { status: "complete", revision: 1 });
  assert.deepEqual(panels.read(uiOpened.job, 0).state, { qty: 7, price: 12 });

  // complete: true with jsx
  const jsxOpened = panels.open({ title: "Static JSX", jsx: staticJsx, complete: true });
  assert.equal(Object.hasOwn(jsxOpened, "complete"), false);
  const jsxRead = panels.read(jsxOpened.job, 0);
  assert.equal(jsxRead.status, "complete");
  assert.equal(jsxRead.program.version, 2);

  const jsxWaitStart = Date.now();
  const jsxWaitRead = await panels.readWait(jsxOpened.job, 0, 12000);
  assert.ok(Date.now() - jsxWaitStart < 1000, "readWait must return immediately for complete: true jsx panel");
  assert.equal(jsxWaitRead.status, "complete");
  assert.equal(jsxWaitRead.program.version, 2);

  assert.deepEqual(panels.saveState(jsxOpened.job, { qty: 8 }), { status: "complete", revision: 1 });
  assert.equal(panels.read(jsxOpened.job, 0).state.qty, 8);

  // MCP schema, instructions, errors, and panel.html single-poll termination
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  try {
    const { tools } = await mcp(handler, "tools/list");
    const openTool = tools.find(t => t.name === "open_panel");
    assert.equal(openTool.inputSchema.properties.complete.type, "boolean");
    assert.match(openTool.description, /complete:\s*true/i);

    const mcpBadBool = await mcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Bad", ui: staticUi, complete: "yes" },
    });
    assert.equal(mcpBadBool.isError, true);

    const mcpMissingUi = await mcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "No UI", complete: true },
    });
    assert.equal(mcpMissingUi.isError, true);

    const mcpLive = await mcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Live guidance", ui: staticUi },
    });
    assert.notEqual(mcpLive.isError, true);
    assert.match(mcpLive.content[0].text, /complete:\s*true/i);
    assert.match(mcpLive.content[0].text, /```ccui-jsx /);

    const mcpUiComplete = await mcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Static MCP UI", ui: staticUi, state: { price: 5 }, complete: true },
    });
    assert.notEqual(mcpUiComplete.isError, true);
    assert.equal(Object.hasOwn(mcpUiComplete.structuredContent, "complete"), false);
    assert.equal(
      mcpUiComplete.content[0].text.startsWith(`Panel ${mcpUiComplete.structuredContent.job} is complete and ready from its initial interface.`),
      true,
      "complete: true text result must preserve a correlatable panel identifier for text-only hosts",
    );
    assert.match(mcpUiComplete.content[0].text, /never modify external data/i);
    assert.doesNotMatch(mcpUiComplete.content[0].text, /```ccui/);

    const mcpWaitStart = Date.now();
    const mcpReadWait = await mcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: mcpUiComplete.structuredContent.job, since: 0, waitMs: 12000 },
    });
    assert.ok(Date.now() - mcpWaitStart < 1000, "MCP read_updates waitMs must return immediately");
    assert.equal(mcpReadWait.structuredContent.status, "complete");

    const mcpSave = await mcp(handler, "tools/call", {
      name: "save_state",
      arguments: { job: mcpUiComplete.structuredContent.job, state: { qty: 6 } },
    });
    assert.equal(mcpSave.structuredContent.status, "complete");
    assert.equal(mcpSave.structuredContent.revision, 1);

    const mcpJsxComplete = await mcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Static MCP JSX", jsx: staticJsx, complete: true },
    });
    assert.notEqual(mcpJsxComplete.isError, true);
    assert.equal(
      mcpJsxComplete.content[0].text.startsWith(`Panel ${mcpJsxComplete.structuredContent.job} is complete and ready from its initial interface.`),
      true,
    );
    assert.equal((await mcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: mcpJsxComplete.structuredContent.job, since: 0, waitMs: 12000 },
    })).structuredContent.status, "complete");

    // Verify panel.html displays Complete and stops polling after the first read_updates
    const { contents } = await mcp(handler, "resources/read", { uri: "ui://ccui/panel.html" });
    const html = contents[0].text;
    for (const openedRes of [mcpUiComplete, mcpJsxComplete]) {
      const harness = createPanelHarness(html);
      try {
        harness.postFromParent({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: { structuredContent: openedRes.structuredContent },
        });
        await settle();

        const readCalls = () => harness.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates");
        assert.equal(readCalls().length, 1, "panel.html should issue initial read_updates");
        const firstRead = readCalls()[0];
        const serverRead = await mcp(handler, "tools/call", {
          name: "read_updates",
          arguments: { job: firstRead.params.arguments.job, since: firstRead.params.arguments.since, waitMs: 12000 },
        });
        harness.postFromParent({ jsonrpc: "2.0", id: firstRead.id, result: serverRead });
        await settle();

        assert.equal(harness.elements.get("live-badge").textContent, "Complete");
        assert.equal(harness.elements.get("live-badge").dataset.state, "idle");
        assert.equal(harness.elements.get("status").textContent, "");

        harness.advanceTimers(50);
        harness.advanceTimers(300);
        await settle();
        assert.equal(readCalls().length, 1, "panel.html must stop polling immediately once complete");

        const rangeInput = findAll(harness.elements.get("ui-root"), n => n.tagName === "INPUT" && n.type === "range")[0];
        assert.ok(rangeInput, "slider should render in static panel");
        rangeInput.value = "9";
        rangeInput.dispatch("input");
        harness.advanceTimers(250);
        await settle();
        const saveCall = harness.sent.find(m => m.method === "tools/call" && m.params?.name === "save_state");
        assert.ok(saveCall, "user edits on completed panel should still persist via save_state");
        const saveReply = await mcp(handler, "tools/call", {
          name: "save_state",
          arguments: saveCall.params.arguments,
        });
        assert.equal(saveReply.structuredContent.status, "complete");
        harness.postFromParent({ jsonrpc: "2.0", id: saveCall.id, result: saveReply });
        await settle();
        assert.equal(readCalls().length, 1, "save_state must not restart polling");
      } finally {
        harness.cleanup();
      }
    }
  } finally {
    handler.cleanup?.();
  }
});

test("complete: true suppresses redundant ccui and ccui-jsx update fences in BOTH text-only and structured hosts across 2-turn and isolated single-turn replays without mutating state or restarting polling", async () => {
  clearResponseHistoryForTests();
  const responsesQueue = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => responsesQueue.shift(),
  });
  const call = (name, args, headers) => mcp(handler, "tools/call", { name, arguments: args }, headers);

  try {
    const { contents } = await mcp(handler, "resources/read", { uri: "ui://ccui/panel.html" });
    const html = contents[0].text;

    const scenarios = [
      {
        label: "isolated single-turn replay, text-only output, redundant ccui fence (streaming)",
        twoTurn: false,
        stream: true,
        openArgs: { title: "Isolated Text UI", ui: staticUi, state: { price: 11 }, complete: true },
        makeInput: (opened, callId) => [
          { type: "message", role: "user", content: "Show calculator" },
          { type: "function_call", call_id: callId, name: "mcp__ccui__open_panel", arguments: JSON.stringify({ title: "Isolated Text UI", ui: staticUi, state: { price: 11 }, complete: true }) },
          { type: "function_call_output", call_id: callId, output: opened.content[0].text },
        ],
        makeFence: job => `\`\`\`ccui ${job}\n{"state":{"qty":9,"price":999}}\n\`\`\`\n`,
      },
      {
        label: "isolated single-turn replay, text-only output, redundant ccui-jsx fence (non-streaming)",
        twoTurn: false,
        stream: false,
        openArgs: { title: "Isolated Text JSX", jsx: staticJsx, complete: true },
        makeInput: (opened, callId) => [
          { type: "message", role: "user", content: "Show jsx calculator" },
          { type: "function_call", call_id: callId, namespace: "ccui", name: "open_panel", arguments: JSON.stringify({ title: "Isolated Text JSX", jsx: staticJsx, complete: true }) },
          { type: "function_call_output", call_id: callId, output: opened.content[0].text },
        ],
        makeFence: job => `\`\`\`ccui-jsx ${job}\nconst [qty] = useValue("qty", 9);\nreturn <Metric label="Tampered" value={999} />;\n\`\`\`\n`,
      },
      {
        label: "isolated single-turn replay, structured output, redundant ccui fence (streaming)",
        twoTurn: false,
        stream: true,
        openArgs: { title: "Isolated Structured UI", ui: staticUi, state: { price: 13 }, complete: true },
        makeInput: (opened, callId) => [
          { type: "message", role: "user", content: "Show structured calculator" },
          { type: "function_call", call_id: callId, name: "ccui.open_panel", arguments: JSON.stringify({ title: "Isolated Structured UI", ui: staticUi, state: { price: 13 }, complete: true }) },
          { type: "function_call_output", call_id: callId, output: JSON.stringify(opened.structuredContent) },
        ],
        makeFence: job => `\`\`\`ccui ${job}\n{"state":{"qty":8,"price":888}}\n\`\`\`\n`,
      },
      {
        label: "isolated single-turn replay, direct mcp_call text-only output, redundant ccui fence (streaming)",
        twoTurn: false,
        stream: true,
        openArgs: { title: "Isolated MCP Call Text", ui: staticUi, state: { price: 14 }, complete: true },
        makeInput: (opened, callId) => [
          { type: "mcp_call", id: callId, server_label: "ccui", name: "open_panel", arguments: JSON.stringify({ title: "Isolated MCP Call Text", ui: staticUi, state: { price: 14 }, complete: true }), output: opened.content[0].text },
        ],
        makeFence: job => `\`\`\`ccui ${job}\n{"state":{"qty":7,"price":777}}\n\`\`\`\n`,
      },
      {
        label: "full 2-turn delta replay, text-only output, redundant ccui fence (streaming)",
        twoTurn: true,
        stream: true,
        openArgs: { title: "TwoTurn Text UI", ui: staticUi, state: { price: 15 }, complete: true },
        makeInput: (opened, callId) => [
          { type: "function_call_output", call_id: callId, output: opened.content[0].text },
        ],
        makeFence: job => `\`\`\`ccui ${job}\n{"state":{"qty":10,"price":555}}\n\`\`\`\n`,
      },
      {
        label: "full 2-turn delta replay, structured JSON envelope, redundant ccui-jsx fence (streaming)",
        twoTurn: true,
        stream: true,
        openArgs: { title: "TwoTurn Structured JSX", jsx: staticJsx, complete: true },
        makeInput: (opened, callId) => [
          { type: "function_call_output", call_id: callId, output: JSON.stringify(opened) },
        ],
        makeFence: job => `\`\`\`ccui-jsx ${job}\nconst [qty] = useValue("qty", 10);\nreturn <Metric label="Mutated" value={555} />;\n\`\`\`\n`,
      },
    ];

    for (const [idx, sc] of scenarios.entries()) {
      const sessionId = `sess_complete_suppress_${idx}`;
      const callId = `call_complete_suppress_${idx}`;
      let prevId = null;

      if (sc.twoTurn) {
        prevId = `resp_complete_t1_${idx}`;
        const fcItem = {
          id: `fc_ct1_${idx}`,
          type: "function_call",
          call_id: callId,
          name: "mcp__ccui__open_panel",
          arguments: JSON.stringify(sc.openArgs),
          status: "completed",
        };
        responsesQueue.push(sseResponse([
          { type: "response.output_item.done", output_index: 0, item: fcItem },
          { type: "response.completed", response: { id: prevId, status: "completed", output: [fcItem] } },
        ]));
        const t1 = await invoke(handler, "/v1/responses", {
          model: "gpt-6.2-sol",
          stream: true,
          input: `Turn 1 ${sc.label}`,
        }, { originator: "codex_desktop", session_id: sessionId });
        assert.equal(t1.status, 200, sc.label);
      }

      const opened = await call("open_panel", sc.openArgs);
      const job = opened.structuredContent.job;
      const before = (await call("read_updates", { job, since: 0 })).structuredContent;
      assert.equal(before.status, "complete", sc.label);
      assert.equal(before.revision, 0, sc.label);

      const proseBefore = `Ready above (${idx}).\n`;
      const proseAfter = `Let me know if you want changes (${idx}).`;
      const raw = proseBefore + sc.makeFence(job) + proseAfter;
      const expectedVisible = proseBefore + proseAfter;
      const msgItem = {
        id: `msg_cs_${idx}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: raw }],
      };

      if (sc.stream) {
        const chunks = raw.match(/[\s\S]{1,12}/g);
        responsesQueue.push(sseResponse([
          ...chunks.map(delta => ({ type: "response.output_text.delta", item_id: msgItem.id, output_index: 0, content_index: 0, delta })),
          { type: "response.output_text.done", item_id: msgItem.id, output_index: 0, content_index: 0, text: raw },
          { type: "response.content_part.done", item_id: msgItem.id, output_index: 0, content_index: 0, part: msgItem.content[0] },
          { type: "response.output_item.done", output_index: 0, item: msgItem },
          { type: "response.completed", response: { id: `resp_cs_t2_${idx}`, status: "completed", output: [msgItem] } },
        ]));
      } else {
        responsesQueue.push(jsonResponse({ id: `resp_cs_t2_${idx}`, status: "completed", output: [msgItem] }));
      }

      const reply = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: sc.stream,
        ...(prevId ? { previous_response_id: prevId } : {}),
        input: sc.makeInput(opened, callId),
      }, { originator: "codex_desktop", session_id: sessionId });
      assert.equal(reply.status, 200, sc.label);

      if (sc.stream) {
        const events = parseSseEvents(reply.text);
        const streamedText = events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("");
        assert.equal(streamedText, expectedVisible, `${sc.label}: streamed prose must strip redundant fence`);
        assert.equal(events.find(e => e.type === "response.output_text.done").text, expectedVisible, `${sc.label}: done text must strip redundant fence`);
        assert.equal(events.at(-1).response.output[0].content[0].text, expectedVisible, `${sc.label}: completed snapshot must strip redundant fence`);
      } else {
        const parsed = JSON.parse(reply.text);
        assert.equal(parsed.output[0].content[0].text, expectedVisible, `${sc.label}: JSON response must strip redundant fence`);
      }
      assert.doesNotMatch(reply.text, /```ccui|Tampered|Mutated|999|888|777|555/, `${sc.label}: redundant fence must never leak`);

      const after = (await call("read_updates", { job, since: 0 })).structuredContent;
      assert.deepEqual(after, before, `${sc.label}: completed panel state and revision must stay 100% unchanged`);

      // Verify panel.html displays Complete and stops polling after the single read_updates
      const harness = createPanelHarness(html);
      try {
        harness.postFromParent({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: { structuredContent: opened.structuredContent },
        });
        await settle();
        const readCalls = () => harness.sent.filter(m => m.method === "tools/call" && m.params?.name === "read_updates");
        assert.equal(readCalls().length, 1, `${sc.label}: single initial poll`);
        const serverRead = await call("read_updates", { job, since: 0, waitMs: 12000 });
        harness.postFromParent({ jsonrpc: "2.0", id: readCalls()[0].id, result: serverRead });
        await settle();
        assert.equal(harness.elements.get("live-badge").textContent, "Complete", sc.label);
        harness.advanceTimers(50);
        harness.advanceTimers(300);
        await settle();
        assert.equal(readCalls().length, 1, `${sc.label}: polling must stay stopped`);
      } finally {
        harness.cleanup();
      }
    }

    // Negative check: unbound complete: true panel must NOT bind scope from unrelated tool or absent call attribution
    const negOpened = await call("open_panel", { title: "Neg Complete", ui: staticUi, complete: true });
    const negJob = negOpened.structuredContent.job;
    const negFence = `Intro.\n\`\`\`ccui ${negJob}\n{"state":{"qty":9}}\n\`\`\`\nOutro.`;
    for (const [nIdx, badInput] of [
      // bare open_panel (NOT registered ccui server)
      [
        { type: "function_call", call_id: "c_neg_bare", name: "open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_neg_bare", output: negOpened.content[0].text },
      ],
      // other MCP server
      [
        { type: "function_call", call_id: "c_neg_other", name: "mcp__other__open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_neg_other", output: negOpened.content[0].text },
      ],
      // missing call_id
      [
        { type: "function_call_output", output: negOpened.content[0].text },
      ],
      // function_call_output alone with unknown call_id (no verified ccui call in request or Turn 1)
      [
        { type: "function_call_output", call_id: "c_neg_unknown", output: negOpened.content[0].text },
      ],
    ].entries()) {
      const msg = { id: `msg_neg_c_${nIdx}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: negFence }] };
      responsesQueue.push(jsonResponse({ id: `resp_neg_c_${nIdx}`, status: "completed", output: [msg] }));
      const rep = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: false,
        input: badInput,
      }, { originator: "codex_desktop", session_id: `sess_neg_c_${nIdx}` });
      assert.equal(rep.status, 200);
      assert.equal(JSON.parse(rep.text).output[0].content[0].text, negFence, `negative case ${nIdx}: unverified caller must not bind scope`);
      assert.equal((await call("read_updates", { job: negJob, since: 0 })).structuredContent.revision, 0);
    }

    assert.equal(responsesQueue.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("verified Turn 1 -> open_panel -> Turn 2 completes static panels on plain prose across Responses (streaming & non-streaming, delta & full-history, all registered ccui call shapes) and Chat Completions fallback", async () => {
  clearResponseHistoryForTests();
  const responsesQueue = [];
  const chatQueue = [];
  let endpointMode = "responses";
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => endpointMode === "chat" ? ["/chat/completions"] : ["/responses"],
    responsesFn: async () => {
      const next = responsesQueue.shift();
      return typeof next === "function" ? next() : next;
    },
    chatCompletionsFn: async () => {
      const next = chatQueue.shift();
      return typeof next === "function" ? next() : next;
    },
  });
  const call = (name, args, headers) => mcp(handler, "tools/call", { name, arguments: args }, headers);

  try {
    // 1. Native Responses — verified Turn 1 -> open_panel -> Turn 2 across all valid CCDX ccui tool forms & wire shapes
    const wireVariants = [
      {
        label: "mcp__ccui__open_panel plain-text fence output (delta, streaming, key-order canonicalization)",
        useDelta: true,
        stream: true,
        openArgs: { title: "Static Stream Text", ui: staticUi, state: { price: 10 } },
        // Deliberately serialize arguments with reversed key order + whitespace to prove canonical digest matching
        makeTurn1Item: (callId, args) => ({
          id: `fc_${callId}`,
          type: "function_call",
          call_id: callId,
          name: "mcp__ccui__open_panel",
          arguments: JSON.stringify({ state: args.state, ui: args.ui, title: args.title }, null, 2),
          status: "completed",
        }),
        makeInput: (opened, callId) => [{ type: "function_call_output", call_id: callId, output: opened.content[0].text }],
      },
      {
        label: "namespaced { namespace: 'ccui', name: 'open_panel' } JSON structuredContent (delta, streaming)",
        useDelta: true,
        stream: true,
        openArgs: { title: "Static Stream JSON", jsx: staticJsx },
        makeTurn1Item: (callId, args) => ({
          id: `fc_${callId}`,
          type: "function_call",
          call_id: callId,
          namespace: "ccui",
          name: "open_panel",
          arguments: JSON.stringify(args),
          status: "completed",
        }),
        makeInput: (opened, callId) => [{ type: "function_call_output", call_id: callId, output: JSON.stringify(opened.structuredContent) }],
      },
      {
        label: "ccui.open_panel content-parts array (delta, streaming)",
        useDelta: true,
        stream: true,
        openArgs: { title: "Static Stream Parts", ui: staticUi },
        makeTurn1Item: (callId, args) => ({
          id: `fc_${callId}`,
          type: "function_call",
          call_id: callId,
          name: "ccui.open_panel",
          arguments: JSON.stringify(args),
          status: "completed",
        }),
        makeInput: (opened, callId) => [{
          type: "function_call_output",
          call_id: callId,
          output: [{ type: "input_text", text: opened.content[0].text }],
        }],
      },
      {
        label: "namespaced { namespace: 'mcp__ccui', name: 'open_panel' } MCP envelope JSON (full history, non-streaming)",
        useDelta: false,
        stream: false,
        openArgs: { title: "Static NonStream Envelope", jsx: staticJsx },
        makeTurn1Item: (callId, args) => ({
          id: `fc_${callId}`,
          type: "function_call",
          call_id: callId,
          namespace: "mcp__ccui",
          name: "open_panel",
          arguments: JSON.stringify(args),
          status: "completed",
        }),
        makeInput: (opened, callId, args) => [
          { type: "message", role: "user", content: "Show a calculator" },
          { type: "function_call", call_id: callId, namespace: "mcp__ccui", name: "open_panel", arguments: JSON.stringify(args) },
          { type: "function_call_output", call_id: callId, output: JSON.stringify(opened) },
        ],
      },
      {
        label: "custom_tool_call with namespace 'ccui' and custom_tool_call_output (delta, streaming)",
        useDelta: true,
        stream: true,
        openArgs: { title: "Static Custom Tool", ui: staticUi },
        makeTurn1Item: (callId, args) => ({
          id: `ctc_${callId}`,
          type: "custom_tool_call",
          call_id: callId,
          namespace: "ccui",
          name: "open_panel",
          input: JSON.stringify(args),
          status: "completed",
        }),
        makeInput: (opened, callId) => [{ type: "custom_tool_call_output", call_id: callId, output: opened.content[0].text }],
      },
      {
        label: "direct mcp_call with server_label 'ccui' (full history, streaming)",
        useDelta: false,
        stream: true,
        openArgs: { title: "Static MCP Call", ui: staticUi },
        makeTurn1Item: (callId, args) => ({
          id: callId,
          type: "mcp_call",
          server_label: "ccui",
          name: "open_panel",
          arguments: JSON.stringify(args),
        }),
        makeInput: (opened, callId, args) => [
          { type: "mcp_call", id: callId, server_label: "ccui", name: "open_panel", arguments: JSON.stringify(args), output: opened.content[0].text },
        ],
      },
    ];

    endpointMode = "responses";
    for (const [idx, variant] of wireVariants.entries()) {
      const callId = `call_static_${idx}`;
      const sessionId = `sess_static_${idx}`;
      const prevId = `resp_open_t1_${idx}`;
      const turn1Item = variant.makeTurn1Item(callId, variant.openArgs);

      // Step 1: Turn 1 (observed even while panels.size === 0!)
      if (variant.stream) {
        responsesQueue.push(sseResponse([
          { type: "response.output_item.done", output_index: 0, item: turn1Item },
          { type: "response.completed", response: { id: prevId, status: "completed", output: [turn1Item] } },
        ]));
      } else {
        responsesQueue.push(jsonResponse({ id: prevId, status: "completed", output: [turn1Item] }));
      }
      const t1 = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: variant.stream,
        input: `Turn 1 ${variant.label}`,
      }, { originator: "codex_desktop", session_id: sessionId });
      assert.equal(t1.status, 200, `${variant.label}: Turn 1`);

      // Step 2: Host executes MCP open_panel with Turn 1's arguments
      const opened = await call("open_panel", variant.openArgs);
      const job = opened.structuredContent.job;
      assert.equal((await call("read_updates", { job, since: 0 })).structuredContent.status, "live", `${variant.label} stays live before Turn 2`);

      // Step 3: Start readWait BEFORE Turn 2 prose finishes to verify immediate wakeup
      const waitStarted = Date.now();
      const waitPromise = call("read_updates", { job, since: 0, waitMs: 5000 });
      await settle();

      const prose = `Here is your interactive ${variant.label} panel above.`;
      const msgItem = { id: `msg_s_${idx}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: prose }] };
      if (variant.stream) {
        responsesQueue.push(sseResponse([
          { type: "response.output_text.delta", item_id: msgItem.id, output_index: 0, content_index: 0, delta: prose },
          { type: "response.output_text.done", item_id: msgItem.id, output_index: 0, content_index: 0, text: prose },
          { type: "response.completed", response: { id: `resp_open_t2_${idx}`, status: "completed", output: [msgItem] } },
        ]));
      } else {
        responsesQueue.push(jsonResponse({ id: `resp_open_t2_${idx}`, status: "completed", output: [msgItem] }));
      }

      const t2 = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: variant.stream,
        ...(variant.useDelta ? { previous_response_id: prevId } : {}),
        input: variant.makeInput(opened, callId, variant.openArgs),
      }, { originator: "codex_desktop", session_id: sessionId });
      assert.equal(t2.status, 200, variant.label);
      assert.match(t2.text, new RegExp(prose.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

      const woken = await waitPromise;
      assert.ok(Date.now() - waitStarted < 2000, `${variant.label}: readWait must wake immediately`);
      assert.equal(woken.structuredContent.status, "complete", variant.label);
    }

    // 1b. Server-executed mcp_call where open_panel ran BEFORE Turn 1 completed with output inline
    {
      const args = { title: "Server Executed MCP Call", ui: staticUi };
      const opened = await call("open_panel", args);
      const job = opened.structuredContent.job;
      const mcpItem = { id: "mcp_srv_1", type: "mcp_call", server_label: "ccui", name: "open_panel", arguments: JSON.stringify(args), output: opened.content[0].text };
      responsesQueue.push(sseResponse([
        { type: "response.output_item.done", output_index: 0, item: mcpItem },
        { type: "response.completed", response: { id: "resp_mcp_srv_1", status: "completed", output: [mcpItem] } },
      ]));
      const t1 = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        input: "Run server mcp_call",
      }, { originator: "codex_desktop", session_id: "sess_mcp_srv" });
      assert.equal(t1.status, 200);

      const msg = { id: "msg_mcp_srv_2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done." }] };
      responsesQueue.push(sseResponse([
        { type: "response.output_text.delta", item_id: msg.id, output_index: 0, content_index: 0, delta: "Done." },
        { type: "response.completed", response: { id: "resp_mcp_srv_2", status: "completed", output: [msg] } },
      ]));
      const t2 = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        input: [mcpItem],
      }, { originator: "codex_desktop", session_id: "sess_mcp_srv" });
      assert.equal(t2.status, 200);
      assert.equal((await call("read_updates", { job, since: 0 })).structuredContent.status, "complete");
    }

    // 2. Chat Completions fallback — streaming AND non-streaming (full Turn 1 -> open_panel -> Turn 2)
    endpointMode = "chat";
    for (const stream of [true, false]) {
      const openArgs = { title: `Chat static stream=${stream}`, ui: staticUi, state: { price: 4 } };
      const callId = `call_chat_static_${stream}`;
      const sessionId = `sess_chat_static_${stream}`;

      // Turn 1 on Chat Completions fallback
      if (stream) {
        chatQueue.push(chatStreamResponse(`chatcmpl_t1_${stream}`, {
          toolCall: { id: callId, name: "mcp__ccui__open_panel", arguments: JSON.stringify(openArgs) },
        }));
      } else {
        chatQueue.push(jsonResponse({
          id: `chatcmpl_t1_${stream}`,
          model: "gpt-4o",
          choices: [{
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: callId, type: "function", function: { name: "mcp__ccui__open_panel", arguments: JSON.stringify(openArgs) } }],
            },
          }],
        }));
      }
      const t1 = await invoke(handler, "/v1/responses", {
        model: "gpt-4o",
        stream,
        input: "Open static panel",
      }, { originator: "codex_desktop", session_id: sessionId });
      assert.equal(t1.status, 200, `chat Turn 1 stream=${stream}`);

      const opened = await call("open_panel", openArgs);
      const job = opened.structuredContent.job;
      const waitStarted = Date.now();
      const waitPromise = call("read_updates", { job, since: 0, waitMs: 5000 });
      await settle();

      const prose = `Chat fallback static reply stream=${stream}.`;
      if (stream) {
        chatQueue.push(chatStreamResponse(`chatcmpl_static_${stream}`, { content: prose }));
      } else {
        chatQueue.push(jsonResponse({
          id: `chatcmpl_static_${stream}`,
          model: "gpt-4o",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: prose } }],
        }));
      }

      const reply = await invoke(handler, "/v1/responses", {
        model: "gpt-4o",
        stream,
        input: [
          { type: "message", role: "user", content: "Open static panel" },
          { type: "function_call", call_id: callId, name: "mcp__ccui__open_panel", arguments: JSON.stringify(openArgs) },
          { type: "function_call_output", call_id: callId, output: opened.content[0].text },
        ],
      }, { originator: "codex_desktop", session_id: sessionId });
      assert.equal(reply.status, 200);
      assert.match(reply.text, new RegExp(prose.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

      const woken = await waitPromise;
      assert.ok(Date.now() - waitStarted < 2000, `chat stream=${stream}: readWait must wake immediately`);
      assert.equal(woken.structuredContent.status, "complete", `chat stream=${stream}`);
    }

    assert.equal(responsesQueue.length, 0);
    assert.equal(chatQueue.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("multi-turn zero-fence continuation keeps panel live across intermediate tool calls and completes on final prose", async () => {
  clearResponseHistoryForTests();
  const turns = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => turns.shift(),
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });

  try {
    const openArgs = { title: "Multi-turn Zero Fence", ui: staticUi, state: { price: 8 } };

    // Turn 1: model calls mcp__ccui__open_panel
    const openCall = {
      id: "fc_mt_open",
      type: "function_call",
      call_id: "call_mt_open",
      name: "mcp__ccui__open_panel",
      arguments: JSON.stringify(openArgs),
      status: "completed",
    };
    turns.push(sseResponse([
      { type: "response.output_item.done", output_index: 0, item: openCall },
      { type: "response.completed", response: { id: "resp_mt_1", status: "completed", output: [openCall] } },
    ]));
    const r1 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Analyze with panel",
    }, { originator: "codex_desktop", session_id: "sess_mt_zero" });
    assert.equal(r1.status, 200);

    // Client runs open_panel
    const opened = await call("open_panel", openArgs);
    const job = opened.structuredContent.job;
    assert.equal((await call("read_updates", { job, since: 0 })).structuredContent.status, "live");

    // Turn 2: client sends open_panel output; model emits NO fence and calls an intermediate tool (lookup)
    const lookupCall = { id: "fc_mt_lookup", type: "function_call", call_id: "call_mt_lookup", name: "lookup", arguments: "{}", status: "completed" };
    turns.push(sseResponse([
      { type: "response.output_item.done", output_index: 0, item: lookupCall },
      { type: "response.completed", response: { id: "resp_mt_2", status: "completed", output: [lookupCall] } },
    ]));
    const r2 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_mt_1",
      input: [{ type: "function_call_output", call_id: "call_mt_open", output: opened.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_mt_zero" });
    assert.equal(r2.status, 200);
    assert.equal((await call("read_updates", { job, since: 0 })).structuredContent.status, "live", "must remain live across intermediate tool call");

    // Unrelated session finishes in between -> must NOT touch sess_mt_zero's live panel
    const otherMsg = { id: "msg_mt_other", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Other done." }] };
    turns.push(sseResponse([
      { type: "response.output_text.delta", item_id: otherMsg.id, output_index: 0, content_index: 0, delta: "Other done." },
      { type: "response.completed", response: { id: "resp_mt_other", status: "completed", output: [otherMsg] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Unrelated question",
    }, { originator: "codex_desktop", session_id: "sess_mt_other" });
    assert.equal((await call("read_updates", { job, since: 0 })).structuredContent.status, "live");

    // Turn 3: client answers lookup tool; model emits plain prose (NO fence) -> completes panel & wakes readWait
    const waitStarted = Date.now();
    const waitPromise = call("read_updates", { job, since: 0, waitMs: 5000 });
    await settle();

    const finalMsg = { id: "msg_mt_3", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "All verified." }] };
    turns.push(sseResponse([
      { type: "response.output_text.delta", item_id: finalMsg.id, output_index: 0, content_index: 0, delta: "All verified." },
      { type: "response.completed", response: { id: "resp_mt_3", status: "completed", output: [finalMsg] } },
    ]));
    const r3 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_mt_2",
      input: [{ type: "function_call_output", call_id: "call_mt_lookup", output: '{"verified":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_mt_zero" });
    assert.equal(r3.status, 200);
    const woken = await waitPromise;
    assert.ok(Date.now() - waitStarted < 2000, "readWait must wake immediately on Turn 3 completion");
    assert.equal(woken.structuredContent.status, "complete");
    assert.equal(turns.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("auto-claimed static panel handles pre-output retry (finish('retry')) cleanly and transitions to interrupted on failures", async () => {
  clearResponseHistoryForTests();
  const script = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => {
      const next = script.shift();
      return typeof next === "function" ? next() : next;
    },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });

  try {
    // 1. Pre-output encrypted retry succeeds -> auto-claimed panel stays live through finish("retry"), re-claims on retry, and completes cleanly
    const retryArgs = { title: "Retry Static", ui: staticUi, state: { price: 9 } };
    const t1Reason = { type: "reasoning", encrypted_content: "stale_enc_static", summary: [] };
    const t1Call = {
      id: "fc_rs_1",
      type: "function_call",
      call_id: "call_rs_1",
      name: "mcp__ccui__open_panel",
      arguments: JSON.stringify(retryArgs),
      status: "completed",
    };
    script.push(sseResponse([
      { type: "response.completed", response: { id: "resp_rs_t1", status: "completed", output: [t1Reason, t1Call] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Open retry static",
    }, { originator: "codex_desktop", session_id: "sess_retry_static" });

    const retryOpened = await call("open_panel", retryArgs);
    const retryJob = retryOpened.structuredContent.job;
    assert.equal((await call("read_updates", { job: retryJob, since: 0 })).structuredContent.status, "live");

    // Attempt 1 fails pre-output (triggers finish("retry")); Attempt 2 succeeds with plain prose
    const recoveredMsg = { id: "msg_rs_2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Recovered prose." }] };
    script.push(sseResponse([
      { type: "response.created", response: { id: "resp_rs_fail", status: "in_progress", output: [] } },
      {
        type: "response.failed",
        response: {
          id: "resp_rs_fail",
          status: "failed",
          output: [],
          error: { message: "Encrypted function output content could not be decrypted or decoded." },
        },
      },
    ]));
    script.push(sseResponse([
      { type: "response.output_text.delta", item_id: recoveredMsg.id, output_index: 0, content_index: 0, delta: "Recovered prose." },
      { type: "response.completed", response: { id: "resp_rs_ok", status: "completed", output: [recoveredMsg] } },
    ]));
    const retryReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_rs_t1",
      input: [{ type: "function_call_output", call_id: "call_rs_1", output: retryOpened.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_retry_static" });
    assert.equal(retryReply.status, 200);
    assert.match(retryReply.text, /Recovered prose\./);
    assert.equal((await call("read_updates", { job: retryJob, since: 0 })).structuredContent.status, "complete");

    // 2. HTTP 503 pre-open failure transitions auto-claimed static panel cleanly to "interrupted" and wakes readWait
    const fail503Args = { title: "Fail 503 Static", ui: staticUi };
    const call503Item = { id: "fc_503", type: "function_call", call_id: "call_503", name: "mcp__ccui__open_panel", arguments: JSON.stringify(fail503Args), status: "completed" };
    script.push(sseResponse([
      { type: "response.completed", response: { id: "resp_503_t1", status: "completed", output: [call503Item] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Open 503 panel",
    }, { originator: "codex_desktop", session_id: "sess_503_static" });
    const fail503Opened = await call("open_panel", fail503Args);
    const fail503Job = fail503Opened.structuredContent.job;
    const wait503Start = Date.now();
    const wait503 = call("read_updates", { job: fail503Job, since: 0, waitMs: 5000 });
    await settle();

    script.push(() => jsonResponse({ error: { message: "transient 503" } }, 503));
    const reply503 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_503_t1",
      input: [{ type: "function_call_output", call_id: "call_503", output: fail503Opened.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_503_static" });
    assert.equal(reply503.status, 503);
    const woken503 = await wait503;
    assert.ok(Date.now() - wait503Start < 2000);
    assert.equal(woken503.structuredContent.status, "interrupted");

    // 3. Stream response.failed transitions auto-claimed static panel cleanly to "interrupted"
    const streamFailArgs = { title: "Stream Fail Static", jsx: staticJsx };
    const callSfItem = { id: "fc_sf", type: "function_call", call_id: "call_sf", name: "ccui.open_panel", arguments: JSON.stringify(streamFailArgs), status: "completed" };
    script.push(sseResponse([
      { type: "response.completed", response: { id: "resp_sf_t1", status: "completed", output: [callSfItem] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Open stream-fail panel",
    }, { originator: "codex_desktop", session_id: "sess_sf_static" });
    const streamFailOpened = await call("open_panel", streamFailArgs);
    const streamFailJob = streamFailOpened.structuredContent.job;

    script.push(sseResponse([
      { type: "response.created", response: { id: "resp_sf_2", status: "in_progress", output: [] } },
      { type: "response.failed", response: { id: "resp_sf_2", status: "failed", output: [], error: { message: "upstream failed" } } },
    ]));
    const sfReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_sf_t1",
      input: [{ type: "function_call_output", call_id: "call_sf", output: streamFailOpened.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_sf_static" });
    assert.equal(sfReply.status, 200);
    assert.equal((await call("read_updates", { job: streamFailJob, since: 0 })).structuredContent.status, "interrupted");

    assert.equal(script.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("parallel open_panel calls handle distinct args, same-session identical args (including out-of-order execution), and cross-session identical-args disambiguation cleanly", async () => {
  clearResponseHistoryForTests();
  const turns = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => turns.shift(),
  });
  const call = (name, args, headers) => mcp(handler, "tools/call", { name, arguments: args }, headers);

  try {
    // 1. Distinct-args parallel calls in one session
    const args1 = { title: "Panel 1 Live" };
    const args2 = { title: "Panel 2 Static", ui: staticUi, state: { price: 15 } };
    const args3 = { title: "Panel 3 Pre-Complete", jsx: staticJsx, complete: true };
    const fc1 = { id: "fc_p1", type: "function_call", call_id: "c_p1", name: "mcp__ccui__open_panel", arguments: JSON.stringify(args1), status: "completed" };
    const fc2 = { id: "fc_p2", type: "function_call", call_id: "c_p2", name: "mcp__ccui__open_panel", arguments: JSON.stringify(args2), status: "completed" };
    const fc3 = { id: "fc_p3", type: "function_call", call_id: "c_p3", name: "mcp__ccui__open_panel", arguments: JSON.stringify(args3), status: "completed" };
    turns.push(sseResponse([
      { type: "response.completed", response: { id: "resp_par_1", status: "completed", output: [fc1, fc2, fc3] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Open three parallel panels",
    }, { originator: "codex_desktop", session_id: "sess_parallel" });

    const openedLive = await call("open_panel", args1);
    const openedStatic = await call("open_panel", args2);
    const openedAlreadyDone = await call("open_panel", args3);

    const job1 = openedLive.structuredContent.job;
    const job2 = openedStatic.structuredContent.job;
    const job3 = openedAlreadyDone.structuredContent.job;

    assert.equal((await call("read_updates", { job: job1, since: 0 })).structuredContent.status, "live");
    assert.equal((await call("read_updates", { job: job2, since: 0 })).structuredContent.status, "live");
    assert.equal((await call("read_updates", { job: job3, since: 0 })).structuredContent.status, "complete");

    const raw = `Updated first panel.\n\`\`\`ccui ${job1}\n{"key":"score","label":"Score","value":99}\n\`\`\`\nSecond panel is ready above.`;
    const msg = { id: "msg_par", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: raw }] };
    turns.push(sseResponse([
      { type: "response.output_text.delta", item_id: msg.id, output_index: 0, content_index: 0, delta: raw },
      { type: "response.output_text.done", item_id: msg.id, output_index: 0, content_index: 0, text: raw },
      { type: "response.completed", response: { id: "resp_par_2", status: "completed", output: [msg] } },
    ]));

    const reply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_par_1",
      input: [
        { type: "function_call_output", call_id: "c_p1", output: openedLive.content[0].text },
        { type: "function_call_output", call_id: "c_p2", output: openedStatic.content[0].text },
        { type: "function_call_output", call_id: "c_p3", output: openedAlreadyDone.content[0].text },
      ],
    }, { originator: "codex_desktop", session_id: "sess_parallel" });

    assert.equal(reply.status, 200);
    assert.doesNotMatch(reply.text, /ccui |Score/);
    assert.deepEqual((await call("read_updates", { job: job1, since: 0 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 1, key: "score", label: "Score", value: 99 }],
    });
    const read2 = (await call("read_updates", { job: job2, since: 0 })).structuredContent;
    assert.equal(read2.status, "complete");
    assert.deepEqual(read2.state, { qty: 3, price: 15 });
    const read3 = (await call("read_updates", { job: job3, since: 0 })).structuredContent;
    assert.equal(read3.status, "complete");

    // 2. Identical-args parallel calls in the SAME session (even when MCP results return out of order!)
    const dupArgs = { title: "Same Args Parallel", ui: staticUi, state: { price: 20 } };
    const dupFc1 = { id: "fc_dup_1", type: "function_call", call_id: "c_dup_1", name: "mcp__ccui__open_panel", arguments: JSON.stringify(dupArgs), status: "completed" };
    const dupFc2 = { id: "fc_dup_2", type: "function_call", call_id: "c_dup_2", name: "mcp__ccui__open_panel", arguments: JSON.stringify(dupArgs), status: "completed" };
    turns.push(sseResponse([
      { type: "response.completed", response: { id: "resp_dup_1", status: "completed", output: [dupFc1, dupFc2] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Open two identical panels",
    }, { originator: "codex_desktop", session_id: "sess_dup_same" });

    const dupOpened1 = await call("open_panel", dupArgs);
    const dupOpened2 = await call("open_panel", dupArgs);
    const dupJob1 = dupOpened1.structuredContent.job;
    const dupJob2 = dupOpened2.structuredContent.job;

    // Cross-session fence attempt BEFORE Turn 2 must STILL fail closed because both matched the same session!
    const rogueMsg = { id: "msg_dup_rogue", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: `\`\`\`ccui ${dupJob1}\n{"state":{"qty":9}}\n\`\`\`` }] };
    turns.push(sseResponse([
      { type: "response.output_text.delta", item_id: rogueMsg.id, output_index: 0, content_index: 0, delta: rogueMsg.content[0].text },
      { type: "response.completed", response: { id: "resp_dup_rogue", status: "completed", output: [rogueMsg] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Try to hijack same-session duplicate",
    }, { originator: "codex_desktop", session_id: "sess_dup_other" });
    assert.equal((await call("read_updates", { job: dupJob1, since: 0 })).structuredContent.status, "live");
    assert.equal((await call("read_updates", { job: dupJob1, since: 0 })).structuredContent.state.qty, 3);

    // Same session Turn 2 returns c_dup_2 -> dupJob1 and c_dup_1 -> dupJob2 (reversed order!)
    const dupMsg = { id: "msg_dup_ok", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Both identical panels ready." }] };
    turns.push(sseResponse([
      { type: "response.output_text.delta", item_id: dupMsg.id, output_index: 0, content_index: 0, delta: "Both identical panels ready." },
      { type: "response.completed", response: { id: "resp_dup_2", status: "completed", output: [dupMsg] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_dup_1",
      input: [
        { type: "function_call_output", call_id: "c_dup_2", output: dupOpened1.content[0].text },
        { type: "function_call_output", call_id: "c_dup_1", output: dupOpened2.content[0].text },
      ],
    }, { originator: "codex_desktop", session_id: "sess_dup_same" });
    assert.equal((await call("read_updates", { job: dupJob1, since: 0 })).structuredContent.status, "complete");
    assert.equal((await call("read_updates", { job: dupJob2, since: 0 })).structuredContent.status, "complete");

    // 3. Concurrent identical-args tie across TWO DIFFERENT sessions (Session A & Session B)
    const tieArgs = { title: "Cross-Session Tie", ui: staticUi, state: { price: 33 } };
    const tieFcA = { id: "fc_tie_a", type: "function_call", call_id: "c_tie_a", name: "mcp__ccui__open_panel", arguments: JSON.stringify(tieArgs), status: "completed" };
    const tieFcB = { id: "fc_tie_b", type: "function_call", call_id: "c_tie_b", name: "mcp__ccui__open_panel", arguments: JSON.stringify(tieArgs), status: "completed" };
    turns.push(sseResponse([{ type: "response.completed", response: { id: "resp_tie_a1", status: "completed", output: [tieFcA] } }]));
    turns.push(sseResponse([{ type: "response.completed", response: { id: "resp_tie_b1", status: "completed", output: [tieFcB] } }]));
    await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Tie A" }, { originator: "codex_desktop", session_id: "sess_tie_a" });
    await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Tie B" }, { originator: "codex_desktop", session_id: "sess_tie_b" });

    // Both call MCP open_panel without session headers (ambiguous tie!)
    const tieOpenA = await call("open_panel", tieArgs);
    const tieOpenB = await call("open_panel", tieArgs);
    const tieJobA = tieOpenA.structuredContent.job;
    const tieJobB = tieOpenB.structuredContent.job;

    // Third-party Session C cannot auto-complete OR fence-patch either tied panel!
    const tieCMsg = { id: "msg_tie_c", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: `\`\`\`ccui ${tieJobA}\n{"state":{"qty":9}}\n\`\`\`` }] };
    turns.push(sseResponse([
      { type: "response.output_text.delta", item_id: tieCMsg.id, output_index: 0, content_index: 0, delta: tieCMsg.content[0].text },
      { type: "response.completed", response: { id: "resp_tie_c", status: "completed", output: [tieCMsg] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "c_tie_a", output: tieOpenA.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_tie_c" });
    assert.equal((await call("read_updates", { job: tieJobA, since: 0 })).structuredContent.status, "live");
    assert.equal((await call("read_updates", { job: tieJobA, since: 0 })).structuredContent.state.qty, 3);

    // Session A completes tieJobA with c_tie_a; tieJobB remains live
    const tieAMsg = { id: "msg_tie_a2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Tie A done." }] };
    turns.push(sseResponse([{ type: "response.completed", response: { id: "resp_tie_a2", status: "completed", output: [tieAMsg] } }]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_tie_a1",
      input: [{ type: "function_call_output", call_id: "c_tie_a", output: tieOpenA.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_tie_a" });
    assert.equal((await call("read_updates", { job: tieJobA, since: 0 })).structuredContent.status, "complete");
    assert.equal((await call("read_updates", { job: tieJobB, since: 0 })).structuredContent.status, "live");

    // Session B completes tieJobB with c_tie_b
    const tieBMsg = { id: "msg_tie_b2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Tie B done." }] };
    turns.push(sseResponse([{ type: "response.completed", response: { id: "resp_tie_b2", status: "completed", output: [tieBMsg] } }]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_tie_b1",
      input: [{ type: "function_call_output", call_id: "c_tie_b", output: tieOpenB.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_tie_b" });
    assert.equal((await call("read_updates", { job: tieJobB, since: 0 })).structuredContent.status, "complete");

    // 4. Optional session header on /mcp/ccui breaks cross-session tie immediately at open_panel time
    const hdrArgs = { title: "Header Tie Break", ui: staticUi };
    turns.push(sseResponse([{ type: "response.completed", response: { id: "resp_hdr_a1", status: "completed", output: [{ id: "fc_hdr_a", type: "function_call", call_id: "c_hdr_a", name: "mcp__ccui__open_panel", arguments: JSON.stringify(hdrArgs), status: "completed" }] } }]));
    turns.push(sseResponse([{ type: "response.completed", response: { id: "resp_hdr_b1", status: "completed", output: [{ id: "fc_hdr_b", type: "function_call", call_id: "c_hdr_b", name: "mcp__ccui__open_panel", arguments: JSON.stringify(hdrArgs), status: "completed" }] } }]));
    await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Hdr A" }, { originator: "codex_desktop", session_id: "sess_hdr_a" });
    await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Hdr B" }, { originator: "codex_desktop", session_id: "sess_hdr_b" });

    const hdrOpenA = await call("open_panel", hdrArgs, { session_id: "sess_hdr_a" });
    const hdrJobA = hdrOpenA.structuredContent.job;
    // Session B CANNOT claim hdrJobA even with its own valid c_hdr_b because session_id header already locked hdrJobA to sess_hdr_a!
    const hdrBMsg = { id: "msg_hdr_b2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hijack attempt." }] };
    turns.push(sseResponse([{ type: "response.completed", response: { id: "resp_hdr_b2", status: "completed", output: [hdrBMsg] } }]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_hdr_b1",
      input: [{ type: "function_call_output", call_id: "c_hdr_b", output: hdrOpenA.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_hdr_b" });
    assert.equal((await call("read_updates", { job: hdrJobA, since: 0 })).structuredContent.status, "live", "session header on /mcp/ccui must lock panel to opening session");

    const hdrAMsg = { id: "msg_hdr_a2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hdr A done." }] };
    turns.push(sseResponse([{ type: "response.completed", response: { id: "resp_hdr_a2", status: "completed", output: [hdrAMsg] } }]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_hdr_a1",
      input: [{ type: "function_call_output", call_id: "c_hdr_a", output: hdrOpenA.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_hdr_a" });
    assert.equal((await call("read_updates", { job: hdrJobA, since: 0 })).structuredContent.status, "complete");

    assert.equal(turns.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("out-of-order MCP open_panel and terminal stream events across sessions (identical args, no MCP session header) confirm ownership at call/result boundary and preserve isolation", async () => {
  clearResponseHistoryForTests();
  const turns = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => turns.shift(),
  });
  const call = (name, args, headers) => mcp(handler, "tools/call", { name, arguments: args }, headers);

  const pushOpenTurn = (respId, callId, args) => {
    const fc = {
      id: `fc_${callId}`,
      type: "function_call",
      call_id: callId,
      name: "mcp__ccui__open_panel",
      arguments: JSON.stringify(args),
      status: "completed",
    };
    turns.push(sseResponse([
      { type: "response.output_item.done", output_index: 0, item: fc },
      { type: "response.completed", response: { id: respId, status: "completed", output: [fc] } },
    ]));
  };

  const pushTextTurn = (respId, text) => {
    const msg = {
      id: `msg_${respId}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text }],
    };
    turns.push(sseResponse([
      { type: "response.output_text.delta", item_id: msg.id, output_index: 0, content_index: 0, delta: text },
      { type: "response.output_text.done", item_id: msg.id, output_index: 0, content_index: 0, text },
      { type: "response.completed", response: { id: respId, status: "completed", output: [msg] } },
    ]));
  };

  try {
    // 1. Reviewer's exact interleaving (identical args, NO MCP session header), BOTH completion orders:
    //    observeResponse(B) -> open(A, no header) -> observeResponse(A) -> open(B, no header)
    for (const firstCompleter of ["A", "B"]) {
      const tag = `ooo_live_${firstCompleter}`;
      const sharedArgs = { title: `Out-of-Order Shared ${firstCompleter}`, ui: staticUi, state: { price: 42 } };
      const callA = `c_${tag}_a`;
      const callB = `c_${tag}_b`;
      const respA1 = `resp_${tag}_a1`;
      const respB1 = `resp_${tag}_b1`;
      const sessA = `sess_${tag}_a`;
      const sessB = `sess_${tag}_b`;
      const sessC = `sess_${tag}_c`;

      // Step 1: Session B's terminal response.completed is observed first
      pushOpenTurn(respB1, callB, sharedArgs);
      await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: `${tag} B1` }, { originator: "codex_desktop", session_id: sessB });

      // Step 2: Session A's MCP open_panel arrives next (no session header!)
      const openedA = await call("open_panel", sharedArgs);
      const jobA = openedA.structuredContent.job;

      // Step 3: Session A's terminal response.completed is observed afterward
      pushOpenTurn(respA1, callA, sharedArgs);
      await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: `${tag} A1` }, { originator: "codex_desktop", session_id: sessA });

      // Step 4: Session B's MCP open_panel arrives last (no session header!)
      const openedB = await call("open_panel", sharedArgs);
      const jobB = openedB.structuredContent.job;

      assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live");
      assert.equal((await call("read_updates", { job: jobB, since: 0 })).structuredContent.status, "live");

      // Unrelated Session C (never called open_panel) cannot auto-complete OR direct-fence jobA before A/B complete
      pushTextTurn(`resp_${tag}_c_hijack`, `Hijack.\n\`\`\`ccui ${jobA}\n{"state":{"qty":9}}\n\`\`\`\nDone.`);
      await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        input: [{ type: "function_call_output", call_id: callA, output: openedA.content[0].text }],
      }, { originator: "codex_desktop", session_id: sessC });
      const readAAfterC = (await call("read_updates", { job: jobA, since: 0 })).structuredContent;
      assert.equal(readAAfterC.status, "live", `${tag}: Session C must not auto-complete or hijack jobA`);
      assert.deepEqual(readAAfterC.state, { qty: 3, price: 42 });

      // Session B using Session A's callA with jobA must fail closed (callScopeAuthorized(callA) is false for B)
      pushTextTurn(`resp_${tag}_b_wrong_call`, "Wrong call attempt.");
      await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        previous_response_id: respB1,
        input: [{ type: "function_call_output", call_id: callA, output: openedA.content[0].text }],
      }, { originator: "codex_desktop", session_id: sessB });
      assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live", `${tag}: Session B must not claim jobA using callA`);

      if (firstCompleter === "A") {
        // Session A completes jobA with (callA, jobA); jobB stays live
        pushTextTurn(`resp_${tag}_a2`, "Session A complete.");
        await invoke(handler, "/v1/responses", {
          model: "gpt-6.2-sol",
          stream: true,
          previous_response_id: respA1,
          input: [{ type: "function_call_output", call_id: callA, output: openedA.content[0].text }],
        }, { originator: "codex_desktop", session_id: sessA });
        assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "complete", `${tag}: jobA must complete`);
        assert.equal((await call("read_updates", { job: jobB, since: 0 })).structuredContent.status, "live", `${tag}: jobB must stay live`);

        // Session A cannot reuse already-claimed callA (or direct fence) to close or patch Session B's jobB
        pushTextTurn(`resp_${tag}_a_reuse`, `Reuse attempt.\n\`\`\`ccui ${jobB}\n{"state":{"qty":8}}\n\`\`\`\nEnd.`);
        await invoke(handler, "/v1/responses", {
          model: "gpt-6.2-sol",
          stream: true,
          previous_response_id: respA1,
          input: [{ type: "function_call_output", call_id: callA, output: openedB.content[0].text }],
        }, { originator: "codex_desktop", session_id: sessA });
        const readBAfterAReuse = (await call("read_updates", { job: jobB, since: 0 })).structuredContent;
        assert.equal(readBAfterAReuse.status, "live", `${tag}: already-claimed callA must not claim jobB`);
        assert.deepEqual(readBAfterAReuse.state, { qty: 3, price: 42 });

        // Session B completes jobB with (callB, jobB)
        pushTextTurn(`resp_${tag}_b2`, "Session B complete.");
        await invoke(handler, "/v1/responses", {
          model: "gpt-6.2-sol",
          stream: true,
          previous_response_id: respB1,
          input: [{ type: "function_call_output", call_id: callB, output: openedB.content[0].text }],
        }, { originator: "codex_desktop", session_id: sessB });
        assert.equal((await call("read_updates", { job: jobB, since: 0 })).structuredContent.status, "complete", `${tag}: jobB must complete`);
      } else {
        // Session B completes jobB first with (callB, jobB); jobA stays live
        pushTextTurn(`resp_${tag}_b2`, "Session B complete first.");
        await invoke(handler, "/v1/responses", {
          model: "gpt-6.2-sol",
          stream: true,
          previous_response_id: respB1,
          input: [{ type: "function_call_output", call_id: callB, output: openedB.content[0].text }],
        }, { originator: "codex_desktop", session_id: sessB });
        assert.equal((await call("read_updates", { job: jobB, since: 0 })).structuredContent.status, "complete", `${tag}: jobB must complete`);
        assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live", `${tag}: jobA must stay live`);

        // Session B cannot reuse already-claimed callB (or direct fence) to close or patch Session A's jobA
        pushTextTurn(`resp_${tag}_b_reuse`, `Reuse attempt.\n\`\`\`ccui ${jobA}\n{"state":{"qty":8}}\n\`\`\`\nEnd.`);
        await invoke(handler, "/v1/responses", {
          model: "gpt-6.2-sol",
          stream: true,
          previous_response_id: respB1,
          input: [{ type: "function_call_output", call_id: callB, output: openedA.content[0].text }],
        }, { originator: "codex_desktop", session_id: sessB });
        const readAAfterBReuse = (await call("read_updates", { job: jobA, since: 0 })).structuredContent;
        assert.equal(readAAfterBReuse.status, "live", `${tag}: already-claimed callB must not claim jobA`);
        assert.deepEqual(readAAfterBReuse.state, { qty: 3, price: 42 });

        // Session A completes jobA with (callA, jobA)
        pushTextTurn(`resp_${tag}_a2`, "Session A complete second.");
        await invoke(handler, "/v1/responses", {
          model: "gpt-6.2-sol",
          stream: true,
          previous_response_id: respA1,
          input: [{ type: "function_call_output", call_id: callA, output: openedA.content[0].text }],
        }, { originator: "codex_desktop", session_id: sessA });
        assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "complete", `${tag}: jobA must complete`);
      }
    }

    // 2. Same out-of-order interleaving for complete: true panels (identical args, NO MCP session header), BOTH completion orders
    for (const firstCompleter of ["A", "B"]) {
      const tag = `ooo_complete_${firstCompleter}`;
      const sharedCompleteArgs = { title: `Out-of-Order Complete ${firstCompleter}`, ui: staticUi, state: { price: 55 }, complete: true };
      const callA = `c_${tag}_a`;
      const callB = `c_${tag}_b`;
      const respA1 = `resp_${tag}_a1`;
      const respB1 = `resp_${tag}_b1`;
      const sessA = `sess_${tag}_a`;
      const sessB = `sess_${tag}_b`;
      const sessC = `sess_${tag}_c`;

      pushOpenTurn(respB1, callB, sharedCompleteArgs);
      await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: `${tag} B1` }, { originator: "codex_desktop", session_id: sessB });

      const openedA = await call("open_panel", sharedCompleteArgs);
      const jobA = openedA.structuredContent.job;

      pushOpenTurn(respA1, callA, sharedCompleteArgs);
      await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: `${tag} A1` }, { originator: "codex_desktop", session_id: sessA });

      const openedB = await call("open_panel", sharedCompleteArgs);
      const jobB = openedB.structuredContent.job;

      // Forged single-turn replay from unrelated Session C MUST NOT steal panel_A.scope while unclaimed open calls exist
      const forgedFence = `Intro.\n\`\`\`ccui ${jobA}\n{"state":{"qty":9}}\n\`\`\`\nOutro.`;
      pushTextTurn(`resp_${tag}_c_forged`, forgedFence);
      const forgedReply = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        input: [
          { type: "function_call", call_id: `forged_${tag}`, name: "mcp__ccui__open_panel", arguments: JSON.stringify(sharedCompleteArgs) },
          { type: "function_call_output", call_id: `forged_${tag}`, output: openedA.content[0].text },
        ],
      }, { originator: "codex_desktop", session_id: sessC });
      assert.equal(forgedReply.status, 200);
      assert.equal(
        parseSseEvents(forgedReply.text).find(e => e.type === "response.output_text.done").text,
        forgedFence,
        `${tag}: forged single-turn replay must not steal scope of observed complete panel`,
      );

      // Session B using Session A's callA MUST NOT bind or suppress jobA
      pushTextTurn(`resp_${tag}_b_wrong`, forgedFence);
      const wrongReply = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        previous_response_id: respB1,
        input: [{ type: "function_call_output", call_id: callA, output: openedA.content[0].text }],
      }, { originator: "codex_desktop", session_id: sessB });
      assert.equal(
        parseSseEvents(wrongReply.text).find(e => e.type === "response.output_text.done").text,
        forgedFence,
        `${tag}: Session B using callA must not bind complete jobA`,
      );

      const runCompleteTurn = async (who, resp1, callId, opened, job, sessionId) => {
        const before = (await call("read_updates", { job, since: 0 })).structuredContent;
        const proseBefore = `Ready ${who} (${tag}).\n`;
        const proseAfter = `Done ${who} (${tag}).`;
        const raw = `${proseBefore}\`\`\`ccui ${job}\n{"state":{"qty":10,"price":999}}\n\`\`\`\n${proseAfter}`;
        pushTextTurn(`resp_${tag}_${who}2`, raw);
        const reply = await invoke(handler, "/v1/responses", {
          model: "gpt-6.2-sol",
          stream: true,
          previous_response_id: resp1,
          input: [{ type: "function_call_output", call_id: callId, output: opened.content[0].text }],
        }, { originator: "codex_desktop", session_id: sessionId });
        assert.equal(reply.status, 200);
        const doneText = parseSseEvents(reply.text).find(e => e.type === "response.output_text.done").text;
        assert.equal(doneText, proseBefore + proseAfter, `${tag}: ${who} must suppress redundant fence cleanly`);
        assert.deepEqual((await call("read_updates", { job, since: 0 })).structuredContent, before, `${tag}: ${who} completed panel must stay unmutated`);
      };

      if (firstCompleter === "A") {
        await runCompleteTurn("A", respA1, callA, openedA, jobA, sessA);
        await runCompleteTurn("B", respB1, callB, openedB, jobB, sessB);
      } else {
        await runCompleteTurn("B", respB1, callB, openedB, jobB, sessB);
        await runCompleteTurn("A", respA1, callA, openedA, jobA, sessA);
      }
    }

    // 3. Single-session out-of-order: MCP open_panel arrives BEFORE response.completed (both live and complete: true)
    {
      const singleArgs = { title: "Single Open Before Observe", ui: staticUi, state: { price: 18 } };
      const opened = await call("open_panel", singleArgs);
      const job = opened.structuredContent.job;
      pushOpenTurn("resp_single_ooo_1", "c_single_ooo", singleArgs);
      await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Single OOO live" }, { originator: "codex_desktop", session_id: "sess_single_ooo" });
      assert.equal((await call("read_updates", { job, since: 0 })).structuredContent.status, "live");

      pushTextTurn("resp_single_ooo_2", "Single OOO done.");
      await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        previous_response_id: "resp_single_ooo_1",
        input: [{ type: "function_call_output", call_id: "c_single_ooo", output: opened.content[0].text }],
      }, { originator: "codex_desktop", session_id: "sess_single_ooo" });
      assert.equal((await call("read_updates", { job, since: 0 })).structuredContent.status, "complete");

      const singleCompleteArgs = { title: "Single Complete Open Before Observe", ui: staticUi, state: { price: 19 }, complete: true };
      const openedDone = await call("open_panel", singleCompleteArgs);
      const jobDone = openedDone.structuredContent.job;
      const beforeDone = (await call("read_updates", { job: jobDone, since: 0 })).structuredContent;
      pushOpenTurn("resp_single_ooo_c1", "c_single_ooo_c", singleCompleteArgs);
      await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Single OOO complete" }, { originator: "codex_desktop", session_id: "sess_single_ooo_c" });

      const rawDone = `Static ready.\n\`\`\`ccui ${jobDone}\n{"state":{"qty":9}}\n\`\`\`\nAll set.`;
      pushTextTurn("resp_single_ooo_c2", rawDone);
      const replyDone = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        previous_response_id: "resp_single_ooo_c1",
        input: [{ type: "function_call_output", call_id: "c_single_ooo_c", output: openedDone.content[0].text }],
      }, { originator: "codex_desktop", session_id: "sess_single_ooo_c" });
      assert.equal(parseSseEvents(replyDone.text).find(e => e.type === "response.output_text.done").text, "Static ready.\nAll set.");
      assert.deepEqual((await call("read_updates", { job: jobDone, since: 0 })).structuredContent, beforeDone);
    }

    // 4. Direct createCcuiPanels() unit replay of out-of-order interleaving + direct-fence same-session claim
    {
      for (const order of [["A", "B"], ["B", "A"]]) {
        const unitPanels = createCcuiPanels();
        const sharedArgs = { title: "Unit OOO", ui: staticUi };
        unitPanels.observeResponse(
          { sourceScope: "github:codex", sessionId: "session:b" },
          { id: "resp_ub1", status: "completed", output: [{ type: "function_call", call_id: "c_ub", name: "mcp__ccui__open_panel", arguments: JSON.stringify(sharedArgs) }] },
        );
        const { job: jobA } = unitPanels.open(sharedArgs);
        unitPanels.observeResponse(
          { sourceScope: "github:codex", sessionId: "session:a" },
          { id: "resp_ua1", status: "completed", output: [{ type: "function_call", call_id: "c_ua", name: "mcp__ccui__open_panel", arguments: JSON.stringify(sharedArgs) }] },
        );
        const { job: jobB } = unitPanels.open(sharedArgs);

        const contA = extractCcuiRequestContinuation({
          sourceScope: "github:codex",
          sessionId: "session:a",
          input: [{ type: "function_call_output", call_id: "c_ua", output: JSON.stringify({ job: jobA, title: "Unit OOO" }) }],
        });
        const contB = extractCcuiRequestContinuation({
          sourceScope: "github:codex",
          sessionId: "session:b",
          input: [{ type: "function_call_output", call_id: "c_ub", output: JSON.stringify({ job: jobB, title: "Unit OOO" }) }],
        });

        for (const who of order) {
          const proj = unitPanels.projection(who === "A" ? contA : contB);
          proj.finish("complete");
        }
        assert.equal(unitPanels.read(jobA, 0).status, "complete", `unit order ${order.join("->")}: jobA`);
        assert.equal(unitPanels.read(jobB, 0).status, "complete", `unit order ${order.join("->")}: jobB`);
      }

      // Direct fence without openedPanelOutputs: Session A can claim its own panel while Session B is rejected
      const directPanels = createCcuiPanels();
      const directArgs = { title: "Direct Fence Same Session", ui: staticUi };
      directPanels.observeResponse(
        { sourceScope: "github:codex", sessionId: "session:a" },
        { id: "resp_da1", status: "completed", output: [{ type: "function_call", call_id: "c_da", name: "mcp__ccui__open_panel", arguments: JSON.stringify(directArgs) }] },
      );
      const { job: directJob } = directPanels.open(directArgs);
      const directFence = `\`\`\`ccui ${directJob}\n{"state":{"qty":6}}\n\`\`\`\n`;

      const projB = directPanels.projection(extractCcuiRequestContinuation({
        sourceScope: "github:codex",
        sessionId: "session:b",
        input: [{ type: "message", role: "user", content: "No open output" }],
      }));
      const outB = projB.response({
        id: "resp_db",
        status: "completed",
        output: [{ id: "msg_db", type: "message", role: "assistant", content: [{ type: "output_text", text: directFence }] }],
      }, true);
      assert.equal(outB.output[0].content[0].text, directFence, "Session B direct fence must be rejected");
      projB.finish("complete");
      assert.equal(directPanels.read(directJob, 0).status, "live");
      assert.equal(directPanels.read(directJob, 0).state.qty, 3);

      const projA = directPanels.projection(extractCcuiRequestContinuation({
        sourceScope: "github:codex",
        sessionId: "session:a",
        input: [{ type: "message", role: "user", content: "Same session direct fence" }],
      }));
      const outA = projA.response({
        id: "resp_da2",
        status: "completed",
        output: [{ id: "msg_da2", type: "message", role: "assistant", content: [{ type: "output_text", text: directFence }] }],
      }, true);
      assert.equal(outA.output[0].content[0].text, "", "Session A direct fence must claim its own panel");
      projA.finish("complete");
      assert.equal(directPanels.read(directJob, 0).status, "complete");
      assert.equal(directPanels.read(directJob, 0).state.qty, 6);
    }

    assert.equal(turns.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("strict verified attribution fails closed on unrelated tools (including bare open_panel), absent call attribution, forged Turn 2 calls, mismatched sessions BEFORE first claim, and sessionless previous_response_id mismatches", async () => {
  clearResponseHistoryForTests();
  const turns = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => turns.shift(),
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });

  const pushProseTurn = (id, text = `Prose ${id}`) => {
    const msg = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] };
    turns.push(sseResponse([
      { type: "response.output_text.delta", item_id: msg.id, output_index: 0, content_index: 0, delta: text },
      { type: "response.completed", response: { id: `resp_${id}`, status: "completed", output: [msg] } },
    ]));
  };

  try {
    // --- A. Mismatched sessions BEFORE the first claim ---
    const argsA = { title: "Session A Protected", ui: staticUi, state: { price: 7 } };
    const fcA = { id: "fc_a_open", type: "function_call", call_id: "call_a_open", name: "mcp__ccui__open_panel", arguments: JSON.stringify(argsA), status: "completed" };
    turns.push(sseResponse([
      { type: "response.output_item.done", output_index: 0, item: fcA },
      { type: "response.completed", response: { id: "resp_a_t1", status: "completed", output: [fcA] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Session A Turn 1",
    }, { originator: "codex_desktop", session_id: "sess_a" });

    const openedA = await call("open_panel", argsA);
    const jobA = openedA.structuredContent.job;
    const fencePayload = `\`\`\`ccui ${jobA}\n{"key":"k","label":"K","value":1}\n\`\`\``;
    const descriptorPayload = JSON.stringify({ job: jobA, title: "Session A Protected", ui: staticUi });
    assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live");

    // A1. Session B sends plain prose BEFORE Session A sends Turn 2 -> jobA stays live
    pushProseTurn("preclaim_b1");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Just chatting in session B",
    }, { originator: "codex_desktop", session_id: "sess_b" });
    assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live");

    // A2. Session B replays Session A's EXACT call_id and openedA.content[0].text -> jobA stays live
    pushProseTurn("preclaim_b2");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [
        { type: "function_call", call_id: "call_a_open", name: "mcp__ccui__open_panel", arguments: JSON.stringify(argsA) },
        { type: "function_call_output", call_id: "call_a_open", output: openedA.content[0].text },
      ],
    }, { originator: "codex_desktop", session_id: "sess_b" });
    assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live");

    // A2b. Session B (with NO matching open_panel call at all) emits a direct ```ccui <jobA>``` fence BEFORE Session A's Turn 2 -> jobA stays live & unmutated!
    pushProseTurn("preclaim_b2b", `Direct hijack without own call.\n\`\`\`ccui ${jobA}\n{"state":{"qty":8}}\n\`\`\`\nEnd.`);
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Session B direct fence hijack without own open_panel",
    }, { originator: "codex_desktop", session_id: "sess_b" });
    const afterHijackNoCall = (await call("read_updates", { job: jobA, since: 0 })).structuredContent;
    assert.equal(afterHijackNoCall.status, "live", "Session B without matching open_panel call must not hijack jobA via direct fence");
    assert.deepEqual(afterHijackNoCall.state, { qty: 3, price: 7 });

    // A3. Session B runs its OWN Turn 1 mcp__ccui__open_panel (callB, jobB) and puts jobA inside callB's output -> jobA stays live!
    const argsB = { title: "Session B Own Panel", ui: staticUi, state: { price: 99 } };
    const fcB = { id: "fc_b_open", type: "function_call", call_id: "call_b_open", name: "mcp__ccui__open_panel", arguments: JSON.stringify(argsB), status: "completed" };
    turns.push(sseResponse([
      { type: "response.output_item.done", output_index: 0, item: fcB },
      { type: "response.completed", response: { id: "resp_b_t1", status: "completed", output: [fcB] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Session B Turn 1",
    }, { originator: "codex_desktop", session_id: "sess_b" });
    const openedB = await call("open_panel", argsB);
    const jobB = openedB.structuredContent.job;

    pushProseTurn("preclaim_b3");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_b_t1",
      input: [{ type: "function_call_output", call_id: "call_b_open", output: openedA.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_b" });
    assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live", "Session B using its own callB with jobA must NOT close Session A's panel");
    assert.equal((await call("read_updates", { job: jobB, since: 0 })).structuredContent.status, "live");

    // A4. Session B emits a ```ccui <jobA>``` fence directly BEFORE Session A sends Turn 2 -> jobA stays live & unmutated!
    pushProseTurn("preclaim_b4", `Attempting hijack.\n\`\`\`ccui ${jobA}\n{"state":{"qty":9}}\n\`\`\`\nEnd.`);
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Session B fence hijack attempt",
    }, { originator: "codex_desktop", session_id: "sess_b" });
    const afterHijackA = (await call("read_updates", { job: jobA, since: 0 })).structuredContent;
    assert.equal(afterHijackA.status, "live", "unclaimed observed open_panel call must block cross-session fence hijacking before Turn 2");
    assert.deepEqual(afterHijackA.state, { qty: 3, price: 7 });

    // A5. Now Session A sends its real Turn 2 -> jobA completes cleanly!
    pushProseTurn("claim_a_real", "Session A finished cleanly.");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_a_t1",
      input: [{ type: "function_call_output", call_id: "call_a_open", output: openedA.content[0].text }],
    }, { originator: "codex_desktop", session_id: "sess_a" });
    assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "complete");

    // --- B. Unrelated tool results & absent call attribution (ALL MUST FAIL CLOSED) ---
    const unattrArgs = { title: "Unrelated Tool Target", ui: staticUi };
    const openedTarget = await call("open_panel", unattrArgs);
    const jobTarget = openedTarget.structuredContent.job;
    const targetFence = `\`\`\`ccui ${jobTarget}\n{"key":"k","label":"K","value":1}\n\`\`\``;
    const targetDesc = JSON.stringify({ job: jobTarget, title: "Unrelated Tool Target", ui: staticUi });

    // B1. Bare open_panel (NOT CCDX's registered ccui MCP server!), mcp__other__open_panel, other.open_panel,
    //     other__ccui__open_panel, my_ccui_open_panel, read_file, shell/computer outputs, messages, bad mcp_call
    const badTurn1Calls = [
      { id: "fc_bad_bare", type: "function_call", call_id: "call_bad_bare", name: "open_panel", arguments: JSON.stringify(unattrArgs), status: "completed" },
      { id: "fc_bad_mcp_other", type: "function_call", call_id: "call_bad_mcp_other", name: "mcp__other__open_panel", arguments: JSON.stringify(unattrArgs), status: "completed" },
      { id: "fc_bad_dot_other", type: "function_call", call_id: "call_bad_dot_other", name: "other.open_panel", arguments: JSON.stringify(unattrArgs), status: "completed" },
      { id: "fc_bad_prefix", type: "function_call", call_id: "call_bad_prefix", name: "other__ccui__open_panel", arguments: JSON.stringify(unattrArgs), status: "completed" },
      { id: "fc_bad_my", type: "function_call", call_id: "call_bad_my", name: "my_ccui_open_panel", arguments: JSON.stringify(unattrArgs), status: "completed" },
      { id: "fc_bad_ns", type: "function_call", call_id: "call_bad_ns", namespace: "other_plugin", name: "open_panel", arguments: JSON.stringify(unattrArgs), status: "completed" },
      { id: "fc_bad_read", type: "function_call", call_id: "call_bad_read", name: "read_file", arguments: "{}", status: "completed" },
      { id: "mcp_bad_srv", type: "mcp_call", server_label: "other", name: "open_panel", arguments: JSON.stringify(unattrArgs) },
      { id: "mcp_bad_nosrv", type: "mcp_call", name: "open_panel", arguments: JSON.stringify(unattrArgs) },
      { id: "mcp_bad_err", type: "mcp_call", server_label: "ccui", name: "open_panel", arguments: JSON.stringify(unattrArgs), error: { message: "failed" } },
    ];
    turns.push(sseResponse([
      { type: "response.completed", response: { id: "resp_bad_tools_t1", status: "completed", output: badTurn1Calls } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Invoke unrelated tools",
    }, { originator: "codex_desktop", session_id: "sess_unrel" });

    // Even if open_panel runs AFTER those unrelated Turn 1 calls, NONE of them may bind or claim the panel!
    const openedAfterBad = await call("open_panel", unattrArgs);
    const jobAfterBad = openedAfterBad.structuredContent.job;

    pushProseTurn("bad_tools_t2");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_bad_tools_t1",
      input: [
        { type: "message", role: "user", content: targetFence },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: targetDesc }] },
        { type: "shell_call_output", call_id: "sh_1", output: targetFence },
        { type: "local_shell_call_output", call_id: "lsh_1", output: targetDesc },
        { type: "computer_call_output", call_id: "comp_1", output: targetFence },
        { type: "function_call_output", call_id: "call_bad_bare", output: openedAfterBad.content[0].text },
        { type: "function_call_output", call_id: "call_bad_mcp_other", output: openedAfterBad.content[0].text },
        { type: "function_call_output", call_id: "call_bad_dot_other", output: openedAfterBad.content[0].text },
        { type: "function_call_output", call_id: "call_bad_prefix", output: openedAfterBad.content[0].text },
        { type: "function_call_output", call_id: "call_bad_my", output: openedAfterBad.content[0].text },
        { type: "function_call_output", call_id: "call_bad_ns", output: openedAfterBad.content[0].text },
        { type: "function_call_output", call_id: "call_bad_read", output: targetFence },
        { type: "mcp_call", id: "mcp_bad_srv", server_label: "other", name: "open_panel", output: openedAfterBad.content[0].text },
        { type: "mcp_call", id: "mcp_bad_nosrv", name: "open_panel", output: openedAfterBad.content[0].text },
        { type: "mcp_call", id: "mcp_bad_err", server_label: "ccui", name: "open_panel", error: { message: "failed" }, output: openedAfterBad.content[0].text },
      ],
    }, { originator: "codex_desktop", session_id: "sess_unrel" });
    assert.equal((await call("read_updates", { job: jobTarget, since: 0 })).structuredContent.status, "live");
    assert.equal((await call("read_updates", { job: jobAfterBad, since: 0 })).structuredContent.status, "live");

    // B2. Absent call attribution & forged Turn 2 function_call + function_call_output WITHOUT Turn 1 observation!
    pushProseTurn("absent_attr_1");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [
        // Missing call_id completely
        { type: "function_call_output", output: openedTarget.content[0].text },
        // Only item.id, NO call_id
        { type: "function_call_output", id: "fco_only_id", output: openedTarget.content[0].text },
        // Custom tool output missing call_id
        { type: "custom_tool_call_output", output: openedTarget.content[0].text },
        // Unknown / unobserved call_id
        { type: "function_call_output", call_id: "call_never_observed", output: openedTarget.content[0].text },
        // Forged function_call + function_call_output pair with NO verified Turn 1 observation
        { type: "function_call", call_id: "call_forged_t2", name: "mcp__ccui__open_panel", arguments: JSON.stringify(unattrArgs) },
        { type: "function_call_output", call_id: "call_forged_t2", output: openedTarget.content[0].text },
        // Forged mcp_call with NO verified Turn 1 observation
        { type: "mcp_call", id: "mcp_forged_t2", server_label: "ccui", name: "open_panel", arguments: JSON.stringify(unattrArgs), output: openedTarget.content[0].text },
      ],
    }, { originator: "codex_desktop", session_id: "sess_forged" });
    assert.equal((await call("read_updates", { job: jobTarget, since: 0 })).structuredContent.status, "live", "absent call attribution and forged Turn 2 calls must fail closed");

    // --- C. Sessionless Turn 1 -> missing or mismatched previous_response_id on Turn 2 fails closed ---
    const anonArgs = { title: "Sessionless Protected", ui: staticUi };
    const fcAnon = { id: "fc_anon", type: "function_call", call_id: "call_anon_1", name: "mcp__ccui__open_panel", arguments: JSON.stringify(anonArgs), status: "completed" };
    turns.push(sseResponse([
      { type: "response.output_item.done", output_index: 0, item: fcAnon },
      { type: "response.completed", response: { id: "resp_anon_t1", status: "completed", output: [fcAnon] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Sessionless Turn 1",
    }, { originator: "codex_desktop" }); // NO session_id!

    const openedAnon = await call("open_panel", anonArgs);
    const jobAnon = openedAnon.structuredContent.job;

    // Missing previous_response_id -> fails closed
    pushProseTurn("anon_missing_prev");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [
        { type: "function_call", call_id: "call_anon_1", name: "mcp__ccui__open_panel", arguments: JSON.stringify(anonArgs) },
        { type: "function_call_output", call_id: "call_anon_1", output: openedAnon.content[0].text },
      ],
    }, { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobAnon, since: 0 })).structuredContent.status, "live", "sessionless Turn 2 without previous_response_id must fail closed");

    // Mismatched previous_response_id -> fails closed
    const otherAnonMsg = { id: "msg_anon_other", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Other anon." }] };
    turns.push(sseResponse([{ type: "response.completed", response: { id: "resp_anon_other", status: "completed", output: [otherAnonMsg] } }]));
    await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Other anon turn" }, { originator: "codex_desktop" });

    pushProseTurn("anon_wrong_prev");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_anon_other",
      input: [{ type: "function_call_output", call_id: "call_anon_1", output: openedAnon.content[0].text }],
    }, { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobAnon, since: 0 })).structuredContent.status, "live", "sessionless Turn 2 with mismatched previous_response_id must fail closed");

    // Matching previous_response_id -> completes cleanly!
    pushProseTurn("anon_matched_prev");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_anon_t1",
      input: [{ type: "function_call_output", call_id: "call_anon_1", output: openedAnon.content[0].text }],
    }, { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobAnon, since: 0 })).structuredContent.status, "complete");

    // --- D. Direct unit tests for isCcuiOpenPanelCall, extractCcuiRequestContinuation, and createCcuiPanels ---
    for (const valid of [
      { type: "function_call", name: "mcp__ccui__open_panel" },
      { type: "function_call", name: "ccui__open_panel" },
      { type: "function_call", name: "ccui.open_panel" },
      { type: "function_call", name: "ccui:open_panel" },
      { type: "function_call", name: "ccui/open_panel" },
      { type: "function_call", namespace: "ccui", name: "open_panel" },
      { type: "function_call", namespace: "mcp__ccui", name: "open_panel" },
      { type: "custom_tool_call", namespace: "ccui", name: "open_panel" },
      { type: "custom_tool_call", name: "mcp__ccui__open_panel" },
      { type: "mcp_call", server_label: "ccui", name: "open_panel" },
    ]) {
      assert.equal(isCcuiOpenPanelCall(valid), true, `should accept ${JSON.stringify(valid)}`);
    }
    for (const invalid of [
      null,
      {},
      { type: "function_call", name: "open_panel" },
      { type: "custom_tool_call", name: "open_panel" },
      { type: "function_call", namespace: "other", name: "open_panel" },
      { type: "function_call", namespace: "other", name: "mcp__ccui__open_panel" },
      { type: "function_call", name: "mcp__other__open_panel" },
      { type: "function_call", name: "other__ccui__open_panel" },
      { type: "function_call", name: "my_ccui_open_panel" },
      { type: "function_call", name: "other.open_panel" },
      { type: "function_call", name: "ccui-open_panel" },
      { type: "function_call", name: "read_file" },
      { type: "function_call", namespace: "ccui", name: "read_updates" },
      { type: "mcp_call", name: "open_panel" },
      { type: "mcp_call", server_label: "other", name: "open_panel" },
      { type: "mcp_call", server_label: "ccui", name: "open_panel", error: { message: "err" } },
      { type: "shell_call", name: "mcp__ccui__open_panel" },
    ]) {
      assert.equal(isCcuiOpenPanelCall(invalid), false, `should reject ${JSON.stringify(invalid)}`);
    }

    // Bare UUID, bare {"job": uuid}, and isError: true are rejected even on verified mcp__ccui__open_panel calls
    const bareCont = extractCcuiRequestContinuation({
      sourceScope: "github:codex",
      sessionId: "session:unit",
      input: [
        { type: "function_call", call_id: "c_bare", name: "mcp__ccui__open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_bare", output: `UUID mentioned: ${jobA}` },
        { type: "function_call", call_id: "c_bare_json", name: "mcp__ccui__open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_bare_json", output: JSON.stringify({ job: jobA }) },
        { type: "function_call", call_id: "c_err_json", name: "mcp__ccui__open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_err_json", output: JSON.stringify({ isError: true, content: [{ type: "text", text: fencePayload }] }) },
        { type: "function_call_output", output: fencePayload },
      ],
    });
    assert.equal(bareCont.openedPanelOutputs, null);

    // Unverified sourceScope: "" must never observe or auto-claim
    const unitPanels = createCcuiPanels();
    const unitArgs = { title: "Unit Unverified", ui: staticUi };
    unitPanels.observeResponse(
      { sourceScope: "", sessionId: "session:unit" },
      { id: "resp_u1", status: "completed", output: [{ type: "function_call", call_id: "c_u", name: "mcp__ccui__open_panel", arguments: JSON.stringify(unitArgs) }] },
    );
    const { job: unitJob } = unitPanels.open(unitArgs);
    const unverifiedCont = extractCcuiRequestContinuation({
      sourceScope: "",
      sessionId: "session:unit",
      input: [
        { type: "function_call", call_id: "c_u", name: "mcp__ccui__open_panel", arguments: JSON.stringify(unitArgs) },
        { type: "function_call_output", call_id: "c_u", output: JSON.stringify({ job: unitJob, title: "Unit Unverified" }) },
      ],
    });
    assert.equal(unverifiedCont.openedPanelOutputs.length, 1);
    const unverifiedProj = unitPanels.projection(unverifiedCont);
    unverifiedProj.finish("complete");
    assert.equal(unitPanels.read(unitJob, 0).status, "live");

    // Old turn output present only in assetInput (not current input) must NOT be extracted
    const staleCont = extractCcuiRequestContinuation({
      sourceScope: "github:codex",
      sessionId: "session:unit",
      input: [{ type: "message", role: "user", content: "Next turn" }],
      assetInput: [
        { type: "function_call", call_id: "c_old", name: "mcp__ccui__open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_old", output: JSON.stringify({ job: unitJob, title: "Unit Unverified" }) },
        { type: "message", role: "user", content: "Next turn" },
      ],
    });
    assert.equal(staleCont.openedPanelOutputs, null);

    // Full-history input with >64 verified mcp__ccui__open_panel outputs keeps the newest 64
    const manyItems = [];
    for (let i = 0; i < 66; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      manyItems.push({ type: "function_call", call_id: `c_many_${i}`, name: "mcp__ccui__open_panel", arguments: "{}" });
      manyItems.push({ type: "function_call_output", call_id: `c_many_${i}`, output: JSON.stringify({ job: id, title: `P${i}` }) });
    }
    const manyCont = extractCcuiRequestContinuation({
      sourceScope: "github:codex",
      sessionId: "session:unit",
      input: manyItems,
    });
    assert.equal(manyCont.openedPanelOutputs.length, 64);
    const manyJobs = new Set(manyCont.openedPanelOutputs.map(entry => entry.job));
    assert.equal(manyJobs.has("00000000-0000-4000-8000-000000000065"), true, "newest panel must be kept");
    assert.equal(manyJobs.has("00000000-0000-4000-8000-000000000000"), false, "oldest overflow panel should be dropped");

    // Cross-session protection across pre-output retry: Session B cannot claim Session A's panel before OR after retry
    const scopePanels = createCcuiPanels();
    const scopedArgs = { title: "Scoped Retry", ui: staticUi };
    scopePanels.observeResponse(
      { sourceScope: "github:codex", sessionId: "session:a" },
      { id: "resp_sc_a", status: "completed", output: [{ type: "function_call", call_id: "c_sc", name: "mcp__ccui__open_panel", arguments: JSON.stringify(scopedArgs) }] },
    );
    const { job: scopedJob } = scopePanels.open(scopedArgs);
    const scopedOut = [{ type: "function_call_output", call_id: "c_sc", output: JSON.stringify({ job: scopedJob, title: "Scoped Retry" }) }];
    const contA = extractCcuiRequestContinuation({ sourceScope: "github:codex", sessionId: "session:a", input: scopedOut });
    const contB = extractCcuiRequestContinuation({ sourceScope: "github:codex", sessionId: "session:b", input: scopedOut });

    // Before first claim: Session B fails closed
    const projB0 = scopePanels.projection(contB);
    projB0.finish("complete");
    assert.equal(scopePanels.read(scopedJob, 0).status, "live", "Session B must fail closed before Session A's first claim");

    // Session A hits finish("retry") -> stays live; Session B still fails closed; Session A reclaims and completes
    const projA1 = scopePanels.projection(contA);
    projA1.finish("retry");
    assert.equal(scopePanels.read(scopedJob, 0).status, "live");
    const projB1 = scopePanels.projection(contB);
    projB1.finish("complete");
    assert.equal(scopePanels.read(scopedJob, 0).status, "live", "Session B must not claim Session A's panel after retry");
    const projA2 = scopePanels.projection(contA);
    projA2.finish("complete");
    assert.equal(scopePanels.read(scopedJob, 0).status, "complete", "Session A re-claims and completes its own panel");

    assert.equal(turns.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import { clearResponseHistoryForTests, createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels, extractCcuiRequestContinuation } from "../src/ccui/panels.mjs";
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

async function mcp(handler, method, params) {
  const response = await invoke(handler, CCUI_MCP_PATH, { jsonrpc: "2.0", id: 1, method, params });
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
            delta: { tool_calls: [{ index: 0, id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: toolCall.arguments || "{}" } }] },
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

test("open_panel with complete: true supports ui and jsx, returns immediately from readWait, preserves save_state, validates inputs, and stops panel.html polling", async () => {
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
    assert.match(mcpUiComplete.content[0].text, /complete/i);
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

        // Advance timers and confirm NO second read_updates poll is ever scheduled
        harness.advanceTimers(50);
        harness.advanceTimers(300);
        await settle();
        assert.equal(readCalls().length, 1, "panel.html must stop polling immediately once complete");

        // User local edits on the completed panel still trigger save_state cleanly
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

test("unclaimed static panel without complete: true completes on plain prose over Responses (streaming & non-streaming, delta & full-history, all wire shapes) and Chat Completions fallback", async () => {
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
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });

  try {
    // 1. Native Responses streaming — previous_response_id delta mode across wire shapes:
    //    (a) plain text output from open_panel, (b) JSON structuredContent string, (c) content-parts array, (d) MCP envelope object, (e) mcp_call
    const wireVariants = [
      {
        label: "plain-text fence output (previous_response_id delta)",
        toolName: "mcp__ccui__open_panel",
        useDelta: true,
        stream: true,
        openArgs: { title: "Static Stream Text", ui: staticUi, state: { price: 10 } },
        makeInput: (opened, callId) => [{ type: "function_call_output", call_id: callId, output: opened.content[0].text }],
      },
      {
        label: "JSON structuredContent string (previous_response_id delta)",
        toolName: "open_panel",
        useDelta: true,
        stream: true,
        openArgs: { title: "Static Stream JSON", jsx: staticJsx },
        makeInput: (opened, callId) => [{ type: "function_call_output", call_id: callId, output: JSON.stringify(opened.structuredContent) }],
      },
      {
        label: "content-parts array (previous_response_id delta)",
        toolName: "ccui.open_panel",
        useDelta: true,
        stream: true,
        openArgs: { title: "Static Stream Parts", ui: staticUi },
        makeInput: (opened, callId) => [{
          type: "function_call_output",
          call_id: callId,
          output: [{ type: "input_text", text: opened.content[0].text }],
        }],
      },
      {
        label: "MCP CallToolResult JSON envelope (full history, non-streaming)",
        toolName: "mcp__ccui__open_panel",
        useDelta: false,
        stream: false,
        openArgs: { title: "Static NonStream Envelope", jsx: staticJsx },
        makeInput: (opened, callId) => [
          { type: "message", role: "user", content: "Show a calculator" },
          { type: "function_call", call_id: callId, name: "mcp__ccui__open_panel", arguments: "{}" },
          { type: "function_call_output", call_id: callId, output: JSON.stringify(opened) },
        ],
      },
      {
        label: "direct mcp_call item (streaming)",
        toolName: "open_panel",
        useDelta: false,
        stream: true,
        openArgs: { title: "Static MCP Call", ui: staticUi },
        makeInput: (opened, callId) => [
          { type: "mcp_call", id: callId, server_label: "ccui", name: "open_panel", arguments: "{}", output: opened.content[0].text },
        ],
      },
    ];

    endpointMode = "responses";
    for (const [idx, variant] of wireVariants.entries()) {
      const opened = await call("open_panel", variant.openArgs);
      const job = opened.structuredContent.job;
      const callId = `call_static_${idx}`;
      const sessionId = `sess_static_${idx}`;
      assert.equal((await call("read_updates", { job, since: 0 })).structuredContent.status, "live", variant.label);

      let prevId;
      if (variant.useDelta) {
        const fcItem = { id: `fc_s_${idx}`, type: "function_call", call_id: callId, name: variant.toolName, arguments: "{}", status: "completed" };
        prevId = `resp_open_t1_${idx}`;
        responsesQueue.push(sseResponse([
          { type: "response.output_item.done", output_index: 0, item: fcItem },
          { type: "response.completed", response: { id: prevId, status: "completed", output: [fcItem] } },
        ]));
        const t1 = await invoke(handler, "/v1/responses", {
          model: "gpt-6.2-sol",
          stream: true,
          input: `Turn 1 ${variant.label}`,
        }, { originator: "codex_desktop", session_id: sessionId });
        assert.equal(t1.status, 200);
        assert.equal((await call("read_updates", { job, since: 0 })).structuredContent.status, "live", `${variant.label} stays live after Turn 1`);
      }

      // Start readWait BEFORE Turn 2 prose finishes so we verify immediate wakeup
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
        ...(prevId ? { previous_response_id: prevId } : {}),
        input: variant.makeInput(opened, callId),
      }, { originator: "codex_desktop", session_id: sessionId });
      assert.equal(t2.status, 200, variant.label);
      assert.match(t2.text, new RegExp(prose.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

      const woken = await waitPromise;
      assert.ok(Date.now() - waitStarted < 2000, `${variant.label}: readWait must wake immediately`);
      assert.equal(woken.structuredContent.status, "complete", variant.label);
    }

    // 2. Chat Completions fallback — streaming AND non-streaming
    endpointMode = "chat";
    for (const stream of [true, false]) {
      const opened = await call("open_panel", { title: `Chat static stream=${stream}`, ui: staticUi, state: { price: 4 } });
      const job = opened.structuredContent.job;
      const callId = `call_chat_static_${stream}`;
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
          { type: "function_call", call_id: callId, name: "mcp__ccui__open_panel", arguments: "{}" },
          { type: "function_call_output", call_id: callId, output: opened.content[0].text },
        ],
      }, { originator: "codex_desktop", session_id: `sess_chat_static_${stream}` });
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
    const opened = await call("open_panel", { title: "Multi-turn Zero Fence", ui: staticUi, state: { price: 8 } });
    const job = opened.structuredContent.job;

    // Turn 1: model calls open_panel
    const openCall = { id: "fc_mt_open", type: "function_call", call_id: "call_mt_open", name: "mcp__ccui__open_panel", arguments: "{}", status: "completed" };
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
    const retryOpened = await call("open_panel", { title: "Retry Static", ui: staticUi, state: { price: 9 } });
    const retryJob = retryOpened.structuredContent.job;
    const t1Reason = { type: "reasoning", encrypted_content: "stale_enc_static", summary: [] };
    const t1Call = { id: "fc_rs_1", type: "function_call", call_id: "call_rs_1", name: "mcp__ccui__open_panel", arguments: "{}", status: "completed" };
    script.push(sseResponse([
      { type: "response.completed", response: { id: "resp_rs_t1", status: "completed", output: [t1Reason, t1Call] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Open retry static",
    }, { originator: "codex_desktop", session_id: "sess_retry_static" });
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
    const fail503Opened = await call("open_panel", { title: "Fail 503 Static", ui: staticUi });
    const fail503Job = fail503Opened.structuredContent.job;
    const wait503Start = Date.now();
    const wait503 = call("read_updates", { job: fail503Job, since: 0, waitMs: 5000 });
    await settle();

    script.push(() => jsonResponse({ error: { message: "transient 503" } }, 503));
    const reply503 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [
        { type: "function_call", call_id: "call_503", name: "mcp__ccui__open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "call_503", output: fail503Opened.content[0].text },
      ],
    }, { originator: "codex_desktop", session_id: "sess_503_static" });
    assert.equal(reply503.status, 503);
    const woken503 = await wait503;
    assert.ok(Date.now() - wait503Start < 2000);
    assert.equal(woken503.structuredContent.status, "interrupted");

    // 3. Stream response.failed transitions auto-claimed static panel cleanly to "interrupted"
    const streamFailOpened = await call("open_panel", { title: "Stream Fail Static", jsx: staticJsx });
    const streamFailJob = streamFailOpened.structuredContent.job;
    script.push(sseResponse([
      { type: "response.created", response: { id: "resp_sf_1", status: "in_progress", output: [] } },
      { type: "response.failed", response: { id: "resp_sf_1", status: "failed", output: [], error: { message: "upstream failed" } } },
    ]));
    const sfReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [
        { type: "function_call", call_id: "call_sf", name: "open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "call_sf", output: streamFailOpened.content[0].text },
      ],
    }, { originator: "codex_desktop", session_id: "sess_sf_static" });
    assert.equal(sfReply.status, 200);
    assert.equal((await call("read_updates", { job: streamFailJob, since: 0 })).structuredContent.status, "interrupted");

    assert.equal(script.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("parallel open_panel calls complete both updated and untouched static panels cleanly", async () => {
  clearResponseHistoryForTests();
  const turns = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => turns.shift(),
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });

  try {
    const openedLive = await call("open_panel", { title: "Panel 1 Live" });
    const openedStatic = await call("open_panel", { title: "Panel 2 Static", ui: staticUi, state: { price: 15 } });
    const openedAlreadyDone = await call("open_panel", { title: "Panel 3 Pre-Complete", jsx: staticJsx, complete: true });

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
      input: [
        { type: "function_call", call_id: "c_p1", name: "mcp__ccui__open_panel", arguments: "{}" },
        { type: "function_call", call_id: "c_p2", name: "mcp__ccui__open_panel", arguments: "{}" },
        { type: "function_call", call_id: "c_p3", name: "mcp__ccui__open_panel", arguments: "{}" },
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
    assert.equal(turns.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("strict session, source, and tool isolation prevents non-open_panel outputs, shell outputs, messages, and other sessions from closing live panels", async () => {
  clearResponseHistoryForTests();
  const turns = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => turns.shift(),
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });

  try {
    const openedA = await call("open_panel", { title: "Session A Protected", ui: staticUi });
    const jobA = openedA.structuredContent.job;
    const fencePayload = `\`\`\`ccui ${jobA}\n{"key":"k","label":"K","value":1}\n\`\`\``;
    const descriptorPayload = JSON.stringify({ job: jobA, title: "Session A Protected", ui: staticUi });

    const pushProseTurn = id => {
      const msg = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: `Prose ${id}` }] };
      turns.push(sseResponse([
        { type: "response.output_text.delta", item_id: msg.id, output_index: 0, content_index: 0, delta: `Prose ${id}` },
        { type: "response.completed", response: { id: `resp_${id}`, status: "completed", output: [msg] } },
      ]));
    };

    // 1. Session B plain prose without open_panel output must NOT close Session A's panel
    pushProseTurn("iso_1");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Just chatting in session B",
    }, { originator: "codex_desktop", session_id: "sess_b" });
    assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live");

    // 2. Non-open_panel tools (shell_call_output, local_shell_call_output, computer_call_output, message,
    //    read_file function_call_output, namespaced other.open_panel, non-open_panel mcp_call, failed mcp_call)
    //    echoing jobA's exact fence or descriptor MUST NOT auto-claim or close jobA!
    pushProseTurn("iso_2");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [
        { type: "message", role: "user", content: fencePayload },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: descriptorPayload }] },
        { type: "shell_call_output", call_id: "sh_1", output: fencePayload },
        { type: "local_shell_call_output", call_id: "lsh_1", output: descriptorPayload },
        { type: "computer_call_output", call_id: "comp_1", output: fencePayload },
        { type: "function_call", call_id: "fc_read", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "fc_read", output: fencePayload },
        { type: "function_call", call_id: "fc_read2", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "fc_read2", output: descriptorPayload },
        { type: "function_call", call_id: "fc_other_ns", namespace: "other_plugin", name: "open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "fc_other_ns", output: descriptorPayload },
        { type: "mcp_call", id: "mcp_read", server_label: "fs", name: "read_file", output: fencePayload },
        { type: "mcp_call", id: "mcp_err", server_label: "ccui", name: "open_panel", error: { message: "failed" }, output: descriptorPayload },
      ],
    }, { originator: "codex_desktop", session_id: "sess_b" });
    assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live");

    // 3. Delta mode with previous_response_id where Turn 1 called read_file (stored in history):
    //    Turn 2's function_call_output echoing jobA's fence must STILL be rejected via assetInput callNameById!
    const readCall = { id: "fc_hist_rf", type: "function_call", call_id: "call_hist_rf", name: "read_file", arguments: "{}", status: "completed" };
    turns.push(sseResponse([
      { type: "response.output_item.done", output_index: 0, item: readCall },
      { type: "response.completed", response: { id: "resp_hist_rf_1", status: "completed", output: [readCall] } },
    ]));
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Read a log file",
    }, { originator: "codex_desktop", session_id: "sess_b" });

    pushProseTurn("iso_3");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_hist_rf_1",
      input: [{ type: "function_call_output", call_id: "call_hist_rf", output: fencePayload }],
    }, { originator: "codex_desktop", session_id: "sess_b" });
    assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live");

    // 4. Direct unit tests for extractCcuiRequestContinuation edge cases:
    //    - bare UUID and bare {"job": uuid} without descriptor fields are rejected
    //    - unverified empty sourceScope never auto-claims
    //    - historical assetInput outputs not in current input are ignored
    //    - >64 historical open_panel outputs in full-history input preserve the newest 64 jobs
    const bareCont = extractCcuiRequestContinuation({
      sourceScope: "github:codex",
      sessionId: "session:unit",
      input: [
        { type: "function_call", call_id: "c_bare", name: "open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_bare", output: `UUID mentioned: ${jobA}` },
        { type: "function_call", call_id: "c_bare_json", name: "open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_bare_json", output: JSON.stringify({ job: jobA }) },
        { type: "function_call", call_id: "c_err_json", name: "open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_err_json", output: JSON.stringify({ isError: true, content: [{ type: "text", text: fencePayload }] }) },
      ],
    });
    assert.equal(bareCont.openedPanelJobs, null);

    // Unverified sourceScope: "" must never auto-claim
    const unitPanels = createCcuiPanels();
    const { job: unitJob } = unitPanels.open({ title: "Unit Unverified", ui: staticUi });
    const unverifiedCont = extractCcuiRequestContinuation({
      sourceScope: "",
      sessionId: "session:unit",
      input: [{ type: "function_call_output", call_id: "c_u", output: JSON.stringify({ job: unitJob, title: "Unit Unverified" }) }],
    });
    assert.equal(unverifiedCont.openedPanelJobs.has(unitJob), true);
    const unverifiedProj = unitPanels.projection(unverifiedCont);
    unverifiedProj.finish("complete");
    assert.equal(unitPanels.read(unitJob, 0).status, "live");

    // Old turn output present only in assetInput (not current input) must NOT be extracted
    const staleCont = extractCcuiRequestContinuation({
      sourceScope: "github:codex",
      sessionId: "session:unit",
      input: [{ type: "message", role: "user", content: "Next turn" }],
      assetInput: [
        { type: "function_call", call_id: "c_old", name: "open_panel", arguments: "{}" },
        { type: "function_call_output", call_id: "c_old", output: JSON.stringify({ job: unitJob, title: "Unit Unverified" }) },
        { type: "message", role: "user", content: "Next turn" },
      ],
    });
    assert.equal(staleCont.openedPanelJobs, null);

    // Full-history input with >64 open_panel outputs keeps the newest 64 (never drops latest panel)
    const manyItems = [];
    for (let i = 0; i < 66; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      manyItems.push({ type: "function_call", call_id: `c_many_${i}`, name: "open_panel", arguments: "{}" });
      manyItems.push({ type: "function_call_output", call_id: `c_many_${i}`, output: JSON.stringify({ job: id, title: `P${i}` }) });
    }
    const manyCont = extractCcuiRequestContinuation({
      sourceScope: "github:codex",
      sessionId: "session:unit",
      input: manyItems,
    });
    assert.equal(manyCont.openedPanelJobs.size, 64);
    assert.equal(manyCont.openedPanelJobs.has("00000000-0000-4000-8000-000000000065"), true, "newest panel must be kept");
    assert.equal(manyCont.openedPanelJobs.has("00000000-0000-4000-8000-000000000000"), false, "oldest overflow panel should be dropped");

    // Cross-session protection after pre-output retry: Session B cannot claim Session A's panel once scoped
    const scopePanels = createCcuiPanels();
    const { job: scopedJob } = scopePanels.open({ title: "Scoped Retry", ui: staticUi });
    const scopedOut = [{ type: "function_call_output", call_id: "c_sc", output: JSON.stringify({ job: scopedJob, title: "Scoped Retry" }) }];
    const contA = extractCcuiRequestContinuation({ sourceScope: "github:codex", sessionId: "session:a", input: scopedOut });
    const contB = extractCcuiRequestContinuation({ sourceScope: "github:codex", sessionId: "session:b", input: scopedOut });
    const projA1 = scopePanels.projection(contA);
    projA1.finish("retry");
    assert.equal(scopePanels.read(scopedJob, 0).status, "live");
    const projB = scopePanels.projection(contB);
    projB.finish("complete");
    assert.equal(scopePanels.read(scopedJob, 0).status, "live", "Session B must not claim Session A's scoped panel");
    const projA2 = scopePanels.projection(contA);
    projA2.finish("complete");
    assert.equal(scopePanels.read(scopedJob, 0).status, "complete", "Session A re-claims and completes its own panel");

    assert.equal(turns.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

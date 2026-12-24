import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import { createResponseSseTransformer } from "../src/responses-sse.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

const sse = event => new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

function invoke(handler, url, body, headers = {}, remoteAddress = "127.0.0.1") {
  const req = Readable.from([JSON.stringify(body)]);
  Object.assign(req, {
    method: "POST", url, socket: { remoteAddress },
    headers: { host: "127.0.0.1:2026", "content-type": "application/json", ...headers },
  });
  return invokeAdapterRequest({}, req, handler);
}

async function mcp(handler, method, params) {
  const response = await invoke(handler, CCUI_MCP_PATH, { jsonrpc: "2.0", id: 1, method, params });
  assert.equal(response.status, 200);
  return JSON.parse(response.text).result;
}

test("Codex reads CCUI updates mid-stream and the protocol stays out of the reply and final snapshot", async () => {
  let upstream;
  let upstreamStarted;
  const started = new Promise(resolve => { upstreamStarted = resolve; });
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => new Response(new ReadableStream({ start(controller) {
      upstream = controller;upstreamStarted();
    } }),
      { headers: { "Content-Type": "text/event-stream" } }),
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  try {
    const { tools } = await mcp(handler, "tools/list");
    const uri = tools.find(tool => tool.name === "open_panel")._meta.ui.resourceUri;
    const { contents } = await mcp(handler, "resources/read", { uri });
    assert.equal(contents[0].mimeType, "text/html;profile=mcp-app");
    const range = { label: "数量", min: 1, max: 12, step: 1, value: 4 };
    const calculation = { label: "合计", metricKey: "unit_price", operation: "multiply" };
    const { structuredContent, content: instructions } = await call("open_panel", { title: "报价", range, calculation });
    const { job, ...definition } = structuredContent;
    assert.deepEqual(definition, { title: "报价", range, calculation });
    assert.match(instructions[0].text, /"unit_price"/);
    const rendering = invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Compute the quote." },
      { originator: "codex_desktop" });
    await Promise.race([started, rendering]);
    assert.ok(upstream, "the native Responses stream opened");
    try {
      const visible = "先看报价。\n再看结论。";
      const raw = "先看报价。\n```ccui " + job + "\n"
        + '{"key":"unit_price","label":"单价","value":38}\n'
        + "```\n再看结论。";
      const part = { type: "output_text", text: raw, annotations: [] };
      const item = { id: "msg_ccui", type: "message", role: "assistant", status: "completed", content: [part] };
      const content = { item_id: item.id, output_index: 0, content_index: 0 };
      const chunks = raw.match(/[\s\S]{1,6}/g);
      chunks.forEach((delta, sequence_number) => upstream.enqueue(sse({ type: "response.output_text.delta",
        sequence_number, ...content, delta })));
      const live = (await call("read_updates", { job, since: 0 })).structuredContent;
      assert.deepEqual(live, { patches: [{ revision: 1, key: "unit_price", label: "单价", value: 38 }], status: "live" });
      upstream.enqueue(sse({ type: "response.output_text.done", ...content, text: raw }));
      upstream.enqueue(sse({ type: "response.content_part.done", ...content, part }));
      upstream.enqueue(sse({ type: "response.output_item.done", output_index: 0, item }));
      upstream.enqueue(sse({ type: "response.completed", response: { id: "resp_ccui", status: "completed", output: [item] } }));
      upstream.close();
      const out = await rendering;
      assert.equal(out.status, 200);
      assert.doesNotMatch(out.text, /ccui |unit_price/);
      assert.ok(!out.text.includes(job));
      const wire = out.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
      assert.equal(wire.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join(""), visible);
      assert.equal(wire.find(e => e.type === "response.output_text.done").text, visible);
      assert.equal(wire.find(e => e.type === "response.content_part.done").part.text, visible);
      assert.equal(wire.find(e => e.type === "response.output_item.done").item.content[0].text, visible);
      assert.equal(wire.at(-1).response.output[0].content[0].text, visible);
      const finished = (await call("read_updates", { job, since: 1 })).structuredContent;
      assert.deepEqual(finished, { patches: [], status: "complete" });
    } finally { try { upstream.close(); } catch { /* Already closed normally. */ } }
  } finally { handler.cleanup?.(); }
});

test("CCUI requires a local native origin, and job-qualified code examples in an outer fence stay visible", async () => {
  const handler = createAdapterHandler();
  try {
    const payload = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    for (const [headers, address] of [
      [{ origin: "http://localhost:2026" }, "127.0.0.1"],
      [{ host: "example.com" }, "127.0.0.1"],
      [{}, "10.8.0.2"],
    ]) assert.equal((await invoke(handler, CCUI_MCP_PATH, payload, headers, address)).status, 403);
  } finally { handler.cleanup?.(); }
  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Example" });
  const projection = panels.projection();
  const sample = "````md\n```ccui " + job + "\nexample\n```\n````\n";
  const unknown = "```ccui 00000000-0000-0000-0000-000000000000\nexample\n```\n";
  const text = sample + unknown;
  assert.equal([...text].map(delta => projection.event("response.output_text.delta", { delta }).delta).join(""), text);
  projection.finish("complete");
  assert.deepEqual(panels.read(job, 0), { patches: [], status: "live" });
});

test("legacy CCUI rows disappear only when the first row names a live panel", () => {
  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "报价" });
  const projection = panels.projection();
  const example = '```ccui\n{"key":"example"}\n```\n';
  const data = "```ccui\n" + JSON.stringify({ job, key: "unit_price", label: "单价", value: 38 }) + "\n```\n";
  const raw = example + data + "合计可在卡片中查看。";
  assert.equal([...raw].map(delta => projection.event("response.output_text.delta", { delta }).delta).join(""),
    example + "合计可在卡片中查看。");
  assert.equal(projection.event("response.output_text.done", { text: raw }).text, example + "合计可在卡片中查看。");
  projection.finish("complete");
  assert.deepEqual(panels.read(job, 0), { patches: [{ revision: 1, key: "unit_price", label: "单价", value: 38 }], status: "complete" });
});

async function replayCcui(build) {
  let events;
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => new Response(new ReadableStream({ start(controller) {
      events.forEach((event, sequence_number) => controller.enqueue(sse({ ...event, sequence_number })));
      controller.close();
    } }), { headers: { "content-type": "text/event-stream" } }),
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  try {
    const { structuredContent: { job } } = await call("open_panel", { title: "Quote" });
    const part = { item_id: "msg_ccui_review", output_index: 0, content_index: 0 };
    const { deltas, text, annotations = [], includeDone = true } = build(job);
    const content = { type: "output_text", text, annotations };
    const item = { id: part.item_id, type: "message", role: "assistant", content: [content] };
    events = [
      ...deltas.map(delta => ({ type: "response.output_text.delta", ...part, delta })),
      ...annotations.map((annotation, annotation_index) => ({
        type: "response.output_text.annotation.added", ...part, annotation, annotation_index,
      })),
      ...(includeDone ? [
        { type: "response.output_text.done", ...part, text },
        { type: "response.content_part.done", ...part, part: content },
        { type: "response.output_item.done", output_index: 0, item },
      ] : []),
      { type: "response.completed", response: { id: "resp_ccui_review", status: "completed", output: [item] } },
    ];
    const reply = await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Compute a quote." },
      { originator: "codex_desktop" });
    assert.equal(reply.status, 200);
    const wire = reply.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    return {
      wire,
      text: wire.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""),
      output: wire.find(event => event.type === "response.completed").response.output[0].content[0],
      updates: (await call("read_updates", { job, since: 0 })).structuredContent,
    };
  } finally { handler.cleanup?.(); }
}

const priceLine = '{"key":"unit_price","label":"Unit price","value":38}\n';
const priceFence = job => "```ccui " + job + "\n" + priceLine + "```\n";

test("CCUI flushes an ordinary Markdown line at text completion with ordered Responses events", async () => {
  const deltas = ["Use this command:\n", "`npm test`"];
  const text = deltas.join("");
  const reply = await replayCcui(() => ({ deltas, text }));
  assert.equal(reply.text, text);
  assert.equal(reply.output.text, text);
  assert.ok(reply.wire.every((event, index) => !index || event.sequence_number > reply.wire[index - 1].sequence_number));
});

test("CCUI delivers rows found in final snapshots and does not repeat rows already published in deltas", async () => {
  const prefix = "Quote follows.\n";
  const extra = '{"key":"stock","label":"Stock","value":9}\n';
  for (const live of [false, true]) {
    const reply = await replayCcui(job => {
      const partial = prefix + "```ccui " + job + "\n" + priceLine;
      return { deltas: [live ? partial : prefix], text: partial + extra + "```\nDone.", includeDone: live };
    });
    assert.equal(reply.text, prefix + "Done.");
    assert.equal(reply.output.text, reply.text);
    assert.deepEqual(reply.updates, { status: "complete", patches: [
      { revision: 1, key: "unit_price", label: "Unit price", value: 38 },
      { revision: 2, key: "stock", label: "Stock", value: 9 },
    ] });
  }
});

test("CCUI remaps live and final citation positions after hiding rows", async () => {
  const prefix = "📋 Quote follows.\n", title = "Example guide.";
  const target = { type: "url_citation", url: "https://example.com/guide", title };
  const reply = await replayCcui(job => {
    const hidden = priceFence(job).replace("Unit price", "单价 🧮");
    const text = prefix + hidden + title;
    const count = value => Array.from(value).length;
    return { deltas: [text], text, annotations: [
      { ...target, start_index: count(prefix), end_index: count(prefix) + 3 },
      { ...target, start_index: count(prefix + hidden), end_index: count(text) },
    ] };
  });
  const visible = { ...target, start_index: Array.from(prefix).length, end_index: Array.from(prefix + title).length };
  assert.deepEqual(reply.wire.filter(event => event.type === "response.output_text.annotation.added")
    .map(event => [event.annotation_index, event.annotation]), [[0, visible]]);
  assert.deepEqual(reply.output.annotations, [visible]);
});

test("CCUI-only deltas keep the Responses retry boundary after updating a panel", () => {
  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Quote" });
  const state = { ccui: panels.projection(), response: {}, lastSequence: -1, messageIds: new Map() };
  const frame = createResponseSseTransformer(state).push(sse({
    type: "response.output_text.delta", sequence_number: 0, output_index: 0, content_index: 0, delta: priceFence(job),
  }));
  assert.doesNotMatch(frame.toString(), /unit_price|ccui /);
  assert.equal(panels.read(job, 0).patches[0].value, 38);
  assert.equal(state.sawOutput, true);
});

test("CCUI panels derive labels, range and calculation from the caller", () => {
  const panels = createCcuiPanels();
  const range = { label: "Duration", min: 0.25, max: 3, step: 0.25, value: 1.5 };
  const calculation = { label: "Energy", metricKey: "power", operation: "multiply" };
  const { job, ...definition } = panels.open({ title: "Energy estimate", range, calculation });
  assert.deepEqual(definition, { title: "Energy estimate", range, calculation });
  const passive = panels.open({ title: "Temperature observations" });
  assert.deepEqual(Object.keys(passive).sort(), ["job", "title"]);
  assert.throws(() => panels.open({ title: "Invalid", calculation }), /range/i);
  assert.throws(() => panels.open({ title: "Invalid", range: { ...range, value: 4 } }), /range/i);
  assert.throws(() => panels.open({ title: "Invalid", range, calculation: { ...calculation, operation: "execute" } }), /calculation/i);
  const projection = panels.projection();
  projection.response({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text",
    text: "```ccui " + passive.job + '\n{"key":"unit_price","label":"Change","value":-2.5}\n```',
  }] }] }, true);
  assert.deepEqual(panels.read(passive.job, 0).patches, [{ revision: 1, key: "unit_price", label: "Change", value: -2.5 }]);
});

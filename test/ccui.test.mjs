import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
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
    const { structuredContent: { job } } = await call("open_panel", { title: "报价", initialQuantity: 4 });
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
  const { job } = panels.open({ title: "Example", initialQuantity: 4 });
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
  const { job } = panels.open({ title: "报价", initialQuantity: 4 });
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

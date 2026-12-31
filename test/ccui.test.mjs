import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import {
  clearResponseHistoryForTests,
  createAdapterHandler,
  prepareResponsesRequest,
  rememberResponseHistory,
} from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels, extractCcuiRequestContinuation } from "../src/ccui/panels.mjs";
import { createCcuiProjection } from "../src/ccui/stream.mjs";
import { proxyCopilotResponses } from "../src/responses-proxy.mjs";
import { createResponseSseTransformer, isResponsesOutputCommitment } from "../src/responses-sse.mjs";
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

test("CCUI accepts CommonMark indented, longer, and tilde closing fences without hiding trailing prose", async () => {
  for (const [open, close] of [
    ["```ccui ", "  ```"],
    ["```ccui ", "   ```   "],
    ["```ccui ", "````"],
    ["  ````ccui ", "  `````"],
    ["~~~ccui ", "  ~~~~ "],
  ]) {
    const reply = await replayCcui(job => {
      const raw = `before\n${open}${job}\n{"key":"a","label":"A","value":1}\n${close}\nafter\n`;
      return { deltas: raw.match(/[\s\S]{1,5}/g), text: raw };
    });
    assert.equal(reply.text, "before\nafter\n");
    assert.equal(reply.output.text, "before\nafter\n");
    assert.deepEqual(reply.updates, {
      status: "complete",
      patches: [{ revision: 1, key: "a", label: "A", value: 1 }],
    });
  }
});

test("CCUI does not let inline backtick spans trap a following fence, is chunk-boundary invariant, and flags unclosed fences as incomplete", async () => {
  const inlineOk = await replayCcui(job => {
    const raw = "```inline```\n```ccui " + job + '\n{"key":"a","label":"A","value":2}\n```\nafter\n';
    return { deltas: [raw], text: raw };
  });
  assert.equal(inlineOk.text, "```inline```\nafter\n");
  assert.deepEqual(inlineOk.updates, {
    status: "complete",
    patches: [{ revision: 1, key: "a", label: "A", value: 2 }],
  });

  // Reviewer repro: inline code exceeding maxMarker (96) split before its closing backticks must match whole-string parsing.
  const longInlineHead = "```" + "a".repeat(120);
  const longInlineSplitModes = [
    raw => [raw],
    raw => [longInlineHead, raw.slice(longInlineHead.length)],
    raw => [longInlineHead, "```\n", raw.slice(longInlineHead.length + 4)],
    raw => raw.match(/[\s\S]{1,5}/g),
    raw => [...raw],
  ];
  for (const split of longInlineSplitModes) {
    const reply = await replayCcui(job => {
      const raw = `${longInlineHead}\`\`\`\n\`\`\`ccui ${job}\n{"key":"a","label":"A","value":9}\n\`\`\`\nafter\n`;
      return { deltas: split(raw), text: raw };
    });
    const expectedText = `${longInlineHead}\`\`\`\nafter\n`;
    assert.equal(reply.text, expectedText);
    assert.equal(reply.output.text, expectedText);
    assert.deepEqual(reply.updates, {
      status: "complete",
      patches: [{ revision: 1, key: "a", label: "A", value: 9 }],
    });
  }

  // Long (> maxMarker) ordinary backtick fence opening & closing, plus closing fence with > maxMarker trailing spaces.
  const longFence = "`".repeat(100);
  for (const split of [raw => [raw], raw => [raw.slice(0, 97), raw.slice(97)], raw => raw.match(/[\s\S]{1,13}/g)]) {
    let nestedJob;
    const nested = await replayCcui(job => {
      nestedJob = job;
      const raw = `${longFence}md\n\`\`\`ccui ${job}\n{"key":"ignored","label":"Ignored","value":1}\n\`\`\`\n${longFence}\n\`\`\`ccui ${job}\n{"key":"real","label":"Real","value":4}\n\`\`\`\ndone\n`;
      return { deltas: split(raw), text: raw };
    });
    const expected = `${longFence}md\n\`\`\`ccui ${nestedJob}\n{"key":"ignored","label":"Ignored","value":1}\n\`\`\`\n${longFence}\ndone\n`;
    assert.equal(nested.text, expected);
    assert.equal(nested.output.text, expected);
    assert.deepEqual(nested.updates, {
      status: "complete",
      patches: [{ revision: 1, key: "real", label: "Real", value: 4 }],
    });

    const trailingSpaces = " ".repeat(110);
    const spacedClose = await replayCcui(job => {
      const raw = `\`\`\`md\nexample\n\`\`\`${trailingSpaces}\n\`\`\`ccui ${job}\n{"key":"after_space","label":"After space","value":6}\n\`\`\`\nend\n`;
      return { deltas: split(raw), text: raw };
    });
    const expectedSpaced = `\`\`\`md\nexample\n\`\`\`${trailingSpaces}\nend\n`;
    assert.equal(spacedClose.text, expectedSpaced);
    assert.equal(spacedClose.output.text, expectedSpaced);
    assert.deepEqual(spacedClose.updates, {
      status: "complete",
      patches: [{ revision: 1, key: "after_space", label: "After space", value: 6 }],
    });
  }

  // Long CCUI opening fences: exact maxMarker (96) is always parsed; > maxMarker is consistently treated as ordinary Markdown regardless of chunk splits.
  const longHeaderSplits = [
    raw => [raw],
    raw => [raw.slice(0, 44), raw.slice(44)],
    raw => [raw.slice(0, 50), raw.slice(50)],
    raw => [raw.slice(0, 96), raw.slice(96)],
    raw => [raw.slice(0, 97), raw.slice(97)],
    raw => raw.match(/[\s\S]{1,5}/g),
    raw => [...raw],
  ];
  for (const split of longHeaderSplits) {
    // Exactly 96 chars: 8 ("```ccui ") + 36 (uuid) + 52 spaces = 96.
    const exact96 = await replayCcui(job => {
      const raw = `\`\`\`ccui ${job}${" ".repeat(52)}\n{"key":"b96","label":"B96","value":96}\n\`\`\`\nok\n`;
      return { deltas: split(raw), text: raw };
    });
    assert.equal(exact96.text, "ok\n");
    assert.equal(exact96.output.text, "ok\n");
    assert.deepEqual(exact96.updates, {
      status: "complete",
      patches: [{ revision: 1, key: "b96", label: "B96", value: 96 }],
    });

    // Over 96 chars via trailing spaces (104 chars) and via long backtick fence (101 chars): stream, snapshot, and panel must stay identical.
    for (const makeRaw of [
      job => `\`\`\`ccui ${job}${" ".repeat(60)}\n{"key":"over","label":"Over","value":97}\n\`\`\`\nend\n`,
      job => `${"`".repeat(60)}ccui ${job}\n{"key":"over","label":"Over","value":97}\n${"`".repeat(60)}\nend\n`,
      job => `\`\`\`ccui${" ".repeat(95)}\n{"job":"${job}","key":"over","label":"Over","value":97}\n\`\`\`\nend\n`,
    ]) {
      let rawText;
      const over = await replayCcui(job => {
        rawText = makeRaw(job);
        return { deltas: split(rawText), text: rawText };
      });
      assert.equal(over.text, rawText);
      assert.equal(over.output.text, rawText);
      assert.deepEqual(over.updates, { status: "live", patches: [] });
    }
  }

  // Unclosed CCUI opening header at EOF (no trailing newline) must warn identically whether whole or split.
  for (const split of [raw => [raw], raw => [raw.slice(0, 12), raw.slice(12)]]) {
    const eofOpen = await replayCcui(job => {
      const raw = "```ccui " + job;
      return { deltas: split(raw), text: raw };
    });
    assert.equal(eofOpen.text, "");
    assert.equal(eofOpen.output.text, "");
    assert.equal(eofOpen.updates.status, "incomplete");
    assert.equal(eofOpen.updates.unclosed, true);
  }

  // 4-space indentation is not a CommonMark closing fence, leaving the block unclosed.
  const unclosed = await replayCcui(job => {
    const raw = "before\n```ccui " + job + '\n{"key":"a","label":"A","value":3}\n    ```\nafter\n';
    return { deltas: raw.match(/[\s\S]{1,7}/g), text: raw };
  });
  assert.equal(unclosed.text, "before\n");
  assert.equal(unclosed.updates.status, "incomplete");
  assert.equal(unclosed.updates.unclosed, true);
  assert.equal(unclosed.updates.patches[0].value, 3);
  assert.ok(unclosed.updates.ignored >= 1);
});

test("CCUI keeps latest values when reusing a key over 64 times and reports truncation past 64 unique keys", () => {
  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Progress" });
  const projection = panels.projection();
  const lines = Array.from({ length: 70 }, (_, i) => JSON.stringify({ key: "progress", label: "Progress", value: i })).join("\n");
  const raw = "```ccui " + job + "\n" + lines + "\n```\nDone.";
  assert.equal(projection.event("response.output_text.delta", { delta: raw }).delta, "Done.");
  projection.finish("complete");
  assert.deepEqual(panels.read(job, 0), {
    status: "complete",
    patches: [{ revision: 70, key: "progress", label: "Progress", value: 69 }],
  });
  assert.deepEqual(panels.read(job, 70), { status: "complete", patches: [] });

  const { job: wideJob } = panels.open({ title: "Many rows" });
  const wideProjection = panels.projection();
  const wideLines = Array.from({ length: 65 }, (_, i) => JSON.stringify({ key: `metric_${i}`, label: `M${i}`, value: i })).join("\n");
  wideProjection.event("response.output_text.delta", { delta: "```ccui " + wideJob + "\n" + wideLines + "\n```\n" });
  wideProjection.finish("complete");
  const wideState = panels.read(wideJob, 0);
  assert.equal(wideState.status, "complete");
  assert.equal(wideState.patches.length, 64);
  assert.equal(wideState.truncated, true);
  assert.equal(wideState.dropped, 1);
});

test("CCUI accepts realistic keys and large numbers, discloses generic rules without hardcoded examples, and reports ignored lines", async () => {
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  try {
    const res = await mcp(handler, "tools/call", { name: "open_panel", arguments: { title: "Budget" } });
    assert.match(res.content[0].text, /"key", "label", and "value"/);
    assert.match(res.content[0].text, /64 unique keys/);
    assert.match(res.content[0].text, /1000000000000/);
    assert.doesNotMatch(res.content[0].text, /unit_price|\b38\b/);

    const calcRes = await mcp(handler, "tools/call", {
      name: "open_panel",
      arguments: {
        title: "Annualized cost",
        range: { label: "Months", min: 1, max: 12, step: 1, value: 6 },
        calculation: { label: "Annual spend", metricKey: "monthly_cost", operation: "multiply" },
      },
    });
    assert.match(calcRes.content[0].text, /"monthly_cost"/);
    assert.doesNotMatch(calcRes.content[0].text, /unit_price|\b38\b/);
  } finally { handler.cleanup?.(); }

  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Revenue" });
  const projection = panels.projection();
  const raw = [
    "```ccui " + job,
    '{"key":"unit-price","label":"  Unit Price  ","value":1000001}',
    "",
    "not-json",
    '{"key":"bad key","label":"Bad","value":1}',
    '{"key":"huge","label":"Too big","value":1000000000001}',
    '{"job":"00000000-0000-0000-0000-000000000000","key":"other","label":"Other","value":5}',
    "```",
  ].join("\n") + "\n";
  projection.event("response.output_text.delta", { delta: raw });
  projection.finish("complete");
  assert.deepEqual(panels.read(job, 0), {
    status: "complete",
    ignored: 4,
    patches: [{ revision: 1, key: "unit-price", label: "Unit Price", value: 1000001 }],
  });
});

test("CCUI aligns non-stepped range initial values using exact decimal math and notifies the caller", async () => {
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  try {
    const aligned = await call("open_panel", {
      title: "Aligned",
      range: { label: "Count", min: 0, max: 10, step: 3, value: 4 },
    });
    assert.equal(aligned.structuredContent.range.value, 3);
    assert.match(aligned.content[0].text, /aligned from 4 to 3/i);
    assert.match(aligned.content[0].text, /Maximum selectable slider value is 9/i);

    const tieUp = await call("open_panel", {
      title: "Halfway tie",
      range: { label: "Count", min: 0, max: 10, step: 3, value: 4.5 },
    });
    assert.equal(tieUp.structuredContent.range.value, 6);

    const clampedMax = await call("open_panel", {
      title: "Clamped max",
      range: { label: "Count", min: 0, max: 10, step: 3, value: 10 },
    });
    assert.equal(clampedMax.structuredContent.range.value, 9);

    const neg = await call("open_panel", {
      title: "Negative",
      range: { label: "Delta", min: -10, max: 10, step: 3, value: -2 },
    });
    assert.equal(neg.structuredContent.range.value, -1);

    const exactDecimal = await call("open_panel", {
      title: "Decimal",
      range: { label: "Rate", min: 0.1, max: 1, step: 0.1, value: 0.3 },
    });
    assert.equal(exactDecimal.structuredContent.range.value, 0.3);
    assert.doesNotMatch(exactDecimal.content[0].text, /aligned from/i);
    assert.doesNotMatch(exactDecimal.content[0].text, /Maximum selectable/i);

    const offsetDecimal = await call("open_panel", {
      title: "Offset decimal",
      range: { label: "Offset", min: 0.05, max: 0.95, step: 0.1, value: 0.25 },
    });
    assert.equal(offsetDecimal.structuredContent.range.value, 0.25);
    assert.doesNotMatch(offsetDecimal.content[0].text, /aligned from/i);
  } finally { handler.cleanup?.(); }
});

test("CCUI streams and filters updates on Chat Completions-bridged Codex routes (streaming and JSON)", async () => {
  const chatChunk = payload => new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
  const doneChunk = new TextEncoder().encode("data: [DONE]\n\n");
  let mode = "stream";
  let rawText = "";
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    chatCompletionsFn: async () => {
      if (mode === "json") {
        return new Response(JSON.stringify({
          id: "chatcmpl_ccui_json",
          model: "gpt-4o",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: rawText } }],
        }), { headers: { "content-type": "application/json" } });
      }
      const chunks = rawText.match(/[\s\S]{1,7}/g) || [];
      return new Response(new ReadableStream({
        start(controller) {
          for (const content of chunks) {
            controller.enqueue(chatChunk({
              id: "chatcmpl_ccui_stream",
              model: "gpt-4o",
              choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
            }));
          }
          controller.enqueue(chatChunk({
            id: "chatcmpl_ccui_stream",
            model: "gpt-4o",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          }));
          controller.enqueue(doneChunk);
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  try {
    const { structuredContent: { job: streamJob } } = await call("open_panel", { title: "Chat stream" });
    rawText = "Intro.\n```ccui " + streamJob + '\n{"key":"unit-price","label":"Unit price","value":42}\n  ```\n`npm test`';
    mode = "stream";
    const streamReply = await invoke(handler, "/v1/responses", { model: "gpt-4o", stream: true, input: "Quote?" },
      { originator: "codex_desktop" });
    assert.equal(streamReply.status, 200);
    const wire = streamReply.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    assert.equal(wire.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join(""), "Intro.\n`npm test`");
    assert.equal(wire.find(e => e.type === "response.completed").response.output[0].content[0].text, "Intro.\n`npm test`");
    assert.ok(wire.every((event, index) => !index || event.sequence_number > wire[index - 1].sequence_number));
    assert.deepEqual((await call("read_updates", { job: streamJob, since: 0 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 1, key: "unit-price", label: "Unit price", value: 42 }],
    });

    const { structuredContent: { job: jsonJob } } = await call("open_panel", { title: "Chat JSON" });
    rawText = "Before.\n```ccui " + jsonJob + '\n{"key":"tax","label":"Tax","value":7.5}\n```\nAfter.';
    mode = "json";
    const jsonReply = await invoke(handler, "/v1/responses", { model: "gpt-4o", stream: false, input: "Tax?" },
      { originator: "codex_desktop" });
    assert.equal(jsonReply.status, 200);
    const parsed = JSON.parse(jsonReply.text);
    assert.equal(parsed.output[0].content[0].text, "Before.\nAfter.");
    assert.deepEqual((await call("read_updates", { job: jsonJob, since: 0 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 1, key: "tax", label: "Tax", value: 7.5 }],
    });
  } finally { handler.cleanup?.(); }
});

test("CCUI stays live across intermediate client tool calls and closes cleanly on the final answer", async () => {
  const turns = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => {
      const events = turns.shift();
      return new Response(new ReadableStream({
        start(controller) {
          events.forEach((event, sequence_number) => controller.enqueue(sse({ ...event, sequence_number })));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  try {
    // Scenario 1: Turn 1 updates panel + calls a tool; unrelated chat finishes; Turn 2 updates panel + finishes.
    const { structuredContent: { job } } = await call("open_panel", { title: "Multi-step" });
    const msg1Raw = "Checking data...\n```ccui " + job + '\n{"key":"estimate","label":"Estimate","value":50}\n```\n';
    const msg1Item = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: msg1Raw }] };
    const call1Item = { id: "fc_1", type: "function_call", call_id: "call_step_1", name: "lookup", arguments: "{}", status: "completed" };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: msg1Raw },
      { type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text: msg1Raw },
      { type: "response.output_item.done", output_index: 0, item: msg1Item },
      { type: "response.output_item.done", output_index: 1, item: call1Item },
      { type: "response.completed", response: { id: "resp_turn_1", status: "completed", output: [msg1Item, call1Item] } },
    ]);

    const r1 = await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Analyze" },
      { originator: "codex_desktop", session_id: "sess_s1" });
    assert.equal(r1.status, 200);
    assert.deepEqual((await call("read_updates", { job, since: 0 })).structuredContent, {
      status: "live",
      patches: [{ revision: 1, key: "estimate", label: "Estimate", value: 50 }],
    });

    // Unrelated conversation finishes without touching the active panel.
    const otherItem = { id: "msg_other", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hi" }] };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_other", output_index: 0, content_index: 0, delta: "Hi" },
      { type: "response.completed", response: { id: "resp_other", status: "completed", output: [otherItem] } },
    ]);
    await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Unrelated" },
      { originator: "codex_desktop", session_id: "sess_other" });
    assert.equal((await call("read_updates", { job, since: 1 })).structuredContent.status, "live");

    // Continuation turn sends tool output in the same session, updates the same key, and finishes.
    const msg2Raw = "```ccui " + job + '\n{"key":"estimate","label":"Final Estimate","value":75}\n```\nDone.';
    const msg2Item = { id: "msg_2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: msg2Raw }] };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_2", output_index: 0, content_index: 0, delta: msg2Raw },
      { type: "response.output_text.done", item_id: "msg_2", output_index: 0, content_index: 0, text: msg2Raw },
      { type: "response.output_item.done", output_index: 0, item: msg2Item },
      { type: "response.completed", response: { id: "resp_turn_2", status: "completed", output: [msg2Item] } },
    ]);
    const r2 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_step_1", output: "{\"ok\":true}" }],
    }, { originator: "codex_desktop", session_id: "sess_s1" });
    assert.equal(r2.status, 200);
    assert.doesNotMatch(r2.text, /ccui |Final Estimate/);
    assert.deepEqual((await call("read_updates", { job, since: 1 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 2, key: "estimate", label: "Final Estimate", value: 75 }],
    });

    // Scenario 2: Continuation turn emits prose only (no second ccui fence) and still closes the panel.
    const { structuredContent: { job: job2 } } = await call("open_panel", { title: "Prose finish" });
    const j2Raw = "```ccui " + job2 + '\n{"key":"v","label":"V","value":10}\n```\n';
    const j2Msg = { id: "msg_j2_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: j2Raw }] };
    const j2Call = { id: "fc_j2", type: "function_call", call_id: "call_j2_1", name: "verify", arguments: "{}", status: "completed" };
    const j2Final = { id: "msg_j2_2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Verified." }] };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_j2_1", output_index: 0, content_index: 0, delta: j2Raw },
      { type: "response.completed", response: { id: "resp_j2_1", status: "completed", output: [j2Msg, j2Call] } },
    ]);
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_j2_2", output_index: 0, content_index: 0, delta: "Verified." },
      { type: "response.completed", response: { id: "resp_j2_2", status: "completed", output: [j2Final] } },
    ]);
    await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Start" },
      { originator: "codex_desktop", session_id: "sess_s2" });
    assert.equal((await call("read_updates", { job: job2, since: 0 })).structuredContent.status, "live");
    await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_j2_1", output: "ok" }],
    }, { originator: "codex_desktop", session_id: "sess_s2" });
    assert.equal((await call("read_updates", { job: job2, since: 1 })).structuredContent.status, "complete");
  } finally { handler.cleanup?.(); }
});

test("CCUI isolates tool call_id continuation by verified session and source across interleaved conversations", async () => {
  const turns = [];
  const nextSse = () => {
    const events = turns.shift();
    return new Response(new ReadableStream({
      start(controller) {
        events.forEach((event, sequence_number) => controller.enqueue(sse({ ...event, sequence_number })));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
  };
  const makeProvider = (id, profile) => ({
    id,
    profileId: () => profile,
    compatibility: {},
    selectModel: (_body, { upstreamModel }) => ({ upstreamModel, forceResponses: true }),
    route: () => ({ protocol: "openai-responses", profile }),
    applyRequestPolicies: () => {},
    registry: { models: [] },
    client: {
      responses: async () => nextSse(),
      responsesCompact: async () => nextSse(),
      chatCompletions: async () => nextSse(),
      getCachedModelEndpoints: () => ["/responses"],
    },
  });
  const providerA = makeProvider("github", "github:codex:acct-a");
  const providerB = makeProvider("m365", "m365:codex:acct-b");
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    providerRuntime: {
      current: req => req.headers["x-test-provider"] === "b" ? providerB : providerA,
      resolveCodex: (_body, req) => req.headers["x-test-provider"] === "b" ? providerB : providerA,
      selection: () => ({ m365: {} }),
      validateConversation: () => {},
      snapshot: () => ({ codex_provider: "github", connections: { providers: [] } }),
      busy: () => false,
    },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  const send = async (body, headers) => {
    const reply = await invoke(handler, "/v1/responses", body, headers);
    assert.equal(reply.status, 200);
    return reply;
  };
  try {
    // Session A on provider A opens a panel and pauses waiting for call_1.
    const { structuredContent: { job: jobA } } = await call("open_panel", { title: "Session A panel" });
    const aRaw = "```ccui " + jobA + '\n{"key":"step","label":"Step","value":1}\n```\n';
    const aMsg1 = { id: "msg_a1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: aRaw }] };
    const aCall = { id: "fc_a1", type: "function_call", call_id: "call_1", name: "lookup", arguments: "{}", status: "completed" };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_a1", output_index: 0, content_index: 0, delta: aRaw },
      { type: "response.completed", response: { id: "resp_a1", status: "completed", output: [aMsg1, aCall] } },
    ]);
    await send({ model: "gpt-6.2-sol", stream: true, input: "Start A" },
      { originator: "codex_desktop", session_id: "sess_a" });
    assert.deepEqual((await call("read_updates", { job: jobA, since: 0 })).structuredContent, {
      status: "live",
      patches: [{ revision: 1, key: "step", label: "Step", value: 1 }],
    });

    // Session B (different session_id, same provider A) also receives call_1, submits output for call_1, and finishes.
    const bCall = { id: "fc_b1", type: "function_call", call_id: "call_1", name: "lookup", arguments: "{}", status: "completed" };
    const bDone = { id: "msg_b2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "B done" }] };
    turns.push([{ type: "response.completed", response: { id: "resp_b1", status: "completed", output: [bCall] } }]);
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_b2", output_index: 0, content_index: 0, delta: "B done" },
      { type: "response.completed", response: { id: "resp_b2", status: "completed", output: [bDone] } },
    ]);
    await send({ model: "gpt-6.2-sol", stream: true, input: "Start B" },
      { originator: "codex_desktop", session_id: "sess_b" });
    await send({
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_1", output: "b result" }],
    }, { originator: "codex_desktop", session_id: "sess_b" });
    assert.equal((await call("read_updates", { job: jobA, since: 1 })).structuredContent.status, "live");

    // Anonymous request (no session_id) with call_1 also cannot hijack Session A's panel.
    const anonDone = { id: "msg_anon", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Anon" }] };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_anon", output_index: 0, content_index: 0, delta: "Anon" },
      { type: "response.completed", response: { id: "resp_anon", status: "completed", output: [anonDone] } },
    ]);
    await send({
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_1", output: "anon result" }],
    }, { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobA, since: 1 })).structuredContent.status, "live");

    // Same session_id on a different provider/source (provider B) with call_1 also cannot hijack Session A's panel.
    const otherSourceDone = { id: "msg_pb", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Provider B" }] };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_pb", output_index: 0, content_index: 0, delta: "Provider B" },
      { type: "response.completed", response: { id: "resp_pb", status: "completed", output: [otherSourceDone] } },
    ]);
    await send({
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_1", output: "other source result" }],
    }, { originator: "codex_desktop", session_id: "sess_a", "x-test-provider": "b" });
    assert.equal((await call("read_updates", { job: jobA, since: 1 })).structuredContent.status, "live");

    // Only Session A on provider A answering call_1 closes Panel A cleanly.
    const aDone = { id: "msg_a2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "A done" }] };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_a2", output_index: 0, content_index: 0, delta: "A done" },
      { type: "response.completed", response: { id: "resp_a2", status: "completed", output: [aDone] } },
    ]);
    await send({
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_1", output: "a result" }],
    }, { originator: "codex_desktop", session_id: "sess_a" });
    assert.equal((await call("read_updates", { job: jobA, since: 1 })).structuredContent.status, "complete");

    // Without a session_id, bare call_id never auto-claims another anonymous request, whereas explicit previous_response_id on the same source does.
    const { structuredContent: { job: jobAnon } } = await call("open_panel", { title: "Anonymous stateful" });
    const anonRaw = "```ccui " + jobAnon + '\n{"key":"k","label":"K","value":2}\n```\n';
    const anonMsg = { id: "msg_an1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: anonRaw }] };
    const anonCall = { id: "fc_an1", type: "function_call", call_id: "call_shared", name: "lookup", arguments: "{}", status: "completed" };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_an1", output_index: 0, content_index: 0, delta: anonRaw },
      { type: "response.completed", response: { id: "resp_an1", status: "completed", output: [anonMsg, anonCall] } },
    ]);
    await send({ model: "gpt-6.2-sol", stream: true, input: "Anon start" },
      { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobAnon, since: 0 })).structuredContent.status, "live");

    turns.push([{ type: "response.completed", response: { id: "resp_an_other", status: "completed", output: [anonDone] } }]);
    await send({
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_shared", output: "collision" }],
    }, { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobAnon, since: 1 })).structuredContent.status, "live");

    turns.push([{ type: "response.completed", response: { id: "resp_an2", status: "completed", output: [anonDone] } }]);
    await send({
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_an1",
      input: [{ type: "function_call_output", call_id: "call_shared", output: "matched" }],
    }, { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobAnon, since: 1 })).structuredContent.status, "complete");

    // Shared prompt_cache_key is a cache grouping hint, never a session credential: two sessions sharing prompt_cache_key and call_id stay isolated.
    const { structuredContent: { job: jobCache } } = await call("open_panel", { title: "Shared cache key" });
    const cacheRaw = "```ccui " + jobCache + '\n{"key":"c","label":"C","value":5}\n```\n';
    const cacheMsg = { id: "msg_c1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: cacheRaw }] };
    const cacheCall = { id: "fc_c1", type: "function_call", call_id: "call_cache_1", name: "lookup", arguments: "{}", status: "completed" };
    turns.push([
      { type: "response.output_text.delta", item_id: "msg_c1", output_index: 0, content_index: 0, delta: cacheRaw },
      { type: "response.completed", response: { id: "resp_cache_a1", status: "completed", output: [cacheMsg, cacheCall] } },
    ]);
    await send({
      model: "gpt-6.2-sol",
      stream: true,
      prompt_cache_key: "shared_workspace_cache",
      input: "Cache session A",
    }, { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobCache, since: 0 })).structuredContent.status, "live");

    turns.push([{ type: "response.completed", response: { id: "resp_cache_b2", status: "completed", output: [bDone] } }]);
    await send({
      model: "gpt-6.2-sol",
      stream: true,
      prompt_cache_key: "shared_workspace_cache",
      input: [{ type: "function_call_output", call_id: "call_cache_1", output: "session b result" }],
    }, { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobCache, since: 1 })).structuredContent.status, "live");

    turns.push([{ type: "response.completed", response: { id: "resp_cache_a2", status: "completed", output: [aDone] } }]);
    await send({
      model: "gpt-6.2-sol",
      stream: true,
      prompt_cache_key: "shared_workspace_cache",
      previous_response_id: "resp_cache_a1",
      input: [{ type: "function_call_output", call_id: "call_cache_1", output: "session a result" }],
    }, { originator: "codex_desktop" });
    assert.equal((await call("read_updates", { job: jobCache, since: 1 })).structuredContent.status, "complete");

    // Empty/unverified sourceScope never auto-claims a live panel via bare call_id even with matching sessionId.
    const isolated = createCcuiPanels();
    const { job: unitJob } = isolated.open({ title: "Unverified source" });
    const p1 = isolated.projection({ sourceScope: "", sessionId: "session:s1", previousResponseId: null, answeredCallIds: null });
    p1.event("response.output_text.delta", { delta: "```ccui " + unitJob + '\n{"key":"x","label":"X","value":1}\n```\n' });
    p1.finish("live", { responseId: "resp_u1", pendingCallIds: new Set(["call_u1"]) });
    const p2 = isolated.projection({ sourceScope: "", sessionId: "session:s1", previousResponseId: null, answeredCallIds: new Set(["call_u1"]) });
    p2.finish("complete");
    assert.equal(isolated.read(unitJob, 0).status, "live");

    assert.equal(turns.length, 0);
  } finally { handler.cleanup?.(); }
});

test("CCUI still updates the same panel after releasing request bodies on Chat and Responses streams", async () => {
  const chatChunk = payload => new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
  const doneChunk = new TextEncoder().encode("data: [DONE]\n\n");

  // 1. Chat-bridged Codex stream: two turns (tool call + final answer) update the same panel while body is released on open.
  let chatController;
  let chatStreamReady;
  const nextChatStream = () => new Promise(resolve => { chatStreamReady = resolve; });
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    chatCompletionsFn: async () => new Response(new ReadableStream({
      start(controller) {
        chatController = controller;
        chatStreamReady?.();
      },
    }), { headers: { "content-type": "text/event-stream" } }),
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  try {
    const { structuredContent: { job: chatJob } } = await call("open_panel", { title: "Chat released body" });
    const turn1Ready = nextChatStream();
    const turn1Pending = invoke(handler, "/v1/responses", {
      model: "gpt-4o",
      stream: true,
      instructions: "Chat turn 1",
      input: "Run lookup",
    }, { originator: "codex_desktop", session_id: "sess_chat_rel" });
    await turn1Ready;

    chatController.enqueue(chatChunk({
      id: "chatcmpl_rel_1",
      model: "gpt-4o",
      choices: [{ index: 0, delta: { role: "assistant", content: "Checking...\n```ccui " + chatJob + '\n{"key":"estimate","label":"Estimate","value":50}\n' }, finish_reason: null }],
    }));
    chatController.enqueue(chatChunk({
      id: "chatcmpl_rel_1",
      model: "gpt-4o",
      choices: [{ index: 0, delta: { content: '{"key":"step","label":"Step","value":1}\n```\n' }, finish_reason: null }],
    }));
    chatController.enqueue(chatChunk({
      id: "chatcmpl_rel_1",
      model: "gpt-4o",
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: "call_chat_rel_1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
        finish_reason: null,
      }],
    }));
    chatController.enqueue(chatChunk({
      id: "chatcmpl_rel_1",
      model: "gpt-4o",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    }));
    chatController.enqueue(doneChunk);
    chatController.close();
    const turn1Reply = await turn1Pending;
    assert.equal(turn1Reply.status, 200);
    assert.deepEqual((await call("read_updates", { job: chatJob, since: 0 })).structuredContent, {
      status: "live",
      patches: [
        { revision: 1, key: "estimate", label: "Estimate", value: 50 },
        { revision: 2, key: "step", label: "Step", value: 1 },
      ],
    });

    const turn2Ready = nextChatStream();
    const turn2Pending = invoke(handler, "/v1/responses", {
      model: "gpt-4o",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_chat_rel_1", output: "{\"ok\":true}" }],
    }, { originator: "codex_desktop", session_id: "sess_chat_rel" });
    await turn2Ready;
    chatController.enqueue(chatChunk({
      id: "chatcmpl_rel_2",
      model: "gpt-4o",
      choices: [{ index: 0, delta: { role: "assistant", content: "```ccui " + chatJob + '\n{"key":"estimate","label":"Final Estimate","value":75}\n```\nAll done.' }, finish_reason: null }],
    }));
    chatController.enqueue(chatChunk({
      id: "chatcmpl_rel_2",
      model: "gpt-4o",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    }));
    chatController.enqueue(doneChunk);
    chatController.close();
    const turn2Reply = await turn2Pending;
    assert.equal(turn2Reply.status, 200);
    assert.doesNotMatch(turn2Reply.text, /ccui |Final Estimate/);
    assert.deepEqual((await call("read_updates", { job: chatJob, since: 2 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 3, key: "estimate", label: "Final Estimate", value: 75 }],
    });
  } finally {
    handler.cleanup?.();
  }

  // 2. Native Responses stream: release reqContext.body mid-stream and still update the same panel across turns.
  clearResponseHistoryForTests();
  try {
    const panels = createCcuiPanels();
    const { job: respJob } = panels.open({ title: "Responses released body" });
    const parent = prepareResponsesRequest({ model: "gpt-6.2-sol", input: "Start" }, { copilotBoundary: false });
    rememberResponseHistory(parent, {
      id: "resp_ccui_rel_parent",
      status: "completed",
      output: [{ type: "reasoning", encrypted_content: "opaque", summary: [] }],
    });

    const ctx1 = prepareResponsesRequest({
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_ccui_rel_parent",
      input: "Step 1",
    }, { copilotBoundary: false });
    ctx1.surface = "responses";
    const cont1 = extractCcuiRequestContinuation({
      sourceScope: "github:codex",
      sessionId: "session:resp_rel",
      previousResponseId: ctx1.historyParentId,
      input: ctx1.body.input,
    });
    let ctrl1;
    let firstWrite1Done;
    const firstWrite1 = new Promise(resolve => { firstWrite1Done = resolve; });
    const res1 = Object.assign(new EventEmitter(), {
      destroyed: false, writableEnded: false, headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      write() { firstWrite1Done?.(); return true; },
      end() { this.writableEnded = true; },
    });
    const pending1 = proxyCopilotResponses(ctx1, {}, res1, async () => new Response(new ReadableStream({
      start(c) { ctrl1 = c; },
    }), { headers: { "content-type": "text/event-stream" } }), {
      ccuiProjection: () => panels.projection(cont1),
    });

    await new Promise(resolve => setImmediate(resolve));
    ctrl1.enqueue(sse({ type: "response.created", sequence_number: 0, response: { id: "resp_rel_1", status: "in_progress", output: [] } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(ctx1.body, null, "encrypted Responses prelude retains body until first output");

    const part1A = "Working...\n```ccui " + respJob + '\n{"key":"phase","label":"Phase","value":1}\n';
    ctrl1.enqueue(sse({ type: "response.output_text.delta", sequence_number: 1, item_id: "msg_r1", output_index: 0, content_index: 0, delta: part1A }));
    await firstWrite1;
    assert.equal(ctx1.body, null, "Responses stream releases reqContext.body once first output closes retries");

    // Subsequent CCUI patch arrives AFTER reqContext.body === null and must still update the same panel.
    const part1B = '{"key":"phase","label":"Phase","value":2}\n```\n';
    ctrl1.enqueue(sse({ type: "response.output_text.delta", sequence_number: 2, item_id: "msg_r1", output_index: 0, content_index: 0, delta: part1B }));
    const msg1 = { id: "msg_r1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: part1A + part1B }] };
    const call1 = { id: "fc_r1", type: "function_call", call_id: "call_resp_rel_1", name: "lookup", arguments: "{}", status: "completed" };
    ctrl1.enqueue(sse({ type: "response.completed", sequence_number: 3, response: { id: "resp_rel_1", status: "completed", output: [msg1, call1] } }));
    ctrl1.close();
    assert.deepEqual(await pending1, { successful: true, compacted: false });
    assert.deepEqual(panels.read(respJob, 0), {
      status: "live",
      patches: [{ revision: 2, key: "phase", label: "Phase", value: 2 }],
    });

    // Continuation turn (non-retryable) releases reqContext.body immediately and still updates + closes the same panel.
    const ctx2 = prepareResponsesRequest({
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_resp_rel_1", output: "ok" }],
    }, { copilotBoundary: false });
    ctx2.surface = "responses";
    const cont2 = extractCcuiRequestContinuation({
      sourceScope: "github:codex",
      sessionId: "session:resp_rel",
      previousResponseId: null,
      input: ctx2.body.input,
    });
    let ctrl2;
    const res2 = Object.assign(new EventEmitter(), {
      destroyed: false, writableEnded: false, headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      write() { return true; },
      end() { this.writableEnded = true; },
    });
    const pending2 = proxyCopilotResponses(ctx2, {}, res2, async () => new Response(new ReadableStream({
      start(c) { ctrl2 = c; },
    }), { headers: { "content-type": "text/event-stream" } }), {
      ccuiProjection: () => panels.projection(cont2),
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ctx2.body, null, "non-retryable continuation releases reqContext.body immediately");

    const part2 = "```ccui " + respJob + '\n{"key":"phase","label":"Done","value":3}\n```\nFinished.';
    const msg2 = { id: "msg_r2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: part2 }] };
    ctrl2.enqueue(sse({ type: "response.output_text.delta", sequence_number: 0, item_id: "msg_r2", output_index: 0, content_index: 0, delta: part2 }));
    ctrl2.enqueue(sse({ type: "response.completed", sequence_number: 1, response: { id: "resp_rel_2", status: "completed", output: [msg2] } }));
    ctrl2.close();
    assert.deepEqual(await pending2, { successful: true, compacted: false });
    assert.deepEqual(panels.read(respJob, 2), {
      status: "complete",
      patches: [{ revision: 3, key: "phase", label: "Done", value: 3 }],
    });
  } finally {
    clearResponseHistoryForTests();
  }
});

test("CCUI finishes pre-output Responses failure retries cleanly on retry success and retry open failure", async () => {
  clearResponseHistoryForTests();
  const encryptedFailure = () => ({
    type: "response.failed",
    response: {
      id: "resp_ccui_preoutput_fail",
      status: "failed",
      output: [],
      error: { message: "Encrypted function output content could not be decrypted or decoded." },
    },
  });
  const sseResponse = events => new Response(new ReadableStream({
    async start(controller) {
      await new Promise(resolve => setImmediate(resolve));
      events.forEach((event, sequence_number) => controller.enqueue(sse({ ...event, sequence_number })));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });

  const script = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => {
      const next = script.shift();
      return typeof next === "function" ? next() : sseResponse(next);
    },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  try {
    // 1. Retry succeeds: Turn 1 leaves panel live with encrypted state; Turn 2 fails pre-output, finishes first CCUI attempt as retry, reclaims panel on retry, and completes cleanly.
    const { structuredContent: { job: retryJob } } = await call("open_panel", { title: "Pre-output retry" });
    const t1Raw = "Step 1.\n```ccui " + retryJob + '\n{"key":"stage","label":"Stage","value":1}\n```\n';
    const t1Msg = { id: "msg_rt1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: t1Raw }] };
    const t1Reason = { type: "reasoning", encrypted_content: "stale_enc_1", summary: [] };
    const t1Call = { id: "fc_rt1", type: "function_call", call_id: "call_rt_1", name: "lookup", arguments: "{}", status: "completed" };
    script.push([
      { type: "response.output_text.delta", item_id: "msg_rt1", output_index: 0, content_index: 0, delta: t1Raw },
      { type: "response.completed", response: { id: "resp_rt_parent_1", status: "completed", output: [t1Reason, t1Msg, t1Call] } },
    ]);
    const r1 = await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Start retry flow" },
      { originator: "codex_desktop", session_id: "sess_retry_ok" });
    assert.equal(r1.status, 200);
    assert.deepEqual((await call("read_updates", { job: retryJob, since: 0 })).structuredContent, {
      status: "live",
      patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
    });

    const t2Raw = "```ccui " + retryJob + '\n{"key":"stage","label":"Recovered","value":2}\n```\nRecovered reply.';
    const t2Msg = { id: "msg_rt2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: t2Raw }] };
    script.push([
      { type: "response.created", response: { id: "resp_rt_fail_1", status: "in_progress", output: [] } },
      encryptedFailure(),
    ]);
    script.push([
      { type: "response.output_text.delta", item_id: "msg_rt2", output_index: 0, content_index: 0, delta: t2Raw },
      { type: "response.completed", response: { id: "resp_rt_ok_2", status: "completed", output: [t2Msg] } },
    ]);
    const r2 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_rt_parent_1",
      input: [{ type: "function_call_output", call_id: "call_rt_1", output: "{\"ok\":true}" }],
    }, { originator: "codex_desktop", session_id: "sess_retry_ok" });
    assert.equal(r2.status, 200);
    assert.match(r2.text, /Recovered reply\./);
    assert.doesNotMatch(r2.text, /ccui |response\.failed/);
    assert.deepEqual((await call("read_updates", { job: retryJob, since: 0 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 2, key: "stage", label: "Recovered", value: 2 }],
    });

    // 2. Retry failure paths (thrown open error, HTTP non-2xx, 2xx non-SSE, and 2xx empty body) must all close the panel as "interrupted" instead of leaking "live".
    const retryFailureCases = [
      {
        label: "thrown open error",
        session: "sess_retry_throw",
        parentId: "resp_rf_parent_throw",
        callId: "call_rf_throw",
        retryReply: () => { throw new Error("retry upstream unavailable"); },
        assertReply: reply => {
          assert.equal(reply.status, 200);
          assert.match(reply.text, /retry upstream unavailable/);
        },
      },
      {
        label: "HTTP 503 non-2xx response",
        session: "sess_retry_503",
        parentId: "resp_rf_parent_503",
        callId: "call_rf_503",
        retryReply: () => Response.json({ error: { message: "upstream unavailable" } }, { status: 503 }),
        assertReply: reply => {
          assert.equal(reply.status, 503);
          assert.match(reply.text, /upstream unavailable/);
        },
      },
      {
        label: "HTTP 200 non-SSE Content-Type",
        session: "sess_retry_json_200",
        parentId: "resp_rf_parent_json_200",
        callId: "call_rf_json_200",
        retryReply: () => Response.json({ id: "not_sse", status: "completed", output: [] }, { status: 200 }),
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /upstream_stream_content_type_invalid/);
        },
      },
      {
        label: "HTTP 200 text/event-stream without body",
        session: "sess_retry_empty_200",
        parentId: "resp_rf_parent_empty_200",
        callId: "call_rf_empty_200",
        retryReply: () => new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }),
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /upstream_stream_body_missing/);
        },
      },
    ];

    for (const entry of retryFailureCases) {
      const { structuredContent: { job: failJob } } = await call("open_panel", { title: `Retry ${entry.label}` });
      const f1Raw = "```ccui " + failJob + '\n{"key":"stage","label":"Stage","value":1}\n```\n';
      const f1Msg = { id: `msg_${entry.callId}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: f1Raw }] };
      const f1Reason = { type: "reasoning", encrypted_content: `stale_${entry.callId}`, summary: [] };
      const f1Call = { id: `fc_${entry.callId}`, type: "function_call", call_id: entry.callId, name: "lookup", arguments: "{}", status: "completed" };
      script.push([
        { type: "response.output_text.delta", item_id: f1Msg.id, output_index: 0, content_index: 0, delta: f1Raw },
        { type: "response.completed", response: { id: entry.parentId, status: "completed", output: [f1Reason, f1Msg, f1Call] } },
      ]);
      await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: `Start ${entry.label}` },
        { originator: "codex_desktop", session_id: entry.session });
      assert.equal((await call("read_updates", { job: failJob, since: 0 })).structuredContent.status, "live", entry.label);

      script.push([
        { type: "response.created", response: { id: `fail_${entry.callId}`, status: "in_progress", output: [] } },
        encryptedFailure(),
      ]);
      script.push(entry.retryReply);
      const reply = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        previous_response_id: entry.parentId,
        input: [{ type: "function_call_output", call_id: entry.callId, output: "{\"ok\":true}" }],
      }, { originator: "codex_desktop", session_id: entry.session });
      entry.assertReply(reply);
      assert.equal((await call("read_updates", { job: failJob, since: 1 })).structuredContent.status, "interrupted", entry.label);
    }
    assert.equal(script.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("CCUI continuation fails cleanly to interrupted on pre-open Native Responses streaming and non-streaming failures", async () => {
  clearResponseHistoryForTests();
  const sseResponse = events => new Response(new ReadableStream({
    async start(controller) {
      await new Promise(resolve => setImmediate(resolve));
      events.forEach((event, sequence_number) => controller.enqueue(sse({ ...event, sequence_number })));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const jsonResponse = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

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
  const startLiveContinuation = async ({ title, session, parentId, callId, stream = true, withEncrypted = false }) => {
    const { structuredContent: { job } } = await call("open_panel", { title });
    const raw = "Step 1.\n```ccui " + job + '\n{"key":"stage","label":"Stage","value":1}\n```\n';
    const msg = { id: `msg_${callId}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: raw }] };
    const toolCall = { id: `fc_${callId}`, type: "function_call", call_id: callId, name: "lookup", arguments: "{}", status: "completed" };
    const output = [
      ...(withEncrypted ? [{ type: "reasoning", encrypted_content: `enc_${callId}`, summary: [] }] : []),
      msg,
      toolCall,
    ];
    if (stream) {
      script.push(sseResponse([
        { type: "response.output_text.delta", item_id: msg.id, output_index: 0, content_index: 0, delta: raw },
        { type: "response.completed", response: { id: parentId, status: "completed", output } },
      ]));
    } else {
      script.push(jsonResponse({ id: parentId, status: "completed", output }));
    }
    const r1 = await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream, input: `Start ${title}` },
      { originator: "codex_desktop", session_id: session });
    assert.equal(r1.status, 200);
    assert.deepEqual((await call("read_updates", { job, since: 0 })).structuredContent, {
      status: "live",
      patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
    });
    return job;
  };

  try {
    // 1. Native Responses streaming pre-open failures: throw, HTTP 503, HTTP 200 non-SSE, HTTP 200 missing body.
    const streamPreopenCases = [
      {
        label: "stream open throw",
        session: "sess_preopen_throw",
        parentId: "resp_preopen_throw",
        callId: "call_preopen_throw",
        failReply: () => { throw new Error("upstream connection refused"); },
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /upstream connection refused/);
        },
      },
      {
        label: "stream HTTP 503",
        session: "sess_preopen_503",
        parentId: "resp_preopen_503",
        callId: "call_preopen_503",
        failReply: () => jsonResponse({ error: { message: "service unavailable" } }, 503),
        assertReply: reply => {
          assert.equal(reply.status, 503);
          assert.match(reply.text, /service unavailable/);
        },
      },
      {
        label: "stream HTTP 200 non-SSE",
        session: "sess_preopen_nonsse",
        parentId: "resp_preopen_nonsse",
        callId: "call_preopen_nonsse",
        failReply: () => jsonResponse({ id: "not_sse", status: "completed", output: [] }, 200),
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /upstream_stream_content_type_invalid/);
        },
      },
      {
        label: "stream HTTP 200 missing body",
        session: "sess_preopen_nobody",
        parentId: "resp_preopen_nobody",
        callId: "call_preopen_nobody",
        failReply: () => new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }),
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /upstream_stream_body_missing/);
        },
      },
    ];

    for (const entry of streamPreopenCases) {
      const job = await startLiveContinuation({ ...entry, title: entry.label, stream: true });
      script.push(entry.failReply);
      const reply = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        previous_response_id: entry.parentId,
        input: [{ type: "function_call_output", call_id: entry.callId, output: '{"ok":true}' }],
      }, { originator: "codex_desktop", session_id: entry.session });
      entry.assertReply(reply);
      assert.deepEqual((await call("read_updates", { job, since: 0 })).structuredContent, {
        status: "interrupted",
        patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
      }, entry.label);
    }

    // 2. Native Responses non-streaming continuation failures: throw, HTTP 503, invalid JSON, and response.status === "failed".
    const nonStreamFailCases = [
      {
        label: "json open throw",
        session: "sess_json_throw",
        parentId: "resp_json_throw",
        callId: "call_json_throw",
        failReply: () => { throw new Error("json upstream timeout"); },
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /json upstream timeout/);
        },
      },
      {
        label: "json HTTP 503",
        session: "sess_json_503",
        parentId: "resp_json_503",
        callId: "call_json_503",
        failReply: () => jsonResponse({ error: { message: "json 503 unavailable" } }, 503),
        assertReply: reply => {
          assert.equal(reply.status, 503);
          assert.match(reply.text, /json 503 unavailable/);
        },
      },
      {
        label: "json invalid JSON",
        session: "sess_json_bad",
        parentId: "resp_json_bad",
        callId: "call_json_bad",
        failReply: () => jsonResponse("{broken json", 200),
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /ccdx_invalid_responses_response/);
        },
      },
      {
        label: "json status failed",
        session: "sess_json_failed",
        parentId: "resp_json_failed",
        callId: "call_json_failed",
        failReply: () => jsonResponse({
          id: "resp_json_failed_turn2",
          status: "failed",
          output: [],
          error: { message: "upstream generation failed" },
        }, 200),
        assertReply: reply => {
          assert.equal(reply.status, 200);
          assert.equal(JSON.parse(reply.text).status, "failed");
        },
      },
    ];

    for (const entry of nonStreamFailCases) {
      const job = await startLiveContinuation({ ...entry, title: entry.label, stream: false });
      script.push(entry.failReply);
      const reply = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: false,
        previous_response_id: entry.parentId,
        input: [{ type: "function_call_output", call_id: entry.callId, output: '{"ok":true}' }],
      }, { originator: "codex_desktop", session_id: entry.session });
      entry.assertReply(reply);
      assert.deepEqual((await call("read_updates", { job, since: 0 })).structuredContent, {
        status: "interrupted",
        patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
      }, entry.label);
    }

    // 3. Non-streaming internal failure retry (status === "failed" -> retry succeeds) must NOT prematurely interrupt the panel.
    const jsonRetryJob = await startLiveContinuation({
      title: "json retry ok",
      session: "sess_json_retry_ok",
      parentId: "resp_json_retry_parent",
      callId: "call_json_retry_ok",
      stream: false,
      withEncrypted: true,
    });
    script.push(jsonResponse({
      id: "resp_json_retry_fail",
      status: "failed",
      output: [],
      error: { message: "Encrypted function output content could not be decrypted or decoded." },
    }, 200));
    const jsonRecoveredRaw = "```ccui " + jsonRetryJob + '\n{"key":"stage","label":"Recovered","value":2}\n```\nJSON recovered.';
    script.push(jsonResponse({
      id: "resp_json_retry_ok",
      status: "completed",
      output: [{ id: "msg_jr2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: jsonRecoveredRaw }] }],
    }, 200));
    const jsonRetryReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      previous_response_id: "resp_json_retry_parent",
      input: [{ type: "function_call_output", call_id: "call_json_retry_ok", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_json_retry_ok" });
    assert.equal(jsonRetryReply.status, 200);
    assert.equal(JSON.parse(jsonRetryReply.text).output[0].content[0].text, "JSON recovered.");
    assert.deepEqual((await call("read_updates", { job: jsonRetryJob, since: 0 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 2, key: "stage", label: "Recovered", value: 2 }],
    });

    assert.equal(script.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("CCUI continuation fails cleanly to interrupted on Chat Completions fallback streaming and non-streaming failures", async () => {
  clearResponseHistoryForTests();
  const chatChunk = payload => new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
  const doneChunk = new TextEncoder().encode("data: [DONE]\n\n");
  const chatStreamResponse = (id, { content, toolCallId }) => new Response(new ReadableStream({
    start(controller) {
      if (content) {
        controller.enqueue(chatChunk({
          id,
          model: "gpt-4o",
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
        }));
      }
      if (toolCallId) {
        controller.enqueue(chatChunk({
          id,
          model: "gpt-4o",
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: toolCallId, type: "function", function: { name: "lookup", arguments: "{}" } }] },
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
      controller.enqueue(doneChunk);
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const chatJsonResponse = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

  const script = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    chatCompletionsFn: async () => {
      const next = script.shift();
      return typeof next === "function" ? next() : next;
    },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  const startLiveChatContinuation = async ({ title, session, callId, stream }) => {
    const { structuredContent: { job } } = await call("open_panel", { title });
    const raw = "Checking...\n```ccui " + job + '\n{"key":"step","label":"Step","value":1}\n```\n';
    if (stream) {
      script.push(chatStreamResponse(`chatcmpl_${callId}`, { content: raw, toolCallId: callId }));
    } else {
      script.push(chatJsonResponse({
        id: `chatcmpl_${callId}`,
        model: "gpt-4o",
        choices: [{
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: raw,
            tool_calls: [{ id: callId, type: "function", function: { name: "lookup", arguments: "{}" } }],
          },
        }],
      }));
    }
    const r1 = await invoke(handler, "/v1/responses", { model: "gpt-4o", stream, input: `Start ${title}` },
      { originator: "codex_desktop", session_id: session });
    assert.equal(r1.status, 200);
    assert.deepEqual((await call("read_updates", { job, since: 0 })).structuredContent, {
      status: "live",
      patches: [{ revision: 1, key: "step", label: "Step", value: 1 }],
    });
    return job;
  };

  try {
    const chatFailureCases = [
      {
        label: "chat stream throw",
        stream: true,
        session: "sess_chat_stream_throw",
        callId: "call_chat_st_throw",
        failReply: () => { throw new Error("chat stream upstream down"); },
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /chat stream upstream down/);
        },
      },
      {
        label: "chat stream HTTP 503",
        stream: true,
        session: "sess_chat_stream_503",
        callId: "call_chat_st_503",
        failReply: () => chatJsonResponse({ error: { message: "chat stream 503" } }, 503),
        assertReply: reply => {
          assert.equal(reply.status, 503);
          assert.match(reply.text, /chat stream 503/);
        },
      },
      {
        label: "chat stream HTTP 200 missing body",
        stream: true,
        session: "sess_chat_stream_nobody",
        callId: "call_chat_st_nobody",
        failReply: () => new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }),
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /upstream_stream_body_missing/);
        },
      },
      {
        label: "chat json throw",
        stream: false,
        session: "sess_chat_json_throw",
        callId: "call_chat_js_throw",
        failReply: () => { throw new Error("chat json upstream down"); },
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /chat json upstream down/);
        },
      },
      {
        label: "chat json HTTP 503",
        stream: false,
        session: "sess_chat_json_503",
        callId: "call_chat_js_503",
        failReply: () => chatJsonResponse({ error: { message: "chat json 503" } }, 503),
        assertReply: reply => {
          assert.equal(reply.status, 503);
          assert.match(reply.text, /chat json 503/);
        },
      },
      {
        label: "chat json invalid JSON",
        stream: false,
        session: "sess_chat_json_bad",
        callId: "call_chat_js_bad",
        failReply: () => chatJsonResponse("{not-json", 200),
        assertReply: reply => {
          assert.equal(reply.status, 502);
          assert.match(reply.text, /invalid JSON/i);
        },
      },
    ];

    for (const entry of chatFailureCases) {
      const job = await startLiveChatContinuation({ ...entry, title: entry.label });
      script.push(entry.failReply);
      const reply = await invoke(handler, "/v1/responses", {
        model: "gpt-4o",
        stream: entry.stream,
        input: [{ type: "function_call_output", call_id: entry.callId, output: '{"ok":true}' }],
      }, { originator: "codex_desktop", session_id: entry.session });
      entry.assertReply(reply);
      assert.deepEqual((await call("read_updates", { job, since: 0 })).structuredContent, {
        status: "interrupted",
        patches: [{ revision: 1, key: "step", label: "Step", value: 1 }],
      }, entry.label);
    }

    // Normal non-streaming Chat continuation still updates and closes cleanly.
    const okJob = await startLiveChatContinuation({
      title: "chat json ok",
      stream: false,
      session: "sess_chat_json_ok",
      callId: "call_chat_js_ok",
    });
    script.push(chatJsonResponse({
      id: "chatcmpl_js_ok_2",
      model: "gpt-4o",
      choices: [{
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: "```ccui " + okJob + '\n{"key":"step","label":"Done","value":2}\n```\nComplete.' },
      }],
    }));
    const okReply = await invoke(handler, "/v1/responses", {
      model: "gpt-4o",
      stream: false,
      input: [{ type: "function_call_output", call_id: "call_chat_js_ok", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_chat_json_ok" });
    assert.equal(okReply.status, 200);
    assert.equal(JSON.parse(okReply.text).output[0].content[0].text, "Complete.");
    assert.deepEqual((await call("read_updates", { job: okJob, since: 0 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 2, key: "step", label: "Done", value: 2 }],
    });

    // Client auto-retry after 503 on Chat fallback strips the terminal panel fence without extra patches.
    const chatRetryJob = await startLiveChatContinuation({
      title: "chat 503 retry",
      stream: true,
      session: "sess_chat_retry_503",
      callId: "call_chat_retry_503",
    });
    script.push(() => chatJsonResponse({ error: { message: "chat transient 503" } }, 503));
    const chat503Reply = await invoke(handler, "/v1/responses", {
      model: "gpt-4o",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_chat_retry_503", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_chat_retry_503" });
    assert.equal(chat503Reply.status, 503);
    assert.equal((await call("read_updates", { job: chatRetryJob, since: 0 })).structuredContent.status, "interrupted");

    script.push(chatStreamResponse("chatcmpl_retry_after_503", {
      content: "Chat retried.\n```ccui " + chatRetryJob + '\n{"key":"step","label":"Ignored","value":9}\n```\nDone.',
    }));
    const chatRetryReply = await invoke(handler, "/v1/responses", {
      model: "gpt-4o",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_chat_retry_503", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_chat_retry_503" });
    assert.equal(chatRetryReply.status, 200);
    const chatWire = chatRetryReply.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    assert.equal(chatWire.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join(""), "Chat retried.\nDone.");
    assert.equal(chatWire.find(e => e.type === "response.completed").response.output[0].content[0].text, "Chat retried.\nDone.");
    assert.deepEqual((await call("read_updates", { job: chatRetryJob, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [{ revision: 1, key: "step", label: "Step", value: 1 }],
    });

    assert.equal(script.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("CCUI pre-open failures stay isolated across sessions/sources and suppress terminal fences on client retry without patching", async () => {
  clearResponseHistoryForTests();
  const sseResponse = events => new Response(new ReadableStream({
    async start(controller) {
      await new Promise(resolve => setImmediate(resolve));
      events.forEach((event, sequence_number) => controller.enqueue(sse({ ...event, sequence_number })));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const scriptA = [];
  const scriptB = [];
  const nextFrom = queue => {
    const next = queue.shift();
    return typeof next === "function" ? next() : next;
  };
  const makeProvider = (id, profile, queue) => ({
    id,
    profileId: () => profile,
    compatibility: {},
    selectModel: (_body, { upstreamModel }) => ({ upstreamModel, forceResponses: true }),
    route: () => ({ protocol: "openai-responses", profile }),
    applyRequestPolicies: () => {},
    registry: { models: [] },
    client: {
      responses: async () => nextFrom(queue),
      responsesCompact: async () => nextFrom(queue),
      chatCompletions: async () => nextFrom(queue),
      getCachedModelEndpoints: () => ["/responses"],
    },
  });
  const providerA = makeProvider("github", "github:codex:acct-a", scriptA);
  const providerB = makeProvider("m365", "m365:codex:acct-b", scriptB);
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    providerRuntime: {
      current: req => req.headers["x-test-provider"] === "b" ? providerB : providerA,
      resolveCodex: (_body, req) => req.headers["x-test-provider"] === "b" ? providerB : providerA,
      selection: () => ({ m365: {} }),
      validateConversation: () => {},
      snapshot: () => ({ codex_provider: "github", connections: { providers: [] } }),
      busy: () => false,
    },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });

  try {
    // 1. Session A opens a live continuation panel waiting for call_iso_1.
    const { structuredContent: { job: jobA } } = await call("open_panel", { title: "Session A panel" });
    const rawA1 = "Step 1.\n```ccui " + jobA + '\n{"key":"stage","label":"Stage","value":1}\n```\n';
    const msgA1 = { id: "msg_iso_a1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: rawA1 }] };
    const callA1 = { id: "fc_iso_a1", type: "function_call", call_id: "call_iso_1", name: "lookup", arguments: "{}", status: "completed" };
    scriptA.push(sseResponse([
      { type: "response.output_text.delta", item_id: msgA1.id, output_index: 0, content_index: 0, delta: rawA1 },
      { type: "response.completed", response: { id: "resp_iso_a1", status: "completed", output: [msgA1, callA1] } },
    ]));
    const rA1 = await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Start A" },
      { originator: "codex_desktop", session_id: "sess_iso_a" });
    assert.equal(rA1.status, 200);
    assert.equal((await call("read_updates", { job: jobA, since: 0 })).structuredContent.status, "live");

    // 2. Brand-new panel opened via MCP (unclaimed) must NOT be interrupted by an unrelated failing request.
    const { structuredContent: { job: freshJob } } = await call("open_panel", { title: "Fresh MCP panel" });

    // Unrelated session B failing (503 and throw) must NOT interrupt jobA or freshJob.
    scriptA.push(() => Response.json({ error: { message: "other session 503" } }, { status: 503 }));
    const rOther503 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_iso_1", output: "other" }],
    }, { originator: "codex_desktop", session_id: "sess_iso_b" });
    assert.equal(rOther503.status, 503);
    assert.equal((await call("read_updates", { job: jobA, since: 1 })).structuredContent.status, "live");
    assert.equal((await call("read_updates", { job: freshJob, since: 0 })).structuredContent.status, "live");

    scriptA.push(() => { throw new Error("other session network fail"); });
    const rOtherThrow = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Unrelated request",
    }, { originator: "codex_desktop", session_id: "sess_iso_b" });
    assert.equal(rOtherThrow.status, 502);
    assert.equal((await call("read_updates", { job: jobA, since: 1 })).structuredContent.status, "live");
    assert.equal((await call("read_updates", { job: freshJob, since: 0 })).structuredContent.status, "live");

    // Same session_id on a different provider/source (provider B) failing with 503 must NOT interrupt jobA.
    scriptB.push(() => Response.json({ error: { message: "provider B 503" } }, { status: 503 }));
    const rOtherProvider = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ type: "function_call_output", call_id: "call_iso_1", output: "other provider" }],
    }, { originator: "codex_desktop", session_id: "sess_iso_a", "x-test-provider": "b" });
    assert.equal(rOtherProvider.status, 503);
    assert.equal((await call("read_updates", { job: jobA, since: 1 })).structuredContent.status, "live");

    // 3. Session A continuation hits HTTP 503 -> jobA transitions to "interrupted" (while freshJob stays "live").
    scriptA.push(() => Response.json({ error: { message: "transient 503" } }, { status: 503 }));
    const rA503 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_iso_a1",
      input: [{ type: "function_call_output", call_id: "call_iso_1", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_iso_a" });
    assert.equal(rA503.status, 503);
    assert.deepEqual((await call("read_updates", { job: jobA, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
    });
    assert.equal((await call("read_updates", { job: freshJob, since: 0 })).structuredContent.status, "live");

    // 4. Client auto-retry after 503 (streaming): emits a fence for interrupted jobA alongside an outer-fenced example,
    // an unknown UUID fence, and a legacy example. Only jobA's protocol fence is suppressed, and jobA receives zero extra patches.
    const outerExample = "````md\n```ccui " + jobA + "\nexample\n```\n````\n";
    const unknownFence = "```ccui 00000000-0000-0000-0000-000000000000\nexample\n```\n";
    const legacyExample = '```ccui\n{"key":"example"}\n```\n';
    const retryRaw = "Retried reply.\n"
      + "```ccui " + jobA + '\n{"key":"stage","label":"Should Not Patch","value":99}\nnot-json\n```\n'
      + outerExample + unknownFence + legacyExample
      + "End.";
    const expectedVisible = "Retried reply.\n" + outerExample + unknownFence + legacyExample + "End.";
    const retryPart = { type: "output_text", text: retryRaw, annotations: [] };
    const retryItem = { id: "msg_iso_retry", type: "message", role: "assistant", status: "completed", content: [retryPart] };
    const retryContent = { item_id: retryItem.id, output_index: 0, content_index: 0 };
    const retryChunks = retryRaw.match(/[\s\S]{1,11}/g);
    scriptA.push(sseResponse([
      ...retryChunks.map(delta => ({ type: "response.output_text.delta", ...retryContent, delta })),
      { type: "response.output_text.done", ...retryContent, text: retryRaw },
      { type: "response.content_part.done", ...retryContent, part: retryPart },
      { type: "response.output_item.done", output_index: 0, item: retryItem },
      { type: "response.completed", response: { id: "resp_iso_a2", status: "completed", output: [retryItem] } },
    ]));
    const rARetry = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_iso_a1",
      input: [{ type: "function_call_output", call_id: "call_iso_1", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_iso_a" });
    assert.equal(rARetry.status, 200);
    const wire = rARetry.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    assert.equal(wire.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join(""), expectedVisible);
    assert.equal(wire.find(e => e.type === "response.output_text.done").text, expectedVisible);
    assert.equal(wire.at(-1).response.output[0].content[0].text, expectedVisible);
    assert.doesNotMatch(expectedVisible, /Should Not Patch/);
    assert.deepEqual((await call("read_updates", { job: jobA, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
    });

    // 5. Client auto-retry (non-streaming) also suppresses terminal panel fence without mutating jobA,
    // while a brand-new panel opened via MCP before/during a turn can still be claimed and completed cleanly.
    const nonStreamRetryRaw = "Before.\n```ccui " + jobA + '\n{"key":"stage","label":"Ignored","value":100}\n```\n'
      + "```ccui " + freshJob + '\n{"key":"fresh","label":"Fresh","value":7}\n```\nAfter.';
    scriptA.push(Response.json({
      id: "resp_iso_a3",
      status: "completed",
      output: [{ id: "msg_iso_a3", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: nonStreamRetryRaw }] }],
    }));
    const rANonStream = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      input: "Follow-up",
    }, { originator: "codex_desktop", session_id: "sess_iso_a" });
    assert.equal(rANonStream.status, 200);
    assert.equal(JSON.parse(rANonStream.text).output[0].content[0].text, "Before.\nAfter.");
    assert.deepEqual((await call("read_updates", { job: jobA, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
    });
    assert.deepEqual((await call("read_updates", { job: freshJob, since: 0 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 1, key: "fresh", label: "Fresh", value: 7 }],
    });

    // 6. Another session cannot suppress Session A's terminal panel fence (scope isolation).
    const crossSessionRaw = "Cross.\n```ccui " + jobA + '\n{"key":"stage","label":"Other","value":5}\n```\nEnd.';
    scriptA.push(Response.json({
      id: "resp_iso_cross",
      status: "completed",
      output: [{ id: "msg_iso_cross", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: crossSessionRaw }] }],
    }));
    const rCross = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      input: "Other session",
    }, { originator: "codex_desktop", session_id: "sess_iso_b" });
    assert.equal(rCross.status, 200);
    assert.equal(JSON.parse(rCross.text).output[0].content[0].text, crossSessionRaw);

    // 7. Internal HTTP 400 compatibility retry inside openCopilotResponse does NOT prematurely interrupt a live continuation panel.
    const { structuredContent: { job: compatJob } } = await call("open_panel", { title: "Compat 400 retry" });
    const c1Raw = "Step 1.\n```ccui " + compatJob + '\n{"key":"stage","label":"Stage","value":1}\n```\n';
    const c1Msg = { id: "msg_compat_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: c1Raw }] };
    const c1Reason = { type: "reasoning", encrypted_content: "stale_compat_enc", summary: [] };
    const c1Call = { id: "fc_compat_1", type: "function_call", call_id: "call_compat_1", name: "lookup", arguments: "{}", status: "completed" };
    scriptA.push(sseResponse([
      { type: "response.output_text.delta", item_id: c1Msg.id, output_index: 0, content_index: 0, delta: c1Raw },
      { type: "response.completed", response: { id: "resp_compat_parent", status: "completed", output: [c1Reason, c1Msg, c1Call] } },
    ]));
    await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Start compat" },
      { originator: "codex_desktop", session_id: "sess_compat_400" });
    assert.equal((await call("read_updates", { job: compatJob, since: 0 })).structuredContent.status, "live");

    const c2Raw = "```ccui " + compatJob + '\n{"key":"stage","label":"Recovered","value":2}\n```\nCompat ok.';
    const c2Msg = { id: "msg_compat_2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: c2Raw }] };
    scriptA.push(Response.json({
      error: { message: "Encrypted function output content could not be decrypted or decoded." },
    }, { status: 400 }));
    scriptA.push(sseResponse([
      { type: "response.output_text.delta", item_id: c2Msg.id, output_index: 0, content_index: 0, delta: c2Raw },
      { type: "response.completed", response: { id: "resp_compat_2", status: "completed", output: [c2Msg] } },
    ]));
    const rCompat = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_compat_parent",
      input: [{ type: "function_call_output", call_id: "call_compat_1", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_compat_400" });
    assert.equal(rCompat.status, 200);
    assert.match(rCompat.text, /Compat ok\./);
    assert.doesNotMatch(rCompat.text, /ccui |Recovered/);
    assert.deepEqual((await call("read_updates", { job: compatJob, since: 0 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 2, key: "stage", label: "Recovered", value: 2 }],
    });

    assert.equal(scriptA.length, 0);
    assert.equal(scriptB.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }

  // 8. Brand-new panel opened via MCP during upstream open (when zero panels existed initially) is still claimable.
  let lateJob;
  const freshHandler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => {
      const opened = await mcp(freshHandler, "tools/call", { name: "open_panel", arguments: { title: "Late MCP panel" } });
      lateJob = opened.structuredContent.job;
      const raw = "```ccui " + lateJob + '\n{"key":"late","label":"Late","value":42}\n```\nLate done.';
      const msg = { id: "msg_late", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: raw }] };
      return sseResponse([
        { type: "response.output_text.delta", item_id: msg.id, output_index: 0, content_index: 0, delta: raw },
        { type: "response.completed", response: { id: "resp_late", status: "completed", output: [msg] } },
      ]);
    },
  });
  try {
    const rLate = await invoke(freshHandler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: "Open late" },
      { originator: "codex_desktop", session_id: "sess_late" });
    assert.equal(rLate.status, 200);
    assert.match(rLate.text, /Late done\./);
    assert.doesNotMatch(rLate.text, /ccui /);
    assert.deepEqual((await mcp(freshHandler, "tools/call", { name: "read_updates", arguments: { job: lateJob, since: 0 } })).structuredContent, {
      status: "complete",
      patches: [{ revision: 1, key: "late", label: "Late", value: 42 }],
    });
  } finally {
    freshHandler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

test("CCUI strips protocol fences from non-streaming failed Responses JSON and response history without patching panels", async () => {
  clearResponseHistoryForTests();
  const sseResponse = events => new Response(new ReadableStream({
    async start(controller) {
      await new Promise(resolve => setImmediate(resolve));
      events.forEach((event, sequence_number) => controller.enqueue(sse({ ...event, sequence_number })));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

  const script = [];
  const seenBodies = [];
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async (body) => {
      seenBodies.push(structuredClone(body));
      const next = script.shift();
      return typeof next === "function" ? next(body) : next;
    },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });
  const startLiveJsonContinuation = async ({ title, session, parentId, callId }) => {
    const { structuredContent: { job } } = await call("open_panel", { title });
    const raw = "Step 1.\n```ccui " + job + '\n{"key":"stage","label":"Stage","value":1}\n```\n';
    const msg = { id: `msg_${callId}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: raw }] };
    const toolCall = { id: `fc_${callId}`, type: "function_call", call_id: callId, name: "lookup", arguments: "{}", status: "completed" };
    script.push(jsonResponse({ id: parentId, status: "completed", output: [msg, toolCall], output_text: raw }));
    const reply = await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: false, input: `Start ${title}` },
      { originator: "codex_desktop", session_id: session });
    assert.equal(reply.status, 200);
    assert.deepEqual((await call("read_updates", { job, since: 0 })).structuredContent, {
      status: "live",
      patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
    });
    return job;
  };

  try {
    // 1. Failed JSON referencing an already-interrupted same-scope panel strips fences from client JSON and response history without mutating the panel.
    const interruptedJob = await startLiveJsonContinuation({
      title: "Failed JSON interrupted panel",
      session: "sess_fail_int",
      parentId: "resp_fail_int_p1",
      callId: "call_fail_int_1",
    });
    script.push(jsonResponse({ error: { message: "transient 503" } }, 503));
    const int503 = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      previous_response_id: "resp_fail_int_p1",
      input: [{ type: "function_call_output", call_id: "call_fail_int_1", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_fail_int" });
    assert.equal(int503.status, 503);
    assert.deepEqual((await call("read_updates", { job: interruptedJob, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
    });

    const failedIntRaw = "Partial.\n```ccui " + interruptedJob
      + '\n{"key":"stage","label":"ShouldNotPatch","value":99}\nnot-json\n```\nTail.';
    script.push(jsonResponse({
      id: "resp_fail_already_int",
      status: "failed",
      error: { message: "upstream generation failed" },
      output_text: failedIntRaw,
      output: [{
        id: "msg_fail_already_int",
        type: "message",
        role: "assistant",
        status: "incomplete",
        content: [{ type: "output_text", text: failedIntRaw }],
      }],
    }));
    const failedIntReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      previous_response_id: "resp_fail_int_p1",
      input: [{ type: "function_call_output", call_id: "call_fail_int_1", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_fail_int" });
    assert.equal(failedIntReply.status, 200);
    assert.doesNotMatch(failedIntReply.text, /ccui |ShouldNotPatch/);
    assert.ok(!failedIntReply.text.includes(interruptedJob));
    const failedIntBody = JSON.parse(failedIntReply.text);
    assert.equal(failedIntBody.status, "failed");
    assert.equal(failedIntBody.output[0].content[0].text, "Partial.\nTail.");
    assert.equal(failedIntBody.output_text, "Partial.\nTail.");
    assert.deepEqual((await call("read_updates", { job: interruptedJob, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
    });

    // Follow-up turn referencing the failed response via previous_response_id must not replay raw CCUI fences.
    seenBodies.length = 0;
    script.push(jsonResponse({
      id: "resp_fail_already_int_followup",
      status: "completed",
      output: [{ id: "msg_followup_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Recovered." }] }],
    }));
    const followupInt = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      previous_response_id: "resp_fail_already_int",
      input: "Continue after failure",
    }, { originator: "codex_desktop", session_id: "sess_fail_int" });
    assert.equal(followupInt.status, 200);
    assert.equal(seenBodies.length, 1);
    const replayedIntHistory = JSON.stringify(seenBodies[0].input);
    assert.match(replayedIntHistory, /Partial\.\\nTail\./);
    assert.doesNotMatch(replayedIntHistory, /ccui |ShouldNotPatch/);
    assert.ok(!replayedIntHistory.includes(interruptedJob));

    // Cross-session failed JSON must not suppress another session's terminal panel fence.
    const crossSessionFailRaw = "Cross.\n```ccui " + interruptedJob + '\n{"key":"stage","label":"Cross","value":5}\n```\nEnd.';
    script.push(jsonResponse({
      id: "resp_fail_cross_session",
      status: "failed",
      error: { message: "upstream generation failed" },
      output_text: crossSessionFailRaw,
      output: [{
        id: "msg_fail_cross",
        type: "message",
        role: "assistant",
        status: "incomplete",
        content: [{ type: "output_text", text: crossSessionFailRaw }],
      }],
    }));
    const crossFailReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      input: "Other session failed",
    }, { originator: "codex_desktop", session_id: "sess_fail_other" });
    assert.equal(crossFailReply.status, 200);
    assert.equal(JSON.parse(crossFailReply.text).output[0].content[0].text, crossSessionFailRaw);

    // 2a. Failed JSON referencing a pre-claimed live continuation panel strips fences, applies zero patches, transitions to interrupted, and keeps history clean.
    const liveContJob = await startLiveJsonContinuation({
      title: "Failed JSON live continuation",
      session: "sess_fail_live_cont",
      parentId: "resp_fail_live_p1",
      callId: "call_fail_live_1",
    });
    const failedLiveContRaw = "Before live.\n```ccui " + liveContJob
      + '\n{"key":"stage","label":"ShouldNotApply","value":2}\nnot-json\n```\nAfter live.';
    script.push(jsonResponse({
      id: "resp_fail_live_cont",
      status: "failed",
      error: { message: "upstream generation failed" },
      output_text: failedLiveContRaw,
      output: [{
        id: "msg_fail_live_cont",
        type: "message",
        role: "assistant",
        status: "incomplete",
        content: [{ type: "output_text", text: failedLiveContRaw }],
      }],
    }));
    const failedLiveContReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      previous_response_id: "resp_fail_live_p1",
      input: [{ type: "function_call_output", call_id: "call_fail_live_1", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_fail_live_cont" });
    assert.equal(failedLiveContReply.status, 200);
    assert.doesNotMatch(failedLiveContReply.text, /ccui |ShouldNotApply/);
    assert.ok(!failedLiveContReply.text.includes(liveContJob));
    const failedLiveContBody = JSON.parse(failedLiveContReply.text);
    assert.equal(failedLiveContBody.status, "failed");
    assert.equal(failedLiveContBody.output[0].content[0].text, "Before live.\nAfter live.");
    assert.equal(failedLiveContBody.output_text, "Before live.\nAfter live.");
    assert.deepEqual((await call("read_updates", { job: liveContJob, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [{ revision: 1, key: "stage", label: "Stage", value: 1 }],
    });

    seenBodies.length = 0;
    script.push(jsonResponse({
      id: "resp_fail_live_cont_followup",
      status: "completed",
      output: [{ id: "msg_followup_2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done." }] }],
    }));
    const followupLiveCont = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      previous_response_id: "resp_fail_live_cont",
      input: "Follow up after live failure",
    }, { originator: "codex_desktop", session_id: "sess_fail_live_cont" });
    assert.equal(followupLiveCont.status, 200);
    assert.equal(seenBodies.length, 1);
    const replayedLiveContHistory = JSON.stringify(seenBodies[0].input);
    assert.match(replayedLiveContHistory, /Before live\.\\nAfter live\./);
    assert.doesNotMatch(replayedLiveContHistory, /ccui |ShouldNotApply/);
    assert.ok(!replayedLiveContHistory.includes(liveContJob));

    // 2b. Failed JSON with an unclosed fence referencing an unclaimed fresh live panel strips fences without patching or setting unclosed,
    // transitions that panel to interrupted, keeps unrelated live panels untouched, and keeps response history clean.
    const { structuredContent: { job: freshLiveJob } } = await call("open_panel", { title: "Fresh live failed JSON" });
    const { structuredContent: { job: unrelatedLiveJob } } = await call("open_panel", { title: "Unrelated live panel" });
    const failedFreshRaw = "Intro.\n```ccui " + freshLiveJob + '\n{"key":"fresh","label":"FreshLeak","value":99}';
    script.push(jsonResponse({
      id: "resp_fail_live_fresh",
      status: "failed",
      error: { message: "upstream generation failed" },
      output_text: failedFreshRaw,
      output: [{
        id: "msg_fail_live_fresh",
        type: "message",
        role: "assistant",
        status: "incomplete",
        content: [{ type: "output_text", text: failedFreshRaw }],
      }],
    }));
    const failedFreshReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      input: "Fresh panel fail",
    }, { originator: "codex_desktop", session_id: "sess_fail_fresh" });
    assert.equal(failedFreshReply.status, 200);
    assert.doesNotMatch(failedFreshReply.text, /ccui |FreshLeak/);
    assert.ok(!failedFreshReply.text.includes(freshLiveJob));
    const failedFreshBody = JSON.parse(failedFreshReply.text);
    assert.equal(failedFreshBody.status, "failed");
    assert.equal(failedFreshBody.output[0].content[0].text, "Intro.\n");
    assert.equal(failedFreshBody.output_text, "Intro.\n");
    assert.deepEqual((await call("read_updates", { job: freshLiveJob, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [],
    });
    assert.deepEqual((await call("read_updates", { job: unrelatedLiveJob, since: 0 })).structuredContent, {
      status: "live",
      patches: [],
    });

    seenBodies.length = 0;
    const retryFreshRaw = "Retry.\n```ccui " + freshLiveJob + '\n{"key":"fresh","label":"Ignored","value":100}\n```\nDone.';
    script.push(jsonResponse({
      id: "resp_fail_live_fresh_retry",
      status: "completed",
      output_text: retryFreshRaw,
      output: [{ id: "msg_retry_fresh", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: retryFreshRaw }] }],
    }));
    const followupFresh = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      previous_response_id: "resp_fail_live_fresh",
      input: "Retry after fresh fail",
    }, { originator: "codex_desktop", session_id: "sess_fail_fresh" });
    assert.equal(followupFresh.status, 200);
    assert.equal(JSON.parse(followupFresh.text).output[0].content[0].text, "Retry.\nDone.");
    assert.equal(seenBodies.length, 1);
    const replayedFreshHistory = JSON.stringify(seenBodies[0].input);
    assert.match(replayedFreshHistory, /Intro\.\\n/);
    assert.doesNotMatch(replayedFreshHistory, /ccui |FreshLeak/);
    assert.ok(!replayedFreshHistory.includes(freshLiveJob));
    assert.deepEqual((await call("read_updates", { job: freshLiveJob, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [],
    });

    // 3. Streaming response.failed parity: strips CCUI fence from response.failed without patching and marks live panel interrupted.
    const { structuredContent: { job: streamFailJob } } = await call("open_panel", { title: "Streaming failed panel" });
    const streamFailRaw = "Stream partial.\n```ccui " + streamFailJob + '\n{"key":"s","label":"S","value":5}\n```\nStream tail.';
    script.push(sseResponse([
      { type: "response.created", response: { id: "resp_stream_fail_ccui", status: "in_progress", output: [] } },
      {
        type: "response.failed",
        response: {
          id: "resp_stream_fail_ccui",
          status: "failed",
          error: { message: "upstream stream failed" },
          output_text: streamFailRaw,
          output: [{
            id: "msg_stream_fail",
            type: "message",
            role: "assistant",
            status: "incomplete",
            content: [{ type: "output_text", text: streamFailRaw }],
          }],
        },
      },
    ]));
    const streamFailReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      input: "Stream fail with ccui",
    }, { originator: "codex_desktop", session_id: "sess_stream_fail" });
    assert.equal(streamFailReply.status, 200);
    assert.doesNotMatch(streamFailReply.text, /ccui /);
    assert.ok(!streamFailReply.text.includes(streamFailJob));
    const streamFailWire = streamFailReply.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    const failedEvent = streamFailWire.find(e => e.type === "response.failed");
    assert.equal(failedEvent.response.output[0].content[0].text, "Stream partial.\nStream tail.");
    assert.equal(failedEvent.response.output_text, "Stream partial.\nStream tail.");
    assert.deepEqual((await call("read_updates", { job: streamFailJob, since: 0 })).structuredContent, {
      status: "interrupted",
      patches: [],
    });

    assert.equal(script.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }

  // 4. Late-opened panel (opened during upstream request when zero panels existed initially) is also stripped on failed JSON.
  let lateFailJob;
  const lateSeenBodies = [];
  const lateFailHandler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async (body) => {
      lateSeenBodies.push(structuredClone(body));
      if (!lateFailJob) {
        const opened = await mcp(lateFailHandler, "tools/call", { name: "open_panel", arguments: { title: "Late failed JSON panel" } });
        lateFailJob = opened.structuredContent.job;
        const raw = "Late partial.\n```ccui " + lateFailJob + '\n{"key":"late","label":"Late","value":7}\n```\nLate end.';
        return jsonResponse({
          id: "resp_late_fail_json",
          status: "failed",
          error: { message: "late failure" },
          output_text: raw,
          output: [{ id: "msg_late_fail", type: "message", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: raw }] }],
        });
      }
      return jsonResponse({
        id: "resp_late_fail_followup",
        status: "completed",
        output: [{ id: "msg_late_ok", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "OK" }] }],
      });
    },
  });
  try {
    const rLateFail = await invoke(lateFailHandler, "/v1/responses", { model: "gpt-6.2-sol", stream: false, input: "Open late and fail" },
      { originator: "codex_desktop", session_id: "sess_late_fail" });
    assert.equal(rLateFail.status, 200);
    assert.doesNotMatch(rLateFail.text, /ccui /);
    assert.ok(!rLateFail.text.includes(lateFailJob));
    const parsedLateFail = JSON.parse(rLateFail.text);
    assert.equal(parsedLateFail.status, "failed");
    assert.equal(parsedLateFail.output[0].content[0].text, "Late partial.\nLate end.");
    assert.equal(parsedLateFail.output_text, "Late partial.\nLate end.");
    assert.deepEqual((await mcp(lateFailHandler, "tools/call", { name: "read_updates", arguments: { job: lateFailJob, since: 0 } })).structuredContent, {
      status: "interrupted",
      patches: [],
    });

    const rLateFollowup = await invoke(lateFailHandler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: false,
      previous_response_id: "resp_late_fail_json",
      input: "Continue late",
    }, { originator: "codex_desktop", session_id: "sess_late_fail" });
    assert.equal(rLateFollowup.status, 200);
    const replayedLateHistory = JSON.stringify(lateSeenBodies[1].input);
    assert.match(replayedLateHistory, /Late partial\.\\nLate end\./);
    assert.doesNotMatch(replayedLateHistory, /ccui /);
    assert.ok(!replayedLateHistory.includes(lateFailJob));
  } finally {
    lateFailHandler.cleanup?.();
    clearResponseHistoryForTests();
  }

  // 5. Privacy restoration runs after CCUI fence stripping on failed JSON so history receives restored visible text without raw CCUI fences.
  clearResponseHistoryForTests();
  try {
    const panels = createCcuiPanels();
    const { job: privacyJob } = panels.open({ title: "Privacy order failed JSON" });
    const ctx = prepareResponsesRequest({ model: "gpt-6.2-sol", stream: false, input: "Check secret" }, { copilotBoundary: false });
    ctx.surface = "responses";
    ctx.privacyRestore = value => JSON.parse(JSON.stringify(value).replaceAll("{{TOKEN_1}}", "real-secret"));
    const cont = extractCcuiRequestContinuation({
      sourceScope: "github:codex",
      sessionId: "session:privacy_fail",
      previousResponseId: null,
      input: ctx.body.input,
    });
    const raw = "Value {{TOKEN_1}}.\n```ccui " + privacyJob + '\n{"key":"k","label":"{{TOKEN_1}}","value":1}\n```\nDone.';
    let endedBody = "";
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, writableEnded: false, headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      end(chunk = "") { endedBody += chunk; this.writableEnded = true; },
    });
    const result = await proxyCopilotResponses(ctx, {}, res, async () => jsonResponse({
      id: "resp_privacy_fail_json",
      status: "failed",
      error: { message: "failed with privacy token" },
      output_text: raw,
      output: [{ id: "msg_priv", type: "message", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: raw }] }],
    }), {
      ccuiProjection: () => panels.projection(cont),
    });
    assert.deepEqual(result, { successful: false, compacted: false });
    const clientJson = JSON.parse(endedBody);
    assert.equal(clientJson.output[0].content[0].text, "Value {{TOKEN_1}}.\nDone.");
    assert.equal(clientJson.output_text, "Value {{TOKEN_1}}.\nDone.");
    assert.doesNotMatch(endedBody, /ccui /);
    assert.ok(!endedBody.includes(privacyJob));
    assert.deepEqual(panels.read(privacyJob, 0), { status: "interrupted", patches: [] });

    const nextReq = prepareResponsesRequest({
      model: "gpt-6.2-sol",
      previous_response_id: "resp_privacy_fail_json",
      input: "Next turn",
    }, { copilotBoundary: false });
    const replayed = JSON.stringify(nextReq.body.input);
    assert.match(replayed, /Value real-secret\.\\nDone\./);
    assert.doesNotMatch(replayed, /ccui |TOKEN_1/);
    assert.ok(!replayed.includes(privacyJob));
  } finally {
    clearResponseHistoryForTests();
  }
});

test("non-delta CCUI done events lock the Responses retry boundary while empty done events allow pre-output retry", async () => {
  // 1. Direct transformer + projection checks for output_text.done, content_part.done, and output_item.done.
  const buildDoneCases = job => {
    const raw = priceFence(job);
    const part = { type: "output_text", text: raw, annotations: [] };
    const item = { id: "msg_done_ccui", type: "message", role: "assistant", status: "completed", content: [part] };
    return [
      {
        label: "response.output_text.done",
        event: { type: "response.output_text.done", sequence_number: 0, item_id: item.id, output_index: 0, content_index: 0, text: raw },
      },
      {
        label: "response.content_part.done",
        event: { type: "response.content_part.done", sequence_number: 0, item_id: item.id, output_index: 0, content_index: 0, part },
      },
      {
        label: "response.output_item.done",
        event: { type: "response.output_item.done", sequence_number: 0, output_index: 0, item },
      },
    ];
  };

  for (const kind of [0, 1, 2]) {
    const panels = createCcuiPanels();
    const { job } = panels.open({ title: "Done boundary" });
    const entry = buildDoneCases(job)[kind];
    const projection = panels.projection();
    assert.equal(projection.mutated, false, entry.label);
    const state = { ccui: projection, response: {}, lastSequence: -1, messageIds: new Map(), sawOutput: false };
    const frame = createResponseSseTransformer(state).push(sse(entry.event));
    assert.doesNotMatch(frame.toString(), /unit_price|ccui /, entry.label);
    assert.equal(panels.read(job, 0).patches[0].value, 38, entry.label);
    assert.equal(projection.mutated, true, entry.label);
    assert.equal(state.sawOutput, true, entry.label);
  }

  // Warn-only CCUI mutation (invalid JSON / unclosed fence) also marks projection.mutated and state.sawOutput.
  {
    const panels = createCcuiPanels();
    const { job } = panels.open({ title: "Warn mutation" });
    const projection = panels.projection();
    const state = { ccui: projection, response: {}, lastSequence: -1, messageIds: new Map(), sawOutput: false };
    const warnRaw = "```ccui " + job + "\nnot-valid-json\n";
    createResponseSseTransformer(state).push(sse({
      type: "response.output_text.done", sequence_number: 0, item_id: "msg_warn", output_index: 0, content_index: 0, text: warnRaw,
    }));
    assert.equal(projection.mutated, true);
    assert.equal(state.sawOutput, true);
    assert.equal(panels.read(job, 0).ignored, 1);
    assert.equal(panels.read(job, 0).unclosed, true);
  }

  // Structural guard: any CCUI projection mutation sets state.sawOutput even for an unrecognized event type or null return.
  {
    let customMutated = false;
    const state = {
      ccui: {
        get mutated() { return customMutated; },
        event() { customMutated = true; return null; },
      },
      response: {},
      lastSequence: -1,
      messageIds: new Map(),
      sawOutput: false,
    };
    const event = { type: "response.unknown.custom_mutation", sequence_number: 0 };
    assert.equal(isResponsesOutputCommitment(event), false);
    const frame = createResponseSseTransformer(state).push(sse(event));
    assert.equal(frame, null);
    assert.equal(state.sawOutput, true);
  }

  // createCcuiProjection tracks warn/patch mutations independently and remains unmutated for empty done events.
  {
    const calls = [];
    const projection = createCcuiProjection({
      claim: () => true,
      patch: (job, value) => calls.push(["patch", job, value]),
      warn: (job, kind) => calls.push(["warn", job, kind]),
      finish: () => {},
    });
    const state = { ccui: projection, response: {}, lastSequence: -1, messageIds: new Map(), sawOutput: false };
    const transformer = createResponseSseTransformer(state);
    transformer.push(sse({ type: "response.output_text.done", sequence_number: 0, item_id: "msg_empty", output_index: 0, content_index: 0, text: "" }));
    transformer.push(sse({
      type: "response.content_part.done", sequence_number: 1, item_id: "msg_empty", output_index: 0, content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    }));
    transformer.push(sse({
      type: "response.output_item.done", sequence_number: 2, output_index: 0,
      item: { id: "msg_empty", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "" }] },
    }));
    assert.deepEqual(calls, []);
    assert.equal(projection.mutated, false);
    assert.equal(state.sawOutput, false);
  }

  // 2. End-to-end encrypted-state Responses stream: non-delta CCUI done event prevents retry on retryable response.failed,
  //    while empty response.output_text.done keeps pre-output retry enabled without leaking mutations.
  clearResponseHistoryForTests();
  const encryptedFailure = id => ({
    type: "response.failed",
    response: {
      id,
      status: "failed",
      output: [],
      error: { message: "Encrypted function output content could not be decrypted or decoded." },
    },
  });
  const sseResponse = events => new Response(new ReadableStream({
    async start(controller) {
      await new Promise(resolve => setImmediate(resolve));
      events.forEach((event, sequence_number) => controller.enqueue(sse({ ...event, sequence_number })));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });

  const script = [];
  let upstreamCalls = 0;
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => {
      upstreamCalls += 1;
      const next = script.shift();
      assert.ok(next, "unexpected extra upstream retry call");
      return sseResponse(next);
    },
  });
  const call = (name, args) => mcp(handler, "tools/call", { name, arguments: args });

  try {
    const startEncryptedContinuation = async ({ title, session, parentId, callId }) => {
      const { structuredContent: { job } } = await call("open_panel", { title });
      const t1Raw = "Step 1.\n```ccui " + job + '\n{"key":"stage","label":"Stage","value":1}\n```\n';
      const t1Msg = { id: `msg_${callId}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: t1Raw }] };
      const t1Reason = { type: "reasoning", encrypted_content: `enc_${callId}`, summary: [] };
      const t1Call = { id: `fc_${callId}`, type: "function_call", call_id: callId, name: "lookup", arguments: "{}", status: "completed" };
      script.push([
        { type: "response.output_text.delta", item_id: t1Msg.id, output_index: 0, content_index: 0, delta: t1Raw },
        { type: "response.completed", response: { id: parentId, status: "completed", output: [t1Reason, t1Msg, t1Call] } },
      ]);
      const r1 = await invoke(handler, "/v1/responses", { model: "gpt-6.2-sol", stream: true, input: `Start ${title}` },
        { originator: "codex_desktop", session_id: session });
      assert.equal(r1.status, 200);
      return job;
    };

    const doneEventCases = [
      {
        label: "output_text.done",
        session: "sess_done_text",
        parentId: "resp_done_text_parent",
        callId: "call_done_text",
        buildEvent: raw => ({ type: "response.output_text.done", item_id: "msg_done_text", output_index: 0, content_index: 0, text: raw }),
      },
      {
        label: "content_part.done",
        session: "sess_done_part",
        parentId: "resp_done_part_parent",
        callId: "call_done_part",
        buildEvent: raw => ({
          type: "response.content_part.done", item_id: "msg_done_part", output_index: 0, content_index: 0,
          part: { type: "output_text", text: raw, annotations: [] },
        }),
      },
      {
        label: "output_item.done",
        session: "sess_done_item",
        parentId: "resp_done_item_parent",
        callId: "call_done_item",
        buildEvent: raw => ({
          type: "response.output_item.done", output_index: 0,
          item: { id: "msg_done_item", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: raw, annotations: [] }] },
        }),
      },
    ];

    for (const entry of doneEventCases) {
      const job = await startEncryptedContinuation({ ...entry, title: `CCUI ${entry.label}` });
      const raw = "```ccui " + job + '\n{"key":"stage","label":"MutatedOnce","value":2}\n```\n';
      upstreamCalls = 0;
      script.push([
        { type: "response.created", response: { id: `resp_fail_${entry.callId}`, status: "in_progress", output: [] } },
        entry.buildEvent(raw),
        encryptedFailure(`resp_fail_${entry.callId}`),
      ]);
      const reply = await invoke(handler, "/v1/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        previous_response_id: entry.parentId,
        input: [{ type: "function_call_output", call_id: entry.callId, output: '{"ok":true}' }],
      }, { originator: "codex_desktop", session_id: entry.session });
      assert.equal(upstreamCalls, 1, `${entry.label} must not retry after CCUI mutation`);
      assert.equal(reply.status, 200, entry.label);
      assert.match(reply.text, /event: response\.failed/, entry.label);
      assert.doesNotMatch(reply.text, /ccui |MutatedOnce/, entry.label);
      assert.deepEqual((await call("read_updates", { job, since: 0 })).structuredContent, {
        status: "interrupted",
        patches: [{ revision: 2, key: "stage", label: "MutatedOnce", value: 2 }],
      }, entry.label);
    }

    // Empty response.output_text.done keeps sawOutput === false and allows pre-output retry cleanly.
    const emptyDoneJob = await startEncryptedContinuation({
      title: "Empty output_text.done retry",
      session: "sess_empty_done_retry",
      parentId: "resp_empty_done_parent",
      callId: "call_empty_done",
    });
    const recoveredRaw = "```ccui " + emptyDoneJob + '\n{"key":"stage","label":"RetriedClean","value":3}\n```\nRecovered after empty done.';
    const recoveredMsg = { id: "msg_empty_retry", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: recoveredRaw }] };
    upstreamCalls = 0;
    script.push([
      { type: "response.created", response: { id: "resp_empty_done_fail", status: "in_progress", output: [] } },
      { type: "response.output_text.done", item_id: "msg_empty_fail", output_index: 0, content_index: 0, text: "" },
      encryptedFailure("resp_empty_done_fail"),
    ]);
    script.push([
      { type: "response.output_text.delta", item_id: recoveredMsg.id, output_index: 0, content_index: 0, delta: recoveredRaw },
      { type: "response.completed", response: { id: "resp_empty_done_ok", status: "completed", output: [recoveredMsg] } },
    ]);
    const emptyDoneReply = await invoke(handler, "/v1/responses", {
      model: "gpt-6.2-sol",
      stream: true,
      previous_response_id: "resp_empty_done_parent",
      input: [{ type: "function_call_output", call_id: "call_empty_done", output: '{"ok":true}' }],
    }, { originator: "codex_desktop", session_id: "sess_empty_done_retry" });
    assert.equal(upstreamCalls, 2);
    assert.equal(emptyDoneReply.status, 200);
    assert.match(emptyDoneReply.text, /Recovered after empty done\./);
    assert.doesNotMatch(emptyDoneReply.text, /ccui |response\.failed/);
    assert.deepEqual((await call("read_updates", { job: emptyDoneJob, since: 0 })).structuredContent, {
      status: "complete",
      patches: [{ revision: 2, key: "stage", label: "RetriedClean", value: 3 }],
    });

    assert.equal(script.length, 0);
  } finally {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  }
});

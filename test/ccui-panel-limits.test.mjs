import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { CCUI_MAX_KEYS, CCUI_MAX_TOTAL_UPDATES, createCcuiPanels } from "../src/ccui/panels.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

function invokeMcp(handler, method, params) {
  const req = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })]);
  Object.assign(req, {
    method: "POST",
    url: CCUI_MCP_PATH,
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:2026", "content-type": "application/json" },
  });
  return invokeAdapterRequest({}, req, handler);
}

async function callMcp(handler, method, params) {
  const response = await invokeMcp(handler, method, params);
  assert.equal(response.status, 200);
  return JSON.parse(response.text).result;
}

test("CCUI open_panel clamps unreachable range.max to effectiveMax in structuredContent, panel state, and panel.html", async () => {
  const panels = createCcuiPanels();
  const detailed = panels.openDetailed({
    title: "Count",
    range: { label: "Count", min: 0, max: 10, step: 3, value: 4 },
  });
  assert.deepEqual(detailed.data.range, { label: "Count", min: 0, max: 9, step: 3, value: 3 });
  assert.deepEqual(detailed.adjustments, { snappedValueFrom: 4, adjustedMaxFrom: 10, effectiveMax: 9 });
  assert.deepEqual(
    panels.open({ title: "Count direct", range: { label: "Count", min: 0, max: 10, step: 3, value: 4 } }).range,
    { label: "Count", min: 0, max: 9, step: 3, value: 3 },
  );

  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  try {
    const res = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: {
        title: "Count",
        range: { label: "Count", min: 0, max: 10, step: 3, value: 4 },
      },
    });
    assert.deepEqual(res.structuredContent.range, {
      label: "Count",
      min: 0,
      max: 9,
      step: 3,
      value: 3,
    });
    assert.match(res.content[0].text, /aligned from 4 to 3/i);
    assert.match(res.content[0].text, /Range max was adjusted from 10 to 9/i);
    assert.match(res.content[0].text, /Maximum selectable slider value is 9/i);

    const { contents } = await callMcp(handler, "resources/read", { uri: "ui://ccui/panel.html" });
    assert.match(contents[0].text, /slider\.max = String\(max\);/);
    assert.match(contents[0].text, /rangeMax\.textContent = format\.format\(max\);/);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI clamps decimal unreachable range.max using exact base-10 arithmetic and leaves reachable max unadjusted", async () => {
  const panels = createCcuiPanels();
  const decimalDetailed = panels.openDetailed({
    title: "Decimal max",
    range: { label: "Rate", min: 0.1, max: 1.05, step: 0.1, value: 0.3 },
  });
  assert.deepEqual(decimalDetailed.data.range, { label: "Rate", min: 0.1, max: 1, step: 0.1, value: 0.3 });
  assert.deepEqual(decimalDetailed.adjustments, { adjustedMaxFrom: 1.05, effectiveMax: 1 });

  const reachableDetailed = panels.openDetailed({
    title: "Reachable max",
    range: { label: "Count", min: 0, max: 9, step: 3, value: 6 },
  });
  assert.deepEqual(reachableDetailed.data.range, { label: "Count", min: 0, max: 9, step: 3, value: 6 });
  assert.equal(reachableDetailed.adjustments, null);

  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  try {
    const decimal = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: {
        title: "Decimal max",
        range: { label: "Rate", min: 0.1, max: 1.05, step: 0.1, value: 0.3 },
      },
    });
    assert.deepEqual(decimal.structuredContent.range, {
      label: "Rate",
      min: 0.1,
      max: 1,
      step: 0.1,
      value: 0.3,
    });
    assert.match(decimal.content[0].text, /adjusted from 1\.05 to 1\b/i);
    assert.match(decimal.content[0].text, /Maximum selectable slider value is 1\b/i);
    assert.doesNotMatch(decimal.content[0].text, /aligned from/i);

    const reachable = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: {
        title: "Reachable max",
        range: { label: "Count", min: 0, max: 9, step: 3, value: 6 },
      },
    });
    assert.deepEqual(reachable.structuredContent.range, {
      label: "Count",
      min: 0,
      max: 9,
      step: 3,
      value: 6,
    });
    assert.doesNotMatch(reachable.content[0].text, /adjusted from|Maximum selectable|aligned from/i);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI open_panel discloses the 2048 total updates cap alongside the 64 unique keys limit", async () => {
  assert.equal(CCUI_MAX_KEYS, 64);
  assert.equal(CCUI_MAX_TOTAL_UPDATES, 2048);

  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  try {
    const res = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Limits" },
    });
    assert.match(
      res.content[0].text,
      new RegExp(`${CCUI_MAX_KEYS} unique keys and ${CCUI_MAX_TOTAL_UPDATES} total updates per panel`),
    );
  } finally {
    handler.cleanup?.();
  }

  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Cap check" });
  const projection = panels.projection();
  const lines = Array.from({ length: CCUI_MAX_TOTAL_UPDATES + 1 }, (_, index) =>
    JSON.stringify({ key: "progress", label: "Progress", value: index + 1 }),
  ).join("\n");
  projection.event("response.output_text.delta", { delta: "```ccui " + job + "\n" + lines + "\n```\n" });
  projection.finish("complete");
  assert.deepEqual(panels.read(job, 0), {
    status: "complete",
    truncated: true,
    dropped: 1,
    patches: [{ revision: CCUI_MAX_TOTAL_UPDATES, key: "progress", label: "Progress", value: CCUI_MAX_TOTAL_UPDATES }],
  });
});

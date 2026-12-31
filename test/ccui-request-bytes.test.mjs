import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_JSX_MAX_BYTES } from "../src/ccui/compiler.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { CCUI_UI_BYTES, CCUI_UI_REQUEST_BYTES, CCUI_UI_STATE_KEYS, CCUI_UI_TEXT } from "../src/ccui/ui.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

function cjkState(count, charLength = CCUI_UI_TEXT, baseCodePoint = 0x4e00) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `k${index}`,
      String.fromCharCode(baseCodePoint + index) + "界".repeat(charLength - 1),
    ]),
  );
}

function createCcuiHandler() {
  return createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
}

function postRawMcp(handler, body, extraHeaders = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  const req = Readable.from([payload]);
  Object.assign(req, {
    method: "POST",
    url: CCUI_MCP_PATH,
    socket: { remoteAddress: "127.0.0.1" },
    headers: {
      host: "127.0.0.1:2026",
      "content-type": "application/json",
      ...extraHeaders,
    },
  });
  return invokeAdapterRequest({}, req, handler);
}

async function callMcp(handler, method, params, extraHeaders = {}) {
  const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const byteLength = Buffer.byteLength(raw, "utf8");
  const response = await postRawMcp(handler, raw, extraHeaders);
  return { response, byteLength };
}

test("CCUI request byte limit allows 256 KiB while preserving the 32 KiB streaming record limit", () => {
  assert.equal(CCUI_UI_BYTES, 32 * 1024);
  assert.equal(CCUI_UI_REQUEST_BYTES, 256 * 1024);
});

test("CCUI /mcp/ccui open_panel accepts 25 keys x 1000 CJK chars (> 64 KiB UTF-8) and preserves all state values", async () => {
  const handler = createCcuiHandler();
  const state = cjkState(25, CCUI_UI_TEXT, 0x4e00);
  try {
    const { response, byteLength } = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: {
        title: "CJK initial state",
        ui: [{ id: "heading", type: "heading", text: "CJK state test" }],
        state,
      },
    });
    assert.ok(byteLength > 64 * 1024, `expected request > 64 KiB, got ${byteLength}`);
    assert.ok(byteLength <= CCUI_UI_REQUEST_BYTES, `expected request <= 256 KiB, got ${byteLength}`);
    assert.equal(response.status, 200);

    const rpc = JSON.parse(response.text);
    assert.equal(rpc.error, undefined);
    assert.equal(rpc.result.isError, undefined);
    assert.deepEqual(rpc.result.structuredContent.state, state);

    const { response: readRes } = await callMcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: rpc.result.structuredContent.job, since: 0 },
    });
    assert.equal(readRes.status, 200);
    assert.deepEqual(JSON.parse(readRes.text).result.structuredContent.state, state);

    const largeUi = Array.from({ length: 32 }, (_, i) => ({ id: `n${i}`, type: "text", text: "a".repeat(900) }));
    const uiBytes = Buffer.byteLength(JSON.stringify(largeUi), "utf8");
    assert.ok(uiBytes > 28 * 1024 && uiBytes <= CCUI_UI_BYTES, `expected UI ~30 KiB <= 32 KiB, got ${uiBytes}`);
    const maxState = cjkState(CCUI_UI_STATE_KEYS, CCUI_UI_TEXT, 0x5200);
    const maxOpen = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Max JSON UI and CJK state", ui: largeUi, state: maxState },
    });
    assert.ok(maxOpen.byteLength > 210 * 1024 && maxOpen.byteLength <= CCUI_UI_REQUEST_BYTES,
      `expected combined max open_panel in (210 KiB, 256 KiB], got ${maxOpen.byteLength}`);
    assert.equal(maxOpen.response.status, 200);
    const maxRpc = JSON.parse(maxOpen.response.text);
    assert.equal(maxRpc.error, undefined);
    assert.equal(maxRpc.result.isError, undefined);
    assert.equal(maxRpc.result.structuredContent.ui.length, 32);
    assert.deepEqual(maxRpc.result.structuredContent.state, maxState);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI /mcp/ccui save_state accepts 25 keys and 64 keys x 1000 CJK chars and persists state", async () => {
  const handler = createCcuiHandler();
  const emptyKeys = Object.fromEntries(Array.from({ length: CCUI_UI_STATE_KEYS }, (_, i) => [`k${i}`, ""]));
  try {
    const { response: openRes } = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Max CJK save", ui: [], state: emptyKeys },
    });
    assert.equal(openRes.status, 200);
    const job = JSON.parse(openRes.text).result.structuredContent.job;

    const state25 = cjkState(25, CCUI_UI_TEXT, 0x4e00);
    const save25 = await callMcp(handler, "tools/call", {
      name: "save_state",
      arguments: { job, state: state25 },
    });
    assert.ok(save25.byteLength > 64 * 1024, `expected 25-key save_state > 64 KiB, got ${save25.byteLength}`);
    assert.equal(save25.response.status, 200);
    const rpc25 = JSON.parse(save25.response.text);
    assert.equal(rpc25.result.isError, undefined);
    assert.equal(rpc25.result.structuredContent.revision, 1);

    const read25 = await callMcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job, since: 0 },
    });
    assert.equal(read25.response.status, 200);
    const persisted25 = JSON.parse(read25.response.text).result.structuredContent.state;
    for (const [k, v] of Object.entries(state25)) assert.equal(persisted25[k], v);

    const state64 = cjkState(CCUI_UI_STATE_KEYS, CCUI_UI_TEXT, 0x5000);
    const save64 = await callMcp(handler, "tools/call", {
      name: "save_state",
      arguments: { job, state: state64 },
    });
    assert.ok(save64.byteLength > 180 * 1024, `expected 64-key save_state ~192 KiB, got ${save64.byteLength}`);
    assert.ok(save64.byteLength <= CCUI_UI_REQUEST_BYTES, `expected 64-key save_state <= 256 KiB, got ${save64.byteLength}`);
    assert.equal(save64.response.status, 200);
    const rpc64 = JSON.parse(save64.response.text);
    assert.equal(rpc64.result.isError, undefined);
    assert.equal(rpc64.result.structuredContent.revision, 2);

    const read64 = await callMcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job, since: 1 },
    });
    assert.equal(read64.response.status, 200);
    assert.deepEqual(JSON.parse(read64.response.text).result.structuredContent.state, state64);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI /mcp/ccui open_panel accepts near-limit JSX (~44 KiB) plus ~24 KiB state (> 64 KiB total)", async () => {
  const handler = createCcuiHandler();
  const lines = Array.from({ length: 22 }, (_, i) => `  <Text>Line ${i}: ${"x".repeat(2025)}</Text>`);
  const jsx = `const [k0, setK0] = useValue("k0", "");\nreturn (\n<Stack gap={8}>\n${lines.join("\n")}\n</Stack>\n);`;
  const jsxBytes = Buffer.byteLength(jsx, "utf8");
  assert.ok(jsxBytes >= 44 * 1024 && jsxBytes < CCUI_JSX_MAX_BYTES, `expected JSX ~44 KiB, got ${jsxBytes}`);

  const state = cjkState(9, 920, 0x4e00);
  const stateBytes = Buffer.byteLength(JSON.stringify(state), "utf8");
  assert.ok(stateBytes >= 24 * 1024 && stateBytes <= CCUI_UI_BYTES, `expected state ~24 KiB <= 32 KiB, got ${stateBytes}`);

  try {
    const { response, byteLength } = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Large JSX with state", jsx, state },
    });
    assert.ok(byteLength > 64 * 1024, `expected total JSON-RPC body > 64 KiB, got ${byteLength}`);
    assert.ok(byteLength <= CCUI_UI_REQUEST_BYTES, `expected total JSON-RPC body <= 256 KiB, got ${byteLength}`);
    assert.equal(response.status, 200);

    const rpc = JSON.parse(response.text);
    assert.equal(rpc.error, undefined);
    assert.equal(rpc.result.isError, undefined);
    assert.equal(rpc.result.structuredContent.program.version, 2);
    assert.deepEqual(rpc.result.structuredContent.state, state);

    const { response: readRes } = await callMcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: rpc.result.structuredContent.job, since: 0 },
    });
    assert.equal(readRes.status, 200);
    const snapshot = JSON.parse(readRes.text).result.structuredContent;
    assert.equal(snapshot.program.version, 2);
    assert.deepEqual(snapshot.state, state);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI /mcp/ccui accepts exact 256 KiB request and rejects requests exceeding 256 KiB with HTTP 413", async () => {
  const handler = createCcuiHandler();
  const base = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  const exactBody = base + " ".repeat(CCUI_UI_REQUEST_BYTES - Buffer.byteLength(base, "utf8"));
  const overByOne = exactBody + " ";
  assert.equal(Buffer.byteLength(exactBody, "utf8"), CCUI_UI_REQUEST_BYTES);
  assert.equal(Buffer.byteLength(overByOne, "utf8"), CCUI_UI_REQUEST_BYTES + 1);

  try {
    const exactRes = await postRawMcp(handler, exactBody);
    assert.equal(exactRes.status, 200);
    assert.deepEqual(JSON.parse(exactRes.text), { jsonrpc: "2.0", id: 1, result: {} });

    const streamedOverRes = await postRawMcp(handler, overByOne);
    assert.equal(streamedOverRes.status, 413);
    assert.equal(streamedOverRes.headers.Connection, "close");

    const contentLengthOverRes = await postRawMcp(handler, overByOne, {
      "content-length": String(Buffer.byteLength(overByOne, "utf8")),
    });
    assert.equal(contentLengthOverRes.status, 413);
    assert.equal(contentLengthOverRes.headers.Connection, "close");

    const oversizedOpen = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "open_panel",
        arguments: { title: "Too large", jsx: "a".repeat(CCUI_UI_REQUEST_BYTES) },
      },
    });
    assert.ok(Buffer.byteLength(oversizedOpen, "utf8") > CCUI_UI_REQUEST_BYTES);
    const oversizedOpenRes = await postRawMcp(handler, oversizedOpen);
    assert.equal(oversizedOpenRes.status, 413);

    const compressedOver = gzipSync(Buffer.from(overByOne, "utf8"));
    assert.ok(compressedOver.length < 1024);
    const gzipOverRes = await postRawMcp(handler, compressedOver, { "content-encoding": "gzip" });
    assert.equal(gzipOverRes.status, 413);
  } finally {
    handler.cleanup?.();
  }
});

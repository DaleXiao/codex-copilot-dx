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

function jsonStringifyEnsureAscii(value) {
  return JSON.stringify(value).replace(/[^\x00-\x7f]/g, ch =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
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

async function callMcp(handler, method, params, { extraHeaders = {}, ensureAscii = false } = {}) {
  const envelope = { jsonrpc: "2.0", id: 1, method, params };
  const raw = ensureAscii ? jsonStringifyEnsureAscii(envelope) : JSON.stringify(envelope);
  const byteLength = Buffer.byteLength(raw, "utf8");
  const response = await postRawMcp(handler, raw, extraHeaders);
  return { response, byteLength, raw };
}

test("CCUI request byte limit allows 768 KiB while preserving UI (32 KiB) and JSX (48 KiB) limits", () => {
  assert.equal(CCUI_UI_BYTES, 32 * 1024);
  assert.equal(CCUI_JSX_MAX_BYTES, 48 * 1024);
  assert.equal(CCUI_UI_REQUEST_BYTES, 768 * 1024);
});

test("CCUI /mcp/ccui open_panel accepts 64 x 1000 CJK chars as direct UTF-8 (~193 KB) and \\uXXXX-escaped (~385 KB) with identical decoded state", async () => {
  const handler = createCcuiHandler();
  const state = cjkState(CCUI_UI_STATE_KEYS, CCUI_UI_TEXT, 0x4e00);
  const args = {
    title: "CJK 64x1000 state",
    ui: [{ id: "heading", type: "heading", text: "CJK state test" }],
    state,
  };
  try {
    const utf8Call = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: args,
    });
    assert.ok(utf8Call.byteLength > 190_000 && utf8Call.byteLength < 200_000,
      `expected UTF-8 64x1000 open_panel ~193 KB, got ${utf8Call.byteLength}`);
    assert.equal(utf8Call.response.status, 200);

    const utf8Rpc = JSON.parse(utf8Call.response.text);
    assert.equal(utf8Rpc.error, undefined);
    assert.equal(utf8Rpc.result.isError, undefined);
    assert.equal(Object.keys(utf8Rpc.result.structuredContent.state).length, CCUI_UI_STATE_KEYS);
    assert.deepEqual(utf8Rpc.result.structuredContent.state, state);

    const utf8Read = await callMcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: utf8Rpc.result.structuredContent.job, since: 0 },
    });
    assert.equal(utf8Read.response.status, 200);
    assert.deepEqual(JSON.parse(utf8Read.response.text).result.structuredContent.state, state);

    const asciiCall = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: args,
    }, { ensureAscii: true });
    assert.match(asciiCall.raw, /^[\x00-\x7f]*$/);
    assert.ok(asciiCall.raw.includes("\\u754c"));
    assert.ok(asciiCall.byteLength > 380_000 && asciiCall.byteLength < 400_000,
      `expected \\uXXXX-escaped 64x1000 open_panel ~385 KB, got ${asciiCall.byteLength}`);
    assert.ok(asciiCall.byteLength > 256 * 1024 && asciiCall.byteLength <= CCUI_UI_REQUEST_BYTES,
      `expected \\uXXXX-escaped open_panel in (256 KiB, 768 KiB], got ${asciiCall.byteLength}`);
    assert.equal(asciiCall.response.status, 200);

    const asciiRpc = JSON.parse(asciiCall.response.text);
    assert.equal(asciiRpc.error, undefined);
    assert.equal(asciiRpc.result.isError, undefined);
    assert.equal(Object.keys(asciiRpc.result.structuredContent.state).length, CCUI_UI_STATE_KEYS);
    assert.deepEqual(asciiRpc.result.structuredContent.state, state);
    assert.deepEqual(asciiRpc.result.structuredContent.state, utf8Rpc.result.structuredContent.state);

    const asciiRead = await callMcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: asciiRpc.result.structuredContent.job, since: 0 },
    });
    assert.equal(asciiRead.response.status, 200);
    assert.deepEqual(JSON.parse(asciiRead.response.text).result.structuredContent.state, state);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI /mcp/ccui save_state accepts 64 x 1000 CJK chars in direct UTF-8 (~193 KB) and \\uXXXX-escaped (~385 KB) JSON", async () => {
  const handler = createCcuiHandler();
  const emptyKeys = Object.fromEntries(Array.from({ length: CCUI_UI_STATE_KEYS }, (_, i) => [`k${i}`, ""]));
  try {
    const { response: openRes } = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Max CJK save", ui: [], state: emptyKeys },
    });
    assert.equal(openRes.status, 200);
    const job = JSON.parse(openRes.text).result.structuredContent.job;

    const stateUtf8 = cjkState(CCUI_UI_STATE_KEYS, CCUI_UI_TEXT, 0x5000);
    const saveUtf8 = await callMcp(handler, "tools/call", {
      name: "save_state",
      arguments: { job, state: stateUtf8 },
    });
    assert.ok(saveUtf8.byteLength > 190_000 && saveUtf8.byteLength < 200_000,
      `expected UTF-8 64-key save_state ~193 KB, got ${saveUtf8.byteLength}`);
    assert.equal(saveUtf8.response.status, 200);
    const rpcUtf8 = JSON.parse(saveUtf8.response.text);
    assert.equal(rpcUtf8.result.isError, undefined);
    assert.equal(rpcUtf8.result.structuredContent.revision, 1);

    const readUtf8 = await callMcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job, since: 0 },
    });
    assert.equal(readUtf8.response.status, 200);
    assert.deepEqual(JSON.parse(readUtf8.response.text).result.structuredContent.state, stateUtf8);

    const stateEscaped = cjkState(CCUI_UI_STATE_KEYS, CCUI_UI_TEXT, 0x5400);
    const saveEscaped = await callMcp(handler, "tools/call", {
      name: "save_state",
      arguments: { job, state: stateEscaped },
    }, { ensureAscii: true });
    assert.match(saveEscaped.raw, /^[\x00-\x7f]*$/);
    assert.ok(saveEscaped.byteLength > 380_000 && saveEscaped.byteLength < 400_000,
      `expected \\uXXXX-escaped 64-key save_state ~385 KB, got ${saveEscaped.byteLength}`);
    assert.ok(saveEscaped.byteLength > 256 * 1024 && saveEscaped.byteLength <= CCUI_UI_REQUEST_BYTES,
      `expected \\uXXXX-escaped 64-key save_state in (256 KiB, 768 KiB], got ${saveEscaped.byteLength}`);
    assert.equal(saveEscaped.response.status, 200);
    const rpcEscaped = JSON.parse(saveEscaped.response.text);
    assert.equal(rpcEscaped.result.isError, undefined);
    assert.equal(rpcEscaped.result.structuredContent.revision, 2);

    const readEscaped = await callMcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job, since: 1 },
    });
    assert.equal(readEscaped.response.status, 200);
    const persisted = JSON.parse(readEscaped.response.text).result.structuredContent.state;
    assert.equal(Object.keys(persisted).length, CCUI_UI_STATE_KEYS);
    assert.deepEqual(persisted, stateEscaped);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI /mcp/ccui open_panel accepts combined \\uXXXX-escaped near-limit ui (~32 KiB UTF-8) + 64 x 1000 state (~450+ KiB)", async () => {
  const handler = createCcuiHandler();
  // 2-byte UTF-8 chars ("é") expand 3x when ASCII-escaped (\u00e9), hitting worst-case ~94 KiB for a ~31.2 KiB UTF-8 ui.
  const largeUi = Array.from({ length: 16 }, (_, i) => ({
    id: `n${i}`,
    type: "text",
    text: "é".repeat(980),
  }));
  const uiUtf8Bytes = Buffer.byteLength(JSON.stringify(largeUi), "utf8");
  assert.ok(uiUtf8Bytes > 30 * 1024 && uiUtf8Bytes <= CCUI_UI_BYTES,
    `expected UI near 32 KiB UTF-8 limit, got ${uiUtf8Bytes}`);
  const uiEscapedBytes = Buffer.byteLength(jsonStringifyEnsureAscii(largeUi), "utf8");
  assert.ok(uiEscapedBytes > 90 * 1024, `expected escaped UI > 90 KiB, got ${uiEscapedBytes}`);

  const maxState = cjkState(CCUI_UI_STATE_KEYS, CCUI_UI_TEXT, 0x5200);
  try {
    const combined = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Combined escaped max UI and CJK state", ui: largeUi, state: maxState },
    }, { ensureAscii: true });
    assert.match(combined.raw, /^[\x00-\x7f]*$/);
    assert.ok(combined.byteLength > 450 * 1024 && combined.byteLength <= CCUI_UI_REQUEST_BYTES,
      `expected combined \\uXXXX-escaped open_panel in (450 KiB, 768 KiB], got ${combined.byteLength}`);
    assert.equal(combined.response.status, 200);

    const rpc = JSON.parse(combined.response.text);
    assert.equal(rpc.error, undefined);
    assert.equal(rpc.result.isError, undefined);
    assert.equal(rpc.result.structuredContent.ui.length, largeUi.length);
    assert.deepEqual(rpc.result.structuredContent.ui, largeUi);
    assert.equal(Object.keys(rpc.result.structuredContent.state).length, CCUI_UI_STATE_KEYS);
    assert.deepEqual(rpc.result.structuredContent.state, maxState);

    const readRes = await callMcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: rpc.result.structuredContent.job, since: 0 },
    });
    assert.equal(readRes.response.status, 200);
    const snapshot = JSON.parse(readRes.response.text).result.structuredContent;
    assert.deepEqual(snapshot.ui, largeUi);
    assert.deepEqual(snapshot.state, maxState);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI /mcp/ccui open_panel accepts near-limit JSX (~44 KiB UTF-8) plus ~24 KiB state in UTF-8 and \\uXXXX-escaped JSON", async () => {
  const handler = createCcuiHandler();
  const lines = Array.from({ length: 22 }, (_, i) => `  <Text>行${i}: ${"界".repeat(665)}</Text>`);
  const jsx = `const [k0, setK0] = useValue("k0", "");\nreturn (\n<Stack gap={8}>\n${lines.join("\n")}\n</Stack>\n);`;
  const jsxBytes = Buffer.byteLength(jsx, "utf8");
  assert.ok(jsxBytes >= 43 * 1024 && jsxBytes <= CCUI_JSX_MAX_BYTES, `expected JSX ~44 KiB UTF-8, got ${jsxBytes}`);

  const state = cjkState(9, 920, 0x4e00);
  const stateBytes = Buffer.byteLength(JSON.stringify(state), "utf8");
  assert.ok(stateBytes >= 24 * 1024 && stateBytes <= CCUI_UI_BYTES, `expected state ~24 KiB <= 32 KiB, got ${stateBytes}`);

  try {
    for (const ensureAscii of [false, true]) {
      const { response, byteLength, raw } = await callMcp(handler, "tools/call", {
        name: "open_panel",
        arguments: { title: "Large JSX with state", jsx, state },
      }, { ensureAscii });
      if (ensureAscii) {
        assert.match(raw, /^[\x00-\x7f]*$/);
        assert.ok(byteLength > 130 * 1024, `expected escaped JSX+state > 130 KiB, got ${byteLength}`);
      } else {
        assert.ok(byteLength > 64 * 1024, `expected UTF-8 JSX+state > 64 KiB, got ${byteLength}`);
      }
      assert.ok(byteLength <= CCUI_UI_REQUEST_BYTES, `expected total JSON-RPC body <= 768 KiB, got ${byteLength}`);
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
    }
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI /mcp/ccui accepts exact 768 KiB request and rejects requests exceeding 768 KiB with HTTP 413", async () => {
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
    assert.ok(compressedOver.length < 2048);
    const gzipOverRes = await postRawMcp(handler, compressedOver, { "content-encoding": "gzip" });
    assert.equal(gzipOverRes.status, 413);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI /mcp/ccui strictly enforces panel content limits (ui > 32 KiB, jsx > 48 KiB, state string > 1000 chars)", async () => {
  const handler = createCcuiHandler();
  try {
    // 1. ui > 32 KiB UTF-8 rejected even though request body is well under 768 KiB
    const oversizedUi = Array.from({ length: 34 }, (_, i) => ({
      id: `n${i}`,
      type: "text",
      text: "a".repeat(950),
    }));
    const oversizedUiBytes = Buffer.byteLength(JSON.stringify(oversizedUi), "utf8");
    assert.ok(oversizedUiBytes > CCUI_UI_BYTES && oversizedUiBytes < CCUI_UI_REQUEST_BYTES,
      `expected oversized UI > 32 KiB and < 768 KiB, got ${oversizedUiBytes}`);
    const uiRes = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Oversized UI", ui: oversizedUi },
    });
    assert.equal(uiRes.response.status, 200);
    const uiRpc = JSON.parse(uiRes.response.text);
    assert.equal(uiRpc.result.isError, true);
    assert.match(uiRpc.result.content[0].text, /byte limit/i);

    // 2. jsx > 48 KiB UTF-8 rejected even though request body is well under 768 KiB
    const oversizedJsx = `return (<Text>${"a".repeat(CCUI_JSX_MAX_BYTES)}</Text>);`;
    const oversizedJsxBytes = Buffer.byteLength(oversizedJsx, "utf8");
    assert.ok(oversizedJsxBytes > CCUI_JSX_MAX_BYTES && oversizedJsxBytes < CCUI_UI_REQUEST_BYTES,
      `expected oversized JSX > 48 KiB and < 768 KiB, got ${oversizedJsxBytes}`);
    const jsxRes = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Oversized JSX", jsx: oversizedJsx },
    });
    assert.equal(jsxRes.response.status, 200);
    const jsxRpc = JSON.parse(jsxRes.response.text);
    assert.equal(jsxRpc.result.isError, true);
    assert.match(jsxRpc.result.content[0].text, /size limit/i);

    // 3. state string > 1000 chars rejected in open_panel (UTF-8 and \uXXXX-escaped)
    for (const ensureAscii of [false, true]) {
      const stateOpenRes = await callMcp(handler, "tools/call", {
        name: "open_panel",
        arguments: {
          title: "Oversized state string",
          ui: [],
          state: { k0: "界".repeat(CCUI_UI_TEXT + 1) },
        },
      }, { ensureAscii });
      assert.equal(stateOpenRes.response.status, 200);
      const stateOpenRpc = JSON.parse(stateOpenRes.response.text);
      assert.equal(stateOpenRpc.result.isError, true);
      assert.match(stateOpenRpc.result.content[0].text, /state value/i);
    }

    // 4. state string > 1000 chars rejected in save_state (\uXXXX-escaped)
    const validOpen = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Valid panel for save_state limit", ui: [], state: { k0: "" } },
    });
    assert.equal(validOpen.response.status, 200);
    const job = JSON.parse(validOpen.response.text).result.structuredContent.job;

    const saveOverRes = await callMcp(handler, "tools/call", {
      name: "save_state",
      arguments: { job, state: { k0: "界".repeat(CCUI_UI_TEXT + 1) } },
    }, { ensureAscii: true });
    assert.equal(saveOverRes.response.status, 200);
    const saveOverRpc = JSON.parse(saveOverRes.response.text);
    assert.equal(saveOverRpc.result.isError, true);
    assert.match(saveOverRpc.result.content[0].text, /state value/i);
  } finally {
    handler.cleanup?.();
  }
});

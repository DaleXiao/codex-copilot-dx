import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createAdapterHandler } from "../src/adapter.mjs";
import {
  ccuiAssetReceiptKey,
  ccuiAssetReceiptsDirectory,
  ccuiThreadAssetDirectory,
  ccuiThreadHash,
  createCcuiAssetStore,
  extractSessionImageClaims,
  extractSessionImagePaths,
  isCcuiImagegenCall,
  writeCcuiAssetReceipt,
} from "../src/ccui/assets.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import {
  ccuiResponseOutcome,
  createCcuiPanels,
  extractCcuiRequestContinuation,
} from "../src/ccui/panels.mjs";
import { createImageHostBridge } from "../src/codex-image-host.mjs";
import { clearResponseHistoryForTests } from "../src/response-history.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";
import {
  createPanelHarness,
  findAll,
  hostCall,
  hostCalls,
  hostReply,
  loadPanelHtml as panelHtml,
  mountDynamic,
  settle,
} from "../test-support/ccui-harness.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZcAAAAASUVORK5CYII=",
  "base64",
);
const PNG_1X1_ALT = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function setupTempCodexHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-ccui-iso-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const codexHome = path.join(home, ".codex");
  const generatedRoot = path.join(codexHome, "generated_images", "ccdx");
  fs.mkdirSync(generatedRoot, { recursive: true });
  return { home, codexHome, generatedRoot };
}

function writeThreadImage(generatedRoot, threadId, filename, bytes = PNG_1X1) {
  const dir = ccuiThreadAssetDirectory(generatedRoot, threadId);
  assert.ok(dir, `expected thread directory for ${threadId}`);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, bytes);
  return { dir, filePath };
}

async function writeThreadImageWithReceipt(generatedRoot, threadId, callId, filename, bytes = PNG_1X1) {
  const { dir, filePath } = writeThreadImage(generatedRoot, threadId, filename, bytes);
  const { receiptPath, receipt } = await writeCcuiAssetReceipt({
    generatedRoot,
    threadId,
    callId,
    savedPath: filePath,
    bytes,
  });
  return { dir, filePath, receiptPath, receipt };
}

async function generateViaNativeImageHost(t, codexHome, threadId, callId, bytes = PNG_1X1) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-ccui-host-ws-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const events = new EventEmitter();
  const bridge = createImageHostBridge({
    baseUrl: "http://127.0.0.1:1/v1",
    codexHome,
    imageEnabled: async () => true,
    sendToCodex: value => events.emit("response", value),
    fetchImpl: async () => Response.json(
      { data: [{ b64_json: bytes.toString("base64") }] },
      { headers: { "X-CCDX-Image-Model": "gpt-image-2" } },
    ),
  });
  t.after(() => bridge.close());
  await bridge.client({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } });
  await bridge.client({ id: 2, method: "thread/start", params: { cwd: workspace } });
  bridge.codex({ id: 2, result: { thread: { id: threadId, cwd: workspace } } });
  const waiting = once(events, "response");
  const handled = bridge.codex({
    id: 3,
    method: "item/tool/call",
    params: {
      namespace: "ccdx_images",
      tool: "imagegen",
      threadId,
      ...(callId !== undefined ? { callId } : {}),
      arguments: { mode: "generate", prompt: "Isolation test image" },
    },
  });
  assert.equal(handled, true);
  const [{ result }] = await waiting;
  assert.equal(result.success, true);
  const { savedPath } = JSON.parse(result.contentItems[1].text);
  return { savedPath };
}

function renderPanelWithAsset(panels, continuation, assetPath) {
  const { job } = panels.open({ title: "Asset Probe" });
  const proj = panels.projection(continuation);
  proj.event("response.output_text.delta", {
    delta: `\`\`\`ccui-jsx ${job}\n<Image asset=${JSON.stringify(assetPath)} alt="Probe" />\n\`\`\`\n`,
  });
  proj.finish("complete");
  const read = panels.read(job, 0);
  const serialized = JSON.stringify(read.program);
  const token = serialized.match(/img_[0-9a-f]{12}/)?.[0] || null;
  return { job, read, serialized, token };
}

test("ccuiThreadHash, ccuiThreadAssetDirectory, and receipt helpers match codex-image-host and fail closed", async t => {
  const { generatedRoot } = setupTempCodexHome(t);
  const threadId = "0195a3f0-thread-alpha";
  const expectedHash = createHash("sha256").update(threadId).digest("hex").slice(0, 32);
  const expectedDir = path.join(generatedRoot, expectedHash);

  assert.equal(ccuiThreadHash(threadId), expectedHash);
  assert.equal(ccuiThreadHash(`session:${threadId}`), expectedHash);
  assert.equal(ccuiThreadHash(`  session:${threadId}  `), expectedHash);
  assert.equal(ccuiThreadAssetDirectory(generatedRoot, threadId), expectedDir);
  assert.equal(ccuiThreadAssetDirectory(generatedRoot, `session:${threadId}`), expectedDir);
  assert.equal(ccuiAssetReceiptsDirectory(generatedRoot), path.join(generatedRoot, ".receipts"));

  const key = ccuiAssetReceiptKey(expectedHash, "call_1", "demo.png");
  assert.match(key, /^[a-f0-9]{48}\.json$/);
  assert.equal(ccuiAssetReceiptKey(expectedHash, "  call_1  ", "demo.png"), key);
  assert.equal(ccuiAssetReceiptKey("not-a-hash", "call_1", "demo.png"), null);
  assert.equal(ccuiAssetReceiptKey(expectedHash, "", "demo.png"), null);
  assert.equal(ccuiAssetReceiptKey(expectedHash, "call\n1", "demo.png"), null);
  assert.equal(ccuiAssetReceiptKey(expectedHash, "call_1", ".hidden.png"), null);
  assert.equal(ccuiAssetReceiptKey(expectedHash, "call_1", "../escape.png"), null);
  assert.equal(ccuiAssetReceiptKey(expectedHash, "call_1", "sub/file.png"), null);

  // Missing, empty, control-character, or prefix-only session IDs must fail closed.
  for (const invalid of [null, undefined, "", "   ", "session:", "session:   ", "bad\nid", "bad\0id", 12345, {}]) {
    assert.equal(ccuiThreadHash(invalid), null, `expected null hash for ${JSON.stringify(invalid)}`);
    assert.equal(ccuiThreadAssetDirectory(generatedRoot, invalid), null, `expected null dir for ${JSON.stringify(invalid)}`);
  }
  assert.equal(ccuiThreadAssetDirectory("", threadId), null);
  assert.equal(ccuiAssetReceiptsDirectory(""), null);

  // writeCcuiAssetReceipt writes atomic 0o600 receipt with exact allowed fields and no raw threadId/path.
  const { filePath } = writeThreadImage(generatedRoot, threadId, "probe.png");
  const { receiptPath, receipt } = await writeCcuiAssetReceipt({
    generatedRoot,
    threadId,
    callId: "call_probe_1",
    savedPath: filePath,
    bytes: PNG_1X1,
    createdAt: 1700000000000,
  });
  assert.deepEqual(Object.keys(receipt).sort(), [
    "callId",
    "createdAt",
    "fileName",
    "namespace",
    "sha256",
    "threadHash",
    "tool",
    "version",
  ]);
  assert.equal(receipt.version, 1);
  assert.equal(receipt.namespace, "ccdx_images");
  assert.equal(receipt.tool, "imagegen");
  assert.equal(receipt.threadHash, expectedHash);
  assert.equal(receipt.callId, "call_probe_1");
  assert.equal(receipt.fileName, "probe.png");
  assert.equal(receipt.sha256, createHash("sha256").update(PNG_1X1).digest("hex"));
  assert.equal(receipt.createdAt, 1700000000000);
  const rawReceipt = fs.readFileSync(receiptPath, "utf8");
  assert.ok(!rawReceipt.includes(threadId), "receipt must not leak raw threadId");
  assert.ok(!rawReceipt.includes(generatedRoot), "receipt must not leak host filesystem paths");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(receiptPath).mode & 0o777, 0o600);
  }
  // Duplicate atomic wx write must reject.
  await assert.rejects(() => writeCcuiAssetReceipt({
    generatedRoot,
    threadId,
    callId: "call_probe_1",
    savedPath: filePath,
    bytes: PNG_1X1,
  }));
});

test("isCcuiImagegenCall, extractSessionImageClaims, and extractSessionImagePaths enforce strict provenance", () => {
  const p1 = "/tmp/codex/generated_images/ccdx/aaaa/one.png";
  const p2 = "/tmp/codex/generated_images/ccdx/aaaa/two.png";
  const p3 = "/tmp/codex/generated_images/ccdx/aaaa/three.png";
  const p4 = "/tmp/codex/generated_images/ccdx/aaaa/four.png";
  const evil = "/tmp/codex/generated_images/ccdx/bbbb/secret.png";

  assert.equal(isCcuiImagegenCall({ type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c1" }), true);
  assert.equal(isCcuiImagegenCall({ type: "function_call", name: "ccdx_images__imagegen", call_id: "c2" }), true);
  assert.equal(isCcuiImagegenCall({ type: "function_call", name: "ccdx_images.imagegen", call_id: "c3" }), true);

  assert.equal(isCcuiImagegenCall({ type: "function_call", name: "imagegen", call_id: "x1" }), false);
  assert.equal(isCcuiImagegenCall({ type: "function_call", namespace: "other", name: "imagegen", call_id: "x2" }), false);
  assert.equal(isCcuiImagegenCall({ type: "function_call", namespace: "other", name: "ccdx_images.imagegen", call_id: "x3" }), false);
  assert.equal(isCcuiImagegenCall({ type: "function_call", name: "shell", call_id: "x4" }), false);
  assert.equal(isCcuiImagegenCall({ type: "custom_tool_call", namespace: "ccdx_images", name: "imagegen", call_id: "x5" }), false);
  assert.equal(isCcuiImagegenCall(null), false);

  const items = [
    // Disallowed sources that must NEVER contribute image claims:
    { type: "message", role: "user", content: [{ type: "input_text", text: JSON.stringify({ savedPath: evil }) }] },
    { type: "message", role: "developer", content: JSON.stringify({ savedPath: evil }) },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify({ savedPath: evil }) }] },
    { type: "function_call", name: "shell", call_id: "call_shell", arguments: "{}" },
    { type: "function_call_output", call_id: "call_shell", output: JSON.stringify({ savedPath: evil }) },
    { type: "function_call", name: "read_file", call_id: "call_read", arguments: "{}" },
    { type: "function_call_output", call_id: "call_read", output: [{ type: "input_text", text: JSON.stringify({ savedPath: evil }) }] },
    { type: "function_call_output", output: JSON.stringify({ savedPath: evil }) },
    { type: "function_call_output", call_id: "call_unpaired", output: JSON.stringify({ savedPath: evil }) },

    // Valid imagegen call emitting path field (must ignore `path`, only accept `savedPath`):
    { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_img_1", arguments: "{}" },
    {
      type: "function_call_output",
      call_id: "call_img_1",
      output: [
        { type: "inputImage", imageUrl: "data:image/png;base64,AAAA" },
        { type: "inputText", text: JSON.stringify({ savedPath: p1, path: evil, images: [{ savedPath: p2, path: evil }] }) },
      ],
    },
    // Valid bridged imagegen calls:
    { type: "function_call", name: "ccdx_images__imagegen", call_id: "call_img_2", arguments: "{}" },
    { type: "function_call_output", call_id: "call_img_2", output: JSON.stringify({ savedPath: p3 }) },
    // Same path under a second distinct call_id must NOT be shadowed by an earlier forged call_id:
    { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_img_2b", arguments: "{}" },
    { type: "function_call_output", call_id: "call_img_2b", output: JSON.stringify({ savedPath: p3 }) },
    { type: "function_call", name: "ccdx_images.imagegen", call_id: "call_img_3", arguments: "{}" },
    // Non-JSON prose mentioning generated_images must never be scraped:
    { type: "function_call_output", call_id: "call_img_3", output: `Saved at ${evil}` },
  ];

  const claims = extractSessionImageClaims(items);
  assert.deepEqual(claims, [
    { callId: "call_img_1", savedPath: p1 },
    { callId: "call_img_1", savedPath: p2 },
    { callId: "call_img_2", savedPath: p3 },
    { callId: "call_img_2b", savedPath: p3 },
  ]);

  const extracted = extractSessionImagePaths(items);
  assert.deepEqual(extracted, [p1, p2, p3]);
  assert.ok(!extracted.includes(evil));

  // Explicit allowedCallIds lets continuation callers verify delta outputs without echoing function_call:
  const fromAllowedClaims = extractSessionImageClaims(
    [{ type: "function_call_output", call_id: "call_prev_img", output: JSON.stringify({ savedPath: p4 }) }],
    { allowedCallIds: new Set(["call_prev_img"]) },
  );
  assert.deepEqual(fromAllowedClaims, [{ callId: "call_prev_img", savedPath: p4 }]);
  const fromAllowed = extractSessionImagePaths(
    [{ type: "function_call_output", call_id: "call_prev_img", output: JSON.stringify({ savedPath: p4 }) }],
    { allowedCallIds: new Set(["call_prev_img"]) },
  );
  assert.deepEqual(fromAllowed, [p4]);
});

test("cross-thread image path registration and read are blocked across every attack vector", async t => {
  const { home, generatedRoot } = setupTempCodexHome(t);
  const { dir: dirA, filePath: threadAFile } = await writeThreadImageWithReceipt(generatedRoot, "thread-A", "call_a_real", "a.png");
  const { dir: dirB } = await writeThreadImageWithReceipt(generatedRoot, "thread-B", "call_b_real", "b.png");

  // Symlink inside Thread B pointing to Thread A's image:
  const symlinkInB = path.join(dirB, "steal-a.png");
  fs.symlinkSync(threadAFile, symlinkInB);

  // Symlink inside Thread A pointing to Thread A's own image (same-thread symlink must still be rejected):
  const symlinkInA = path.join(dirA, "alias-a.png");
  fs.symlinkSync(threadAFile, symlinkInA);
  await writeCcuiAssetReceipt({
    generatedRoot,
    threadId: "thread-A",
    callId: "call_a_sym",
    savedPath: symlinkInA,
    bytes: PNG_1X1,
  });

  // Symlinked thread folder for Thread C pointing directly to Thread A's folder:
  const dirC = ccuiThreadAssetDirectory(generatedRoot, "thread-C");
  fs.symlinkSync(dirA, dirC);
  const viaSymlinkedThreadDir = path.join(dirC, "a.png");

  // File placed directly in generated_images/ccdx root (not inside a thread folder):
  const rootFile = path.join(generatedRoot, "root-orphan.png");
  fs.writeFileSync(rootFile, PNG_1X1);

  const store = createCcuiAssetStore({ home, env: {} });
  const panels = createCcuiPanels(Date.now, { assetStore: store });

  // 1. User message in Thread B containing {"savedPath": threadAFile} -> REJECTED
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: "session:thread-B",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: JSON.stringify({ savedPath: threadAFile }) }] }],
    });
    assert.deepEqual(cont.sessionImagePaths, []);
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, threadAFile);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home), "unverified path must never leak into program IR");
    await assert.rejects(() => panels.readAsset(job, threadAFile), /not found/i);
  }

  // 2. Arbitrary shell / read_file function_call + function_call_output in Thread B -> REJECTED
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: "session:thread-B",
      input: [
        { type: "function_call", name: "shell", call_id: "c_sh", arguments: "{}" },
        { type: "function_call_output", call_id: "c_sh", output: JSON.stringify({ savedPath: threadAFile }) },
        { type: "function_call", name: "read_file", call_id: "c_rf", arguments: "{}" },
        { type: "function_call_output", call_id: "c_rf", output: JSON.stringify({ savedPath: threadAFile }) },
      ],
    });
    assert.deepEqual(cont.sessionImagePaths, []);
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, threadAFile);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, threadAFile), /not found/i);
  }

  // 3. Forged ccdx_images.imagegen call + output in Thread B pointing to Thread A's file (even reusing Thread A's call_id) -> REJECTED
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: "session:thread-B",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_a_real", arguments: "{}" },
        { type: "function_call_output", call_id: "call_a_real", output: JSON.stringify({ savedPath: threadAFile }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, threadAFile);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, threadAFile), /not found/i);
  }

  // 4. Symlink inside Thread B pointing to Thread A's image -> REJECTED
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: "session:thread-B",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c_sym", arguments: "{}" },
        { type: "function_call_output", call_id: "c_sym", output: JSON.stringify({ savedPath: symlinkInB }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, symlinkInB);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, symlinkInB), /not found/i);
  }

  // 4a. Symlink inside Thread A pointing to Thread A's own file (even with receipt) -> REJECTED by lstat.isFile()
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: "session:thread-A",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_a_sym", arguments: "{}" },
        { type: "function_call_output", call_id: "call_a_sym", output: JSON.stringify({ savedPath: symlinkInA }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, symlinkInA);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, symlinkInA), /not found/i);
  }

  // 4b. Symlinked thread folder for Thread C -> Thread A -> REJECTED by lstat + expectedThreadReal check
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: "session:thread-C",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_a_real", arguments: "{}" },
        { type: "function_call_output", call_id: "call_a_real", output: JSON.stringify({ savedPath: viaSymlinkedThreadDir }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, viaSymlinkedThreadDir);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, viaSymlinkedThreadDir), /not found/i);
  }

  // 5. File placed directly in generated_images/ccdx root (outside hashed thread dir) -> REJECTED
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: "session:thread-B",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c_root", arguments: "{}" },
        { type: "function_call_output", call_id: "c_root", output: JSON.stringify({ savedPath: rootFile }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, rootFile);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, rootFile), /not found/i);
  }

  // 6. Panel with NO sessionId (null) -> REJECTED (fail closed)
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: null,
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_a_real", arguments: "{}" },
        { type: "function_call_output", call_id: "call_a_real", output: JSON.stringify({ savedPath: threadAFile }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, threadAFile);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, threadAFile), /not found/i);
  }

  // 7. Defense-in-depth inside store: plain strings refused, conflicting sessionId refused, readAsset re-verifies panel.scope.sessionId
  {
    const directPanel = { scope: { sourceScope: "test", sessionId: "session:thread-B" } };
    store.registerPaths(directPanel, [{ callId: "call_a_real", savedPath: threadAFile }], "session:thread-A");
    assert.equal(directPanel.assets?.size ?? 0, 0, "conflicting panel.scope.sessionId vs sessionId arg must be refused");

    const plainStringPanel = { scope: { sourceScope: "test", sessionId: "session:thread-A" } };
    store.registerPaths(plainStringPanel, [threadAFile]);
    assert.equal(plainStringPanel.assets?.size ?? 0, 0, "plain string paths without callId must fail closed");
    store.registerPaths(plainStringPanel, [{ savedPath: threadAFile }]);
    assert.equal(plainStringPanel.assets?.size ?? 0, 0, "claim missing callId must fail closed");

    const panelA = { scope: { sourceScope: "test", sessionId: "session:thread-A" } };
    store.registerPaths(panelA, [{ callId: "call_a_real", savedPath: threadAFile }]);
    const idA = store.resolveRef(panelA, threadAFile);
    assert.ok(idA);
    assert.ok(await store.readAsset(panelA, idA));

    // If panel scope is later cleared or changed, readAsset must refuse even with cached dataUrl:
    panelA.scope.sessionId = "session:thread-B";
    assert.equal(await store.readAsset(panelA, idA), null);
    panelA.scope.sessionId = null;
    assert.equal(await store.readAsset(panelA, idA), null);
  }

  // 8. open({ jsx }) must never leak unverified asset paths into program IR
  {
    const opened = panels.open({ title: "Open JSX", jsx: `<Image asset=${JSON.stringify(threadAFile)} alt="No" />` });
    assert.ok(!JSON.stringify(opened.program).includes(home));
    assert.deepEqual(opened.program.assets, []);
  }
});

test("host execution receipt verification accepts same-thread receipt and rejects missing, cross-thread, mismatched callId, and tampered receipts", async t => {
  const { home, codexHome, generatedRoot } = setupTempCodexHome(t);
  const store = createCcuiAssetStore({ home, env: {} });
  const panels = createCcuiPanels(Date.now, { assetStore: store });

  // 1. Same-thread trusted host receipt produced end-to-end by createImageHostBridge -> SUCCEEDS
  const { savedPath: hostFileA } = await generateViaNativeImageHost(t, codexHome, "thread-host-A", "call_host_a1", PNG_1X1);
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: "session:thread-host-A",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_host_a1", arguments: "{}" },
        { type: "function_call_output", call_id: "call_host_a1", output: JSON.stringify({ savedPath: hostFileA }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, hostFileA);
    assert.ok(token, "same-thread trusted host receipt must register asset");
    assert.ok(!serialized.includes(home));
    const asset = await panels.readAsset(job, token);
    assert.match(asset.dataUrl, /^data:image\/png;base64,/);
  }

  // 2. Missing host receipt (file in Thread A dir + paired imagegen call/output + matching session_id, NO receipt) -> REJECTED
  {
    const { filePath: unreceiptedA } = writeThreadImage(generatedRoot, "thread-host-A", "no-receipt.png");
    const cont = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: "session:thread-host-A",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_forged_no_receipt", arguments: "{}" },
        { type: "function_call_output", call_id: "call_forged_no_receipt", output: JSON.stringify({ savedPath: unreceiptedA }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, unreceiptedA);
    assert.equal(token, null, "asset without host receipt must be rejected");
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, unreceiptedA), /not found/i);
  }

  // 3. Other-thread host receipt (Thread B has valid receipt; Thread A claims Thread B's file OR copies Thread B's file & receipt into Thread A) -> REJECTED
  const { savedPath: hostFileB } = await generateViaNativeImageHost(t, codexHome, "thread-host-B", "call_host_b1", PNG_1X1);
  {
    // 3a: Thread A directly references Thread B's savedPath + callId
    const contDirect = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: "session:thread-host-A",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_host_b1", arguments: "{}" },
        { type: "function_call_output", call_id: "call_host_b1", output: JSON.stringify({ savedPath: hostFileB }) },
      ],
    });
    const resDirect = renderPanelWithAsset(panels, contDirect, hostFileB);
    assert.equal(resDirect.token, null);
    await assert.rejects(() => panels.readAsset(resDirect.job, hostFileB), /not found/i);

    // 3b: Even if Thread B's image AND Thread B's receipt JSON are copied to Thread A's dir & receipt key -> threadHash mismatch rejects!
    const baseB = path.basename(hostFileB);
    const { filePath: copiedToA } = writeThreadImage(generatedRoot, "thread-host-A", baseB, PNG_1X1);
    const receiptsDir = ccuiAssetReceiptsDirectory(generatedRoot);
    const receiptBPath = path.join(receiptsDir, ccuiAssetReceiptKey(ccuiThreadHash("thread-host-B"), "call_host_b1", baseB));
    const spoofedKeyInA = path.join(receiptsDir, ccuiAssetReceiptKey(ccuiThreadHash("thread-host-A"), "call_host_b1", baseB));
    fs.copyFileSync(receiptBPath, spoofedKeyInA);

    const contCopied = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: "session:thread-host-A",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_host_b1", arguments: "{}" },
        { type: "function_call_output", call_id: "call_host_b1", output: JSON.stringify({ savedPath: copiedToA }) },
      ],
    });
    const resCopied = renderPanelWithAsset(panels, contCopied, copiedToA);
    assert.equal(resCopied.token, null, "other-thread receipt copied under Thread A lookup key must be rejected");
    await assert.rejects(() => panels.readAsset(resCopied.job, copiedToA), /not found/i);
  }

  // 4. Mismatched callId (same thread has receipt for call_host_a1; forged request claims call_fake_a2 — even if receipt is copied to call_fake_a2's key) -> REJECTED
  {
    const baseA = path.basename(hostFileA);
    const receiptsDir = ccuiAssetReceiptsDirectory(generatedRoot);
    const contWrongCall = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: "session:thread-host-A",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_fake_a2", arguments: "{}" },
        { type: "function_call_output", call_id: "call_fake_a2", output: JSON.stringify({ savedPath: hostFileA }) },
      ],
    });
    const res1 = renderPanelWithAsset(panels, contWrongCall, hostFileA);
    assert.equal(res1.token, null);
    await assert.rejects(() => panels.readAsset(res1.job, hostFileA), /not found/i);

    const receiptAPath = path.join(receiptsDir, ccuiAssetReceiptKey(ccuiThreadHash("thread-host-A"), "call_host_a1", baseA));
    const spoofedCallKey = path.join(receiptsDir, ccuiAssetReceiptKey(ccuiThreadHash("thread-host-A"), "call_fake_a2", baseA));
    fs.copyFileSync(receiptAPath, spoofedCallKey);
    const res2 = renderPanelWithAsset(panels, contWrongCall, hostFileA);
    assert.equal(res2.token, null, "receipt with mismatched callId inside JSON must be rejected");
    await assert.rejects(() => panels.readAsset(res2.job, hostFileA), /not found/i);
  }

  // 5. Post-receipt file tampering (before registration AND after cached readAsset), receipt deletion, unknown receipt fields, symlinked receipt, symlinked .receipts
  {
    // 5a: Tamper image bytes before registration -> rejected by sha256 check
    const { filePath: tamperedPre } = await writeThreadImageWithReceipt(generatedRoot, "thread-host-A", "call_tamper_pre", "tamper-pre.png", PNG_1X1);
    fs.writeFileSync(tamperedPre, PNG_1X1_ALT);
    const panelPre = { scope: { sourceScope: "codex", sessionId: "session:thread-host-A" } };
    store.registerPaths(panelPre, [{ callId: "call_tamper_pre", savedPath: tamperedPre }]);
    assert.equal(panelPre.assets?.size ?? 0, 0, "tampered file must fail registration");

    // 5b: Valid registration + cached readAsset, then tamper image bytes -> subsequent readAsset fails closed!
    const { filePath: tamperedPost } = await writeThreadImageWithReceipt(generatedRoot, "thread-host-A", "call_tamper_post", "tamper-post.png", PNG_1X1);
    const panelPost = { scope: { sourceScope: "codex", sessionId: "session:thread-host-A" } };
    store.registerPaths(panelPost, [{ callId: "call_tamper_post", savedPath: tamperedPost }]);
    const idPost = store.resolveRef(panelPost, tamperedPost);
    assert.ok(idPost);
    assert.ok(await store.readAsset(panelPost, idPost));
    fs.writeFileSync(tamperedPost, PNG_1X1_ALT);
    assert.equal(await store.readAsset(panelPost, idPost), null, "post-cache image tampering must fail closed");

    // 5c: Valid registration + cached readAsset, then delete receipt -> subsequent readAsset fails closed!
    const { filePath: deletedReceiptImg, receiptPath: deletedReceiptPath } = await writeThreadImageWithReceipt(
      generatedRoot, "thread-host-A", "call_del_receipt", "del-receipt.png", PNG_1X1,
    );
    const panelDel = { scope: { sourceScope: "codex", sessionId: "session:thread-host-A" } };
    store.registerPaths(panelDel, [{ callId: "call_del_receipt", savedPath: deletedReceiptImg }]);
    const idDel = store.resolveRef(panelDel, deletedReceiptImg);
    assert.ok(await store.readAsset(panelDel, idDel));
    fs.unlinkSync(deletedReceiptPath);
    assert.equal(await store.readAsset(panelDel, idDel), null, "deleting host receipt must invalidate cached asset");

    // 5d: Receipt with extra unknown key -> rejected!
    const { filePath: extraKeyImg, receiptPath: extraKeyReceiptPath, receipt: extraKeyReceipt } = await writeThreadImageWithReceipt(
      generatedRoot, "thread-host-A", "call_extra_key", "extra-key.png", PNG_1X1,
    );
    fs.writeFileSync(extraKeyReceiptPath, JSON.stringify({ ...extraKeyReceipt, extra: "nope" }));
    const panelExtra = { scope: { sourceScope: "codex", sessionId: "session:thread-host-A" } };
    store.registerPaths(panelExtra, [{ callId: "call_extra_key", savedPath: extraKeyImg }]);
    assert.equal(panelExtra.assets?.size ?? 0, 0, "receipt with unknown keys must be rejected");

    // 5e: Symlinked receipt file -> rejected!
    const { filePath: symReceiptImg, receiptPath: symReceiptPath } = await writeThreadImageWithReceipt(
      generatedRoot, "thread-host-A", "call_sym_receipt", "sym-receipt.png", PNG_1X1,
    );
    const outsideReceipt = path.join(home, "outside-receipt.json");
    fs.renameSync(symReceiptPath, outsideReceipt);
    fs.symlinkSync(outsideReceipt, symReceiptPath);
    const panelSymReceipt = { scope: { sourceScope: "codex", sessionId: "session:thread-host-A" } };
    store.registerPaths(panelSymReceipt, [{ callId: "call_sym_receipt", savedPath: symReceiptImg }]);
    assert.equal(panelSymReceipt.assets?.size ?? 0, 0, "symlinked receipt file must be rejected");

    // 5f: Symlinked .receipts directory -> rejected!
    const { home: homeSym, generatedRoot: genSym } = setupTempCodexHome(t);
    const { filePath: symDirImg, receiptPath: symDirReceipt } = await writeThreadImageWithReceipt(
      genSym, "thread-sym-dir", "call_sym_dir", "sym-dir.png", PNG_1X1,
    );
    const realReceiptsDir = ccuiAssetReceiptsDirectory(genSym);
    const movedReceiptsDir = path.join(homeSym, "moved-receipts");
    fs.renameSync(realReceiptsDir, movedReceiptsDir);
    fs.symlinkSync(movedReceiptsDir, realReceiptsDir);
    assert.ok(fs.existsSync(path.join(movedReceiptsDir, path.basename(symDirReceipt))));
    const storeSym = createCcuiAssetStore({ home: homeSym, env: {} });
    const panelSymDir = { scope: { sourceScope: "codex", sessionId: "session:thread-sym-dir" } };
    storeSym.registerPaths(panelSymDir, [{ callId: "call_sym_dir", savedPath: symDirImg }]);
    assert.equal(panelSymDir.assets?.size ?? 0, 0, "symlinked .receipts directory must be rejected");
  }
});

test("same-thread image reuse works across all Codex wire shapes, history prefix, and previous_response_id deltas", async t => {
  const { home, generatedRoot } = setupTempCodexHome(t);
  const threadId = "thread-legit-42";
  const { filePath: img1 } = await writeThreadImageWithReceipt(generatedRoot, threadId, "c_ns_1", "one.png");
  const { filePath: img2 } = await writeThreadImageWithReceipt(generatedRoot, threadId, "c_br_1", "two.png");
  const { filePath: img3 } = await writeThreadImageWithReceipt(generatedRoot, threadId, "c_hist_img", "three.png");
  const { filePath: img4 } = await writeThreadImageWithReceipt(generatedRoot, threadId, "c_delta_img", "four.png");
  const { filePath: imgDeltaNoReceipt } = writeThreadImage(generatedRoot, threadId, "five-unreceipted.png");
  const { filePath: imgEvilSameThread } = writeThreadImage(generatedRoot, threadId, "from-shell.png");

  const store = createCcuiAssetStore({ home, env: {} });
  const panels = createCcuiPanels(Date.now, { assetStore: store });

  // 1. Namespaced function_call + inputImage/inputText content array output (session:<threadId>)
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: `session:${threadId}`,
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c_ns_1", arguments: "{}" },
        {
          type: "function_call_output",
          call_id: "c_ns_1",
          output: [
            { type: "inputImage", imageUrl: `data:image/png;base64,${PNG_1X1.toString("base64")}` },
            { type: "inputText", text: JSON.stringify({ savedPath: img1, model: "gpt-image-2" }) },
          ],
        },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, img1);
    assert.ok(token, "namespaced imagegen output must resolve to img_ token");
    assert.ok(!serialized.includes(home));
    const asset = await panels.readAsset(job, token);
    assert.match(asset.dataUrl, /^data:image\/png;base64,/);
  }

  // 2. Bridged ccdx_images__imagegen + JSON string output (raw <threadId> without session: prefix)
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: threadId,
      input: [
        { type: "function_call", name: "ccdx_images__imagegen", call_id: "c_br_1", arguments: "{}" },
        { type: "function_call_output", call_id: "c_br_1", output: JSON.stringify({ savedPath: img2 }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, img2);
    assert.ok(token, "bridged ccdx_images__imagegen output must resolve to img_ token");
    assert.ok(!serialized.includes(home));
    const asset = await panels.readAsset(job, token);
    assert.match(asset.dataUrl, /^data:image\/png;base64,/);
  }

  // 3. Multi-turn where function_call is in history prefix (< currentInputStart) and function_call_output is in current slice
  {
    const fullHistory = [
      { type: "function_call", name: "shell", call_id: "old_shell_call", arguments: "{}" },
      { type: "function_call_output", call_id: "old_shell_call", output: "old output" },
      { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c_hist_img", arguments: "{}" },
      // currentInputStart = 3:
      { type: "function_call_output", call_id: "c_hist_img", output: JSON.stringify({ savedPath: img3 }) },
    ];
    const currentSlice = fullHistory.slice(3);
    const cont = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: `session:${threadId}`,
      previousResponseId: "resp_hist_1",
      input: currentSlice,
      assetInput: fullHistory,
    });
    // answeredCallIds MUST stay limited to currentSlice (never includes old_shell_call)
    assert.deepEqual([...cont.answeredCallIds], ["c_hist_img"]);
    assert.deepEqual(cont.sessionImagePaths, [img3]);
    assert.deepEqual(cont.sessionImageClaims, [{ callId: "c_hist_img", savedPath: img3 }]);

    const { job, serialized, token } = renderPanelWithAsset(panels, cont, img3);
    assert.ok(token);
    assert.ok(!serialized.includes(home));
    const asset = await panels.readAsset(job, token);
    assert.match(asset.dataUrl, /^data:image\/png;base64,/);
  }

  // 4. Pure previous_response_id delta request: receipted imagegen SUCCEEDS, unreceipted imagegen & shell REJECTED
  {
    const { job } = panels.open({ title: "Delta Continuation" });
    const cont1 = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: `session:${threadId}`,
      input: [{ type: "message", role: "user", content: "Make a diagram" }],
    });
    const proj1 = panels.projection(cont1);
    proj1.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${job}\n<Text>Loading...</Text>\n\`\`\`\n`,
    });
    const outcome1 = ccuiResponseOutcome({
      id: "resp_delta_turn1",
      status: "completed",
      output: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c_delta_img", arguments: "{}" },
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c_delta_no_receipt", arguments: "{}" },
        { type: "function_call", name: "shell", call_id: "c_delta_shell", arguments: "{}" },
      ],
    });
    assert.equal(outcome1.status, "live");
    assert.deepEqual([...outcome1.continuation.pendingImagegenCallIds], ["c_delta_img", "c_delta_no_receipt"]);
    proj1.finish(outcome1.status, outcome1.continuation);

    // Turn 2 sends ONLY previous_response_id + delta function_call_output items (no function_call echoed):
    const cont2 = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: `session:${threadId}`,
      previousResponseId: "resp_delta_turn1",
      input: [
        { type: "function_call_output", call_id: "c_delta_img", output: JSON.stringify({ savedPath: img4 }) },
        { type: "function_call_output", call_id: "c_delta_no_receipt", output: JSON.stringify({ savedPath: imgDeltaNoReceipt }) },
        { type: "function_call_output", call_id: "c_delta_shell", output: JSON.stringify({ savedPath: imgEvilSameThread }) },
      ],
    });
    assert.deepEqual(cont2.sessionImagePaths, []);

    const proj2 = panels.projection(cont2);
    proj2.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${job}\n<Stack><Image asset=${JSON.stringify(img4)} alt="OK" /><Image asset=${JSON.stringify(imgDeltaNoReceipt)} alt="NoReceipt" /><Image asset=${JSON.stringify(imgEvilSameThread)} alt="Shell" /></Stack>\n\`\`\`\n`,
    });
    proj2.finish("complete");

    const read = panels.read(job, 0);
    const serialized = JSON.stringify(read.program);
    assert.ok(!serialized.includes(home), "no host paths may leak into program IR");
    assert.equal(read.program.assets.length, 1, "only receipted c_delta_img asset must be registered");
    const asset = await panels.readAsset(job, read.program.assets[0]);
    assert.match(asset.dataUrl, /^data:image\/png;base64,/);
    await assert.rejects(() => panels.readAsset(job, imgDeltaNoReceipt), /not found/i);
    await assert.rejects(() => panels.readAsset(job, imgEvilSameThread), /not found/i);
  }
});

test("end-to-end responses-handler + native image host registers same-thread receipted image and blocks missing/cross-thread receipts", async t => {
  clearResponseHistoryForTests();
  t.after(() => clearResponseHistoryForTests());

  const { home, codexHome, generatedRoot } = setupTempCodexHome(t);
  const { savedPath: fileA } = await generateViaNativeImageHost(t, codexHome, "e2e-thread-a", "call_e2e_img", PNG_1X1);
  const { filePath: unreceiptedA } = writeThreadImage(generatedRoot, "e2e-thread-a", "unreceipted-a.png");

  const turns = [];
  const sse = event => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  const handler = createAdapterHandler({
    dashboardOptions: { home, serviceControl: { codexCcuiEnabled: () => true } },
    env: {},
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => {
      const events = turns.shift();
      assert.ok(events, "unexpected upstream request");
      return new Response(new ReadableStream({
        start(controller) {
          for (const event of events) controller.enqueue(sse(event));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  t.after(() => handler.cleanup?.());

  const mcpCall = async (name, args) => {
    const req = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })]);
    Object.assign(req, {
      method: "POST",
      url: CCUI_MCP_PATH,
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:2026", "content-type": "application/json" },
    });
    const res = await invokeAdapterRequest({}, req, handler);
    assert.equal(res.status, 200);
    return JSON.parse(res.text).result;
  };

  const sendResponses = async (body, sessionId) => {
    const req = Readable.from([JSON.stringify(body)]);
    Object.assign(req, {
      method: "POST",
      url: "/v1/responses",
      socket: { remoteAddress: "127.0.0.1" },
      headers: {
        host: "127.0.0.1:2026",
        "content-type": "application/json",
        originator: "codex_desktop",
        ...(sessionId ? { session_id: sessionId } : {}),
      },
    });
    const res = await invokeAdapterRequest({}, req, handler);
    assert.equal(res.status, 200);
    return res;
  };

  // 1. Thread A with real native host receipt: Turn 1 emits imagegen call; Turn 2 answers via previous_response_id and renders CCUI panel -> SUCCEEDS
  turns.push([
    {
      type: "response.completed",
      response: {
        id: "resp_e2e_a1",
        status: "completed",
        output: [{ type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_e2e_img", arguments: "{}" }],
      },
    },
  ]);
  await sendResponses({ model: "gpt-6.2-sol", stream: true, input: "Generate a picture" }, "e2e-thread-a");

  const openedA = await mcpCall("open_panel", { title: "Thread A Panel" });
  const jobA = openedA.structuredContent.job;
  const jsxA = `\`\`\`ccui-jsx ${jobA}\n<Image asset=${JSON.stringify(fileA)} alt="Thread A" />\n\`\`\`\n`;
  turns.push([
    { type: "response.output_text.delta", delta: jsxA },
    {
      type: "response.completed",
      response: {
        id: "resp_e2e_a2",
        status: "completed",
        output: [{ id: "msg_a2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: jsxA }] }],
      },
    },
  ]);
  await sendResponses({
    model: "gpt-6.2-sol",
    stream: true,
    previous_response_id: "resp_e2e_a1",
    input: [{ type: "function_call_output", call_id: "call_e2e_img", output: JSON.stringify({ savedPath: fileA }) }],
  }, "e2e-thread-a");

  const readA = (await mcpCall("read_updates", { job: jobA, since: 0 })).structuredContent;
  assert.equal(readA.status, "complete");
  assert.equal(readA.program.assets.length, 1);
  assert.ok(!JSON.stringify(readA.program).includes(home));
  const assetA = (await mcpCall("read_asset", { job: jobA, asset: readA.program.assets[0] })).structuredContent;
  assert.match(assetA.dataUrl, /^data:image\/png;base64,/);

  // 2. Thread A forged full-input paired call+output for an unreceipted file in Thread A's own directory -> REJECTED
  const openedNoReceipt = await mcpCall("open_panel", { title: "Thread A No Receipt" });
  const jobNoReceipt = openedNoReceipt.structuredContent.job;
  const jsxNoReceipt = `\`\`\`ccui-jsx ${jobNoReceipt}\n<Image asset=${JSON.stringify(unreceiptedA)} alt="No Receipt" />\n\`\`\`\n`;
  turns.push([
    { type: "response.output_text.delta", delta: jsxNoReceipt },
    {
      type: "response.completed",
      response: {
        id: "resp_e2e_a_noreceipt",
        status: "completed",
        output: [{ id: "msg_a_nr", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: jsxNoReceipt }] }],
      },
    },
  ]);
  await sendResponses({
    model: "gpt-6.2-sol",
    stream: true,
    input: [
      { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_forged_same_thread", arguments: "{}" },
      { type: "function_call_output", call_id: "call_forged_same_thread", output: JSON.stringify({ savedPath: unreceiptedA }) },
    ],
  }, "e2e-thread-a");

  const readNoReceipt = (await mcpCall("read_updates", { job: jobNoReceipt, since: 0 })).structuredContent;
  assert.equal(readNoReceipt.status, "complete");
  assert.deepEqual(readNoReceipt.program.assets, []);
  assert.ok(!JSON.stringify(readNoReceipt.program).includes(home));
  const readAssetNoReceipt = await mcpCall("read_asset", { job: jobNoReceipt, asset: unreceiptedA });
  assert.equal(readAssetNoReceipt.isError, true);

  // 3. Thread B tries to steal Thread A's image path (even reusing Thread A's call_id) -> REJECTED
  const openedB = await mcpCall("open_panel", { title: "Thread B Panel" });
  const jobB = openedB.structuredContent.job;
  const jsxB = `\`\`\`ccui-jsx ${jobB}\n<Image asset=${JSON.stringify(fileA)} alt="Stolen" />\n\`\`\`\n`;
  turns.push([
    { type: "response.output_text.delta", delta: jsxB },
    {
      type: "response.completed",
      response: {
        id: "resp_e2e_b1",
        status: "completed",
        output: [{ id: "msg_b1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: jsxB }] }],
      },
    },
  ]);
  await sendResponses({
    model: "gpt-6.2-sol",
    stream: true,
    input: [
      { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_e2e_img", arguments: "{}" },
      { type: "function_call_output", call_id: "call_e2e_img", output: JSON.stringify({ savedPath: fileA }) },
    ],
  }, "e2e-thread-b");

  const readB = (await mcpCall("read_updates", { job: jobB, since: 0 })).structuredContent;
  assert.equal(readB.status, "complete");
  assert.deepEqual(readB.program.assets, []);
  assert.ok(!JSON.stringify(readB.program).includes(home));
  const readAssetB = await mcpCall("read_asset", { job: jobB, asset: fileA });
  assert.equal(readAssetB.isError, true);
});

async function mountCompleteWithLongPoll(html, data, options = {}) {
  const harness = createPanelHarness(html, options);
  harness.context.window = harness.context;
  const init = harness.sent.find(msg => msg.method === "ui/initialize");
  harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });
  await Promise.resolve();
  harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data } });
  await settle();
  return harness;
}

test("B8: JSON UI image.asset strips paths on open, rewrites to img_* on patch, and registers assets for complete: true panels", async t => {
  const { home, generatedRoot } = setupTempCodexHome(t);
  const { filePath: imgA1 } = await writeThreadImageWithReceipt(generatedRoot, "thread-json-A", "call_ja1", "ja1.png", PNG_1X1);
  const { filePath: imgA2 } = await writeThreadImageWithReceipt(generatedRoot, "thread-json-A", "call_ja2", "ja2.png", PNG_1X1_ALT);
  const { filePath: unreceiptedA } = writeThreadImage(generatedRoot, "thread-json-A", "ja-unreceipted.png", PNG_1X1);
  const store = createCcuiAssetStore({ home, env: {} });
  const panels = createCcuiPanels(Date.now, { assetStore: store });

  const contA = extractCcuiRequestContinuation({
    sourceScope: "codex",
    sessionId: "session:thread-json-A",
    input: [
      { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ja1", arguments: "{}" },
      { type: "function_call_output", call_id: "call_ja1", output: JSON.stringify({ savedPath: imgA1 }) },
      { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ja2", arguments: "{}" },
      { type: "function_call_output", call_id: "call_ja2", output: JSON.stringify({ savedPath: imgA2 }) },
      { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ja_no_rcpt", arguments: "{}" },
      { type: "function_call_output", call_id: "call_ja_no_rcpt", output: JSON.stringify({ savedPath: unreceiptedA }) },
    ],
  });
  const contB = extractCcuiRequestContinuation({
    sourceScope: "codex",
    sessionId: "session:thread-json-B",
    input: [
      { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ja1", arguments: "{}" },
      { type: "function_call_output", call_id: "call_ja1", output: JSON.stringify({ savedPath: imgA1 }) },
    ],
  });

  // 1. open({ ui }) must NEVER leak raw host paths, and unrelated/container patches must still work after stripping
  {
    const opened = panels.open({
      title: "Open JSON UI",
      ui: [
        { id: "hdr", type: "heading", text: "Before" },
        {
          id: "box",
          type: "stack",
          gap: 8,
          children: [{ id: "pic", type: "image", asset: unreceiptedA, alt: "No Leak" }],
        },
      ],
    });
    assert.equal(opened.ui[1].children[0].asset, "", "open({ ui }) must strip unresolved image.asset");
    assert.ok(!JSON.stringify(opened.ui).includes(home), "host path must not appear in open result");
    assert.equal(panels.read(opened.job, 0).ui[1].children[0].asset, "");
    await assert.rejects(() => panels.readAsset(opened.job, unreceiptedA), /not found/i);

    const proj = panels.projection(contA);
    proj.event("response.output_text.delta", {
      delta: `\`\`\`ccui ${opened.job}\n${JSON.stringify({ patch: { id: "hdr", set: { text: "After" } } })}\n\`\`\`\n`,
    });
    assert.equal(panels.read(opened.job, 0).ui[0].text, "After", "unrelated patch must succeed with stripped image node");
    assert.equal(panels.read(opened.job, 0).ui[1].children[0].asset, "");

    // Patching a parent container's non-children field while it holds a stripped image child must succeed
    proj.event("response.output_text.delta", {
      delta: `\`\`\`ccui ${opened.job}\n${JSON.stringify({ patch: { id: "box", set: { gap: 16 } } })}\n\`\`\`\n`,
    });
    assert.equal(panels.read(opened.job, 0).ui[1].gap, 16);
    assert.equal(panels.read(opened.job, 0).ui[1].children[0].asset, "");

    // Patching image.asset to a verified same-thread asset rewrites to opaque img_* token
    proj.event("response.output_text.delta", {
      delta: `\`\`\`ccui ${opened.job}\n${JSON.stringify({ patch: { id: "pic", set: { asset: imgA1 } } })}\n\`\`\`\n`,
    });
    const readPatched = panels.read(opened.job, 0);
    assert.match(readPatched.ui[1].children[0].asset, /^img_[0-9a-f]{12}$/);
    assert.ok(!JSON.stringify(readPatched.ui).includes(home));
    const assetData = await panels.readAsset(opened.job, readPatched.ui[1].children[0].asset);
    assert.match(assetData.dataUrl, /^data:image\/png;base64,/);

    // Patching another field keeps the existing img_* token intact
    proj.event("response.output_text.delta", {
      delta: `\`\`\`ccui ${opened.job}\n${JSON.stringify({ patch: { id: "pic", set: { alt: "Verified" } } })}\n\`\`\`\n`,
    });
    assert.equal(panels.read(opened.job, 0).ui[1].children[0].asset, readPatched.ui[1].children[0].asset);
    assert.equal(panels.read(opened.job, 0).ui[1].children[0].alt, "Verified");

    // Replacing ui with verified + unreceipted images rewrites verified to img_* and strips unreceipted to ""
    proj.event("response.output_text.delta", {
      delta: `\`\`\`ccui ${opened.job}\n${JSON.stringify({
        ui: [
          { id: "ok", type: "image", asset: imgA2, alt: "OK2" },
          { id: "bad", type: "image", asset: unreceiptedA, alt: "Bad" },
        ],
      })}\n\`\`\`\n`,
    });
    proj.finish("complete");
    const readUi = panels.read(opened.job, 0);
    assert.match(readUi.ui[0].asset, /^img_[0-9a-f]{12}$/);
    assert.equal(readUi.ui[1].asset, "");
    assert.ok(!JSON.stringify(readUi.ui).includes(home));
    assert.match((await panels.readAsset(opened.job, readUi.ui[0].asset)).dataUrl, /^data:image\/png;base64,/);
    await assert.rejects(() => panels.readAsset(opened.job, unreceiptedA), /not found/i);
  }

  // 2. Cross-thread JSON UI stream must strip Thread A's path and refuse readAsset
  {
    const { job } = panels.open({ title: "Cross Thread JSON UI" });
    const projB = panels.projection(contB);
    projB.event("response.output_text.delta", {
      delta: `\`\`\`ccui ${job}\n${JSON.stringify({ ui: [{ id: "stolen", type: "image", asset: imgA1, alt: "Stolen" }] })}\n\`\`\`\n`,
    });
    projB.finish("complete");
    const readB = panels.read(job, 0);
    assert.equal(readB.ui[0].asset, "");
    assert.ok(!JSON.stringify(readB.ui).includes(home));
    await assert.rejects(() => panels.readAsset(job, imgA1), /not found/i);
  }

  // 3. complete: true panel stays live until projection() resolves same-thread assets, then transitions to complete
  {
    const completeUiArgs = {
      title: "Complete JSON Asset",
      ui: [{ id: "pic", type: "image", asset: imgA1, alt: "Done" }],
      complete: true,
    };
    panels.observeResponse(
      { sourceScope: "codex", sessionId: "session:thread-json-A" },
      {
        id: "resp_complete_open_1",
        status: "completed",
        output: [{ type: "function_call", namespace: "ccui", name: "open_panel", call_id: "call_open_complete_1", arguments: JSON.stringify(completeUiArgs) }],
      },
    );
    const openedComplete = panels.open(completeUiArgs);
    assert.equal(openedComplete.ui[0].asset, "", "open_panel complete: true must not leak raw path before scope verification");
    assert.ok(!JSON.stringify(openedComplete.ui).includes(home));
    await assert.rejects(() => panels.readAsset(openedComplete.job, imgA1), /not found/i);

    const beforeCont = panels.read(openedComplete.job, 0);
    assert.equal(beforeCont.status, "live", "complete: true panel with pending asset must report live before continuation");
    assert.equal(beforeCont.ui[0].asset, "");

    const contCompleteA = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: "session:thread-json-A",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ja1", arguments: "{}" },
        { type: "function_call_output", call_id: "call_ja1", output: JSON.stringify({ savedPath: imgA1 }) },
        { type: "function_call_output", call_id: "call_open_complete_1", output: JSON.stringify(openedComplete) },
      ],
    });
    panels.projection(contCompleteA);
    assert.equal(openedComplete.ui[0].asset, "", "earlier open() return object must remain unmutated");
    const readComplete = panels.read(openedComplete.job, 0);
    assert.equal(readComplete.status, "complete");
    assert.match(readComplete.ui[0].asset, /^img_[0-9a-f]{12}$/);
    assert.ok(!JSON.stringify(readComplete.ui).includes(home));
    const completeAsset = await panels.readAsset(openedComplete.job, readComplete.ui[0].asset);
    assert.match(completeAsset.dataUrl, /^data:image\/png;base64,/);

    // Cross-thread complete: true panel must fail closed and finish cleanly as complete
    const crossArgs = {
      title: "Cross Thread Complete",
      ui: [{ id: "pic", type: "image", asset: imgA1, alt: "No" }],
      complete: true,
    };
    const openedCross = panels.open(crossArgs);
    const contCompleteB = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: "session:thread-json-B",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ja1", arguments: "{}" },
        { type: "function_call_output", call_id: "call_ja1", output: JSON.stringify({ savedPath: imgA1 }) },
        { type: "function_call", namespace: "ccui", name: "open_panel", call_id: "call_open_cross_b", arguments: JSON.stringify(crossArgs) },
        { type: "function_call_output", call_id: "call_open_cross_b", output: JSON.stringify(openedCross) },
      ],
    });
    panels.projection(contCompleteB);
    const readCross = panels.read(openedCross.job, 0);
    assert.equal(readCross.status, "complete");
    assert.equal(readCross.ui[0].asset, "");
    assert.ok(!JSON.stringify(readCross.ui).includes(home));
    await assert.rejects(() => panels.readAsset(openedCross.job, imgA1), /not found/i);

    // Isolated single-turn complete: true JSX panel registers & resolves verified same-thread asset
    const completeJsxArgs = {
      title: "Complete JSX Asset",
      jsx: `<Image asset=${JSON.stringify(imgA2)} alt="JSX Done" />`,
      complete: true,
    };
    const openedJsx = panels.open(completeJsxArgs);
    assert.deepEqual(openedJsx.program.assets, []);
    assert.ok(!JSON.stringify(openedJsx.program).includes(home));
    const contCompleteJsxA = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: "session:thread-json-A",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ja2", arguments: "{}" },
        { type: "function_call_output", call_id: "call_ja2", output: JSON.stringify({ savedPath: imgA2 }) },
        { type: "function_call", namespace: "ccui", name: "open_panel", call_id: "call_open_jsx_a", arguments: JSON.stringify(completeJsxArgs) },
        { type: "function_call_output", call_id: "call_open_jsx_a", output: JSON.stringify(openedJsx) },
      ],
    });
    panels.projection(contCompleteJsxA);
    const readJsxComplete = panels.read(openedJsx.job, 0);
    assert.equal(readJsxComplete.status, "complete");
    assert.equal(readJsxComplete.program.assets.length, 1);
    assert.match(readJsxComplete.program.assets[0], /^img_[0-9a-f]{12}$/);
    assert.ok(!JSON.stringify(readJsxComplete.program).includes(home));
    assert.match((await panels.readAsset(openedJsx.job, readJsxComplete.program.assets[0])).dataUrl, /^data:image\/png;base64,/);
  }
});

test("B8 lifecycle (mounted panel): complete: true JSON UI and JSX panels reading before Responses continuation receive same-thread opaque asset and promptly stop polling", async t => {
  const { home, generatedRoot } = setupTempCodexHome(t);
  const { filePath: imgA1 } = await writeThreadImageWithReceipt(generatedRoot, "thread-mount-A", "call_ma1", "ma1.png", PNG_1X1);
  const { filePath: imgA2 } = await writeThreadImageWithReceipt(generatedRoot, "thread-mount-A", "call_ma2", "ma2.png", PNG_1X1_ALT);
  const html = await panelHtml();
  const store = createCcuiAssetStore({ home, env: {} });
  const panels = createCcuiPanels(Date.now, { assetStore: store });

  // 1. Long-poll mounted JSON UI panel reads BEFORE Responses continuation (and resists cross-thread hijack)
  {
    const args = {
      title: "Mounted Complete JSON",
      ui: [{ id: "pic", type: "image", asset: imgA1, alt: "Mounted JSON" }],
      complete: true,
    };
    panels.observeResponse(
      { sourceScope: "codex", sessionId: "session:thread-mount-A" },
      {
        id: "resp_mount_open_1",
        status: "completed",
        output: [{ type: "function_call", namespace: "ccui", name: "open_panel", call_id: "call_mount_open_1", arguments: JSON.stringify(args) }],
      },
    );
    const opened = panels.open(args);
    assert.equal(opened.ui[0].asset, "");
    assert.ok(!JSON.stringify(opened).includes(home));

    const harness = await mountCompleteWithLongPoll(html, opened);
    try {
      const root = harness.elements.get("ui-root");
      const img = findAll(root, n => n.getAttribute("data-ui-id") === "pic")[0];
      assert.ok(img);
      assert.equal(img.getAttribute("src"), null, "initial stripped mount must not set src");

      const firstPoll = hostCall(harness, "read_updates");
      assert.ok(firstPoll);
      assert.equal(firstPoll.params.arguments.since, 0);
      assert.equal(firstPoll.params.arguments.waitMs, 12000);

      let waitSettled = false;
      const waitPromise = panels.readWait(
        firstPoll.params.arguments.job,
        firstPoll.params.arguments.since,
        firstPoll.params.arguments.waitMs,
      ).then(res => {
        waitSettled = true;
        return res;
      });
      await settle();
      assert.equal(waitSettled, false, "read_updates before continuation must stay pending instead of completing early");

      // Forged wrong-thread continuation referencing Thread A's job must NOT resolve or cancel Thread A's wait
      const hijackCont = extractCcuiRequestContinuation({
        sourceScope: "codex",
        sessionId: "session:thread-mount-B",
        input: [
          { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ma1", arguments: "{}" },
          { type: "function_call_output", call_id: "call_ma1", output: JSON.stringify({ savedPath: imgA1 }) },
          { type: "function_call_output", call_id: "call_mount_open_1", output: JSON.stringify(opened) },
        ],
      });
      panels.projection(hijackCont);
      await settle();
      assert.equal(waitSettled, false, "wrong-thread projection must not prematurely terminate pending asset wait");

      // Same-thread Responses continuation resolves ownership & registers opaque img_* asset
      const contA = extractCcuiRequestContinuation({
        sourceScope: "codex",
        sessionId: "session:thread-mount-A",
        input: [
          { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ma1", arguments: "{}" },
          { type: "function_call_output", call_id: "call_ma1", output: JSON.stringify({ savedPath: imgA1 }) },
          { type: "function_call_output", call_id: "call_mount_open_1", output: JSON.stringify(opened) },
        ],
      });
      panels.projection(contA);
      const resolvedUpdate = await waitPromise;
      assert.equal(resolvedUpdate.status, "complete");
      assert.equal(resolvedUpdate.revision, 1);
      assert.match(resolvedUpdate.ui[0].asset, /^img_[0-9a-f]{12}$/);
      assert.ok(!JSON.stringify(resolvedUpdate).includes(home));

      hostReply(harness, firstPoll, resolvedUpdate);
      await settle();

      const assetReq = hostCall(harness, "read_asset");
      assert.ok(assetReq, "mounted panel must fetch resolved opaque asset");
      assert.equal(assetReq.params.arguments.asset, resolvedUpdate.ui[0].asset);
      const assetData = await panels.readAsset(assetReq.params.arguments.job, assetReq.params.arguments.asset);
      hostReply(harness, assetReq, assetData);
      await settle();

      assert.match(img.getAttribute("src") || "", /^data:image\/png;base64,/);
      assert.equal(harness.elements.get("live-badge").textContent, "Complete");
      assert.equal(harness.api.getRevision(), 1);

      // Prompt termination: advancing polling timers must NOT trigger any further read_updates
      harness.advanceTimers(50);
      harness.advanceTimers(300);
      await settle();
      assert.equal(hostCalls(harness, "read_updates").length, 1, "polling must terminate immediately once resolved and complete");
    } finally {
      harness.cleanup();
    }
  }

  // 2. Non-long-poll mounted JSON UI panel (read) stays alive before continuation, then resolves and stops polling
  {
    const args = {
      title: "Mounted Non-Long-Poll JSON",
      ui: [{ id: "pic", type: "image", asset: imgA1, alt: "Non Long Poll" }],
      complete: true,
    };
    panels.observeResponse(
      { sourceScope: "codex", sessionId: "session:thread-mount-A" },
      {
        id: "resp_mount_open_2",
        status: "completed",
        output: [{ type: "function_call", namespace: "ccui", name: "open_panel", call_id: "call_mount_open_2", arguments: JSON.stringify(args) }],
      },
    );
    const opened = panels.open(args);
    const harness = await mountDynamic(html, opened);
    try {
      const poll1 = hostCall(harness, "read_updates");
      const before = panels.read(poll1.params.arguments.job, poll1.params.arguments.since);
      assert.equal(before.status, "live");
      assert.equal(before.ui[0].asset, "");
      hostReply(harness, poll1, before);
      await settle();

      assert.ok(harness.scheduledMs().includes(300), "non-long-poll follow() must stay alive and schedule next poll");
      harness.advanceTimers(300);
      await settle();
      assert.equal(hostCalls(harness, "read_updates").length, 2);

      const contA = extractCcuiRequestContinuation({
        sourceScope: "codex",
        sessionId: "session:thread-mount-A",
        input: [
          { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ma1", arguments: "{}" },
          { type: "function_call_output", call_id: "call_ma1", output: JSON.stringify({ savedPath: imgA1 }) },
          { type: "function_call_output", call_id: "call_mount_open_2", output: JSON.stringify(opened) },
        ],
      });
      panels.projection(contA);

      const poll2 = hostCall(harness, "read_updates");
      const after = panels.read(poll2.params.arguments.job, poll2.params.arguments.since);
      assert.equal(after.status, "complete");
      assert.match(after.ui[0].asset, /^img_[0-9a-f]{12}$/);
      hostReply(harness, poll2, after);
      await settle();

      const assetReq = hostCall(harness, "read_asset");
      assert.ok(assetReq);
      hostReply(harness, assetReq, await panels.readAsset(assetReq.params.arguments.job, assetReq.params.arguments.asset));
      await settle();

      const img = findAll(harness.elements.get("ui-root"), n => n.getAttribute("data-ui-id") === "pic")[0];
      assert.match(img.getAttribute("src") || "", /^data:image\/png;base64,/);
      assert.equal(harness.elements.get("live-badge").textContent, "Complete");

      harness.advanceTimers(300);
      await settle();
      assert.equal(hostCalls(harness, "read_updates").length, 2, "non-long-poll loop must stop cleanly after resolution");
    } finally {
      harness.cleanup();
    }
  }

  // 3. Long-poll mounted JSX v2 complete: true panel reads BEFORE continuation, then renders resolved <Image> and stops polling
  {
    const jsxArgs = {
      title: "Mounted Complete JSX",
      jsx: `<Image asset=${JSON.stringify(imgA2)} alt="Mounted JSX" />`,
      complete: true,
    };
    panels.observeResponse(
      { sourceScope: "codex", sessionId: "session:thread-mount-A" },
      {
        id: "resp_mount_jsx_1",
        status: "completed",
        output: [{ type: "function_call", namespace: "ccui", name: "open_panel", call_id: "call_mount_jsx_1", arguments: JSON.stringify(jsxArgs) }],
      },
    );
    const openedJsx = panels.open(jsxArgs);
    assert.deepEqual(openedJsx.program.assets, []);
    assert.ok(!JSON.stringify(openedJsx).includes(home));

    const harness = await mountCompleteWithLongPoll(html, openedJsx);
    try {
      const root = harness.elements.get("ui-root");
      const img = findAll(root, n => n.tagName === "IMG")[0];
      assert.ok(img);
      assert.equal(img.getAttribute("src"), null);

      const firstPoll = hostCall(harness, "read_updates");
      let waitSettled = false;
      const waitPromise = panels.readWait(
        firstPoll.params.arguments.job,
        firstPoll.params.arguments.since,
        firstPoll.params.arguments.waitMs,
      ).then(res => {
        waitSettled = true;
        return res;
      });
      await settle();
      assert.equal(waitSettled, false, "JSX complete: true panel must wait for continuation before exiting");

      const contJsxA = extractCcuiRequestContinuation({
        sourceScope: "codex",
        sessionId: "session:thread-mount-A",
        input: [
          { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ma2", arguments: "{}" },
          { type: "function_call_output", call_id: "call_ma2", output: JSON.stringify({ savedPath: imgA2 }) },
          { type: "function_call_output", call_id: "call_mount_jsx_1", output: JSON.stringify(openedJsx) },
        ],
      });
      panels.projection(contJsxA);
      const resolvedUpdate = await waitPromise;
      assert.equal(resolvedUpdate.status, "complete");
      assert.equal(resolvedUpdate.revision, 1);
      assert.equal(resolvedUpdate.program.assets.length, 1);
      assert.match(resolvedUpdate.program.assets[0], /^img_[0-9a-f]{12}$/);
      assert.ok(!JSON.stringify(resolvedUpdate).includes(home));

      hostReply(harness, firstPoll, resolvedUpdate);
      await settle();

      const assetReq = hostCall(harness, "read_asset");
      assert.ok(assetReq);
      assert.equal(assetReq.params.arguments.asset, resolvedUpdate.program.assets[0]);
      hostReply(harness, assetReq, await panels.readAsset(assetReq.params.arguments.job, assetReq.params.arguments.asset));
      await settle();

      assert.match(img.getAttribute("src") || "", /^data:image\/png;base64,/);
      assert.equal(harness.elements.get("live-badge").textContent, "Complete");

      harness.advanceTimers(50);
      harness.advanceTimers(300);
      await settle();
      assert.equal(hostCalls(harness, "read_updates").length, 1, "JSX panel polling must stop promptly after resolution");
    } finally {
      harness.cleanup();
    }
  }
});

test("B8 lifecycle (bounded terminal outcomes): complete: true panel terminates promptly on rejected asset, pending deadline, no-asset fast path, and handles concurrent save_state", async t => {
  const { home, generatedRoot } = setupTempCodexHome(t);
  const { filePath: imgA1 } = await writeThreadImageWithReceipt(generatedRoot, "thread-term-A", "call_ta1", "ta1.png", PNG_1X1);
  const { filePath: unreceiptedA } = writeThreadImage(generatedRoot, "thread-term-A", "ta-unreceipted.png", PNG_1X1);
  const html = await panelHtml();
  const store = createCcuiAssetStore({ home, env: {} });

  // 1. Rejected/unreceipted asset wakes waiting read_updates IMMEDIATELY with complete + empty asset and stops polling
  {
    const panels = createCcuiPanels(Date.now, { assetStore: store });
    const args = {
      title: "Rejected Complete Asset",
      ui: [{ id: "pic", type: "image", asset: unreceiptedA, alt: "No Receipt" }],
      complete: true,
    };
    panels.observeResponse(
      { sourceScope: "codex", sessionId: "session:thread-term-A" },
      {
        id: "resp_reject_1",
        status: "completed",
        output: [{ type: "function_call", namespace: "ccui", name: "open_panel", call_id: "call_reject_1", arguments: JSON.stringify(args) }],
      },
    );
    const opened = panels.open(args);
    const harness = await mountCompleteWithLongPoll(html, opened);
    try {
      const firstPoll = hostCall(harness, "read_updates");
      const waitPromise = panels.readWait(
        firstPoll.params.arguments.job,
        firstPoll.params.arguments.since,
        firstPoll.params.arguments.waitMs,
      );
      await settle();

      const contRejected = extractCcuiRequestContinuation({
        sourceScope: "codex",
        sessionId: "session:thread-term-A",
        input: [
          { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_unrcpt", arguments: "{}" },
          { type: "function_call_output", call_id: "call_unrcpt", output: JSON.stringify({ savedPath: unreceiptedA }) },
          { type: "function_call_output", call_id: "call_reject_1", output: JSON.stringify(opened) },
        ],
      });
      const started = Date.now();
      panels.projection(contRejected);
      const reply = await waitPromise;
      assert.ok(Date.now() - started < 1000, "rejected asset continuation must wake waiter immediately without waiting full timeout");
      assert.equal(reply.status, "complete");
      assert.equal(reply.ui[0].asset, "");
      assert.ok(!JSON.stringify(reply).includes(home));

      hostReply(harness, firstPoll, reply);
      await settle();

      const img = findAll(harness.elements.get("ui-root"), n => n.getAttribute("data-ui-id") === "pic")[0];
      assert.equal(img.getAttribute("src"), null);
      assert.equal(hostCalls(harness, "read_asset").length, 0);
      assert.equal(harness.elements.get("live-badge").textContent, "Complete");

      harness.advanceTimers(50);
      harness.advanceTimers(300);
      await settle();
      assert.equal(hostCalls(harness, "read_updates").length, 1, "polling must exit immediately on rejected asset");
    } finally {
      harness.cleanup();
    }
  }

  // 2. Missing continuation (abandoned turn) terminates cleanly at bounded pendingAssetTimeoutMs deadline
  {
    let nowMs = 1_700_000_000_000;
    const panels = createCcuiPanels(() => nowMs, { assetStore: store, pendingAssetTimeoutMs: 60 });
    const opened = panels.open({
      title: "Abandoned Complete Asset",
      ui: [{ id: "pic", type: "image", asset: imgA1, alt: "Abandoned" }],
      complete: true,
    });
    const harness = await mountCompleteWithLongPoll(html, opened);
    // Test-owned ref'ed keepalive keeps Node's event loop alive (especially Node 22)
    // while awaiting panels.readWait()'s production unref'ed deadline timer.
    const keepalive = setInterval(() => {}, 20);
    try {
      const firstPoll = hostCall(harness, "read_updates");
      const beforeDeadline = panels.read(opened.job, 0);
      assert.equal(beforeDeadline.status, "live", "before deadline, read() must still report live");
      assert.equal(beforeDeadline.ui[0].asset, "");

      let waitSettled = false;
      const started = Date.now();
      const waitPromise = panels.readWait(
        firstPoll.params.arguments.job,
        firstPoll.params.arguments.since,
        firstPoll.params.arguments.waitMs,
      ).then(res => {
        waitSettled = true;
        return res;
      });

      // Still strictly before pendingAssetsDeadline: read() stays live and readWait() stays pending.
      nowMs += 30;
      assert.equal(panels.read(opened.job, 0).status, "live");
      await Promise.resolve();
      assert.equal(waitSettled, false, "readWait() must remain pending before pendingAssetsDeadline");

      // Advance deterministic clock past pendingAssetsDeadline before the unref'ed readWait timer fires
      // (without calling panels.read(), so settlement comes strictly from the production unref'ed timer).
      nowMs += 30;
      const reply = await waitPromise;
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 5000, `pending asset deadline should settle promptly well before long-poll timeout (got ${elapsed}ms)`);
      assert.equal(reply.status, "complete");
      assert.equal(reply.ui[0].asset, "");
      assert.ok(!JSON.stringify(reply).includes(home));

      hostReply(harness, firstPoll, reply);
      await settle();

      assert.equal(harness.elements.get("live-badge").textContent, "Complete");
      assert.equal(hostCalls(harness, "read_asset").length, 0);
      harness.advanceTimers(50);
      harness.advanceTimers(300);
      await settle();
      assert.equal(hostCalls(harness, "read_updates").length, 1, "polling must exit cleanly after pending asset deadline");
    } finally {
      clearInterval(keepalive);
      harness.cleanup();
    }
  }

  // 3. Concurrent save_state before Turn 2 continuation preserves user state and still delivers resolved asset
  {
    const panels = createCcuiPanels(Date.now, { assetStore: store });
    const args = {
      title: "Interactive Complete Asset",
      ui: [
        { id: "chk", type: "checkbox", key: "agree", label: "Agree" },
        { id: "pic", type: "image", asset: imgA1, alt: "Interactive" },
      ],
      complete: true,
    };
    panels.observeResponse(
      { sourceScope: "codex", sessionId: "session:thread-term-A" },
      {
        id: "resp_interactive_1",
        status: "completed",
        output: [{ type: "function_call", namespace: "ccui", name: "open_panel", call_id: "call_interactive_1", arguments: JSON.stringify(args) }],
      },
    );
    const opened = panels.open(args);
    const harness = await mountCompleteWithLongPoll(html, opened);
    try {
      const poll1 = hostCall(harness, "read_updates");
      const wait1 = panels.readWait(poll1.params.arguments.job, poll1.params.arguments.since, poll1.params.arguments.waitMs);
      await settle();

      // User toggles checkbox and saves state BEFORE Responses Turn 2 arrives
      const saved = panels.saveState(opened.job, { agree: true });
      assert.equal(saved.status, "live");
      assert.equal(saved.revision, 1);

      const update1 = await wait1;
      assert.equal(update1.status, "live");
      assert.equal(update1.revision, 1);
      assert.equal(update1.state.agree, true);
      hostReply(harness, poll1, update1);
      await settle();

      harness.advanceTimers(50);
      await settle();
      const poll2 = hostCall(harness, "read_updates");
      assert.equal(poll2.params.arguments.since, 1);
      const wait2 = panels.readWait(poll2.params.arguments.job, poll2.params.arguments.since, poll2.params.arguments.waitMs);
      await settle();

      const contA = extractCcuiRequestContinuation({
        sourceScope: "codex",
        sessionId: "session:thread-term-A",
        input: [
          { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ta1", arguments: "{}" },
          { type: "function_call_output", call_id: "call_ta1", output: JSON.stringify({ savedPath: imgA1 }) },
          { type: "function_call_output", call_id: "call_interactive_1", output: JSON.stringify(opened) },
        ],
      });
      panels.projection(contA);
      const update2 = await wait2;
      assert.equal(update2.status, "complete");
      assert.equal(update2.revision, 2);
      assert.match(update2.ui[1].asset, /^img_[0-9a-f]{12}$/);
      assert.equal(update2.state, undefined, "unchanged state is omitted on delta since=1");
      assert.equal(panels.read(opened.job, 0).state.agree, true);

      hostReply(harness, poll2, update2);
      await settle();

      const assetReq = hostCall(harness, "read_asset");
      assert.ok(assetReq);
      hostReply(harness, assetReq, await panels.readAsset(assetReq.params.arguments.job, assetReq.params.arguments.asset));
      await settle();

      const img = findAll(harness.elements.get("ui-root"), n => n.getAttribute("data-ui-id") === "pic")[0];
      assert.match(img.getAttribute("src") || "", /^data:image\/png;base64,/);
      assert.equal(harness.api.getState().agree, true);
      assert.equal(harness.elements.get("live-badge").textContent, "Complete");

      harness.advanceTimers(50);
      harness.advanceTimers(300);
      await settle();
      assert.equal(hostCalls(harness, "read_updates").length, 2);
    } finally {
      harness.cleanup();
    }
  }

  // 4. Server-side mcp_call complete: true panel resolves immediately via observeResponse when request carries sessionImageClaims
  {
    const panels = createCcuiPanels(Date.now, { assetStore: store });
    const args = {
      title: "Server MCP Call Complete",
      ui: [{ id: "pic", type: "image", asset: imgA1, alt: "MCP" }],
      complete: true,
    };
    const opened = panels.open(args);
    const waitPromise = panels.readWait(opened.job, 0, 12000);
    await settle();
    const cont = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: "session:thread-term-A",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_ta1", arguments: "{}" },
        { type: "function_call_output", call_id: "call_ta1", output: JSON.stringify({ savedPath: imgA1 }) },
      ],
    });
    panels.observeResponse(cont, {
      id: "resp_mcp_call_complete",
      status: "completed",
      output: [{
        type: "mcp_call",
        id: "mcp_1",
        server_label: "ccui",
        name: "open_panel",
        arguments: JSON.stringify(args),
        output: JSON.stringify(opened),
      }],
    });
    const res = await waitPromise;
    assert.equal(res.status, "complete");
    assert.match(res.ui[0].asset, /^img_[0-9a-f]{12}$/);
    assert.match((await panels.readAsset(opened.job, res.ui[0].asset)).dataUrl, /^data:image\/png;base64,/);
  }

  // 5. complete: true panel WITHOUT pending assets (text or inline data: src) completes immediately with zero wait
  {
    const panels = createCcuiPanels(Date.now, { assetStore: store });
    const inlineSrc = `data:image/png;base64,${PNG_1X1.toString("base64")}`;
    const opened = panels.open({
      title: "Inline Complete",
      ui: [{ id: "inlinePic", type: "image", src: inlineSrc, alt: "Inline" }],
      complete: true,
    });
    const started = Date.now();
    const res = await panels.readWait(opened.job, 0, 12000);
    assert.ok(Date.now() - started < 200, "complete: true panel without pending assets must return immediately");
    assert.equal(res.status, "complete");
    assert.equal(res.ui[0].src, inlineSrc);
  }
});

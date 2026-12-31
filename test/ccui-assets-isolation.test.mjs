import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createAdapterHandler } from "../src/adapter.mjs";
import {
  ccuiThreadAssetDirectory,
  createCcuiAssetStore,
  extractSessionImagePaths,
  isCcuiImagegenCall,
} from "../src/ccui/assets.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import {
  ccuiResponseOutcome,
  createCcuiPanels,
  extractCcuiRequestContinuation,
} from "../src/ccui/panels.mjs";
import { clearResponseHistoryForTests } from "../src/response-history.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZcAAAAASUVORK5CYII=",
  "base64",
);

function setupTempCodexHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-ccui-iso-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const generatedRoot = path.join(home, ".codex", "generated_images", "ccdx");
  fs.mkdirSync(generatedRoot, { recursive: true });
  return { home, generatedRoot };
}

function writeThreadImage(generatedRoot, threadId, filename) {
  const dir = ccuiThreadAssetDirectory(generatedRoot, threadId);
  assert.ok(dir, `expected thread directory for ${threadId}`);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, PNG_1X1);
  return { dir, filePath };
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

test("ccuiThreadAssetDirectory matches codex-image-host sha256(threadId).slice(0,32) and fails closed", () => {
  const root = "/tmp/fake-codex/generated_images/ccdx";
  const threadId = "0195a3f0-thread-alpha";
  const expectedHash = createHash("sha256").update(threadId).digest("hex").slice(0, 32);
  const expectedDir = path.join(root, expectedHash);

  assert.equal(ccuiThreadAssetDirectory(root, threadId), expectedDir);
  assert.equal(ccuiThreadAssetDirectory(root, `session:${threadId}`), expectedDir);
  assert.equal(ccuiThreadAssetDirectory(root, `  session:${threadId}  `), expectedDir);

  // Missing, empty, control-character, or prefix-only session IDs must fail closed.
  for (const invalid of [null, undefined, "", "   ", "session:", "session:   ", "bad\nid", "bad\0id", 12345, {}]) {
    assert.equal(ccuiThreadAssetDirectory(root, invalid), null, `expected null for ${JSON.stringify(invalid)}`);
  }
  assert.equal(ccuiThreadAssetDirectory("", threadId), null);
});

test("isCcuiImagegenCall and extractSessionImagePaths enforce strict ccdx_images.imagegen provenance", () => {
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

  const extracted = extractSessionImagePaths([
    // Disallowed sources that must NEVER contribute image paths:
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
    { type: "function_call", name: "ccdx_images.imagegen", call_id: "call_img_3", arguments: "{}" },
    // Non-JSON prose mentioning generated_images must never be scraped:
    { type: "function_call_output", call_id: "call_img_3", output: `Saved at ${evil}` },
  ]);

  assert.deepEqual(extracted, [p1, p2, p3]);
  assert.ok(!extracted.includes(evil));

  // Explicit allowedCallIds lets continuation callers verify delta outputs without echoing function_call:
  const fromAllowed = extractSessionImagePaths(
    [{ type: "function_call_output", call_id: "call_prev_img", output: JSON.stringify({ savedPath: p4 }) }],
    { allowedCallIds: new Set(["call_prev_img"]) },
  );
  assert.deepEqual(fromAllowed, [p4]);
});

test("cross-thread image path registration and read are blocked across every attack vector", async t => {
  const { home, generatedRoot } = setupTempCodexHome(t);
  const { dir: dirA, filePath: threadAFile } = writeThreadImage(generatedRoot, "thread-A", "a.png");
  const { dir: dirB } = writeThreadImage(generatedRoot, "thread-B", "b.png");

  // Symlink inside Thread B pointing to Thread A's image:
  const symlinkInB = path.join(dirB, "steal-a.png");
  fs.symlinkSync(threadAFile, symlinkInB);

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

  // 3. Forged ccdx_images.imagegen call + output in Thread B pointing to Thread A's file -> REJECTED by per-thread dir isolation
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: "session:thread-B",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c_forge", arguments: "{}" },
        { type: "function_call_output", call_id: "c_forge", output: JSON.stringify({ savedPath: threadAFile }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, threadAFile);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, threadAFile), /not found/i);
  }

  // 4. Symlink inside Thread B pointing to Thread A's image -> REJECTED by realpath + isStrictlyInside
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

  // 4b. Symlinked thread folder for Thread C -> Thread A -> REJECTED by expectedThreadReal check
  {
    const cont = extractCcuiRequestContinuation({
      sourceScope: "test",
      sessionId: "session:thread-C",
      input: [
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c_symdir", arguments: "{}" },
        { type: "function_call_output", call_id: "c_symdir", output: JSON.stringify({ savedPath: viaSymlinkedThreadDir }) },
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
        { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "c_nosess", arguments: "{}" },
        { type: "function_call_output", call_id: "c_nosess", output: JSON.stringify({ savedPath: threadAFile }) },
      ],
    });
    const { job, serialized, token } = renderPanelWithAsset(panels, cont, threadAFile);
    assert.equal(token, null);
    assert.ok(!serialized.includes(home));
    await assert.rejects(() => panels.readAsset(job, threadAFile), /not found/i);
  }

  // 7. Defense-in-depth inside store: conflicting sessionId refused & readAsset re-verifies panel.scope.sessionId
  {
    const directPanel = { scope: { sourceScope: "test", sessionId: "session:thread-B" } };
    store.registerPaths(directPanel, [threadAFile], "session:thread-A");
    assert.equal(directPanel.assets?.size ?? 0, 0, "conflicting panel.scope.sessionId vs sessionId arg must be refused");

    const panelA = { scope: { sourceScope: "test", sessionId: "session:thread-A" } };
    store.registerPaths(panelA, [threadAFile]);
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

test("same-thread image reuse works across all Codex wire shapes, history prefix, and previous_response_id deltas", async t => {
  const { home, generatedRoot } = setupTempCodexHome(t);
  const threadId = "thread-legit-42";
  const { filePath: img1 } = writeThreadImage(generatedRoot, threadId, "one.png");
  const { filePath: img2 } = writeThreadImage(generatedRoot, threadId, "two.png");
  const { filePath: img3 } = writeThreadImage(generatedRoot, threadId, "three.png");
  const { filePath: img4 } = writeThreadImage(generatedRoot, threadId, "four.png");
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

    const { job, serialized, token } = renderPanelWithAsset(panels, cont, img3);
    assert.ok(token);
    assert.ok(!serialized.includes(home));
    const asset = await panels.readAsset(job, token);
    assert.match(asset.dataUrl, /^data:image\/png;base64,/);
  }

  // 4. Pure previous_response_id delta request where Turn N emitted both imagegen and shell calls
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
        { type: "function_call", name: "shell", call_id: "c_delta_shell", arguments: "{}" },
      ],
    });
    assert.equal(outcome1.status, "live");
    assert.deepEqual([...outcome1.continuation.pendingImagegenCallIds], ["c_delta_img"]);
    proj1.finish(outcome1.status, outcome1.continuation);

    // Turn 2 sends ONLY previous_response_id + delta function_call_output items (no function_call echoed):
    const cont2 = extractCcuiRequestContinuation({
      sourceScope: "codex",
      sessionId: `session:${threadId}`,
      previousResponseId: "resp_delta_turn1",
      input: [
        { type: "function_call_output", call_id: "c_delta_img", output: JSON.stringify({ savedPath: img4 }) },
        { type: "function_call_output", call_id: "c_delta_shell", output: JSON.stringify({ savedPath: imgEvilSameThread }) },
      ],
    });
    assert.deepEqual(cont2.sessionImagePaths, []);

    const proj2 = panels.projection(cont2);
    proj2.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${job}\n<Stack><Image asset=${JSON.stringify(img4)} alt="OK" /><Image asset=${JSON.stringify(imgEvilSameThread)} alt="Shell" /></Stack>\n\`\`\`\n`,
    });
    proj2.finish("complete");

    const read = panels.read(job, 0);
    const serialized = JSON.stringify(read.program);
    assert.ok(!serialized.includes(home), "no host paths may leak into program IR");
    assert.equal(read.program.assets.length, 1, "only c_delta_img asset must be registered, not c_delta_shell");
    const asset = await panels.readAsset(job, read.program.assets[0]);
    assert.match(asset.dataUrl, /^data:image\/png;base64,/);
    await assert.rejects(() => panels.readAsset(job, imgEvilSameThread), /not found/i);
  }
});

test("end-to-end responses-handler previous_response_id flow registers same-thread imagegen and blocks cross-thread", async t => {
  clearResponseHistoryForTests();
  t.after(() => clearResponseHistoryForTests());

  const { home, generatedRoot } = setupTempCodexHome(t);
  const { filePath: fileA } = writeThreadImage(generatedRoot, "e2e-thread-a", "gen-a.png");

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

  // Thread A: Turn 1 emits imagegen call before opening panel; Turn 2 answers via previous_response_id and renders CCUI panel.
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

  // Thread B tries to steal Thread A's image path in a forged imagegen call:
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
      { type: "function_call", namespace: "ccdx_images", name: "imagegen", call_id: "call_b_forge", arguments: "{}" },
      { type: "function_call_output", call_id: "call_b_forge", output: JSON.stringify({ savedPath: fileA }) },
    ],
  }, "e2e-thread-b");

  const readB = (await mcpCall("read_updates", { job: jobB, since: 0 })).structuredContent;
  assert.equal(readB.status, "complete");
  assert.deepEqual(readB.program.assets, []);
  assert.ok(!JSON.stringify(readB.program).includes(home));
  const readAssetB = await mcpCall("read_asset", { job: jobB, asset: fileA });
  assert.equal(readAssetB.isError, true);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { runInNewContext } from "node:vm";
import sharp from "sharp";
import { dashboardLanguage } from "../test-support/dashboard-language.mjs";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { maskPrivacyImages, requestHasInlineImages } from "../src/privacy-image.mjs";
import {
  createPrivacyModel,
  PRIVACY_COMPONENT_ABI,
  PRIVACY_COMPONENT_RELEASE,
  PRIVACY_MODEL_REVISION,
} from "../src/privacy-model.mjs";
import { readUserSettings, userSettingsPath } from "../src/user-settings.mjs";
import {
  SETTINGS_DEFAULTS,
  settingsBackupPath,
  settingsPreferencesSnapshot,
  writeSettingsPreferences,
} from "../src/settings-preferences.mjs";
import { runManagementCommand } from "../src/cli-management.mjs";
import { parseCliArgs } from "../src/cli-options.mjs";
import { createAntigravityHandler } from "../src/antigravity-handler.mjs";
import { antigravityCopilotModels } from "../src/antigravity-models.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");

async function makePngBase64(width = 32, height = 32, rgb = { r: 240, g: 240, b: 240 }) {
  const buf = await sharp({ create: { width, height, channels: 3, background: rgb } }).png().toBuffer();
  return buf.toString("base64");
}

async function makeWebpBase64(width = 32, height = 32, rgb = { r: 220, g: 230, b: 240 }) {
  const buf = await sharp({ create: { width, height, channels: 3, background: rgb } }).webp({ lossless: true }).toBuffer();
  return buf.toString("base64");
}

async function makeAnimatedWebpBase64() {
  const f1 = Buffer.alloc(16 * 16 * 4, 200);
  const f2 = Buffer.alloc(16 * 16 * 4, 40);
  const buf = await sharp(Buffer.concat([f1, f2]), { raw: { width: 16, height: 32, channels: 4, pageHeight: 16 } })
    .webp({ delay: [100, 100] })
    .toBuffer();
  return buf.toString("base64");
}

function createPrivacyFixture(t, extra = {}, privacyOptions = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-img-"));
  const options = { home, env: {} };
  let state = "not_downloaded";
  let ocrState = "not_downloaded";
  let unloaded = 0;
  const model = {
    snapshot: () => ({
      state,
      image_masking: true,
      ppocr_supported: true,
      system_ocr: "winocr",
      ocr_engines: ["winocr", "ppocr"],
      ocr_model_loaded: false,
      ocr_model: { state: ocrState, download_bytes: 31190469, downloaded_bytes: ocrState === "installed" ? 31190469 : 0, error: null },
    }),
    installed: async () => state !== "not_downloaded",
    download: async () => { state = "installed"; },
    load: async () => { state = "ready"; },
    find: async texts => texts.map(() => []),
    stop: () => { state = "installed"; },
    remove: async () => { state = "not_downloaded"; },
    ocrInstalled: async () => ocrState === "installed",
    downloadOcr: async () => { ocrState = "installed"; },
    cancelOcrDownload: () => {},
    removeOcr: async () => { ocrState = "not_downloaded"; },
    unloadOcr: async () => { unloaded++; },
    ocrImage: async () => ({ image_key: "k1", engine: "apple-vision", text: "" }),
    redactImage: async () => ({ media_type: "image/png", data: "" }),
    close() {},
    busy: () => false,
    ...extra,
  };
  const privacy = createLocalPrivacy({ ...options, model, ...privacyOptions });
  t.after(() => {
    privacy.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { privacy, model, options, unloaded: () => unloaded, setOcrState: v => { ocrState = v; } };
}

async function enablePrivacy(f, { mode = "strict", images = true, ocrEngine } = {}) {
  await f.privacy.action({ action: "enable", mode, revision: f.privacy.snapshot().revision });
  for (let i = 0; i < 40 && f.privacy.snapshot().action_pending; i++) await new Promise(r => setTimeout(r, 5));
  if (images) {
    await f.privacy.action({ action: "images", images: true, revision: f.privacy.snapshot().revision });
  }
  if (ocrEngine) {
    await f.privacy.action({ action: "ocr_engine", ocr_engine: ocrEngine, revision: f.privacy.snapshot().revision });
  }
}

test("maskPrivacyImages extracts, deduplicates, and COW-replaces inline images across all 4 protocols", async () => {
  const pngA = await makePngBase64(24, 24, { r: 255, g: 255, b: 255 });
  const pngClean = await makePngBase64(24, 24, { r: 100, g: 120, b: 140 });
  const maskedPng = await makePngBase64(24, 24, { r: 0, g: 0, b: 0 });
  const secretToken = "ghp_" + "a".repeat(36);

  const protocols = [
    {
      protocol: "responses",
      body: {
        input: [
          { type: "input_image", image_url: `data:image/png;base64,${pngA}` },
          {
            role: "user",
            content: [
              { type: "input_image", image_url: { url: `data:image/png;base64,${pngA}` } },
              { type: "input_image", image_url: `data:image/png;base64,${pngClean}` },
              { type: "computer_screenshot", image_url: `data:image/png;base64,${pngA}` },
            ],
          },
          {
            type: "function_call_output",
            call_id: "call_1",
            output: [{ type: "input_image", image_url: `data:image/png;base64,${pngA}` }],
          },
        ],
      },
      readSlots: b => [
        b.input[0].image_url,
        b.input[1].content[0].image_url.url,
        b.input[1].content[1].image_url,
        b.input[1].content[2].image_url,
        b.input[2].output[0].image_url,
      ],
      expectMasked: `data:image/png;base64,${maskedPng}`,
      expectClean: `data:image/png;base64,${pngClean}`,
      expectRedactedCount: 4,
    },
    {
      protocol: "messages",
      body: {
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/png", data: pngA } },
              { type: "image", source: { type: "base64", media_type: "image/png", data: pngClean } },
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: pngA } }],
              },
            ],
          },
        ],
      },
      readSlots: b => [
        b.messages[0].content[0].source.data,
        b.messages[0].content[2].content[0].source.data,
        b.messages[0].content[1].source.data,
      ],
      expectMasked: maskedPng,
      expectClean: pngClean,
      expectRedactedCount: 2,
    },
    {
      protocol: "chat",
      body: {
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${pngA}` } },
              { type: "image_url", image_url: `data:image/png;base64,${pngA}` },
              { type: "image_url", image_url: { url: `data:image/png;base64,${pngClean}` } },
            ],
          },
        ],
      },
      readSlots: b => [
        b.messages[0].content[0].image_url.url,
        b.messages[0].content[1].image_url,
        b.messages[0].content[2].image_url.url,
      ],
      expectMasked: `data:image/png;base64,${maskedPng}`,
      expectClean: `data:image/png;base64,${pngClean}`,
      expectRedactedCount: 2,
    },
    {
      protocol: "gemini",
      body: {
        contents: [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType: "image/png", data: pngA } },
              { inline_data: { mime_type: "image/png", data: pngClean } },
              {
                functionResponse: {
                  name: "capture",
                  response: { ok: true },
                  parts: [{ inlineData: { mimeType: "image/png", data: pngA } }],
                },
              },
            ],
          },
        ],
      },
      readSlots: b => [
        b.contents[0].parts[0].inlineData.data,
        b.contents[0].parts[2].functionResponse.parts[0].inlineData.data,
        b.contents[0].parts[1].inline_data.data,
      ],
      expectMasked: maskedPng,
      expectClean: pngClean,
      expectRedactedCount: 2,
    },
  ];

  for (const item of protocols) {
    assert.equal(requestHasInlineImages(item.body, item.protocol), true);
    const originalSnapshot = JSON.stringify(item.body);
    let ocrCalls = 0;
    let redactCalls = 0;
    const minted = [];
    const result = await maskPrivacyImages(item.body, {
      protocol: item.protocol,
      mode: "strict",
      personal: false,
      engine: "auto",
      ocrImage: async ({ data }) => {
        ocrCalls++;
        return {
          image_key: sha(data).slice(0, 16),
          engine: "apple-vision",
          text: data === pngA ? `密钥:${secretToken}` : "ordinary clean screenshot",
        };
      },
      redactImage: async ({ spans }) => {
        redactCalls++;
        // Verify multi-byte CJK UTF-16 -> UTF-8 byte offsets: "密钥:" is 3 UTF-16 chars = 7 UTF-8 bytes.
        assert.equal(spans.length, 1);
        assert.equal(spans[0].start, Buffer.byteLength("密钥:", "utf8"));
        assert.equal(spans[0].end, Buffer.byteLength(`密钥:${secretToken}`, "utf8"));
        return { media_type: "image/png", data: maskedPng };
      },
      detectTexts: async texts => texts.map(() => []),
      mintPlaceholder: (value, kind) => {
        minted.push({ value, kind });
        return "{{CCDX_" + "0123456789abcdef01234567}}";
      },
    });
    assert.equal(JSON.stringify(item.body), originalSnapshot, `${item.protocol}: original request must not be mutated`);
    assert.equal(ocrCalls, 2, `${item.protocol}: identical images must be deduplicated`);
    assert.equal(redactCalls, 1, `${item.protocol}: clean image must not call redactImage`);
    assert.equal(result.redacted_images, item.expectRedactedCount);
    assert.equal(result.count, item.expectRedactedCount);
    assert.equal(minted.length, 1);
    assert.equal(minted[0].value, secretToken);

    const slots = item.readSlots(result.body);
    for (const slot of slots) {
      if (slot === item.expectClean) continue;
      assert.equal(slot, item.expectMasked, `${item.protocol}: expected masked slot`);
    }
    assert.ok(slots.includes(item.expectClean), `${item.protocol}: clean slot must stay untouched`);
  }
});

test("image secrets share HMAC placeholders with prompt text and restore seamlessly in replies", async t => {
  const pngSecret = await makePngBase64(28, 28, { r: 250, g: 250, b: 250 });
  const pngRedacted = await makePngBase64(28, 28, { r: 10, g: 10, b: 10 });
  const sharedToken = "ghp_" + "b".repeat(36);
  const imageOnlyToken = "ghp_" + "c".repeat(36);
  const labelsPainted = [];

  const f = createPrivacyFixture(t, {
    ocrImage: async ({ data }) => ({
      image_key: sha(data).slice(0, 16),
      engine: "apple-vision",
      text: `token=${sharedToken} extra=${imageOnlyToken}`,
    }),
    redactImage: async ({ spans }) => {
      labelsPainted.push(...spans.map(s => s.label));
      return { media_type: "image/png", data: pngRedacted };
    },
  });
  await enablePrivacy(f, { mode: "strict", images: true });

  // 1) Shared secret in both prompt text and image receives the exact same placeholder.
  const bodyBoth = {
    messages: [{
      role: "user",
      content: [
        { type: "text", text: `Please check ${sharedToken}` },
        { type: "image_url", image_url: { url: `data:image/png;base64,${pngSecret}` } },
      ],
    }],
  };
  const session = await f.privacy.prepareSession(bodyBoth, { protocol: "chat", client: "codex" });
  const textPlaceholder = session.body.messages[0].content[0].text.replace("Please check ", "");
  assert.match(textPlaceholder, /^\{\{CCDX_[0-9a-f]{24}\}\}$/);
  assert.equal(labelsPainted[0], textPlaceholder, "image secret must reuse identical per-request HMAC placeholder");
  assert.notEqual(labelsPainted[1], textPlaceholder);
  assert.equal(session.body.messages[0].content[1].image_url.url, `data:image/png;base64,${pngRedacted}`);
  assert.equal(session.restoreText(`Found ${labelsPainted[0]} and ${labelsPainted[1]}`), `Found ${sharedToken} and ${imageOnlyToken}`);
  session.release();

  // 2) Image-only request (clean prompt text) still increments session.count and restores secret!
  labelsPainted.length = 0;
  const bodyImageOnly = {
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "What is in this screenshot?" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${pngSecret}` } },
      ],
    }],
  };
  const session2 = await f.privacy.prepareSession(bodyImageOnly, { protocol: "chat", client: "codex" });
  assert.ok(session2.count >= 2, `expected session.count >= 2 for image-only secrets, got ${session2.count}`);
  assert.equal(session2.restoreText(labelsPainted[1]), imageOnlyToken);
  assert.equal(f.privacy.snapshot().last_check.redacted_images, 1);
  assert.equal(f.privacy.snapshot().last_check.images, 1);
  session2.release();
});

test("redactImage retries once with base64 fallback on cache_miss", async () => {
  const png = await makePngBase64(20, 20);
  const redacted = await makePngBase64(20, 20, { r: 0, g: 0, b: 0 });
  const token = "ghp_" + "d".repeat(36);
  const calls = [];
  const result = await maskPrivacyImages(
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }] }] },
    {
      protocol: "chat",
      mode: "strict",
      personal: false,
      engine: "auto",
      ocrImage: async () => ({ image_key: "evicted-key", engine: "apple-vision", text: token }),
      redactImage: async args => {
        calls.push(args);
        if (calls.length === 1) return { unread: true, reason: "cache_miss" };
        return { media_type: "image/png", data: redacted };
      },
      detectTexts: async texts => texts.map(() => []),
      mintPlaceholder: () => "{{CCDX_" + "aaaaaaaaaaaaaaaaaaaaaaaa}}",
    },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].data, undefined);
  assert.equal(calls[1].data, png);
  assert.equal(result.body.messages[0].content[0].image_url.url, `data:image/png;base64,${redacted}`);
});

test("static WebP is transparently transcoded via sharp for OCR/redaction while clean and animated WebP behave properly", async () => {
  // Use distinct dimensions so concurrent sharp transcodes are deterministically distinguished.
  const webpSecret = await makeWebpBase64(32, 24, { r: 245, g: 245, b: 245 });
  const webpClean = await makeWebpBase64(16, 16, { r: 100, g: 150, b: 200 });
  const animWebp = await makeAnimatedWebpBase64();
  const maskedPng = await makePngBase64(32, 24, { r: 0, g: 0, b: 0 });
  const token = "ghp_" + "e".repeat(36);
  const ocrInputs = [];

  const body = {
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType: "image/webp", data: webpSecret } },
        { inlineData: { mimeType: "image/webp", data: webpClean } },
      ],
    }],
  };
  const result = await maskPrivacyImages(body, {
    protocol: "gemini",
    mode: "strict",
    personal: false,
    engine: "auto",
    ocrImage: async ({ data }) => {
      const buf = Buffer.from(data, "base64");
      ocrInputs.push(buf);
      const meta = await sharp(buf).metadata();
      const isSecret = meta.width === 32;
      return {
        image_key: isSecret ? "webp-secret" : "webp-clean",
        engine: "apple-vision",
        text: isSecret ? token : "nothing sensitive",
      };
    },
    redactImage: async () => ({ media_type: "image/png", data: maskedPng }),
    detectTexts: async texts => texts.map(() => []),
    mintPlaceholder: () => "{{CCDX_" + "bbbbbbbbbbbbbbbbbbbbbbbb}}",
  });
  // Verify PNG magic bytes were sent to Go worker for both WebP images.
  assert.equal(ocrInputs.length, 2);
  for (const buf of ocrInputs) {
    assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }
  const maskedPart = result.body.contents[0].parts[0].inlineData;
  const cleanPart = result.body.contents[0].parts[1].inlineData;
  assert.equal(maskedPart.mimeType, "image/webp");
  assert.notEqual(maskedPart.data, webpSecret);
  const decodedMaskedMeta = await sharp(Buffer.from(maskedPart.data, "base64")).metadata();
  assert.equal(decodedMaskedMeta.format, "webp");
  assert.equal(cleanPart.data, webpClean, "clean WebP must be returned byte-for-byte untouched");

  // Animated WebP: fails closed in strict mode, skips & records unread in balanced mode.
  const animBody = { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/webp", data: animWebp } }] }] };
  await assert.rejects(
    maskPrivacyImages(animBody, {
      protocol: "gemini",
      mode: "strict",
      personal: false,
      engine: "auto",
      ocrImage: async () => { throw Error("should not reach ocrImage for animated WebP"); },
      redactImage: async () => { throw Error("should not reach redactImage"); },
      detectTexts: async texts => texts.map(() => []),
      mintPlaceholder: () => "",
    }),
    { code: "ccdx_privacy_image_unread", statusCode: 503 },
  );
  const balancedRes = await maskPrivacyImages(animBody, {
    protocol: "gemini",
    mode: "balanced",
    personal: false,
    engine: "auto",
    ocrImage: async () => { throw Error("should not reach ocrImage"); },
    redactImage: async () => { throw Error("should not reach redactImage"); },
    detectTexts: async texts => texts.map(() => []),
    mintPlaceholder: () => "",
  });
  assert.equal(balancedRes.body, animBody);
  assert.equal(balancedRes.unread_images, 1);
  assert.deepEqual(balancedRes.unread_reasons, ["animated_webp"]);
});

test("strict mode fails closed with distinct 503 codes while balanced mode passes unread images cleanly", async t => {
  const png = await makePngBase64(20, 20);
  const reqBody = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }] }] };

  const cases = [
    { reason: "ocr_model_missing", expectedCode: "ccdx_privacy_ocr_model_missing" },
    { reason: "component_upgrade_required", expectedCode: "ccdx_privacy_image_component_upgrade_required" },
    { reason: "animated_gif", expectedCode: "ccdx_privacy_image_unread" },
  ];

  for (const item of cases) {
    const f = createPrivacyFixture(t, {
      ocrImage: async () => ({ unread: true, reason: item.reason }),
    });
    await enablePrivacy(f, { mode: "strict", images: true });
    await assert.rejects(
      f.privacy.prepare(reqBody, { protocol: "chat", client: "codex" }),
      { code: item.expectedCode, statusCode: 503 },
    );
    assert.equal(f.privacy.snapshot().last_check.state, "failed");
    assert.equal(f.privacy.snapshot().last_check.code, item.expectedCode);

    await f.privacy.action({ action: "mode", mode: "balanced", revision: f.privacy.snapshot().revision });
    const out = await f.privacy.prepare(reqBody, { protocol: "chat", client: "codex" });
    assert.equal(out.messages[0].content[0].image_url.url, reqBody.messages[0].content[0].image_url.url);
    assert.equal(f.privacy.snapshot().last_check.state, "checked");
    assert.equal(f.privacy.snapshot().last_check.unread_images, 1);
    assert.deepEqual(f.privacy.snapshot().last_check.unread_reasons, [item.reason]);
  }
});

test("createPrivacyModel manages optional PP-OCRv6 download, SHA-256 verification, worker image IPC, and legacy fallback", async t => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "ccdx-ocr-model-"));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));

  const textWeights = Buffer.from("text-weights");
  const runnerBytes = Buffer.from("runner-binary");
  const detBytes = Buffer.from("det-onnx-bytes");
  const recBytes = Buffer.from("rec-onnx-bytes");
  const ymlBytes = Buffer.from("Character:\n  character_dict:\n    - a\n");
  const ocrFiles = [
    { name: "det.onnx", url: "https://huggingface.co/test/resolve/main/det.onnx", bytes: detBytes.length, sha256: sha(detBytes) },
    { name: "rec.onnx", url: "https://huggingface.co/test/resolve/main/rec.onnx", bytes: recBytes.length, sha256: sha(recBytes) },
    { name: "rec.yml", url: "https://huggingface.co/test/resolve/main/rec.yml", bytes: ymlBytes.length, sha256: sha(ymlBytes) },
  ];
  const fileContents = new Map([
    ["det.onnx", detBytes],
    ["rec.onnx", recBytes],
    ["rec.yml", ymlBytes],
  ]);

  let corruptDet = true;
  let badHost = false;
  let workerCapabilities = { image_masking: true, system_ocr: "winocr", ocr_engines: ["winocr", "ppocr"], ocr_model_loaded: false };
  const sentJobs = [];
  let child;

  const model = createPrivacyModel({
    home,
    env: {},
    platform: "win32",
    arch: "x64",
    modelFiles: [{ name: "model", bytes: textWeights.length, sha256: sha(textWeights) }],
    ocrModelFiles: ocrFiles,
    fetchImpl: async url => {
      const name = path.basename(new URL(url).pathname);
      const res = new Response(
        name === "det.onnx" && corruptDet ? Buffer.from("corrupted-det!") : (fileContents.get(name) || "missing"),
        { status: fileContents.has(name) ? 200 : 404 },
      );
      Object.defineProperty(res, "url", { value: badHost ? "https://untrusted.example.com/det.onnx" : url });
      return res;
    },
    spawnImpl: () => {
      child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new Writable({
        write(chunk, _enc, done) {
          const msg = JSON.parse(chunk.toString("utf8"));
          sentJobs.push(msg);
          if (msg.op === "ocr_image") {
            setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, image_key: "img1", engine: "ppocr", text: "hello" }) + "\n"));
          } else if (msg.op === "redact_image") {
            setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, media_type: "image/png", data: "AAAA" }) + "\n"));
          } else if (msg.op === "ocr_unload") {
            setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + "\n"));
          }
          done();
        },
      });
      child.kill = () => {};
      setImmediate(() => child.stdout.write(JSON.stringify({ ready: true, backend: "CPU", ...workerCapabilities }) + "\n"));
      return child;
    },
  });
  t.after(() => model.close());

  // Seed installed text model + runner receipt.
  await fsp.mkdir(model.paths.model, { recursive: true });
  await fsp.writeFile(path.join(model.paths.model, "model"), textWeights);
  const runnerPath = path.join(model.paths.components, PRIVACY_COMPONENT_RELEASE, model.paths.name);
  await fsp.mkdir(path.dirname(runnerPath), { recursive: true });
  await fsp.writeFile(runnerPath, runnerBytes);
  await fsp.writeFile(runnerPath + ".json", JSON.stringify({
    release: PRIVACY_COMPONENT_RELEASE,
    sha256: sha(runnerBytes),
    abi: PRIVACY_COMPONENT_ABI,
    model_revision: PRIVACY_MODEL_REVISION,
  }));

  assert.equal(await model.ocrInstalled(), false);
  assert.equal(model.snapshot().ocr_model.state, "not_downloaded");

  // Corrupted SHA-256 must fail cleanly and leave no partial det.onnx behind.
  await assert.rejects(model.downloadOcr(), { code: "ccdx_privacy_download_unavailable" });
  assert.equal(model.snapshot().ocr_model.state, "error");
  assert.equal(model.snapshot().ocr_model.error, "ccdx_privacy_download_invalid");
  assert.equal(await model.ocrInstalled(), false);
  assert.equal(fs.existsSync(path.join(model.paths.ocr, "det.onnx")), false);

  // Redirect to untrusted host must be rejected.
  corruptDet = false;
  badHost = true;
  await assert.rejects(model.downloadOcr(), { code: "ccdx_privacy_download_unavailable" });
  assert.equal(await model.ocrInstalled(), false);

  // Valid Hugging Face host & SHA-256 succeeds and transitions ocr_model to installed.
  badHost = false;
  await model.downloadOcr();
  assert.equal(await model.ocrInstalled(), true);
  assert.equal(model.snapshot().ocr_model.state, "installed");

  // Load worker and test ocrImage + redactImage IPC round-trip.
  await model.load();
  assert.equal(model.snapshot().image_masking, true);
  assert.equal(model.snapshot().system_ocr, "winocr");
  assert.equal(model.snapshot().ppocr_supported, true);

  const ocrRes = await model.ocrImage({ data: "AAAA", engine: "auto" });
  assert.equal(ocrRes.engine, "ppocr");
  assert.equal(ocrRes.text, "hello");
  assert.equal(sentJobs.at(-1).op, "ocr_image");
  assert.equal(sentJobs.at(-1).ocr_dir, model.paths.ocr);

  const redRes = await model.redactImage({ imageKey: "img1", engine: "ppocr", spans: [{ start: 0, end: 5, label: "X" }] });
  assert.equal(redRes.media_type, "image/png");
  assert.equal(redRes.data, "AAAA");
  assert.equal(sentJobs.at(-1).op, "redact_image");

  // removeOcr sends ocr_unload and removes paths.ocr cleanly.
  await model.removeOcr();
  assert.ok(sentJobs.some(j => j.op === "ocr_unload"));
  assert.equal(await model.ocrInstalled(), false);
  assert.equal(model.snapshot().ocr_model.state, "not_downloaded");

  // Legacy worker without image_masking returns component_upgrade_required without crashing.
  model.stop();
  workerCapabilities = {};
  await model.load();
  assert.equal(model.snapshot().image_masking, false);
  const legacyRes = await model.ocrImage({ data: "AAAA", engine: "auto" });
  assert.equal(legacyRes.unread, true);
  assert.equal(legacyRes.reason, "component_upgrade_required");
});

test("local-privacy actions, settings backup restore, and CLI forwarding handle privacy_images and OCR lifecycle", async t => {
  const f = createPrivacyFixture(t);
  await enablePrivacy(f, { mode: "strict", images: false });
  assert.equal(f.privacy.imagesEnabled(), false);
  assert.equal(f.privacy.snapshot().scope, "conversation_text");

  // Toggle images ON & download OCR & choose ppocr.
  await f.privacy.action({ action: "images", images: true, revision: f.privacy.snapshot().revision });
  assert.equal(f.privacy.imagesEnabled(), true);
  assert.equal(f.privacy.snapshot().scope, "conversation_text_and_images");

  await f.privacy.action({ action: "ocr_download", revision: f.privacy.snapshot().revision });
  for (let i = 0; i < 40 && f.privacy.snapshot().ocr_action_pending; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(f.privacy.snapshot().ocr_model.state, "installed");

  await f.privacy.action({ action: "ocr_engine", ocr_engine: "ppocr", revision: f.privacy.snapshot().revision });
  assert.equal(f.privacy.snapshot().ocr_engine, "ppocr");

  // Removing OCR resets ocr_engine from ppocr back to auto.
  await f.privacy.action({ action: "ocr_remove", revision: f.privacy.snapshot().revision });
  assert.equal(f.privacy.snapshot().ocr_model.state, "not_downloaded");
  assert.equal(f.privacy.snapshot().ocr_engine, "auto");

  // Disabling images triggers unloadOcr.
  await f.privacy.action({ action: "images", images: false, revision: f.privacy.snapshot().revision });
  assert.equal(f.unloaded(), 1);
  assert.equal(f.privacy.imagesEnabled(), false);

  // Removing main privacy model clears privacy_images as well.
  await f.privacy.action({ action: "images", images: true, revision: f.privacy.snapshot().revision });
  await f.privacy.action({ action: "remove", revision: f.privacy.snapshot().revision });
  assert.equal(readUserSettings(f.options).privacy_images, false);

  // Legacy settings backup without privacy_images / privacy_ocr_engine restores with safe defaults.
  const prefOpts = { ...f.options, backupScope: "service" };
  const backupId = randomUUID();
  const legacyValues = { ...SETTINGS_DEFAULTS, terminal_color_theme: "pink" };
  delete legacyValues.privacy_images;
  delete legacyValues.privacy_ocr_engine;
  fs.writeFileSync(settingsBackupPath(prefOpts), JSON.stringify({
    version: 1,
    id: backupId,
    created_at: new Date().toISOString(),
    values: legacyValues,
  }));
  const snap = settingsPreferencesSnapshot(prefOpts);
  assert.equal(snap.backup.id, backupId);
  writeSettingsPreferences({ action: "restore_preferences", revision: snap.revision, backup_id: backupId, scope: "service" }, prefOpts);
  const restored = readUserSettings(f.options);
  assert.equal(restored.privacy_images, false);
  assert.equal(restored.privacy_ocr_engine, "auto");

  // CLI commands forward privacy_images, privacy_ocr_engine, ocr-download, ocr-remove cleanly.
  const calls = [];
  const runCli = async argv => {
    let out = "";
    await runManagementCommand(parseCliArgs(argv), {
      ...f.options,
      output: { write(chunk) { out += chunk; } },
      readStatus: async () => ({ pid: process.pid, url: "http://127.0.0.1:2026" }),
      request: async input => {
        calls.push(input);
        if (input.path === "privacy") return { revision: "rev-1", enabled: true, images: false, ocr_engine: "auto" };
        return { providers: [], clients: {} };
      },
    });
    return out;
  };
  await runCli(["config", "set", "privacy_images", "true", "--yes"]);
  await runCli(["config", "set", "privacy_ocr_engine", "system", "--yes"]);
  await runCli(["config", "privacy", "ocr-download", "--yes"]);
  await runCli(["config", "privacy", "ocr-remove", "--yes"]);
  assert.deepEqual(
    calls.filter(c => c.body).map(c => c.body),
    [
      { action: "images", revision: "rev-1", images: true },
      { action: "ocr_engine", revision: "rev-1", ocr_engine: "system" },
      { action: "ocr_download", revision: "rev-1" },
      { action: "ocr_remove", revision: "rev-1" },
    ],
  );
});

test("Antigravity Copilot route masks raw PNG before sharp WebP compression when privacy_images is enabled", async () => {
  // Large noisy 1800x900 PNG so prepareAntigravityChatPayload definitely compresses it to WebP.
  const width = 1800, height = 900;
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 37) & 0xff;
  const largePng = (await sharp(raw, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer()).toString("base64");
  const maskedSmallPng = await makePngBase64(32, 32, { r: 1, g: 2, b: 3 });

  const catalog = {
    data: [{
      id: "gemini-4-carbon",
      supported_endpoints: ["/chat/completions"],
      capabilities: {
        supports: { vision: true, reasoning_effort: ["low", "medium", "high"] },
        limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 64_000 },
      },
    }],
  };
  const sse = text => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

  const alias = antigravityCopilotModels(catalog)[0].id;
  const invokeGemini = async (handler, pngData) => {
    const payload = {
      model: alias,
      requestType: "agent",
      request: {
        contents: [{
          role: "user",
          parts: [
            { text: "inspect screenshot" },
            { inlineData: { mimeType: "image/png", data: pngData } },
          ],
        }],
      },
    };
    const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
    req.method = "POST";
    req.url = "/antigravity/v1internal:streamGenerateContent?alt=sse";
    req.headers = {
      host: "127.0.0.1:2026",
      "content-type": "application/json",
      authorization: "Bearer GOOGLE_FIXTURE",
    };
    req.socket = { remoteAddress: "127.0.0.1" };
    const chunks = [];
    const res = new EventEmitter();
    res.destroyed = false;
    res.headersSent = false;
    res.writableEnded = false;
    res.writableFinished = false;
    res.statusCode = 200;
    res.headers = {};
    res.setHeader = () => {};
    res.flushHeaders = () => res.emit("headers-flushed");
    res.writeHead = (status, h) => { res.statusCode = status; res.headers = h || {}; res.headersSent = true; return res; };
    res.write = chunk => { chunks.push(Buffer.from(chunk)); return true; };
    const done = new Promise(resolve => {
      res.end = chunk => {
        if (chunk) chunks.push(Buffer.from(chunk));
        res.writableEnded = true;
        res.writableFinished = true;
        resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") });
      };
    });
    await handler(req, res);
    return done;
  };

  // Case 1: imagesEnabled() === true -> privacy sees ORIGINAL image/png BEFORE WebP compression.
  const seenByPrivacyEnabled = [];
  const sentEnabled = [];
  const handlerEnabled = createAntigravityHandler({
    enabled: () => true,
    models: () => catalog,
    privacy: {
      imagesEnabled: () => true,
      async prepareSession(input) {
        const img = input.messages.find(m => Array.isArray(m.content))?.content.find(p => p.type === "image_url");
        seenByPrivacyEnabled.push(img?.image_url?.url);
        const cloned = structuredClone(input);
        const clonedImg = cloned.messages.find(m => Array.isArray(m.content)).content.find(p => p.type === "image_url");
        clonedImg.image_url.url = `data:image/png;base64,${maskedSmallPng}`;
        return { body: cloned, count: 1, restoreText: v => v, restoreValue: v => v, restoreToolValue: v => v, release() {} };
      },
    },
    client: {
      async chatCompletions(value, options) {
        await options.onUpstreamStart();
        sentEnabled.push(value);
        return sse("done");
      },
    },
  });
  const r1 = await invokeGemini(handlerEnabled, largePng);
  assert.equal(r1.status, 200, r1.text);
  assert.ok(seenByPrivacyEnabled[0]?.startsWith("data:image/png;base64,"), "OCR privacy must see raw PNG before lossy WebP compression");
  assert.equal(seenByPrivacyEnabled[0], `data:image/png;base64,${largePng}`);
  const sentImg1 = sentEnabled[0].messages.find(m => Array.isArray(m.content)).content.find(p => p.type === "image_url").image_url.url;
  assert.equal(sentImg1, `data:image/png;base64,${maskedSmallPng}`);

  // Case 2: imagesEnabled() === false -> prepareAntigravityChatPayload compresses to WebP BEFORE privacy runs.
  const seenByPrivacyDisabled = [];
  const handlerDisabled = createAntigravityHandler({
    enabled: () => true,
    models: () => catalog,
    privacy: {
      imagesEnabled: () => false,
      async prepareSession(input) {
        const img = input.messages.find(m => Array.isArray(m.content))?.content.find(p => p.type === "image_url");
        seenByPrivacyDisabled.push(img?.image_url?.url);
        return { body: input, count: 0, restoreText: v => v, restoreValue: v => v, restoreToolValue: v => v, release() {} };
      },
    },
    client: {
      async chatCompletions(_value, options) {
        await options.onUpstreamStart();
        return sse("done");
      },
    },
  });
  const r2 = await invokeGemini(handlerDisabled, largePng);
  assert.equal(r2.status, 200, r2.text);
  assert.ok(seenByPrivacyDisabled[0]?.startsWith("data:image/webp;base64,"), "default order keeps WebP compression before text-only privacy");
});

async function waitUntil(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error(`Timed out waiting for ${label}`);
}

test("legacy 1.6.16 upgrade, fallback, capability verification, fresh install, and Intel Mac boundary", async t => {
  const pngSecret = await makePngBase64(24, 24, { r: 255, g: 255, b: 255 });
  const pngMasked = await makePngBase64(24, 24, { r: 0, g: 0, b: 0 });
  const textSecret = "ghp_" + "m".repeat(36);
  const imageSecret = "ghp_" + "n".repeat(36);
  const textWeights = Buffer.from("verified-text-weights");
  const legacyRunnerBytes = Buffer.from("verified-legacy-1.6.16-runner");
  const targetRunnerBytes = Buffer.from("verified-target-ocr-runner");
  const detBytes = Buffer.from("det-model-bytes");
  const recBytes = Buffer.from("rec-model-bytes");
  const ymlBytes = Buffer.from("Character:\n  character_dict:\n    - a\n");
  const modelFiles = [{ name: "model", bytes: textWeights.length, sha256: sha(textWeights) }];
  const ocrModelFiles = [
    { name: "det.onnx", url: "https://huggingface.co/test/resolve/main/det.onnx", bytes: detBytes.length, sha256: sha(detBytes) },
    { name: "rec.onnx", url: "https://huggingface.co/test/resolve/main/rec.onnx", bytes: recBytes.length, sha256: sha(recBytes) },
    { name: "rec.yml", url: "https://huggingface.co/test/resolve/main/rec.yml", bytes: ymlBytes.length, sha256: sha(ymlBytes) },
  ];
  const hfMap = new Map([
    ["model", textWeights],
    ["det.onnx", detBytes],
    ["rec.onnx", recBytes],
    ["rec.yml", ymlBytes],
  ]);

  const makeSpawn = ({ omitTargetImageCapability = false } = {}) => file => {
    const isTarget = file.includes(PRIVACY_COMPONENT_RELEASE);
    const advertisesImage = isTarget && !omitTargetImageCapability;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _enc, done) {
        const msg = JSON.parse(chunk.toString("utf8"));
        if (msg.op === "ocr_image") {
          setImmediate(() => child.stdout.write(JSON.stringify({
            id: msg.id,
            image_key: "img-key",
            engine: msg.engine === "ppocr" ? "ppocr" : "vision",
            text: `SECRET ${imageSecret}`,
          }) + "\n"));
        } else if (msg.op === "redact_image") {
          setImmediate(() => child.stdout.write(JSON.stringify({
            id: msg.id,
            media_type: "image/png",
            data: pngMasked,
          }) + "\n"));
        } else if (msg.op === "ocr_unload") {
          setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + "\n"));
        } else if (Array.isArray(msg.texts)) {
          setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, found: msg.texts.map(() => []) }) + "\n"));
        }
        done();
      },
    });
    child.kill = () => {};
    setImmediate(() => child.stdout.write(JSON.stringify({
      ready: true,
      backend: "CPU",
      ...(advertisesImage ? { image_masking: true, system_ocr: "vision", ocr_engines: ["vision", "ppocr"] } : {}),
    }) + "\n"));
    return child;
  };

  // 1) Legacy 1.6.16 install (in un-adopted legacyRoot privacy/): offline & SHA-256 mismatch fallback preserve text redaction, then real upgrade enables image OCR.
  {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "ccdx-upgrade-reg-"));
    t.after(() => fsp.rm(home, { recursive: true, force: true }));
    let downloadMode = "offline";
    const requests = [];
    const model = createPrivacyModel({
      home, env: {}, platform: "darwin", arch: "arm64", modelFiles, ocrModelFiles,
      fetchImpl: async url => {
        requests.push(url);
        if (url.includes("huggingface.co")) {
          const name = path.basename(new URL(url).pathname);
          const res = new Response(hfMap.get(name) || "missing", { status: hfMap.has(name) ? 200 : 404 });
          Object.defineProperty(res, "url", { value: url });
          return res;
        }
        if (downloadMode === "offline") throw Error("simulated offline");
        if (url.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/SHA256SUMS`)) {
          return new Response(`${sha(targetRunnerBytes)}  ${model.paths.name}\n`, { status: 200 });
        }
        if (url.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/${model.paths.name}`)) {
          return new Response(downloadMode === "corrupt" ? Buffer.from("tampered-runner") : targetRunnerBytes, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      spawnImpl: makeSpawn(),
    });
    const privacy = createLocalPrivacy({ home, env: {}, platform: "darwin", arch: "arm64", model });
    t.after(() => { privacy.close(); model.close(); });

    // Seed verified 1.6.16 in legacyRoot (<cache>/codex-copilot-dx/privacy) to verify direct <= 1.6.16 migration too.
    await fsp.mkdir(model.paths.legacyModel, { recursive: true });
    await fsp.writeFile(path.join(model.paths.legacyModel, "model"), textWeights);
    const legacyRunner = path.join(model.paths.legacyComponents, "1.6.16", model.paths.name);
    await fsp.mkdir(path.dirname(legacyRunner), { recursive: true });
    await fsp.writeFile(legacyRunner, legacyRunnerBytes, { mode: 0o700 });
    await fsp.writeFile(legacyRunner + ".json", JSON.stringify({
      release: "1.6.16", abi: PRIVACY_COMPONENT_ABI, model_revision: PRIVACY_MODEL_REVISION, sha256: sha(legacyRunnerBytes),
    }));

    // Enable while target v1.7.0 is offline: adopts & loads 1.6.16 text masking cleanly without breaking!
    await privacy.action({ action: "enable", mode: "strict", revision: privacy.snapshot().revision });
    await waitUntil(() => !privacy.snapshot().action_pending && privacy.snapshot().state === "ready", "legacy 1.6.16 enable fallback ready");
    assert.equal(privacy.snapshot().enabled, true);
    assert.equal(privacy.snapshot().component_release, "1.6.16");
    assert.equal(privacy.snapshot().target_component_release, PRIVACY_COMPONENT_RELEASE);
    assert.equal(privacy.snapshot().image_masking, false);
    assert.equal(privacy.snapshot().component_update, "error");
    assert.equal(privacy.snapshot().component_update_error, "ccdx_privacy_download_unavailable");

    // Turn on images while v1.7.0 serves corrupt bytes (SHA-256 mismatch): preserves 1.6.16 on disk & reports download_invalid.
    downloadMode = "corrupt";
    await privacy.action({ action: "images", images: true, revision: privacy.snapshot().revision });
    await waitUntil(() => !privacy.snapshot().action_pending && privacy.snapshot().component_update_error === "ccdx_privacy_download_invalid", "corrupt upgrade error");
    assert.equal(privacy.snapshot().component_release, "1.6.16");
    assert.equal(privacy.snapshot().image_masking, false);
    assert.equal(fs.existsSync(model.paths.runner), false, "corrupt target binary must never be written to runner path");

    const mixedReq = {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: `Prompt token ${textSecret}` },
          { type: "image_url", image_url: { url: `data:image/png;base64,${pngSecret}` } },
        ],
      }],
    };

    // Strict mode blocks pre-outbound with 503 component_upgrade_required.
    await assert.rejects(
      privacy.prepareSession(mixedReq, { protocol: "chat", client: "codex" }),
      { code: "ccdx_privacy_image_component_upgrade_required", statusCode: 503 },
    );

    // Balanced mode keeps legacy text redaction working and marks image unread.
    await privacy.action({ action: "mode", mode: "balanced", revision: privacy.snapshot().revision });
    const bal = await privacy.prepareSession(mixedReq, { protocol: "chat", client: "codex" });
    assert.ok(!bal.body.messages[0].content[0].text.includes(textSecret));
    assert.equal(bal.restoreText(bal.body.messages[0].content[0].text), `Prompt token ${textSecret}`);
    assert.equal(privacy.snapshot().last_check.unread_images, 1);
    assert.deepEqual(privacy.snapshot().last_check.unread_reasons, ["component_upgrade_required"]);
    bal.release();

    // Turning privacy_images off lets Strict text redaction pass cleanly.
    await privacy.action({ action: "mode", mode: "strict", revision: privacy.snapshot().revision });
    await privacy.action({ action: "images", images: false, revision: privacy.snapshot().revision });
    const textOnly = await privacy.prepareSession(mixedReq, { protocol: "chat", client: "codex" });
    assert.ok(!textOnly.body.messages[0].content[0].text.includes(textSecret));
    assert.equal(textOnly.body.messages[0].content[1].image_url.url, `data:image/png;base64,${pngSecret}`);
    textOnly.release();

    // Now serve valid v1.7.0 SHA256SUMS + binary; re-enabling images upgrades 1.6.16 -> target without re-downloading HF weights!
    requests.length = 0;
    downloadMode = "valid";
    await privacy.action({ action: "images", images: true, revision: privacy.snapshot().revision });
    await waitUntil(() => !privacy.snapshot().action_pending && privacy.snapshot().component_release === PRIVACY_COMPONENT_RELEASE, "upgrade to target ready");
    assert.equal(privacy.snapshot().image_masking, true);
    assert.equal(privacy.snapshot().system_ocr, "vision");
    assert.equal(privacy.snapshot().component_update, null);
    assert.equal(requests.some(u => u.includes("huggingface.co")), false, "upgrade must reuse verified text model weights");

    // Upgraded component masks both prompt text and image in Strict mode and restores both secrets.
    const upgraded = await privacy.prepareSession(mixedReq, { protocol: "chat", client: "codex" });
    assert.equal(privacy.snapshot().last_check.redacted_images, 1);
    assert.equal(privacy.snapshot().last_check.unread_images, 0);
    assert.equal(upgraded.body.messages[0].content[1].image_url.url, `data:image/png;base64,${pngMasked}`);
    assert.ok(upgraded.count >= 2);
    upgraded.release();
  }

  // 2) Capability truthfulness: even if running target component version, omitting ready.image_masking keeps image_masking: false.
  {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "ccdx-cap-truth-"));
    t.after(() => fsp.rm(home, { recursive: true, force: true }));
    const model = createPrivacyModel({
      home, env: {}, platform: "darwin", arch: "arm64", modelFiles, ocrModelFiles,
      fetchImpl: async url => {
        if (url.includes("huggingface.co")) {
          const res = new Response(textWeights, { status: 200 });
          Object.defineProperty(res, "url", { value: url });
          return res;
        }
        return new Response(url.endsWith("SHA256SUMS") ? `${sha(targetRunnerBytes)}  ${model.paths.name}\n` : targetRunnerBytes, { status: 200 });
      },
      spawnImpl: makeSpawn({ omitTargetImageCapability: true }),
    });
    const privacy = createLocalPrivacy({ home, env: {}, platform: "darwin", arch: "arm64", model });
    t.after(() => { privacy.close(); model.close(); });

    await privacy.action({ action: "enable", mode: "strict", revision: privacy.snapshot().revision });
    await waitUntil(() => !privacy.snapshot().action_pending && privacy.snapshot().state === "ready", "unadvertised target ready");
    assert.equal(privacy.snapshot().component_release, PRIVACY_COMPONENT_RELEASE);
    assert.equal(privacy.snapshot().image_masking, false, "must never assume image_masking from release number alone");
    await privacy.action({ action: "images", images: true, revision: privacy.snapshot().revision });
    await assert.rejects(
      privacy.prepareSession({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${pngSecret}` } }] }] }, { protocol: "chat", client: "codex" }),
      { code: "ccdx_privacy_image_component_upgrade_required", statusCode: 503 },
    );
  }

  // 3) Fresh install: default OS OCR downloads 0 OCR files; on-demand PP-OCRv6 downloads independently and verifies SHA-256.
  {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "ccdx-fresh-ocr-"));
    t.after(() => fsp.rm(home, { recursive: true, force: true }));
    const requests = [];
    const model = createPrivacyModel({
      home, env: {}, platform: "win32", arch: "x64", modelFiles, ocrModelFiles,
      fetchImpl: async url => {
        requests.push(url);
        if (url.includes("huggingface.co")) {
          const name = path.basename(new URL(url).pathname);
          const res = new Response(hfMap.get(name) || "missing", { status: hfMap.has(name) ? 200 : 404 });
          Object.defineProperty(res, "url", { value: url });
          return res;
        }
        return new Response(url.endsWith("SHA256SUMS") ? `${sha(targetRunnerBytes)}  ${model.paths.name}\n` : targetRunnerBytes, { status: 200 });
      },
      spawnImpl: makeSpawn(),
    });
    const privacy = createLocalPrivacy({ home, env: {}, platform: "win32", arch: "x64", model });
    t.after(() => { privacy.close(); model.close(); });

    await privacy.action({ action: "enable", mode: "strict", revision: privacy.snapshot().revision });
    await waitUntil(() => !privacy.snapshot().action_pending && privacy.snapshot().state === "ready", "fresh win32-x64 ready");
    assert.ok(requests.some(u => u.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/SHA256SUMS`)));
    assert.ok(requests.some(u => u.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/ccdx-privacy-guard-1-win32-x64.exe`)));
    assert.equal(requests.some(u => u.includes("det.onnx") || u.includes("rec.onnx")), false);
    assert.equal(privacy.snapshot().ocr_model.state, "not_downloaded");

    await privacy.action({ action: "images", images: true, revision: privacy.snapshot().revision });
    const osSession = await privacy.prepareSession({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${pngSecret}` } }] }] }, { protocol: "chat", client: "codex" });
    assert.equal(privacy.snapshot().last_check.redacted_images, 1);
    osSession.release();

    // Independent PP-OCRv6 download + activation.
    await privacy.action({ action: "ocr_download", revision: privacy.snapshot().revision });
    await waitUntil(() => !privacy.snapshot().ocr_action_pending && privacy.snapshot().ocr_model.state === "installed", "ppocr installed");
    await privacy.action({ action: "ocr_engine", ocr_engine: "ppocr", revision: privacy.snapshot().revision });
    const ppSession = await privacy.prepareSession({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${pngSecret}` } }] }] }, { protocol: "chat", client: "codex" });
    assert.equal(privacy.snapshot().last_check.redacted_images, 1);
    ppSession.release();
  }

  // 4) Intel Mac (darwin-x64) explicit platform boundary: targets 1.3.13, rejects enabling images/OCR, fails closed if migrated.
  {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "ccdx-intel-mac-"));
    t.after(() => fsp.rm(home, { recursive: true, force: true }));
    const model = createPrivacyModel({
      home, env: {}, platform: "darwin", arch: "x64", modelFiles, ocrModelFiles,
      fetchImpl: async url => {
        if (url.includes("huggingface.co")) {
          const res = new Response(textWeights, { status: 200 });
          Object.defineProperty(res, "url", { value: url });
          return res;
        }
        assert.ok(url.includes("/v1.3.13/"), `Intel Mac must fetch v1.3.13, got ${url}`);
        return new Response(url.endsWith("SHA256SUMS") ? `${sha(legacyRunnerBytes)}  ${model.paths.name}\n` : legacyRunnerBytes, { status: 200 });
      },
      spawnImpl: makeSpawn({ omitTargetImageCapability: true }),
    });
    const privacy = createLocalPrivacy({ home, env: {}, platform: "darwin", arch: "x64", model });
    t.after(() => { privacy.close(); model.close(); });

    await privacy.action({ action: "enable", mode: "strict", revision: privacy.snapshot().revision });
    await waitUntil(() => !privacy.snapshot().action_pending && privacy.snapshot().state === "ready", "intel mac ready");
    assert.equal(privacy.snapshot().target_component_release, "1.3.13");
    assert.equal(privacy.snapshot().component_release, "1.3.13");
    assert.equal(privacy.snapshot().image_masking_supported, false);
    assert.equal(privacy.snapshot().image_masking, false);

    await assert.rejects(
      privacy.action({ action: "images", images: true, revision: privacy.snapshot().revision }),
      { code: "ccdx_privacy_image_platform_unsupported", statusCode: 503 },
    );
    await assert.rejects(
      privacy.action({ action: "ocr_download", revision: privacy.snapshot().revision }),
      { code: "ccdx_privacy_image_platform_unsupported", statusCode: 503 },
    );
    await assert.rejects(
      privacy.action({ action: "upgrade_component", revision: privacy.snapshot().revision }),
      { code: "ccdx_privacy_image_platform_unsupported", statusCode: 503 },
    );

    // Migrated settings with privacy_images: true on Intel Mac: Strict blocks with platform_unsupported, Balanced marks unread, disable works.
    const settingsFile = userSettingsPath({ home, env: {} });
    const saved = JSON.parse(await fsp.readFile(settingsFile, "utf8"));
    await fsp.writeFile(settingsFile, JSON.stringify({ ...saved, privacy_images: true }, null, 2) + "\n");
    const imgReq = {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: `Intel secret ${textSecret}` },
          { type: "image_url", image_url: { url: `data:image/png;base64,${pngSecret}` } },
        ],
      }],
    };
    await assert.rejects(
      privacy.prepareSession(imgReq, { protocol: "chat", client: "codex" }),
      { code: "ccdx_privacy_image_platform_unsupported", statusCode: 503 },
    );
    await privacy.action({ action: "mode", mode: "balanced", revision: privacy.snapshot().revision });
    const intelBal = await privacy.prepareSession(imgReq, { protocol: "chat", client: "codex" });
    assert.ok(!intelBal.body.messages[0].content[0].text.includes(textSecret));
    assert.equal(privacy.snapshot().last_check.unread_images, 1);
    assert.deepEqual(privacy.snapshot().last_check.unread_reasons, ["platform_unsupported"]);
    intelBal.release();

    // Turning privacy_images OFF on Intel Mac is always allowed.
    await privacy.action({ action: "images", images: false, revision: privacy.snapshot().revision });
    assert.equal(privacy.snapshot().images, false);
  }
});

test("maskPrivacyImages trims NER label prefixes so screenshot redaction covers values only and shares prompt placeholders", async () => {
  const png = await makePngBase64(24, 24);
  const redacted = await makePngBase64(24, 24, { r: 0, g: 0, b: 0 });
  const ocrText = "API_KEY=sup3r_secret_value\n密钥：987654321";
  const paintedSpans = [];
  const mintedValues = [];

  const result = await maskPrivacyImages(
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }] }] },
    {
      protocol: "chat",
      mode: "strict",
      personal: false,
      engine: "auto",
      ocrImage: async () => ({ image_key: "val-only-1", engine: "apple-vision", text: ocrText }),
      detectTexts: async ([text]) => {
        const line1 = "API_KEY=sup3r_secret_value";
        const line2 = "密钥：987654321";
        const off1 = Buffer.byteLength(text.slice(0, text.indexOf(line1)));
        const off2 = Buffer.byteLength(text.slice(0, text.indexOf(line2)));
        return [[
          { start: off1, end: off1 + Buffer.byteLength(line1), label: "common_secret", score: 0.98 },
          { start: off2, end: off2 + Buffer.byteLength(line2), label: "common_secret", score: 0.97 },
        ]];
      },
      mintPlaceholder: value => {
        mintedValues.push(value);
        return `{{CCDX_${String(mintedValues.length).repeat(24)}}}`;
      },
      redactImage: async ({ spans }) => {
        paintedSpans.push(...spans);
        return { media_type: "image/png", data: redacted };
      },
    },
  );

  assert.equal(result.redacted_images, 1);
  assert.deepEqual(mintedValues, ["sup3r_secret_value", "987654321"]);
  const utf8 = Buffer.from(ocrText, "utf8");
  assert.deepEqual(
    paintedSpans.map(s => utf8.subarray(s.start, s.end).toString("utf8")),
    ["sup3r_secret_value", "987654321"],
  );
});

test("installed 1.7.0 and 1.7.3 components upgrade cleanly to 1.7.4 through local privacy across macOS and Windows targets", async t => {
  const sha = buf => createHash("sha256").update(buf).digest("hex");
  const waitUntil = async (fn, label, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fn()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw Error(`Timed out waiting for ${label}`);
  };
  const pngSecret = await makePngBase64(32, 32, { r: 255, g: 255, b: 255 });
  const pngMasked = await makePngBase64(32, 32, { r: 0, g: 0, b: 0 });
  const textSecret = ["g", "hp_"].join("") + "w".repeat(36);
  const imageSecret = "AKIA" + "Q".repeat(16);
  const textWeights = Buffer.from("synthetic-text-model-weights-173");
  const modelFiles = [{ name: "model", bytes: textWeights.length, sha256: sha(textWeights) }];

  for (const [previousRelease, supersededRelease] of [["1.7.0", "1.6.16"], ["1.7.3", "1.7.0"]]) {
    for (const { platform, arch, systemOcr } of [
      { platform: "darwin", arch: "arm64", systemOcr: "vision" },
      { platform: "win32", arch: "x64", systemOcr: "winocr" },
      { platform: "win32", arch: "arm64", systemOcr: "winocr" },
    ]) {
      const home = await fsp.mkdtemp(path.join(os.tmpdir(), `ccdx-local-${previousRelease}-${platform}-${arch}-`));
      t.after(() => fsp.rm(home, { recursive: true, force: true }));
      const runnerPrevBytes = Buffer.from(`${previousRelease}-runner-${platform}-${arch}`);
      const runnerTargetBytes = Buffer.from(`1.7.4-runner-${platform}-${arch}`);
      const requests = [];
      const spawned = [];
      let downloadMode = "offline";

      const model = createPrivacyModel({
        home,
        env: {},
        platform,
        arch,
        modelFiles,
        fetchImpl: async url => {
          requests.push(url);
          if (downloadMode === "offline") throw Error("simulated offline");
          if (url.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/SHA256SUMS`)) {
            return new Response(`${sha(runnerTargetBytes)}  ${model.paths.name}\n`, { status: 200 });
          }
          if (url.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/${model.paths.name}`)) {
            return new Response(downloadMode === "corrupt" ? Buffer.from("corrupt-174-runner") : runnerTargetBytes, { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
        spawnImpl: file => {
          spawned.push(file);
          const isTarget = file.includes(PRIVACY_COMPONENT_RELEASE);
          const child = new EventEmitter();
          child.stdout = new PassThrough();
          child.stdin = new Writable({
            write(chunk, _enc, done) {
              const msg = JSON.parse(chunk.toString("utf8"));
              if (msg.op === "ocr_image") {
                setImmediate(() => child.stdout.write(JSON.stringify({
                  id: msg.id,
                  image_key: `img-${previousRelease}-upgrade`,
                  engine: systemOcr,
                  text: `SECRET ${imageSecret}`,
                }) + "\n"));
              } else if (msg.op === "redact_image") {
                setImmediate(() => child.stdout.write(JSON.stringify({
                  id: msg.id,
                  media_type: "image/png",
                  data: pngMasked,
                }) + "\n"));
              } else if (Array.isArray(msg.texts)) {
                setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, found: msg.texts.map(() => []) }) + "\n"));
              }
              done();
            },
          });
          child.kill = () => {};
          setImmediate(() => child.stdout.write(JSON.stringify({
            ready: true,
            backend: "CPU",
            image_masking: true,
            system_ocr: systemOcr,
            ocr_engines: platform === "win32" || !isTarget ? [systemOcr, "ppocr"] : [systemOcr],
          }) + "\n"));
          return child;
        },
      });

      // Seed verified previous component + superseded release + weights + persisted privacy settings.
      await fsp.mkdir(model.paths.model, { recursive: true });
      await fsp.writeFile(path.join(model.paths.model, "model"), textWeights);
      const runnerPrevPath = path.join(model.paths.components, previousRelease, model.paths.name);
      await fsp.mkdir(path.dirname(runnerPrevPath), { recursive: true });
      await fsp.writeFile(runnerPrevPath, runnerPrevBytes, { mode: 0o700 });
      await fsp.writeFile(runnerPrevPath + ".json", JSON.stringify({
        release: previousRelease,
        abi: PRIVACY_COMPONENT_ABI,
        model_revision: PRIVACY_MODEL_REVISION,
        sha256: sha(runnerPrevBytes),
      }));
      const supersededDir = path.join(model.paths.components, supersededRelease);
      await fsp.mkdir(supersededDir, { recursive: true });
      await fsp.writeFile(path.join(supersededDir, model.paths.name), `old-${supersededRelease}`);
      const settingsFile = userSettingsPath({ home, env: {} });
      await fsp.mkdir(path.dirname(settingsFile), { recursive: true });
      await fsp.writeFile(settingsFile, JSON.stringify({
        privacy_enabled: true,
        privacy_mode: "strict",
        privacy_images: true,
      }) + "\n");

      const privacy = createLocalPrivacy({ home, env: {}, platform, arch, model });
      t.after(() => { privacy.close(); model.close(); });

      // Startup boots verified previous release while background v1.7.4 fetch fails offline -> text & image masking stay active.
      await waitUntil(
        () => privacy.snapshot().state === "ready" && privacy.snapshot().component_update === "error" && !model.busy(),
        `${previousRelease} startup fallback ready (${platform}-${arch})`,
      );
      assert.equal(privacy.snapshot().component_release, previousRelease);
      assert.equal(privacy.snapshot().target_component_release, "1.7.4");
      assert.equal(privacy.snapshot().image_masking, true);
      assert.equal(privacy.snapshot().system_ocr, systemOcr);
      assert.equal(privacy.snapshot().ppocr_supported, platform === "win32");
      assert.equal(privacy.snapshot().component_update_error, "ccdx_privacy_download_unavailable");
      assert.equal(fs.existsSync(model.paths.runner), false);

      const mixedReq = {
        messages: [{
          role: "user",
          content: [
            { type: "text", text: `Prompt token ${textSecret}` },
            { type: "image_url", image_url: { url: `data:image/png;base64,${pngSecret}` } },
          ],
        }],
      };
      const beforeUpgrade = await privacy.prepareSession(mixedReq, { protocol: "chat", client: "codex" });
      assert.ok(!beforeUpgrade.body.messages[0].content[0].text.includes(textSecret));
      assert.equal(beforeUpgrade.body.messages[0].content[1].image_url.url, `data:image/png;base64,${pngMasked}`);
      assert.equal(privacy.snapshot().last_check.redacted_images, 1);
      beforeUpgrade.release();

      // Corrupt v1.7.4 download via upgrade_component keeps previous release intact.
      downloadMode = "corrupt";
      await privacy.action({ action: "upgrade_component", revision: privacy.snapshot().revision });
      await waitUntil(
        () => !privacy.snapshot().action_pending && privacy.snapshot().component_update_error === "ccdx_privacy_download_invalid",
        `corrupt 1.7.4 upgrade error (${previousRelease} ${platform}-${arch})`,
      );
      assert.equal(privacy.snapshot().component_release, previousRelease);
      assert.equal(fs.existsSync(model.paths.runner), false);

      // Valid v1.7.4 download via upgrade_component fetches v1.7.4 asset, reuses text weights, switches worker to 1.7.4, and keeps N-1 rollback.
      requests.length = 0;
      downloadMode = "valid";
      await privacy.action({ action: "upgrade_component", revision: privacy.snapshot().revision });
      await waitUntil(
        () => !privacy.snapshot().action_pending && privacy.snapshot().component_release === "1.7.4",
        `${previousRelease} -> 1.7.4 upgrade ready (${platform}-${arch})`,
      );
      assert.equal(privacy.snapshot().component_release, "1.7.4");
      assert.equal(privacy.snapshot().target_component_release, "1.7.4");
      assert.equal(privacy.snapshot().image_masking, true);
      assert.equal(privacy.snapshot().system_ocr, systemOcr);
      assert.equal(privacy.snapshot().ppocr_supported, platform === "win32");
      assert.deepEqual(privacy.snapshot().ocr_engines, platform === "win32" ? [systemOcr, "ppocr"] : [systemOcr]);
      assert.equal(privacy.snapshot().component_update, null);
      assert.equal(privacy.snapshot().component_update_error, null);
      assert.deepEqual(requests, [
        `https://github.com/DaleXiao/codex-copilot-dx/releases/download/v1.7.4/SHA256SUMS`,
        `https://github.com/DaleXiao/codex-copilot-dx/releases/download/v1.7.4/${model.paths.name}`,
      ]);
      assert.equal(spawned[0], runnerPrevPath);
      assert.equal(spawned.at(-1), model.paths.runner);
      assert.deepEqual((await fsp.readdir(model.paths.components)).sort(), [previousRelease, "1.7.4"]);

      const afterUpgrade = await privacy.prepareSession(mixedReq, { protocol: "chat", client: "codex" });
      assert.ok(!afterUpgrade.body.messages[0].content[0].text.includes(textSecret));
      assert.equal(afterUpgrade.body.messages[0].content[1].image_url.url, `data:image/png;base64,${pngMasked}`);
      assert.equal(privacy.snapshot().last_check.redacted_images, 1);
      afterUpgrade.release();
    }
  }
});

test("Windows-only PP-OCR policy hides macOS picker/download, preserves Vision status, and handles migrated ppocr settings", async t => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "ccdx-mac-ppocr-policy-"));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const pngSecret = await makePngBase64(32, 32, { r: 255, g: 255, b: 255 });
  const pngMasked = await makePngBase64(32, 32, { r: 0, g: 0, b: 0 });
  const imageSecret = "AKIA" + "M".repeat(16);
  const textWeights = Buffer.from("mac-weights");
  const runnerBytes = Buffer.from("mac-1.7.4-runner");
  const detBytes = Buffer.from("legacy-det-onnx");
  const ocrCalls = [];

  const model = createPrivacyModel({
    home,
    env: {},
    platform: "darwin",
    arch: "arm64",
    modelFiles: [{ name: "model", bytes: textWeights.length, sha256: sha(textWeights) }],
    ocrModelFiles: [{ name: "det.onnx", url: "https://huggingface.co/test/resolve/main/det.onnx", bytes: detBytes.length, sha256: sha(detBytes) }],
    fetchImpl: async () => { throw Error("no downloads expected"); },
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new Writable({
        write(chunk, _enc, done) {
          const msg = JSON.parse(chunk.toString("utf8"));
          if (msg.op === "ocr_image") {
            ocrCalls.push(msg.engine);
            setImmediate(() => child.stdout.write(JSON.stringify({
              id: msg.id,
              image_key: "mac-img",
              engine: "vision",
              text: `SECRET ${imageSecret}`,
            }) + "\n"));
          } else if (msg.op === "redact_image") {
            setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, media_type: "image/png", data: pngMasked }) + "\n"));
          } else if (msg.op === "ocr_unload") {
            setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + "\n"));
          } else if (Array.isArray(msg.texts)) {
            setImmediate(() => child.stdout.write(JSON.stringify({ id: msg.id, found: msg.texts.map(() => []) }) + "\n"));
          }
          done();
        },
      });
      child.kill = () => {};
      setImmediate(() => child.stdout.write(JSON.stringify({
        ready: true,
        backend: "CoreML",
        device: "Neural Engine",
        image_masking: true,
        system_ocr: "vision",
        ocr_engines: ["vision"],
      }) + "\n"));
      return child;
    },
  });

  // Seed verified 1.7.4 macOS component + leftover 1.7.3 PP-OCR model on disk + migrated privacy_ocr_engine: "ppocr".
  await fsp.mkdir(model.paths.model, { recursive: true });
  await fsp.writeFile(path.join(model.paths.model, "model"), textWeights);
  await fsp.mkdir(path.dirname(model.paths.runner), { recursive: true });
  await fsp.writeFile(model.paths.runner, runnerBytes, { mode: 0o700 });
  await fsp.writeFile(model.paths.receipt, JSON.stringify({
    release: PRIVACY_COMPONENT_RELEASE,
    abi: PRIVACY_COMPONENT_ABI,
    model_revision: PRIVACY_MODEL_REVISION,
    sha256: sha(runnerBytes),
  }));
  await fsp.mkdir(model.paths.ocr, { recursive: true });
  await fsp.writeFile(path.join(model.paths.ocr, "det.onnx"), detBytes);
  const settingsFile = userSettingsPath({ home, env: {} });
  await fsp.mkdir(path.dirname(settingsFile), { recursive: true });
  await fsp.writeFile(settingsFile, JSON.stringify({
    privacy_enabled: true,
    privacy_mode: "strict",
    privacy_images: true,
    privacy_ocr_engine: "ppocr",
  }) + "\n");

  const privacy = createLocalPrivacy({ home, env: {}, platform: "darwin", arch: "arm64", model });
  t.after(() => { privacy.close(); model.close(); });
  await model.load();

  // 1) Local privacy snapshot & actions enforce Windows-only PP-OCR policy on macOS.
  const macSnap = privacy.snapshot();
  assert.equal(macSnap.ppocr_supported, false);
  assert.equal(macSnap.ocr_engine, "system");
  assert.equal(macSnap.system_ocr, "vision");
  assert.deepEqual(macSnap.ocr_engines, ["vision"]);
  assert.equal(macSnap.ocr_model.state, "installed");

  await assert.rejects(
    privacy.action({ action: "ocr_download", revision: macSnap.revision }),
    { code: "ccdx_privacy_ocr_platform_unsupported", statusCode: 503 },
  );
  await assert.rejects(
    privacy.action({ action: "ocr_engine", ocr_engine: "ppocr", revision: macSnap.revision }),
    { code: "ccdx_privacy_ocr_platform_unsupported", statusCode: 503 },
  );

  // Migrated privacy_ocr_engine: "ppocr" runs cleanly through Apple Vision without failing.
  const session = await privacy.prepareSession({
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${pngSecret}` } }] }],
  }, { protocol: "chat", client: "codex" });
  assert.equal(privacy.snapshot().last_check.redacted_images, 1);
  assert.deepEqual(ocrCalls, ["system"]);
  session.release();

  // 2) Dashboard privacy.js reflects Windows-only PP-OCR policy in macOS picker/status vs Windows.
  const privacyScript = fs.readFileSync(new URL("../src/dashboard/privacy.js", import.meta.url), "utf8");
  const nodes = new Map();
  const makeNode = id => ({
    id,
    hidden: false,
    checked: false,
    disabled: false,
    textContent: "",
    value: "",
    attributes: {},
    setAttribute(k, v) { this.attributes[k] = v; },
    removeAttribute(k) { delete this.attributes[k]; },
    addEventListener() {},
    closest() { return null; },
    focus() {},
    showModal() {},
    close() {},
  });
  const doc = {
    visibilityState: "visible",
    activeElement: null,
    body: {},
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, makeNode(id));
      return nodes.get(id);
    },
    addEventListener() {},
    dispatchEvent() {},
  };
  const ctx = {
    document: doc,
    window: { addEventListener() {} },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    AbortSignal: { timeout: () => undefined },
    fetch: () => new Promise(() => {}),
    setTimeout: () => 0,
    clearTimeout() {},
    ccdxLanguage: dashboardLanguage,
  };
  ctx.globalThis = ctx;
  runInNewContext(privacyScript, ctx);

  // macOS with leftover PP-OCR files from 1.7.3: hides picker & download, shows Active · Apple Vision, allows cleanup delete.
  ctx.ccdxPrivacy.sync(macSnap);
  assert.equal(nodes.get("privacy-ocr-controls").hidden, false);
  assert.equal(nodes.get("privacy-ocr-engine-row").hidden, true);
  assert.equal(nodes.get("privacy-ocr-download").hidden, true);
  assert.equal(nodes.get("privacy-ocr-remove").hidden, false);
  assert.equal(nodes.get("privacy-images-status").textContent, "Active · Apple Vision");
  assert.match(nodes.get("privacy-ocr-engine-hint").textContent, /Apple Vision.*Windows-only/);
  assert.match(nodes.get("privacy-ocr-model-status").textContent, /Unused PP-OCRv6 files/);

  // Removing leftover PP-OCR model on macOS succeeds, resets migrated ppocr setting to auto, and hides remove/status.
  await privacy.action({ action: "ocr_remove", revision: privacy.snapshot().revision });
  assert.equal(readUserSettings({ home, env: {} }).privacy_ocr_engine, "auto");
  const cleanMacSnap = privacy.snapshot();
  assert.equal(cleanMacSnap.ocr_model.state, "not_downloaded");
  ctx.ccdxPrivacy.sync(cleanMacSnap);
  assert.equal(nodes.get("privacy-ocr-engine-row").hidden, true);
  assert.equal(nodes.get("privacy-ocr-download").hidden, true);
  assert.equal(nodes.get("privacy-ocr-remove").hidden, true);
  assert.equal(nodes.get("privacy-ocr-model-status").textContent, "");
  assert.equal(nodes.get("privacy-images-status").textContent, "Active · Apple Vision");

  // Windows snapshot preserves the full 3-way picker, download button, and PP-OCRv6 status.
  ctx.ccdxPrivacy.sync({
    ...cleanMacSnap,
    ppocr_supported: true,
    system_ocr: "winocr",
    ocr_engines: ["winocr", "ppocr"],
    ocr_engine: "auto",
    ocr_model: { state: "not_downloaded", download_bytes: 31190469, downloaded_bytes: 0, error: null },
  });
  assert.equal(nodes.get("privacy-ocr-engine-row").hidden, false);
  assert.equal(nodes.get("privacy-ocr-download").hidden, false);
  assert.equal(nodes.get("privacy-images-status").textContent, "Active · Windows OCR");
  assert.match(nodes.get("privacy-ocr-model-status").textContent, /Optional high-accuracy model/);
});

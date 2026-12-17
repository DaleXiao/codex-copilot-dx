import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
  createPrivacyModel,
  PRIVACY_COMPONENT_ABI,
  PRIVACY_COMPONENT_RELEASE,
  PRIVACY_MODEL_FILES,
  PRIVACY_MODEL_REVISION,
} from "../src/privacy-model.mjs";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { privacySessionMappings } from "../src/privacy-transform.mjs";
import { userSettingsPath } from "../src/user-settings.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

// Pure vector sans-serif glyph strokes (0..24 x 0..36 viewBox per character) so
// sharp/librsvg renders identical, crisp, high-contrast letters on macOS & Windows
// without depending on any system-installed fonts.
const VECTOR_GLYPHS = {
  " ": "",
  A: "M 2 35 L 12 2 L 22 35 M 5.5 24 L 18.5 24",
  C: "M 21 7 C 18 2 10 1 6 5 C 2 9 2 27 6 31 C 10 35 18 34 21 29",
  D: "M 4 2 L 4 35 M 4 2 L 13 2 C 20 2 22 9 22 18.5 C 22 28 20 35 13 35 L 4 35",
  E: "M 20 2 L 4 2 L 4 35 L 20 35 M 4 18 L 17 18",
  F: "M 20 2 L 4 2 L 4 35 M 4 18 L 17 18",
  H: "M 4 2 L 4 35 M 20 2 L 20 35 M 4 18 L 20 18",
  I: "M 6 2 L 18 2 M 12 2 L 12 35 M 6 35 L 18 35",
  J: "M 18 2 L 18 26 C 18 32 14 35 9 35 C 5 35 3 32 3 28",
  K: "M 4 2 L 4 35 M 20 2 L 5 19 M 9 15 L 21 35",
  M: "M 3 35 L 3 2 L 12 22 L 21 2 L 21 35",
  N: "M 4 35 L 4 2 L 20 35 L 20 2",
  O: "M 12 2 C 5 2 3 9 3 18.5 C 3 28 5 35 12 35 C 19 35 21 28 21 18.5 C 21 9 19 2 12 2 Z",
  P: "M 4 35 L 4 2 L 14 2 C 20 2 21 7 21 11 C 21 15 20 20 14 20 L 4 20",
  R: "M 4 35 L 4 2 L 14 2 C 20 2 21 6 21 10.5 C 21 15 19 19 14 19 L 4 19 M 13 19 L 21 35",
  S: "M 20 7 C 18 2 10 1 6 4 C 2 7 3 14 8 16 L 16 19 C 22 21 22 29 18 33 C 14 36 6 35 3 30",
  T: "M 2 2 L 22 2 M 12 2 L 12 35",
  U: "M 4 2 L 4 25 C 4 32 7 35 12 35 C 17 35 20 32 20 25 L 20 2",
  V: "M 3 2 L 12 35 L 21 2",
  W: "M 2 2 L 6.5 35 L 12 13 L 17.5 35 L 22 2",
  X: "M 3 2 L 21 35 M 21 2 L 3 35",
  3: "M 4 7 C 6 2 15 1 19 5 C 22 8 21 15 14 17 L 10 17 M 14 17 C 21 19 22 27 18 32 C 14 36 6 35 3 30",
  4: "M 17 35 L 17 2 L 3 24 L 22 24",
};

async function makeSyntheticOcrPng(lines) {
  const charStep = 34, lineStep = 76, padX = 56, padY = 48;
  const maxLen = Math.max(...lines.map(l => l.length));
  const width = padX * 2 + maxLen * charStep;
  const height = padY * 2 + (lines.length - 1) * lineStep + 40;
  const paths = [];
  for (let row = 0; row < lines.length; row++) {
    const y = padY + row * lineStep;
    for (let col = 0; col < lines[row].length; col++) {
      const ch = lines[row][col];
      const d = VECTOR_GLYPHS[ch];
      if (!d) continue;
      const x = padX + col * charStep;
      paths.push(`<path transform="translate(${x},${y})" d="${d}"/>`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <g fill="none" stroke="#000000" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round">${paths.join("")}</g>
  </svg>`;
  const buf = await sharp(Buffer.from(svg)).png({ compressionLevel: 1 }).toBuffer();
  return buf.toString("base64");
}

async function stopChild(proc) {
  if (!proc) return;
  try { proc.stdin?.end(); } catch {}
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise(resolve => proc.once("exit", resolve));
  try { proc.kill(); } catch {}
  let timer;
  try {
    await Promise.race([
      exited,
      new Promise(resolve => {
        timer = setTimeout(resolve, 5000);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(predicate, label, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error(`Timed out waiting for ${label}`);
}

const args = process.argv.slice(2);
const positional = [];
let legacyDir = null;
let previous170Dir = null;
let previous173Dir = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--legacy") {
    legacyDir = args[++i] || null;
  } else if (args[i] === "--previous-1-7-0") {
    previous170Dir = args[++i] || null;
  } else if (args[i] === "--previous-1-7-3") {
    previous173Dir = args[++i] || null;
  } else {
    positional.push(args[i]);
  }
}

const directory = positional[0];
if (!directory || !path.isAbsolute(directory)) throw Error("Supply the component directory");
if (legacyDir && !path.isAbsolute(legacyDir)) throw Error("Supply an absolute --legacy directory");
if (previous170Dir && !path.isAbsolute(previous170Dir)) throw Error("Supply an absolute --previous-1-7-0 directory");
if (previous173Dir && !path.isAbsolute(previous173Dir)) throw Error("Supply an absolute --previous-1-7-3 directory");
const name = `ccdx-privacy-guard-${PRIVACY_COMPONENT_ABI}-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`;
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-privacy-native-"));
const modelDir = positional[1] || temporary, results = [];
let child;

try {
  await fs.mkdir(modelDir, { recursive: true });
  for (const file of PRIVACY_MODEL_FILES) {
    try {
      const bytes = await fs.readFile(path.join(modelDir, file.name));
      if (bytes.length === file.bytes && sha(bytes) === file.sha256) continue;
    } catch {}
    const response = await fetch(`https://huggingface.co/QuantumNous/astrlink-guard/resolve/${PRIVACY_MODEL_REVISION}/int8/${file.name}`, { signal: AbortSignal.timeout(90000) });
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, file.bytes);
    assert.equal(sha(bytes), file.sha256);
    await fs.writeFile(path.join(modelDir, file.name), bytes);
  }

  // 1) Raw native worker verification (startup, text inference, and ready capability advertisement).
  const candidateBytes = await fs.readFile(path.join(directory, name));
  const candidateSha = sha(candidateBytes);
  const start = performance.now();
  const env = { ...process.env, ...(process.platform === "darwin" ? { HOME: temporary, CFFIXED_USER_HOME: temporary } : {}) };
  child = spawn(path.join(directory, name), [modelDir], { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    const result = await Promise.race([
      lines.next(),
      new Promise((_, reject) => { const timer = setTimeout(() => reject(Error("Native component timed out")), 60000); timer.unref(); }),
    ]);
    assert.equal(result.done, false);
    return JSON.parse(result.value);
  };
  const ready = await read();
  assert.equal(ready.ready, true);
  assert.equal(ready.window_plan, true);
  assert.equal(ready.image_masking, true);
  const expectedSystemOcr = process.platform === "darwin" ? "vision" : process.platform === "win32" ? "winocr" : "";
  if (expectedSystemOcr) assert.equal(ready.system_ocr, expectedSystemOcr);
  if (process.platform === "darwin") {
    assert.deepEqual(ready.ocr_engines, ["vision"], "macOS worker must use Apple Vision only (no bundled PP-OCR)");
  } else if (process.platform === "win32") {
    assert.ok(Array.isArray(ready.ocr_engines) && ready.ocr_engines.includes("winocr") && ready.ocr_engines.includes("ppocr"), "Windows worker must advertise winocr + ppocr");
  }
  results.push({ stage: "load", ms: Math.round(performance.now() - start), backend: ready.backend || "CPU", device: ready.device, system_ocr: ready.system_ocr || "" });

  const texts = ["The password is my-private-passphrase. Please keep it private.", "const options = { timeout: 5000, retries: 2 };\n".repeat(128)];
  for (let i = 0; i < texts.length; i++) {
    const time = performance.now();
    child.stdin.write(JSON.stringify({ id: i + 1, texts: [texts[i]] }) + "\n");
    const value = await read();
    assert.equal(value.id, i + 1);
    assert.equal(value.found.length, 1);
    assert.ok(Array.isArray(value.found[0]) || value.found[0] === null);
    if (i === 0) assert.ok(value.found[0]?.some(span => span.label === "common_secret"));
    results.push({ stage: "check", bytes: Buffer.byteLength(texts[i]), ms: Math.round(performance.now() - time), spans: value.found[0]?.length || 0 });
  }
  await stopChild(child);
  child = null;

  // Build deterministic synthetic PNG with a rule-matched AWS-format secret token.
  const imageSecret = "AKIACFHJKMNPRTUVWX34";
  const textSecret = "ghp_" + "r".repeat(36);
  const syntheticPng = await makeSyntheticOcrPng(["STATUS OK", imageSecret]);

  const makeReleaseFetch = ({ mode, requests }) => async url => {
    requests.push(url);
    if (url.includes("huggingface.co")) {
      const fileName = path.basename(new URL(url).pathname);
      const localBytes = await fs.readFile(path.join(modelDir, fileName));
      const res = new Response(localBytes, { status: 200 });
      Object.defineProperty(res, "url", { value: url });
      return res;
    }
    if (url.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/SHA256SUMS`)) {
      if (mode() === "offline") throw Error("simulated offline release");
      return new Response(`${candidateSha}  ${name}\n`, { status: 200 });
    }
    if (url.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/${name}`)) {
      if (mode() === "offline") throw Error("simulated offline release");
      if (mode() === "corrupt") return new Response(Buffer.from("corrupted-candidate-binary"), { status: 200 });
      return new Response(candidateBytes, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const verifyRealImageRedaction = async (privacy, model, stageName) => {
    const reqBody = {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "Inspect this screenshot." },
          { type: "image_url", image_url: { url: `data:image/png;base64,${syntheticPng}` } },
        ],
      }],
    };
    const t0 = performance.now();
    const session = await privacy.prepareSession(reqBody, { protocol: "chat", client: "codex" });
    const ms = Math.round(performance.now() - t0);
    try {
      const last = privacy.snapshot().last_check;
      assert.equal(last.images, 1, `${stageName}: expected 1 image scanned`);
      assert.equal(last.redacted_images, 1, `${stageName}: expected 1 image redacted`);
      assert.equal(last.unread_images, 0, `${stageName}: expected 0 unread images`);
      assert.ok(session.count >= 1, `${stageName}: expected placeholder minted for image secret`);
      const outUrl = session.body.messages[0].content[1].image_url.url;
      assert.ok(outUrl.startsWith("data:image/png;base64,"), `${stageName}: outbound image must be PNG`);
      const outBase64 = outUrl.slice("data:image/png;base64,".length);
      assert.notEqual(outBase64, syntheticPng, `${stageName}: outbound PNG must differ from original`);
      const outBuf = Buffer.from(outBase64, "base64");
      const meta = await sharp(outBuf).metadata();
      assert.equal(meta.format, "png", `${stageName}: outbound bytes must decode as PNG`);

      // Confirm placeholder restoration recovers the exact secret read from the image.
      const mappings = privacySessionMappings(session);
      const entry = mappings.find(([, val]) => val === imageSecret);
      assert.ok(entry, `${stageName}: expected exact mapping for ${imageSecret}, got ${JSON.stringify(mappings.map(m => m[1]))}`);
      assert.equal(session.restoreText(`Secret was ${entry[0]}`), `Secret was ${imageSecret}`);

      // Re-OCR the outbound PNG to verify the secret is visually removed while non-secret context survives.
      const reRead = await model.ocrImage({ data: outBase64, engine: "system" });
      assert.ok(!reRead.unread, `${stageName}: outbound PNG must remain readable`);
      assert.ok(!reRead.text.includes(imageSecret), `${stageName}: outbound PNG still contained secret in OCR text: ${reRead.text}`);
      assert.ok(/STATUS/i.test(reRead.text), `${stageName}: non-secret context disappeared from outbound PNG: ${reRead.text}`);
      results.push({ stage: stageName, ms, engine: reRead.engine, redacted_images: last.redacted_images });
    } finally {
      session.release();
    }
  };

  // 2) Fresh-install product verification against the target release SHA256SUMS + default OS-native OCR (0 MB PP-OCRv6).
  {
    const freshHome = path.join(temporary, "fresh-home");
    const freshEnv = { ...process.env, XDG_CONFIG_HOME: path.join(freshHome, "config"), XDG_CACHE_HOME: path.join(freshHome, "cache") };
    const requests = [];
    const model = createPrivacyModel({ home: freshHome, env: freshEnv, fetchImpl: makeReleaseFetch({ mode: () => "valid", requests }) });
    const privacy = createLocalPrivacy({ home: freshHome, env: freshEnv, model });
    try {
      await privacy.action({ action: "enable", mode: "strict", revision: privacy.snapshot().revision });
      await waitFor(() => !privacy.snapshot().action_pending && privacy.snapshot().state === "ready", "fresh enable ready");
      const snap = privacy.snapshot();
      assert.equal(snap.component_release, PRIVACY_COMPONENT_RELEASE);
      assert.equal(snap.target_component_release, PRIVACY_COMPONENT_RELEASE);
      assert.equal(snap.image_masking, true);
      assert.equal(snap.image_masking_supported, true);
      if (expectedSystemOcr) assert.equal(snap.system_ocr, expectedSystemOcr);
      assert.equal(snap.ocr_model.state, "not_downloaded", "default OS OCR must require 0 MB PP-OCRv6 download");
      assert.ok(requests.some(u => u.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/SHA256SUMS`)));
      assert.ok(requests.some(u => u.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/${name}`)));

      await privacy.action({ action: "images", images: true, revision: privacy.snapshot().revision });
      await verifyRealImageRedaction(privacy, model, "fresh_install_os_ocr");
    } finally {
      privacy.close();
      await model.stopAndWait().catch(() => {});
      model.close();
    }
  }

  // 3) Real legacy v1.6.16 upgrade + failure/fallback verification when --legacy is provided.
  if (legacyDir) {
    const legacySums = await fs.readFile(path.join(legacyDir, "SHA256SUMS"), "utf8");
    const legacyBytes = await fs.readFile(path.join(legacyDir, name));
    const legacySha = sha(legacyBytes);
    assert.ok(legacySums.includes(`${legacySha}  ${name}`), "Downloaded legacy v1.6.16 binary did not match v1.6.16 SHA256SUMS");

    const upgradeHome = path.join(temporary, "upgrade-home");
    const upgradeEnv = { ...process.env, XDG_CONFIG_HOME: path.join(upgradeHome, "config"), XDG_CACHE_HOME: path.join(upgradeHome, "cache") };
    const requests = [];
    let releaseMode = "corrupt";
    const model = createPrivacyModel({ home: upgradeHome, env: upgradeEnv, fetchImpl: makeReleaseFetch({ mode: () => releaseMode, requests }) });

    // Seed verified legacy 1.6.16 install + verified text weights + saved privacy_enabled & privacy_images.
    await fs.mkdir(model.paths.model, { recursive: true });
    for (const file of PRIVACY_MODEL_FILES) {
      await fs.copyFile(path.join(modelDir, file.name), path.join(model.paths.model, file.name));
    }
    const legacyRunner = path.join(model.paths.components, "1.6.16", name);
    await fs.mkdir(path.dirname(legacyRunner), { recursive: true });
    await fs.writeFile(legacyRunner, legacyBytes, { mode: 0o700 });
    await fs.writeFile(legacyRunner + ".json", JSON.stringify({
      release: "1.6.16",
      abi: PRIVACY_COMPONENT_ABI,
      model_revision: PRIVACY_MODEL_REVISION,
      sha256: legacySha,
    }) + "\n", { mode: 0o600 });

    const settingsFile = userSettingsPath({ home: upgradeHome, env: upgradeEnv });
    await fs.mkdir(path.dirname(settingsFile), { recursive: true });
    await fs.writeFile(settingsFile, JSON.stringify({
      privacy_enabled: true,
      privacy_mode: "strict",
      privacy_images: true,
    }) + "\n");

    const privacy = createLocalPrivacy({ home: upgradeHome, env: upgradeEnv, model });
    try {
      // 3a) Corrupt candidate download fails SHA-256 while preserving working 1.6.16 text masking.
      await waitFor(() => privacy.snapshot().state === "ready" && privacy.snapshot().component_update === "error", "legacy 1.6.16 ready with failed upgrade");
      const fallbackSnap = privacy.snapshot();
      assert.equal(fallbackSnap.component_release, "1.6.16");
      assert.equal(fallbackSnap.target_component_release, PRIVACY_COMPONENT_RELEASE);
      assert.equal(fallbackSnap.image_masking, false);
      assert.equal(fallbackSnap.component_update_error, "ccdx_privacy_download_invalid");

      const mixedReq = {
        messages: [{
          role: "user",
          content: [
            { type: "text", text: `Please check ${textSecret}` },
            { type: "image_url", image_url: { url: `data:image/png;base64,${syntheticPng}` } },
          ],
        }],
      };

      // Strict mode blocks image pre-outbound with 503 component_upgrade_required.
      await assert.rejects(
        privacy.prepareSession(mixedReq, { protocol: "chat", client: "codex" }),
        { code: "ccdx_privacy_image_component_upgrade_required", statusCode: 503 },
      );

      // Balanced mode keeps text masking working and marks image unread.
      await privacy.action({ action: "mode", mode: "balanced", revision: privacy.snapshot().revision });
      const balancedSession = await privacy.prepareSession(mixedReq, { protocol: "chat", client: "codex" });
      try {
        assert.ok(!balancedSession.body.messages[0].content[0].text.includes(textSecret), "legacy 1.6.16 text redaction must stay active in Balanced fallback");
        assert.equal(balancedSession.restoreText(balancedSession.body.messages[0].content[0].text), `Please check ${textSecret}`);
        assert.equal(privacy.snapshot().last_check.unread_images, 1);
        assert.deepEqual(privacy.snapshot().last_check.unread_reasons, ["component_upgrade_required"]);
      } finally {
        balancedSession.release();
      }

      // Disabling privacy_images passes text masking cleanly even in Strict mode.
      await privacy.action({ action: "mode", mode: "strict", revision: privacy.snapshot().revision });
      await privacy.action({ action: "images", images: false, revision: privacy.snapshot().revision });
      const textOnlySession = await privacy.prepareSession(mixedReq, { protocol: "chat", client: "codex" });
      try {
        assert.ok(!textOnlySession.body.messages[0].content[0].text.includes(textSecret), "text redaction must work when privacy_images is false");
        assert.equal(textOnlySession.restoreText(textOnlySession.body.messages[0].content[0].text), `Please check ${textSecret}`);
        assert.equal(textOnlySession.body.messages[0].content[1].image_url.url, `data:image/png;base64,${syntheticPng}`);
      } finally {
        textOnlySession.release();
      }
      results.push({ stage: "legacy_1.6.16_fallback", component_release: "1.6.16", error: fallbackSnap.component_update_error });

      // 3b) Normal product entry upgrades 1.6.16 -> the target release without re-downloading HF weights.
      requests.length = 0;
      releaseMode = "valid";
      await privacy.action({ action: "images", images: true, revision: privacy.snapshot().revision });
      await waitFor(() => !privacy.snapshot().action_pending && privacy.snapshot().component_release === PRIVACY_COMPONENT_RELEASE && privacy.snapshot().image_masking === true, "upgrade 1.6.16 -> target ready");
      const upgradedSnap = privacy.snapshot();
      assert.equal(upgradedSnap.component_release, PRIVACY_COMPONENT_RELEASE);
      assert.equal(upgradedSnap.image_masking, true);
      assert.equal(upgradedSnap.component_update, null);
      if (expectedSystemOcr) assert.equal(upgradedSnap.system_ocr, expectedSystemOcr);
      assert.equal(requests.some(u => u.includes("huggingface.co")), false, "component upgrade must reuse verified text model weights");

      // Confirm upgraded worker performs real end-to-end OCR & visual redaction on synthetic PNG.
      await verifyRealImageRedaction(privacy, model, "legacy_upgrade_os_ocr");
    } finally {
      privacy.close();
      await model.stopAndWait().catch(() => {});
      model.close();
    }
  }

  // 4) Real installed previous-release (1.7.0 / 1.7.3) -> target upgrade + fallback + N-1 rollback verification.
  async function verifyPreviousReleaseUpgrade(previousRelease, previousDir, supersededRelease) {
    const previousSums = await fs.readFile(path.join(previousDir, "SHA256SUMS"), "utf8");
    const previousBytes = await fs.readFile(path.join(previousDir, name));
    const previousSha = sha(previousBytes);
    assert.ok(previousSums.includes(`${previousSha}  ${name}`), `Downloaded v${previousRelease} binary did not match v${previousRelease} SHA256SUMS`);

    const safeTag = previousRelease.replace(/\./g, "");
    const upgradeHome = path.join(temporary, `upgrade-${safeTag}-home`);
    const upgradeEnv = { ...process.env, XDG_CONFIG_HOME: path.join(upgradeHome, "config"), XDG_CACHE_HOME: path.join(upgradeHome, "cache") };
    const requests = [];
    let releaseMode = "corrupt";
    const model = createPrivacyModel({ home: upgradeHome, env: upgradeEnv, fetchImpl: makeReleaseFetch({ mode: () => releaseMode, requests }) });

    // Seed verified previous install (plus an older superseded dir) + verified text weights + saved privacy_enabled & privacy_images.
    await fs.mkdir(model.paths.model, { recursive: true });
    for (const file of PRIVACY_MODEL_FILES) {
      await fs.copyFile(path.join(modelDir, file.name), path.join(model.paths.model, file.name));
    }
    const previousRunner = path.join(model.paths.components, previousRelease, name);
    await fs.mkdir(path.dirname(previousRunner), { recursive: true });
    await fs.writeFile(previousRunner, previousBytes, { mode: 0o700 });
    await fs.writeFile(previousRunner + ".json", JSON.stringify({
      release: previousRelease,
      abi: PRIVACY_COMPONENT_ABI,
      model_revision: PRIVACY_MODEL_REVISION,
      sha256: previousSha,
    }) + "\n", { mode: 0o600 });
    const supersededDir = path.join(model.paths.components, supersededRelease);
    await fs.mkdir(supersededDir, { recursive: true });
    await fs.writeFile(path.join(supersededDir, name), "superseded");

    const settingsFile = userSettingsPath({ home: upgradeHome, env: upgradeEnv });
    await fs.mkdir(path.dirname(settingsFile), { recursive: true });
    await fs.writeFile(settingsFile, JSON.stringify({
      privacy_enabled: true,
      privacy_mode: "strict",
      privacy_images: true,
    }) + "\n");

    const privacy = createLocalPrivacy({ home: upgradeHome, env: upgradeEnv, model });
    try {
      // 4a) Corrupt target download fails SHA-256 while preserving working previous text + image OCR redaction.
      await waitFor(
        () => privacy.snapshot().state === "ready" && privacy.snapshot().component_update === "error" && !model.busy(),
        `installed ${previousRelease} ready with failed upgrade`,
      );
      const fallbackSnap = privacy.snapshot();
      assert.equal(fallbackSnap.component_release, previousRelease);
      assert.equal(fallbackSnap.target_component_release, PRIVACY_COMPONENT_RELEASE);
      assert.equal(fallbackSnap.image_masking, true);
      assert.equal(fallbackSnap.component_update_error, "ccdx_privacy_download_invalid");
      if (expectedSystemOcr) assert.equal(fallbackSnap.system_ocr, expectedSystemOcr);
      await assert.rejects(fs.access(model.paths.runner));
      await verifyRealImageRedaction(privacy, model, `previous_${previousRelease}_fallback_os_ocr`);

      // 4b) Normal upgrade_component switches previous -> target without re-downloading HF weights and keeps previous as N-1 rollback.
      requests.length = 0;
      releaseMode = "valid";
      await privacy.action({ action: "upgrade_component", revision: privacy.snapshot().revision });
      await waitFor(
        () => !privacy.snapshot().action_pending && privacy.snapshot().state === "ready" && privacy.snapshot().component_release === PRIVACY_COMPONENT_RELEASE,
        `upgrade ${previousRelease} -> target ready`,
      );
      const upgradedSnap = privacy.snapshot();
      assert.equal(upgradedSnap.component_release, PRIVACY_COMPONENT_RELEASE);
      assert.equal(upgradedSnap.target_component_release, PRIVACY_COMPONENT_RELEASE);
      assert.equal(upgradedSnap.image_masking, true);
      assert.equal(upgradedSnap.ppocr_supported, process.platform === "win32");
      assert.equal(upgradedSnap.component_update, null);
      assert.equal(upgradedSnap.component_update_error, null);
      if (expectedSystemOcr) assert.equal(upgradedSnap.system_ocr, expectedSystemOcr);
      if (process.platform === "darwin") {
        assert.deepEqual(upgradedSnap.ocr_engines, ["vision"]);
      } else if (process.platform === "win32") {
        assert.ok(upgradedSnap.ocr_engines.includes("winocr") && upgradedSnap.ocr_engines.includes("ppocr"));
      }
      assert.ok(requests.some(u => u.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/SHA256SUMS`)));
      assert.ok(requests.some(u => u.endsWith(`/v${PRIVACY_COMPONENT_RELEASE}/${name}`)));
      assert.equal(requests.some(u => u.includes("huggingface.co")), false, `component upgrade from ${previousRelease} must reuse verified text model weights`);
      const remaining = (await fs.readdir(model.paths.components)).sort();
      assert.deepEqual(remaining, [previousRelease, PRIVACY_COMPONENT_RELEASE].sort());

      await verifyRealImageRedaction(privacy, model, `upgrade_${previousRelease}_to_target_os_ocr`);
    } finally {
      privacy.close();
      await model.stopAndWait().catch(() => {});
      model.close();
    }
  }

  if (previous170Dir) {
    await verifyPreviousReleaseUpgrade("1.7.0", previous170Dir, "1.6.16");
  }
  if (previous173Dir) {
    await verifyPreviousReleaseUpgrade("1.7.3", previous173Dir, "1.7.0");
  }

  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, results }));
  await fs.writeFile(path.join(directory, `privacy-native-${process.platform}-${process.arch}.json`), JSON.stringify({ results }, null, 2) + "\n");
} finally {
  await stopChild(child);
  await fs.rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { PRIVACY_COMPONENT_ABI, PRIVACY_MODEL_REVISION } from "../src/privacy-model.mjs";
import { userSettingsPath } from "../src/user-settings.mjs";

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function makePrivacyTempHome(t, prefix = "ccdx-privacy-", { extraEnv, xdg = true, cffixed = false, autoCleanup = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanup = () => fs.rmSync(home, { recursive: true, force: true });
  if (autoCleanup) t.after(cleanup);
  const env = xdg
    ? { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache") }
    : {};
  if (cffixed) env.CFFIXED_USER_HOME = home;
  if (extraEnv) Object.assign(env, extraEnv);
  return { home, env, cleanup };
}

export function writeFileSized(filePath, content, options) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, options);
}

export async function waitPendingDone(privacy, { maxTicks = 100, intervalMs = 10, field = "action_pending" } = {}) {
  for (let i = 0; i < maxTicks && privacy.snapshot()[field]; i++) {
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

export async function waitForCondition(predicate, label, { timeoutMs = 5000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  if (!predicate()) throw new Error(`Timed out waiting for ${label}`);
}

export function spanFor(text, needle, label = "common_secret", score = 0.96) {
  const charIndex = text.indexOf(needle);
  assert.ok(charIndex >= 0, `expected ${JSON.stringify(needle)} in text`);
  const start = Buffer.byteLength(text.slice(0, charIndex), "utf8");
  const end = start + Buffer.byteLength(needle, "utf8");
  return { start, end, label, score };
}

export function createFakePrivacyModel({
  paths,
  state: initialState = "ready",
  componentRelease,
  targetComponentRelease,
  pendingChecks,
  windowCacheBytes,
  windowCacheEntries,
  ocr = false,
  ocrState: initialOcrState,
  imageMasking = true,
  ppocrSupported = true,
  systemOcr = "winocr",
  ocrEngines = ["winocr", "ppocr"],
  ocrModelLoaded = false,
  ocrDownloadBytes = 31_190_469,
  fail: initialFail = false,
  failMessage = "offline",
  busy: busyOption = false,
  drainResult: initialDrainResult = true,
  snapshot: snapshotOverride,
  installed: installedOverride,
  download: downloadOverride,
  load: loadOverride,
  find: findOverride,
  stop: stopOverride,
  stopAndWait: stopAndWaitOverride,
  remove: removeOverride,
  close: closeOverride,
  onDownload,
  onLoad,
  onFind,
  onStop,
  onRemove,
  ocrInstalled,
  downloadOcr,
  cancelOcrDownload,
  removeOcr,
  unloadOcr,
  ocrImage,
  redactImage,
} = {}) {
  let state = initialState;
  let currentComponentRelease = componentRelease !== undefined ? componentRelease : paths?.release;
  let currentTargetRelease = targetComponentRelease !== undefined
    ? targetComponentRelease
    : (paths?.release ?? (componentRelease !== undefined ? componentRelease : undefined));
  let currentWindowCacheBytes = windowCacheBytes ?? 0;
  let currentWindowCacheEntries = windowCacheEntries ?? null;
  const trackWindowCache = windowCacheBytes !== undefined || windowCacheEntries !== undefined;
  let ocrState = initialOcrState ?? "not_downloaded";
  const includeOcr = Boolean(
    ocr
    || initialOcrState !== undefined
    || ocrInstalled
    || downloadOcr
    || cancelOcrDownload
    || removeOcr
    || unloadOcr
    || ocrImage
    || redactImage,
  );
  let fail = initialFail;
  let currentBusy = typeof busyOption === "function" ? false : Boolean(busyOption);
  let drainResult = initialDrainResult;
  const counts = { downloads: 0, loads: 0, finds: 0, stops: 0, removes: 0, ocrUnloads: 0 };

  const baseSnapshot = () => ({
    state,
    ...(currentComponentRelease !== undefined ? { component_release: currentComponentRelease } : {}),
    ...(currentTargetRelease !== undefined ? { target_component_release: currentTargetRelease } : {}),
    pending_checks: typeof pendingChecks === "function" ? pendingChecks() : (pendingChecks ?? 0),
    ...(trackWindowCache
      ? {
        window_cache_bytes: state === "ready" ? currentWindowCacheBytes : null,
        window_cache_entries: state === "ready" && currentWindowCacheBytes > 0 ? currentWindowCacheEntries : null,
      }
      : {}),
    ...(includeOcr
      ? {
        image_masking: imageMasking,
        ppocr_supported: ppocrSupported,
        system_ocr: systemOcr,
        ocr_engines: ocrEngines,
        ocr_model_loaded: ocrModelLoaded,
        ocr_model: {
          state: ocrState,
          download_bytes: ocrDownloadBytes,
          downloaded_bytes: ocrState === "installed" ? ocrDownloadBytes : 0,
          error: null,
        },
      }
      : {}),
  });

  const model = {
    ...(paths ? { paths } : {}),
    counts,
    setState: value => { state = value; },
    setComponentRelease: value => { currentComponentRelease = value; },
    setOcrState: value => { ocrState = value; },
    setWindowCache: (bytes, entries = currentWindowCacheEntries) => {
      currentWindowCacheBytes = bytes;
      currentWindowCacheEntries = entries;
    },
    setFail: value => { fail = value; },
    setBusy: value => { currentBusy = Boolean(value); },
    setDrainResult: value => { drainResult = Boolean(value); },
    snapshot: () => (snapshotOverride ? snapshotOverride(baseSnapshot()) : baseSnapshot()),
    installed: (...args) => (installedOverride ? installedOverride(...args) : Promise.resolve(state !== "not_downloaded")),
    download: async (...args) => {
      counts.downloads++;
      if (downloadOverride) return downloadOverride(...args);
      if (fail) throw new Error(failMessage);
      state = "installed";
      onDownload?.(...args);
    },
    load: async (...args) => {
      counts.loads++;
      if (loadOverride) return loadOverride(...args);
      state = "ready";
      onLoad?.(...args);
    },
    find: async (texts, findOptions) => {
      counts.finds++;
      if (fail) throw new Error(failMessage);
      onFind?.(texts, findOptions);
      return findOverride ? findOverride(texts, findOptions) : texts.map(() => []);
    },
    stop: (...args) => {
      counts.stops++;
      if (stopOverride) return stopOverride(...args);
      state = "installed";
      onStop?.(...args);
    },
    stopAndWait: async (...args) => {
      if (stopAndWaitOverride) {
        counts.stops++;
        return stopAndWaitOverride(...args);
      }
      if (!drainResult) return { drained: false };
      counts.stops++;
      state = "installed";
      onStop?.(...args);
      return { drained: true };
    },
    remove: async (...args) => {
      counts.removes++;
      if (removeOverride) return removeOverride(...args);
      state = "not_downloaded";
      onRemove?.(...args);
    },
    close: (...args) => (closeOverride ? closeOverride(...args) : undefined),
    busy: () => (typeof busyOption === "function" ? busyOption() : currentBusy),
  };

  if (includeOcr) {
    Object.assign(model, {
      ocrInstalled: ocrInstalled || (async () => ocrState === "installed"),
      downloadOcr: downloadOcr || (async () => { ocrState = "installed"; }),
      cancelOcrDownload: cancelOcrDownload || (() => {}),
      removeOcr: removeOcr || (async () => { ocrState = "not_downloaded"; }),
      unloadOcr: unloadOcr || (async () => { counts.ocrUnloads++; }),
      ocrImage: ocrImage || (async () => ({ image_key: "k1", engine: "apple-vision", text: "" })),
      redactImage: redactImage || (async () => ({ media_type: "image/png", data: "" })),
    });
  }

  return model;
}

export function createFakePrivacyWorker({
  ready = { ready: true, backend: "CPU" },
  onMessage,
  onKill,
  deferReady = true,
  exitOnKill = false,
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.killed = false;
  let buffer = "";

  const send = payload => {
    child.stdout.write(JSON.stringify(payload) + "\n");
  };
  child.sendJson = send;

  const dispatchLine = line => {
    if (!line || !onMessage) return;
    const msg = JSON.parse(line);
    const reply = onMessage(msg, { child, send });
    if (reply !== undefined) {
      setImmediate(() => send(reply));
    }
  };

  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      buffer += chunk.toString("utf8");
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        dispatchLine(line);
      }
      if (buffer.trim() && onMessage) {
        try {
          JSON.parse(buffer);
          const line = buffer.trim();
          buffer = "";
          dispatchLine(line);
        } catch {
          // Wait for remaining bytes of an incomplete JSONL frame.
        }
      }
      done();
    },
  });

  child.kill = signal => {
    child.killed = true;
    if (onKill) {
      onKill(child, signal);
    } else if (exitOnKill) {
      setImmediate(() => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      });
    }
  };

  if (ready) {
    const emitReady = () => {
      if (typeof ready === "function") {
        const payload = ready(child, send);
        if (payload) send(payload);
      } else {
        send(ready);
      }
    };
    if (deferReady) setImmediate(emitReady);
    else emitReady();
  }

  return child;
}

export function seedVerifiedPrivacyComponent(paths, {
  weights = Buffer.from("synthetic weights"),
  weightsName = "model",
  modelDir = paths.model,
  release = paths.release,
  runnerPath,
  runnerBytes = Buffer.from(`synthetic runner ${release}`),
  runnerMode = 0o700,
  abi = PRIVACY_COMPONENT_ABI,
  modelRevision = PRIVACY_MODEL_REVISION,
  supersededRelease,
  supersededBytes,
  writeWeights = true,
} = {}) {
  const weightsBuf = Buffer.isBuffer(weights) ? weights : Buffer.from(weights);
  const runnerBuf = Buffer.isBuffer(runnerBytes) ? runnerBytes : Buffer.from(runnerBytes);
  const weightsPath = path.join(modelDir, weightsName);
  if (writeWeights) {
    writeFileSized(weightsPath, weightsBuf);
  }
  const targetRunnerPath = runnerPath || path.join(paths.components, release, paths.name);
  const receiptPath = targetRunnerPath + ".json";
  writeFileSized(targetRunnerPath, runnerBuf, { mode: runnerMode });
  const receipt = {
    release,
    sha256: sha256(runnerBuf),
    ...(abi !== null ? { abi } : {}),
    ...(modelRevision !== null ? { model_revision: modelRevision } : {}),
  };
  writeFileSized(receiptPath, JSON.stringify(receipt));

  let supersededPath = null;
  if (supersededRelease) {
    supersededPath = path.join(paths.components, supersededRelease, paths.name);
    writeFileSized(supersededPath, supersededBytes ?? `old-${supersededRelease}`);
  }

  const modelFiles = [{ name: weightsName, bytes: weightsBuf.length, sha256: sha256(weightsBuf) }];
  return {
    paths,
    weights: weightsBuf,
    weightsPath,
    modelFiles,
    runnerBytes: runnerBuf,
    runnerPath: targetRunnerPath,
    receiptPath,
    supersededPath,
  };
}

export function createPrivacyFixture(t, {
  prefix = "ccdx-privacy-",
  initialSettings,
  modelOptions = {},
  privacyOptions = {},
} = {}) {
  const { home, env: baseEnv, cleanup } = makePrivacyTempHome(t, prefix, { autoCleanup: false });
  const env = { ...baseEnv, ...(privacyOptions.env || {}) };
  const options = { home, env };
  const file = userSettingsPath(options);
  if (initialSettings !== undefined) {
    writeFileSized(file, JSON.stringify(initialSettings));
  }
  const model = createFakePrivacyModel({ state: "not_downloaded", ...modelOptions });
  const privacy = createLocalPrivacy({ ...privacyOptions, home, env, model });
  t.after(() => {
    privacy.close();
    cleanup();
  });
  return { privacy, model, file, options };
}

export async function enableLocalPrivacy(privacy, { mode, images = false, ocrEngine, maxTicks = 40, intervalMs = 5 } = {}) {
  await privacy.action({ action: "enable", ...(mode ? { mode } : {}), revision: privacy.snapshot().revision });
  await waitPendingDone(privacy, { maxTicks, intervalMs });
  if (images) {
    await privacy.action({ action: "images", images: true, revision: privacy.snapshot().revision });
  }
  if (ocrEngine) {
    await privacy.action({ action: "ocr_engine", ocr_engine: ocrEngine, revision: privacy.snapshot().revision });
  }
}

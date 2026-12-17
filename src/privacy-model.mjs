import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createNpmReleaseFetch, releaseBytes, releaseChecksum, RELEASE_BASE, stableVersion } from "./release-install.mjs";
import { boundedDiagnosticText } from "./diagnostic-text.mjs";
import { acquireSharedPrivacyLease, clearCompiledPrivacyCaches, hasForeignActivePrivacyLease, withExclusivePrivacyDirectories } from "./privacy-cache-maintenance.mjs";
import { inspectPrivacyCompiledCache, prunePrivacyCompiledCache } from "./privacy-e5rt-cache.mjs";

export const PRIVACY_MODEL_REVISION = "7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4";
export const PRIVACY_COMPONENT_RELEASE = "1.7.4";
export const PRIVACY_LEGACY_INTEL_MAC_RELEASE = "1.3.13";
export const PRIVACY_COMPONENT_ABI = 1;
export const PRIVACY_IMAGE_MASKING_TARGETS = Object.freeze(["darwin-arm64", "win32-arm64", "win32-x64"]);
export const PRIVACY_PPOCR_TARGETS = Object.freeze(["win32-arm64", "win32-x64"]);
export function privacyImageMaskingSupported({ platform = process.platform, arch = process.arch } = {}) {
  return PRIVACY_IMAGE_MASKING_TARGETS.includes(`${platform}-${arch}`);
}
export function privacyPpocrSupported({ platform = process.platform, arch = process.arch } = {}) {
  return PRIVACY_PPOCR_TARGETS.includes(`${platform}-${arch}`);
}
export const PRIVACY_MODEL_FILES = Object.freeze([
  { name: "model_int8.onnx", bytes: 330781, sha256: "0a070d3113615e33ba3b84d6bd486f663a377c04c4b056e7381732179f51832a" },
  { name: "model_int8.onnx_data", bytes: 37124608, sha256: "0ba34216ceead01e0ae2dfd8e46d52b67e7aee80b04f722d9b758613a91c0067" },
  { name: "tokenizer.json", bytes: 1502881, sha256: "0cf3b235ef125658015a6c8026a5fe6f28088bf825101a990ec18a10200feef4" },
]);
export const PRIVACY_OCR_MODEL_REVISION = "pp-ocrv6-small-202604";
export const PRIVACY_OCR_MODEL_FILES = Object.freeze([
  {
    name: "det.onnx",
    url: "https://huggingface.co/PaddlePaddle/PP-OCRv6_small_det_onnx/resolve/28fe5895c24fd108c19eb3e8479f4ab385fbfc62/inference.onnx",
    bytes: 9880512,
    sha256: "d73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e",
  },
  {
    name: "rec.onnx",
    url: "https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/b8f84f0b80c529de40b4fbb3544b84fa7233a513/inference.onnx",
    bytes: 21159378,
    sha256: "5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634",
  },
  {
    name: "rec.yml",
    url: "https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/b8f84f0b80c529de40b4fbb3544b84fa7233a513/inference.yml",
    bytes: 150579,
    sha256: "ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1",
  },
]);
const PRIVACY_DOWNLOAD_BYTES = PRIVACY_MODEL_FILES.reduce((n, file) => n + file.bytes, 0);
const PRIVACY_OCR_DOWNLOAD_BYTES = PRIVACY_OCR_MODEL_FILES.reduce((n, file) => n + file.bytes, 0);
export function privacyFailure(code, phase = "check", extra = {}) {
  const message = phase === "response" ? "Local privacy response restoration failed. The response was stopped; review Settings."
    : phase === "waiting" ? "Local privacy detection is still running. Nothing was sent; retry shortly to reuse its results."
    : phase === "held_back" ? "Local privacy detector is cooling down after recent failures. Nothing was sent; retry shortly or check Settings."
    : code === "busy" ? "Local privacy detection is busy. Nothing was sent; retry shortly."
    : code === "shared_cache_busy" ? "Another CCDX instance is using the local privacy cache. Close other instances and try again."
    : code === "engine_invalid" ? "The local privacy detector returned an invalid result. Nothing was sent; retry or check Settings."
    : code === "check_timeout" ? "The local privacy detector reached its processing deadline. Nothing was sent; check Settings."
    : code === "image_unread" ? "An inline image could not be checked by local OCR. Nothing was sent; check Settings or switch to Balanced mode."
    : code === "ocr_model_missing" ? "The optional high-accuracy OCR model is not downloaded. Download it in Settings or switch OCR engine to Auto."
    : code === "ocr_platform_unsupported" ? "Optional PP-OCRv6 is only available on Windows. macOS uses 0 MB Apple Vision natively."
    : code === "image_component_upgrade_required" ? "The installed local privacy component does not support image OCR yet. Update the component or disable image redaction."
    : code === "image_platform_unsupported" ? "Local image OCR redaction is not supported on this platform (Intel Mac uses the legacy text-only privacy component)."
    : "Local privacy check could not finish. Nothing was sent; review Settings.";
  const retryAfter = Number.isInteger(extra.retryAfter) && extra.retryAfter > 0
    ? extra.retryAfter
    : (phase === "waiting" || code === "busy" || code === "shared_cache_busy" ? 5 : undefined);
  return Object.assign(new Error(message), { code: `ccdx_privacy_${code}`, statusCode: 503, origin: "privacy",
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    jsonBody: { error: { type: "api_error", code: `ccdx_privacy_${code}`, message } } });
}
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
async function digestFile(filePath) {
  const hash = createHash("sha256");
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    await handle.close().catch(() => {});
  }
}
export function privacyPaths(options = {}) {
  const { home = os.homedir(), env = process.env, platform = process.platform, arch = process.arch } = options;
  const cacheBase = env.XDG_CACHE_HOME || (platform === "win32" ? env.LOCALAPPDATA || path.join(home, "AppData", "Local") : path.join(home, ".cache"));
  const legacyRoot = path.join(cacheBase, "codex-copilot-dx", "privacy");
  const root = path.join(cacheBase, "codex-copilot-dx", "privacy-v2");
  const target = `${platform}-${arch}`;
  const imageMaskingSupported = privacyImageMaskingSupported({ platform, arch });
  const ppocrSupported = privacyPpocrSupported({ platform, arch });
  const name = `ccdx-privacy-guard-${PRIVACY_COMPONENT_ABI}-${target}${platform === "win32" ? ".exe" : ""}`;
  const release = platform === "darwin" && arch === "x64" ? PRIVACY_LEGACY_INTEL_MAC_RELEASE : PRIVACY_COMPONENT_RELEASE;
  const components = path.join(root, "components"), component = path.join(components, release);
  const model = path.join(root, PRIVACY_MODEL_REVISION);
  const ocr = path.join(root, "ocr", PRIVACY_OCR_MODEL_REVISION);
  const legacyComponents = path.join(legacyRoot, "components");
  const legacyModel = path.join(legacyRoot, PRIVACY_MODEL_REVISION);
  const darwinHome = (options.env ? env.CFFIXED_USER_HOME : (options.home ? undefined : env.CFFIXED_USER_HOME)) || home;
  const coremlCache = platform === "darwin" ? path.join(model, "coreml") : null;
  const e5rtHome = platform === "darwin" ? path.join(root, "e5rt-home") : null;
  const e5rtCache = platform === "darwin" ? path.join(e5rtHome, "Library", "Caches", name, "com.apple.e5rt.e5bundlecache") : null;
  const legacyCoremlCache = platform === "darwin" ? path.join(legacyModel, "coreml") : null;
  const legacyE5rtCache = platform === "darwin" ? path.join(darwinHome, "Library", "Caches", name, "com.apple.e5rt.e5bundlecache") : null;
  return {
    root, components, target, release, imageMaskingSupported, ppocrSupported, model, ocr, coremlCache, e5rtHome, e5rtCache,
    legacyRoot, legacyComponents, legacyModel, legacyCoremlCache, legacyE5rtCache,
    name, runner: path.join(component, name), receipt: path.join(component, name + ".json"),
    legacyRunner: path.join(root, name), legacyReceipt: path.join(root, name + ".json"),
  };
}
async function downloader(env) {
  const names = [env.npm_execpath];
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    try { names.push(await fs.realpath(path.join(dir, process.platform === "win32" ? "npm.cmd" : "npm"))); } catch {}
  }
  names.push(path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), path.join(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"));
  for (let file of names.filter(Boolean)) {
    if (file.endsWith("npm.cmd")) file = path.join(path.dirname(file), "node_modules/npm/bin/npm-cli.js");
    try { await fs.access(file); } catch { continue; }
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [file, "config", "get", "--global", "https-proxy", "proxy", "noproxy", "cafile", "strict-ssl", "offline"], { env, encoding: "utf8", timeout: 5000, maxBuffer: 131072, windowsHide: true });
      return createNpmReleaseFetch(file, { env, exec: () => stdout });
    } catch { throw privacyFailure("download_unavailable"); }
  }
  throw privacyFailure("download_unavailable");
}
export function createPrivacyModel(options = {}) {
  const env = options.env || process.env, paths = privacyPaths(options), changed = options.changed || (() => {});
  const compiledCachePlatform = options.platform ?? process.platform;
  const compiledCacheArch = options.arch ?? process.arch;
  const onCacheMaintenance = typeof options.onCacheMaintenance === "function" ? options.onCacheMaintenance : null;
  const cacheMaintenanceIntervalMs = Number.isSafeInteger(options.cacheMaintenanceIntervalMs) && options.cacheMaintenanceIntervalMs >= 0
    ? options.cacheMaintenanceIntervalMs
    : 30 * 60 * 1000;
  const compiledCacheOptions = options.compiledCacheOptions || {};
  const modelFiles = options.modelFiles || PRIVACY_MODEL_FILES;
  const ocrModelFiles = options.ocrModelFiles || PRIVACY_OCR_MODEL_FILES;
  const ocrDownloadTotalBytes = ocrModelFiles.reduce((n, file) => n + file.bytes, 0);
  const now = options.now || Date.now;
  const retryBaseMs = Number.isSafeInteger(options.retryBaseMs) && options.retryBaseMs >= 0 ? options.retryBaseMs : 30_000;
  const retryMaxMs = Number.isSafeInteger(options.retryMaxMs) && options.retryMaxMs >= retryBaseMs ? options.retryMaxMs : Math.max(retryBaseMs, 600_000);
  const jobTimeoutMs = Number.isSafeInteger(options.jobTimeoutMs) && options.jobTimeoutMs > 0 ? options.jobTimeoutMs : 300_000;
  const imageJobTimeoutMs = Number.isSafeInteger(options.imageJobTimeoutMs) && options.imageJobTimeoutMs > 0 ? options.imageJobTimeoutMs : 60_000;
  const cancelGraceMs = Number.isSafeInteger(options.cancelGraceMs) && options.cancelGraceMs > 0 ? options.cancelGraceMs : 5_000;
  const snapshotCacheTtlMs = 2_000;
  let activeRunner = paths.runner, componentRelease = null, upgradeAttempted = false;
  let child, serial = 0, loadGeneration = 0, ready = null, rejectLoad, install = null, downloadAbort, ocrInstall = null, ocrDownloadAbort, line = "", stopped = false, closed = false;
  let externalStopCounter = 0, cacheMaintenanceTimer = null, cacheMaintenanceInFlight = null, aneSelfHealAttempted = false, aneSelfHealPending = false;
  let consecutiveFailures = 0, retryAt = 0, installProbeAt = -Infinity, ocrInstallProbeAt = -Infinity;
  let state = {
    state: "not_downloaded", downloaded_bytes: 0, download_bytes: PRIVACY_DOWNLOAD_BYTES,
    backend: null, device: null, device_error: null, error: null,
    image_masking: false, system_ocr: null, ocr_engines: [], ocr_model_loaded: false,
  };
  let ocrState = {
    state: "not_downloaded",
    downloaded_bytes: 0,
    download_bytes: ocrDownloadTotalBytes,
    revision: PRIVACY_OCR_MODEL_REVISION,
    error: null,
  };
  const jobs = new Map();
  const imageJobs = new Map();
  const liveChildren = new Set();
  const activeLeases = new Map();
  const lockTimeoutMs = Number.isSafeInteger(options.lockTimeoutMs) && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : undefined;
  const acquireModelLease = signal => acquireSharedPrivacyLease(paths, {
    signal,
    ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
    createBusyError: () => privacyFailure("shared_cache_busy"),
  });
  function registerLease(lease) {
    if (lease?.id) activeLeases.set(lease.id, lease);
  }
  function releaseLease(lease) {
    if (!lease) return;
    if (lease.id) activeLeases.delete(lease.id);
    lease.release();
  }
  const hasManagedCompiledCache = () => Boolean(paths.e5rtCache || paths.coremlCache);
  async function runCompiledCacheMaintenance({ allowExclusive = false, purgeMissingAnalytics = false } = {}) {
    if (closed || !hasManagedCompiledCache()) return null;
    try {
      const result = await prunePrivacyCompiledCache(paths, {
        ...compiledCacheOptions,
        platform: compiledCachePlatform,
        allowExclusive,
        purgeMissingAnalytics,
        ignoreLeaseIds: new Set(activeLeases.keys()),
      });
      if (result?.pruned) {
        try { onCacheMaintenance?.(result); } catch {}
        changed();
      }
      return result;
    } catch {
      return null;
    }
  }
  function startCacheMaintenanceTimer() {
    if (closed || !hasManagedCompiledCache() || cacheMaintenanceIntervalMs <= 0 || cacheMaintenanceTimer) return;
    cacheMaintenanceTimer = setInterval(() => {
      if (closed || stopped || cacheMaintenanceInFlight) return;
      cacheMaintenanceInFlight = runCompiledCacheMaintenance({ allowExclusive: false })
        .finally(() => { cacheMaintenanceInFlight = null; });
    }, cacheMaintenanceIntervalMs);
    cacheMaintenanceTimer.unref?.();
  }
  function stopCacheMaintenanceTimer() {
    if (!cacheMaintenanceTimer) return;
    clearInterval(cacheMaintenanceTimer);
    cacheMaintenanceTimer = null;
  }
  function terminateWorker(proc, { graceful = false, graceMs = 250 } = {}) {
    if (!proc) return;
    if (
      graceful
      && compiledCachePlatform === "darwin"
      && Number.isSafeInteger(proc.pid)
      && proc.pid > 0
      && proc.stdin
      && !proc.stdin.destroyed
    ) {
      let finished = false;
      const cleanup = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        proc.off?.("exit", cleanup);
        proc.off?.("close", cleanup);
        proc.off?.("error", cleanup);
      };
      const killTimer = setTimeout(() => {
        cleanup();
        try { proc.kill(); } catch {}
      }, graceMs);
      killTimer.unref?.();
      proc.once?.("exit", cleanup);
      proc.once?.("close", cleanup);
      proc.once?.("error", cleanup);
      try {
        proc.stdin.end();
        return;
      } catch {
        cleanup();
      }
    }
    try { proc.kill(); } catch {}
  }
  function trackChildExit(proc, lease = null) {
    if (!proc || typeof proc.once !== "function") {
      releaseLease(lease);
      return;
    }
    if ((proc.exitCode !== null && proc.exitCode !== undefined) || (proc.signalCode !== null && proc.signalCode !== undefined)) {
      releaseLease(lease);
      return;
    }
    const entry = { proc, lease, exited: null };
    entry.exited = new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        liveChildren.delete(entry);
        releaseLease(lease);
        if (!closed && !stopped && hasManagedCompiledCache()) {
          const allowExclusive = liveChildren.size === 0 && !child;
          void runCompiledCacheMaintenance({ allowExclusive });
        }
        resolve();
      };
      proc.once("exit", finish);
      proc.once("close", finish);
      proc.once("error", finish);
    });
    liveChildren.add(entry);
  }
  const set = next => { installProbeAt = -Infinity;state = { ...state, ...next };changed(); };
  const resetBackoff = () => { consecutiveFailures = 0;retryAt = 0; };
  const recordFailure = () => {
    if (stopped || retryBaseMs === 0) return;
    consecutiveFailures++;
    retryAt = now() + Math.min(retryMaxMs, retryBaseMs * (2 ** Math.min(10, consecutiveFailures - 1)));
  };
  const heldBackError = () => {
    if (!retryAt) return null;
    const remaining = retryAt - now();
    if (remaining <= 0) return null;
    return privacyFailure("engine_unavailable", "held_back", { retryAfter: Math.max(1, Math.ceil(remaining / 1000)) });
  };
  const compareVersions = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number);return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
  function candidates(current = false) {
    const result = [[paths.runner, paths.receipt, paths.release]];
    if (current) return result;
    try {
      const versions = fsSync.readdirSync(paths.components, { withFileTypes: true }).filter(entry => (entry.isDirectory() || entry.isSymbolicLink())
        && stableVersion(entry.name) === entry.name && compareVersions(entry.name, paths.release) < 0)
        .map(entry => entry.name).sort((a, b) => compareVersions(b, a)).slice(0, 16);
      for (const version of versions) { const runner = path.join(paths.components, version, paths.name);result.push([runner, runner + ".json", version]); }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    result.push([paths.legacyRunner, paths.legacyReceipt, "1.3.6"]);return result;
  }
  async function pruneSupersededComponents() {
    let entries;
    try { entries = await fs.readdir(paths.components, { withFileTypes: true }); }
    catch { return; }
    const older = entries
      .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && stableVersion(entry.name) === entry.name && compareVersions(entry.name, paths.release) < 0)
      .map(entry => entry.name)
      .sort((a, b) => compareVersions(b, a));
    const keep = new Set([paths.release]);
    if (componentRelease) keep.add(componentRelease);
    if (older.length) keep.add(older[0]);
    for (const version of older) {
      if (keep.has(version)) continue;
      await fs.rm(path.join(paths.components, version), { recursive: true, force: true }).catch(() => {});
    }
  }
  async function copyOrLinkRegularFile(src, dest, { mode, allowLink = true, requireExec = false } = {}) {
    const stat = await fs.lstat(src);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = `${dest}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const canLink = allowLink && (!requireExec || process.platform === "win32" || (stat.mode & 0o100) !== 0);
    try {
      let linked = false;
      if (canLink) {
        try {
          await fs.link(src, tmp);
          linked = true;
        } catch {}
      }
      if (!linked) {
        await fs.copyFile(src, tmp, fsSync.constants.COPYFILE_EXCL);
        if (mode !== undefined) await fs.chmod(tmp, mode).catch(() => {});
      }
      await fs.rename(tmp, dest);
      return true;
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
  async function verifyRunnerFiles(runner, receiptFile, release) {
    const runnerStat = await fs.lstat(runner);
    if (runnerStat.isSymbolicLink() || !runnerStat.isFile() || runnerStat.size <= 0 || runnerStat.size > 16 * 1024 * 1024) return false;
    const receiptStat = await fs.lstat(receiptFile);
    if (receiptStat.isSymbolicLink() || !receiptStat.isFile() || receiptStat.size <= 0 || receiptStat.size > 65536) return false;
    const receipt = JSON.parse(await fs.readFile(receiptFile, "utf8"));
    if (!/^[a-f0-9]{64}$/.test(receipt.sha256) || receipt.release !== release || await digestFile(runner) !== receipt.sha256) return false;
    const legacy = PRIVACY_COMPONENT_ABI === 1 && ["1.3.6", "1.3.9"].includes(release) && receipt.abi === undefined && receipt.model_revision === undefined;
    if (!legacy && (receipt.abi !== PRIVACY_COMPONENT_ABI || receipt.model_revision !== PRIVACY_MODEL_REVISION)) return false;
    return true;
  }
  function legacyInstallCandidates() {
    if (!paths.legacyRoot || path.resolve(paths.legacyRoot) === path.resolve(paths.root)) return [];
    const result = [
      [path.join(paths.legacyComponents, paths.release, paths.name), path.join(paths.legacyComponents, paths.release, paths.name + ".json"), paths.release, paths.runner, paths.receipt],
    ];
    try {
      const versions = fsSync.readdirSync(paths.legacyComponents, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink()
          && stableVersion(entry.name) === entry.name && compareVersions(entry.name, paths.release) < 0)
        .map(entry => entry.name)
        .sort((a, b) => compareVersions(b, a))
        .slice(0, 16);
      for (const version of versions) {
        const srcRunner = path.join(paths.legacyComponents, version, paths.name);
        const destRunner = path.join(paths.components, version, paths.name);
        result.push([srcRunner, srcRunner + ".json", version, destRunner, destRunner + ".json"]);
      }
    } catch {}
    const legacySrc = path.join(paths.legacyRoot, paths.name);
    result.push([legacySrc, legacySrc + ".json", "1.3.6", paths.legacyRunner, paths.legacyReceipt]);
    return result;
  }
  async function adoptLegacyInstallIfNeeded() {
    if (!paths.legacyRoot || path.resolve(paths.legacyRoot) === path.resolve(paths.root)) return false;
    try {
      const legacyStat = await fs.lstat(paths.legacyRoot);
      if (legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) return false;
    } catch {
      return false;
    }
    let adopted = false;
    for (const file of modelFiles) {
      const dest = path.join(paths.model, file.name);
      try {
        if (await digestFile(dest) === file.sha256) continue;
      } catch {}
      const src = path.join(paths.legacyModel, file.name);
      try {
        const stat = await fs.lstat(src);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== file.bytes) continue;
        if (await digestFile(src) !== file.sha256) continue;
        if (await copyOrLinkRegularFile(src, dest, { mode: 0o600, allowLink: true })) adopted = true;
      } catch {}
    }
    for (const [srcRunner, srcReceipt, release, destRunner, destReceipt] of legacyInstallCandidates()) {
      try {
        if (await verifyRunnerFiles(destRunner, destReceipt, release)) break;
      } catch {}
      try {
        if (!await verifyRunnerFiles(srcRunner, srcReceipt, release)) continue;
        await copyOrLinkRegularFile(srcRunner, destRunner, { mode: 0o700, allowLink: true, requireExec: true });
        await copyOrLinkRegularFile(srcReceipt, destReceipt, { mode: 0o600, allowLink: false });
        adopted = true;
        break;
      } catch {}
    }
    if (adopted) installProbeAt = -Infinity;
    return adopted;
  }
  async function verifiedComponent(current = false) {
    try {
      for (const file of modelFiles) if (await digestFile(path.join(paths.model, file.name)) !== file.sha256) return false;
      for (const [runner, receiptFile, release] of candidates(current)) {
        try {
          if (!await verifyRunnerFiles(runner, receiptFile, release)) continue;
          return { runner, release };
        } catch { /* Missing targets never hide a verified ABI-compatible legacy component. */ }
      }
      return false;
    } catch { return false; }
  }
  async function installed({ current = false } = {}) {
    installProbeAt = -Infinity;
    return Boolean(await verifiedComponent(current));
  }
  const setOcr = patch => {
    const next = { ...ocrState, ...patch };
    if (Object.keys(next).some(k => next[k] !== ocrState[k])) { ocrState = next;changed(); }
  };
  async function downloadVerifiedHfFile({ fetchImpl, url, target, bytes: expectedBytes, sha256: expectedSha256, signal, onChunk }) {
    try {
      const st = await fs.lstat(target);
      if (st.isFile() && st.size === expectedBytes && await digestFile(target) === expectedSha256) {
        onChunk?.(expectedBytes);
        return;
      }
    } catch {}
    const response = await fetchImpl(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]), redirect: "follow" });
    const host = response.url && new URL(response.url);
    if (!response.ok || host && (host.protocol !== "https:" || !/^(?:huggingface\.co|[a-z0-9.-]+\.(?:huggingface\.co|hf\.co))$/.test(host.hostname))) {
      await response.body?.cancel?.().catch(() => {});
      throw privacyFailure("download_unavailable");
    }
    const temp = target + "." + randomUUID(), hash = createHash("sha256"), output = await fs.open(temp, "wx", 0o600);let total = 0;
    try {
      for await (const bytes of response.body || []) {
        if (signal.aborted) throw signal.reason;
        total += bytes.length;if (total > expectedBytes) throw privacyFailure("download_invalid");
        hash.update(bytes);await output.write(bytes);onChunk?.(bytes.length);
      }
      if (total !== expectedBytes || hash.digest("hex") !== expectedSha256) throw privacyFailure("download_invalid");
      await output.sync();await output.close();await fs.rename(temp, target);
    } finally { await output.close().catch(() => {});await fs.rm(temp, { force: true }); }
  }
  async function ocrInstalled() {
    ocrInstallProbeAt = -Infinity;
    try {
      for (const file of ocrModelFiles) {
        const target = path.join(paths.ocr, file.name);
        const st = await fs.lstat(target);
        if (!st.isFile() || st.size !== file.bytes) return false;
        if (await digestFile(target) !== file.sha256) return false;
      }
      return true;
    } catch { return false; }
  }
  async function downloadOcr() {
    if (!paths.ppocrSupported) throw privacyFailure("ocr_platform_unsupported");
    if (ocrInstall) return ocrInstall;
    ocrDownloadAbort = new AbortController();const signal = ocrDownloadAbort.signal;
    let lease;
    ocrInstall = (async () => {
      setOcr({ state: "downloading", error: null, downloaded_bytes: 0 });
      lease = await acquireModelLease(signal);
      registerLease(lease);
      if (signal.aborted) throw privacyFailure("cancelled");
      if (await ocrInstalled()) {
        setOcr({ state: "installed", error: null, downloaded_bytes: ocrDownloadTotalBytes });
        return;
      }
      const fetchImpl = options.fetchImpl || await downloader(env);
      await fs.mkdir(paths.ocr, { recursive: true, mode: 0o700 });
      for (const file of ocrModelFiles) {
        const target = path.join(paths.ocr, file.name);
        await downloadVerifiedHfFile({
          fetchImpl,
          url: file.url,
          target,
          bytes: file.bytes,
          sha256: file.sha256,
          signal,
          onChunk: n => setOcr({ downloaded_bytes: ocrState.downloaded_bytes + n }),
        });
      }
      if (signal.aborted) throw privacyFailure("cancelled");
      ocrInstallProbeAt = -Infinity;
      setOcr({ state: "installed", error: null, downloaded_bytes: ocrDownloadTotalBytes });
    })().catch(error => {
      if (signal.aborted) {
        setOcr({ state: "not_downloaded", error: null, downloaded_bytes: 0 });
        throw privacyFailure("cancelled");
      }
      setOcr({ state: "error", error: error.code?.startsWith("ccdx_privacy_") ? error.code : "ccdx_privacy_download_unavailable" });
      if (error.code === "ccdx_privacy_shared_cache_busy") throw error;
      throw privacyFailure("download_unavailable");
    }).finally(() => {
      if (lease) releaseLease(lease);
      ocrInstall = null;ocrDownloadAbort = null;
    });
    return ocrInstall;
  }
  function cancelOcrDownload() {
    ocrDownloadAbort?.abort();
  }
  async function removeOcr() {
    ocrDownloadAbort?.abort();
    if (ocrInstall) await ocrInstall.catch(() => {});
    if (imageJobs.size) throw privacyFailure("busy");
    if (child && state.state === "ready" && state.image_masking) {
      await unloadOcr().catch(() => {});
    }
    await withExclusivePrivacyDirectories(
      paths,
      async () => {
        await fs.rm(paths.ocr, { recursive: true, force: true });
      },
      {
        ignoreLeaseIds: new Set(activeLeases.keys()),
        ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
        createBusyError: () => privacyFailure("shared_cache_busy"),
      },
    );
    ocrInstallProbeAt = -Infinity;
    set({ ocr_model_loaded: false });
    setOcr({ state: "not_downloaded", downloaded_bytes: 0, error: null });
  }
  async function download({ background = false } = {}) {
    if (install) return install;
    upgradeAttempted = true;
    stopped = false;downloadAbort = new AbortController();const signal = downloadAbort.signal;
    const report = next => {
      if (!background) return set(next);
      if (next.state !== undefined) set({ component_update: next.state, component_update_error: next.error || null });
    };
    let lease;
    install = (async () => {
      report({ state: "downloading", error: null, downloaded_bytes: 0 });
      lease = await acquireModelLease(signal);
      registerLease(lease);
      if (signal.aborted || stopped) throw privacyFailure("cancelled");
      await adoptLegacyInstallIfNeeded();
      if (signal.aborted || stopped) throw privacyFailure("cancelled");
      if (await verifiedComponent(true)) {
        await pruneSupersededComponents();
        report({ state: background ? "staged" : "installed", error: null, downloaded_bytes: PRIVACY_DOWNLOAD_BYTES });
        return;
      }
      const fetchImpl = options.fetchImpl || await downloader(env);
      await fs.mkdir(paths.model, { recursive: true, mode: 0o700 });
      await fs.mkdir(path.dirname(paths.runner), { recursive: true, mode: 0o700 });
      const base = `${RELEASE_BASE}/v${paths.release}`;
      const sums = await releaseBytes(`${base}/SHA256SUMS`, { fetchImpl, maxBytes: 65536, signal });
      const expected = releaseChecksum(sums, paths.name);
      const runner = await releaseBytes(`${base}/${paths.name}`, { fetchImpl, maxBytes: 16 * 1024 * 1024, signal });
      if (digest(runner) !== expected) throw privacyFailure("download_invalid");
      const tempRunner = paths.runner + "." + randomUUID();
      try { await fs.writeFile(tempRunner, runner, { mode: 0o700, flag: "wx" });await fs.rename(tempRunner, paths.runner); }
      finally { await fs.rm(tempRunner, { force: true }); }
      await fs.writeFile(paths.receipt, JSON.stringify({ release: paths.release, abi: PRIVACY_COMPONENT_ABI,
        model_revision: PRIVACY_MODEL_REVISION, sha256: expected }) + "\n", { mode: 0o600 });
      for (const file of modelFiles) {
        const target = path.join(paths.model, file.name);
        await downloadVerifiedHfFile({
          fetchImpl,
          url: `https://huggingface.co/QuantumNous/astrlink-guard/resolve/${PRIVACY_MODEL_REVISION}/int8/${file.name}`,
          target,
          bytes: file.bytes,
          sha256: file.sha256,
          signal,
          onChunk: n => report({ downloaded_bytes: state.downloaded_bytes + n }),
        });
      }
      if (signal.aborted || stopped) throw privacyFailure("cancelled");
      await pruneSupersededComponents();
      report({ state: background ? "staged" : "installed", error: null });
    })().catch(async error => {
      if (signal.aborted || stopped) {
        report({ state: background ? null : "not_downloaded", error: null });
        throw privacyFailure("cancelled");
      }
      const errorCode = error.code?.startsWith("ccdx_privacy_") ? error.code : "ccdx_privacy_download_unavailable";
      if (!background && !child && await verifiedComponent(false)) {
        set({ state: "installed", error: null, component_update: "error", component_update_error: errorCode });
      } else {
        report({ state: "error", error: errorCode });
      }
      if (error.code === "ccdx_privacy_shared_cache_busy") throw error;
      throw privacyFailure("download_unavailable");
    }).finally(() => {
      if (lease) releaseLease(lease);
      install = null;downloadAbort = null;
    });
    return install;
  }
  function fail({ record = true } = {}) {
    stopCacheMaintenanceTimer();
    const failedUnexpectedly = !stopped && record;
    const current = child;
    loadGeneration++;
    rejectLoad?.(privacyFailure(stopped ? "cancelled" : "engine_unavailable"));
    child = null;ready = null;componentRelease = null;line = "";current?.kill();
    for (const job of jobs.values()) {
      clearTimeout(job.timer);
      clearTimeout(job.graceTimer);
      job.reject(privacyFailure("engine_unavailable"));
    }
    jobs.clear();
    for (const job of imageJobs.values()) {
      clearTimeout(job.timer);
      job.reject(privacyFailure("engine_unavailable"));
    }
    imageJobs.clear();
    if (failedUnexpectedly) recordFailure();
    set({
      state: stopped ? "installed" : "error", device_error: null,
      error: stopped ? null : "ccdx_privacy_engine_unavailable",
      window_cache_entries: null, window_cache_bytes: null,
      image_masking: false, system_ocr: null, ocr_engines: [], ocr_model_loaded: false,
    });
  }
  function load({ bypassBackoff = true } = {}) {
    if (child && state.state === "ready" && !install && !jobs.size && !imageJobs.size && componentRelease !== paths.release && state.component_update === "staged") stopWorker({ abortDownloads: false });
    stopped = false;
    if (bypassBackoff) resetBackoff();
    if (ready) return ready;
    if (!bypassBackoff) {
      const blocked = heldBackError();
      if (blocked) return Promise.reject(blocked);
    }
    const generation = ++loadGeneration;
    const pending = (async () => {
      const leaseAbort = new AbortController();
      const abortLease = error => {
        if (rejectLoad === abortLease) rejectLoad = undefined;
        leaseAbort.abort(error);
      };
      rejectLoad = abortLease;
      let lease = null;
      try {
        lease = await acquireModelLease(leaseAbort.signal);
      } finally {
        if (rejectLoad === abortLease) rejectLoad = undefined;
      }
      registerLease(lease);
      let leaseOwnedByChild = false;
      try {
        if (stopped || generation !== loadGeneration) throw privacyFailure("cancelled");
        let component = await verifiedComponent();
        if (stopped || generation !== loadGeneration) throw privacyFailure("cancelled");
        if (!component) {
          await adoptLegacyInstallIfNeeded();
          if (stopped || generation !== loadGeneration) throw privacyFailure("cancelled");
          component = await verifiedComponent();
          if (stopped || generation !== loadGeneration) throw privacyFailure("cancelled");
        }
        if (!component) {
          set({ state: "not_downloaded" });
          throw privacyFailure("not_downloaded");
        }
        if (paths.e5rtHome) {
          await fs.mkdir(path.join(paths.e5rtHome, "Library", "Caches"), { recursive: true, mode: 0o700 });
          if (stopped || generation !== loadGeneration) throw privacyFailure("cancelled");
        }
        if (hasManagedCompiledCache()) {
          await runCompiledCacheMaintenance({ allowExclusive: liveChildren.size === 0 });
          if (stopped || generation !== loadGeneration) throw privacyFailure("cancelled");
        }
        activeRunner = component.runner;componentRelease = component.release;
        set({ state: "loading", error: null, downloaded_bytes: PRIVACY_DOWNLOAD_BYTES,
          image_masking: false, system_ocr: null, ocr_engines: [], ocr_model_loaded: false,
          ...(componentRelease === paths.release ? { component_update: null, component_update_error: null } : {}) });
        return await new Promise((resolve, rejectPromise) => {
        let timer;
        const reject = error => {
          clearTimeout(timer);
          if (rejectLoad === reject) rejectLoad = undefined;
          rejectPromise(error);
        };
        if (stopped || generation !== loadGeneration) { reject(privacyFailure("cancelled"));return; }
        const workerEnv = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "TMP", "TEMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "GOMAXPROCS"].filter(key => typeof env[key] === "string").map(key => [key, env[key]]));
        if (paths.e5rtHome) {
          workerEnv.HOME = paths.e5rtHome;
          workerEnv.CFFIXED_USER_HOME = paths.e5rtHome;
        }
        let current;
        try { current = (options.spawnImpl || spawn)(activeRunner, [paths.model], { env: workerEnv, stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); }
        catch { if (generation === loadGeneration) fail();reject(privacyFailure("engine_unavailable"));return; }
        if (Number.isSafeInteger(current.pid) && current.pid > 0) lease.updateWorkerPid(current.pid);
        leaseOwnedByChild = true;
        trackChildExit(current, lease);
        if (stopped || generation !== loadGeneration) { current.kill();reject(privacyFailure("cancelled"));return; }
        child = current;
        rejectLoad = reject;
        timer = setTimeout(() => {
          reject(privacyFailure("load_timeout"));
          if (current === child) fail();
        }, 60000);
        current.stdout.on("data", bytes => {
          if (current !== child || generation !== loadGeneration) return;
          line += bytes.toString("utf8");if (Buffer.byteLength(line) > 32 * 1024 * 1024) { fail();return; }
          let end;
          while ((end = line.indexOf("\n")) >= 0) {
            const part = line.slice(0, end);line = line.slice(end + 1);
            try {
              const value = JSON.parse(part);
              if (value.ready === true) {
                clearTimeout(timer);if (rejectLoad === reject) rejectLoad = undefined;resetBackoff();
                const deviceError = typeof value.device_error === "string"
                  ? boundedDiagnosticText(value.device_error.split(paths.root).join("[privacy cache]"), { maxChars: 240, fallback: "" }) || null
                  : null;
                set({
                  state: "ready",
                  backend: value.backend === "CoreML" ? "CoreML" : "CPU",
                  device: ["CPU", "GPU", "Neural Engine"].includes(value.device) ? value.device : null,
                  device_error: deviceError,
                  window_cache: value.window_cache === true,
                  window_plan: value.window_plan === true,
                  cancel_between_windows: value.cancel_between_windows === true,
                  cpu_short_batch: value.cpu_short_batch === true,
                  window_cache_entries: Number.isSafeInteger(value.window_cache_entries) ? value.window_cache_entries : null,
                  window_cache_bytes: Number.isSafeInteger(value.window_cache_bytes) ? value.window_cache_bytes : null,
                  image_masking: value.image_masking === true,
                  system_ocr: typeof value.system_ocr === "string" && value.system_ocr ? value.system_ocr : null,
                  ocr_engines: Array.isArray(value.ocr_engines) ? value.ocr_engines.filter(e => typeof e === "string") : [],
                  ocr_model_loaded: value.ocr_model_loaded === true,
                });
                startCacheMaintenanceTimer();
                resolve();
                if (componentRelease === paths.release) { void pruneSupersededComponents().catch(() => {}); } else if (!upgradeAttempted) { upgradeAttempted = true;void download({ background: true }).catch(() => {}); }
                if (
                  compiledCachePlatform === "darwin"
                  && compiledCacheArch === "arm64"
                  && value.backend === "CoreML"
                  && !["CPU", "GPU", "Neural Engine"].includes(value.device)
                  && !aneSelfHealAttempted
                  && !aneSelfHealPending
                  && hasManagedCompiledCache()
                ) {
                  const ownLeases = new Set(activeLeases.keys());
                  const report = inspectPrivacyCompiledCache(paths, {
                    ...compiledCacheOptions,
                    platform: compiledCachePlatform,
                    ignoreLeaseIds: ownLeases,
                  });
                  if (report.missingAnalytics && !hasForeignActivePrivacyLease(paths, { ignoreLeaseIds: ownLeases })) {
                    aneSelfHealAttempted = true;
                    aneSelfHealPending = true;
                    const stopSnapshot = externalStopCounter;
                    void (async () => {
                      try {
                        if (closed || stopped || externalStopCounter !== stopSnapshot || jobs.size || imageJobs.size) return;
                        const drain = await stopAndWaitInternal({ timeoutMs: 4000, countExternalStop: false });
                        if (closed || externalStopCounter !== stopSnapshot || !drain.drained) return;
                        const pruned = await runCompiledCacheMaintenance({ allowExclusive: true, purgeMissingAnalytics: true });
                        if (!closed && externalStopCounter === stopSnapshot && pruned?.removedMissingAnalytics > 0) {
                          await load({ bypassBackoff: true }).catch(() => {});
                        }
                      } finally {
                        aneSelfHealPending = false;
                      }
                    })();
                  }
                }
              }
              else if (jobs.has(value.id)) {
                const job = jobs.get(value.id);
                if (value.phase === "plan") {
                  if (!state.window_plan || !Number.isSafeInteger(value.text_index) || value.text_index < 0 || value.text_index >= job.texts
                    || !Number.isSafeInteger(value.pending_windows) || value.pending_windows < 0 || !Number.isSafeInteger(value.total_windows)
                    || value.total_windows < value.pending_windows) throw privacyFailure("engine_invalid");
                  try { job.onPlan?.({ text_index: value.text_index, pending_windows: value.pending_windows, total_windows: value.total_windows }); } catch { /* Planning observations do not own native completion. */ }
                  continue;
                }
                jobs.delete(value.id);clearTimeout(job.timer);clearTimeout(job.graceTimer);
                if (value.window_work && typeof value.window_work === "object") {
                  const work = Object.fromEntries(["evaluated", "hits", "shared", "total", "cpu_batch_groups", "cpu_batch_windows"].filter(key => Number.isSafeInteger(value.window_work[key]) && value.window_work[key] >= 0).map(key => [key, value.window_work[key]]));
                  set({ last_window_work: work, window_cache_entries: Number.isSafeInteger(value.window_cache_entries) ? value.window_cache_entries : null,
                    window_cache_bytes: Number.isSafeInteger(value.window_cache_bytes) ? value.window_cache_bytes : null });
                  job.onWindowWork?.(work);
                }
                if (value.error || value.complete === false) job.reject(privacyFailure(value.error === "cancelled" ? "cancelled" : "engine_invalid"));
                else job.resolve(value.found);
                changed();if (stopped && !jobs.size && !imageJobs.size) stop();
              }
              else if (imageJobs.has(value.id)) {
                const job = imageJobs.get(value.id);
                imageJobs.delete(value.id);clearTimeout(job.timer);
                if (typeof value.ocr_model_loaded === "boolean") set({ ocr_model_loaded: value.ocr_model_loaded });
                job.resolve(value);
                changed();if (stopped && !jobs.size && !imageJobs.size) stop();
              }
            } catch { clearTimeout(timer);reject(privacyFailure("engine_invalid"));if (current === child) fail();return; }
          }
        });
        const ended = () => { clearTimeout(timer);reject(privacyFailure(stopped || generation !== loadGeneration ? "cancelled" : "engine_unavailable"));if (current === child) fail(); };
        current.on("error", ended);current.on("exit", ended);current.stdin.on("error", ended);
        });
      } finally {
        if (!leaseOwnedByChild) releaseLease(lease);
      }
    })().catch(error => { if (ready === pending) ready = null;throw error; });
    ready = pending;
    return pending;
  }
  async function find(texts, { signal, isNeeded, onSubmitted, workSignal, cacheWindows, onWindowWork, onPlan } = {}) {
    if (signal?.aborted) throw signal.reason;await load({ bypassBackoff: false });if (signal?.aborted) throw signal.reason;
    if (isNeeded && !isNeeded()) throw privacyFailure("cancelled");
    if (stopped || !child || !child.stdin || child.stdin.destroyed) throw privacyFailure("engine_unavailable");
    if (jobs.size >= 8) throw privacyFailure("busy");
    const id = ++serial, input = JSON.stringify({ id, texts, ...(cacheWindows === false ? { cache_windows: false } : {}),
      ...(state.window_plan && onPlan ? { plan_windows: true } : {}) }) + "\n";
    const bytes = Buffer.byteLength(input);
    if (bytes > 8 * 1024 * 1024) throw privacyFailure("request_too_large");
    let pendingBytes = bytes;
    for (const job of jobs.values()) pendingBytes += job.bytes;
    if (pendingBytes > 16 * 1024 * 1024) throw privacyFailure("busy");
    return new Promise((resolve, reject) => {
      const target = child, jobComponentRelease = componentRelease;
      if (stopped || !target || !target.stdin || target.stdin.destroyed) { reject(privacyFailure("engine_unavailable"));return; }
      let settled = false;
      const settle = fn => value => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", cancelled);
        workSignal?.removeEventListener("abort", cancelWork);
        fn(value);
      };
      const finishResolve = settle(resolve), finishReject = settle(reject);
      // The helper may still be executing after a waiter leaves. Keep its slot
      // and byte budget until its actual reply or deadline, never admit an
      // unbounded queue by reporting cancelled native work as already idle.
      const cancelled = () => { if (jobs.has(id)) { jobs.get(id).cancelled = true;finishReject(signal?.reason || privacyFailure("cancelled"));changed(); } };
      const cancelWork = () => {
        const job = jobs.get(id);
        if (!job || !state.cancel_between_windows || job.cancelRequested || !target.stdin || target.stdin.destroyed) return;
        job.cancelRequested = true;changed();
        try { target.stdin.write(JSON.stringify({ cancel_id: id }) + "\n", error => { if (error && target === child) fail(); }); }
        catch { if (target === child) fail(); }
      };
      const timer = setTimeout(() => {
        const job = jobs.get(id);
        if (!job) return;
        job.cancelled = true;
        finishReject(privacyFailure("check_timeout"));
        if (state.cancel_between_windows && target === child && target.stdin && !target.stdin.destroyed) {
          cancelWork();
          job.graceTimer = setTimeout(() => { if (jobs.has(id) && target === child) fail(); }, cancelGraceMs);
          job.graceTimer.unref?.();
        } else if (target === child) {
          fail();
        }
      }, jobTimeoutMs);
      timer.unref?.();
      jobs.set(id, { resolve: finishResolve, reject: finishReject, timer, graceTimer: null, bytes, texts: texts.length, onWindowWork, onPlan });signal?.addEventListener("abort", cancelled, { once: true });changed();
      try { onSubmitted?.({ componentRelease: jobComponentRelease }); } catch { /* Submission diagnostics do not own the native job. */ }
      try { target.stdin.write(input, error => { if (error && target === child) fail(); }); }
      catch {
        clearTimeout(timer);
        jobs.delete(id);
        signal?.removeEventListener("abort", cancelled);
        workSignal?.removeEventListener("abort", cancelWork);
        changed();
        fail();
        finishReject(privacyFailure("engine_unavailable"));
        return;
      }
      workSignal?.addEventListener("abort", cancelWork, { once: true });if (workSignal?.aborted) cancelWork();
    });
  }
  async function sendImageOp(payload, { signal, timeoutMs = imageJobTimeoutMs } = {}) {
    if (signal?.aborted) throw signal.reason;
    await load({ bypassBackoff: false });
    if (signal?.aborted) throw signal.reason;
    if (stopped || !child || !child.stdin || child.stdin.destroyed) throw privacyFailure("engine_unavailable");
    if (!state.image_masking) {
      return paths.imageMaskingSupported
        ? { unread: true, reason: "component_upgrade_required", error: "Installed local privacy component does not support image OCR" }
        : { unread: true, reason: "platform_unsupported", error: "Local image OCR is not supported on this platform" };
    }
    if (imageJobs.size >= 4) throw privacyFailure("busy");
    const id = ++serial;
    const input = JSON.stringify({ id, ...payload }) + "\n";
    const bytes = Buffer.byteLength(input);
    if (bytes > 24 * 1024 * 1024) {
      return { unread: true, reason: "too_large", error: "Image payload exceeds maximum IPC limit" };
    }
    let pendingBytes = bytes;
    for (const job of imageJobs.values()) pendingBytes += job.bytes;
    if (pendingBytes > 48 * 1024 * 1024) throw privacyFailure("busy");
    return new Promise((resolve, reject) => {
      const target = child;
      if (stopped || !target || !target.stdin || target.stdin.destroyed) { reject(privacyFailure("engine_unavailable"));return; }
      let settled = false;
      const settle = fn => value => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", cancelled);
        fn(value);
      };
      const finishResolve = settle(resolve), finishReject = settle(reject);
      const cancelled = () => {
        if (imageJobs.has(id)) {
          imageJobs.get(id).cancelled = true;
          finishReject(signal?.reason || privacyFailure("cancelled"));
          changed();
        }
      };
      const timer = setTimeout(() => {
        const job = imageJobs.get(id);
        if (!job) return;
        job.cancelled = true;
        finishReject(privacyFailure("check_timeout"));
        if (target === child) fail();
      }, timeoutMs);
      timer.unref?.();
      imageJobs.set(id, { resolve: finishResolve, reject: finishReject, timer, bytes });
      signal?.addEventListener("abort", cancelled, { once: true });
      changed();
      try { target.stdin.write(input, error => { if (error && target === child) fail(); }); }
      catch {
        clearTimeout(timer);
        imageJobs.delete(id);
        signal?.removeEventListener("abort", cancelled);
        changed();
        fail();
        finishReject(privacyFailure("engine_unavailable"));
      }
    });
  }
  async function ocrImage({ data, engine = "auto", signal, timeoutMs } = {}) {
    return sendImageOp({ op: "ocr_image", engine, ocr_dir: paths.ocr, data }, { signal, timeoutMs });
  }
  async function redactImage({ imageKey, engine, data, spans, signal, timeoutMs } = {}) {
    return sendImageOp({
      op: "redact_image",
      image_key: imageKey,
      engine,
      ...(data ? { data } : {}),
      spans,
    }, { signal, timeoutMs });
  }
  async function unloadOcr() {
    if (!child || state.state !== "ready" || !state.image_masking) return;
    await sendImageOp({ op: "ocr_unload" }, { timeoutMs: 5000 }).catch(() => {});
  }
  function stopWorker({ abortDownloads = true, graceful = false } = {}) {
    stopped = true;
    stopCacheMaintenanceTimer();
    if (abortDownloads) { downloadAbort?.abort();ocrDownloadAbort?.abort(); }
    resetBackoff();
    if (!jobs.size && !imageJobs.size) {
      loadGeneration++;
      rejectLoad?.(privacyFailure("cancelled"));
      const current = child;
      const wasReady = state.state === "ready";
      child = null;ready = null;componentRelease = null;line = "";
      terminateWorker(current, { graceful: graceful && wasReady });
      set({
        state: "installed", device_error: null, error: null,
        window_cache_entries: null, window_cache_bytes: null,
        image_masking: false, system_ocr: null, ocr_engines: [], ocr_model_loaded: false,
      });
    }
  }
  function stop() {
    externalStopCounter++;
    stopWorker({ abortDownloads: true });
  }
  async function stopAndWaitInternal({ timeoutMs = 6000, countExternalStop = true } = {}) {
    if (countExternalStop) externalStopCounter++;
    const pendingLoad = ready, pendingInstall = install, pendingOcrInstall = ocrInstall;
    stopWorker({ abortDownloads: true, graceful: true });
    if (jobs.size || imageJobs.size) throw privacyFailure("busy");
    const waiters = [...liveChildren].map(item => item.exited);
    if (pendingLoad) waiters.push(pendingLoad.catch(() => {}));
    if (pendingInstall) waiters.push(pendingInstall.catch(() => {}));
    if (pendingOcrInstall) waiters.push(pendingOcrInstall.catch(() => {}));
    if (!waiters.length) return { drained: liveChildren.size === 0 && activeLeases.size === 0 };
    let timer;
    let timedOut = false;
    try {
      await Promise.race([
        Promise.all(waiters),
        new Promise(resolve => {
          timer = setTimeout(() => { timedOut = true;resolve(); }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return { drained: !timedOut && liveChildren.size === 0 && activeLeases.size === 0 };
  }
  async function stopAndWait(options = {}) {
    return stopAndWaitInternal({ ...options, countExternalStop: true });
  }
  function snapshot() {
    const currentNow = now();
    if (!child && !install && ["installed", "not_downloaded"].includes(state.state)) {
      if (currentNow - installProbeAt >= snapshotCacheTtlMs) {
        installProbeAt = currentNow;
        try {
          const runner = candidates().find(([file]) => fsSync.existsSync(file))?.[0];
          const stat = fsSync.lstatSync(runner || paths.runner);
          const cached = stat.isFile() && stat.size > 0 && stat.size <= 16 * 1024 * 1024 && modelFiles.every(file => fsSync.lstatSync(path.join(paths.model, file.name)).size === file.bytes);
          state = { ...state, state: cached ? "installed" : "not_downloaded" };
        } catch { state = { ...state, state: "not_downloaded" }; }
      }
    }
    if (!ocrInstall && ["installed", "not_downloaded"].includes(ocrState.state)) {
      if (currentNow - ocrInstallProbeAt >= snapshotCacheTtlMs) {
        ocrInstallProbeAt = currentNow;
        try {
          const cached = ocrModelFiles.every(file => {
            const st = fsSync.lstatSync(path.join(paths.ocr, file.name));
            return st.isFile() && st.size === file.bytes;
          });
          ocrState = { ...ocrState, state: cached ? "installed" : "not_downloaded", downloaded_bytes: cached ? ocrDownloadTotalBytes : 0 };
        } catch {
          ocrState = { ...ocrState, state: "not_downloaded", downloaded_bytes: 0 };
        }
      }
    }
    return {
      ...state,
      image_masking_supported: paths.imageMaskingSupported,
      ppocr_supported: paths.ppocrSupported && (state.state !== "ready" || !state.image_masking || state.ocr_engines.includes("ppocr")),
      ocr_model: { ...ocrState },
      component_release: componentRelease,
      target_component_release: paths.release,
      pending_checks: jobs.size + imageJobs.size,
      cancelled_checks: [...jobs.values(), ...imageJobs.values()].filter(job => job.cancelled || job.cancelRequested).length,
      consecutive_failures: consecutiveFailures,
      retry_after_ms: retryAt > currentNow ? retryAt - currentNow : 0,
    };
  }
  const cacheState = () => ({ state: state.state, component_release: componentRelease, component_update: state.component_update,
    target_component_release: paths.release, pending_checks: jobs.size + imageJobs.size });
  return { paths, snapshot, cacheState, installed, download, load, find, stop, stopAndWait,
    ocrInstalled, downloadOcr, cancelOcrDownload, removeOcr, ocrImage, redactImage, unloadOcr,
    activeLeaseIds: () => new Set(activeLeases.keys()),
    async remove() {
      if (hasForeignActivePrivacyLease(paths, { ignoreLeaseIds: activeLeases.keys() })) {
        throw privacyFailure("shared_cache_busy");
      }
      const stopResult = await stopAndWait();
      if (jobs.size || imageJobs.size || !stopResult.drained) throw privacyFailure("busy");
      await withExclusivePrivacyDirectories(
        paths,
        async () => {
          await fs.rm(paths.root, { recursive: true, force: true });
          await clearCompiledPrivacyCaches(paths);
        },
        {
          ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
          createBusyError: () => privacyFailure("shared_cache_busy"),
        },
      );
      ocrInstallProbeAt = -Infinity;
      set({
        state: "not_downloaded", downloaded_bytes: 0,
        window_cache_entries: null, window_cache_bytes: null,
        image_masking: false, system_ocr: null, ocr_engines: [], ocr_model_loaded: false,
        component_update: null, component_update_error: null,
      });
      setOcr({ state: "not_downloaded", downloaded_bytes: 0, error: null });
    },
    close() {
      closed = true;stopped = true;externalStopCounter++;stopCacheMaintenanceTimer();downloadAbort?.abort();ocrDownloadAbort?.abort();resetBackoff();fail({ record: false });
      for (const entry of [...liveChildren]) {
        if (!(Number.isSafeInteger(entry.proc?.pid) && entry.proc.pid > 0)) {
          liveChildren.delete(entry);
          releaseLease(entry.lease);
        }
      }
    },
    busy: () => Boolean(install || ocrInstall || jobs.size || imageJobs.size || state.state === "loading") };
}

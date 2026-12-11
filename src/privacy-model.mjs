import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createNpmReleaseFetch, releaseBytes, releaseChecksum, RELEASE_BASE, stableVersion } from "./release-install.mjs";
import { privacyE5rtCachePaths, prunePrivacyE5rtCache } from "./privacy-e5rt-cache.mjs";

export const PRIVACY_MODEL_REVISION = "7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4";
export const PRIVACY_COMPONENT_RELEASE = "1.6.8";
export const PRIVACY_COMPONENT_ABI = 1;
export const PRIVACY_MODEL_FILES = Object.freeze([
  { name: "model_int8.onnx", bytes: 330781, sha256: "0a070d3113615e33ba3b84d6bd486f663a377c04c4b056e7381732179f51832a" },
  { name: "model_int8.onnx_data", bytes: 37124608, sha256: "0ba34216ceead01e0ae2dfd8e46d52b67e7aee80b04f722d9b758613a91c0067" },
  { name: "tokenizer.json", bytes: 1502881, sha256: "0cf3b235ef125658015a6c8026a5fe6f28088bf825101a990ec18a10200feef4" },
]);
const PRIVACY_DOWNLOAD_BYTES = PRIVACY_MODEL_FILES.reduce((n, file) => n + file.bytes, 0);
export function privacyFailure(code, phase = "check", extra = {}) {
  const message = phase === "response" ? "Local privacy response restoration failed. The response was stopped; review Settings."
    : phase === "waiting" ? "Local privacy detection is still running. Nothing was sent; retry shortly to reuse its results."
    : phase === "held_back" ? "Local privacy detector is cooling down after recent failures. Nothing was sent; retry shortly or check Settings."
    : code === "busy" ? "Local privacy detection is busy. Nothing was sent; retry shortly."
    : code === "engine_invalid" ? "The local privacy detector returned an invalid result. Nothing was sent; retry or check Settings."
    : code === "check_timeout" ? "The local privacy detector reached its processing deadline. Nothing was sent; check Settings."
    : "Local privacy check could not finish. Nothing was sent; review Settings.";
  const retryAfter = Number.isInteger(extra.retryAfter) && extra.retryAfter > 0
    ? extra.retryAfter
    : (phase === "waiting" || code === "busy" ? 5 : undefined);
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
export function privacyPaths({ home = os.homedir(), env = process.env, platform = process.platform, arch = process.arch } = {}) {
  const root = path.join(env.XDG_CACHE_HOME || (platform === "win32" ? env.LOCALAPPDATA || path.join(home, "AppData", "Local") : path.join(home, ".cache")), "codex-copilot-dx", "privacy");
  const name = `ccdx-privacy-guard-${PRIVACY_COMPONENT_ABI}-${platform}-${arch}${platform === "win32" ? ".exe" : ""}`;
  const release = platform === "darwin" && arch === "x64" ? "1.3.13" : PRIVACY_COMPONENT_RELEASE;
  const components = path.join(root, "components"), component = path.join(components, release);
  const e5Cache = privacyE5rtCachePaths({ home, env, platform, arch, abi: PRIVACY_COMPONENT_ABI, componentName: name });
  return { root, components, release, model: path.join(root, PRIVACY_MODEL_REVISION), name, runner: path.join(component, name), receipt: path.join(component, name + ".json"), legacyRunner: path.join(root, name), legacyReceipt: path.join(root, name + ".json"), ...(e5Cache ? { e5CacheRoot: e5Cache.cacheRoot, e5Cache: e5Cache.e5Root } : {}) };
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
  const env = options.env || process.env, home = options.home || os.homedir();
  const platform = options.platform || process.platform, arch = options.arch || process.arch;
  const paths = privacyPaths(options), changed = options.changed || (() => {});
  const pruneE5rt = options.pruneE5rtCache || prunePrivacyE5rtCache;
  const aneSelfHeal = options.aneSelfHeal !== false;
  const shutdownGraceMs = Number.isSafeInteger(options.shutdownGraceMs) && options.shutdownGraceMs >= 0 ? options.shutdownGraceMs : 1_500;
  const modelFiles = options.modelFiles || PRIVACY_MODEL_FILES;
  const now = options.now || Date.now;
  const retryBaseMs = Number.isSafeInteger(options.retryBaseMs) && options.retryBaseMs >= 0 ? options.retryBaseMs : 30_000;
  const retryMaxMs = Number.isSafeInteger(options.retryMaxMs) && options.retryMaxMs >= retryBaseMs ? options.retryMaxMs : Math.max(retryBaseMs, 600_000);
  const jobTimeoutMs = Number.isSafeInteger(options.jobTimeoutMs) && options.jobTimeoutMs > 0 ? options.jobTimeoutMs : 300_000;
  const cancelGraceMs = Number.isSafeInteger(options.cancelGraceMs) && options.cancelGraceMs > 0 ? options.cancelGraceMs : 5_000;
  const snapshotCacheTtlMs = 2_000;
  let activeRunner = paths.runner, componentRelease = null, upgradeAttempted = false, aneSelfHealAttempted = false;
  let child, serial = 0, loadGeneration = 0, ready = null, rejectLoad, install = null, downloadAbort, line = "", stopped = false;
  let consecutiveFailures = 0, retryAt = 0, installProbeAt = -Infinity;
  let state = { state: "not_downloaded", downloaded_bytes: 0, download_bytes: PRIVACY_DOWNLOAD_BYTES, backend: null, device: null, error: null };
  const jobs = new Map();
  const terminateWorker = (proc, { graceful = false } = {}) => {
    if (!proc) return;
    if (graceful && shutdownGraceMs > 0 && Number.isInteger(proc.pid) && proc.stdin && !proc.stdin.destroyed) {
      let exited = false;
      const done = () => { exited = true;clearTimeout(killTimer); };
      proc.once?.("exit", done);
      const killTimer = setTimeout(() => { if (!exited) { try { proc.kill(); } catch {} } }, shutdownGraceMs);
      killTimer.unref?.();
      try { proc.stdin.end();return; } catch { clearTimeout(killTimer); }
    }
    try { proc.kill(); } catch {}
  };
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
  async function verifiedComponent(current = false) {
    try {
      for (const file of modelFiles) if (await digestFile(path.join(paths.model, file.name)) !== file.sha256) return false;
      for (const [runner, receiptFile, release] of candidates(current)) {
        try {
          const receipt = JSON.parse(await fs.readFile(receiptFile, "utf8"));
          if (!/^[a-f0-9]{64}$/.test(receipt.sha256) || receipt.release !== release || await digestFile(runner) !== receipt.sha256) continue;
          const legacy = PRIVACY_COMPONENT_ABI === 1 && ["1.3.6", "1.3.9"].includes(release) && receipt.abi === undefined && receipt.model_revision === undefined;
          if (!legacy && (receipt.abi !== PRIVACY_COMPONENT_ABI || receipt.model_revision !== PRIVACY_MODEL_REVISION)) continue;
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
  async function download({ background = false } = {}) {
    if (install) return install;
    stopped = false;downloadAbort = new AbortController();const signal = downloadAbort.signal;
    const report = next => {
      if (!background) return set(next);
      if (next.state !== undefined) set({ component_update: next.state, component_update_error: next.error || null });
    };
    install = (async () => {
      report({ state: "downloading", error: null, downloaded_bytes: 0 });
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
        try { if (await digestFile(target) === file.sha256) { report({ downloaded_bytes: state.downloaded_bytes + file.bytes });continue; } } catch {}
        const response = await fetchImpl(`https://huggingface.co/QuantumNous/astrlink-guard/resolve/${PRIVACY_MODEL_REVISION}/int8/${file.name}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]), redirect: "follow" });
        const host = response.url && new URL(response.url);
        if (!response.ok || host && (host.protocol !== "https:" || !/^(?:huggingface\.co|[a-z0-9.-]+\.(?:huggingface\.co|hf\.co))$/.test(host.hostname))) { await response.body?.cancel?.().catch(() => {});throw privacyFailure("download_unavailable"); }
        const temp = target + "." + randomUUID(), hash = createHash("sha256"), output = await fs.open(temp, "wx", 0o600);let total = 0;
        try {
          for await (const bytes of response.body || []) {
            if (signal.aborted) throw signal.reason;
            total += bytes.length;if (total > file.bytes) throw privacyFailure("download_invalid");
            hash.update(bytes);await output.write(bytes);report({ downloaded_bytes: state.downloaded_bytes + bytes.length });
          }
          if (total !== file.bytes || hash.digest("hex") !== file.sha256) throw privacyFailure("download_invalid");
          await output.sync();await output.close();await fs.rename(temp, target);
        } finally { await output.close().catch(() => {});await fs.rm(temp, { force: true }); }
      }
      if (signal.aborted || stopped) throw privacyFailure("cancelled");
      await pruneSupersededComponents();
      report({ state: background ? "staged" : "installed", error: null });
    })().catch(error => { if (signal.aborted || stopped) { report({ state: background ? null : "not_downloaded", error: null });throw privacyFailure("cancelled"); }report({ state: "error", error: error.code?.startsWith("ccdx_privacy_") ? error.code : "ccdx_privacy_download_unavailable" });throw privacyFailure("download_unavailable"); })
      .finally(() => { install = null;downloadAbort = null; });
    return install;
  }
  function fail({ record = true, graceful = false } = {}) {
    const failedUnexpectedly = !stopped && record;
    const current = child, wasReady = state.state === "ready";
    loadGeneration++;
    rejectLoad?.(privacyFailure(stopped ? "cancelled" : "engine_unavailable"));
    child = null;ready = null;line = "";terminateWorker(current, { graceful: graceful && wasReady });
    for (const job of jobs.values()) {
      clearTimeout(job.timer);
      clearTimeout(job.graceTimer);
      job.reject(privacyFailure("engine_unavailable"));
    }
    jobs.clear();
    if (failedUnexpectedly) recordFailure();
    set({ state: stopped ? "installed" : "error", error: stopped ? null : "ccdx_privacy_engine_unavailable" });
  }
  function load({ bypassBackoff = true } = {}) {
    if (child && state.state === "ready" && !install && !jobs.size && componentRelease !== paths.release && state.component_update === "staged") stop();
    stopped = false;
    if (bypassBackoff) resetBackoff();
    if (ready) return ready;
    if (!bypassBackoff) {
      const blocked = heldBackError();
      if (blocked) return Promise.reject(blocked);
    }
    const generation = ++loadGeneration;
    const e5Options = { home, env, platform, arch, abi: PRIVACY_COMPONENT_ABI, componentName: paths.name, privacyRoot: paths.root };
    const spawnWorker = allowSelfHeal => new Promise((resolve, rejectPromise) => {
      let timer, settled = false;
      const finishResolve = () => { if (settled) return;settled = true;clearTimeout(timer);if (rejectLoad === reject) rejectLoad = undefined;resolve(); };
      const reject = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (rejectLoad === reject) rejectLoad = undefined;
        rejectPromise(error);
      };
      if (stopped || generation !== loadGeneration) { reject(privacyFailure("cancelled"));return; }
      const workerEnv = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "TMP", "TEMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "GOMAXPROCS", "CFFIXED_USER_HOME"].filter(key => typeof env[key] === "string").map(key => [key, env[key]]));
      if (platform === "darwin" && typeof workerEnv.CFFIXED_USER_HOME !== "string" && options.home && path.resolve(options.home) !== path.resolve(os.homedir())) {
        workerEnv.CFFIXED_USER_HOME = options.home;
      }
      let current;
      try { current = (options.spawnImpl || spawn)(activeRunner, [paths.model], { env: workerEnv, stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); }
      catch { if (generation === loadGeneration) fail();reject(privacyFailure("engine_unavailable"));return; }
      if (stopped || generation !== loadGeneration) { terminateWorker(current);reject(privacyFailure("cancelled"));return; }
      child = current;
      rejectLoad = reject;
      timer = setTimeout(() => {
        reject(privacyFailure("load_timeout"));
        if (current === child) fail();
      }, 60000);
      const finalizeReady = (value, backend, device) => {
        resetBackoff();
        set({ state: "ready", backend, device, window_cache: value.window_cache === true, window_plan: value.window_plan === true, cancel_between_windows: value.cancel_between_windows === true, cpu_short_batch: value.cpu_short_batch === true, window_cache_entries: Number.isSafeInteger(value.window_cache_entries) ? value.window_cache_entries : null, window_cache_bytes: Number.isSafeInteger(value.window_cache_bytes) ? value.window_cache_bytes : null });
        finishResolve();
        if (componentRelease === paths.release) { void pruneSupersededComponents().catch(() => {}); }
        else if (!upgradeAttempted) { upgradeAttempted = true;void download({ background: true }).catch(() => {}); }
      };
      current.stdout.on("data", bytes => {
        if (current !== child || generation !== loadGeneration) return;
        line += bytes.toString("utf8");if (Buffer.byteLength(line) > 8 * 1024 * 1024) { fail();return; }
        let end;
        while ((end = line.indexOf("\n")) >= 0) {
          const part = line.slice(0, end);line = line.slice(end + 1);
          try {
            const value = JSON.parse(part);
            if (value.ready === true) {
              const backend = value.backend === "CoreML" ? "CoreML" : "CPU";
              const device = ["CPU", "GPU", "Neural Engine"].includes(value.device) ? value.device : null;
              if (allowSelfHeal && aneSelfHeal && !aneSelfHealAttempted && platform === "darwin" && arch === "arm64" && backend === "CoreML" && device === null) {
                aneSelfHealAttempted = true;
                void Promise.resolve(pruneE5rt({ ...e5Options, purgeMissingAnalytics: true })).then(result => {
                  if (current !== child || stopped || generation !== loadGeneration) return;
                  if (result && result.removedMissingAnalytics > 0) {
                    clearTimeout(timer);
                    child = null;line = "";
                    terminateWorker(current, { graceful: true });
                    spawnWorker(false).then(finishResolve, reject);
                  } else {
                    finalizeReady(value, backend, device);
                  }
                }, () => {
                  if (current === child && !stopped && generation === loadGeneration) finalizeReady(value, backend, device);
                });
              } else {
                finalizeReady(value, backend, device);
              }
            } else if (jobs.has(value.id)) {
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
              changed();if (stopped && !jobs.size) stop();
            }
          } catch { clearTimeout(timer);reject(privacyFailure("engine_invalid"));if (current === child) fail();return; }
        }
      });
      const ended = () => { if (current !== child) return;clearTimeout(timer);reject(privacyFailure(stopped || generation !== loadGeneration ? "cancelled" : "engine_unavailable"));if (current === child) fail(); };
      current.on("error", ended);current.on("exit", ended);current.stdin.on("error", ended);
    });
    const pending = (async () => {
      const component = await verifiedComponent();
      if (stopped || generation !== loadGeneration) throw privacyFailure("cancelled");
      if (!component) {
        set({ state: "not_downloaded" });
        throw privacyFailure("not_downloaded");
      }
      await Promise.resolve(pruneE5rt(e5Options)).catch(() => {});
      if (stopped || generation !== loadGeneration) throw privacyFailure("cancelled");
      activeRunner = component.runner;componentRelease = component.release;
      set({ state: "loading", error: null, downloaded_bytes: PRIVACY_DOWNLOAD_BYTES,
        ...(componentRelease === paths.release ? { component_update: null, component_update_error: null } : {}) });
      return spawnWorker(true);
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
      const target = child;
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
      try { onSubmitted?.(); } catch { /* Submission diagnostics do not own the native job. */ }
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
  function stop() {
    stopped = true;downloadAbort?.abort();resetBackoff();
    if (!jobs.size) {
      loadGeneration++;
      rejectLoad?.(privacyFailure("cancelled"));
      const current = child, wasReady = state.state === "ready";
      child = null;ready = null;line = "";terminateWorker(current, { graceful: wasReady });
      set({ state: "installed", error: null });
    }
  }
  function snapshot() {
    if (!child && !install && ["installed", "not_downloaded"].includes(state.state)) {
      const currentNow = now();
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
    return { ...state, component_release: componentRelease, target_component_release: paths.release,
      pending_checks: jobs.size, cancelled_checks: [...jobs.values()].filter(job => job.cancelled || job.cancelRequested).length,
      consecutive_failures: consecutiveFailures, retry_after_ms: retryAt > now() ? retryAt - now() : 0 };
  }
  return { paths, snapshot, installed, download, load, find, stop,
    async remove() { stop();await install?.catch(() => {});if (jobs.size) throw privacyFailure("busy");await fs.rm(paths.root, { recursive: true, force: true });await Promise.resolve(pruneE5rt({ home, env, platform, arch, abi: PRIVACY_COMPONENT_ABI, componentName: paths.name, purgeAll: true })).catch(() => {});set({ state: "not_downloaded", downloaded_bytes: 0 }); },
    close() { stopped = true;downloadAbort?.abort();resetBackoff();fail({ record: false, graceful: true }); }, busy: () => Boolean(install || jobs.size || state.state === "loading") };
}

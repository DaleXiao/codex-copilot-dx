import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { installedWindowsPredictionAppAsync, windowsPredictionProfile } from "./native-prediction-windows.mjs";
import {
  CODEX_BUNDLE_ID,
  computeBundleSealFingerprint,
  defaultCodexAppCandidates,
  isSafeBundleExecutableName,
  lookupLaunchServicesCodexApp,
  verifyMacCodexBundle,
} from "./codex-macos-app.mjs";

const execute = promisify(execFile);
const checks = new WeakMap();
const SEAL_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const stat = file => {
  const value = fs.statSync(file);
  if (!value.isFile()) throw new Error("App identity is not a regular file");
  return { size: value.size, mtimeMs: value.mtimeMs, ...(Number.isSafeInteger(value.ino) ? { ino: value.ino } : {}) };
};
const matches = (file, size, mtimeMs, ino) => {
  const value = stat(file);
  return value.size === size && value.mtimeMs === mtimeMs && (ino === undefined || value.ino === ino);
};
function isMacPredictionIdentity(app, platform) {
  if (platform === "darwin") return true;
  if (platform === "win32") return false;
  if (app?.profile || app?.family) return false;
  return Boolean(
    app?.metadata
    || app?.bundleId === CODEX_BUNDLE_ID
    || app?.verification
    || app?.sealFingerprint
    || (typeof app?.app === "string" && app.app.endsWith(".app")),
  );
}

async function verifyMacCandidate(app, { exec }) {
  const metadata = path.join(app, "Contents", "Info.plist");
  if (!fs.existsSync(metadata)) return { found: false };
  const info = stat(metadata);
  const result = await exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", metadata],
    { encoding: "utf8", timeout: 3000, maxBuffer: 64 * 1024 });
  const parsed = JSON.parse(String(result?.stdout ?? result));
  if (parsed?.CFBundleIdentifier !== CODEX_BUNDLE_ID || !isSafeBundleExecutableName(parsed.CFBundleExecutable)) {
    return { found: true, unknownIdentity: true };
  }
  const executable = path.join(app, "Contents", "MacOS", parsed.CFBundleExecutable), identity = stat(executable);
  const sealBefore = computeBundleSealFingerprint(app);
  if (!sealBefore) throw new Error("Codex App bundle seal could not be verified");
  const key = JSON.stringify([app, info, identity, sealBefore]);
  let cache = checks.get(exec);
  if (!cache) { cache = new Map(); checks.set(exec, cache); }
  if (cache.has(key)) {
    const cached = await cache.get(key);
    if (predictionAppMatches(cached, { platform: "darwin" })) return { found: true, app: { ...cached } };
    cache.delete(key);
  }
  while (cache.size >= 4) cache.delete(cache.keys().next().value);
  const pending = (async () => {
    const verified = await verifyMacCodexBundle(app, executable, { exec });
    const sealAfter = verified.sealFingerprint ?? computeBundleSealFingerprint(app);
    if (!sealAfter
      || !matches(metadata, info.size, info.mtimeMs, info.ino)
      || !matches(executable, identity.size, identity.mtimeMs, identity.ino)
      || sealAfter !== sealBefore) {
      throw new Error("Codex App changed during identity verification");
    }
    return {
      app,
      identity_version: 2,
      bundleId: CODEX_BUNDLE_ID,
      executable,
      ...identity,
      metadata,
      metadataSize: info.size,
      metadataMtimeMs: info.mtimeMs,
      ...(info.ino !== undefined ? { metadataIno: info.ino } : {}),
      verification: verified.verification,
      ...(verified.codeResources ? {
        codeResources: verified.codeResources,
        codeResourcesSize: verified.codeResourcesSize,
        codeResourcesMtimeMs: verified.codeResourcesMtimeMs,
        ...(verified.codeResourcesIno !== undefined ? { codeResourcesIno: verified.codeResourcesIno } : {}),
      } : {}),
      sealFingerprint: sealAfter,
    };
  })();
  cache.set(key, pending);
  pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
  return { found: true, app: { ...await pending } };
}

// Installation identity is independent of renderer chunks and prediction
// implementation strings. Live responses decide whether an overlay applies.
export async function installedPredictionApp({ exec = execute, platform = process.platform, ...options } = {}) {
  if (platform === "win32") {
    const app = await installedWindowsPredictionAppAsync({ ...options, exec });
    const identity = stat(app.app);
    return { ...app, identity_version: 2, executable: app.app, ...identity,
      profile: windowsPredictionProfile({ app, env: options.env, preferredProfile: options.preferredProfile }) };
  }
  if (platform !== "darwin") throw new Error("Prediction App discovery supports macOS and Windows only");
  let unknownIdentity = false;
  let lastVerificationError = null;
  const candidates = defaultCodexAppCandidates({ home: options.home, applicationsRoot: options.applicationsRoot });
  const checked = new Set();
  const tryCandidate = async app => {
    if (!app || checked.has(app)) return null;
    checked.add(app);
    try {
      const outcome = await verifyMacCandidate(app, { exec });
      if (outcome.unknownIdentity) { unknownIdentity = true; return null; }
      return outcome.app || null;
    } catch (error) {
      lastVerificationError = error;
      return null;
    }
  };
  for (const app of candidates) {
    const matched = await tryCandidate(app);
    if (matched) return matched;
  }
  if (!lastVerificationError) {
    const lsApp = await lookupLaunchServicesCodexApp({ exec, home: options.home, applicationsRoot: options.applicationsRoot });
    if (lsApp) {
      const matched = await tryCandidate(lsApp);
      if (matched) return matched;
    }
  }
  if (lastVerificationError) throw lastVerificationError;
  if (unknownIdentity) throw new Error("Unknown Codex App identity; prediction setup was preserved");
  throw new Error("A registered Codex App was not found; prediction setup was preserved");
}

export function predictionAppMatches(app, { platform } = {}) {
  try {
    if (app?.identity_version !== 2) return false;
    if (!matches(app.executable, app.size, app.mtimeMs, app.ino)) return false;
    if (isMacPredictionIdentity(app, platform)) {
      if (typeof app.app !== "string" || !app.app.endsWith(".app")) return false;
      if (app.bundleId !== CODEX_BUNDLE_ID) return false;
      if (app.verification !== "full" && app.verification !== "core_sealed") return false;
      if (typeof app.metadata !== "string" || !matches(app.metadata, app.metadataSize, app.metadataMtimeMs, app.metadataIno)) return false;
      if (app.verification === "core_sealed" && typeof app.codeResources !== "string") return false;
      if (app.codeResources && !matches(app.codeResources, app.codeResourcesSize, app.codeResourcesMtimeMs, app.codeResourcesIno)) return false;
      if (typeof app.sealFingerprint !== "string" || !SEAL_FINGERPRINT_RE.test(app.sealFingerprint)) return false;
      if (computeBundleSealFingerprint(app.app) !== app.sealFingerprint) return false;
      return true;
    }
    if (app.metadata && !matches(app.metadata, app.metadataSize, app.metadataMtimeMs, app.metadataIno)) return false;
    if (app.codeResources && !matches(app.codeResources, app.codeResourcesSize, app.codeResourcesMtimeMs, app.codeResourcesIno)) return false;
    if (app.sealFingerprint && computeBundleSealFingerprint(app.app) !== app.sealFingerprint) return false;
    return true;
  } catch { return false; }
}

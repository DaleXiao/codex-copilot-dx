import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { githubTokenPath, managedGithubTokenPath, readGithubTokenMetadata, validateGithubToken } from "./auth.mjs";
import {
  AUTH_PROFILE_CODEX,
  readAuthProfileCredentials,
} from "./auth-profile.mjs";
import { status } from "./status.mjs";
import { buildHeaders, FALLBACK_VSCODE_VERSION, parseApiBase } from "./copilot.mjs";
import { checkRunningAdapter } from "./running-adapter.mjs";
import { inspectCodexConfig } from "./codex-config-doctor.mjs";
import { inspectPackageUpdateEnvironment } from "./package-update.mjs";
import { inspectCredentialPermissions } from "./credential-permissions.mjs";
import { terminalCell } from "./terminal-text.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";
import { inspectWindowsCommand } from "./windows-command.mjs";
import { predictionCertificateDirectory, predictionPaths, readPredictionCertificate, readPredictionSettings, retiredCertificateHashes } from "./native-prediction-profile.mjs";
import { inspectPredictionEnvironment } from "./native-prediction-environment.mjs";
import { formatPredictionEnvironment } from "./native-prediction-state.mjs";
import { imageSetupSummary } from "./image-setup.mjs";
import { inspectImageHostLauncher } from "./codex-image-host-launch.mjs";
import { createImageDockControl } from "./codex-image-dock.mjs";
import { autoLaunchEnabled } from "./launcher.mjs";
import { inspectNightlyRuntimes, nightlyRuntimeRoot } from "./nightly-update.mjs";
import { inspectAdapterCompatibility } from "./doctor-compat.mjs";
import { readProviderSettings } from "./provider-settings.mjs";
import { inspectAntigravityCatalogIdentifiers } from "./antigravity-catalog-state.mjs";
import { inspectAntigravityContinuationStorage } from "./antigravity-continuation-store.mjs";
import { privacyPaths } from "./privacy-model.mjs";
import { formatCacheBytes, inspectPrivacyCompiledCache } from "./privacy-e5rt-cache.mjs";
export { selectCompatibilityModels, inspectAdapterCompatibility } from "./doctor-compat.mjs";

export { inspectCodexConfig };

function localGatewayBaseUrl(host, port) {
  const safeHost = String(host || "127.0.0.1");
  const urlHost = safeHost.includes(":") && !safeHost.startsWith("[") ? `[${safeHost}]` : safeHost;
  return `http://${urlHost}:${port}`;
}

function readText(filePath) {
  try {
    return { ok: true, text: fs.readFileSync(filePath, "utf8") };
  } catch (error) {
    return { ok: false, missing: error?.code === "ENOENT", error };
  }
}

function displayPath(home, filePath) {
  const rel = path.relative(home, filePath);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) return `~/${rel}`;
  return filePath;
}


export function inspectGitHubToken({ home = os.homedir() } = {}) {
  const filePath = githubTokenPath(home);
  const token = readText(filePath);
  if (!token.ok) {
    return [{ kind: "warn", message: `GitHub token not found at ${displayPath(home, filePath)}` }];
  }
  if (!token.text.trim()) {
    return [{ kind: "err", message: `GitHub token file is empty at ${displayPath(home, filePath)}` }];
  }
  const metadata = readGithubTokenMetadata(home, token.text.trim());
  const account = metadata?.login ? ` for ${metadata.login}` : "";
  return [{ kind: "ok", message: `GitHub token found${account}` }];
}

export function inspectAuthProfiles({ home = os.homedir() } = {}) {
  return [
    ...inspectGitHubToken({ home }),
    { kind: "info", message: githubTokenPath(home) === managedGithubTokenPath(home)
      ? "Codex authentication profile uses the CCDX-owned store" : "Codex authentication profile uses the legacy path" },
  ];
}

function checkedDoctorProfile(profile = AUTH_PROFILE_CODEX) {
  const value = String(profile || AUTH_PROFILE_CODEX).trim().toLowerCase();
  if (value !== AUTH_PROFILE_CODEX) {
    throw new Error(`Doctor profile must be codex: ${profile}`);
  }
  return value;
}

export async function inspectGitHubTokenOnline({
  home = os.homedir(),
  profile = AUTH_PROFILE_CODEX,
  fetchImpl = fetch,
  timeoutMs = 10000,
} = {}) {
  checkedDoctorProfile(profile);
  let credentials;
  try {
    credentials = readAuthProfileCredentials(AUTH_PROFILE_CODEX, { home });
  } catch {
    return [{ kind: "warn", message: "Online Copilot check failed while reading the local credential" }];
  }

  if (!credentials.valid) {
    return [{ kind: "warn", message: "Online Copilot check skipped because the GitHub token is missing" }];
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const validation = await validateGithubToken(credentials.token, {
      fetchImpl,
      signal: controller.signal,
    });
    if (!validation.ok) {
      const statusText = validation.status ? ` (HTTP ${validation.status})` : "";
      return [{
        kind: validation.transient ? "warn" : "err",
        message: `GitHub Copilot authentication failed: ${validation.reason}${statusText}`,
      }];
    }

    const tokenData = validation.copilotTokenData;
    const apiBase = parseApiBase(tokenData);
    const headers = buildHeaders({
      token: tokenData.token,
      version: FALLBACK_VSCODE_VERSION,
      initiator: "user",
      vision: false,
    });
    const modelResp = await fetchImpl(`${apiBase}/models`, { headers, signal: controller.signal });
    if (!modelResp.ok) {
      return [
        { kind: "ok", message: `Copilot access checked: ${validation.login || "current account"}` },
        { kind: "err", message: `Copilot models endpoint returned HTTP ${modelResp.status}` },
      ];
    }
    const models = await modelResp.json();
    const data = Array.isArray(models) ? models : models?.data;
    const validModels = Array.isArray(data) ? data.filter(model => typeof model?.id === "string" && model.id.trim()) : [];
    if (!validModels.length) return [
      { kind: "ok", message: `Copilot access checked: ${validation.login || "current account"}` },
      { kind: "err", message: "Copilot models endpoint returned no valid model directory despite HTTP 200" },
    ];
    return [
      { kind: "ok", message: `Copilot access checked: ${validation.login || "current account"}` },
      { kind: "ok", message: `Copilot listed ${validModels.length} models` },
    ];
  } catch (error) {
    const errorCode = error?.cause?.code || error?.code || "";
    const reason = error?.name === "AbortError"
      ? `timed out after ${timeoutMs}ms`
      : `request failed${errorCode ? ` (${errorCode})` : ""}`;
    return [{ kind: "warn", message: `Online Copilot check failed: ${reason}` }];
  } finally {
    clearTimeout(timer);
  }
}

export async function inspectAuthProfilesOnline(options = {}) {
  return inspectGitHubTokenOnline(options);
}

function connectHost(host) {
  const normalized = String(host || "127.0.0.1").replace(/^\[(.*)\]$/, "$1");
  if (normalized === "0.0.0.0") return "127.0.0.1";
  if (normalized === "::") return "::1";
  return normalized;
}

export function checkAdapterListening({ host = "127.0.0.1", port = 2026, timeoutMs = 500 } = {}) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: connectHost(host), port });
    const done = (ok) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

export async function collectDoctorChecks({
  home = os.homedir(),
  host = "127.0.0.1",
  port = 2026,
  checkAdapter = true,
  configOnly = false,
  checkAdapterListeningFn = checkAdapterListening,
  checkRunningAdapterFn = checkRunningAdapter,
  online = false,
  profile = AUTH_PROFILE_CODEX,
  compat = false,
  fetchImpl = fetch,
  onlineTimeoutMs = 10000,
  compatTimeoutMs = 120000,
  inspectAdapterCompatibilityFn = inspectAdapterCompatibility,
  inspectCodexClientFn,
  inspectUpdateEnvironmentFn = inspectPackageUpdateEnvironment,
  inspectCredentialPermissionsFn = inspectCredentialPermissions,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  inspectWindowsCommandFn = inspectWindowsCommand,
  readPredictionSettingsFn = readPredictionSettings,
  inspectPredictionEnvironmentFn = inspectPredictionEnvironment,
  readPredictionCertificateFn = readPredictionCertificate,
  readImageProviderConfigFn = imageSetupSummary,
  inspectImageHostLauncherFn = inspectImageHostLauncher,
  inspectImageDockFn = opts => createImageDockControl(opts).snapshot(),
  inspectNightlyRuntimesFn = inspectNightlyRuntimes,
  inspectAntigravityCatalogIdentifiersFn = inspectAntigravityCatalogIdentifiers,
  inspectPrivacyCompiledCacheFn = inspectPrivacyCompiledCache,
  providerControlFn,
} = {}) {
  if (configOnly) return inspectCodexConfig({ home, env, host, port });
  checkedDoctorProfile(profile);
  let source = "github", sourceError = null;
  try { source = readProviderSettings({ home, env }).codex; } catch (error) { sourceError = error.message; }
  const checks = [
    ...inspectAuthProfiles({ home }).map(check => ({ ...check, id: "github-auth",
      ...(source === "m365" ? { kind: "info", message: `Inactive GitHub provider: ${check.message}` } : {}) })),
    ...inspectCodexConfig({ home, env, host, port }).map(check => ({ ...check, id: "codex-config" })),
    { kind: "info", message: `Runtime: Node ${process.version}, ${platform}/${process.arch}` },
  ];
  if (sourceError) checks.push({ kind: "err", id: "provider", message: sourceError });
  else if (source === "m365") checks.push({ kind: "info", id: "provider", message: "Codex provider: Microsoft 365; GitHub credentials are retained independently" });
  if (platform === "win32") {
    const command = inspectWindowsCommandFn({ platform });
    checks.push({ kind: command.status === "ready" ? "ok" : ["checkout", "not_applicable"].includes(command.status) ? "info" : "warn", id: "windows-command",
      message: `Windows command launcher: ${command.status}; PowerShell policy unchanged`, fix: command.status === "repairable" ? "ccdx.cmd doctor --fix" : undefined });
  }
  try {
    const prediction = readPredictionSettingsFn({ home, env });
    if (!prediction.enabled) checks.push({ kind: "info", message: "Predictions are off; optional routing checks skipped" });
    else if (["darwin", "win32"].includes(platform)) {
      const environment = inspectPredictionEnvironmentFn({ env, platform });
      checks.push({ kind: environment.summary.tls.extra_ca === "unreadable_or_invalid" ? "warn" : "info", message: formatPredictionEnvironment(environment.summary) });
      if (environment.summary?.network?.type && environment.summary.network.type !== "direct" && !autoLaunchEnabled(env, { home })) {
        checks.push({
          id: "prediction-launch",
          kind: "info",
          message: `Prediction proxy (${environment.summary.network.source}/${environment.summary.network.type}) preserves Codex Preferences without persistent PAC and Codex auto-launch is off; open Codex via CCDX so it receives --proxy-pac-url`,
          fix: "ccdx app codex prediction open",
        });
      }
      try {
        const paths = predictionPaths({ home, env, platform, app: prediction.app });
        const certDirectory = predictionCertificateDirectory(prediction, paths);
        const certificate = readPredictionCertificateFn(certDirectory, { env, platform, allowExpired: true });
        if (prediction.certificateHash && certificate?.hash !== undefined && certificate.hash !== prediction.certificateHash) {
          checks.push({
            id: "prediction-certificate",
            kind: "warn",
            message: "Prediction certificate does not match saved settings; quit Codex and run ccdx app codex prediction setup",
            fix: "ccdx app codex prediction setup",
          });
        } else if (certificate?.expired) {
          const expiryDate = typeof certificate.expiresAt === "string" ? certificate.expiresAt.slice(0, 10) : "unknown date";
          checks.push({
            id: "prediction-certificate",
            kind: "warn",
            message: `Prediction certificate expired on ${expiryDate}; quit Codex and run ccdx app codex prediction setup`,
            fix: "ccdx app codex prediction setup",
          });
        } else if (certificate?.expiringSoon) {
          const expiryDate = typeof certificate.expiresAt === "string" ? certificate.expiresAt.slice(0, 10) : "unknown date";
          const remaining = certificate.daysRemaining < 1
            ? "less than 1 day"
            : `${certificate.daysRemaining} day${certificate.daysRemaining === 1 ? "" : "s"}`;
          checks.push({
            id: "prediction-certificate",
            kind: "warn",
            message: `Prediction certificate expires on ${expiryDate} (${remaining} remaining); quit Codex and run ccdx app codex prediction setup`,
            fix: "ccdx app codex prediction setup",
          });
        }
      } catch (error) {
        if (error?.code !== "ENOENT" || prediction.certificateHash || prediction.credentialsDirectory) {
          const reason = error?.code === "ENOENT" ? "missing certificate files" : (error?.message || "unreadable");
          checks.push({
            id: "prediction-certificate",
            kind: "warn",
            message: /ccdx app codex prediction setup/i.test(reason)
              ? reason
              : `Prediction certificate could not be verified (${reason}); quit Codex and run ccdx app codex prediction setup`,
            fix: "ccdx app codex prediction setup",
          });
        }
      }
    } else checks.push({ kind: "warn", message: "Native predictions require macOS or Windows; existing settings preserved" });
    if (["darwin", "win32"].includes(platform)) {
      const pendingRetired = retiredCertificateHashes(prediction);
      if (pendingRetired.length > 0) {
        const fix = prediction.enabled ? "ccdx app codex prediction setup" : "ccdx app codex prediction remove";
        const count = pendingRetired.length;
        checks.push({
          id: "prediction-retired-trust",
          kind: "warn",
          message: `${count} superseded prediction certificate trust ${count === 1 ? "record still needs" : "records still need"} cleanup; quit Codex and run ${fix}`,
          fix,
        });
      }
    }
  } catch { checks.push({ kind: "warn", message: "Prediction environment could not be verified; existing routing and trust settings preserved", fix: "ccdx app codex prediction status" }); }
  try {
    const image = readImageProviderConfigFn({ home, env, strict: true });
    checks.push({ kind: "info", message: image?.configured ? "Native images use GitHub Copilot; no provider request was made" : "Native images need GitHub Copilot access" });
  } catch { checks.push({ kind: "warn", message: "Image provider configuration is invalid; core service is unaffected", fix: "ccdx app codex image status" }); }
  if (platform === "darwin") {
    try {
      const launcher = inspectImageHostLauncherFn({ home, env, host, port, platform });
      if (launcher?.exists) {
        if (launcher.valid) {
          checks.push({ id: "image-host-launcher", kind: "ok", message: "Native image host launcher is ready" });
        } else if (launcher.status === "custom") {
          checks.push({ id: "image-host-launcher", kind: "info", message: "Native image host launcher is custom/user-managed; preserved" });
        } else {
          checks.push({
            id: "image-host-launcher",
            kind: "warn",
            message: `Native image host launcher needs refresh (${launcher.status}); run ccdx doctor --fix`,
            fix: "ccdx doctor --fix",
          });
        }
      }
    } catch {
      checks.push({ id: "image-host-launcher", kind: "warn", message: "Native image host launcher could not be inspected; existing file preserved" });
    }
    try {
      const dock = inspectImageDockFn({ home, env, host, port, platform });
      if (dock?.saved) {
        if (dock.state === "needs_repair") {
          checks.push({
            id: "image-host-dock",
            kind: "warn",
            message: "macOS Dock image host setup needs repair; run ccdx app codex image dock repair",
            fix: "ccdx app codex image dock repair",
          });
        } else if (dock.state === "conflict" || dock.state === "unreadable") {
          checks.push({
            id: "image-host-dock",
            kind: "warn",
            message: `macOS Dock image host setup needs review (${dock.state}); existing settings preserved`,
            fix: "ccdx app codex image dock status",
          });
        } else {
          checks.push({
            id: "image-host-dock",
            kind: "ok",
            message: "macOS Dock image host setup is saved (run ccdx app codex image dock status to verify session environment)",
          });
        }
      } else if (dock?.state === "needs_repair") {
        checks.push({
          id: "image-host-dock",
          kind: "warn",
          message: "macOS Dock image host files remain without saved state; run ccdx app codex image dock disable to remove them or enable to finish setup",
          fix: "ccdx app codex image dock disable",
        });
      } else if (dock?.state === "conflict") {
        checks.push({
          id: "image-host-dock",
          kind: "warn",
          message: "macOS Dock image host setup needs review (conflict); existing settings preserved",
          fix: "ccdx app codex image dock status",
        });
      }
    } catch {
      checks.push({ id: "image-host-dock", kind: "warn", message: "macOS Dock image host setup could not be inspected; existing settings preserved" });
    }
  }
  const updateEnvironment = inspectUpdateEnvironmentFn();
  const updateMessage = updateEnvironment.state === "different" ? "npm update target differs from this CCDX installation; review PATH/prefix before updating"
      : updateEnvironment.state === "unavailable" ? "npm update environment could not be verified; installer settings were not changed"
        : "npm update environment checked (source checkout or matching installation)";
  const updatePaths = ["node", "npm", "package_root", "prefix", "target"]
    .filter(key => updateEnvironment[key]).map(key => `${key}=${terminalCell(updateEnvironment[key])}`).join(" / ");
  checks.push({ kind: updateEnvironment.state === "different" || updateEnvironment.state === "unavailable" ? "warn" : "ok",
    message: `${updateMessage}${updatePaths ? ` / ${updatePaths}` : ""}` });
  for (const [label, file] of [["GitHub token", githubTokenPath(home)]]) {
    const permissions = inspectCredentialPermissionsFn(file);
    if (permissions === "missing") continue;
    checks.push({ kind: permissions === "review" || permissions === "unavailable" ? "warn" : "ok",
      message: `${label} file permissions: ${permissions}${permissions === "review" ? " (broader access detected; review manually, no ACL was changed)" : ""}` });
  }

  if (online) {
    if (source === "m365") {
      try {
        const control = providerControlFn || (await import("./cli-m365.mjs")).providerControl;
        const result = await control({ host, port, fetchImpl, action: { action: "models", family: "gpt" }, timeoutMs: onlineTimeoutMs });
        const ready = result.state?.m365?.state === "ready" && result.models?.length > 0;
        checks.push({ kind: ready ? "ok" : "warn", id: "provider", message: ready
          ? `Microsoft 365 is ready; ${result.models.length} GPT models available`
          : "Microsoft 365 is not ready; inspect ccdx source m365 status. No GitHub fallback was selected" });
      } catch { checks.push({ kind: "warn", id: "provider", message: "Microsoft 365 could not be checked through the running adapter; start ccdx and inspect ccdx source m365 status" }); }
    } else if (!sourceError) checks.push(...await inspectAuthProfilesOnline({
      home,
      profile,
      fetchImpl,
      timeoutMs: onlineTimeoutMs,
    }));
  }

  let running = null;
  if (checkAdapter || compat) {
    try {
      running = await checkRunningAdapterFn({ host, port, fetchImpl });
    } catch {
      running = null;
    }
  }

  if (checkAdapter) {
    if (running?.ok) {
      checks.push({ id: "adapter-listening", kind: "ok", message: `Adapter ${running.data.version} is listening on ${running.baseUrl}` });
    } else if (running?.incompatible) {
      checks.push({ id: "adapter-listening", kind: "warn", message: `Adapter ${running.data?.version || "legacy"} is running at ${running.baseUrl}, but it is incompatible with this CLI` });
    } else {
      const listening = await checkAdapterListeningFn({ host, port });
      checks.push(listening
        ? { id: "adapter-listening", kind: "warn", message: `A service is listening on ${localGatewayBaseUrl(host, port)}, but it is not a compatible codex-copilot-dx adapter` }
        : {
          kind: "warn",
          message: `Adapter is not listening on ${localGatewayBaseUrl(host, port)}`,
          fix: "ccdx start",
        });
    }
    const inspectClient = inspectCodexClientFn || (await import("./codex-client-doctor.mjs")).inspectCodexClient;
    for (const check of await inspectClient({ home, host, port, fetchImpl, running })) {
      if (check.id === "prediction-launch" && checks.some(previous => previous.id === "prediction-launch")) continue;
      if (!check.message?.startsWith("Prediction environment:") || !checks.some(previous =>
        previous.kind === check.kind && previous.message === check.message)) checks.push(check);
    }
  }

  const runtimeRoot = nightlyRuntimeRoot({ home });
  if (fs.existsSync(runtimeRoot)) {
    try {
      const runtimes = await inspectNightlyRuntimesFn(runtimeRoot);
      const reclaimable = (runtimes?.staleLeased || 0) + (runtimes?.partial || 0);
      const legacy = runtimes?.legacyUnowned || 0;
      const totalReclaimable = reclaimable + legacy;
      if (totalReclaimable > 0) {
        checks.push({
          id: "nightly-runtimes",
          kind: "warn",
          message: [
            reclaimable && `Stale runtime snapshots eligible for cleanup: ${reclaimable}.`,
            legacy && `Legacy unowned runtime snapshots older than 24h: ${legacy}.`,
            "Run ccdx doctor --fix to clean verified unused snapshots.",
          ].filter(Boolean).join(" "),
          fix: "ccdx doctor --fix",
        });
      }
    } catch { /* Read-only runtime inspection is best-effort. */ }
  }

  const antigravitySlots = inspectAntigravityCatalogIdentifiersFn({ home, env });
  const omittedGoogleModels = running?.ok && Number.isFinite(running.data?.gemini?.google_models_omitted)
    ? running.data.gemini.google_models_omitted : 0;
  if (!antigravitySlots.valid) {
    checks.push({ id: "antigravity-catalog-slots", kind: "warn",
      message: "Antigravity model catalog identifiers file could not be read; existing file preserved" });
  } else if (antigravitySlots.warning || omittedGoogleModels > 0) {
    checks.push({ id: "antigravity-catalog-slots", kind: "warn",
      message: `Antigravity model catalog slots: ${antigravitySlots.count}/${antigravitySlots.capacity} reserved${omittedGoogleModels > 0 ? ` (${omittedGoogleModels} model(s) omitted from Antigravity)` : ""}. Quit Antigravity and run ccdx doctor --fix to reclaim unreferenced retired slots`,
      fix: "ccdx doctor --fix" });
  } else if (antigravitySlots.exists && antigravitySlots.count > 0) {
    checks.push({ id: "antigravity-catalog-slots", kind: "info",
      message: `Antigravity model catalog slots: ${antigravitySlots.count}/${antigravitySlots.capacity} reserved` });
  }

  try {
    const continuationStorage = inspectAntigravityContinuationStorage({ home, env });
    if (continuationStorage?.exists && continuationStorage.valid) {
      if (continuationStorage.needsVacuumMigration) {
        checks.push({
          id: "antigravity-continuation-storage",
          kind: "warn",
          message: "Antigravity continuation database uses legacy auto_vacuum=NONE and cannot shrink freed pages; stop CCDX and run ccdx doctor --fix",
          fix: "ccdx doctor --fix",
        });
      } else if (continuationStorage.needsCompaction) {
        const reasons = [];
        if (continuationStorage.overBudget) {
          reasons.push(`exceeds ${formatCacheBytes(continuationStorage.maxBytes)} physical budget`);
        }
        if (continuationStorage.freelistBytes > 0) {
          reasons.push(`${formatCacheBytes(continuationStorage.freelistBytes)} reclaimable freelist`);
        }
        if (continuationStorage.walBytes > 0) {
          reasons.push(`${formatCacheBytes(continuationStorage.walBytes)} WAL`);
        }
        checks.push({
          id: "antigravity-continuation-storage",
          kind: "warn",
          message: `Antigravity continuation database (${formatCacheBytes(continuationStorage.bytes)}: ${reasons.join(", ")}); stop CCDX and run ccdx doctor --fix to compact`,
          fix: "ccdx doctor --fix",
        });
      }
      if (continuationStorage.staleRecoveryCount > 0) {
        const n = continuationStorage.staleRecoveryCount;
        const gemini = running?.ok && running.data?.gemini && typeof running.data.gemini === "object"
          ? running.data.gemini
          : null;
        const runtimeLoaded = Boolean(gemini && ("enterprise_gateway_running" in gemini || "source_enabled" in gemini));
        const activeRecoveryAvailable = !gemini
          ? true
          : runtimeLoaded
            ? Boolean((gemini.enabled === true && gemini.source_enabled === true) || gemini.enterprise_gateway_running === true)
            : gemini.enabled === true;
        const activeStaleCount = runtimeLoaded && gemini.continuation_unavailable !== true && Number.isInteger(gemini.stale_recoveries)
          ? gemini.stale_recoveries
          : null;
        const recordWord = count => (count === 1 ? "record" : "records");
        if (!activeRecoveryAvailable) {
          checks.push({
            id: "antigravity-stale-recoveries",
            kind: "warn",
            message: `Antigravity continuation storage has ${n} stale recovery ${recordWord(n)} older than 7 days pinning old conversation scopes, but Antigravity recovery is inactive on the running adapter (enable Antigravity or open its gateway before running ccdx app antigravity recover --prune-stale)`,
          });
        } else if (activeStaleCount === 0) {
          checks.push({
            id: "antigravity-stale-recoveries",
            kind: "warn",
            message: `Antigravity continuation storage has ${n} stale recovery ${recordWord(n)} older than 7 days belonging to inactive or former Antigravity owners (0 under the active owner, so ccdx app antigravity recover --prune-stale will not remove them)`,
          });
        } else if (activeStaleCount !== null && activeStaleCount < n) {
          checks.push({
            id: "antigravity-stale-recoveries",
            kind: "warn",
            message: `Antigravity continuation storage has ${n} stale recovery ${recordWord(n)} older than 7 days (${activeStaleCount} under active Antigravity owner(s), ${n - activeStaleCount} under inactive or former owners); run ccdx app antigravity recover --prune-stale to prune active-owner records`,
            fix: "ccdx app antigravity recover --prune-stale",
          });
        } else {
          checks.push({
            id: "antigravity-stale-recoveries",
            kind: "warn",
            message: `Antigravity continuation storage has ${n} stale recovery ${recordWord(n)} older than 7 days pinning old conversation scopes; run ccdx app antigravity recover --prune-stale`,
            fix: "ccdx app antigravity recover --prune-stale",
          });
        }
      }
    }
  } catch { /* Read-only SQLite storage inspection is best-effort. */ }

  if (platform === "darwin") {
    try {
      const report = inspectPrivacyCompiledCacheFn(privacyPaths({ home, env, platform, arch }), { platform });
      if (report?.exists && report.needsPrune) {
        const details = [];
        if (report.deadTmpBundles?.length) details.push(`${report.deadTmpBundles.length} dead temporary bundle(s)`);
        if (report.staleBuildDirs?.length) details.push(`${report.staleBuildDirs.length} obsolete macOS build cache(s)`);
        if (report.emptyModelDirs?.length) details.push(`${report.emptyModelDirs.length} empty cache dir(s)`);
        if (report.orphanedCoremlPkgDirs?.length) details.push(`${report.orphanedCoremlPkgDirs.length} orphaned CoreML temp package(s)`);
        if (report.overBudgetE5rtDirs?.length) details.push(`${report.overBudgetE5rtDirs.length} over-budget e5rt bundle(s)`);
        if (report.excessCoremlDirs?.length) details.push(`${report.excessCoremlDirs.length} excess CoreML cache dir(s)`);
        if (report.missingAnalytics) details.push("missing CoreML ANE analytics metadata");
        checks.push({
          id: "privacy-compiled-cache",
          kind: "warn",
          message: `Local privacy compiled cache (${formatCacheBytes(report.totalBytes)}) has ${details.join(", ") || "reclaimable entries"}${report.reclaimableBytes > 0 ? ` (~${formatCacheBytes(report.reclaimableBytes)} reclaimable)` : ""}; run ccdx doctor --fix`,
          fix: "ccdx doctor --fix",
        });
      }
    } catch { /* Read-only privacy compiled cache inspection is best-effort. */ }
  }

  if (compat) {
    if (!running?.ok) {
      checks.push({ kind: "err", message: "Compatibility checks require a running, version-compatible codex-copilot-dx adapter" });
    } else {
      checks.push(...await inspectAdapterCompatibilityFn({
        home, env, host,
        port,
        fetchImpl,
        timeoutMs: compatTimeoutMs,
      }));
    }
  }

  return checks;
}

export async function runDoctor(options = {}) {
  const log = options.log || console.log;
  checkedDoctorProfile(options.profile);
  const flags = [
    options.online ? "--online" : "",
    options.compat ? "--compat" : "",
    options.fix ? "--fix" : "",
  ].filter(Boolean);
  if (!options.json) log(`${options.commandName || "ccdx"} doctor${options.configOnly ? " config" : flags.length ? ` ${flags.join(" ")}` : ""}`);
  let checks = await collectDoctorChecks(options);
  if (!options.configOnly) {
    try {
      const { createClientVersionMonitor, clientVersionChecks } = await import("./client-versions.mjs");
      const monitor = options.clientVersions || createClientVersionMonitor({ home: options.home, env: options.env, platform: options.platform, persist: false });
      try { checks.push(...clientVersionChecks(await monitor.refresh())); }
      finally { if (!options.clientVersions) monitor.close(); }
    } catch { checks.push({ id: "client-versions", kind: "info", message: "App version observations are unavailable" }); }
  }
  const before = options.fix ? checks : undefined;
  if (options.fix && !options.configOnly) {
    const repair = options.repairDoctorFn || (await import("./doctor-repair.mjs")).repairDoctor;
    const adapterRunning = options.adapterRunning ?? checks.some(check => check.id === "adapter-listening");
    const repairs = await repair({ ...options, adapterRunning });
    const verified = new Set(repairs.filter(check => ["fixed_verified", "unchanged"].includes(check.result)
      && check.kind !== "warn" && check.kind !== "err").map(check => check.id));
    checks = checks.filter(check => !verified.has(check.id)).concat(repairs);
  }
  for (const check of checks) check.message = terminalCell(redactDiagnosticText(check.message));
  for (const check of before || []) check.message = terminalCell(redactDiagnosticText(check.message));
  if (options.json) {
    log(JSON.stringify({ command: "doctor", repair_requested: options.fix === true, checks, ...(before ? { before_checks: before } : {}) }));
    return checks;
  }
  for (const check of checks) log(status(check.kind, check.message));
  const totals = { ok: 0, warn: 0, err: 0 };
  for (const check of checks) totals[check.kind] = (totals[check.kind] || 0) + 1;
  log(status(totals.err ? "err" : totals.warn ? "warn" : "ok",
    `Summary: ${totals.ok} passed, ${totals.warn} warning(s), ${totals.err} error(s)`));
  for (const fix of new Set(checks.map((check) => check.fix).filter(Boolean))) {
    log(status("info", `Next step: ${fix}`));
  }
  return checks;
}

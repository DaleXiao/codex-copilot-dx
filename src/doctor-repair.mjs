import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectWindowsCommand } from "./windows-command.mjs";
import { inspectCodexConfig, repairCodexConfig } from "./codex-config-doctor.mjs";
import { readSavedGithubToken } from "./auth-credentials.mjs";
import { importDiscoveredGithubToken } from "./auth.mjs";
import { readPredictionSettings } from "./native-prediction-profile.mjs";
import { requestPredictionFix } from "./native-prediction-fix.mjs";
import { readProviderSettings } from "./provider-settings.mjs";
import { inspectAntigravityCatalogIdentifiers, pruneAntigravityCatalogIdentifiers } from "./antigravity-catalog-state.mjs";
import { inspectGeminiApp } from "./gemini-app.mjs";
import { inspectImageHostLauncher, prepareImageHostLaunch } from "./codex-image-host-launch.mjs";
import { nightlyRuntimeRoot, pruneNightlyRuntimes } from "./nightly-update.mjs";
import { inspectAntigravityContinuationStorage, migrateAntigravityContinuationStorage } from "./antigravity-continuation-store.mjs";
import { privacyPaths } from "./privacy-model.mjs";
import { formatCacheBytes, inspectPrivacyCompiledCache, prunePrivacyCompiledCache } from "./privacy-e5rt-cache.mjs";

const SELF_MODULE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

function activeRuntimeExclude(root) {
  const resolvedRoot = path.resolve(root);
  const rel = path.relative(resolvedRoot, SELF_MODULE_DIR);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return [];
  const top = rel.split(path.sep)[0];
  return top ? [path.join(resolvedRoot, top)] : [];
}

// Explicit invocation only. One repair and one affected recheck per operation.
export async function repairDoctor({ home, env = process.env, host, port, platform = process.platform, arch = process.arch, fetchImpl = fetch,
  adapterRunning = false,
  command = inspectWindowsCommand, config = repairCodexConfig, inspectConfig = inspectCodexConfig,
  savedToken = readSavedGithubToken, importToken = importDiscoveredGithubToken,
  inspectCatalogSlots = inspectAntigravityCatalogIdentifiers, pruneCatalogSlots = pruneAntigravityCatalogIdentifiers,
  inspectAntigravityApp = inspectGeminiApp,
  inspectImageLauncher = inspectImageHostLauncher, prepareImageLauncher = prepareImageHostLaunch,
  pruneRuntimes = pruneNightlyRuntimes, listProcessCommands, bootTimeMs,
  inspectCompiledCache = inspectPrivacyCompiledCache, pruneCompiledCache = prunePrivacyCompiledCache,
  inspectContinuationStorage = inspectAntigravityContinuationStorage,
  migrateContinuationStorage = migrateAntigravityContinuationStorage,
  predictionSettings = readPredictionSettings, fixPrediction = requestPredictionFix } = {}) {
  const checks = [];
  const run = async (id, task) => {
    try { checks.push({ id, ...await task() }); }
    catch { checks.push({ id, kind: "warn", result: "needs_review", message: `${id}: repair could not be verified; no retry or forced restart was performed` }); }
  };
  await run("windows-command", () => {
    const result = command({ platform, repair: true });
    if (["not_applicable", "checkout"].includes(result.status)) return { kind: "info", result: "not_applicable", message: "Command launcher: no repair required on this installation" };
    const verified = command({ platform }).status === "ready";
    return { kind: verified ? "ok" : "warn", result: verified ? result.changed ? "fixed_verified" : "unchanged" : "preserved",
      message: verified ? "Command launcher verified; PowerShell policy unchanged" : "Custom or unavailable command launchers preserved; use ccdx.cmd and review PATH" };
  });
  await run("codex-config", () => {
    const result = config({ home, env, host, port });
    const verified = ["verified", "unchanged"].includes(result.status)
      && !inspectConfig({ home, env, host, port }).some(check => check.kind === "err");
    return { kind: verified ? "ok" : "warn", result: verified ? result.changed ? "fixed_verified" : "unchanged" : "preserved",
      message: verified ? `Codex configuration ${result.changed ? "repaired and verified; previous file saved as config.toml.ccdx-doctor.bak when present" : "unchanged and verified"}`
        : "Codex configuration preserved; review invalid or custom settings manually" };
  });
  await run("github-auth", async () => {
    if (readProviderSettings({ home, env }).codex === "m365") return { kind: "info", result: "preserved_existing", message: "GitHub credentials preserved; Codex currently uses Microsoft 365" };
    if (savedToken(home)) return { kind: "info", result: "preserved_existing", message: "Saved GitHub credential retained; use doctor --online to verify access" };
    const imported = await importToken({ home, env, fetchImpl, log: () => {} });
    const verified = imported?.ok && Boolean(savedToken(home));
    return { kind: verified ? "ok" : "warn", result: verified ? "fixed_verified" : "needs_login",
      message: verified ? "Existing GitHub Copilot credential imported and verified" : "No usable existing credential found; run ccdx to log in" };
  });
  const antigravitySlots = inspectCatalogSlots({ home, env });
  if (antigravitySlots.exists && (antigravitySlots.warning || !antigravitySlots.valid)) {
    await run("antigravity-catalog-slots", async () => {
      if (!antigravitySlots.valid) {
        return { kind: "warn", result: "preserved", message: "Antigravity model catalog identifiers could not be verified; existing file preserved" };
      }
      let appState;
      try { appState = await inspectAntigravityApp({ home, env, platform }); } catch { appState = { status: "unknown" }; }
      const stopped = ["stopped", "not_installed"].includes(appState?.status);
      if (!stopped) {
        return { kind: "warn", result: "needs_app_quit",
          message: `Antigravity is running (or its status could not be verified); quit Antigravity before running ccdx doctor --fix to clean retired model slots (${antigravitySlots.count}/${antigravitySlots.capacity} reserved)` };
      }
      const result = await pruneCatalogSlots({ home, env }, { isAppStopped: async () => {
        const current = await inspectAntigravityApp({ home, env, platform });
        return ["stopped", "not_installed"].includes(current?.status);
      } });
      if (result.status === "fixed_verified") {
        return { kind: "ok", result: "fixed_verified",
          message: `Reclaimed ${result.removed} unreferenced Antigravity model slot(s) (${result.before}/${result.capacity} -> ${result.after}/${result.capacity})` };
      }
      if (result.status === "unchanged") {
        return { kind: "warn", result: "unchanged",
          message: `Antigravity model catalog slots remain ${result.after}/${result.capacity}; all reserved slots are referenced by settings or saved conversations` };
      }
      return { kind: "warn", result: result.status || "needs_review",
        message: "Antigravity model catalog slots preserved; review Antigravity settings and conversation files" };
    });
  }
  let currentLauncher = null;
  if (platform === "darwin") {
    try { currentLauncher = inspectImageLauncher({ home, env, host, port, platform }); } catch { currentLauncher = null; }
    if (currentLauncher?.exists) {
      await run("image-host-launcher", async () => {
        if (currentLauncher.valid) {
          return { kind: "ok", result: "unchanged", message: "Native image host launcher unchanged and verified" };
        }
        if (!currentLauncher.owned) {
          return { kind: "warn", result: "preserved", message: "Custom or unreadable native image host launcher preserved; review manually" };
        }
        const prepared = await prepareImageLauncher({ home, env, host, port, platform });
        if (!prepared) {
          return { kind: "info", result: "preserved", message: "Native image host is disabled; stale launcher preserved without modification" };
        }
        currentLauncher = inspectImageLauncher({ home, env, host, port, platform });
        return currentLauncher.valid
          ? { kind: "ok", result: "fixed_verified", message: "Native image host launcher refreshed and verified" }
          : { kind: "warn", result: "needs_review", message: `Native image host launcher still reports ${currentLauncher.status}; review manually` };
      });
    }
  }
  await run("nightly-runtimes", async () => {
    const root = nightlyRuntimeRoot({ home });
    if (!fs.existsSync(root)) return { kind: "info", result: "unchanged", message: "Runtime snapshots: none present" };
    const launcherExcluded = currentLauncher?.runtime_snapshot ? [currentLauncher.runtime_snapshot] : [];
    const result = await pruneRuntimes(root, {
      exclude: [...activeRuntimeExclude(root), ...launcherExcluded],
      reclaimLegacyUnowned: true,
      adapterRunning,
      platform,
      ...(Number.isFinite(bootTimeMs) ? { bootTimeMs } : {}),
      ...(listProcessCommands ? { listProcessCommands } : {}),
    });
    const removed = Number(result?.removed) || 0;
    const kept = Number(result?.kept) || 0;
    const skippedRunningLegacy = Number(result?.skippedRunningLegacy) || 0;
    if (skippedRunningLegacy > 0) {
      return {
        kind: "warn",
        result: "needs_service_stop",
        message: removed > 0
          ? `Runtime snapshots: removed ${removed} stale ${removed === 1 ? "directory" : "directories"}; ${skippedRunningLegacy} post-boot unowned snapshot(s) preserved while CCDX is running — stop CCDX and retry ccdx doctor --fix`
          : `Runtime snapshots: ${skippedRunningLegacy} post-boot unowned snapshot(s) preserved while CCDX is running; stop CCDX and retry ccdx doctor --fix`,
      };
    }
    return {
      kind: "ok",
      result: removed > 0 ? "fixed_verified" : "unchanged",
      message: removed > 0
        ? `Runtime snapshots: removed ${removed} stale ${removed === 1 ? "directory" : "directories"}${kept ? ` (${kept} preserved)` : ""}`
        : `Runtime snapshots: unchanged${kept ? ` (${kept} preserved)` : ""}`,
    };
  });
  let continuationStorage = null;
  try { continuationStorage = inspectContinuationStorage({ home, env }); } catch { continuationStorage = null; }
  if (continuationStorage?.exists && (continuationStorage.needsVacuumMigration || continuationStorage.needsCompaction)) {
    const compactOnly = !continuationStorage.needsVacuumMigration && continuationStorage.needsCompaction;
    await run("antigravity-continuation-storage", async () => {
      if (adapterRunning) {
        return {
          kind: "warn",
          result: "needs_service_stop",
          message: compactOnly
            ? "Adapter is running; stop CCDX before running ccdx doctor --fix to compact the Antigravity continuation database"
            : "Adapter is running; stop CCDX before running ccdx doctor --fix to migrate the Antigravity continuation database to incremental auto_vacuum",
        };
      }
      const result = migrateContinuationStorage({ home, env }, { compact: compactOnly });
      if (result.status === "fixed_verified") {
        return {
          kind: "ok",
          result: "fixed_verified",
          message: compactOnly
            ? `Antigravity continuation database compacted (${formatCacheBytes(result.beforeBytes)} -> ${formatCacheBytes(result.afterBytes)})`
            : `Antigravity continuation database migrated to incremental auto_vacuum (${result.beforeBytes} -> ${result.afterBytes} bytes)`,
        };
      }
      if (result.status === "unchanged") {
        return {
          kind: "ok",
          result: "unchanged",
          message: compactOnly
            ? `Antigravity continuation database already compacted (${formatCacheBytes(result.afterBytes)})`
            : "Antigravity continuation database already uses incremental auto_vacuum",
        };
      }
      if (result.status === "busy") {
        return {
          kind: "warn",
          result: "busy",
          message: "Antigravity continuation database is busy; stop CCDX and retry ccdx doctor --fix",
        };
      }
      if (result.status === "backup_failed") {
        return {
          kind: "warn",
          result: "backup_failed",
          message: "Antigravity continuation database pre-migration backup could not be created; no changes were written",
        };
      }
      if (compactOnly && result.compacted && result.overBudget && !result.backupPath) {
        const sizeNote = result.changed
          ? `compacted (${formatCacheBytes(result.beforeBytes)} -> ${formatCacheBytes(result.afterBytes)})`
          : `remains at ${formatCacheBytes(result.afterBytes)}`;
        return {
          kind: "warn",
          result: "needs_review",
          message: `Antigravity continuation database ${sizeNote} and still exceeds the ${formatCacheBytes(continuationStorage.maxBytes)} budget; runtime reclamation will trim eligible older tool proofs on activity`,
        };
      }
      const backupNote = result.backupPath
        ? `; pre-migration backup preserved as ${path.basename(result.backupPath)}`
        : "";
      return {
        kind: "warn",
        result: result.status || "needs_review",
        message: compactOnly
          ? `Antigravity continuation database could not be verified after compaction${backupNote}`
          : `Antigravity continuation database could not be verified after migration${backupNote}`,
      };
    });
  }
  if (platform === "darwin") {
    const compiledPaths = privacyPaths({ home, env, platform, arch });
    let compiledCache = null;
    try { compiledCache = inspectCompiledCache(compiledPaths, { platform }); } catch { compiledCache = null; }
    if (compiledCache?.exists && compiledCache.needsPrune) {
      await run("privacy-compiled-cache", async () => {
        const allowExclusive = !adapterRunning;
        const result = await pruneCompiledCache(compiledPaths, {
          platform,
          allowExclusive,
          purgeMissingAnalytics: allowExclusive && compiledCache.missingAnalytics,
        });
        const remaining = inspectCompiledCache(compiledPaths, { platform });
        if (!remaining.needsPrune) {
          return {
            kind: "ok",
            result: result.pruned ? "fixed_verified" : "unchanged",
            message: result.pruned
              ? `Local privacy compiled cache cleaned (reclaimed ${formatCacheBytes(result.reclaimedBytes)}, now ${formatCacheBytes(remaining.totalBytes)})`
              : `Local privacy compiled cache unchanged (${formatCacheBytes(remaining.totalBytes)})`,
          };
        }
        if (adapterRunning || result.tier2SkippedBusy) {
          return {
            kind: "warn",
            result: "needs_service_stop",
            message: `Local privacy compiled cache still has ${formatCacheBytes(remaining.reclaimableBytes)} reclaimable${result.pruned ? ` (reclaimed ${formatCacheBytes(result.reclaimedBytes)} safely)` : ""}; stop CCDX and retry ccdx doctor --fix`,
          };
        }
        return {
          kind: "warn",
          result: "needs_review",
          message: `Local privacy compiled cache still reports ${formatCacheBytes(remaining.reclaimableBytes)} reclaimable after cleanup; review manually`,
        };
      });
    }
  }
  await run("prediction", async () => {
    if (!predictionSettings({ home, env }).enabled) return { kind: "info", result: "disabled", message: "Predictions are off; no optional feature was enabled" };
    const result = await fixPrediction({ host, port, fetchImpl });
    return { kind: ["ready", "disabled"].includes(result.status) ? "ok" : "warn", result: result.status,
      message: `Prediction repair: ${result.status}; suggestion visibility is not verified; no App was restarted` };
  });
  return checks;
}

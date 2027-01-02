import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installedWindowsPredictionApp, windowsPredictionAppProcesses } from "./native-prediction-windows.mjs";
import { status } from "./status.mjs";
import { isPredictionPacUrl } from "./prediction-pac.mjs";
import { readUserSettings } from "./user-settings.mjs";
import { CODEX_BUNDLE_ID, codexAppExecutablePaths, defaultCodexAppCandidates, isAllowedCodexAppPath } from "./codex-macos-app.mjs";

export { ensureAuth } from "./auth.mjs";

// Prefer the Codex bundle identifier, then fall back to its known app paths.
const appPathCandidates = (home = os.homedir()) => defaultCodexAppCandidates({ home });

export function autoLaunchEnabled(env = process.env, options = {}) {
  const raw = env.CCDX_AUTO_LAUNCH;
  if (raw === undefined || raw === "") return readUserSettings({ ...options, env, strict: true }).codex_auto_launch === true;
  return !/^(0|false|no|off)$/i.test(String(raw).trim());
}

// Run `open` and resolve to true only when it exits successfully.
function tryOpen(args, { spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl("/usr/bin/open", args, { stdio: "ignore" });
    } catch {
      resolve(false);
      return;
    }
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

// Build the ordered list of launch attempts: bundle id first, then paths.
export function launchAttempts({ home = os.homedir() } = {}) {
  return [["-b", CODEX_BUNDLE_ID], ...appPathCandidates(home).map((candidate) => [candidate])];
}

export function macPredictionAppProcesses(app, { exec = execFileSync, home = os.homedir(), applicationsRoot, executable = null } = {}) {
  if (!isAllowedCodexAppPath(app, { home, ...(applicationsRoot ? { applicationsRoot } : {}) })) throw new Error("Unknown macOS prediction App");
  const options = { encoding: "utf8", timeout: 2000, maxBuffer: 1024 * 1024 };
  const listing = exec("/bin/ps", ["-axo", "pid=,comm="], options);
  const executables = codexAppExecutablePaths(app, executable);
  const rows = [];
  for (const line of listing.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (!match || !executables.includes(match[2])) continue;
    const pid = Number(match[1]);
    try {
      const args = exec("/bin/ps", ["-p", String(pid), "-o", "args="], options);
      const route = args.match(/(?:^|\s)--proxy-pac-url=(?:"(http:\/\/127\.0\.0\.1:\d{1,5}\/proxy\.pac(?:\?v=2)?)"|(http:\/\/127\.0\.0\.1:\d{1,5}\/proxy\.pac(?:\?v=2)?)(?=\s|$))/);
      const readable = args.trim() === match[2] || args.trimStart().startsWith(`${match[2]} `);
      const uniqueRoute = (args.match(/(?:^|\s)--proxy-pac-url=/g) || []).length === 1;
      rows.push({ pid, readable, route: readable && uniqueRoute ? route?.[1] || route?.[2] || null : null });
    } catch { rows.push({ pid, readable: false, route: null }); }
    if (rows.length === 2) break;
  }
  return rows;
}

export async function openCodex({ env = process.env, home = os.homedir(), applicationsRoot, spawnImpl = spawn, platform = process.platform, predictionPacUrl = null, predictionApp = null, predictionExecutable = null, predictionProfile = null, imageHost = null,
  preparePredictionRoute, persistedPredictionRoute = false, onPredictionRoute = () => {}, onImageHost = () => {}, onExistingApp = () => {}, log = console.log,
  bundleOnly = false, onAppOpened = () => {},
  resolveWindowsApp = installedWindowsPredictionApp, windowsAppProcesses = windowsPredictionAppProcesses,
  macAppProcesses = macPredictionAppProcesses } = {}) {
  if (platform === "win32" && autoLaunchEnabled(env) && isPredictionPacUrl(predictionPacUrl)
    && typeof predictionApp === "string" && path.win32.isAbsolute(predictionApp)) {
    try {
      if (typeof predictionProfile !== "string" || !path.win32.isAbsolute(predictionProfile)
        || /[\0\r\n]/.test(predictionProfile) || !fs.existsSync(path.win32.join(predictionProfile, "Local State"))) {
        throw new Error("Verified Windows browser profile is unavailable; prediction launch was skipped");
      }
      const override = String(env.CODEX_ELECTRON_USER_DATA_PATH || "").trim();
      if (override && path.win32.resolve(override).toLowerCase() !== path.win32.normalize(predictionProfile).toLowerCase()) {
        throw new Error("Existing browser profile override differs from prediction trust; it was preserved");
      }
      const current = resolveWindowsApp({ env });
      if (path.win32.normalize(current.app).toLowerCase() !== path.win32.normalize(predictionApp).toLowerCase()) {
        throw new Error("Windows Codex App changed; prediction launch was skipped");
      }
      const running = windowsAppProcesses(current.app, { env });
      if (running.length) {
        if (running.length === 1 && running[0].readable && running[0].route === predictionPacUrl) {
          onPredictionRoute("verified");log(status("ok", "Codex already running"));return true;
        }
        if (running.length === 1 && running[0].readable && !running[0].route && persistedPredictionRoute) {
          onPredictionRoute("persisted");log(status("info", "Codex already running"));return true;
        }
        throw new Error("Running Codex App uses an old or unverified prediction route. Fully quit the App, then open it from its CCDX page; no process was stopped");
      }
      await preparePredictionRoute?.();
      const launched = await new Promise(resolve => {
        const child = spawnImpl(current.app, [`--user-data-dir=${predictionProfile}`, `--proxy-pac-url=${predictionPacUrl}`], {
          cwd: path.win32.dirname(current.app), env: { ...env, CODEX_ELECTRON_USER_DATA_PATH: predictionProfile },
          stdio: "ignore", detached: true, shell: false,
        });
        child.once("error", () => resolve(false));
        child.once("spawn", () => { child.unref(); resolve(true); });
      });
      if (!launched) { onPredictionRoute("unverified");log(status("warn", "Could not open the registered Codex App"));return false; }
      onAppOpened();
      await new Promise(resolve => setTimeout(resolve, 300));
      const actual = windowsAppProcesses(current.app, { env });
      const routeRetained = actual.length === 1 && actual[0].readable && actual[0].route === predictionPacUrl;
      onPredictionRoute(routeRetained ? "verified" : "unverified");
      log(status(routeRetained ? "info" : "warn", routeRetained
        ? "Codex opened"
        : "Codex launch requested, but the active App did not retain the current prediction route. Core adapter remains available"));
      return routeRetained;
    } catch (error) {
      onPredictionRoute("unverified");log(status("warn", `Optional Windows prediction launch skipped: ${error.message}`));
      return false;
    }
  }
  if (platform !== "darwin") {
    log(status("warn", "Auto-open needs macOS or Windows suggestion setup."));
    log(status("info", "Open Codex App to use this service."));
    return false;
  }

  if (!autoLaunchEnabled(env)) {
    log(status("info", "Auto-open is off. Open Codex from its Web UI page."));
    return false;
  }

  if (bundleOnly) {
    const opened = await tryOpen(["-b", CODEX_BUNDLE_ID], { spawnImpl });
    if (opened) onAppOpened();
    return opened;
  }

  const imageArgs = platform === "darwin" && imageHost?.env?.CODEX_CLI_PATH
    ? ["--env", "CODEX_CLI_PATH=" + imageHost.env.CODEX_CLI_PATH, "--env", "CCDX_IMAGE_HOST_SOURCE=ccdx_launch"] : [];
  if (imageArgs.length) log(status("info", "Image host configured for the next Codex launch and new chats; a running App is not restarted"));
  const pathOptions = { home, ...(applicationsRoot ? { applicationsRoot } : {}) };
  const imageApp = imageArgs.length && isAllowedCodexAppPath(imageHost.app, pathOptions) ? imageHost.app : null;
  const warnRunningImageApp = () => log(status("warn", "Codex is already running. If the image tool is missing, fully quit the App and start it through CCDX."));
  const extraArgs = isPredictionPacUrl(predictionPacUrl)
    && isAllowedCodexAppPath(predictionApp, pathOptions)
    ? ["--args", `--proxy-pac-url=${predictionPacUrl}`] : [];
  const executableFor = app => (app === predictionApp && predictionExecutable)
    || (app === imageApp && imageHost?.executable)
    || null;
  const inspectMacProcesses = app => {
    const executable = executableFor(app);
    const opts = {
      ...(home !== os.homedir() ? { home } : {}),
      ...(applicationsRoot ? { applicationsRoot } : {}),
      ...(executable ? { executable } : {}),
    };
    return Object.keys(opts).length ? macAppProcesses(app, opts) : macAppProcesses(app);
  };
  if (extraArgs.length) {
    let sawRunning = false;
    try {
      const running = inspectMacProcesses(predictionApp);
      if (running.length) {
        sawRunning = true;
        if (imageApp === predictionApp) warnRunningImageApp();
        if (imageArgs.length) onImageHost("existing_app");
        if (running.length === 1 && running[0].readable && running[0].route === predictionPacUrl) {
          onExistingApp({ app: predictionApp, pid: running[0].pid });
          onPredictionRoute("verified");log(status("ok", "Codex already running"));return true;
        }
        if (running.length === 1 && running[0].readable && !running[0].route && persistedPredictionRoute) {
          onExistingApp({ app: predictionApp, pid: running[0].pid });
          onPredictionRoute("persisted");log(status("info", "Codex already running"));return true;
        }
        throw new Error("Running Codex App uses an old or unverified prediction route. Fully quit the App, then open it from its CCDX page; no process was stopped");
      }
      await preparePredictionRoute?.();
      const effectiveImageArgs = imageApp === predictionApp ? imageArgs : [];
      if (!await tryOpen([predictionApp, ...effectiveImageArgs, ...extraArgs], { spawnImpl })) {
        if (imageArgs.length) onImageHost("unverified");
        onPredictionRoute("unverified");log(status("warn", "Could not open Codex App"));return false;
      }
      onAppOpened();
      if (imageArgs.length) onImageHost(effectiveImageArgs.length ? "applied" : "unverified");
      for (let attempt = 0; attempt < 10; attempt++) {
        const actual = inspectMacProcesses(predictionApp);
        if (actual.length === 1 && actual[0].readable && actual[0].route === predictionPacUrl) {
          onPredictionRoute("verified");log(status("info", "Codex opened"));return true;
        }
        if (actual.length) break;
        if (attempt < 9) await new Promise(resolve => setTimeout(resolve, 100));
      }
      onPredictionRoute("unverified");log(status("warn", "Codex launch requested, but the active App did not retain the current prediction route. Core adapter remains available"));
      return false;
    } catch (error) {
      if (imageArgs.length && !sawRunning) onImageHost("unverified");
      onPredictionRoute("unverified");log(status("warn", `Optional macOS prediction launch skipped: ${error.message}`));return false;
    }
  }
  let imageLaunchState = null;
  if (imageApp) {
    try {
      const running = inspectMacProcesses(imageApp);
      if (running.length) {
        warnRunningImageApp();
        imageLaunchState = "existing_app";
        if (running.length === 1 && Number.isSafeInteger(running[0].pid) && running[0].pid > 0) {
          onExistingApp({ app: imageApp, pid: running[0].pid });
        }
      } else {
        imageLaunchState = "applied";
      }
    } catch {
      imageLaunchState = "unverified";
      log(status("warn", "Could not check the running Codex App. If the image tool is missing, start the App through CCDX after quitting it."));
    }
  } else if (imageArgs.length) {
    imageLaunchState = "unverified";
  }
  const attempts = imageApp ? [[imageApp]] : launchAttempts({ home });
  for (const attempt of attempts) {
    const args = [...attempt, ...imageArgs, ...extraArgs];
    if (await tryOpen(args, { spawnImpl })) {
      onAppOpened();
      if (imageLaunchState) onImageHost(imageLaunchState);
      log(status("ok", "Codex opened"));
      return true;
    }
  }
  if (imageArgs.length) onImageHost("unverified");

  log(status("warn", "Could not find or open Codex App.\nChecked com.openai.codex, Codex.app and ChatGPT.app."));
  log(status("info", "Open Codex App to use this service."));
  log(status("info", "Download it from https://openai.com/codex"));
  return false;
}

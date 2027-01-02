import fs from "node:fs";
import path from "node:path";
import { PREDICTION_CERT_RENEW_WINDOW_DAYS, predictionPaths, predictionCertificateDirectory, readPredictionSettings,
  writePredictionSettings, assertPredictionProxyCompatible, assertCodexClosed, installedPredictionApp,
  predictionAppMatches, readPredictionCertificate, createPredictionCertificate, updatePredictionTrust,
  retiredCertificateHashes } from "./native-prediction-profile.mjs";
import { retirePredictionIntegration } from "./prediction-retirement.mjs";
import { networkRouteSnapshot } from "./network-route.mjs";
import { withFileLock } from "./lock.mjs";
import { windowsProxyText, windowsPredictionAppProcesses } from "./native-prediction-windows.mjs";
import { updatePredictionRoute } from "./native-prediction-route.mjs";
import { inspectPredictionEnvironment } from "./native-prediction-environment.mjs";
import { formatPredictionEnvironment } from "./native-prediction-state.mjs";
import { servicePreferences, userSettingsPath, writeServicePreference } from "./user-settings.mjs";
import { predictionDisplayPreference, writePredictionDisplayPreference } from "./prediction-preference.mjs";
import { atomicWriteFileSync } from "./atomic-file.mjs";
import { CODEX_BUNDLE_ID, isAllowedCodexAppPath } from "./codex-macos-app.mjs";

function hasAnyCredentialFile(directory) {
  for (const name of ["bridge.key", "bridge.pem", "ca.pem"]) {
    try {
      fs.lstatSync(path.join(directory, name));
      return true;
    } catch (error) {
      if (error?.code !== "ENOENT") return true;
    }
  }
  return false;
}

function removeRemnantCredentials(directory, baseDirectory) {
  const resolvedDir = path.resolve(directory);
  if (resolvedDir !== path.resolve(baseDirectory)) {
    fs.rmSync(resolvedDir, { recursive: true, force: true });
    return;
  }
  for (const name of ["bridge.key", "bridge.pem", "ca.pem"]) {
    fs.rmSync(path.join(resolvedDir, name), { force: true });
  }
}

function formatRemainingDays(daysRemaining) {
  if (daysRemaining < 1) return "less than 1 day";
  return `${daysRemaining} day${daysRemaining === 1 ? "" : "s"}`;
}

function environmentOptions(opts) {
  if (opts.now === undefined || typeof opts.now === "function") return opts;
  const timestamp = Number.isFinite(opts.now) ? new Date(opts.now).toISOString() : String(opts.now);
  return { ...opts, now: () => timestamp };
}

export async function runPredictionCommand(options = {}) {
  if (!options.action || ["status", "fix"].includes(options.action)) return runPredictionCommandUnlocked(options);
  if (!["darwin", "win32"].includes(options.platform || process.platform)) return runPredictionCommandUnlocked(options);
  const { settings } = predictionPaths(options);
  return withFileLock(`${settings}.lock`, () => runPredictionCommandUnlocked(options), { timeoutMs: 2000 });
}

async function runPredictionCommandUnlocked({ action = "status", env = process.env,
  platform = process.platform, output = console.log, resolveApp = installedPredictionApp,
  writeSettings = writePredictionSettings, runtimeSnapshot, repairRuntime, ...options } = {}) {
  const opts = { ...options, env, platform };
  const settings = readPredictionSettings(opts);
  if (action === "fix") {
    if (!settings.enabled) {
      output("Input suggestions are off. Nothing changed.\nTo enable: ccdx app codex prediction setup");
      return { status: "disabled", exitCode: 0 };
    }
    if (!repairRuntime) throw new Error("Start a CCDX version that supports suggestion repair.");
    const result = await repairRuntime();
    const prediction = result.prediction;
    output(`Prediction repair: ${result.status}; bridge: ${prediction.bridge}; candidate: ${prediction.candidate}`);
    if (prediction.environment) output(formatPredictionEnvironment(prediction.environment));
    if (result.status === "disabled") output("The running adapter has predictions off; no feature was enabled.");
    else if (result.status === "needs_service_restart") output("Node trust settings changed. Restart the CCDX service to apply them; no certificate or App was changed.");
    else if (result.status === "environment_preserved") output(`Network recheck failed; the existing bridge and routes were preserved. ${result.environment_error?.message || "Check ccdx app codex prediction status."}`);
    else if (prediction.bridge !== "running") output(prediction.reason || "Prediction bridge is unavailable; core service was not changed.");
    else if (prediction.environment?.status === "needs_app_relaunch") output("Network settings changed. The bridge uses the new snapshot, but the App may cache its earlier PAC. Fully quit Codex, then run ccdx; no App was restarted.");
    else if (prediction.client_route === "observed") output("Prediction configuration traffic observed. Visible suggestions still need an App-side check.");
    else if (result.app_route === "verified") output("App launch route verified. A visible suggestion still needs an App-side check.");
    else if (result.app_route === "closed") output("Bridge is ready. Run ccdx to open Codex with its prediction route.");
    else if (result.status === "route_unverified") output("Bridge is ready, but App route inspection was unavailable or ambiguous. Check ccdx app codex prediction status; no App was restarted.");
    else output("Bridge is ready, but the running App route is not verified. No App was restarted. Fully quit Codex, then run ccdx to attach the route.");
    return { ...result, exitCode: ["ready", "disabled"].includes(result.status) ? 0 : 1 };
  }
  if (action === "status") {
    output(`Native prediction preference: ${settings.enabled ? "on" : "off"} (new integrations: on)`);
    if (settings.enabled && !servicePreferences(opts).prediction_enabled) output("Prediction configuration adaptation: paused by the WebUI preference; trust and route are retained.");
    output("Uses the conversation's model.");
    if (settings.enabled && !predictionAppMatches(settings.app, { platform })) output("Codex App changed; bridge startup will recheck compatibility. Unsupported changes still require explicit setup.");
    if (settings.enabled && ["darwin", "win32"].includes(platform)) {
      try {
        const paths = predictionPaths({ ...opts, app: settings.app });
        const certificate = readPredictionCertificate(predictionCertificateDirectory(settings, paths), { ...opts, allowExpired: true });
        const expiryDate = certificate.expiresAt.slice(0, 10);
        if (settings.certificateHash && certificate.hash !== settings.certificateHash) {
          output("Warning: Prediction certificate does not match saved settings. Quit Codex and run ccdx app codex prediction setup.");
        } else if (certificate.expired) {
          output(`Warning: Prediction certificate expired on ${expiryDate}. Quit Codex and run ccdx app codex prediction setup.`);
        } else if (certificate.expiringSoon) {
          output(`Warning: Prediction certificate expires on ${expiryDate} (${formatRemainingDays(certificate.daysRemaining)} remaining). Quit Codex and run ccdx app codex prediction setup.`);
        } else {
          output(`Prediction certificate: valid until ${expiryDate} (${formatRemainingDays(certificate.daysRemaining)} remaining).`);
        }
      } catch (error) {
        if (error?.code === "ENOENT") {
          output("Warning: Prediction certificate files are missing. Quit Codex and run ccdx app codex prediction setup.");
        } else {
          const reason = error?.message || "could not be read";
          output(/ccdx app codex prediction setup/i.test(reason)
            ? `Warning: ${reason}`
            : `Warning: Prediction certificate could not be read (${reason}). Quit Codex and run ccdx app codex prediction setup.`);
        }
      }
    }
    const pendingRetired = retiredCertificateHashes(settings);
    if (pendingRetired.length > 0) {
      const fix = settings.enabled ? "ccdx app codex prediction setup" : "ccdx app codex prediction remove";
      const count = pendingRetired.length;
      output(`Warning: ${count} superseded prediction certificate trust ${count === 1 ? "record still needs" : "records still need"} cleanup. Quit Codex and run ${fix}.`);
    }
    if (runtimeSnapshot) {
      try {
        const runtime = (await runtimeSnapshot())?.client_integrations?.prediction;
        if (runtime) {
          output(`Bridge: ${runtime.bridge}; client route: ${runtime.client_route}; visible candidate: ${runtime.candidate}`);
          if (runtime.launch_route) output(`App launch route: ${runtime.launch_route}; persistent route: ${runtime.persistence || "unknown"}`);
          if (runtime.recovery) output(`Bridge recovery: ${runtime.recovery.recovered} recovered; ${runtime.recovery.attempts}/3 attempts used`);
          if (runtime.reason) output(runtime.reason);
          if (runtime.environment) output(formatPredictionEnvironment(runtime.environment));
          for (const [name, event] of Object.entries(runtime.configuration || {})) output(`${name}: HTTP ${event.status}${event.modified ? " (local compatibility)" : " (upstream)"}`);
        } else output("Runtime prediction state: unavailable; status is a saved preference, not proof of a visible suggestion.");
      } catch { output("Runtime prediction state: unavailable; start ccdx and check again."); }
    }
    return settings;
  }
  if (!["on", "off"].includes(action)) throw new Error("Choose prediction on, off, status or fix.");
  if (!["darwin", "win32"].includes(platform)) throw new Error("Native prediction setup supports macOS and Windows only; no configuration changed");
  let paths = predictionPaths({ ...opts, app: settings.app });
  if (action === "off") {
    // Disable the response overlay first, even when App-owned trust is busy.
    if (settings.enabled) writeSettings({ ...settings, enabled: false }, opts);
    const pendingRetired = retiredCertificateHashes(settings);
    let missingCertificate = false;
    if ((settings.certificateHash || pendingRetired.length) && settings.store) {
      try {
        assertCodexClosed(opts);
        await updatePredictionRoute({ ...paths, remove: true, assertClosed: () => assertCodexClosed(opts) });
        if (settings.certificateHash) {
          let certificate = null;
          try {
            certificate = readPredictionCertificate(predictionCertificateDirectory(settings, paths), { ...opts, allowExpired: true });
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
            missingCertificate = true;
          }
          if (certificate) {
            if (certificate.hash !== settings.certificateHash) throw new Error("Prediction certificate changed; trust cleanup was skipped");
            await updatePredictionTrust(settings.store, certificate, { remove: true });
          } else {
            await updatePredictionTrust(settings.store, null, { remove: true, priorHash: settings.certificateHash });
          }
        }
        for (const priorHash of pendingRetired) {
          if (priorHash === settings.certificateHash) continue;
          await updatePredictionTrust(settings.store, null, { remove: true, priorHash });
        }
        if (missingCertificate) {
          removeRemnantCredentials(predictionCertificateDirectory(settings, paths), paths.directory);
        }
      } catch (error) {
        output(`Predictions disabled. ${error.message}. Quit Codex and run ccdx app codex prediction remove again to finish cleanup.`);
        return { ...settings, enabled: false, cleanupPending: true };
      }
    } else {
      try {
        const credentialDirectory = predictionCertificateDirectory(settings, paths);
        if (settings.credentialsDirectory || hasAnyCredentialFile(credentialDirectory)) {
          let incomplete = false;
          try {
            readPredictionCertificate(credentialDirectory, { ...opts, allowExpired: true });
          } catch (error) {
            if (error?.code === "ENOENT") incomplete = true;
          }
          if (incomplete) {
            assertCodexClosed(opts);
            missingCertificate = true;
            removeRemnantCredentials(credentialDirectory, paths.directory);
          }
        }
      } catch (error) {
        output(`Predictions disabled. ${error.message}. Quit Codex and run ccdx app codex prediction remove again to finish cleanup.`);
        return { ...settings, enabled: false, cleanupPending: true };
      }
    }
    const { store, certificateHash, app, credentialsDirectory, retiredCertificateHashes: retired, ...disabled } = settings;
    const clearCredentialsDirectory = missingCertificate && Boolean(credentialsDirectory);
    const next = {
      ...disabled,
      enabled: false,
      ...(!clearCredentialsDirectory && credentialsDirectory ? { credentialsDirectory } : {}),
      ...(platform === "win32" && app ? { app } : {}),
    };
    // Retain the verified Windows profile binding, not its certificate trust.
    // An earlier direct launch can have created a second initialized profile.
    if (store || certificateHash || retired || clearCredentialsDirectory || (app && platform !== "win32")) {
      writeSettings(next, opts);
    }
    try { retirePredictionIntegration(opts); }
    catch (error) { output(`Legacy prediction cleanup skipped: ${error.message}`); }
    output("Native predictions off. Restart Codex to clear cached predictions and its temporary route.");
    return next;
  }
  assertCodexClosed(opts);
  inspectPredictionEnvironment(environmentOptions(opts));
  const app = await resolveApp({ ...opts, ...(platform === "win32" && settings.app?.profile ? { preferredProfile: settings.app.profile } : {}) });
  paths = predictionPaths({ ...opts, app });
  if (settings.store && settings.store !== paths.store) throw new Error("Codex profile changed; disable the previous profile before enabling another");
  let certificate, previous = null, missingPriorHash = null, generated = false;
  let credentialsDirectory = predictionCertificateDirectory(settings, paths);
  try {
    certificate = readPredictionCertificate(credentialsDirectory, { ...opts, renewWithinDays: PREDICTION_CERT_RENEW_WINDOW_DAYS });
    if (settings.certificateHash && certificate.hash !== settings.certificateHash) {
      throw new Error("Existing prediction certificate changed; it was preserved");
    }
  }
  catch (error) {
    if (error.code !== "ENOENT" && !error.message.includes("needs renewal")) throw error;
    if (settings.certificateHash) {
      try {
        previous = readPredictionCertificate(credentialsDirectory, { ...opts, allowExpired: true });
      } catch (previousError) {
        if (previousError?.code !== "ENOENT") throw previousError;
        previous = null;
        missingPriorHash = settings.certificateHash;
      }
      if (previous && previous.hash !== settings.certificateHash) {
        throw new Error("Existing prediction certificate changed; it was preserved");
      }
    }
    fs.mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
    credentialsDirectory = fs.mkdtempSync(path.join(paths.directory, "credentials-"));
    generated = true;
    try { certificate = createPredictionCertificate(credentialsDirectory, opts); }
    catch (failure) { fs.rmSync(credentialsDirectory, { recursive: true, force: true }); throw failure; }
  }
  const supersededHash = previous && previous.hash !== certificate.hash ? previous.hash
    : missingPriorHash && missingPriorHash !== certificate.hash ? missingPriorHash
      : null;
  const pendingRetired = [
    ...new Set([
      ...retiredCertificateHashes(settings).filter((hash) => hash !== certificate.hash),
      ...(supersededHash ? [supersededHash] : []),
    ]),
  ];
  const committed = { version: 1, enabled: true, app, store: paths.store, certificateHash: certificate.hash, credentialsDirectory,
    ...(Number.isInteger(settings.bridgePort) ? { bridgePort: settings.bridgePort } : {}) };
  const staged = pendingRetired.length
    ? { ...committed, retiredCertificateHashes: pendingRetired }
    : committed;
  let trustAdded = false;
  const previousSettings = fs.existsSync(paths.settings) ? fs.readFileSync(paths.settings) : null;
  try {
    // Add the new trust before committing activation; retain the old record
    // until the commit succeeds so a failed write cannot break an existing setup.
    trustAdded = await updatePredictionTrust(
      paths.store,
      certificate,
      missingPriorHash ? { priorHash: missingPriorHash, preservePrior: true } : undefined,
    );
    writeSettings(staged, opts);
    writePredictionDisplayPreference(true, opts);
  }
  catch (error) {
    if (trustAdded) await updatePredictionTrust(paths.store, certificate, { remove: true }).catch(() => {});
    if (generated) fs.rmSync(credentialsDirectory, { recursive: true, force: true });
    if (previousSettings !== null) atomicWriteFileSync(paths.settings, previousSettings);
    else if (fs.existsSync(paths.settings)) fs.unlinkSync(paths.settings);
    throw error;
  }
  if (supersededHash) {
    const previousDirectory = predictionCertificateDirectory(settings, paths);
    if (previousDirectory !== paths.directory && previousDirectory !== credentialsDirectory) {
      fs.rmSync(previousDirectory, { recursive: true, force: true });
    }
  }
  if (pendingRetired.length) {
    const remaining = [...pendingRetired];
    try {
      while (remaining.length) {
        const hash = remaining[0];
        if (previous && hash === previous.hash) {
          await updatePredictionTrust(paths.store, previous, { remove: true });
        } else {
          await updatePredictionTrust(paths.store, null, { remove: true, priorHash: hash });
        }
        remaining.shift();
      }
      writeSettings(committed, opts);
    } catch (error) {
      if (remaining.length !== pendingRetired.length) {
        try { writeSettings({ ...committed, retiredCertificateHashes: remaining }, opts); } catch {}
      }
      throw error;
    }
  }
  try { retirePredictionIntegration(opts); }
  catch (error) { output(`Legacy prediction cleanup skipped: ${error.message}`); }
  if (!servicePreferences(opts).prediction_enabled) writeServicePreference("prediction_enabled", true, opts);
  output("Native predictions on. Restart ccdx to launch Codex with the local bridge.");
  output("Only chatgpt.com and ab.chatgpt.com use the App-only route. Their HTTPS traffic is decrypted locally; only prediction configuration is changed. No credentials are stored, no system certificate is installed, and client program files are unchanged.");
  output("Existing official prediction configuration is preserved. The conversation's model generates predictions through your configured CCDX API.");
  return committed;
}

function isSamePredictionApp(current, saved, { platform, home, applicationsRoot }) {
  if (!current?.app) return false;
  if (current.app === saved?.app) return platform !== "win32" || current.profile === saved?.profile;
  if (platform === "win32") return Boolean(current.family && current.family === saved?.family && current.profile === saved?.profile);
  // On macOS, verified com.openai.codex bundles (e.g. ChatGPT.app <-> Codex.app
  // or /Applications <-> ~/Applications) share the same Chromium profile store.
  const locationOpts = { home, ...(applicationsRoot ? { applicationsRoot } : {}) };
  return current.bundleId === CODEX_BUNDLE_ID
    && (!saved?.bundleId || saved.bundleId === CODEX_BUNDLE_ID)
    && isAllowedCodexAppPath(current.app, { ...locationOpts, verified: true })
    && isAllowedCodexAppPath(saved?.app, { ...locationOpts, verified: saved?.bundleId === CODEX_BUNDLE_ID });
}

async function recheckPredictionApp({ settings, opts, platform, resolveApp, warning, expectedApp = null }) {
  if (predictionAppMatches(settings.app, { platform }) && (!expectedApp || settings.app?.app === expectedApp)) {
    return { changed: false, app: settings.app };
  }
  const current = await (resolveApp || installedPredictionApp)({ ...opts,
    ...(platform === "win32" && settings.app?.profile ? { preferredProfile: settings.app.profile } : {}) });
  if (!isSamePredictionApp(current, settings.app, { platform, home: opts.home, applicationsRoot: opts.applicationsRoot })) {
    throw new Error("Codex App identity/profile changed; run ccdx app codex prediction setup after quitting it to recheck compatibility");
  }
  const nextPaths = predictionPaths({ ...opts, app: current });
  if (settings.store && (settings.store !== nextPaths.store || !fs.existsSync(nextPaths.store))) {
    throw new Error("Prediction profile trust is unavailable; run ccdx app codex prediction setup after quitting Codex");
  }
  const settingsFile = predictionPaths(opts).settings;
  await withFileLock(`${settingsFile}.lock`, () => {
    const latest = readPredictionSettings(opts);
    if (JSON.stringify(latest) !== JSON.stringify(settings)) throw new Error("Prediction setup changed during App compatibility recheck");
    writePredictionSettings({ ...latest, app: current }, opts);
  }, { timeoutMs: 2000 });
  settings.app = current;
  warning("Codex App compatibility rechecked; prediction port and trust were preserved");
  return { changed: true, app: current };
}

export async function startNativePrediction({ env = process.env, platform = process.platform,
  warning = () => {}, state, ...options } = {}) {
  const opts = { ...options, env, platform };
  if (options.autoSetup === true && ["darwin", "win32"].includes(platform)
    && !fs.existsSync(predictionPaths(opts).settings) && servicePreferences(opts).prediction_enabled && predictionDisplayPreference(opts).enabled) {
    await runPredictionCommand({ ...opts, action: "on", output: warning });
  }
  let settings = readPredictionSettings(opts);
  if (settings.displayPending && options.autoSetup === true) {
    try {
      writePredictionDisplayPreference(servicePreferences(opts).prediction_enabled, opts);
      settings = { ...settings, displayPending: false };writePredictionSettings(settings, opts);
    } catch (error) { if (!/Quit Codex/.test(error.message)) throw error; }
  }
  state?.configure(settings.enabled);
  if (!settings.enabled) return null;
  if (!["darwin", "win32"].includes(platform)) throw new Error("Native predictions were skipped: unsupported platform");
  const environment = options.environment || inspectPredictionEnvironment(environmentOptions(opts));
  state?.environment(environment.summary);
  const network = environment.network;
  let networkRoute = network.networkRoute;
  if (settings.bridgePort !== undefined
    && (!Number.isInteger(settings.bridgePort) || settings.bridgePort < 1024 || settings.bridgePort > 65535)) {
    throw new Error("Saved prediction bridge port is invalid; no route was replaced");
  }
  if (options.expectedPort !== undefined && settings.bridgePort !== options.expectedPort) throw new Error("Prediction route changed; automatic recovery was skipped");
  if (!predictionAppMatches(settings.app, { platform })) {
    await recheckPredictionApp({ settings, opts, platform, resolveApp: options.resolveApp, warning });
  }
  const paths = predictionPaths({ ...opts, app: settings.app });
  if (settings.store !== paths.store || !fs.existsSync(paths.store)) throw new Error("Prediction profile trust is unavailable; run ccdx app codex prediction setup after quitting Codex");
  const certificate = readPredictionCertificate(predictionCertificateDirectory(settings, paths), opts);
  if (certificate.hash !== settings.certificateHash) throw new Error("Prediction certificate changed; setup must be checked again");
  if (certificate.expiringSoon) {
    warning(`Prediction certificate expires on ${certificate.expiresAt.slice(0, 10)} (${formatRemainingDays(certificate.daysRemaining)} remaining). Quit Codex and run ccdx app codex prediction setup.`);
  }
  const [{ startPredictionTransport }, { applyNativePredictionOverlay, normalizeStatsigRequest }, { createProxyAgent }] = await Promise.all([
    import("./native-prediction-transport.mjs"), import("./native-prediction-overlay.mjs"),
    import("./proxy-tunnel.mjs"),
  ]);
  // An in-memory switch is refreshed independently of request bodies and never
  // touches the model path. A failed read turns off this optional overlay.
  let enabled = servicePreferences(opts).prediction_enabled, preferenceRevision;
  const preferenceFiles = [paths.settings, userSettingsPath(opts)];
  const syncPreference = () => {
    try {
      const revision = preferenceFiles.map(file => {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":") : "missing";
      }).join(";");
      if (revision === preferenceRevision) return;
      const configured = readPredictionSettings(opts).enabled;
      enabled = configured && servicePreferences(opts).prediction_enabled;
      state?.configure(configured);
      preferenceRevision = revision;
    } catch { enabled = false;preferenceRevision = undefined; }
  };
  syncPreference();
  const watchers = [];
  for (const dir of new Set(preferenceFiles.map(file => path.dirname(file)))) {
    try {
      const watcher = fs.watch(dir, { persistent: false }, () => syncPreference());
      watcher.on?.("error", () => {});
      watchers.push(watcher);
    } catch { /* Fall back to bounded polling when directory watching is unavailable. */ }
  }
  const timer = setInterval(syncPreference, 10_000);
  timer.unref();
  const stopPreferenceMonitor = () => {
    clearInterval(timer);
    for (const watcher of watchers.splice(0)) {
      try { watcher.close(); } catch {}
    }
  };
  let transport;
  let windowsNetwork;
  try {
    if (network.settings) {
      const { startWindowsPredictionNetwork } = await import("./windows-prediction-network.mjs");
      windowsNetwork = await startWindowsPredictionNetwork({ settings: network.settings, env, onFailure(error) {
        stopPreferenceMonitor();state?.unavailable(error);void transport?.close();
      } });
      // Automatic detection enabled does not prove a company PAC exists.
      // A native "not found" result retains the configured static/direct route.
      if (windowsNetwork.script === null) {
        windowsNetwork.close();windowsNetwork = null;
        networkRoute = assertPredictionProxyCompatible({ env, systemProxy: windowsProxyText({ ...network.settings, autoDetect: false, pac: null }) });
      }
    }
    transport = await startPredictionTransport({ ...certificate, enabled: () => enabled,
      listenPort: settings.bridgePort || 0,
      networkRoute, agent: networkRoute?.https ? createProxyAgent(networkRoute) : undefined,
      ...(windowsNetwork ? { requestImpl: windowsNetwork.requestImpl, pacImpl: windowsNetwork.pac } : {}),
      onEvent: (event) => state?.event(event),
      overlay: ({ host, pathname, status, body, enabled }) => {
        const result = applyNativePredictionOverlay({ hostname: host, pathname, statusCode: status, body, enabled });
        return result.changed ? { body: result.body, status: result.statusCode } : { official: result.official };
      },
      normalizeRequest: (parsed) => {
        const result = normalizeStatsigRequest({ hostname: "ab.chatgpt.com", pathname: "/v1/initialize", body: JSON.stringify(parsed), enabled });
        return result.changed ? JSON.parse(result.body) : parsed;
      },
    });
    if (settings.bridgePort === undefined) {
      await withFileLock(`${paths.settings}.lock`, () => {
        const current = readPredictionSettings(opts);
        if (!current.enabled || current.certificateHash !== settings.certificateHash || current.store !== settings.store
          || (current.bridgePort !== undefined && current.bridgePort !== transport.port)) {
          throw new Error("Prediction setup changed during startup; no saved route was replaced");
        }
        settings = { ...current, bridgePort: transport.port };
        writePredictionSettings(settings, opts);
      }, { timeoutMs: 2000 });
    }
  } catch (error) {
    stopPreferenceMonitor();await transport?.close();windowsNetwork?.close();
    if (error.code === "EADDRINUSE" && settings.bridgePort !== undefined) {
      error.message = `Saved prediction port ${settings.bridgePort} is already in use; it was not replaced. Native predictions are unavailable; the core adapter remains available`;
    }
    throw error;
  }
  state?.running(windowsNetwork ? { source: "system", type: "auto", bypass_rules: null, proxy_credentials: false } : networkRouteSnapshot(networkRoute));
  let routeProcessId = null;
  return {
    get app() { return settings.app.app; },
    get executable() { return settings.app.executable; },
    ...(platform === "win32" ? { profile: paths.profile } : {}),
    pacUrl: transport.pacUrl,
    enabled() { return enabled; },
    setActive(value) { enabled = value === true && readPredictionSettings(opts).enabled;return enabled; },
    appCurrent() { return predictionAppMatches(settings.app, { platform }); },
    async refreshApp({ expectedApp = null } = {}) {
      const baseline = readPredictionSettings(opts);
      if (!baseline.enabled || baseline.certificateHash !== settings.certificateHash || baseline.store !== settings.store
        || (baseline.bridgePort !== undefined && baseline.bridgePort !== transport.port)) {
        throw new Error("Prediction setup changed; automatic App refresh was skipped");
      }
      const result = await recheckPredictionApp({ settings: baseline, opts, platform, resolveApp: options.resolveApp, warning, expectedApp });
      settings = baseline;
      return result;
    },
    inspectEnvironment() {
      const next = inspectPredictionEnvironment(environmentOptions(opts));
      return { changed: next.networkKey !== environment.networkKey, requiresServiceRestart: next.trustKey !== environment.trustKey, next };
    },
    routeProcessId() { return routeProcessId; },
    healthy() { return transport.healthy() && (!windowsNetwork || windowsNetwork.healthy()); },
    async inspectRoute() {
      const inspect = options.inspectAppProcesses || (platform === "win32" ? windowsPredictionAppProcesses
        : (await import("./launcher.mjs")).macPredictionAppProcesses);
      const rows = inspect(settings.app.app, { ...opts, executable: settings.app.executable });
      routeProcessId = rows.length === 1 && rows[0].readable ? rows[0].pid : null;
      const route = rows.length === 0 ? "closed" : rows.length !== 1 || !rows[0].readable ? "unverified"
        : rows[0].route === transport.pacUrl ? "verified" : "missing";
      state?.launch(route);
      return route;
    },
    async prepareRoute() {
      try {
        const direct = !windowsNetwork && !networkRoute?.http && !networkRoute?.https;
        if (!direct) {
          // A profile previously configured on a direct network must not pin
          // that local PAC after the environment switches to company routing.
          await updatePredictionRoute({ ...paths, remove: true, assertClosed: () => assertCodexClosed(opts) });
        }
        const result = await updatePredictionRoute({ ...paths, pacUrl: transport.pacUrl, direct,
          assertClosed: () => assertCodexClosed(opts) });
        state?.persistence(result);
        if (result.status === "preserved") warning(`Prediction route persistence skipped: ${result.reason}`);
        return result;
      } catch (error) {
        state?.persistence({ status: "pending" });
        if (!error.message.startsWith("Quit Codex App")) warning(`Prediction route persistence deferred: ${error.message}`);
        return { status: "pending" };
      }
    },
    args: [...(platform === "win32" ? [`--user-data-dir=${paths.profile}`] : []), `--proxy-pac-url=${transport.pacUrl}`],
    async close() { stopPreferenceMonitor(); await transport.close(); windowsNetwork?.close(); state?.stopped(); },
  };
}

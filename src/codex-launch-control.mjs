import { prepareImageHostLaunch } from "./codex-image-host-launch.mjs";
import { imageSetupSummary } from "./image-setup.mjs";
import { openCodex } from "./launcher.mjs";
import { installedPredictionApp } from "./native-prediction-app.mjs";
import { inspectCodexApp, controlCodexApp } from "./codex-app-control.mjs";
import { predictionControlSnapshot } from "./prediction-control.mjs";
import { predictionPaths, readPredictionSettings, writePredictionSettings } from "./native-prediction-profile.mjs";
import { servicePreferences } from "./user-settings.mjs";
import { runPredictionOperation } from "./prediction-operations.mjs";
import { withFileLock } from "./lock.mjs";
import { isPredictionPacUrl } from "./prediction-pac.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const publicAppState = value => ({ status: value.status, ...(value.host ? { host: value.host } : {}),
  ...(value.tool_registration ? { tool_registration: value.tool_registration } : {}),
  ...(value.prediction_route ? { prediction_route: value.prediction_route } : {}),
  ...(typeof value.needs_restart === "boolean" ? { needs_restart: value.needs_restart } : {}) });

async function applyPendingPrediction(options, nativeOperation) {
  try {
    if (!readPredictionSettings(options).displayPending) return true;
    const enabled = servicePreferences(options).prediction_enabled;
    const result = await nativeOperation("display", { ...options, enabled, requireClosed: true });
    if (result?.pending !== false) return false;
    return await withFileLock(`${predictionPaths(options).settings}.lock`, () => {
      const current = readPredictionSettings(options);
      if (!current.displayPending) return true;
      if (servicePreferences(options).prediction_enabled !== enabled) return false;
      writePredictionSettings({ ...current, displayPending: false }, options);return true;
    });
  } catch { return false; }
}

async function isRunningAppImageHostConnected({ state, inspect, app, executable = null, predictionPacUrl = null, options }) {
  const snapshot = state?.snapshot?.();
  if (!snapshot?.connected || !app) return false;
  try {
    const current = await inspect(app, snapshot.hosts || [], {
      ...options,
      ...(executable ? { executable } : {}),
      predictionPacUrl,
    });
    return current?.status === "running" && current.host === "connected";
  } catch {
    return false;
  }
}

async function openCodexWithAvailableIntegrations({ options, platform, integration, state, host, port, image, prediction, prepare, launch, inspect, appControl, nativeOperation }) {
  const env = { ...(options.env || process.env), CCDX_AUTO_LAUNCH: "1" };
  let imageHost = null, native = null;
  if (image.enabled && image.configured && image.selected_available) {
    try { imageHost = await prepare({ ...options, env, host, port }); }
    catch { /* Open without the image host if it cannot be prepared. */ }
  }
  try {
    native = await integration?.start({ autoSetup: false, recheckApp: true, ...(imageHost?.app ? { expectedApp: imageHost.app } : {}) });
    if (native && (native.appCurrent?.() === false || !isPredictionPacUrl(native.pacUrl))) native = null;
    await native?.prepareRoute?.();
  } catch { native = null; }
  if (native?.pacUrl && imageHost && native.app && imageHost.app && native.app !== imageHost.app) imageHost = null;
  const displayReady = await applyPendingPrediction(options, nativeOperation);
  let imagePending = image.enabled && !imageHost;
  let predictionPending = !displayReady || prediction.enabled && !native?.pacUrl;
  let opened = false, reusedRunningApp = false, activatedExisting = false, existingApp = null;
  const targetApp = native?.app || imageHost?.app;
  const targetExecutable = (targetApp && targetApp === native?.app ? native?.executable : null)
    || (targetApp && targetApp === imageHost?.app ? imageHost?.executable : null)
    || null;
  const checkRunningImageHost = () => isRunningAppImageHostConnected({
    state,
    inspect,
    app: targetApp,
    executable: targetExecutable,
    predictionPacUrl: native?.pacUrl,
    options,
  });
  if (imageHost || native?.pacUrl) {
    let accepted = false, route, imageLaunch;
    opened = await launch({
      env,
      ...(options.home ? { home: options.home } : {}),
      ...(options.applicationsRoot ? { applicationsRoot: options.applicationsRoot } : {}),
      platform,
      imageHost,
      predictionPacUrl: native?.pacUrl,
      predictionApp: native?.app,
      ...(targetExecutable ? { predictionExecutable: targetExecutable } : {}),
      predictionProfile: native?.profile,
      preparePredictionRoute: () => native?.prepareRoute?.(),
      onAppOpened: () => { accepted = true; },
      onExistingApp: value => { existingApp = value; },
      onImageHost: value => { imageLaunch = value; },
      onPredictionRoute: value => {
        route = value;
        integration?.launched?.(value);
      },
    });
    if (native && route !== "verified" && route !== "persisted") {
      predictionPending ||= prediction.enabled || native.enabled?.() === true;
    }
    if (accepted) opened = true;
    if (opened && (imageLaunch === "existing_app" || (!accepted && (route === "verified" || route === "persisted")))) {
      reusedRunningApp = true;
    }
    if (opened && imageHost && imageLaunch !== "applied") {
      if (!await checkRunningImageHost()) imagePending = true;
    }
    if (reusedRunningApp && !accepted) {
      let activateTarget = existingApp;
      if ((!activateTarget?.app || !Number.isSafeInteger(activateTarget.pid) || activateTarget.pid <= 0) && targetApp) {
        try {
          const current = await inspect(targetApp, state?.snapshot?.()?.hosts || [], {
            ...options,
            ...(targetExecutable ? { executable: targetExecutable } : {}),
            predictionPacUrl: native?.pacUrl,
          });
          if (current?.status === "running" && Number.isSafeInteger(current.pid) && current.pid > 0) {
            activateTarget = { app: targetApp, pid: current.pid };
          }
        } catch { /* Activation stays unconfirmed when process inspection fails. */ }
      }
      if (activateTarget?.app && Number.isSafeInteger(activateTarget.pid) && activateTarget.pid > 0) {
        try {
          activatedExisting = await appControl(activateTarget.app, activateTarget.pid, "activate", options) === "sent";
        } catch {
          activatedExisting = false;
        }
      }
      if (!activatedExisting) {
        return {
          status: "focus_unavailable",
          ...(imagePending ? { image_pending: true } : {}),
          ...(predictionPending ? { prediction_pending: true } : {}),
        };
      }
    }
  }
  if (!opened) {
    opened = await launch({ env, ...(options.home ? { home: options.home } : {}), platform, bundleOnly: true });
    if (!opened) return { status: "open_failed" };
    imagePending = image.enabled && !(imageHost && await checkRunningImageHost());
    predictionPending ||= prediction.enabled || native?.enabled?.() === true;
  }
  if (reusedRunningApp && !imagePending && !predictionPending) {
    return { status: "already_connected" };
  }
  return {
    status: imagePending || predictionPending ? "opened_with_pending" : "opened_new_chat_required",
    ...(imagePending ? { image_pending: true } : {}),
    ...(predictionPending ? { prediction_pending: true } : {}),
  };
}

export async function controlCodexLaunch(operation, { intent = "image", integration, state, host, port, models = [],
  prepare = prepareImageHostLaunch, launch = openCodex, readSummary = imageSetupSummary,
  readPrediction = predictionControlSnapshot, nativeOperation = runPredictionOperation,
  discover = installedPredictionApp, inspect = inspectCodexApp, appControl = controlCodexApp,
  confirmed = false, configureClient = true, wait = sleep, now = Date.now, quitTimeoutMs = 10000, ...options } = {}) {
  if (!["check", "repair", "open", "focus", "restart"].includes(operation) || !["image", "prediction", "app"].includes(intent)) throw new Error("Unknown Codex App control");
  if (operation === "restart" && confirmed !== true) throw new Error("Confirm that restarting Codex can interrupt its running tasks");
  const platform = options.platform || process.platform;
  let image, prediction;
  try { image = readSummary({ ...options, models }); }
  catch { image = { enabled: servicePreferences(options).image_enabled, configured: false, selected_available: false, availability: "unavailable" }; }
  try { prediction = readPrediction(options); }
  catch { prediction = { enabled: false, configured: false, status: "unavailable" }; }
  if (operation === "open" && intent === "app" && platform === "darwin") {
    if (configureClient) await integration?.configure();
    return openCodexWithAvailableIntegrations({ options, platform, integration, state, host, port, image, prediction, prepare, launch, inspect, appControl, nativeOperation });
  }
  const runtime = () => state?.snapshot();
  const inspectApp = async (app, executable = null) => {
    const current = await inspect(app, runtime()?.hosts || [], { ...options, ...(executable ? { executable } : {}), predictionPacUrl: integration?.pacUrl?.() });
    if (current.status === "running") {
      const imagePending = image.enabled && image.configured && image.selected_available && current.host !== "connected";
      const predictionPending = prediction.display_pending || prediction.configured && prediction.enabled && current.prediction_route !== "verified";
      current.needs_restart = Boolean(imagePending || predictionPending);
    }
    return current;
  };
  if (operation === "check") {
    let app = { status: platform === "darwin" ? "unknown" : "unsupported" };
    if (platform === "darwin") try { const found = await discover(options);app = await inspectApp(found.app, found.executable); } catch { /* Unknown is not stopped. */ }
    return { status: "checked", app: publicAppState(app), prediction, image: { enabled: image.enabled, availability: image.availability } };
  }
  if (operation === "focus") {
    if (platform !== "darwin") return { status: "unsupported", app: { status: "unsupported" } };
    let app, current;
    try { const found = await discover(options);app = found.app;current = await inspectApp(app, found.executable); }
    catch { return { status: "app_check_failed", app: { status: "unknown" } }; }
    if (current.status !== "running") return { status: "app_not_running", app: publicAppState(current) };
    let result;
    try { result = await appControl(app, current.pid, "activate", options); }
    catch { return { status: "focus_unavailable", app: { status: "unknown" } }; }
    return { status: result === "sent" ? "focused" : "focus_unavailable", app: result === "sent" ? publicAppState(current) : { status: "unknown" } };
  }
  if (!integration) throw new Error("Start CCDX before opening Codex from this control");
  if (intent === "image" && !image.enabled) throw new Error("Enable images before repairing image access");
  if (intent === "prediction" && !prediction.configured && !prediction.display_pending) throw new Error("Enable predictions before opening Codex");
  const env = { ...(options.env || process.env), CCDX_AUTO_LAUNCH: "1" };
  if (configureClient) await integration.configure();
  let imageHost = null, imagePrepFailed = false, imageWarning = intent === "prediction" && image.enabled && (!image.configured || !image.selected_available);
  if (image.enabled && (intent !== "app" || image.configured && image.selected_available)) {
    try { imageHost = await prepare({ ...options, env, host, port }); }
    catch (error) { if (intent === "image") throw error;imageWarning = true;imagePrepFailed = true; }
    if (!imageHost) { if (intent === "image") return { status: "unsupported", prepared: false };imageWarning = true;imagePrepFailed = true; }
  }
  let app = imageHost?.app, executable = imageHost?.executable || null;
  if (!app) {
    try {
      const found = await discover(options);
      app = found.app;executable = found.executable || null;
    } catch { return { status: "app_check_failed", prepared: false }; }
  }
  let current;
  try { current = await inspectApp(app, executable); } catch { return { status: "app_check_failed", prepared: true }; }
  if (current.status === "unsupported") return { status: "unsupported", prepared: true };
  if (current.status === "multiple") return { status: "multiple_apps", prepared: true, app: publicAppState(current) };
  if (!["running", "stopped"].includes(current.status)) return { status: "app_check_failed", prepared: true };
  if (operation !== "restart" && current.status === "running") return { status: current.needs_restart ? "needs_app_relaunch" : "already_connected",
    prepared: true, runtime: runtime(), app: publicAppState(current) };
  if (operation === "repair") return { status: "prepared", prepared: true, runtime: runtime(), app: publicAppState(current) };
  if (operation === "restart" && intent === "image" && (!image.configured || !image.selected_available)) return { status: "image_unavailable", prepared: true, app: publicAppState(current) };
  if (operation === "restart" && current.status === "running" && !current.needs_restart) return { status: "already_connected", prepared: true, app: publicAppState(current) };
  // Never lose a currently connected image host due to a failed preparation.
  if (imagePrepFailed && current.status === "running" && current.host === "connected") return { status: "image_unavailable", prepared: true, app: publicAppState(current) };
  let native = null;
  try { native = await integration.start({ autoSetup: intent !== "app", recheckApp: true, expectedApp: app }); }
  catch (error) { if (intent !== "app") throw error; }
  if (native?.appCurrent?.() === false) native = null;
  if (intent !== "app" && prediction.status === "unavailable") return { status: "prediction_unavailable", prepared: true, app: publicAppState(current) };
  if (intent !== "app" && !native && prediction.configured && prediction.enabled) return { status: "prediction_unavailable", prepared: true, app: publicAppState(current) };
  await native?.prepareRoute?.();
  if (native?.pacUrl && native.app && native.app !== app) {
    if (intent !== "app") return { status: "app_route_conflict", prepared: true };
    native = null;
  }
  if (operation === "restart") {
    const previous = current;
    try { current = await inspectApp(app, executable); } catch { return { status: "app_check_failed", prepared: true }; }
    if (current.status === "running" && !current.needs_restart) return { status: "already_connected", prepared: true, app: publicAppState(current) };
    if (!["running", "stopped"].includes(current.status) || current.status === "running" && (previous.status !== "running" || current.pid !== previous.pid)) {
      return { status: "app_changed", prepared: true, app: publicAppState(current) };
    }
    if (current.status === "running") {
      const originalPid = current.pid;
      let requested;
      try { requested = await appControl(app, originalPid, "quit", options); }
      catch { return { status: "quit_refused", prepared: true, app: publicAppState(current) }; }
      if (!["sent", "absent"].includes(requested)) return { status: "quit_refused", prepared: true, app: publicAppState(current) };
      const deadline = now() + quitTimeoutMs;
      do {
        try { current = await inspectApp(app, executable); } catch { return { status: "app_check_failed", prepared: true }; }
        if (current.status === "stopped") break;
        if (current.status !== "running" || current.pid !== originalPid) return { status: "app_changed", prepared: true, app: publicAppState(current) };
        if (now() >= deadline) return { status: "quit_timeout", prepared: true, app: publicAppState(current) };
        await wait(Math.min(250, Math.max(1, deadline - now())));
      } while (true);
    }
  }
  const predictionReady = await applyPendingPrediction(options, nativeOperation);
  let predictionPending = !predictionReady || (intent === "app" && prediction.configured && prediction.enabled && !native?.pacUrl);
  let accepted = false, route, imageLaunch;
  const launchOk = await launch({ env, home: options.home, ...(options.applicationsRoot ? { applicationsRoot: options.applicationsRoot } : {}), platform, imageHost, predictionPacUrl: native?.pacUrl, predictionApp: native?.app,
    predictionExecutable: native?.executable || executable,
    predictionProfile: native?.profile, preparePredictionRoute: () => native?.prepareRoute?.(),
    onAppOpened: () => { accepted = true; },
    onImageHost: value => { imageLaunch = value; },
    onPredictionRoute: value => { route = value; integration.launched?.(value); } });
  const opened = launchOk || accepted;
  if (native?.pacUrl && (route === "unverified" || (!launchOk && accepted && route !== "verified" && route !== "persisted"))) {
    predictionPending = true;
  }
  if (opened && imageHost && imageLaunch && imageLaunch !== "applied") {
    const connected = await isRunningAppImageHostConnected({
      state,
      inspect,
      app: imageHost.app || app,
      executable: native?.executable || executable,
      predictionPacUrl: native?.pacUrl,
      options,
    });
    if (!connected) imageWarning = true;
  }
  return { status: opened ? predictionPending || imageWarning ? "opened_with_pending" : "opened_new_chat_required" : "open_failed",
    prepared: true, runtime: runtime(), app: { status: "unknown" }, ...(opened && predictionPending ? { prediction_pending: true } : {}),
    ...(opened && imageWarning ? { image_pending: true } : {}) };
}

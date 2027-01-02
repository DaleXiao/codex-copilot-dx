import { servicePreferences } from "./user-settings.mjs";
import { ensureCodexConfig } from "./config.mjs";
import { retireLegacyImages } from "./image-retirement.mjs";
import { ensureCodexThreadCompression } from "./codex-thread-compression.mjs";
import { runInBackground } from "./startup.mjs";
import { createPredictionState } from "./native-prediction-state.mjs";
import { supervisePrediction } from "./native-prediction-recovery.mjs";
import { operationErrorDetails } from "./operation-error.mjs";
import { runPredictionOperation } from "./prediction-operations.mjs";
import { createImageDockControl } from "./codex-image-dock.mjs";

// The CLI composes the services; this module owns optional client integration
// lifecycle. It never forwards model requests or depends on dashboard rendering.
export function createClientIntegration({ port, host, home, env, platform, info = () => {}, warning = () => {}, configLog,
  inspectImageLauncher, prepareImageLauncher, imageDock,
  startPrediction = async options => {
    const preparation = options.environment ? { configured: true, environment: options.environment }
      : await runPredictionOperation("startup", { autoSetup: options.autoSetup,
        ...(home ? { home } : {}), env: env || process.env, platform: platform || process.platform });
    if (!preparation.configured) { options.state?.configure(false);return null; }
    return (await import("./native-prediction.mjs")).startNativePrediction({ ...(home ? { home } : {}), ...(env ? { env } : {}), ...(platform ? { platform } : {}),
      ...options, autoSetup: false, environment: preparation.environment });
  } } = {}) {
  const prediction = createPredictionState();
  const integrationOptions = { ...(home ? { home } : {}), ...(env ? { env } : {}), ...(platform ? { platform } : {}) };
  const dockOptions = { host, port, ...integrationOptions };
  let dock = imageDock || null;
  const getImageDock = () => (dock ||= createImageDockControl(dockOptions));
  let native = null;
  let operation = null, operationName = null, closed = false, launcherRefresh = null, dockRefresh = null;
  let pendingRoutePid = null, codexSetup = null;
  async function startPredictionBridge(expectedPort, environment, autoSetup = false) {
    const started = await startPrediction({ state: prediction, warning: info,
      autoSetup,
      ...(environment ? { environment } : {}), ...(expectedPort ? { expectedPort } : {}) });
    if (!started) return null;
    if (closed) { await started.close();return null; }
    const port = Number(new URL(started.pacUrl).port);
    prediction.supervising();
    let latest = started;
    return supervisePrediction({ native: started, state: prediction, warning,
      restart: async () => {
        const check = await latest.inspectEnvironment?.();
        if (check?.requiresServiceRestart) throw Object.assign(new Error("Node trust settings changed; restart CCDX before restoring the prediction bridge"), {
          code: "tls_restart_required", predictionEnvironment: { ...check.next.summary, status: "needs_service_restart" } });
        const resumed = await startPrediction({ state: prediction, warning: info, expectedPort: port, ...(check ? { environment: check.next } : {}) });
        if (resumed) latest = resumed;
        if (check?.changed && resumed) {
          let route;try { route = await resumed.inspectRoute?.(); } catch {}
          const pid = resumed.routeProcessId?.();pendingRoutePid = route === "closed" ? null : Number.isInteger(pid) ? pid : "unknown";
          prediction.environment({ ...check.next.summary, status: pendingRoutePid === null ? "adapted" : "needs_app_relaunch" }, { resetTraffic: true });
          if (pendingRoutePid !== null) warning("Prediction network settings changed; normally relaunch Codex to reload its PAC. No App was restarted");
        }
        return resumed;
      } });
  }
  function serialize(name, task) {
    if (closed) return Promise.reject(new Error("Client integration is closing; repair was skipped"));
    if (operation) return operationName === name ? operation : operation.then(() => serialize(name, task));
    operationName = name;
    operation = Promise.resolve().then(task).finally(() => { operation = null;operationName = null; });
    return operation;
  }
  function refreshImageHostLauncher(options = {}) {
    if (closed) return Promise.resolve(null);
    if (launcherRefresh) return launcherRefresh;
    launcherRefresh = (async () => {
      const merged = { ...integrationOptions, ...options };
      const targetPlatform = merged.platform ?? process.platform;
      if (targetPlatform !== "darwin") return null;
      try {
        const mod = (!inspectImageLauncher || !prepareImageLauncher) ? await import("./codex-image-host-launch.mjs") : null;
        const inspect = inspectImageLauncher || mod.inspectImageHostLauncher;
        const prepare = prepareImageLauncher || mod.prepareImageHostLaunch;
        const current = inspect({ host, port, ...merged });
        if (!current?.applicable || !current.owned || current.valid) return null;
        if (!servicePreferences(merged).image_enabled) return null;
        return await prepare({ host, port, ...merged });
      } catch (error) {
        warning(`Native image host launcher refresh skipped: ${error.message}`);
        return null;
      }
    })().finally(() => { launcherRefresh = null; });
    return launcherRefresh;
  }
  function refreshDock() {
    if (closed) return Promise.resolve(null);
    if (dockRefresh) return dockRefresh;
    dockRefresh = (async () => {
      try {
        const control = getImageDock();
        const saved = control.snapshot();
        if (!saved.saved) return null;
        const checked = await control.action("status");
        if (checked.state === "needs_repair") return await control.action("repair");
        if (checked.state === "conflict" || checked.state === "unreadable") {
          warning(`Dock image setup needs review (${checked.state}); existing settings were preserved`);
        }
        return checked;
      } catch (error) {
        warning(`Dock image setup needs review: ${error.message}`);
        return null;
      }
    })().finally(() => { dockRefresh = null; });
    return dockRefresh;
  }
  function retireImages() {
    try {
      const retired = retireLegacyImages({ adapterPort: port, adapterHost: host, ...integrationOptions });
      if (retired.preserved) warning("User-modified legacy image files were preserved; review them manually. The old image service is retired.");
    } catch { warning("Legacy image cleanup was incomplete; review the old image files before the next CCDX start. The old image service is retired."); }
    return runInBackground(async () => {
      await refreshImageHostLauncher();
      await refreshDock();
    });
  }
  return {
    async imageHostLaunch(options = {}) {
      try { return await (prepareImageLauncher || (await import("./codex-image-host-launch.mjs")).prepareImageHostLaunch)({ host, port, ...options }); }
      catch (error) { warning(error.message);return null; }
    },
    refreshImageHostLauncher,
    refreshDock,
    imageDock: getImageDock,
    retireImages,
    async configure({ initialModels } = {}) {
      try {
        const { retirePredictionIntegration } = await import("./prediction-retirement.mjs");
        retirePredictionIntegration();
      } catch { /* Legacy cleanup is optional; never interrupt or clutter core startup. */ }
      try {
        const result = ensureCodexConfig(port, { host, initialModels, ...(configLog ? { log: configLog } : {}) });
        codexSetup = { setup: result.coreSetup, checked_at: new Date().toISOString() };
      } catch (error) { codexSetup = { setup: "configuration_unavailable", checked_at: new Date().toISOString() };throw error; }
      retireImages();
      return { imageEnabled: servicePreferences().image_enabled, imageMcpSkipped: false, compressionSetup: runInBackground(ensureCodexThreadCompression) };
    },
    start({ autoSetup = true, recheckApp = false, expectedApp = null } = {}) { return serialize(recheckApp ? "start_for_app" : "start", async () => {
      try {
        if (recheckApp) prediction.resetRouteEvidence();
        if (native && !native.healthy?.()) {
          const expectedPort = Number(new URL(native.pacUrl).port);
          await native.close();native = null;
          native = await startPredictionBridge(expectedPort, undefined, autoSetup);
        } else if (native && (native.appCurrent?.() === false || (recheckApp && expectedApp && native.app !== expectedApp))) {
          if (typeof native.refreshApp === "function") {
            await native.refreshApp({ expectedApp });
          } else {
            const expectedPort = Number(new URL(native.pacUrl).port);
            await native.close();native = null;
            native = await startPredictionBridge(expectedPort, undefined, autoSetup);
          }
        } else {
          native ||= await startPredictionBridge(undefined, undefined, autoSetup);
        }
      } catch (error) {
        if (!native?.healthy?.()) prediction.unavailable(error);
        warning(`${error.message}. Core startup will continue.`);
        return native?.healthy?.() ? native : null;
      }
      return native;
    }); },
    fix() { return serialize("fix", async () => {
      let restarted = false, route = "unknown";
      let environmentCheck;
      if (native?.enabled?.() !== false && native?.inspectEnvironment) {
        try {
          environmentCheck = await native.inspectEnvironment();
          if (environmentCheck?.requiresServiceRestart) {
            prediction.environment({ ...prediction.snapshot().environment, tls: environmentCheck.next.summary.tls,
              checked_at: environmentCheck.next.summary.checked_at, status: "needs_service_restart" });
            return { status: "needs_service_restart", bridge_restarted: false, app_route: route, prediction: prediction.snapshot() };
          }
        } catch (error) {
          const details = operationErrorDetails(error);
          prediction.environment({ ...prediction.snapshot().environment, status: "preserved", error: details, checked_at: new Date().toISOString() });
          return { status: "environment_preserved", bridge_restarted: false, app_route: route,
            environment_error: details, prediction: prediction.snapshot() };
        }
      }
      try {
        if (native?.healthy() && native.enabled?.() !== false && !environmentCheck?.changed && native.appCurrent?.() === false && typeof native.refreshApp === "function") {
          await native.refreshApp();
          if (environmentCheck) prediction.environment(environmentCheck.next.summary);
        } else if (!native?.healthy() || native.enabled?.() === false || native.appCurrent?.() === false || environmentCheck?.changed) {
          const expectedPort = native ? Number(new URL(native.pacUrl).port) : undefined;
          await native?.close();native = null;
          native = await startPredictionBridge(expectedPort, environmentCheck?.next);restarted = Boolean(native);
        } else if (environmentCheck) {
          prediction.environment(environmentCheck.next.summary);
        }
      } catch (error) { prediction.unavailable(error); }
      let routeError = false;
      if (native && !closed) {
        try {
          await native.prepareRoute?.();
          route = await native.inspectRoute?.() || "unverified";
        } catch { routeError = true;warning("Prediction bridge is ready, but App route inspection failed"); }
      }
      const pid = native?.routeProcessId?.();
      if (pendingRoutePid !== null && (route === "closed" || (Number.isInteger(pendingRoutePid) && Number.isInteger(pid) && pid !== pendingRoutePid))) pendingRoutePid = null;
      if (environmentCheck?.changed && native) {
        pendingRoutePid = route === "closed" ? null : Number.isInteger(pid) ? pid : "unknown";
        prediction.environment({ ...environmentCheck.next.summary, status: pendingRoutePid === null ? "adapted" : "needs_app_relaunch" }, { resetTraffic: true });
      } else if (pendingRoutePid !== null && native) {
        prediction.environment({ ...prediction.snapshot().environment, status: "needs_app_relaunch" });
      }
      const snapshot = prediction.snapshot();
      const status = !snapshot.configured && snapshot.bridge !== "unavailable" ? "disabled" : snapshot.bridge !== "running" ? "failed"
        : pendingRoutePid !== null ? "needs_app_relaunch" : snapshot.client_route === "observed" || route === "verified" || route === "closed" ? "ready" : route === "missing" ? "needs_app_relaunch" : "route_unverified";
      return { status, bridge_restarted: restarted, app_route: route, ...(routeError ? { route_error: true } : {}), prediction: snapshot };
    }); },
    pacUrl() { return native?.pacUrl || null; },
    launched(route) { prediction.launch(route); },
    setPredictionActive(value) {
      const active = native?.setActive?.(value) ?? false;
      return { active, state: active ? "active" : native ? "paused" : "needs_setup" };
    },
    snapshot() { return { codex: codexSetup ? { ...codexSetup } : null, prediction: { ...prediction.snapshot(), active: native?.enabled?.() === true } }; },
    busy: () => Boolean(operation),
    bridgeHealthy: () => native?.healthy?.() === true,
    pauseForUpdate() { return serialize("pause", async () => { await native?.close();native = null; }); },
    async close() { closed = true;try { await operation; } finally { await native?.close();native = null; } },
  };
}

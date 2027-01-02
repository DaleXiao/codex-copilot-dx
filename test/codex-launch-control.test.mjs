import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { controlCodexLaunch } from "../src/codex-launch-control.mjs";
import { createApplicationControl } from "../src/application-control.mjs";
import { prepareImageHostLaunch } from "../src/codex-image-host-launch.mjs";
import { inspectCodexApp } from "../src/codex-app-control.mjs";
import { createImageHostState } from "../src/image-control.mjs";
import { macPredictionAppProcesses, openCodex } from "../src/launcher.mjs";
import { readPredictionSettings, writePredictionSettings } from "../src/native-prediction-profile.mjs";
import { writeServicePreference } from "../src/user-settings.mjs";

function fixture(t, { image = false, prediction = true, pending = true, host = "connected", displayFails = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-launch-shared-")), env = {}, app = "/Applications/ChatGPT.app", actions = [];
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writePredictionSettings({ version: 1, enabled: prediction, displayPending: pending }, { home, env });
  writeServicePreference("prediction_enabled", prediction, { home, env });
  let checks = 0, clock = 0, quits = 0, opened = 0;
  const native = prediction ? { app, pacUrl: "http://127.0.0.1:1234/proxy.pac?v=2", prepareRoute: async () => { actions.push("route"); } } : null;
  const options = { home, env, platform: "darwin", confirmed: true, readSummary: () => ({ enabled: image, configured: image, selected_available: image }),
    integration: { configure: async () => { actions.push("configure"); }, start: async () => { actions.push("prediction");return native; }, pacUrl: () => native?.pacUrl },
    discover: async () => ({ app }), prepare: async () => { actions.push("image");return { app, env: { CODEX_CLI_PATH: "owned" } }; },
    inspect: async () => ++checks < 3 ? { status: "running", pid: 123, host, prediction_route: "verified" } : { status: "stopped" },
    appControl: async (_app, _pid, operation) => { actions.push(operation);quits++;return "sent"; },
    nativeOperation: async (_operation, input) => { actions.push("display");assert.equal(quits, 1);assert.equal(input.requireClosed, true);if (displayFails) throw Error("fixture");return { pending: false }; },
    wait: async ms => { clock += ms; }, now: () => clock,
    launch: async value => { actions.push("launch");opened++;assert.equal(value.imageHost?.env.CODEX_CLI_PATH || null, image ? "owned" : null);
      assert.equal(value.predictionPacUrl || null, native?.pacUrl || null);
      value.onAppOpened?.();
      if (value.imageHost) value.onImageHost?.("applied");
      if (native) value.onPredictionRoute?.("verified");
      return true; } };
  return { home, env, options, actions, counts: () => ({ quits, opened }) };
}

test("prediction restart works with images disabled and applies pending display only after exit", async t => {
  const f = fixture(t), result = await controlCodexLaunch("restart", { ...f.options, intent: "prediction" });
  assert.equal(result.status, "opened_new_chat_required");assert.equal(readPredictionSettings(f).displayPending, false);
  assert.deepEqual(f.actions, ["configure", "prediction", "route", "quit", "display", "launch"]);
  assert.deepEqual(f.counts(), { quits: 1, opened: 1 });
});

test("an already-connected image host does not block a pending prediction restart", async t => {
  const f = fixture(t, { image: true, host: "connected", pending: true });
  const result = await controlCodexLaunch("restart", { ...f.options, intent: "prediction" });
  assert.equal(result.status, "opened_new_chat_required");assert.equal(f.counts().quits, 1);
  assert.deepEqual(f.actions, ["configure", "image", "prediction", "route", "quit", "display", "launch"]);
});

test("images can restart while prediction is disabled, without enabling it", async t => {
  const f = fixture(t, { image: true, prediction: false, pending: false, host: "unconfirmed" });
  const result = await controlCodexLaunch("restart", { ...f.options, intent: "image" });
  assert.equal(result.status, "opened_new_chat_required");assert.equal(readPredictionSettings(f).enabled, false);
  assert.equal(f.counts().quits, 1);assert.ok(!f.actions.includes("display"));
});

test("failed post-close display setup stays pending but the prepared App is reopened", async t => {
  const f = fixture(t, { displayFails: true });
  const result = await controlCodexLaunch("restart", { ...f.options, intent: "prediction" });
  assert.equal(result.status, "opened_with_pending");assert.equal(result.prediction_pending, true);
  assert.equal(readPredictionSettings(f).displayPending, true);assert.equal(f.counts().opened, 1);
});

test("an unavailable image account does not block prediction setup and is reported as pending", async t => {
  const f = fixture(t, { image: true, host: "connected" });
  const result = await controlCodexLaunch("restart", { ...f.options, intent: "prediction",
    readSummary: () => ({ enabled: true, configured: false, selected_available: false }) });
  assert.equal(result.status, "opened_with_pending");assert.equal(result.image_pending, true);assert.equal(f.counts().opened, 1);
});

test("a display operation that remains pending is never marked complete", async t => {
  const f = fixture(t);
  const result = await controlCodexLaunch("restart", { ...f.options, intent: "prediction", nativeOperation: async () => ({ pending: true }) });
  assert.equal(result.status, "opened_with_pending");assert.equal(result.prediction_pending, true);
  assert.equal(readPredictionSettings(f).displayPending, true);assert.equal(f.counts().opened, 1);
});

test("ordinary open or failed preflight never quits a running App", async t => {
  const f = fixture(t);
  assert.equal((await controlCodexLaunch("open", { ...f.options, intent: "prediction" })).status, "needs_app_relaunch");
  assert.equal(f.counts().quits, 0);
  await assert.rejects(controlCodexLaunch("restart", { ...f.options, intent: "prediction", confirmed: false }), /Confirm/);
  assert.equal(f.counts().quits, 0);
});

test("app open refreshes prediction identity for the current bundle and keeps surviving add-ons decoupled", async t => {
  const f = fixture(t, { image: true, prediction: true, pending: false });
  const startCalls = [];
  let launchedArgs = null;
  const upgradedApp = "/Applications/Codex.app";
  const native = { app: upgradedApp, executable: `${upgradedApp}/Contents/MacOS/Codex`, pacUrl: "http://127.0.0.1:4321/proxy.pac?v=2", prepareRoute: async () => {} };
  const result = await controlCodexLaunch("open", {
    ...f.options,
    intent: "app",
    prepare: async () => ({ app: upgradedApp, env: { CODEX_CLI_PATH: "/owned/cli" } }),
    inspect: async () => ({ status: "stopped" }),
    integration: {
      configure: async () => {},
      start: async opts => { startCalls.push(opts); return native; },
      pacUrl: () => native.pacUrl,
    },
    launch: async value => { launchedArgs = value; value.onAppOpened?.(); value.onImageHost?.("applied"); value.onPredictionRoute?.("verified"); return true; },
  });
  assert.equal(result.status, "opened_new_chat_required");
  assert.deepEqual(startCalls, [{ autoSetup: false, recheckApp: true, expectedApp: upgradedApp }]);
  assert.equal(launchedArgs.imageHost.env.CODEX_CLI_PATH, "/owned/cli");
  assert.equal(launchedArgs.predictionPacUrl, native.pacUrl);
  assert.equal(launchedArgs.predictionApp, upgradedApp);

  // If image host fails while prediction succeeds, Codex still launches with prediction active and reports image_pending.
  let predOnlyLaunch = null;
  const imageFail = await controlCodexLaunch("open", {
    ...f.options,
    intent: "app",
    prepare: async () => { throw new Error("cli unavailable"); },
    discover: async () => ({ app: upgradedApp, executable: `${upgradedApp}/Contents/MacOS/Codex` }),
    inspect: async () => ({ status: "stopped" }),
    integration: { configure: async () => {}, start: async () => native, pacUrl: () => native.pacUrl },
    launch: async value => { predOnlyLaunch = value; value.onAppOpened?.(); value.onPredictionRoute?.("verified"); return true; },
  });
  assert.equal(imageFail.status, "opened_with_pending");
  assert.equal(imageFail.image_pending, true);
  assert.equal(imageFail.prediction_pending, undefined);
  assert.equal(predOnlyLaunch.predictionPacUrl, native.pacUrl);

  // If prediction fails while image host succeeds, Codex still launches with image host active and reports prediction_pending.
  let imageOnlyLaunch = null;
  const predFail = await controlCodexLaunch("open", {
    ...f.options,
    intent: "app",
    prepare: async () => ({ app: upgradedApp, env: { CODEX_CLI_PATH: "/owned/cli" } }),
    inspect: async () => ({ status: "stopped" }),
    integration: { configure: async () => {}, start: async () => null, pacUrl: () => null },
    launch: async value => { imageOnlyLaunch = value; value.onAppOpened?.(); value.onImageHost?.("applied"); return true; },
  });
  assert.equal(predFail.status, "opened_with_pending");
  assert.equal(predFail.prediction_pending, true);
  assert.equal(predFail.image_pending, undefined);
  assert.equal(imageOnlyLaunch.imageHost.env.CODEX_CLI_PATH, "/owned/cli");
});

test("WebUI can open Codex through macOS even when App signature checks block both integrations", async t => {
  const f = fixture(t, { image: true, pending: false });
  const launches = [];
  const result = await controlCodexLaunch("open", { ...f.options, intent: "app", configureClient: false,
    readPrediction: () => ({ enabled: true, configured: true }),
    prepare: async () => { throw Error("a sealed resource is missing or invalid"); },
    discover: async () => { assert.fail("ordinary open must not require signed App discovery"); },
    integration: { start: async () => null },
    launch: async options => { launches.push(options);return true; },
  });
  assert.equal(result.status, "opened_with_pending");
  assert.equal(result.prediction_pending, true);
  assert.equal(result.image_pending, true);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].bundleOnly, true);
  assert.equal(launches[0].predictionPacUrl, undefined);
  assert.equal(launches[0].imageHost, undefined);
});

test("WebUI retains prepared image and prediction arguments when opening Codex", async t => {
  const f = fixture(t, { image: true, pending: false });
  const result = await controlCodexLaunch("open", { ...f.options, intent: "app", configureClient: false,
    readPrediction: () => ({ enabled: true, configured: true }),
    discover: async () => { assert.fail("already prepared integrations do not require a second App lookup"); },
  });
  assert.equal(result.status, "opened_new_chat_required");
  assert.deepEqual(f.actions, ["image", "prediction", "route", "launch"]);
});

test("WebUI preserves one integration when the other fails and respects an OS refusal", async t => {
  const f = fixture(t, { image: true, pending: false });
  const result = await controlCodexLaunch("open", { ...f.options, intent: "app", configureClient: false,
    readPrediction: () => ({ enabled: true, configured: true }),
    integration: { start: async () => { throw Error("prediction bridge unavailable"); } },
    launch: async options => {
      assert.equal(options.imageHost.env.CODEX_CLI_PATH, "owned");
      assert.equal(options.predictionPacUrl, undefined);
      options.onAppOpened?.();
      options.onImageHost?.("applied");
      return true;
    },
  });
  assert.equal(result.status, "opened_with_pending");
  assert.equal(result.prediction_pending, true);
  assert.equal(result.image_pending, undefined);

  const launches = [];
  const refusal = await controlCodexLaunch("open", { ...f.options, intent: "app", configureClient: false,
    launch: async options => { launches.push(options);return false; },
  });
  assert.equal(refusal.status, "open_failed");
  assert.equal(launches.length, 2);
  assert.equal(launches[1].bundleOnly, true);
});

test("WebUI reports a missing prediction route without launching a second time after macOS accepted the open", async t => {
  const f = fixture(t, { image: true, pending: false });
  let launches = 0;
  const result = await controlCodexLaunch("open", { ...f.options, intent: "app", configureClient: false,
    readPrediction: () => ({ enabled: true, configured: true }),
    launch: async options => {
      launches++;
      assert.notEqual(options.bundleOnly, true);
      options.onAppOpened();
      options.onImageHost?.("applied");
      options.onPredictionRoute("unverified");
      return false;
    },
  });
  assert.equal(result.status, "opened_with_pending");
  assert.equal(result.prediction_pending, true);
  assert.equal(result.image_pending, undefined);
  assert.equal(launches, 1);

  // End-to-end with real openCodex: /usr/bin/open exits 0 and process inspection sees
  // the new Codex process without the expected PAC argument -> never open_failed, never relaunched.
  const spawnCalls = [];
  let inspections = 0, reportedRoute = null;
  const e2e = await controlCodexLaunch("open", { ...f.options, intent: "app", configureClient: false,
    readPrediction: () => ({ enabled: true, configured: true }),
    integration: {
      start: async () => ({ app: "/Applications/ChatGPT.app", pacUrl: "http://127.0.0.1:1234/proxy.pac?v=2", prepareRoute: async () => {} }),
      launched: value => { reportedRoute = value; },
    },
    launch: options => openCodex({
      ...options,
      log() {},
      macAppProcesses: () => ++inspections === 1 ? [] : [{ pid: 777, readable: true, route: null }],
      spawnImpl(command, args) {
        spawnCalls.push([command, args]);
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0));
        return child;
      },
    }),
  });
  assert.equal(e2e.status, "opened_with_pending");
  assert.equal(e2e.prediction_pending, true);
  assert.equal(e2e.image_pending, undefined);
  assert.equal(reportedRoute, "unverified");
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0][0], "/usr/bin/open");
});

test("stale prediction bridge failing appCurrent never authorizes prediction launch", async t => {
  const f = fixture(t, { image: false, pending: false });
  const launches = [];
  const result = await controlCodexLaunch("open", { ...f.options, intent: "app", configureClient: false,
    readPrediction: () => ({ enabled: true, configured: true }),
    integration: {
      start: async () => ({ app: "/Applications/ChatGPT.app", pacUrl: "http://127.0.0.1:1234/proxy.pac?v=2", appCurrent: () => false, enabled: () => true }),
    },
    launch: async options => { launches.push(options); return true; },
  });
  assert.equal(result.status, "opened_with_pending");
  assert.equal(result.prediction_pending, true);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].bundleOnly, true);
  assert.equal(launches[0].predictionPacUrl, undefined);
});

test("running App with verified PAC activates existing process and reports image_pending until an image-host connection is observed, while cold launch applies image env", async t => {
  const f = fixture(t, { image: true, prediction: true, pending: false });
  const app = "/Applications/ChatGPT.app";
  const pacUrl = "http://127.0.0.1:1234/proxy.pac?v=2";
  const native = { app, pacUrl, prepareRoute: async () => {} };

  // 1. WebUI inventory is unavailable, App is already running with verified PAC, and no image-host connection is observed.
  const emptyState = createImageHostState({ alive: () => true });
  const pendingActivations = [];
  const launchPending = () => controlCodexLaunch("open", {
    ...f.options,
    intent: "app",
    configureClient: false,
    state: emptyState,
    readPrediction: () => ({ enabled: true, configured: true }),
    integration: { start: async () => native, pacUrl: () => pacUrl, launched() {} },
    inspect: async () => ({ status: "running", pid: 123, host: "unconfirmed", prediction_route: "verified" }),
    appControl: async (targetApp, pid, action) => { pendingActivations.push([targetApp, pid, action]); return "sent"; },
    launch: options => openCodex({
      ...options,
      log() {},
      macAppProcesses: () => [{ pid: 123, readable: true, route: pacUrl }],
      spawnImpl() { assert.fail("already running App with verified PAC must not be respawned or restarted"); },
    }),
  });
  const pendingResult = await launchPending();
  assert.equal(pendingResult.status, "opened_with_pending");
  assert.equal(pendingResult.image_pending, true);
  assert.equal(pendingResult.prediction_pending, undefined);
  assert.deepEqual(pendingActivations, [[app, 123, "activate"]]);

  // Even if an unrelated image host is live in state, inspect reporting host: "unconfirmed" keeps image_pending.
  const foreignState = createImageHostState({ alive: () => true });
  foreignState.report({ id: "11111111-1111-1111-1111-111111111111", pid: 999, event: "connected", source: "ccdx_launch" });
  const foreignActivations = [];
  const foreignResult = await controlCodexLaunch("open", {
    ...f.options,
    intent: "app",
    configureClient: false,
    state: foreignState,
    readPrediction: () => ({ enabled: true, configured: true }),
    integration: { start: async () => native, pacUrl: () => pacUrl, launched() {} },
    inspect: async () => ({ status: "running", pid: 123, host: "unconfirmed", prediction_route: "verified" }),
    appControl: async (targetApp, pid, action) => { foreignActivations.push([targetApp, pid, action]); return "sent"; },
    launch: options => openCodex({
      ...options,
      log() {},
      macAppProcesses: () => [{ pid: 123, readable: true, route: pacUrl }],
      spawnImpl() { assert.fail("running App must be preserved"); },
    }),
  });
  assert.equal(foreignResult.status, "opened_with_pending");
  assert.equal(foreignResult.image_pending, true);
  assert.equal(foreignResult.prediction_pending, undefined);
  assert.deepEqual(foreignActivations, [[app, 123, "activate"]]);

  // End-to-end through WebUI application control when WebUI process inventory is unavailable.
  pendingActivations.length = 0;
  const webControllerPending = createApplicationControl({
    platform: "darwin",
    home: f.home,
    env: f.env,
    inspect: async () => { throw new Error("WebUI inventory unavailable"); },
    configuration: () => ({ state: "configured", revision: "v1" }),
    openCodexApp: launchPending,
  });
  const webPending = await webControllerPending.action({ id: "codex", operation: "open" });
  assert.equal(webPending.status, "opened");
  assert.equal(webPending.image_pending, true);
  assert.equal(webPending.prediction_pending, undefined);
  assert.deepEqual(pendingActivations, [[app, 123, "activate"]]);

  // 2. Already running App with verified PAC AND already-connected image host activates once and returns already_connected without spawning.
  const connectedState = createImageHostState({ alive: () => true });
  connectedState.report({ id: "22222222-2222-2222-2222-222222222222", pid: 456, event: "connected", source: "ccdx_launch" });
  const connectedActivations = [];
  const launchConnected = () => controlCodexLaunch("open", {
    ...f.options,
    intent: "app",
    configureClient: false,
    state: connectedState,
    readPrediction: () => ({ enabled: true, configured: true }),
    integration: { start: async () => native, pacUrl: () => pacUrl, launched() {} },
    inspect: async (_app, hosts) => {
      assert.equal(hosts.length, 1);
      assert.equal(hosts[0].pid, 456);
      return { status: "running", pid: 123, host: "connected", prediction_route: "verified" };
    },
    appControl: async (targetApp, pid, action) => { connectedActivations.push([targetApp, pid, action]); return "sent"; },
    launch: options => openCodex({
      ...options,
      log() {},
      macAppProcesses: () => [{ pid: 123, readable: true, route: pacUrl }],
      spawnImpl() { assert.fail("already connected App must not be respawned"); },
    }),
  });
  const connectedResult = await launchConnected();
  assert.equal(connectedResult.status, "already_connected");
  assert.equal(connectedResult.image_pending, undefined);
  assert.equal(connectedResult.prediction_pending, undefined);
  assert.deepEqual(connectedActivations, [[app, 123, "activate"]]);

  connectedActivations.length = 0;
  const webControllerConnected = createApplicationControl({
    platform: "darwin",
    home: f.home,
    env: f.env,
    inspect: async () => { throw new Error("WebUI inventory unavailable"); },
    configuration: () => ({ state: "configured", revision: "v1" }),
    openCodexApp: launchConnected,
  });
  const webConnected = await webControllerConnected.action({ id: "codex", operation: "open" });
  assert.equal(webConnected.status, "focused");
  assert.equal(webConnected.image_pending, undefined);
  assert.equal(webConnected.prediction_pending, undefined);
  assert.deepEqual(connectedActivations, [[app, 123, "activate"]]);

  // 2b. Activation failure reports focus_unavailable with zero relaunches while preserving integration readiness flags.
  for (const failure of [
    { label: "refused", impl: async () => "refused" },
    { label: "absent", impl: async () => "absent" },
    { label: "different", impl: async () => "different" },
    { label: "throws", impl: async () => { throw new Error("osascript failed"); } },
  ]) {
    const failedPendingActivations = [];
    const launchFailedPending = () => controlCodexLaunch("open", {
      ...f.options,
      intent: "app",
      configureClient: false,
      state: emptyState,
      readPrediction: () => ({ enabled: true, configured: true }),
      integration: { start: async () => native, pacUrl: () => pacUrl, launched() {} },
      inspect: async () => ({ status: "running", pid: 123, host: "unconfirmed", prediction_route: "verified" }),
      appControl: async (targetApp, pid, action) => { failedPendingActivations.push([targetApp, pid, action]); return failure.impl(); },
      launch: options => openCodex({
        ...options,
        log() {},
        macAppProcesses: () => [{ pid: 123, readable: true, route: pacUrl }],
        spawnImpl() { assert.fail(`activation failure (${failure.label}) must not relaunch App`); },
      }),
    });
    const webFailedPendingController = createApplicationControl({
      platform: "darwin",
      home: f.home,
      env: f.env,
      inspect: async () => { throw new Error("WebUI inventory unavailable"); },
      configuration: () => ({ state: "configured", revision: "v1" }),
      openCodexApp: launchFailedPending,
    });
    const webFailedPending = await webFailedPendingController.action({ id: "codex", operation: "open" });
    assert.equal(webFailedPending.status, "focus_unavailable", failure.label);
    assert.equal(webFailedPending.image_pending, true, failure.label);
    assert.equal(webFailedPending.prediction_pending, undefined, failure.label);
    assert.equal(webFailedPending.app.status, "unknown", failure.label);
    assert.deepEqual(failedPendingActivations, [[app, 123, "activate"]], failure.label);

    const failedConnectedActivations = [];
    const launchFailedConnected = () => controlCodexLaunch("open", {
      ...f.options,
      intent: "app",
      configureClient: false,
      state: connectedState,
      readPrediction: () => ({ enabled: true, configured: true }),
      integration: { start: async () => native, pacUrl: () => pacUrl, launched() {} },
      inspect: async () => ({ status: "running", pid: 123, host: "connected", prediction_route: "verified" }),
      appControl: async (targetApp, pid, action) => { failedConnectedActivations.push([targetApp, pid, action]); return failure.impl(); },
      launch: options => openCodex({
        ...options,
        log() {},
        macAppProcesses: () => [{ pid: 123, readable: true, route: pacUrl }],
        spawnImpl() { assert.fail(`connected activation failure (${failure.label}) must not relaunch App`); },
      }),
    });
    const webFailedConnectedController = createApplicationControl({
      platform: "darwin",
      home: f.home,
      env: f.env,
      inspect: async () => { throw new Error("WebUI inventory unavailable"); },
      configuration: () => ({ state: "configured", revision: "v1" }),
      openCodexApp: launchFailedConnected,
    });
    const webFailedConnected = await webFailedConnectedController.action({ id: "codex", operation: "open" });
    assert.equal(webFailedConnected.status, "focus_unavailable", failure.label);
    assert.equal(webFailedConnected.image_pending, undefined, failure.label);
    assert.equal(webFailedConnected.prediction_pending, undefined, failure.label);
    assert.equal(webFailedConnected.app.status, "unknown", failure.label);
    assert.deepEqual(failedConnectedActivations, [[app, 123, "activate"]], failure.label);
  }

  // 2c. Pending prediction display flag is preserved independently across both activation success and activation failure.
  const fPendingDisplay = fixture(t, { image: false, prediction: true, pending: true });
  for (const activateOutcome of ["sent", "refused"]) {
    const displayActivations = [];
    const launchDisplayPending = () => controlCodexLaunch("open", {
      ...fPendingDisplay.options,
      intent: "app",
      configureClient: false,
      state: emptyState,
      readPrediction: () => ({ enabled: true, configured: true, display_pending: true }),
      nativeOperation: async () => ({ pending: true }),
      integration: { start: async () => native, pacUrl: () => pacUrl, launched() {} },
      appControl: async (targetApp, pid, action) => { displayActivations.push([targetApp, pid, action]); return activateOutcome; },
      launch: options => openCodex({
        ...options,
        log() {},
        macAppProcesses: () => [{ pid: 123, readable: true, route: pacUrl }],
        spawnImpl() { assert.fail("verified running App must not relaunch"); },
      }),
    });
    const controller = createApplicationControl({
      platform: "darwin",
      home: fPendingDisplay.home,
      env: fPendingDisplay.env,
      inspect: async () => { throw new Error("WebUI inventory unavailable"); },
      configuration: () => ({ state: "configured", revision: "v1" }),
      openCodexApp: launchDisplayPending,
    });
    const webDisplay = await controller.action({ id: "codex", operation: "open" });
    assert.equal(webDisplay.status, activateOutcome === "sent" ? "opened" : "focus_unavailable");
    assert.equal(webDisplay.prediction_pending, true);
    assert.equal(webDisplay.image_pending, undefined);
    assert.deepEqual(displayActivations, [[app, 123, "activate"]]);
  }

  // 3. Cold launch applies image-host environment and PAC route -> opened_new_chat_required with no pending flags and no activation.
  const spawnCalls = [];
  let coldInspections = 0;
  const coldResult = await controlCodexLaunch("open", {
    ...f.options,
    intent: "app",
    configureClient: false,
    state: emptyState,
    readPrediction: () => ({ enabled: true, configured: true }),
    integration: { start: async () => native, pacUrl: () => pacUrl, launched() {} },
    inspect: async () => assert.fail("cold launch with applied image-host env does not need running-App inspection"),
    appControl: async () => assert.fail("cold launch must not call appControl activate"),
    launch: options => openCodex({
      ...options,
      log() {},
      macAppProcesses: () => ++coldInspections === 1 ? [] : [{ pid: 777, readable: true, route: pacUrl }],
      spawnImpl(command, args) {
        spawnCalls.push([command, args]);
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0));
        return child;
      },
    }),
  });
  assert.equal(coldResult.status, "opened_new_chat_required");
  assert.equal(coldResult.image_pending, undefined);
  assert.equal(coldResult.prediction_pending, undefined);
  assert.deepEqual(spawnCalls, [[
    "/usr/bin/open",
    [app, "--env", "CODEX_CLI_PATH=owned", "--env", "CCDX_IMAGE_HOST_SOURCE=ccdx_launch", "--args", `--proxy-pac-url=${pacUrl}`],
  ]]);
});

test("images-only launch carries verified custom executable through preparation, process matching, image-host inspection, and WebUI action", { skip: process.platform === "win32" && "macOS bundle paths" }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-image-only-custom-exec-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {};
  const app = path.join(home, "Applications", "Codex.app");
  const customExecutable = path.join(app, "Contents", "MacOS", "CodexDesktop");
  const bundledCli = path.join(app, "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex");
  fs.mkdirSync(path.dirname(customExecutable), { recursive: true });
  fs.mkdirSync(path.dirname(bundledCli), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"), "<string>com.openai.codex</string>");
  fs.writeFileSync(customExecutable, "fixture-bin");
  fs.writeFileSync(bundledCli, "fixture-cli");
  writeServicePreference("image_enabled", true, { home, env });
  writeServicePreference("prediction_enabled", false, { home, env });
  writePredictionSettings({ version: 1, enabled: false, displayPending: false }, { home, env });

  const prepare = opts => prepareImageHostLaunch({
    ...opts,
    discoverApp: async () => ({ app, executable: customExecutable }),
    exec: async () => ({ stdout: "codex-cli 0.166.0" }),
  });

  const makePsSync = (running) => (_cmd, args) => {
    if (args[0] === "-axo") return running ? `4242 ${customExecutable}\n` : "";
    if (args[1] === "4242") return customExecutable;
    throw new Error(`unexpected ps args: ${args.join(" ")}`);
  };
  const makePsAsync = (running, childHostPid = null) => async (_cmd, args) => {
    if (args[0] === "-axo") {
      const lines = [];
      if (running) lines.push(`4242 1 ${customExecutable}`);
      if (running && childHostPid) lines.push(`${childHostPid} 4242 /usr/local/bin/node`);
      return { stdout: `${lines.join("\n")}\n` };
    }
    throw new Error(`unexpected async ps args: ${args.join(" ")}`);
  };

  const runWebOpen = async ({ running, connectedHostPid = null }) => {
    const state = createImageHostState({ alive: () => true });
    if (connectedHostPid) {
      state.report({ id: "33333333-3333-3333-3333-333333333333", pid: connectedHostPid, event: "connected", source: "ccdx_launch" });
    }
    const spawnCalls = [];
    const launchAction = () => controlCodexLaunch("open", {
      home,
      env,
      platform: "darwin",
      intent: "app",
      configureClient: false,
      state,
      readSummary: () => ({ enabled: true, configured: true, selected_available: true }),
      readPrediction: () => ({ enabled: false, configured: false }),
      integration: { start: async () => null, pacUrl: () => null },
      prepare,
      inspect: (targetApp, hosts, inspectOpts) => inspectCodexApp(targetApp, hosts, {
        ...inspectOpts,
        exec: makePsAsync(running, connectedHostPid),
      }),
      launch: launchOpts => openCodex({
        ...launchOpts,
        log() {},
        macAppProcesses: (targetApp, probeOpts) => macPredictionAppProcesses(targetApp, {
          ...probeOpts,
          exec: makePsSync(running),
        }),
        spawnImpl(command, args) {
          spawnCalls.push([command, args]);
          const child = new EventEmitter();
          queueMicrotask(() => child.emit("exit", 0));
          return child;
        },
      }),
    });
    const controller = createApplicationControl({
      platform: "darwin",
      home,
      env,
      inspect: async () => { throw new Error("WebUI inventory unavailable"); },
      configuration: () => ({ state: "configured", revision: "v1" }),
      openCodexApp: launchAction,
    });
    const webResult = await controller.action({ id: "codex", operation: "open" });
    return { webResult, spawnCalls };
  };

  // 1. Existing App with custom executable and NO image-host connection -> detected as existing App, reports image_pending only.
  const existingNoHost = await runWebOpen({ running: true, connectedHostPid: null });
  assert.equal(existingNoHost.webResult.status, "opened");
  assert.equal(existingNoHost.webResult.image_pending, true);
  assert.equal(existingNoHost.webResult.prediction_pending, undefined);
  assert.equal(existingNoHost.spawnCalls.length, 1);

  // 2. Existing App with custom executable and CONNECTED image host -> detected as connected via custom executable, returns focused.
  const existingConnected = await runWebOpen({ running: true, connectedHostPid: 4243 });
  assert.equal(existingConnected.webResult.status, "focused");
  assert.equal(existingConnected.webResult.image_pending, undefined);
  assert.equal(existingConnected.webResult.prediction_pending, undefined);
  assert.equal(existingConnected.spawnCalls.length, 1);

  // 3. Cold launch with custom executable -> detected as stopped, applies --env, returns opened with no pending flags.
  const cold = await runWebOpen({ running: false, connectedHostPid: null });
  assert.equal(cold.webResult.status, "opened");
  assert.equal(cold.webResult.image_pending, undefined);
  assert.equal(cold.webResult.prediction_pending, undefined);
  assert.equal(cold.spawnCalls.length, 1);
  assert.equal(cold.spawnCalls[0][0], "/usr/bin/open");
  assert.equal(cold.spawnCalls[0][1][0], app);
  assert.ok(cold.spawnCalls[0][1].includes("--env"));
  assert.ok(cold.spawnCalls[0][1].includes("CCDX_IMAGE_HOST_SOURCE=ccdx_launch"));
});

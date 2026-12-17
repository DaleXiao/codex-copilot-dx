import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  SERVICE_LABEL,
  isDaemonMode,
  launchAgentPath,
  serviceLogPaths,
  renderLaunchAgentPlist,
  parseLaunchctlPrint,
  inspectServiceDaemon,
  installServiceDaemon,
  uninstallServiceDaemon,
  startServiceDaemon,
  stopServiceDaemon,
} from "../src/service-daemon.mjs";
import { runServiceCommand } from "../src/cli-service.mjs";
import { runServiceSupervisor } from "../src/service-supervisor.mjs";

function makeTempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-service-daemon-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function createFakeLaunchctl() {
  const calls = [];
  let loaded = false;
  let pid = null;
  let state = "unloaded";
  const notFound = () => Object.assign(new Error("Could not find service"), { code: 113, stderr: "Could not find service" });
  const exec = async (bin, args) => {
    assert.equal(bin, "/bin/launchctl");
    calls.push(args);
    const [subcommand] = args;
    if (subcommand === "print") {
      if (!loaded) throw notFound();
      const lines = [
        `gui/501/${SERVICE_LABEL} = {`,
        `  state = ${state}`,
        ...(pid ? [`  pid = ${pid}`] : []),
        "  last exit code = 0",
        "}",
      ];
      return { stdout: lines.join("\n"), stderr: "" };
    }
    if (subcommand === "bootstrap") {
      loaded = true;
      pid = 42420;
      state = "running";
      return { stdout: "", stderr: "" };
    }
    if (subcommand === "kickstart") {
      if (!loaded) throw notFound();
      pid = 42421;
      state = "running";
      return { stdout: "", stderr: "" };
    }
    if (subcommand === "bootout") {
      if (!loaded) throw notFound();
      loaded = false;
      pid = null;
      state = "unloaded";
      return { stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected launchctl subcommand: ${subcommand}`);
  };
  return {
    calls,
    exec,
    setJob(next) {
      loaded = next.loaded ?? loaded;
      pid = next.pid ?? null;
      state = next.state ?? (loaded ? (pid ? "running" : "waiting") : "unloaded");
    },
  };
}

test("isDaemonMode recognizes --daemon flag and CCDX_DAEMON truthy values", () => {
  assert.equal(isDaemonMode({}, {}), false);
  assert.equal(isDaemonMode({ daemon: true }, {}), true);
  assert.equal(isDaemonMode({}, { CCDX_DAEMON: "1" }), true);
  assert.equal(isDaemonMode({}, { CCDX_DAEMON: "true" }), true);
  assert.equal(isDaemonMode({}, { CCDX_DAEMON: "YES" }), true);
  assert.equal(isDaemonMode({}, { CCDX_DAEMON: "0" }), false);
});

test("renderLaunchAgentPlist escapes XML, sets safe daemon options, and never persists secrets", () => {
  const xml = renderLaunchAgentPlist({
    nodePath: "/opt/homebrew/bin/node",
    cliEntry: "/opt/homebrew/lib/node_modules/codex-copilot-dx/bin/cli.mjs",
    home: "/Users/alice & bob",
    env: {
      PATH: "/custom/bin:/usr/bin",
      ADAPTER_HOST: "127.0.0.1",
      ADAPTER_PORT: "2030",
      CCDX_CODEX_VISUALIZE: "1",
      GITHUB_TOKEN: "secret-github-token-never-write",
      OPENAI_API_KEY: "secret-openai-key-never-write",
      GH_TOKEN: "secret-gh-token-never-write",
    },
  });
  assert.match(xml, new RegExp(`<string>${SERVICE_LABEL}</string>`));
  assert.match(xml, /<string>--no-browser<\/string>\s*<string>--daemon<\/string>/);
  assert.match(xml, /<key>CCDX_DAEMON<\/key>\s*<string>1<\/string>/);
  assert.match(xml, /<key>ADAPTER_PORT<\/key>\s*<string>2030<\/string>/);
  assert.match(xml, /<key>CCDX_CODEX_VISUALIZE<\/key>\s*<string>1<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(xml, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(xml, /<key>ProcessType<\/key>\s*<string>Background<\/string>/);
  assert.match(xml, /\/Users\/alice &amp; bob/);
  assert.doesNotMatch(xml, /secret-github-token|secret-openai-key|secret-gh-token|GITHUB_TOKEN|OPENAI_API_KEY|GH_TOKEN/);
});

test("parseLaunchctlPrint extracts running PID, state, and last exit code", () => {
  assert.deepEqual(
    parseLaunchctlPrint("gui/501/dev.codex-copilot-dx.service = {\n  state = running\n  pid = 12345\n  last exit code = 0\n}\n"),
    { loaded: true, running: true, pid: 12345, state: "running", lastExitCode: 0 },
  );
  assert.deepEqual(
    parseLaunchctlPrint("gui/501/dev.codex-copilot-dx.service = {\n  state = not running\n  last exit code = 1\n}\n"),
    { loaded: true, running: false, pid: null, state: "not running", lastExitCode: 1 },
  );
});

test("macOS LaunchAgent install, status, stop, start, and uninstall lifecycle", async t => {
  const home = makeTempHome(t);
  const launchctl = createFakeLaunchctl();
  let adapterListening = false;
  const probeAdapter = async ({ host, port }) => adapterListening
    ? { ok: true, baseUrl: `http://${host}:${port}`, data: { version: "1.6.13" } }
    : { ok: false, baseUrl: `http://${host}:${port}` };

  const baseOpts = {
    platform: "darwin",
    home,
    uid: 501,
    env: { PATH: "/usr/bin" },
    nodePath: "/usr/local/bin/node",
    cliEntry: "/usr/local/lib/ccdx/bin/cli.mjs",
    exec: launchctl.exec,
    probeAdapter,
  };

  // Fresh install starts LaunchAgent when port is free.
  const installed = await installServiceDaemon(baseOpts);
  assert.equal(installed.status, "installed_and_started");
  assert.equal(installed.installed, true);
  assert.equal(installed.running, true);
  assert.equal(installed.pid, 42420);
  assert.equal(fs.existsSync(launchAgentPath({ home })), true);
  assert.equal(fs.existsSync(serviceLogPaths({ home }).dir), true);

  // Idempotent reinstall while unchanged and running does not bootout.
  launchctl.calls.length = 0;
  const unchanged = await installServiceDaemon(baseOpts);
  assert.equal(unchanged.status, "already_installed");
  assert.equal(unchanged.changed, false);
  assert.equal(launchctl.calls.some(args => args[0] === "bootout"), false);

  // Reinstall with changed port reloads LaunchAgent.
  launchctl.calls.length = 0;
  const reloaded = await installServiceDaemon({ ...baseOpts, env: { PATH: "/usr/bin", ADAPTER_PORT: "2099" } });
  assert.equal(reloaded.status, "reloaded");
  assert.equal(reloaded.changed, true);
  assert.equal(launchctl.calls.some(args => args[0] === "bootout"), true);
  assert.equal(launchctl.calls.some(args => args[0] === "bootstrap"), true);

  // Stop unloads LaunchAgent cleanly.
  const stopped = await stopServiceDaemon(baseOpts);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.loaded, false);
  assert.equal(stopped.running, false);
  assert.equal((await stopServiceDaemon(baseOpts)).status, "not_running");

  // Start refuses if unmanaged adapter already holds the port.
  adapterListening = true;
  await assert.rejects(startServiceDaemon(baseOpts), { code: "ccdx_service_port_in_use" });

  // Start bootstraps when port is free, and reports already_running on repeat.
  adapterListening = false;
  const started = await startServiceDaemon(baseOpts);
  assert.equal(started.status, "started");
  assert.equal(started.running, true);
  assert.equal((await startServiceDaemon(baseOpts)).status, "already_running");

  // Loaded but stopped job uses kickstart -k.
  launchctl.setJob({ loaded: true, pid: null, state: "waiting" });
  launchctl.calls.length = 0;
  const kicked = await startServiceDaemon(baseOpts);
  assert.equal(kicked.status, "started");
  assert.equal(kicked.pid, 42421);
  assert.equal(launchctl.calls.some(args => args[0] === "kickstart"), true);

  // Status shows LaunchAgent + listening gateway.
  adapterListening = true;
  const statusRes = await inspectServiceDaemon(baseOpts);
  assert.equal(statusRes.managed_by_launchd, true);
  assert.equal(statusRes.version, "1.6.13");

  // Uninstall removes plist but preserves log files.
  fs.writeFileSync(serviceLogPaths({ home }).stdout, "kept log\n");
  const uninstalled = await uninstallServiceDaemon(baseOpts);
  assert.equal(uninstalled.status, "uninstalled");
  assert.equal(fs.existsSync(launchAgentPath({ home })), false);
  assert.equal(fs.readFileSync(serviceLogPaths({ home }).stdout, "utf8"), "kept log\n");
  assert.equal((await uninstallServiceDaemon(baseOpts)).status, "not_installed");
  await assert.rejects(startServiceDaemon(baseOpts), { code: "ccdx_service_not_installed" });
});

test("install writes plist without bootstrapping when an unmanaged foreground service is listening", async t => {
  const home = makeTempHome(t);
  const launchctl = createFakeLaunchctl();
  const res = await installServiceDaemon({
    platform: "darwin",
    home,
    uid: 501,
    env: {},
    exec: launchctl.exec,
    probeAdapter: async ({ host, port }) => ({ ok: true, baseUrl: `http://${host}:${port}`, data: { version: "1.6.12" } }),
  });
  assert.equal(res.status, "installed_pending_stop");
  assert.equal(res.installed, true);
  assert.equal(res.loaded, false);
  assert.equal(launchctl.calls.some(args => args[0] === "bootstrap"), false);
  assert.match(res.message, /Stop it, then run 'ccdx service start'/);
});

test("non-macOS platforms report unsupported on status and refuse mutating service actions", async t => {
  const home = makeTempHome(t);
  const statusOut = await runServiceCommand({ action: "status", platform: "linux", home, outputFormat: "json" });
  assert.equal(JSON.parse(statusOut.output).supported, false);
  for (const action of ["install", "uninstall", "start", "stop"]) {
    await assert.rejects(
      runServiceCommand({ action, platform: "linux", home }),
      { code: "ccdx_service_unsupported_platform" },
    );
  }
});

test("service supervisor ignores SIGHUP in daemon mode and still stops cleanly on SIGTERM", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-supervisor-daemon-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "installed");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ version: "1.6.13" }));

  const processObj = Object.assign(new EventEmitter(), { platform: "darwin" });
  let stopCalls = 0;
  let exitWorker;
  const exited = new Promise(resolve => { exitWorker = resolve; });
  const ready = Promise.resolve({ version: "1.6.13", fingerprint: "fp", business: [], busy: false, activity: { active: 0, total: 0 }, health: {} });
  let workerReadyResolve;
  const workerLaunched = new Promise(resolve => { workerReadyResolve = resolve; });

  const supervisorPromise = runServiceSupervisor({
    args: ["start", "--no-browser", "--daemon"],
    env: { CCDX_DAEMON: "1", XDG_CONFIG_HOME: path.join(root, "config") },
    environment: { target },
    processObj,
    retain: () => ({ target, cleanup: () => {} }),
    verify: async () => {},
    timers: { setInterval: () => ({ unref() {} }), clearInterval() {} },
    launch: () => {
      workerReadyResolve();
      return {
        ready,
        exited,
        async call() { return { version: "1.6.13", fingerprint: "fp", business: [], busy: false, activity: { active: 0, total: 0 }, health: {} }; },
        async stop() { stopCalls += 1; exitWorker({ code: 0 }); },
        status() {},
        notice() {},
      };
    },
  });

  await workerLaunched;
  await new Promise(resolve => setTimeout(resolve, 20));
  processObj.emit("SIGHUP");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stopCalls, 0, "daemon supervisor must ignore SIGHUP");

  processObj.emit("SIGTERM");
  const code = await supervisorPromise;
  assert.equal(code, 0);
  assert.equal(stopCalls >= 1, true);
});

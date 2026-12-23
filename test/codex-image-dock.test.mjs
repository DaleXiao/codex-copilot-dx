import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createImageDockControl, imageDockPaths, resolveImageDockView } from "../src/codex-image-dock.mjs";
import { prepareImageHostLaunch, inspectImageHostLauncher } from "../src/codex-image-host-launch.mjs";
import { createClientIntegration } from "../src/client-integration.mjs";
import { createServiceControl } from "../src/service-control.mjs";
import { controlImage } from "../src/image-control.mjs";
import { runImageCommand } from "../src/cli-image.mjs";
import { collectDoctorChecks } from "../src/doctor.mjs";
import { clientStateFingerprint } from "../src/service-worker.mjs";
import { switchServiceVersion } from "../src/service-supervisor.mjs";
import { writeServicePreference } from "../src/user-settings.mjs";

function dockFixture(t, { appName = "O'App.app", manager = "Aqua", managerUid = "501", launchdValue = "", loaded = false, failSetenv = false, failHostCheck = false, failBootoutCode = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-image-dock-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: path.join(root, "cfg"), XDG_DATA_HOME: path.join(root, "data") };
  const app = path.join(root, appName);
  const codex = path.join(app, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
  const entry = path.join(root, "bin/codex-image-host.mjs");
  const node = path.join(root, "bin/node-stub");
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(codex, '#!/bin/sh\nprintf "native:%s\\n" "$1"\n', { mode: 0o700 });
  fs.writeFileSync(entry, 'console.log("host");\n', { mode: 0o600 });
  fs.writeFileSync(node, '#!/bin/sh\nprintf "host-node:%s\\n" "$*"\n', { mode: 0o700 });

  let sessionValue = launchdValue;
  let jobLoaded = loaded;
  const calls = [];
  const exec = async (cmd, args = []) => {
    calls.push([cmd, ...args]);
    if (cmd === "/bin/launchctl") {
      if (args[0] === "managername") return { stdout: `${manager}\n` };
      if (args[0] === "manageruid") return { stdout: `${managerUid}\n` };
      if (args[0] === "getenv" && args[1] === "CODEX_CLI_PATH") return { stdout: sessionValue ? `${sessionValue}\n` : "" };
      if (args[0] === "setenv" && args[1] === "CODEX_CLI_PATH") {
        if (failSetenv) throw Object.assign(new Error("setenv failed"), { code: 1 });
        sessionValue = args[2];
        return { stdout: "" };
      }
      if (args[0] === "unsetenv" && args[1] === "CODEX_CLI_PATH") {
        sessionValue = "";
        return { stdout: "" };
      }
      if (args[0] === "print" && args[1] === `gui/${managerUid}/com.ccdx.image-host`) {
        if (jobLoaded) return { stdout: "gui/501/com.ccdx.image-host = {}\n" };
        throw Object.assign(new Error("Could not find service"), { code: 113 });
      }
      if (args[0] === "bootout" && args[1] === `gui/${managerUid}/com.ccdx.image-host`) {
        jobLoaded = false;
        if (failBootoutCode !== null) throw Object.assign(new Error("Could not find service"), { code: failBootoutCode });
        return { stdout: "" };
      }
      throw new Error(`Unexpected launchctl args: ${args.join(" ")}`);
    }
    if (cmd === imageDockPaths({ home: root, env }).wrapper && args[0] === "--ccdx-host-check") {
      if (failHostCheck) throw Object.assign(new Error("check failed"), { code: 1 });
      if (process.platform === "darwin") {
        execFileSync(cmd, args, { encoding: "utf8" });
      }
      return { stdout: "" };
    }
    throw new Error(`Unexpected exec: ${cmd} ${args.join(" ")}`);
  };

  const prepare = opts => prepareImageHostLaunch({
    ...opts,
    home: root,
    env,
    platform: "darwin",
    node,
    entry,
    discoverApp: async () => ({ app }),
    exec: async () => ({ stdout: "codex-cli 0.179.0" }),
  });

  const dock = createImageDockControl({
    home: root,
    env,
    platform: "darwin",
    exec,
    prepare,
    inspectLauncher: opts => inspectImageHostLauncher({ ...opts, entry }),
    uid: () => Number(managerUid),
  });

  return {
    root, env, app, codex, entry, node, dock, calls,
    paths: imageDockPaths({ home: root, env }),
    getSessionValue: () => sessionValue,
    setSessionValue: value => { sessionValue = value; },
    setLoaded: value => { jobLoaded = value; },
  };
}

test("macOS Dock image host enable, status, syntax/plist checks, repair, and disable lifecycle", async t => {
  const f = dockFixture(t);
  assert.equal(f.dock.snapshot().state, "disabled");
  assert.equal(f.dock.snapshot().saved, false);

  // Even when image_enabled is temporarily paused, persistent dock enable prepares the owned wrapper
  // (runtime codex-image-host still fails closed per thread/start while paused).
  writeServicePreference("image_enabled", false, { home: f.root, env: f.env });

  const enabled = await f.dock.action("enable");
  assert.equal(enabled.saved, true);
  assert.equal(enabled.state, "pending_reopen");
  assert.equal(enabled.tool_registration, "unconfirmed");
  assert.equal(f.getSessionValue(), f.paths.wrapper);
  assert.equal(fs.existsSync(f.paths.state), true);
  assert.equal(fs.existsSync(f.paths.script), true);
  assert.equal(fs.existsSync(f.paths.agent), true);

  if (process.platform === "darwin") {
    execFileSync("/bin/sh", ["-n", f.paths.wrapper]);
    execFileSync("/bin/sh", ["-n", f.paths.script]);
    execFileSync("/usr/bin/plutil", ["-lint", f.paths.agent]);
    // Wrapper --ccdx-host-check succeeds while node, entry, and codex exist
    execFileSync(f.paths.wrapper, ["--ccdx-host-check"]);
    assert.match(execFileSync(f.paths.wrapper, ["probe"], { encoding: "utf8" }), /^host-node:/);
  }

  // Status confirms pending_reopen when GUI env and wrapper check pass
  assert.equal((await f.dock.action("status")).state, "pending_reopen");

  // Missing LaunchAgent triggers needs_repair and repair restores it
  fs.rmSync(f.paths.agent);
  assert.equal(f.dock.snapshot().state, "needs_repair");
  assert.equal((await f.dock.action("repair")).state, "pending_reopen");
  assert.equal(fs.existsSync(f.paths.agent), true);

  // Cleared GUI session env triggers needs_repair on status, restored by repair
  f.setSessionValue("");
  assert.equal((await f.dock.action("status")).state, "needs_repair");
  assert.equal((await f.dock.action("repair")).state, "pending_reopen");
  assert.equal(f.getSessionValue(), f.paths.wrapper);

  // Wrapper falls back directly to native codex when node or entry disappears
  if (process.platform === "darwin") {
    fs.rmSync(f.node);
    assert.throws(() => execFileSync(f.paths.wrapper, ["--ccdx-host-check"]));
    assert.equal(execFileSync(f.paths.wrapper, ["fallback-arg"], { encoding: "utf8" }).trim(), "native:fallback-arg");
    assert.equal(f.dock.snapshot().state, "needs_repair");
    // Restore node stub for disable
    fs.writeFileSync(f.node, '#!/bin/sh\nprintf "host-node:%s\\n" "$*"\n', { mode: 0o700 });
  }

  // Disable boots out loaded job, unsets CODEX_CLI_PATH, and removes owned files
  f.setLoaded(true);
  const disabled = await f.dock.action("disable");
  assert.equal(disabled.saved, false);
  assert.equal(disabled.state, "disabled");
  assert.equal(disabled.external_value_preserved, false);
  assert.equal(f.getSessionValue(), "");
  assert.equal(fs.existsSync(f.paths.agent), false);
  assert.equal(fs.existsSync(f.paths.script), false);
  assert.equal(fs.existsSync(f.paths.state), false);
  assert.ok(f.calls.some(args => args[0] === "/bin/launchctl" && args[1] === "bootout"));
});

test("Dock setup preserves custom CODEX_CLI_PATH, external file edits, and rolls back on failure", async t => {
  // 1. Existing custom GUI CODEX_CLI_PATH is preserved and reported as conflict
  const customEnv = dockFixture(t, { launchdValue: "/usr/local/bin/custom-codex" });
  assert.equal((await customEnv.dock.action("status")).state, "conflict");
  await assert.rejects(() => customEnv.dock.action("enable"), /custom Codex CLI path/i);
  assert.equal(customEnv.getSessionValue(), "/usr/local/bin/custom-codex");
  assert.equal(fs.existsSync(customEnv.paths.agent), false);

  // 2. Rollback when launchctl setenv fails leaves no partial files, including newly created wrapper
  const rollback = dockFixture(t, { failSetenv: true });
  await assert.rejects(() => rollback.dock.action("enable"), /previous settings were restored/i);
  assert.equal(fs.existsSync(rollback.paths.wrapper), false);
  assert.equal(fs.existsSync(rollback.paths.agent), false);
  assert.equal(fs.existsSync(rollback.paths.script), false);
  assert.equal(fs.existsSync(rollback.paths.state), false);
  assert.equal(rollback.getSessionValue(), "");

  // 2b. Rollback restores a pre-existing owned wrapper byte-for-byte on setenv failure
  const rollbackRestore = dockFixture(t, { failSetenv: true });
  fs.mkdirSync(path.dirname(rollbackRestore.paths.wrapper), { recursive: true });
  const priorWrapper = "#!/bin/sh\n# CCDX native image host\n# prior\n";
  fs.writeFileSync(rollbackRestore.paths.wrapper, priorWrapper, { mode: 0o700 });
  await assert.rejects(() => rollbackRestore.dock.action("enable"), /previous settings were restored/i);
  assert.equal(fs.readFileSync(rollbackRestore.paths.wrapper, "utf8"), priorWrapper);
  assert.equal(fs.existsSync(rollbackRestore.paths.agent), false);
  assert.equal(fs.existsSync(rollbackRestore.paths.script), false);
  assert.equal(fs.existsSync(rollbackRestore.paths.state), false);

  // 3. Externally modified plist or script is detected as conflict and never overwritten/deleted
  const modified = dockFixture(t);
  await modified.dock.action("enable");
  fs.appendFileSync(modified.paths.agent, "<!-- user edit -->\n");
  assert.equal(modified.dock.snapshot().state, "conflict");
  await assert.rejects(() => modified.dock.action("repair"), /changed externally/i);
  await assert.rejects(() => modified.dock.action("disable"), /changed externally/i);
  assert.match(fs.readFileSync(modified.paths.agent, "utf8"), /user edit/);

  // 4. Conflict takes precedence over needs_repair when GUI CODEX_CLI_PATH is custom and agent is absent
  const conflictOrder = dockFixture(t);
  await conflictOrder.dock.action("enable");
  fs.rmSync(conflictOrder.paths.agent);
  conflictOrder.setSessionValue("/custom/override");
  assert.equal((await conflictOrder.dock.action("status")).state, "conflict");

  // 5. Disable preserves a custom GUI CODEX_CLI_PATH if changed externally while Dock files stay owned
  const preserveOnDisable = dockFixture(t);
  await preserveOnDisable.dock.action("enable");
  preserveOnDisable.setSessionValue("/custom/after-enable");
  const result = await preserveOnDisable.dock.action("disable");
  assert.equal(result.saved, false);
  assert.equal(result.external_value_preserved, true);
  assert.equal(preserveOnDisable.getSessionValue(), "/custom/after-enable");

  // 6. Legacy 4-line wrapper (host_check: false) is flagged needs_repair by Dock control
  const legacy = dockFixture(t);
  await legacy.dock.action("enable");
  const q = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  fs.writeFileSync(legacy.paths.wrapper, "#!/bin/sh\n# CCDX native image host\n"
    + `if [ -f ${q(legacy.entry)} ]; then\n`
    + `  exec ${q(legacy.node)} ${q(legacy.entry)} '--codex' ${q(legacy.codex)} '--base-url' 'http://127.0.0.1:2026/v1' '--' "$@"\n`
    + `fi\nexec ${q(legacy.codex)} "$@"\n`, { mode: 0o700 });
  assert.equal(legacy.dock.snapshot().state, "needs_repair");
  assert.equal((await legacy.dock.action("repair")).state, "pending_reopen");
  assert.equal(inspectImageHostLauncher({ home: legacy.root, env: legacy.env, platform: "darwin", entry: legacy.entry }).host_check, true);
});

test("Dock setup rejects non-Aqua sessions and reports unsupported on non-macOS", async t => {
  const ssh = dockFixture(t, { manager: "Background" });
  await assert.rejects(() => ssh.dock.action("enable"), /graphical login session/i);

  const linux = createImageDockControl({ platform: "linux", home: ssh.root, env: ssh.env });
  assert.deepEqual(linux.snapshot(), { supported: false, saved: false, state: "unsupported", tool_registration: "unconfirmed" });
  await assert.rejects(() => linux.action("enable"), /macOS only/i);
});

test("clientIntegration.refreshDock, service-control, controlImage, cli-image, doctor, and fingerprint integration", async t => {
  const f = dockFixture(t);

  // 1. Fingerprint stays identical when Dock is disabled, and changes once Dock files exist
  const beforeFp = clientStateFingerprint({ home: f.root, env: f.env });
  // Disabled refreshDock does zero launchctl work
  const integration = createClientIntegration({ port: 2026, host: "127.0.0.1", home: f.root, env: f.env, platform: "darwin", imageDock: f.dock });
  assert.equal(await integration.refreshDock(), null);
  assert.equal(f.calls.length, 0);

  // Enable Dock via service-control, verify fingerprint changes and controlImage("check") includes dock
  const control = createServiceControl({
    home: f.root,
    env: f.env,
    platform: "darwin",
    clientIntegration: integration,
    readImages: () => true,
    readPrediction: () => ({ enabled: false }),
  });
  assert.equal(control.snapshot().features.image.dock.state, "disabled");
  const enabledSnapshot = await control.action({ action: "image", operation: "dock-enable" });
  assert.equal(enabledSnapshot.features.image.dock.state, "pending_reopen");
  assert.equal(enabledSnapshot.last_operation.feature, "image_dock");
  const afterFp = clientStateFingerprint({ home: f.root, env: f.env });
  assert.notEqual(afterFp, beforeFp);

  const checkResult = await controlImage("check", {
    home: f.root,
    env: f.env,
    platform: "darwin",
    dock: f.dock,
    connection: async () => ({ state: "verified" }),
    readSummary: () => ({ enabled: true, configured: true }),
    inspectLauncher: () => ({ exists: true, owned: true, valid: true, status: "ready" }),
    inspect: async () => ({ status: "stopped" }),
  });
  assert.equal(checkResult.dock.state, "pending_reopen");

  // 2. Startup refreshDock repairs missing GUI session env automatically
  f.setSessionValue("");
  const repaired = await integration.refreshDock();
  assert.equal(repaired.state, "pending_reopen");
  assert.equal(f.getSessionValue(), f.paths.wrapper);

  // 3. CLI dock command routes through settings API and prints scope/unconfirmed guidance
  let cliText = "";
  await runImageCommand({
    action: "dock-status",
    home: f.root,
    env: f.env,
    output: { write(chunk) { cliText += chunk; } },
    request: async ({ body }) => {
      assert.deepEqual(body, { action: "image", operation: "dock-status" });
      return control.action(body);
    },
  });
  assert.match(cliText, /Dock automatic host: pending_reopen; chat tool loading is unconfirmed\./);
  assert.match(cliText, /auto-update relaunches/i);

  // 4. Doctor read-only check surfaces ok when saved+healthy, warn when needs_repair or conflict
  const okChecks = await collectDoctorChecks({
    home: f.root,
    env: f.env,
    platform: "darwin",
    checkAdapter: false,
    inspectUpdateEnvironmentFn: () => ({ state: "checked" }),
    inspectImageHostLauncherFn: () => ({ exists: true, owned: true, valid: true, status: "ready" }),
    inspectImageDockFn: () => f.dock.snapshot(),
  });
  assert.equal(okChecks.find(c => c.id === "image-host-dock")?.kind, "ok");

  fs.rmSync(f.paths.agent);
  const warnChecks = await collectDoctorChecks({
    home: f.root,
    env: f.env,
    platform: "darwin",
    checkAdapter: false,
    inspectUpdateEnvironmentFn: () => ({ state: "checked" }),
    inspectImageHostLauncherFn: () => ({ exists: true, owned: true, valid: true, status: "ready" }),
    inspectImageDockFn: () => f.dock.snapshot(),
  });
  const dockWarn = warnChecks.find(c => c.id === "image-host-dock");
  assert.equal(dockWarn?.kind, "warn");
  assert.equal(dockWarn?.fix, "ccdx app codex image dock repair");
});

test("warm-worker handoff defers mutating Dock repair until commit so missing owned files never break or leak across rollback", async t => {
  const f = dockFixture(t);
  const profile = { home: f.root, env: f.env };
  await f.dock.action("enable");
  assert.equal(fs.existsSync(f.paths.agent), true);

  // Remove the owned LaunchAgent while the service is running.
  fs.rmSync(f.paths.agent);
  assert.equal(f.dock.snapshot().state, "needs_repair");
  const baselineFp = clientStateFingerprint(profile);
  const business = [{ id: "codex", enabled: true, source: "github", default_model: "gpt-5.4", scopes: [], models: [["github", "gpt-5.4"]], default_unavailable: false }];
  const baseline = { fingerprint: baselineFp, business, activity: { active: 0, total: 1 }, health: {} };

  const makeIntegration = () => createClientIntegration({
    port: 2026,
    host: "127.0.0.1",
    home: f.root,
    env: f.env,
    platform: "darwin",
    imageDock: f.dock,
    inspectImageLauncher: () => ({ applicable: true, exists: true, owned: true, valid: true, status: "ready" }),
    startPrediction: async () => null,
  });

  // 1. Cancelled handoff after promotion must roll back cleanly without recreating the missing LaunchAgent.
  const oldIntegration = makeIntegration();
  const rolledBackCandidate = makeIntegration();
  let cancelBeforeCommit = false;
  const oldWorkerRollback = {
    async call(action) {
      if (action === "inspect") return { busy: false, fingerprint: clientStateFingerprint(profile), business, activity: { active: 0, total: 1 }, health: {} };
      if (action === "quiesce") return { fingerprint: clientStateFingerprint(profile), business, activity: { active: 0, total: 1 }, state: { ok: true } };
      if (action === "resume") {
        await oldIntegration.start({ autoSetup: false });
        return { fingerprint: clientStateFingerprint(profile), business, health: {} };
      }
      return {};
    },
    async stop() {},
  };
  await assert.rejects(switchServiceVersion({
    worker: oldWorkerRollback,
    current: { cleanup() {} },
    candidate: { target: "next", version: "1.7.12", cleanup() {}, async install() { return { commit() {}, rollback() {} }; } },
    baseline,
    cancelled: () => cancelBeforeCommit,
    launch: () => ({
      ready: Promise.resolve({ version: "1.7.12", fingerprint: clientStateFingerprint(profile), business, health: {} }),
      async call(action) {
        if (action === "promote") {
          await rolledBackCandidate.start({ autoSetup: false });
          cancelBeforeCommit = true;
          return { fingerprint: clientStateFingerprint(profile), business, health: {} };
        }
        return {};
      },
      async stop() {},
    }),
  }), /update_cancelled/);
  assert.equal(fs.existsSync(f.paths.agent), false, "Rollback must not leave a recreated LaunchAgent on disk");
  assert.equal(clientStateFingerprint(profile), baselineFp);

  // 2. Successful handoff promotes without mutating the fingerprint, commits, and repairs Dock in post-commit activation.
  const committedCandidate = makeIntegration();
  let postCommitTask = null;
  const oldWorkerCommit = {
    async call(action) {
      if (action === "inspect") return { busy: false, fingerprint: clientStateFingerprint(profile), business, activity: { active: 0, total: 1 }, health: {} };
      if (action === "quiesce") return { fingerprint: clientStateFingerprint(profile), business, activity: { active: 0, total: 1 }, state: { ok: true } };
      return {};
    },
    async stop() {},
  };
  const switched = await switchServiceVersion({
    worker: oldWorkerCommit,
    current: { cleanup() {} },
    candidate: { target: "next", version: "1.7.12", async install() { return { commit() {}, rollback() {} }; } },
    baseline,
    launch: () => ({
      ready: Promise.resolve({ version: "1.7.12", fingerprint: clientStateFingerprint(profile), business, health: {} }),
      async call(action) {
        if (action === "promote") {
          await committedCandidate.start({ autoSetup: false });
          assert.equal(fs.existsSync(f.paths.agent), false, "Promotion must defer Dock repair until commit");
          return { fingerprint: clientStateFingerprint(profile), business, health: {} };
        }
        if (action === "commit") {
          const inspected = { fingerprint: clientStateFingerprint(profile), business, health: {} };
          postCommitTask = committedCandidate.retireImages();
          return inspected;
        }
        return {};
      },
      async stop() {},
    }),
  });
  assert.equal(switched.version, "1.7.12");
  await postCommitTask;
  assert.equal(fs.existsSync(f.paths.agent), true, "Post-commit activation must repair the missing LaunchAgent");
  assert.equal(f.dock.snapshot().state, "pending_reopen");
  assert.notEqual(clientStateFingerprint(profile), baselineFp);
});

test("resolveImageDockView requires session-sourced hosts, preserves errors, and cli-image handles dock details and offline status", async t => {
  const f = dockFixture(t);
  await f.dock.action("enable");
  const pending = f.dock.snapshot();
  assert.equal(resolveImageDockView(pending, { connected: false, tool_registration: "unconfirmed", hosts: [] }).state, "pending_reopen");
  // CCDX-launched or unsourced connected hosts must NOT falsely mark Dock as connected.
  assert.equal(
    resolveImageDockView(pending, {
      connected: true,
      tool_registration: "observed",
      hosts: [{ id: "11111111-1111-1111-1111-111111111111", pid: process.pid, connected: true, source: "ccdx_launch", threads: ["a".repeat(32)] }],
    }).state,
    "pending_reopen",
  );
  assert.equal(
    resolveImageDockView(pending, {
      connected: true,
      tool_registration: "observed",
      hosts: [{ id: "11111111-1111-1111-1111-111111111111", pid: process.pid, connected: true, threads: ["a".repeat(32)] }],
    }).state,
    "pending_reopen",
  );
  assert.deepEqual(
    resolveImageDockView(pending, {
      connected: true,
      tool_registration: "unconfirmed",
      dock_connected: true,
      dock_tool_registration: "unconfirmed",
      hosts: [{ id: "11111111-1111-1111-1111-111111111111", pid: process.pid, connected: true, source: "session", threads: [] }],
    }),
    { ...pending, state: "connected", tool_registration: "unconfirmed" },
  );
  assert.deepEqual(
    resolveImageDockView(pending, {
      connected: true,
      tool_registration: "observed",
      dock_connected: true,
      dock_tool_registration: "observed",
      hosts: [{ id: "11111111-1111-1111-1111-111111111111", pid: process.pid, connected: true, source: "session", threads: ["a".repeat(32)] }],
    }),
    { ...pending, state: "connected", tool_registration: "observed" },
  );
  for (const state of ["needs_repair", "conflict", "unreadable", "unconfirmed", "disabled", "unsupported"]) {
    const view = resolveImageDockView(
      { supported: true, saved: state !== "disabled", state, tool_registration: "unconfirmed" },
      { connected: true, tool_registration: "observed", dock_connected: true, dock_tool_registration: "observed",
        hosts: [{ id: "11111111-1111-1111-1111-111111111111", pid: process.pid, connected: true, source: "session", threads: ["a".repeat(32)] }] },
    );
    assert.equal(view.state, state, `must not mask ${state}`);
  }

  writeServicePreference("image_enabled", false, { home: f.root, env: f.env });
  const control = createServiceControl({
    home: f.root,
    env: f.env,
    platform: "darwin",
    imageDock: f.dock,
    readPrediction: () => ({ enabled: false }),
  });
  await control.action({ action: "image", operation: "report", evidence: { id: "22222222-2222-2222-2222-222222222222", pid: process.pid, event: "connected", source: "ccdx_launch" } });
  assert.equal(control.snapshot().features.image.runtime.connected, true);
  assert.equal(control.snapshot().features.image.dock.state, "pending_reopen");
  await control.action({ action: "image", operation: "report", evidence: { id: "11111111-1111-1111-1111-111111111111", pid: process.pid, event: "connected", source: "session" } });
  assert.equal(control.snapshot().features.image.dock.state, "connected");
  assert.equal(control.snapshot().features.image.dock.tool_registration, "unconfirmed");
  await control.action({ action: "image", operation: "report", evidence: { id: "11111111-1111-1111-1111-111111111111", pid: process.pid, event: "registered", thread: "a".repeat(32), source: "session" } });
  assert.equal(control.snapshot().features.image.dock.state, "connected");
  assert.equal(control.snapshot().features.image.dock.tool_registration, "observed");

  const checkResult = await controlImage("check", {
    home: f.root,
    env: f.env,
    platform: "darwin",
    dock: f.dock,
    state: { snapshot: () => control.snapshot().features.image.runtime },
    connection: async () => ({ state: "verified" }),
    readSummary: () => ({ enabled: true, configured: true }),
    inspectLauncher: () => ({ exists: true, owned: true, valid: true, status: "ready" }),
    inspect: async () => ({ status: "running", pid: process.pid, host: "connected", tool_registration: "observed" }),
  });
  assert.equal(checkResult.dock.state, "connected");
  assert.equal(checkResult.dock.tool_registration, "observed");

  // CLI passes detailedErrors: true and prints observed registration and paused-image warning when image_enabled is false.
  let statusText = "";
  let sawDetailedErrors = false;
  await runImageCommand({
    action: "dock-status",
    home: f.root,
    env: f.env,
    output: { write(chunk) { statusText += chunk; } },
    request: async ({ body, detailedErrors }) => {
      sawDetailedErrors = detailedErrors === true;
      return control.action(body);
    },
  });
  assert.equal(sawDetailedErrors, true);
  assert.match(statusText, /"state": "connected"/);
  assert.match(statusText, /Dock automatic host: connected; chat tool registration observed in a connected host\./);
  assert.match(statusText, /Image requests are currently paused/);

  // CLI dock-status falls back to local inspection when CCDX is stopped (no HTTP statusCode),
  // while still rethrowing HTTP 4xx/5xx errors from a running service.
  let offlineText = "";
  await runImageCommand({
    action: "dock-status",
    home: f.root,
    env: f.env,
    output: { write(chunk) { offlineText += chunk; } },
    request: async () => { throw new Error("Start or restart CCDX to use this tool."); },
    dockControl: () => f.dock,
  });
  assert.match(offlineText, /"state": "pending_reopen"/);
  assert.match(offlineText, /Dock automatic host: pending_reopen/);

  await assert.rejects(
    runImageCommand({
      action: "dock-status",
      home: f.root,
      env: f.env,
      output: { write() {} },
      request: async () => { throw Object.assign(new Error("Custom CODEX_CLI_PATH preserved"), { statusCode: 409 }); },
      dockControl: () => { throw new Error("must not fall back on HTTP error"); },
    }),
    /Custom CODEX_CLI_PATH preserved/,
  );

  // CLI prints last_operation.result JSON for dock-disable including external_value_preserved: true.
  writeServicePreference("image_enabled", true, { home: f.root, env: f.env });
  f.setSessionValue("/custom/preserved-after-enable");
  let disableText = "";
  await runImageCommand({
    action: "dock-disable",
    home: f.root,
    env: f.env,
    output: { write(chunk) { disableText += chunk; } },
    request: async ({ body }) => control.action(body),
  });
  assert.match(disableText, /"external_value_preserved": true/);
  assert.doesNotMatch(disableText, /Image requests are currently paused/);
});

test("Dock handles owned orphans, external orphan conflicts, bootout races, and state-first partial disable", async t => {
  // 1. Owned orphans without dock.json report needs_repair (saved: false), never auto-enable on startup,
  // and can be cleaned up via disable or adopted via enable.
  const orphan = dockFixture(t);
  await orphan.dock.action("enable");
  fs.rmSync(orphan.paths.state);
  assert.deepEqual(orphan.dock.snapshot(), { supported: true, saved: false, state: "needs_repair", tool_registration: "unconfirmed" });
  assert.equal((await orphan.dock.action("status")).state, "needs_repair");
  const integration = createClientIntegration({ port: 2026, host: "127.0.0.1", home: orphan.root, env: orphan.env, platform: "darwin", imageDock: orphan.dock });
  assert.equal(await integration.refreshDock(), null);

  const doctorOrphan = await collectDoctorChecks({
    home: orphan.root,
    env: orphan.env,
    platform: "darwin",
    checkAdapter: false,
    inspectUpdateEnvironmentFn: () => ({ state: "checked" }),
    inspectImageHostLauncherFn: () => ({ exists: true, owned: true, valid: true, status: "ready" }),
    inspectImageDockFn: () => orphan.dock.snapshot(),
  });
  assert.equal(doctorOrphan.find(c => c.id === "image-host-dock")?.kind, "warn");
  assert.equal(doctorOrphan.find(c => c.id === "image-host-dock")?.fix, "ccdx app codex image dock disable");

  const cleaned = await orphan.dock.action("disable");
  assert.equal(cleaned.saved, false);
  assert.equal(cleaned.state, "disabled");
  assert.equal(fs.existsSync(orphan.paths.agent), false);
  assert.equal(fs.existsSync(orphan.paths.script), false);
  assert.equal(orphan.getSessionValue(), "");

  // Owned orphan adoption via enable succeeds cleanly.
  await orphan.dock.action("enable");
  fs.rmSync(orphan.paths.state);
  const adopted = await orphan.dock.action("enable");
  assert.equal(adopted.saved, true);
  assert.equal(adopted.state, "pending_reopen");
  assert.equal(fs.existsSync(orphan.paths.state), true);

  // 2. External/modified orphan plist without dock.json reports conflict and is never modified or deleted.
  const external = dockFixture(t);
  fs.mkdirSync(path.dirname(external.paths.agent), { recursive: true });
  fs.writeFileSync(external.paths.agent, "<plist>user-owned</plist>\n", { mode: 0o600 });
  assert.equal(external.dock.snapshot().state, "conflict");
  assert.equal((await external.dock.action("status")).state, "conflict");
  await assert.rejects(() => external.dock.action("disable"), /changed externally/i);
  await assert.rejects(() => external.dock.action("enable"), /ownership conflict/i);
  assert.equal(fs.readFileSync(external.paths.agent, "utf8"), "<plist>user-owned</plist>\n");

  // 3. bootout racing with one-shot LaunchAgent exit (code 113 / 3) does not fail disable.
  for (const code of [113, 3]) {
    const raced = dockFixture(t, { failBootoutCode: code });
    await raced.dock.action("enable");
    raced.setLoaded(true);
    const result = await raced.dock.action("disable");
    assert.equal(result.saved, false);
    assert.equal(result.state, "disabled");
  }

  // 4. Partial disable deletes dock.json first so a file-removal error leaves saved: false (never re-enabled on startup).
  const partial = dockFixture(t);
  await partial.dock.action("enable");
  const originalRm = fs.rmSync;
  t.mock.method(fs, "rmSync", (target, opts) => {
    if (target === partial.paths.agent) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return originalRm.call(fs, target, opts);
  });
  await assert.rejects(() => partial.dock.action("disable"), /EACCES/);
  assert.equal(fs.existsSync(partial.paths.state), false, "dock.json must be removed before agent/script deletion");
  assert.equal(fs.existsSync(partial.paths.script), false, "remaining owned files should still be cleaned up");
  assert.equal(fs.existsSync(partial.paths.agent), true);
  assert.deepEqual(partial.dock.snapshot(), { supported: true, saved: false, state: "needs_repair", tool_registration: "unconfirmed" });

  // 5. Rejecting a user-owned custom wrapper leaves its exact file inode and metadata untouched.
  const customWrapper = dockFixture(t);
  fs.mkdirSync(path.dirname(customWrapper.paths.wrapper), { recursive: true });
  fs.writeFileSync(customWrapper.paths.wrapper, "#!/bin/sh\necho custom-user-wrapper\n", { mode: 0o755 });
  const beforeStat = fs.lstatSync(customWrapper.paths.wrapper);
  await assert.rejects(() => customWrapper.dock.action("enable"), /custom|ownership|preserved|launcher/i);
  const afterStat = fs.lstatSync(customWrapper.paths.wrapper);
  assert.equal(afterStat.ino, beforeStat.ino, "custom wrapper inode must remain untouched when preparation refuses ownership");
  assert.equal(afterStat.mode, beforeStat.mode);
  assert.equal(fs.readFileSync(customWrapper.paths.wrapper, "utf8"), "#!/bin/sh\necho custom-user-wrapper\n");

  // 6. A directory-creation error (e.g., EACCES creating LaunchAgents) after prepare rolls back the newly created wrapper.
  const mkdirFail = dockFixture(t);
  const originalMkdir = fs.mkdirSync;
  const launchAgentsDir = path.dirname(mkdirFail.paths.agent);
  const mkdirMock = t.mock.method(fs, "mkdirSync", (target, opts) => {
    if (target === launchAgentsDir) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return originalMkdir.call(fs, target, opts);
  });
  await assert.rejects(() => mkdirFail.dock.action("enable"), /previous settings were restored/i);
  mkdirMock.mock.restore();
  assert.equal(fs.existsSync(mkdirFail.paths.wrapper), false, "freshly prepared wrapper must be removed when post-prepare mkdir fails");
  assert.equal(fs.existsSync(mkdirFail.paths.agent), false);
  assert.equal(fs.existsSync(mkdirFail.paths.script), false);
  assert.equal(fs.existsSync(mkdirFail.paths.state), false);

  // 7. Rolling back after post-prepare mkdir EACCES on an existing owned launcher restores its original mode (e.g. 0755) and inode.
  const existingModeFail = dockFixture(t);
  await existingModeFail.dock.action("enable");
  await existingModeFail.dock.action("disable");
  assert.equal(fs.existsSync(existingModeFail.paths.wrapper), true);
  fs.chmodSync(existingModeFail.paths.wrapper, 0o755);
  const existingBefore = fs.lstatSync(existingModeFail.paths.wrapper);
  const existingBytes = fs.readFileSync(existingModeFail.paths.wrapper);
  const existingLaunchAgentsDir = path.dirname(existingModeFail.paths.agent);
  const restoreMkdir = t.mock.method(fs, "mkdirSync", (target, opts) => {
    if (target === existingLaunchAgentsDir) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return originalMkdir.call(fs, target, opts);
  });
  await assert.rejects(() => existingModeFail.dock.action("enable"), /previous settings were restored/i);
  restoreMkdir.mock.restore();
  const existingAfter = fs.lstatSync(existingModeFail.paths.wrapper);
  assert.equal(existingAfter.mode & 0o777, existingBefore.mode & 0o777, "existing owned wrapper mode must be restored on rollback");
  if (process.platform !== "win32") assert.equal(existingAfter.mode & 0o777, 0o755);
  assert.equal(existingAfter.ino, existingBefore.ino, "unchanged existing owned wrapper inode should be preserved when only mode is restored");
  assert.deepEqual(fs.readFileSync(existingModeFail.paths.wrapper), existingBytes);
  assert.equal(fs.existsSync(existingModeFail.paths.agent), false);
  assert.equal(fs.existsSync(existingModeFail.paths.script), false);
  assert.equal(fs.existsSync(existingModeFail.paths.state), false);
});

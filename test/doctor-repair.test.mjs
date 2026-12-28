import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repairCodexConfig } from "../src/codex-config-doctor.mjs";
import { repairDoctor } from "../src/doctor-repair.mjs";
import { runDoctor, collectDoctorChecks, inspectAdapterCompatibility, inspectGitHubTokenOnline } from "../src/doctor.mjs";
import { initialCodexConfig } from "../src/config.mjs";
import { writeToken } from "../src/auth.mjs";

function fixture(t, content) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-doctor-repair-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, ".codex", "config.toml");
  if (content !== undefined) { fs.mkdirSync(path.dirname(file), { recursive: true });fs.writeFileSync(file, content); }
  return { home, file, env: {} };
}

test("Windows source checkouts are informational, not broken global command installations", async t => {
  const f = fixture(t, initialCodexConfig(2026, "127.0.0.1"));writeToken("ghu_fixture", f.home);
  const checks = await collectDoctorChecks({ ...f, platform: "win32", checkAdapter: false,
    inspectWindowsCommandFn: () => ({ status: "checkout" }), inspectUpdateEnvironmentFn: () => ({ state: "checkout" }),
    inspectCredentialPermissionsFn: () => "private" });
  assert.equal(checks.find(check => check.id === "windows-command").kind, "info");
});

test("doctor config repair shares startup transformations, backs up changes and preserves unrelated and explicit settings", t => {
  const original = initialCodexConfig(2026, "127.0.0.1").replaceAll(":2026", ":9999")
    .replace("context_management = true", "context_management = false") + '\n[mcp_servers.user_owned]\ncommand="custom"\n';
  const f = fixture(t, original);
  assert.equal(repairCodexConfig(f).status, "verified");
  assert.equal(fs.readFileSync(f.file + ".ccdx-doctor.bak", "utf8"), original);
  const fixed = fs.readFileSync(f.file, "utf8");
  assert.match(fixed, /:2026\/v1/);assert.match(fixed, /context_management = false/);assert.match(fixed, /command="custom"/);
  assert.equal(repairCodexConfig(f).changed, false);
  assert.equal(fs.readFileSync(f.file + ".ccdx-doctor.bak", "utf8"), original);
});

test("invalid config is preserved and missing config is created without installing image or prediction integrations", t => {
  const invalid = fixture(t, 'model = "unterminated');
  assert.equal(repairCodexConfig(invalid).status, "preserved");
  assert.equal(fs.readFileSync(invalid.file, "utf8"), 'model = "unterminated');
  const missing = fixture(t);
  assert.equal(repairCodexConfig(missing).status, "verified");
  assert.doesNotMatch(fs.readFileSync(missing.file, "utf8"), /mcp_servers|prediction|image/);
});

test("repairs run once, recheck owned results once, preserve credentials and disabled optional features", async t => {
  const f = fixture(t);let commands = 0, configs = 0, inspections = 0;
  const checks = await repairDoctor({ ...f, platform: "win32",
    command(options) { commands++;return { status: "ready", changed: options.repair }; },
    config() { configs++;return { status: "verified", changed: true }; },
    inspectConfig() { inspections++;return []; }, savedToken: () => "fixture",
    importToken: () => assert.fail("saved token must not be replaced"),
    predictionSettings: () => ({ enabled: false }), fixPrediction: () => assert.fail("disabled prediction must not be touched"),
  });
  assert.equal(commands, 2);assert.equal(configs, 1);assert.equal(inspections, 1);
  assert.equal(checks.find(check => check.id === "windows-command").result, "fixed_verified");
  assert.equal(checks.at(-1).result, "disabled");
});

test("partial repair reports a required App relaunch rather than claiming prediction visibility", async t => {
  const f = fixture(t);let fixes = 0;
  const checks = await repairDoctor({ ...f, command: () => ({ status: "not_applicable" }), config: () => ({ status: "unchanged" }),
    inspectConfig: () => [], savedToken: () => "fixture", predictionSettings: () => ({ enabled: true }),
    fixPrediction: async () => { fixes++;return { status: "needs_app_relaunch" }; },
  });
  assert.equal(fixes, 1);assert.equal(checks.at(-1).kind, "warn");
  assert.equal(checks.at(-1).result, "needs_app_relaunch");
  assert.match(checks.at(-1).message, /visibility is not verified/);
});

test("doctor JSON is standalone, redacted and separates before checks from verified repairs", async t => {
  const f = fixture(t, initialCodexConfig(2026, "127.0.0.1"));
  writeToken("ghu_fixture", f.home);
  const lines = [];
  const checks = await runDoctor({ ...f, checkAdapter: false, json: true, fix: true, log: value => lines.push(value),
    inspectUpdateEnvironmentFn: () => ({ state: "matched" }),
    repairDoctorFn: async () => [{ id: "codex-config", kind: "ok", result: "fixed_verified", message: "verified ghp_testsecret" }],
  });
  assert.equal(lines.length, 1);
  const report = JSON.parse(lines[0]);assert.equal(report.repair_requested, true);
  assert.ok(report.before_checks.length > 0);assert.ok(checks.every(check => !check.message.includes("ghp_testsecret")));
  assert.equal(checks.filter(check => check.id === "codex-config").length, 1);
});

test("doctor cannot count HTTP 200 business failures or incomplete/contradictory streams as completion", async () => {
  for (const failure of ["failed", "incomplete", "missing", "contradictory"]) {
    const checks = await inspectAdapterCompatibility({ fetchImpl: async (url, init) => {
      if (url.endsWith("/models")) return Response.json({ data: [{ id: "gpt-test", supported_endpoints: ["/responses"] }] });
      if (url.endsWith("/compact")) return Response.json({ id: "compact", object: "response.compaction", output: [{ type: "compaction" }] });
      if (JSON.parse(init.body).stream) {
        const event = { type: "response.completed", response: { status: "completed" } };
        const events = failure === "contradictory" ? [event, { type: "response.failed" }] : [event];
        return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      }
      return Response.json({ id: "resp", status: failure === "contradictory" ? "completed" : failure === "missing" ? undefined : failure, output: [] });
    } });
    assert.ok(checks.some(check => check.kind === "err" && /did not (complete|finish)/.test(check.message)), failure);
  }
});

test("online doctor rejects HTTP 200 error envelopes instead of reporting zero models as success", async t => {
  const f = fixture(t);writeToken("ghu_fixture", f.home);
  const checks = await inspectGitHubTokenOnline({ ...f, fetchImpl: async url => Response.json(url.endsWith("/user")
    ? { login: "fixture", id: 1 } : url.endsWith("/token") ? { token: "service" } : { error: { message: "business failure" } }) });
  assert.equal(checks.at(-1).kind, "err");assert.match(checks.at(-1).message, /despite HTTP 200/);
});

test("repairDoctor reclaims unreferenced Antigravity catalog slots only when Antigravity is stopped", async t => {
  const f = fixture(t, initialCodexConfig(2026, "127.0.0.1"));
  const configDir = path.join(f.home, ".config");
  const env = { XDG_CONFIG_HOME: configDir, APPDATA: configDir };
  const { userSettingsPath } = await import("../src/user-settings.mjs");
  const { antigravityCatalogIdentifiersPath } = await import("../src/antigravity-catalog-state.mjs");
  const settingsPath = userSettingsPath({ home: f.home, env });
  const slotsPath = antigravityCatalogIdentifiersPath({ home: f.home, env });
  const dir = path.dirname(slotsPath);
  fs.mkdirSync(dir, { recursive: true });
  const routesPath = path.join(dir, "antigravity-conversations.json");

  const entries = {};
  for (let i = 0; i < 85; i++) entries[`ccdx-copilot-retired-${i}-high`] = `MODEL_PLACEHOLDER_M${500 + i}`;
  entries["ccdx-copilot-selected-high"] = "MODEL_PLACEHOLDER_M585";
  entries["ccdx-copilot-default-high"] = "MODEL_PLACEHOLDER_M586";
  entries["ccdx-copilot-pending-high"] = "MODEL_PLACEHOLDER_M587";
  entries["ccdx-copilot-seed-high"] = "MODEL_PLACEHOLDER_M588";
  entries["ccdx-copilot-conversation-high"] = "MODEL_PLACEHOLDER_M589";
  entries["ccdx-copilot-continuation-high"] = "MODEL_PLACEHOLDER_M590";
  fs.writeFileSync(slotsPath, JSON.stringify(entries), { mode: 0o600 });
  fs.writeFileSync(settingsPath, JSON.stringify({
    gemini_antigravity_models: ["ccdx-copilot-selected-high"],
    gemini_antigravity_default_model: "ccdx-copilot-default-high",
    gemini_antigravity_pending_catalog: { selected_models: ["ccdx-copilot-pending-high"], default_model: null, native_source: null },
    gemini_antigravity_catalog_seed: { selected_models: ["ccdx-copilot-seed-high"], default_model: null, native_source: null },
  }), { mode: 0o600 });
  fs.writeFileSync(routesPath, JSON.stringify({
    ["a".repeat(64)]: { owner: "b".repeat(64), model: "ccdx-copilot-conversation-high", startedAt: 1 },
  }), { mode: 0o600 });

  const { createAntigravityContinuationStore } = await import("../src/antigravity-continuation-store.mjs");
  const store = createAntigravityContinuationStore({ home: f.home, env });
  store.change("scope-1", "owner-1", db => {
    db.put("wire-model", "model", "verified", { id: "ccdx-copilot-continuation-high" });
  });
  store.close();

  const baseRepairOptions = {
    home: f.home, env,
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
  };

  // Running Antigravity refuses cleanup and leaves all 91 slots intact.
  const runningChecks = await repairDoctor({
    ...baseRepairOptions,
    inspectAntigravityApp: async () => ({ status: "running", pids: [1234] }),
  });
  const runningSlot = runningChecks.find(check => check.id === "antigravity-catalog-slots");
  assert.equal(runningSlot?.kind, "warn");
  assert.equal(runningSlot?.result, "needs_app_quit");
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(slotsPath, "utf8"))).length, 91);

  // Corrupt conversation routes fail closed without modifying slots.
  const savedRoutes = fs.readFileSync(routesPath, "utf8");
  fs.writeFileSync(routesPath, "{corrupt", { mode: 0o600 });
  const corruptChecks = await repairDoctor({
    ...baseRepairOptions,
    inspectAntigravityApp: async () => ({ status: "stopped", pids: [] }),
  });
  assert.equal(corruptChecks.find(check => check.id === "antigravity-catalog-slots")?.result, "needs_review");
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(slotsPath, "utf8"))).length, 91);
  fs.writeFileSync(routesPath, savedRoutes, { mode: 0o600 });

  // Stopped Antigravity safely reclaims unreferenced retired slots and obsolete catalog seed.
  const stoppedChecks = await repairDoctor({
    ...baseRepairOptions,
    inspectAntigravityApp: async () => ({ status: "stopped", pids: [] }),
  });
  const stoppedSlot = stoppedChecks.find(check => check.id === "antigravity-catalog-slots");
  assert.equal(stoppedSlot?.kind, "ok");
  assert.equal(stoppedSlot?.result, "fixed_verified");
  assert.match(stoppedSlot?.message, /Reclaimed 86 unreferenced Antigravity model slot\(s\) \(91\/100 -> 5\/100\)/);
  const remaining = JSON.parse(fs.readFileSync(slotsPath, "utf8"));
  assert.deepEqual(remaining, {
    "ccdx-copilot-selected-high": "MODEL_PLACEHOLDER_M585",
    "ccdx-copilot-default-high": "MODEL_PLACEHOLDER_M586",
    "ccdx-copilot-pending-high": "MODEL_PLACEHOLDER_M587",
    "ccdx-copilot-conversation-high": "MODEL_PLACEHOLDER_M589",
    "ccdx-copilot-continuation-high": "MODEL_PLACEHOLDER_M590",
  });
  const updatedSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.equal(Object.hasOwn(updatedSettings, "gemini_antigravity_catalog_seed"), false);
});

test("createAntigravityCatalogIdentifiers clears obsolete gemini_antigravity_catalog_seed once persisted", async t => {
  const f = fixture(t);
  const configDir = path.join(f.home, ".config");
  const env = { XDG_CONFIG_HOME: configDir, APPDATA: configDir };
  const { userSettingsPath } = await import("../src/user-settings.mjs");
  const { createAntigravityCatalogIdentifiers } = await import("../src/antigravity-catalog-state.mjs");
  const settingsPath = userSettingsPath({ home: f.home, env });
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({
    gemini_antigravity_models: ["ccdx-copilot-active-high"],
    gemini_antigravity_catalog_seed: { selected_models: ["ccdx-copilot-seed-high"], default_model: null, native_source: null },
  }), { mode: 0o600 });

  const withIdentifiers = createAntigravityCatalogIdentifiers({ home: f.home, env });
  // Empty identifier table preserves seed until identifiers are actually written.
  await withIdentifiers(() => "empty");
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(settingsPath, "utf8")), "gemini_antigravity_catalog_seed"), true);
  // Persisting at least one identifier retires the obsolete one-time seed.
  await withIdentifiers(identifiers => {
    identifiers.set("ccdx-copilot-active-high", "MODEL_PLACEHOLDER_M500");
    return "populated";
  });
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(settingsPath, "utf8")), "gemini_antigravity_catalog_seed"), false);
});

test("doctor --fix cleans stale partial and verified-unused legacy unowned runtimes while preserving active, recent, running-post-boot, or unverified snapshots", async t => {
  const f = fixture(t);
  const root = path.join(f.home, ".local", "share", "codex-copilot-dx", "runtime");
  const oldOrphan = path.join(root, "current-old999");
  const activeOrphan = path.join(root, "current-run555");
  const recentOrphan = path.join(root, "current-new888");
  const incomplete = path.join(root, "current-inc777");
  fs.mkdirSync(incomplete, { recursive: true });
  for (const dir of [oldOrphan, activeOrphan, recentOrphan]) {
    fs.mkdirSync(path.join(dir, "codex-copilot-dx"), { recursive: true });
    fs.writeFileSync(path.join(dir, "codex-copilot-dx", "package.json"), '{"version":"1.6.4"}');
  }
  const ancient = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(oldOrphan, ancient, ancient);
  fs.utimesSync(path.join(oldOrphan, "codex-copilot-dx", "package.json"), ancient, ancient);
  fs.utimesSync(activeOrphan, ancient, ancient);
  fs.utimesSync(path.join(activeOrphan, "codex-copilot-dx", "package.json"), ancient, ancient);
  fs.utimesSync(incomplete, ancient, ancient);

  // If process inspection fails, complete legacy unowned runtimes are preserved (fail-closed).
  const failClosed = await repairDoctor({
    ...f,
    adapterRunning: false,
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
    listProcessCommands: async () => null,
  });
  assert.match(failClosed.find(check => check.id === "nightly-runtimes")?.message, /removed 1 stale directory/);
  assert.equal(fs.existsSync(incomplete), false);
  assert.equal(fs.existsSync(oldOrphan), true);
  assert.equal(fs.existsSync(activeOrphan), true);

  // While adapter is running and snapshot is post-boot, legacy unowned snapshot is preserved with needs_service_stop.
  const runningPostBoot = await repairDoctor({
    ...f,
    adapterRunning: true,
    bootTimeMs: ancient.getTime() - 60_000,
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
    listProcessCommands: async () => [],
  });
  const runningCheck = runningPostBoot.find(check => check.id === "nightly-runtimes");
  assert.equal(runningCheck?.kind, "warn");
  assert.equal(runningCheck?.result, "needs_service_stop");
  assert.equal(fs.existsSync(oldOrphan), true);

  // With adapter stopped and verified process table, unused >24h orphan is reclaimed while active and recent survive.
  const checks = await repairDoctor({
    ...f,
    adapterRunning: false,
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
    listProcessCommands: async () => [`node ${path.join(activeOrphan, "codex-copilot-dx", "bin", "cli.mjs")}`],
  });
  const runtimeCheck = checks.find(check => check.id === "nightly-runtimes");
  assert.equal(runtimeCheck?.kind, "ok");
  assert.equal(runtimeCheck?.result, "fixed_verified");
  assert.match(runtimeCheck.message, /removed 1 stale directory \(2 preserved\)/);
  assert.equal(fs.existsSync(oldOrphan), false);
  assert.equal(fs.existsSync(activeOrphan), true);
  assert.equal(fs.existsSync(recentOrphan), true);
});

test("doctor --fix refreshes stale native image host launchers before reclaiming runtime snapshots and preserves referenced snapshots on failure", async t => {
  const f = fixture(t);
  const configDir = path.join(f.home, ".config");
  const env = { XDG_CONFIG_HOME: configDir };
  const root = path.join(f.home, ".local", "share", "codex-copilot-dx", "runtime");
  const snapDir = path.join(root, "current-684f2b");
  const snapEntry = path.join(snapDir, "codex-copilot-dx", "bin", "codex-image-host.mjs");
  const stableEntry = path.join(f.home, "installed", "bin", "codex-image-host.mjs");
  const fakeCodex = path.join(f.home, "ChatGPT.app", "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex");
  for (const file of [snapEntry, stableEntry, fakeCodex]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "fixture");
  }
  fs.writeFileSync(path.join(snapDir, "codex-copilot-dx", "package.json"), '{"version":"1.6.4"}');
  const ancient = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(snapDir, ancient, ancient);

  const { imageHostLauncherPath, inspectImageHostLauncher, prepareImageHostLaunch } = await import("../src/codex-image-host-launch.mjs");
  const launcherPath = imageHostLauncherPath({ home: f.home, env });
  fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
  fs.writeFileSync(launcherPath, `#!/bin/sh\n# CCDX native image host\nif [ -f '${snapEntry}' ]; then\n  exec '${process.execPath}' '${snapEntry}' '--codex' '${fakeCodex}' '--base-url' 'http://127.0.0.1:2026/v1' '--' "$@"\nfi\nexec '${fakeCodex}' "$@"\n`, { mode: 0o700 });

  // When launcher refresh fails (e.g. App unavailable), snapshot referenced by launcher must NOT be deleted.
  const failedChecks = await repairDoctor({
    home: f.home, env, platform: "darwin",
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
    inspectImageLauncher: opts => inspectImageHostLauncher({ ...opts, entry: stableEntry }),
    prepareImageLauncher: async () => { throw new Error("App unavailable"); },
    listProcessCommands: async () => [],
  });
  assert.equal(failedChecks.find(check => check.id === "image-host-launcher")?.kind, "warn");
  assert.equal(fs.existsSync(snapDir), true, "snapshot referenced by unrefreshed launcher must be excluded from pruning");

  // When launcher refresh succeeds, the wrapper updates to the installed entry and verified-unused snapshot is reclaimed.
  const okChecks = await repairDoctor({
    home: f.home, env, platform: "darwin",
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
    inspectImageLauncher: opts => inspectImageHostLauncher({ ...opts, entry: stableEntry }),
    prepareImageLauncher: opts => prepareImageHostLaunch({
      ...opts,
      entry: stableEntry,
      node: process.execPath,
      discoverApp: async () => ({ app: path.join(f.home, "ChatGPT.app") }),
      exec: async () => ({ stdout: "codex-cli 0.166.0" }),
    }),
    listProcessCommands: async () => [],
  });
  assert.equal(okChecks.find(check => check.id === "image-host-launcher")?.result, "fixed_verified");
  assert.equal(okChecks.find(check => check.id === "nightly-runtimes")?.result, "fixed_verified");
  assert.equal(fs.existsSync(snapDir), false, "unreferenced stale snapshot should be cleaned after launcher refresh");

  // Custom non-CCDX launcher is preserved without overwriting.
  fs.writeFileSync(launcherPath, "#!/bin/sh\nexec /custom/codex \"$@\"\n", { mode: 0o700 });
  const customChecks = await repairDoctor({
    home: f.home, env, platform: "darwin",
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
  });
  assert.equal(customChecks.find(check => check.id === "image-host-launcher")?.result, "preserved");
  assert.match(fs.readFileSync(launcherPath, "utf8"), /\/custom\/codex/);
});

test("doctor warns on legacy auto_vacuum=NONE continuation DB and doctor --fix migrates only when adapter is stopped", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { accessSettingsPath } = await import("../src/access-settings.mjs");
  const f = fixture(t, initialCodexConfig(2026, "127.0.0.1"));
  const env = { XDG_CONFIG_HOME: path.join(f.home, ".config") };
  const file = path.join(path.dirname(accessSettingsPath({ home: f.home, env })), "antigravity-continuation.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA auto_vacuum = NONE; CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO t VALUES (1, 'hello');");
  db.close();

  const doctorChecks = await collectDoctorChecks({
    home: f.home, env, checkAdapter: false,
    inspectUpdateEnvironmentFn: () => ({ state: "matched" }),
    inspectCredentialPermissionsFn: () => "private",
  });
  const warn = doctorChecks.find(check => check.id === "antigravity-continuation-storage");
  assert.equal(warn?.kind, "warn");
  assert.equal(warn?.fix, "ccdx doctor --fix");

  const baseRepair = {
    home: f.home, env,
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
  };

  // Running adapter refuses VACUUM migration.
  const busyChecks = await repairDoctor({ ...baseRepair, adapterRunning: true });
  const busyRes = busyChecks.find(check => check.id === "antigravity-continuation-storage");
  assert.equal(busyRes?.kind, "warn");
  assert.equal(busyRes?.result, "needs_service_stop");

  // Stopped adapter migrates cleanly to incremental auto_vacuum.
  const fixedChecks = await repairDoctor({ ...baseRepair, adapterRunning: false });
  const fixedRes = fixedChecks.find(check => check.id === "antigravity-continuation-storage");
  assert.equal(fixedRes?.kind, "ok");
  assert.equal(fixedRes?.result, "fixed_verified");

  const verifyDb = new DatabaseSync(file, { readOnly: true });
  assert.equal(verifyDb.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
  assert.equal(verifyDb.prepare("SELECT body FROM t WHERE id = 1").get().body, "hello");
  verifyDb.close();
});

test("doctor warns on bloated auto_vacuum=2 continuation DB and stale recoveries, and doctor --fix compacts only when stopped", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { accessSettingsPath } = await import("../src/access-settings.mjs");
  const f = fixture(t, initialCodexConfig(2026, "127.0.0.1"));
  const env = { XDG_CONFIG_HOME: path.join(f.home, ".config") };
  const file = path.join(path.dirname(accessSettingsPath({ home: f.home, env })), "antigravity-continuation.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const oldAccessed = Date.now() - 10 * 86_400_000;
  db.exec(`
    PRAGMA auto_vacuum = INCREMENTAL;
    PRAGMA journal_mode = WAL;
    CREATE TABLE scopes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, accessed INTEGER NOT NULL);
    CREATE TABLE records (scope TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope, kind, id));
    CREATE TABLE storage (id INTEGER PRIMARY KEY CHECK(id = 1), bytes INTEGER NOT NULL);
    INSERT INTO storage VALUES (1, 1024);
    INSERT INTO scopes VALUES ('s-old', 'o1', ${oldAccessed});
    INSERT INTO records VALUES ('s-old', 'attempt', 'a1', 'tool_wait', 'keep-me');
  `);
  // Create >32 MiB of reclaimable freelist pages inside an auto_vacuum=2 database.
  const insert = db.prepare("INSERT INTO records VALUES ('s-old', 'tools', ?, 'verified', ?)");
  const chunk = "x".repeat(1024 * 1024);
  db.exec("BEGIN IMMEDIATE;");
  for (let i = 0; i < 36; i++) insert.run(`bloat-${i}`, chunk);
  db.exec("COMMIT; DELETE FROM records WHERE kind = 'tools'; PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();
  const sizeBefore = fs.statSync(file).size;
  assert.ok(sizeBefore > 32 * 1024 * 1024);

  const doctorChecks = await collectDoctorChecks({
    home: f.home, env, checkAdapter: false,
    inspectUpdateEnvironmentFn: () => ({ state: "matched" }),
    inspectCredentialPermissionsFn: () => "private",
  });
  const storageWarn = doctorChecks.find(check => check.id === "antigravity-continuation-storage");
  assert.equal(storageWarn?.kind, "warn");
  assert.match(storageWarn?.message || "", /reclaimable freelist/i);
  assert.equal(storageWarn?.fix, "ccdx doctor --fix");

  const staleWarn = doctorChecks.find(check => check.id === "antigravity-stale-recoveries");
  assert.equal(staleWarn?.kind, "warn");
  assert.match(staleWarn?.message || "", /1 stale recovery record older than 7 days/);
  assert.equal(staleWarn?.fix, "ccdx app antigravity recover --prune-stale");

  const baseRepair = {
    home: f.home, env,
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
  };

  // Running adapter refuses VACUUM compaction.
  const busyChecks = await repairDoctor({ ...baseRepair, adapterRunning: true });
  const busyRes = busyChecks.find(check => check.id === "antigravity-continuation-storage");
  assert.equal(busyRes?.kind, "warn");
  assert.equal(busyRes?.result, "needs_service_stop");

  // Stopped adapter compacts cleanly and preserves data.
  const fixedChecks = await repairDoctor({ ...baseRepair, adapterRunning: false });
  const fixedRes = fixedChecks.find(check => check.id === "antigravity-continuation-storage");
  assert.equal(fixedRes?.kind, "ok");
  assert.equal(fixedRes?.result, "fixed_verified");

  assert.ok(fs.statSync(file).size < 1024 * 1024, "compaction must shrink bloated freelist back below 1 MiB");
  const verifyDb = new DatabaseSync(file, { readOnly: true });
  assert.equal(verifyDb.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
  assert.equal(verifyDb.prepare("SELECT body FROM records WHERE id = 'a1'").get().body, "keep-me");
  verifyDb.close();
});

test("doctor aligns antigravity-stale-recoveries guidance with active running adapter owners", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { accessSettingsPath } = await import("../src/access-settings.mjs");
  const f = fixture(t, initialCodexConfig(2026, "127.0.0.1"));
  const env = { XDG_CONFIG_HOME: path.join(f.home, ".config") };
  const file = path.join(path.dirname(accessSettingsPath({ home: f.home, env })), "antigravity-continuation.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const oldAccessed = Date.now() - 10 * 86_400_000;
  db.exec(`
    PRAGMA auto_vacuum = INCREMENTAL;
    CREATE TABLE scopes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, accessed INTEGER NOT NULL);
    CREATE TABLE records (scope TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope, kind, id));
    CREATE TABLE storage (id INTEGER PRIMARY KEY CHECK(id = 1), bytes INTEGER NOT NULL);
    INSERT INTO storage VALUES (1, 1024);
    INSERT INTO scopes VALUES ('s-old-1', 'o1', ${oldAccessed});
    INSERT INTO scopes VALUES ('s-old-2', 'o2', ${oldAccessed});
    INSERT INTO records VALUES ('s-old-1', 'attempt', 'a1', 'tool_wait', 'keep-1');
    INSERT INTO records VALUES ('s-old-2', 'attempt', 'a2', 'tool_wait', 'keep-2');
  `);
  db.close();

  const runDoctor = gemini => collectDoctorChecks({
    home: f.home,
    env,
    checkAdapter: true,
    checkRunningAdapterFn: async () => ({
      ok: true,
      baseUrl: "http://127.0.0.1:4141",
      data: { version: "1.7.14", gemini },
    }),
    inspectCodexClientFn: async () => [],
    inspectUpdateEnvironmentFn: () => ({ state: "matched" }),
    inspectCredentialPermissionsFn: () => "private",
  });

  // 1. Running adapter with Antigravity inactive must warn honestly without advertising a failing fix.
  const inactiveChecks = await runDoctor({ enabled: false, source_enabled: true, enterprise_gateway_running: false, stale_recoveries: 0 });
  const inactiveWarn = inactiveChecks.find(check => check.id === "antigravity-stale-recoveries");
  assert.equal(inactiveWarn?.kind, "warn");
  assert.match(inactiveWarn?.message || "", /inactive on the running adapter/i);
  assert.equal(inactiveWarn?.fix, undefined);

  // 2. Running adapter with active Antigravity but 0 stale rows for the active owner must not suggest a no-op prune fix.
  const foreignOnlyChecks = await runDoctor({ enabled: true, source_enabled: true, enterprise_gateway_running: false, stale_recoveries: 0 });
  const foreignOnlyWarn = foreignOnlyChecks.find(check => check.id === "antigravity-stale-recoveries");
  assert.equal(foreignOnlyWarn?.kind, "warn");
  assert.match(foreignOnlyWarn?.message || "", /inactive or former Antigravity owners/i);
  assert.equal(foreignOnlyWarn?.fix, undefined);

  // 3. Running adapter with partial active-owner stale rows keeps fix and explains the split.
  const partialChecks = await runDoctor({ enabled: true, source_enabled: true, enterprise_gateway_running: false, stale_recoveries: 1 });
  const partialWarn = partialChecks.find(check => check.id === "antigravity-stale-recoveries");
  assert.equal(partialWarn?.kind, "warn");
  assert.match(partialWarn?.message || "", /1 under active Antigravity owner\(s\), 1 under inactive or former owners/);
  assert.equal(partialWarn?.fix, "ccdx app antigravity recover --prune-stale");

  // 4. Running adapter with all stale rows under active owners (or fast capped null) keeps the standard fix.
  const activeChecks = await runDoctor({ enabled: true, source_enabled: true, enterprise_gateway_running: false, stale_recoveries: 2 });
  const activeWarn = activeChecks.find(check => check.id === "antigravity-stale-recoveries");
  assert.equal(activeWarn?.kind, "warn");
  assert.equal(activeWarn?.fix, "ccdx app antigravity recover --prune-stale");
});

test("doctor --fix surfaces continuation storage backup_failed cleanly and notes preserved backups on post-backup failure", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { accessSettingsPath } = await import("../src/access-settings.mjs");
  const f = fixture(t, initialCodexConfig(2026, "127.0.0.1"));
  const env = { XDG_CONFIG_HOME: path.join(f.home, ".config") };
  const file = path.join(path.dirname(accessSettingsPath({ home: f.home, env })), "antigravity-continuation.sqlite");
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA auto_vacuum = NONE; CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO t VALUES (1, 'hello');");
  db.close();

  const baseRepair = {
    home: f.home, env,
    adapterRunning: false,
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
  };

  // 1. Cross-platform injected backup_failed surfaces as a clear warning without crashing.
  const injectedChecks = await repairDoctor({
    ...baseRepair,
    migrateContinuationStorage: () => ({
      status: "backup_failed",
      changed: false,
      file,
      autoVacuum: 0,
      beforeBytes: 8192,
      afterBytes: 8192,
      overBudget: false,
      backupPath: null,
    }),
  });
  const injectedWarn = injectedChecks.find(check => check.id === "antigravity-continuation-storage");
  assert.equal(injectedWarn?.kind, "warn");
  assert.equal(injectedWarn?.result, "backup_failed");
  assert.match(injectedWarn?.message || "", /pre-migration backup could not be created/i);
  assert.match(injectedWarn?.message || "", /no changes were written/i);

  // 2. Real read-only directory on non-root POSIX triggers fail-closed backup_failed end-to-end.
  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    fs.chmodSync(dir, 0o500);
    let roChecks;
    try {
      roChecks = await repairDoctor(baseRepair);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    const roWarn = roChecks.find(check => check.id === "antigravity-continuation-storage");
    assert.equal(roWarn?.kind, "warn");
    assert.equal(roWarn?.result, "backup_failed");
    assert.match(roWarn?.message || "", /no changes were written/i);
    const verifyDb = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(verifyDb.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 0);
      assert.equal(verifyDb.prepare("SELECT body FROM t WHERE id = 1").get().body, "hello");
    } finally {
      verifyDb.close();
    }
  }

  // 3. Post-backup migration failure notes the preserved backup filename without leaking full path.
  const preservedName = "antigravity-continuation.sqlite.pre-migrate-backup-12345";
  const failedAfterBackup = await repairDoctor({
    ...baseRepair,
    migrateContinuationStorage: () => ({
      status: "needs_review",
      changed: false,
      file,
      autoVacuum: null,
      beforeBytes: 8192,
      afterBytes: 8192,
      overBudget: false,
      backupPath: path.join(dir, preservedName),
    }),
  });
  const postWarn = failedAfterBackup.find(check => check.id === "antigravity-continuation-storage");
  assert.equal(postWarn?.kind, "warn");
  assert.equal(postWarn?.result, "needs_review");
  assert.match(postWarn?.message || "", new RegExp(`pre-migration backup preserved as ${preservedName}`));
  assert.equal(postWarn?.message.includes(f.home), false, "message should report backup basename rather than full home path");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import { PREDICTION_CERT_VALIDITY_DAYS, PREDICTION_CERT_RENEW_WINDOW_DAYS, predictionPaths, readPredictionSettings, writePredictionSettings,
  assertPredictionProxyCompatible, createPredictionCertificate, readPredictionCertificate, updatePredictionTrust,
  predictionTrustMetadata, assertCodexClosed } from "../src/native-prediction-profile.mjs";
import { runPredictionCommand, startNativePrediction } from "../src/native-prediction.mjs";
import { computeBundleSealFingerprint } from "../src/codex-macos-app.mjs";
import { parseCliArgs, cliHelp } from "../src/cli-options.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-native-profile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { home: root, env: { CODEX_ELECTRON_USER_DATA_PATH: path.join(root, "app-profile") }, root };
}
function noRunningApp(command, args, opts) {
  if (command.endsWith("pgrep")) throw Object.assign(new Error("not running"), { status: 1 });
  if (command.endsWith("scutil")) return "<dictionary> {}";
  return execFileSync(command, args, opts);
}
const app = { app: "/Applications/ChatGPT.app", archive: "/not-an-installed-fixture", size: 1, mtimeMs: 1 };

test("canonical prediction commands keep setup/removal semantics and safety notes", () => {
  for (const [action, internal] of [["setup", "on"], ["remove", "off"], ["repair", "fix"]]) assert.equal(parseCliArgs(["app", "codex", "prediction", action]).action, internal);
  assert.equal(parseCliArgs(["app", "codex", "prediction", "status"]).command, "prediction");
  assert.throws(() => parseCliArgs(["app", "codex", "prediction", "model"]));
  const help = cliHelp("ccdx", "app codex prediction");
  for (const text of [/New Codex integrations/, /decrypted locally/, /Git\/OpenSSL is not required/, /port persists across restarts\/updates/]) assert.match(help, text);
});

test("default and status do not create files, probe an App, or start a bridge", async (t) => {
  const opts = fixture(t);
  const before = fs.readdirSync(opts.root);
  assert.equal(readPredictionSettings(opts).enabled, false);
  assert.equal(await startNativePrediction({ ...opts, platform: "linux", exec() { throw new Error("must not probe"); } }), null);
  await runPredictionCommand({ ...opts, action: "status", output() {} });
  assert.deepEqual(fs.readdirSync(opts.root), before);
});

test("prediction status reports runtime evidence without modifying the saved preference", async t => {
  const opts = fixture(t), before = fs.readdirSync(opts.root), lines = [];
  await runPredictionCommand({ ...opts, action: "status", output: text => lines.push(text),
    runtimeSnapshot: async () => ({ client_integrations: { prediction: {
      bridge: "running", client_route: "observed", candidate: "unknown",
      configuration: { bootstrap: { status: 200, modified: true } },
    } } }) });
  assert.match(lines.join("\n"), /Bridge: running; client route: observed; visible candidate: unknown/);
  assert.match(lines.join("\n"), /bootstrap: HTTP 200 \(local compatibility\)/);
  assert.deepEqual(fs.readdirSync(opts.root), before);
});

test("static proxies are accepted; invalid and dynamic routes preserve existing settings", () => {
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "ALL_PROXY"]) {
    assert.doesNotThrow(() => assertPredictionProxyCompatible({ env: { [key]: "https://proxy.example.test" } }));
  }
  assert.throws(() => assertPredictionProxyCompatible({ env: { CODEX_API_BASE_URL: "https://custom.test" } }), /CODEX_API_BASE_URL/);
  for (const name of ["ProxyAutoConfigEnable", "ProxyAutoDiscoveryEnable"]) {
    assert.throws(() => assertPredictionProxyCompatible({ env: {}, systemProxy: `${name} : 1` }));
  }
  assert.doesNotThrow(() => assertPredictionProxyCompatible({ env: {}, systemProxy: "HTTPEnable : 0" }));
  assert.throws(() => assertCodexClosed({ exec() { return "42"; } }), /Quit Codex/);
  assert.doesNotThrow(() => assertCodexClosed({ exec: noRunningApp }));
});

test("unsupported systems and running Apps cause no setup writes", async (t) => {
  const opts = fixture(t);
  await assert.rejects(runPredictionCommand({ ...opts, action: "on", platform: "linux" }), /macOS and Windows only/);
  await assert.rejects(runPredictionCommand({ ...opts, action: "on", platform: "darwin", exec() { return "42"; } }), /Quit Codex/);
  assert.equal(fs.existsSync(predictionPaths(opts).settings), false);
});

test("private certificate and profile trust preserve unrelated records and can be removed", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions; Windows ACL lifecycle has dedicated coverage" }, async (t) => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const cert = createPredictionCertificate(paths.directory);
  assert.equal(fs.statSync(path.join(paths.directory, "bridge.key")).mode & 0o077, 0);
  assert.deepEqual(fs.readdirSync(paths.directory).sort(), ["bridge.key", "bridge.pem", "ca.pem"]);
  assert.equal(readPredictionCertificate(paths.directory).hash, cert.hash);
  assert.equal(await updatePredictionTrust(paths.store, cert), true);
  const db = new DatabaseSync(paths.store);
  db.prepare("INSERT INTO certificates VALUES(?,?,?)").run("UNRELATED", Buffer.from("opaque"), Buffer.from("user trust"));
  db.close();
  assert.equal(await updatePredictionTrust(paths.store, cert), false);
  assert.equal(await updatePredictionTrust(paths.store, cert, { remove: true }), true);
  const final = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(final.prepare("SELECT sha256hash_hex FROM certificates").all().map((r) => r.sha256hash_hex), ["UNRELATED"]);
  final.close();
  assert.equal(await updatePredictionTrust(paths.store, cert, { remove: true }), false);
});

test("modified trust and unknown DB schemas are preserved", async (t) => {
  const opts = fixture(t), paths = predictionPaths(opts), cert = createPredictionCertificate(paths.directory);
  await updatePredictionTrust(paths.store, cert);
  const db = new DatabaseSync(paths.store);
  db.prepare("UPDATE certificates SET trust_settings=? WHERE sha256hash_hex=?").run(Buffer.from("user edit"), cert.hash);
  db.close();
  await assert.rejects(updatePredictionTrust(paths.store, cert, { remove: true }), /preserved/);
  const second = new DatabaseSync(paths.store);
  assert.equal(Buffer.from(second.prepare("SELECT trust_settings FROM certificates").get().trust_settings).toString(), "user edit");
  second.prepare("UPDATE certificates SET trust_settings=?").run(predictionTrustMetadata());
  second.prepare("UPDATE meta SET value='999' WHERE key='version'").run(); second.close();
  await assert.rejects(updatePredictionTrust(paths.store, cert), /Unknown certificate-store/);
});

test("explicit setup/removal supports profile changes and enables only native prediction display", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions; Windows ACL lifecycle has dedicated coverage" }, async (t) => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const settings = readPredictionSettings(opts);
  assert.equal(settings.enabled, true);
  assert.match(fs.readFileSync(path.join(opts.home, ".codex", "config.toml"), "utf8"), /desktop.composer-predictions-enabled = true/);
  await runPredictionCommand({ ...run, action: "off" });
  const disabled = readPredictionSettings(opts);
  assert.equal(disabled.enabled, false); assert.equal(disabled.store, undefined); assert.equal(disabled.certificateHash, undefined);
  assert.equal(disabled.app, undefined);
  const other = { ...run, env: { CODEX_ELECTRON_USER_DATA_PATH: path.join(opts.root, "second-profile") } };
  await runPredictionCommand({ ...other, action: "on" });
  assert.equal(readPredictionSettings(other).store, predictionPaths(other).store);
  await runPredictionCommand({ ...other, action: "off" });
  const db = new DatabaseSync(paths.store, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS count FROM certificates").get().count, 0); db.close();
});

test("failed activation removes only newly added trust and generated keys", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions; Windows ACL lifecycle has dedicated coverage" }, async (t) => {
  const opts = fixture(t), paths = predictionPaths(opts);
  await assert.rejects(runPredictionCommand({ ...opts, platform: "darwin", action: "on", exec: noRunningApp,
    resolveApp: () => app, output() {}, writeSettings() { throw new Error("fixture disk failure"); } }), /disk failure/);
  assert.equal(fs.existsSync(paths.settings), false);
  assert.deepEqual(fs.readdirSync(paths.directory), []);
  const db = new DatabaseSync(paths.store, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS count FROM certificates").get().count, 0); db.close();
});

test("explicit reconfiguration replaces the running bridge after committing trust", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions; Windows ACL lifecycle has dedicated coverage" }, async t => {
  const opts = fixture(t), run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await runPredictionCommand({ ...run, action: "on" });const calls = [];
  const { controlPrediction } = await import("../src/prediction-control.mjs");
  const { handlePredictionOperation } = await import("../src/prediction-operations.mjs");
  const result = await controlPrediction("setup", { ...run, nativeOperation: handlePredictionOperation, integration: {
    setPredictionActive() {}, pauseForUpdate: async () => calls.push("close-old"), start: async () => calls.push("start-new"),
    fix: async () => { calls.push("check-new");return { status: "ready", prediction: { bridge: "running" } }; },
  } });
  assert.deepEqual(calls, ["close-old", "start-new", "check-new"]);assert.equal(result.status, "ready");
});

test("off stops overlay even when App is open and defers trust cleanup", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions; Windows ACL lifecycle has dedicated coverage" }, async (t) => {
  const opts = fixture(t);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const result = await runPredictionCommand({ ...run, action: "off", exec() { return "42"; } });
  assert.equal(result.cleanupPending, true); assert.equal(readPredictionSettings(opts).enabled, false);
  await runPredictionCommand({ ...run, action: "off" });
  assert.equal(readPredictionSettings(opts).store, undefined);
});

test("failed reactivation preserves an existing trust record and preference", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions; Windows ACL lifecycle has dedicated coverage" }, async (t) => {
  const opts = fixture(t);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const before = readPredictionSettings(opts), bytes = fs.readFileSync(predictionPaths(opts).settings);
  await assert.rejects(runPredictionCommand({ ...run, action: "on", writeSettings() { throw new Error("commit failed"); } }), /commit failed/);
  assert.deepEqual(fs.readFileSync(predictionPaths(opts).settings), bytes);
  const db = new DatabaseSync(before.store, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS count FROM certificates WHERE sha256hash_hex=?").get(before.certificateHash).count, 1);db.close();
});

test("expired renewal commit failure retains old trust and off can still remove it", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions; Windows ACL lifecycle has dedicated coverage" }, async (t) => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const directory = path.join(paths.directory, "credentials-expired");
  const expireLeaf = (command, args, options) => {
    if (args[0] !== "x509") return execFileSync(command, args, options);
    // `x509 -days 0` is rejected by macOS LibreSSL. The CA command supports
    // explicit historical validity dates on both LibreSSL and OpenSSL.
    const value = (flag) => args[args.indexOf(flag) + 1];
    const temporary = path.dirname(value("-in"));
    const index = path.join(temporary, "index.txt"), serial = path.join(temporary, "serial");
    const config = path.join(temporary, "expired-ca.cnf");
    fs.writeFileSync(index, "");fs.writeFileSync(serial, "01\n");
    fs.writeFileSync(config, `[ca]\ndefault_ca=fixture\n[fixture]\ndatabase=${index}\nserial=${serial}\nnew_certs_dir=${temporary}\ncertificate=${value("-CA")}\nprivate_key=${value("-CAkey")}\ndefault_md=sha256\npolicy=subject\n[subject]\ncommonName=supplied\n`);
    return execFileSync(command, ["ca", "-batch", "-config", config, "-in", value("-in"), "-out", value("-out"),
      "-startdate", "20200101000000Z", "-enddate", "20210101000000Z", "-extfile", value("-extfile"), "-notext"], options);
  };
  assert.throws(() => createPredictionCertificate(directory, { exec: expireLeaf }), /needs renewal/);
  const expired = readPredictionCertificate(directory, { allowExpired: true });
  await updatePredictionTrust(paths.store, expired);
  writePredictionSettings({ version: 1, enabled: true, app, store: paths.store,
    certificateHash: expired.hash, credentialsDirectory: directory }, opts);
  const before = fs.readFileSync(paths.settings);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await assert.rejects(runPredictionCommand({ ...run, action: "on", writeSettings() { throw new Error("renewal commit failed"); } }), /renewal commit failed/);
  assert.deepEqual(fs.readFileSync(paths.settings), before);
  assert.deepEqual(fs.readdirSync(paths.directory).sort(), ["credentials-expired", "settings.json"]);
  const db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), [expired.hash]);db.close();
  await runPredictionCommand({ ...run, action: "off" });
  assert.equal(readPredictionSettings(opts).enabled, false);
  const after = new DatabaseSync(paths.store, { readOnly: true });
  assert.equal(after.prepare("SELECT count(*) AS count FROM certificates").get().count, 0);after.close();
});

test("malformed preferences cannot silently reenable or write settings", async (t) => {
  const opts = fixture(t), paths = predictionPaths(opts);
  fs.mkdirSync(paths.directory, { recursive: true }); fs.writeFileSync(paths.settings, "bad json");
  await assert.rejects(startNativePrediction(opts), /invalid/);
  await assert.rejects(runPredictionCommand({ ...opts, action: "status", output() {} }), /invalid/);
  assert.equal(fs.readFileSync(paths.settings, "utf8"), "bad json");
});

test("macOS prediction startup persists its port and reuses the identical route across restarts", { skip: process.platform === "win32" }, async t => {
  const opts = fixture(t), archive = path.join(opts.root, "app.asar");
  fs.writeFileSync(archive, "synthetic App identity");
  const stat = fs.statSync(archive), verified = { ...app, archive, size: stat.size, mtimeMs: stat.mtimeMs };
  let observedRoutes = [];
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => verified, inspectAppProcesses: () => observedRoutes, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  assert.equal(readPredictionSettings(opts).bridgePort, undefined, "activation does not reserve a port before listening");
  let bridge;
  t.after(async () => bridge?.close());
  bridge = await startNativePrediction(run);
  const pacUrl = bridge.pacUrl, port = readPredictionSettings(opts).bridgePort;
  assert.equal(await bridge.inspectRoute(), "closed");
  observedRoutes = [{ readable: true, route: pacUrl }];assert.equal(await bridge.inspectRoute(), "verified");
  observedRoutes = [{ readable: true, route: null }];assert.equal(await bridge.inspectRoute(), "missing");
  observedRoutes = [{ readable: false, route: null }];assert.equal(await bridge.inspectRoute(), "unverified");
  assert.ok(port >= 1024);await bridge.close();
  const saved = fs.readFileSync(predictionPaths(opts).settings);
  for (let restart = 0; restart < 3; restart++) {
    bridge = await startNativePrediction(run);
    assert.equal(bridge.pacUrl, pacUrl);
    assert.deepEqual(fs.readFileSync(predictionPaths(opts).settings), saved, "restart must not rewrite settings or rotate keys");
    const pac = await fetch(pacUrl);assert.equal(pac.status, 200);
    assert.match(await pac.text(), new RegExp(`127\\.0\\.0\\.1:${port}`));
    await bridge.close();
  }
  const occupied = http.createServer((_req, res) => res.end("unrelated service"));
  await new Promise(resolve => occupied.listen(port, "127.0.0.1", resolve));
  try {
    await assert.rejects(startNativePrediction(run), error => error.code === "EADDRINUSE" && /not replaced.*core adapter remains available/.test(error.message));
    assert.deepEqual(fs.readFileSync(predictionPaths(opts).settings), saved);
    assert.equal(await fetch(`http://127.0.0.1:${port}`).then(r => r.text()), "unrelated service");
  } finally { await new Promise(resolve => occupied.close(resolve)); }
  // Explicit off/on retains port ownership too, without preserving removed trust.
  await runPredictionCommand({ ...run, action: "off" });
  await runPredictionCommand({ ...run, action: "on" });
  bridge = await startNativePrediction(run);assert.equal(bridge.pacUrl, pacUrl);await bridge.close();
  await runPredictionCommand({ ...run, action: "off" });
});

test("invalid saved ports fail before startup changes files, on macOS as well as Windows", async t => {
  const opts = fixture(t);
  for (const bridgePort of [0, 1023, 65536, 1.5, "2026", null]) {
    writePredictionSettings({ version: 1, enabled: true, bridgePort, app }, opts);
    const before = fs.readFileSync(predictionPaths(opts).settings);
    await assert.rejects(startNativePrediction({ ...opts, platform: "darwin", exec: noRunningApp }), /Saved prediction bridge port is invalid/);
    assert.deepEqual(fs.readFileSync(predictionPaths(opts).settings), before);
  }
});

test("closed-profile route lifecycle and compatible App updates preserve port, trust and unrelated preferences", { skip: process.platform === "win32" }, async t => {
  const opts = fixture(t), archive = path.join(opts.root, "app.asar");
  fs.writeFileSync(archive, "initial synthetic App identity");
  const identity = () => { const stat = fs.statSync(archive);return { ...app, archive, size: stat.size, mtimeMs: stat.mtimeMs }; };
  const run = { ...opts, platform: "darwin", exec(command, ...args) {
    if (command.endsWith("scutil")) return "ExceptionsList : <array> {\n0 : 172.16.0.0/12\n1 : 10.0.0.0/8\n2 : 198.18.0.0/15\n3 : 192.168.0.0/16\n}";
    return noRunningApp(command, ...args);
  }, resolveApp: identity, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const paths = predictionPaths(opts), pref = path.join(paths.profile, "Default", "Preferences");
  fs.writeFileSync(path.join(paths.profile, "Local State"), "{}");fs.writeFileSync(pref, '{"unrelated":42}');
  let bridge = await startNativePrediction(run);t.after(async () => bridge?.close());
  assert.equal((await bridge.prepareRoute()).status, "installed");assert.equal(bridge.healthy(), true);
  assert.equal(bridge.inspectEnvironment().next.summary.network.cidr_rules, 4);
  const port = readPredictionSettings(opts).bridgePort, trust = fs.readFileSync(paths.store);
  await bridge.close();assert.equal(bridge.healthy(), false);
  fs.writeFileSync(archive, "compatible changed synthetic App identity for revalidation");
  let rechecks = 0;
  bridge = await startNativePrediction({ ...run, resolveApp() { rechecks++;return identity(); } });
  assert.equal(rechecks, 1);assert.equal(readPredictionSettings(opts).bridgePort, port);
  assert.deepEqual(fs.readFileSync(paths.store), trust);assert.equal((await bridge.prepareRoute()).status, "installed");
  assert.equal(JSON.parse(fs.readFileSync(pref)).unrelated, 42);
  await bridge.close();await runPredictionCommand({ ...run, action: "off" });
  assert.deepEqual(JSON.parse(fs.readFileSync(pref)), { unrelated: 42 });
});

test("App identity/profile changes and concurrent compatibility preferences do not get adopted", { skip: process.platform === "win32" }, async t => {
  const opts = fixture(t), archive = path.join(opts.root, "app.asar");fs.writeFileSync(archive, "first");
  const identity = () => { const stat = fs.statSync(archive);return { ...app, archive, size: stat.size, mtimeMs: stat.mtimeMs }; };
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: identity, output() {} };
  await runPredictionCommand({ ...run, action: "on" });fs.writeFileSync(archive, "changed App identity");
  const before = fs.readFileSync(predictionPaths(opts).settings);
  await assert.rejects(startNativePrediction({ ...run, resolveApp: () => ({ ...identity(), app: "/Applications/Other.app" }) }), /identity\/profile changed/);
  assert.deepEqual(fs.readFileSync(predictionPaths(opts).settings), before);
  await assert.rejects(startNativePrediction({ ...run, resolveApp() {
    writePredictionSettings({ ...readPredictionSettings(opts), enabled: false }, opts);return identity();
  } }), /setup changed during App compatibility recheck/);
  assert.equal(readPredictionSettings(opts).enabled, false);
});

test("live refreshApp adopts macOS overwrite bundle switch without restarting bridge or changing port/trust", { skip: process.platform === "win32" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const appsRoot = path.join(opts.root, "Apps");
  const makeBundleIdentity = (appName, execName, payload) => {
    const appPath = path.join(appsRoot, appName);
    const macOsDir = path.join(appPath, "Contents", "MacOS");
    fs.mkdirSync(macOsDir, { recursive: true });
    const bin = path.join(macOsDir, execName), plist = path.join(appPath, "Contents", "Info.plist");
    fs.writeFileSync(bin, payload); fs.writeFileSync(plist, `<string>com.openai.codex</string>${payload}`);
    const bStat = fs.statSync(bin), pStat = fs.statSync(plist);
    return {
      app: appPath, identity_version: 2, bundleId: "com.openai.codex", verification: "full",
      executable: bin, size: bStat.size, mtimeMs: bStat.mtimeMs,
      metadata: plist, metadataSize: pStat.size, metadataMtimeMs: pStat.mtimeMs,
      sealFingerprint: computeBundleSealFingerprint(appPath),
    };
  };
  let currentIdentity = makeBundleIdentity("ChatGPT.app", "ChatGPT", "v1");
  const run = { ...opts, applicationsRoot: appsRoot, platform: "darwin", exec: noRunningApp, resolveApp: () => currentIdentity, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const bridge = await startNativePrediction(run);
  t.after(() => bridge.close());
  const originalPac = bridge.pacUrl;
  const originalTrust = fs.readFileSync(paths.store);
  assert.equal(bridge.app, path.join(appsRoot, "ChatGPT.app"));
  assert.equal(bridge.appCurrent(), true);

  // Simulate overwrite install switching from ChatGPT.app to Codex.app.
  const upgradedPath = path.join(appsRoot, "Codex.app");
  currentIdentity = makeBundleIdentity("Codex.app", "Codex", "v2-upgraded");
  const refreshed = await bridge.refreshApp({ expectedApp: upgradedPath });
  assert.equal(refreshed.changed, true);
  assert.equal(bridge.app, upgradedPath);
  assert.equal(bridge.appCurrent(), true);
  assert.equal(bridge.pacUrl, originalPac);
  assert.equal(bridge.healthy(), true);
  assert.equal(readPredictionSettings(opts).app.app, upgradedPath);
  assert.deepEqual(fs.readFileSync(paths.store), originalTrust);
});

test("a first-start preference conflict closes its uncommitted listener rather than persisting a stale route", { skip: process.platform === "win32" }, async t => {
  const opts = fixture(t);
  const appDir = path.join(opts.root, "ChatGPT.app");
  const bin = path.join(appDir, "Contents", "MacOS", "ChatGPT"), plist = path.join(appDir, "Contents", "Info.plist");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "synthetic App identity"); fs.writeFileSync(plist, "<string>com.openai.codex</string>");
  const bStat = fs.statSync(bin), pStat = fs.statSync(plist);
  const verified = {
    app: appDir, identity_version: 2, bundleId: "com.openai.codex", verification: "full",
    executable: bin, size: bStat.size, mtimeMs: bStat.mtimeMs,
    metadata: plist, metadataSize: pStat.size, metadataMtimeMs: pStat.mtimeMs,
    sealFingerprint: computeBundleSealFingerprint(appDir),
  };
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => verified, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const settings = predictionPaths(opts).settings;
  const openOriginal = fs.openSync;let reads = 0;
  t.mock.method(fs, "openSync", function(file, ...args) {
    if (file === settings && ++reads === 2) {
      const current = JSON.parse(fs.readFileSync(settings, "utf8"));
      fs.writeFileSync(settings, JSON.stringify({ ...current, enabled: false }));
    }
    return openOriginal.call(fs, file, ...args);
  });
  await assert.rejects(startNativePrediction(run), /Prediction setup changed during startup/);
  assert.equal(readPredictionSettings(opts).bridgePort, undefined);
});

test("readPredictionCertificate reports expiry metadata, enforces renewWithinDays, and distinguishes expired vs expiringSoon", async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const created = createPredictionCertificate(paths.directory);
  const fresh = readPredictionCertificate(paths.directory);
  assert.equal(fresh.hash, created.hash);
  assert.equal(fresh.expired, false);
  assert.equal(fresh.expiringSoon, false);
  assert.equal(PREDICTION_CERT_VALIDITY_DAYS, 365);
  assert.ok(Number.isFinite(Date.parse(fresh.validTo)));
  assert.ok(Number.isFinite(Date.parse(fresh.caValidTo)));
  const leafValidityDays = (Date.parse(fresh.validTo) - Date.now()) / 86_400_000;
  const caValidityDays = (Date.parse(fresh.caValidTo) - Date.now()) / 86_400_000;
  assert.ok(leafValidityDays > 364.9 && leafValidityDays <= PREDICTION_CERT_VALIDITY_DAYS);
  assert.ok(caValidityDays > 364.9 && caValidityDays <= PREDICTION_CERT_VALIDITY_DAYS);
  const expiresAtMs = Math.min(Date.parse(fresh.validTo), Date.parse(fresh.caValidTo));
  assert.equal(fresh.expiresAt, new Date(expiresAtMs).toISOString());
  assert.ok(fresh.daysRemaining > 350 && fresh.daysRemaining <= PREDICTION_CERT_VALIDITY_DAYS);
  assert.ok(fresh.daysRemaining > PREDICTION_CERT_RENEW_WINDOW_DAYS);
  assert.equal(readPredictionCertificate(paths.directory, { renewWithinDays: PREDICTION_CERT_RENEW_WINDOW_DAYS }).hash, created.hash);

  const dayMs = 86_400_000;
  const justOutside = readPredictionCertificate(paths.directory, {
    now: expiresAtMs - (PREDICTION_CERT_RENEW_WINDOW_DAYS * dayMs + 1),
    renewWithinDays: PREDICTION_CERT_RENEW_WINDOW_DAYS,
  });
  assert.equal(justOutside.expired, false);
  assert.equal(justOutside.expiringSoon, false);

  const onBoundaryNow = expiresAtMs - PREDICTION_CERT_RENEW_WINDOW_DAYS * dayMs;
  const onBoundary = readPredictionCertificate(paths.directory, { now: onBoundaryNow });
  assert.equal(onBoundary.expired, false);
  assert.equal(onBoundary.expiringSoon, true);
  assert.equal(onBoundary.daysRemaining, PREDICTION_CERT_RENEW_WINDOW_DAYS);
  assert.throws(() => readPredictionCertificate(paths.directory, {
    now: onBoundaryNow,
    renewWithinDays: PREDICTION_CERT_RENEW_WINDOW_DAYS,
  }), /needs renewal/);
  assert.equal(readPredictionCertificate(paths.directory, {
    now: onBoundaryNow,
    renewWithinDays: PREDICTION_CERT_RENEW_WINDOW_DAYS,
    allowExpired: true,
  }).expiringSoon, true);

  const subDay = readPredictionCertificate(paths.directory, { now: expiresAtMs - 12 * 3_600_000 });
  assert.equal(subDay.expired, false);
  assert.equal(subDay.expiringSoon, true);
  assert.equal(subDay.daysRemaining, 0);

  assert.throws(() => readPredictionCertificate(paths.directory, { now: expiresAtMs }), /needs renewal/);
  const exactExpired = readPredictionCertificate(paths.directory, { now: expiresAtMs, allowExpired: true });
  assert.equal(exactExpired.expired, true);
  assert.equal(exactExpired.expiringSoon, false);
  assert.equal(exactExpired.daysRemaining, 0);

  const pastExpired = readPredictionCertificate(paths.directory, { now: expiresAtMs + 2 * dayMs, allowExpired: true });
  assert.equal(pastExpired.expired, true);
  assert.equal(pastExpired.expiringSoon, false);
  assert.equal(pastExpired.daysRemaining, -2);
});

test("readPredictionCertificate checks CA expiry when the CA expires before the leaf certificate", { skip: process.platform === "win32" && "macOS/POSIX OpenSSL certificate fixtures" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const shortCa = (command, args, options) => {
    if (args[0] === "req" && args[1] === "-x509") {
      const next = [...args];
      const idx = next.indexOf("-days");
      if (idx !== -1) next[idx + 1] = "7";
      return execFileSync(command, next, options);
    }
    return execFileSync(command, args, options);
  };
  const cert = createPredictionCertificate(paths.directory, { exec: shortCa });
  assert.ok(Date.parse(cert.caValidTo) < Date.parse(cert.validTo));
  assert.equal(cert.expiresAt, cert.caValidTo);
  assert.equal(cert.expired, false);
  assert.equal(cert.expiringSoon, true);
  assert.ok(cert.daysRemaining >= 5 && cert.daysRemaining <= 7);
  assert.throws(() => readPredictionCertificate(paths.directory, { renewWithinDays: PREDICTION_CERT_RENEW_WINDOW_DAYS }), /needs renewal/);

  const afterCaExpiry = Date.parse(cert.caValidTo) + 60_000;
  assert.ok(afterCaExpiry < Date.parse(cert.validTo), "leaf certificate must still be valid when testing CA expiry");
  assert.throws(() => readPredictionCertificate(paths.directory, { now: afterCaExpiry }), /needs renewal/);
  const allowed = readPredictionCertificate(paths.directory, { now: afterCaExpiry, allowExpired: true });
  assert.equal(allowed.expired, true);
  assert.equal(allowed.expiringSoon, false);
  assert.equal(allowed.expiresAt, cert.caValidTo);
});

test("prediction status reports certificate expiry and warns on expiring-soon, expired, corrupt, or missing certificates", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app };
  await runPredictionCommand({ ...run, action: "on", output() {} });
  const settings = readPredictionSettings(opts);
  const cert = readPredictionCertificate(settings.credentialsDirectory, { platform: "darwin" });
  const expiresAtMs = Date.parse(cert.expiresAt);
  const expiryDate = cert.expiresAt.slice(0, 10);

  const statusText = async (extra = {}) => {
    const lines = [];
    await runPredictionCommand({ ...run, action: "status", output: line => lines.push(line), ...extra });
    return lines.join("\n");
  };

  const healthy = await statusText();
  assert.match(healthy, new RegExp(`Prediction certificate: valid until ${expiryDate} \\(\\d+ days remaining\\)`));
  assert.doesNotMatch(healthy, /Warning: Prediction certificate/);

  const expiringSoon = await statusText({ now: expiresAtMs - 5 * 86_400_000 });
  assert.match(expiringSoon, new RegExp(`Warning: Prediction certificate expires on ${expiryDate} \\(5 days remaining\\)`));
  assert.match(expiringSoon, /Quit Codex and run ccdx app codex prediction setup/);

  const expiringSubDay = await statusText({ now: expiresAtMs - 6 * 3_600_000 });
  assert.match(expiringSubDay, new RegExp(`Warning: Prediction certificate expires on ${expiryDate} \\(less than 1 day remaining\\)`));
  assert.match(expiringSubDay, /Quit Codex and run ccdx app codex prediction setup/);

  const expired = await statusText({ now: expiresAtMs + 86_400_000 });
  assert.match(expired, new RegExp(`Warning: Prediction certificate expired on ${expiryDate}`));
  assert.match(expired, /Quit Codex and run ccdx app codex prediction setup/);

  const certFile = path.join(settings.credentialsDirectory, "bridge.pem");
  fs.writeFileSync(certFile, "corrupt pem data");
  const corrupt = await statusText();
  assert.match(corrupt, /Warning: Prediction certificate could not be read/);
  assert.match(corrupt, /Quit Codex and run ccdx app codex prediction setup/);

  fs.unlinkSync(certFile);
  const missing = await statusText();
  assert.match(missing, /Warning: Prediction certificate files are missing/);
  assert.match(missing, /Quit Codex and run ccdx app codex prediction setup/);
});

test("prediction setup proactively rotates certificates within 14 days while keeping fresh certificates unchanged", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const initial = readPredictionSettings(opts);
  writePredictionSettings({ ...initial, bridgePort: 43210 }, opts);
  const db = new DatabaseSync(paths.store);
  db.prepare("INSERT INTO certificates VALUES(?,?,?)").run("UNRELATED", Buffer.from("opaque"), Buffer.from("user trust"));
  db.close();

  // Fresh certificate: repeated setup keeps existing credentials and trust intact.
  await runPredictionCommand({ ...run, action: "on" });
  const unchanged = readPredictionSettings(opts);
  assert.equal(unchanged.certificateHash, initial.certificateHash);
  assert.equal(unchanged.credentialsDirectory, initial.credentialsDirectory);

  const initialCert = readPredictionCertificate(initial.credentialsDirectory, { platform: "darwin" });
  const withinWindowNow = Date.parse(initialCert.expiresAt) - 10 * 86_400_000;

  // Running Codex App still blocks rotation without modifying trust or files.
  await assert.rejects(runPredictionCommand({ ...run, action: "on", now: withinWindowNow, exec() { return "42"; } }), /Quit Codex/);
  assert.equal(readPredictionSettings(opts).certificateHash, initial.certificateHash);
  assert.equal(fs.existsSync(initial.credentialsDirectory), true);

  // With Codex closed, setup proactively rotates credentials and atomically updates trust.
  await runPredictionCommand({ ...run, action: "on", now: withinWindowNow });
  const rotated = readPredictionSettings(opts);
  assert.notEqual(rotated.certificateHash, initial.certificateHash);
  assert.notEqual(rotated.credentialsDirectory, initial.credentialsDirectory);
  assert.equal(rotated.bridgePort, 43210);
  assert.equal(fs.existsSync(initial.credentialsDirectory), false);
  const afterDb = new DatabaseSync(paths.store, { readOnly: true });
  const hashes = afterDb.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex);
  afterDb.close();
  assert.deepEqual(hashes, [rotated.certificateHash, "UNRELATED"].sort());

  // Also verify real wall-clock rotation of a short-lived (7-day) leaf certificate.
  const shortDir = path.join(paths.directory, "credentials-short7d");
  const shortLeaf = (command, args, options) => {
    if (args[0] === "x509") {
      const next = [...args];
      const idx = next.indexOf("-days");
      if (idx !== -1) next[idx + 1] = "7";
      return execFileSync(command, next, options);
    }
    return execFileSync(command, args, options);
  };
  const shortCert = createPredictionCertificate(shortDir, { exec: shortLeaf });
  assert.equal(shortCert.expiringSoon, true);
  const rotatedCert = readPredictionCertificate(rotated.credentialsDirectory, { platform: "darwin" });
  await updatePredictionTrust(paths.store, rotatedCert, { remove: true });
  await updatePredictionTrust(paths.store, shortCert);
  writePredictionSettings({ ...rotated, certificateHash: shortCert.hash, credentialsDirectory: shortDir }, opts);
  await runPredictionCommand({ ...run, action: "on" });
  const renewed = readPredictionSettings(opts);
  assert.notEqual(renewed.certificateHash, shortCert.hash);
  assert.equal(fs.existsSync(shortDir), false);
  const renewedCert = readPredictionCertificate(renewed.credentialsDirectory, { platform: "darwin" });
  assert.equal(renewedCert.expiringSoon, false);
  assert.ok(renewedCert.daysRemaining > 350 && renewedCert.daysRemaining <= PREDICTION_CERT_VALIDITY_DAYS);
});

test("startNativePrediction emits a warning when the prediction certificate is expiring soon", { skip: process.platform === "win32" }, async t => {
  const opts = fixture(t), archive = path.join(opts.root, "app.asar");
  fs.writeFileSync(archive, "synthetic App identity");
  const stat = fs.statSync(archive), verified = { ...app, archive, size: stat.size, mtimeMs: stat.mtimeMs };
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => verified, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const settings = readPredictionSettings(opts);
  const cert = readPredictionCertificate(settings.credentialsDirectory, { platform: "darwin" });
  const expiresAtMs = Date.parse(cert.expiresAt);
  const expiryDate = cert.expiresAt.slice(0, 10);

  const freshWarnings = [];
  const freshBridge = await startNativePrediction({ ...run, warning: msg => freshWarnings.push(msg) });
  t.after(async () => freshBridge?.close());
  await freshBridge.close();
  assert.equal(freshWarnings.some(msg => /Prediction certificate expires/.test(msg)), false);

  const soonWarnings = [];
  const soonBridge = await startNativePrediction({
    ...run,
    now: expiresAtMs - 6 * 86_400_000,
    warning: msg => soonWarnings.push(msg),
  });
  t.after(async () => soonBridge?.close());
  await soonBridge.close();
  const certWarnings = soonWarnings.filter(msg => /Prediction certificate expires/.test(msg));
  assert.equal(certWarnings.length, 1);
  assert.match(certWarnings[0], new RegExp(`Prediction certificate expires on ${expiryDate} \\(6 days remaining\\)`));
  assert.match(certWarnings[0], /Quit Codex and run ccdx app codex prediction setup/);

  await assert.rejects(startNativePrediction({ ...run, now: expiresAtMs + 1000 }), /needs renewal/);
});

test("updatePredictionTrust supports hash-only removal and priorHash replacement while preserving modified trust", async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const firstDir = path.join(paths.directory, "credentials-first");
  const secondDir = path.join(paths.directory, "credentials-second");
  const firstCert = createPredictionCertificate(firstDir);
  const secondCert = createPredictionCertificate(secondDir);

  assert.equal(await updatePredictionTrust(paths.store, null, { remove: true, priorHash: firstCert.hash }), false);
  await assert.rejects(updatePredictionTrust(paths.store, null, { remove: true }), /hash is required/);

  await updatePredictionTrust(paths.store, firstCert);
  const seed = new DatabaseSync(paths.store);
  seed.prepare("INSERT INTO certificates VALUES(?,?,?)").run("UNRELATED", Buffer.from("opaque"), Buffer.from("user trust"));
  seed.close();

  assert.equal(await updatePredictionTrust(paths.store, null, { remove: true, priorHash: firstCert.hash }), true);
  assert.equal(await updatePredictionTrust(paths.store, null, { remove: true, priorHash: firstCert.hash }), false);
  let db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), ["UNRELATED"]);
  db.close();

  // Modified trust row must be preserved during hash-only removal and priorHash replacement.
  await updatePredictionTrust(paths.store, firstCert);
  db = new DatabaseSync(paths.store);
  db.prepare("UPDATE certificates SET trust_settings=? WHERE sha256hash_hex=?").run(Buffer.from("user edit"), firstCert.hash);
  db.close();

  await assert.rejects(updatePredictionTrust(paths.store, null, { remove: true, priorHash: firstCert.hash }), /Prediction trust was modified; it was preserved/);
  await assert.rejects(updatePredictionTrust(paths.store, secondCert, { priorHash: firstCert.hash }), /Previous prediction trust was modified; it was preserved/);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex), [firstCert.hash, "UNRELATED"].sort());
  assert.equal(Buffer.from(db.prepare("SELECT trust_settings FROM certificates WHERE sha256hash_hex=?").get(firstCert.hash).trust_settings).toString(), "user edit");
  db.close();

  // Unmodified priorHash row is atomically replaced with the new certificate.
  db = new DatabaseSync(paths.store);
  db.prepare("UPDATE certificates SET trust_settings=? WHERE sha256hash_hex=?").run(predictionTrustMetadata(), firstCert.hash);
  db.close();
  assert.equal(await updatePredictionTrust(paths.store, secondCert, { priorHash: firstCert.hash }), true);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex), [secondCert.hash, "UNRELATED"].sort());
  db.close();

  // Replaced der_cert under the same sha256hash_hex must be preserved on hash-only removal and priorHash checks.
  const thirdDir = path.join(paths.directory, "credentials-third");
  const thirdCert = createPredictionCertificate(thirdDir);
  db = new DatabaseSync(paths.store);
  db.prepare("UPDATE certificates SET der_cert=? WHERE sha256hash_hex=?").run(firstCert.der, secondCert.hash);
  db.close();

  await assert.rejects(updatePredictionTrust(paths.store, null, { remove: true, priorHash: secondCert.hash }), /Prediction trust was modified; it was preserved/);
  await assert.rejects(updatePredictionTrust(paths.store, thirdCert, { priorHash: secondCert.hash }), /Previous prediction trust was modified; it was preserved/);
  await assert.rejects(updatePredictionTrust(paths.store, thirdCert, { priorHash: secondCert.hash, preservePrior: true }), /Previous prediction trust was modified; it was preserved/);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex), [secondCert.hash, "UNRELATED"].sort());
  assert.deepEqual(Buffer.from(db.prepare("SELECT der_cert FROM certificates WHERE sha256hash_hex=?").get(secondCert.hash).der_cert), firstCert.der);
  db.close();
});

test("prediction setup recovers when the credentials directory or a cert/key file is missing", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const initial = readPredictionSettings(opts);
  writePredictionSettings({ ...initial, bridgePort: 45123 }, opts);

  const seed = new DatabaseSync(paths.store);
  seed.prepare("INSERT INTO certificates VALUES(?,?,?)").run("UNRELATED", Buffer.from("opaque"), Buffer.from("user trust"));
  seed.close();

  // Entire credentials directory removed -> setup generates a fresh cert and replaces orphaned trust.
  fs.rmSync(initial.credentialsDirectory, { recursive: true, force: true });
  await runPredictionCommand({ ...run, action: "on" });
  const recovered = readPredictionSettings(opts);
  assert.equal(recovered.enabled, true);
  assert.notEqual(recovered.certificateHash, initial.certificateHash);
  assert.notEqual(recovered.credentialsDirectory, initial.credentialsDirectory);
  assert.equal(recovered.bridgePort, 45123);
  assert.equal(readPredictionCertificate(recovered.credentialsDirectory, { platform: "darwin" }).hash, recovered.certificateHash);
  let db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex), [recovered.certificateHash, "UNRELATED"].sort());
  db.close();

  // Single missing file (bridge.pem, ca.pem, bridge.key) -> setup recovers cleanly and cleans up the partial dir.
  let current = recovered;
  for (const missingFile of ["bridge.pem", "ca.pem", "bridge.key"]) {
    const partialDir = current.credentialsDirectory;
    fs.unlinkSync(path.join(partialDir, missingFile));
    await runPredictionCommand({ ...run, action: "on" });
    const next = readPredictionSettings(opts);
    assert.equal(next.enabled, true);
    assert.notEqual(next.certificateHash, current.certificateHash);
    assert.notEqual(next.credentialsDirectory, partialDir);
    assert.equal(next.bridgePort, 45123);
    assert.equal(fs.existsSync(partialDir), false);
    assert.equal(readPredictionCertificate(next.credentialsDirectory, { platform: "darwin" }).hash, next.certificateHash);
    db = new DatabaseSync(paths.store, { readOnly: true });
    assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex), [next.certificateHash, "UNRELATED"].sort());
    db.close();
    current = next;
  }
});

test("prediction remove cleans up SQLite trust and settings when credentials directory or file is missing", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };

  // Case 1: entire credentials directory is missing.
  await runPredictionCommand({ ...run, action: "on" });
  const initial = readPredictionSettings(opts);
  const seed = new DatabaseSync(paths.store);
  seed.prepare("INSERT INTO certificates VALUES(?,?,?)").run("UNRELATED", Buffer.from("opaque"), Buffer.from("user trust"));
  seed.close();

  fs.rmSync(initial.credentialsDirectory, { recursive: true, force: true });
  const result = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(result.enabled, false);
  assert.equal(result.cleanupPending, undefined);
  const disabled = readPredictionSettings(opts);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.store, undefined);
  assert.equal(disabled.certificateHash, undefined);
  assert.equal(disabled.credentialsDirectory, undefined);
  assert.equal(disabled.app, undefined);
  let db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), ["UNRELATED"]);
  db.close();

  // Case 2: only the private key file is missing -> removes trust and leftover cert directory.
  await runPredictionCommand({ ...run, action: "on" });
  const second = readPredictionSettings(opts);
  fs.unlinkSync(path.join(second.credentialsDirectory, "bridge.key"));
  const secondResult = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(secondResult.enabled, false);
  assert.equal(secondResult.cleanupPending, undefined);
  const secondDisabled = readPredictionSettings(opts);
  assert.equal(secondDisabled.enabled, false);
  assert.equal(secondDisabled.store, undefined);
  assert.equal(secondDisabled.certificateHash, undefined);
  assert.equal(secondDisabled.credentialsDirectory, undefined);
  assert.equal(fs.existsSync(second.credentialsDirectory), false);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), ["UNRELATED"]);
  db.close();

  // Case 3: only bridge.pem is missing while bridge.key and ca.pem remain -> removes trust and leftover private key/dir.
  await runPredictionCommand({ ...run, action: "on" });
  const third = readPredictionSettings(opts);
  fs.unlinkSync(path.join(third.credentialsDirectory, "bridge.pem"));
  assert.equal(fs.existsSync(path.join(third.credentialsDirectory, "bridge.key")), true);
  assert.equal(fs.existsSync(path.join(third.credentialsDirectory, "ca.pem")), true);
  const thirdResult = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(thirdResult.enabled, false);
  assert.equal(thirdResult.cleanupPending, undefined);
  const thirdDisabled = readPredictionSettings(opts);
  assert.equal(thirdDisabled.credentialsDirectory, undefined);
  assert.equal(fs.existsSync(third.credentialsDirectory), false);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), ["UNRELATED"]);
  db.close();

  // Case 4: legacy flat directory with only bridge.pem missing -> removes leftover cert/key files while preserving settings.json.
  const flatCert = createPredictionCertificate(paths.directory);
  await updatePredictionTrust(paths.store, flatCert);
  writePredictionSettings({ version: 1, enabled: true, app, store: paths.store, certificateHash: flatCert.hash }, opts);
  fs.unlinkSync(path.join(paths.directory, "bridge.pem"));
  const flatResult = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(flatResult.enabled, false);
  assert.equal(flatResult.cleanupPending, undefined);
  assert.equal(fs.existsSync(paths.settings), true);
  for (const name of ["bridge.key", "bridge.pem", "ca.pem"]) {
    assert.equal(fs.existsSync(path.join(paths.directory, name)), false);
  }
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), ["UNRELATED"]);
  db.close();

  // Case 5: intact setup -> off retains credentialsDirectory and certificate files for reuse.
  await runPredictionCommand({ ...run, action: "on" });
  const intact = readPredictionSettings(opts);
  const intactResult = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(intactResult.enabled, false);
  assert.equal(intactResult.credentialsDirectory, intact.credentialsDirectory);
  assert.deepEqual(fs.readdirSync(intact.credentialsDirectory).sort(), ["bridge.key", "bridge.pem", "ca.pem"]);
});

test("prediction remove retains retryable settings when remnant credential cleanup fails and finishes on retry", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const lines = [];
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output: line => lines.push(line) };

  // Case 1: isolated credentials-* directory deletion fails (EACCES) -> retryable settings stay intact and second remove finishes cleanup.
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    await runPredictionCommand({ ...run, action: "on" });
    const isolated = readPredictionSettings(opts);
    const seed = new DatabaseSync(paths.store);
    seed.prepare("INSERT INTO certificates VALUES(?,?,?)").run("UNRELATED", Buffer.from("opaque"), Buffer.from("user trust"));
    seed.close();

    fs.unlinkSync(path.join(isolated.credentialsDirectory, "bridge.pem"));
    fs.chmodSync(isolated.credentialsDirectory, 0o500);
    let failedResult;
    try {
      failedResult = await runPredictionCommand({ ...run, action: "off" });
      assert.equal(failedResult.enabled, false);
      assert.equal(failedResult.cleanupPending, true);
      assert.match(lines.join("\n"), /run ccdx app codex prediction remove again to finish cleanup/i);

      // Trust was already removed, while retryable references remain persisted until file cleanup succeeds.
      const pendingSettings = readPredictionSettings(opts);
      assert.equal(pendingSettings.enabled, false);
      assert.equal(pendingSettings.store, isolated.store);
      assert.equal(pendingSettings.certificateHash, isolated.certificateHash);
      assert.equal(pendingSettings.credentialsDirectory, isolated.credentialsDirectory);
      assert.equal(fs.existsSync(isolated.credentialsDirectory), true);
      assert.equal(fs.existsSync(path.join(isolated.credentialsDirectory, "bridge.key")), true);
      const dbAfterFail = new DatabaseSync(paths.store, { readOnly: true });
      assert.deepEqual(dbAfterFail.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), ["UNRELATED"]);
      dbAfterFail.close();
    } finally {
      fs.chmodSync(isolated.credentialsDirectory, 0o700);
    }

    const retriedResult = await runPredictionCommand({ ...run, action: "off" });
    assert.equal(retriedResult.enabled, false);
    assert.equal(retriedResult.cleanupPending, undefined);
    const cleanSettings = readPredictionSettings(opts);
    assert.equal(cleanSettings.enabled, false);
    assert.equal(cleanSettings.store, undefined);
    assert.equal(cleanSettings.certificateHash, undefined);
    assert.equal(cleanSettings.credentialsDirectory, undefined);
    assert.equal(fs.existsSync(isolated.credentialsDirectory), false);
    const dbAfterRetry = new DatabaseSync(paths.store, { readOnly: true });
    assert.deepEqual(dbAfterRetry.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), ["UNRELATED"]);
    dbAfterRetry.close();
  }

  // Case 2: legacy flat directory deletion fails (obstructed bridge.key path) -> retryable settings stay intact and second remove finishes cleanup.
  const flatCert = createPredictionCertificate(paths.directory);
  await updatePredictionTrust(paths.store, flatCert);
  writePredictionSettings({ version: 1, enabled: true, app, store: paths.store, certificateHash: flatCert.hash }, opts);
  const unrelatedFile = path.join(paths.directory, "unrelated.txt");
  fs.writeFileSync(unrelatedFile, "keep me\n");
  fs.unlinkSync(path.join(paths.directory, "bridge.pem"));
  const originalKey = fs.readFileSync(path.join(paths.directory, "bridge.key"));
  fs.unlinkSync(path.join(paths.directory, "bridge.key"));
  // Replace bridge.key with a directory so non-recursive fs.rmSync fails with ERR_FS_EISDIR.
  fs.mkdirSync(path.join(paths.directory, "bridge.key"));

  const flatFailed = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(flatFailed.enabled, false);
  assert.equal(flatFailed.cleanupPending, true);
  const flatPending = readPredictionSettings(opts);
  assert.equal(flatPending.enabled, false);
  assert.equal(flatPending.store, paths.store);
  assert.equal(flatPending.certificateHash, flatCert.hash);
  assert.equal(fs.existsSync(path.join(paths.directory, "ca.pem")), true);
  assert.equal(fs.existsSync(unrelatedFile), true);

  // Clear the obstructing directory and restore the leftover key file, then retry remove.
  fs.rmdirSync(path.join(paths.directory, "bridge.key"));
  fs.writeFileSync(path.join(paths.directory, "bridge.key"), originalKey, { mode: 0o600 });

  const flatRetried = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(flatRetried.enabled, false);
  assert.equal(flatRetried.cleanupPending, undefined);
  const flatClean = readPredictionSettings(opts);
  assert.equal(flatClean.enabled, false);
  assert.equal(flatClean.store, undefined);
  assert.equal(flatClean.certificateHash, undefined);
  assert.equal(fs.existsSync(paths.settings), true);
  assert.equal(fs.existsSync(unrelatedFile), true);
  for (const name of ["bridge.key", "bridge.pem", "ca.pem"]) {
    assert.equal(fs.existsSync(path.join(paths.directory, name)), false);
  }
});

test("missing credentials still preserve modified SQLite trust on both setup and remove", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const lines = [];
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output: line => lines.push(line) };
  await runPredictionCommand({ ...run, action: "on" });
  const initial = readPredictionSettings(opts);
  const savedBefore = fs.readFileSync(paths.settings);

  const db = new DatabaseSync(paths.store);
  db.prepare("UPDATE certificates SET trust_settings=? WHERE sha256hash_hex=?").run(Buffer.from("user edit"), initial.certificateHash);
  db.close();
  fs.rmSync(initial.credentialsDirectory, { recursive: true, force: true });

  // setup must refuse to delete the modified trust row and must roll back generated credentials.
  await assert.rejects(runPredictionCommand({ ...run, action: "on" }), /Previous prediction trust was modified; it was preserved/);
  assert.deepEqual(fs.readFileSync(paths.settings), savedBefore);
  assert.deepEqual(fs.readdirSync(paths.directory), ["settings.json"]);
  let check = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(check.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), [initial.certificateHash]);
  assert.equal(Buffer.from(check.prepare("SELECT trust_settings FROM certificates WHERE sha256hash_hex=?").get(initial.certificateHash).trust_settings).toString(), "user edit");
  check.close();

  // remove disables overlay but preserves the modified trust row and reports cleanupPending.
  const removed = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(removed.enabled, false);
  assert.equal(removed.cleanupPending, true);
  assert.match(lines.join("\n"), /Prediction trust was modified; it was preserved/);
  const afterRemove = readPredictionSettings(opts);
  assert.equal(afterRemove.enabled, false);
  assert.equal(afterRemove.certificateHash, initial.certificateHash);
  assert.equal(afterRemove.store, initial.store);
  check = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(check.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), [initial.certificateHash]);
  assert.equal(Buffer.from(check.prepare("SELECT trust_settings FROM certificates WHERE sha256hash_hex=?").get(initial.certificateHash).trust_settings).toString(), "user edit");
  check.close();
});

test("existing certificate with wrong hash, corrupted PEM, or unreadable permissions still fails safely and preserves trust", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const initial = readPredictionSettings(opts);
  const savedBefore = fs.readFileSync(paths.settings);

  // Replace files in credentialsDirectory with a different valid certificate (wrong hash).
  const foreignDir = path.join(opts.root, "foreign-cert");
  const foreignCert = createPredictionCertificate(foreignDir);
  assert.notEqual(foreignCert.hash, initial.certificateHash);
  for (const name of ["bridge.pem", "ca.pem", "bridge.key"]) {
    fs.copyFileSync(path.join(foreignDir, name), path.join(initial.credentialsDirectory, name));
  }
  fs.chmodSync(path.join(initial.credentialsDirectory, "bridge.key"), 0o600);

  await assert.rejects(runPredictionCommand({ ...run, action: "on" }), /Existing prediction certificate changed; it was preserved/);
  assert.deepEqual(fs.readFileSync(paths.settings), savedBefore);
  assert.equal(readPredictionCertificate(initial.credentialsDirectory, { platform: "darwin" }).hash, foreignCert.hash);
  let db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), [initial.certificateHash]);
  db.close();

  const wrongHashRemove = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(wrongHashRemove.enabled, false);
  assert.equal(wrongHashRemove.cleanupPending, true);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), [initial.certificateHash]);
  db.close();

  // Corrupted PEM must not be treated as ENOENT; both setup and remove must preserve trust.
  writePredictionSettings(initial, opts);
  fs.writeFileSync(path.join(initial.credentialsDirectory, "bridge.pem"), "corrupt pem data");
  await assert.rejects(runPredictionCommand({ ...run, action: "on" }), error => error?.code !== "ENOENT");
  assert.deepEqual(fs.readFileSync(paths.settings), savedBefore);
  assert.deepEqual(fs.readdirSync(paths.directory).sort(), [path.basename(initial.credentialsDirectory), "settings.json"].sort());
  const corruptRemove = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(corruptRemove.enabled, false);
  assert.equal(corruptRemove.cleanupPending, true);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), [initial.certificateHash]);
  db.close();

  // Non-ENOENT filesystem error (EACCES) must not trigger missing-cert recovery.
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    writePredictionSettings(initial, opts);
    fs.copyFileSync(path.join(foreignDir, "bridge.pem"), path.join(initial.credentialsDirectory, "bridge.pem"));
    const unreadable = path.join(initial.credentialsDirectory, "bridge.pem");
    fs.chmodSync(unreadable, 0o000);
    try {
      await assert.rejects(runPredictionCommand({ ...run, action: "on" }), error => error?.code === "EACCES");
      const eaccesRemove = await runPredictionCommand({ ...run, action: "off" });
      assert.equal(eaccesRemove.enabled, false);
      assert.equal(eaccesRemove.cleanupPending, true);
      db = new DatabaseSync(paths.store, { readOnly: true });
      assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), [initial.certificateHash]);
      db.close();
    } finally {
      fs.chmodSync(unreadable, 0o600);
    }
  }
});

test("missing-credential recovery retains old trust record paired with old settings when settings or display preference write fails", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const initial = readPredictionSettings(opts);
  const savedBefore = fs.readFileSync(paths.settings);

  const seed = new DatabaseSync(paths.store);
  seed.prepare("INSERT INTO certificates VALUES(?,?,?)").run("UNRELATED", Buffer.from("opaque"), Buffer.from("user trust"));
  seed.close();

  // Delete one credential file so setup takes the ENOENT recovery path.
  fs.unlinkSync(path.join(initial.credentialsDirectory, "bridge.key"));

  // Case 1: writeSettings fails after adding new trust -> old settings and old trust must stay paired.
  await assert.rejects(
    runPredictionCommand({
      ...run,
      action: "on",
      writeSettings() {
        throw new Error("simulated settings write failure");
      },
    }),
    /simulated settings write failure/,
  );
  assert.deepEqual(fs.readFileSync(paths.settings), savedBefore);
  assert.equal(readPredictionSettings(opts).certificateHash, initial.certificateHash);
  assert.deepEqual(fs.readdirSync(paths.directory).sort(), [path.basename(initial.credentialsDirectory), "settings.json"].sort());
  let db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(
    db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex),
    [initial.certificateHash, "UNRELATED"].sort(),
  );
  db.close();

  // Case 2: writePredictionDisplayPreference fails after writeSettings already overwrote settings.json.
  const codexDir = path.join(opts.home, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const legacyPref = path.join(codexDir, ".codex-global-state.json");
  fs.writeFileSync(legacyPref, "{invalid-json");
  try {
    await assert.rejects(
      runPredictionCommand({ ...run, action: "on" }),
      /Codex display settings are invalid/,
    );
    assert.deepEqual(fs.readFileSync(paths.settings), savedBefore);
    assert.equal(readPredictionSettings(opts).certificateHash, initial.certificateHash);
    assert.deepEqual(fs.readdirSync(paths.directory).sort(), [path.basename(initial.credentialsDirectory), "settings.json"].sort());
    db = new DatabaseSync(paths.store, { readOnly: true });
    assert.deepEqual(
      db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex),
      [initial.certificateHash, "UNRELATED"].sort(),
    );
    db.close();
  } finally {
    fs.unlinkSync(legacyPref);
  }

  // After transient write failure clears, setup completes and cleans up the old trust record + partial directory.
  await runPredictionCommand({ ...run, action: "on" });
  const recovered = readPredictionSettings(opts);
  assert.equal(recovered.enabled, true);
  assert.notEqual(recovered.certificateHash, initial.certificateHash);
  assert.equal(fs.existsSync(initial.credentialsDirectory), false);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(
    db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex),
    [recovered.certificateHash, "UNRELATED"].sort(),
  );
  db.close();
});

test("post-commit SQLite lock during prior trust cleanup stays retryable via setup or remove", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output() {} };
  await runPredictionCommand({ ...run, action: "on" });
  const initial = readPredictionSettings(opts);

  const seed = new DatabaseSync(paths.store);
  seed.prepare("INSERT INTO certificates VALUES(?,?,?)").run("UNRELATED", Buffer.from("opaque"), Buffer.from("user trust"));
  seed.close();

  // Case 1: missing-cert setup commits new settings, then hits a real SQLite write lock before deleting old trust.
  fs.unlinkSync(path.join(initial.credentialsDirectory, "bridge.key"));
  let lockDb = null;
  try {
    await assert.rejects(
      runPredictionCommand({
        ...run,
        action: "on",
        writeSettings(value, writeOpts) {
          writePredictionSettings(value, writeOpts);
          if (!lockDb) {
            lockDb = new DatabaseSync(paths.store);
            lockDb.exec("BEGIN IMMEDIATE");
          }
        },
      }),
      /database is locked/i,
    );
  } finally {
    if (lockDb) {
      try { lockDb.exec("ROLLBACK"); } catch {}
      lockDb.close();
      lockDb = null;
    }
  }

  const afterLock = readPredictionSettings(opts);
  assert.equal(afterLock.enabled, true);
  assert.notEqual(afterLock.certificateHash, initial.certificateHash);
  assert.deepEqual(afterLock.retiredCertificateHashes, [initial.certificateHash]);
  let db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(
    db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex),
    [initial.certificateHash, afterLock.certificateHash, "UNRELATED"].sort(),
  );
  db.close();

  // Retrying setup after the SQLite lock clears deletes the retired trust record without rotating again.
  await runPredictionCommand({ ...run, action: "on" });
  const retried = readPredictionSettings(opts);
  assert.equal(retried.certificateHash, afterLock.certificateHash);
  assert.equal(retried.credentialsDirectory, afterLock.credentialsDirectory);
  assert.equal(retried.retiredCertificateHashes, undefined);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(
    db.prepare("SELECT sha256hash_hex FROM certificates ORDER BY sha256hash_hex").all().map(r => r.sha256hash_hex),
    [afterLock.certificateHash, "UNRELATED"].sort(),
  );
  db.close();

  // Case 2: if remove runs instead of retrying setup after a post-commit lock, both active and retired trust rows are cleaned up.
  fs.unlinkSync(path.join(retried.credentialsDirectory, "bridge.pem"));
  try {
    await assert.rejects(
      runPredictionCommand({
        ...run,
        action: "on",
        writeSettings(value, writeOpts) {
          writePredictionSettings(value, writeOpts);
          if (!lockDb) {
            lockDb = new DatabaseSync(paths.store);
            lockDb.exec("BEGIN IMMEDIATE");
          }
        },
      }),
      /database is locked/i,
    );
  } finally {
    if (lockDb) {
      try { lockDb.exec("ROLLBACK"); } catch {}
      lockDb.close();
      lockDb = null;
    }
  }
  const lockedSecond = readPredictionSettings(opts);
  assert.deepEqual(lockedSecond.retiredCertificateHashes, [retried.certificateHash]);

  const removed = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(removed.enabled, false);
  assert.equal(removed.cleanupPending, undefined);
  assert.equal(removed.retiredCertificateHashes, undefined);
  const disabled = readPredictionSettings(opts);
  assert.equal(disabled.certificateHash, undefined);
  assert.equal(disabled.retiredCertificateHashes, undefined);
  db = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT sha256hash_hex FROM certificates").all().map(r => r.sha256hash_hex), ["UNRELATED"]);
  db.close();
});

test("missing partial certificate preserves leftover files when SQLite der_cert under saved hash was modified", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const lines = [];
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output: line => lines.push(line) };
  await runPredictionCommand({ ...run, action: "on" });
  const initial = readPredictionSettings(opts);
  const savedBefore = fs.readFileSync(paths.settings);

  const foreignDir = path.join(opts.root, "foreign-der");
  const foreignCert = createPredictionCertificate(foreignDir);
  const db = new DatabaseSync(paths.store);
  db.prepare("UPDATE certificates SET der_cert=? WHERE sha256hash_hex=?").run(foreignCert.der, initial.certificateHash);
  db.close();

  fs.unlinkSync(path.join(initial.credentialsDirectory, "bridge.pem"));

  await assert.rejects(runPredictionCommand({ ...run, action: "on" }), /Previous prediction trust was modified; it was preserved/);
  assert.deepEqual(fs.readFileSync(paths.settings), savedBefore);
  assert.equal(fs.existsSync(path.join(initial.credentialsDirectory, "bridge.key")), true);

  const removed = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(removed.enabled, false);
  assert.equal(removed.cleanupPending, true);
  assert.match(lines.join("\n"), /Prediction trust was modified; it was preserved/);
  const afterRemove = readPredictionSettings(opts);
  assert.equal(afterRemove.credentialsDirectory, initial.credentialsDirectory);
  assert.equal(fs.existsSync(path.join(initial.credentialsDirectory, "bridge.key")), true);
  const check = new DatabaseSync(paths.store, { readOnly: true });
  assert.deepEqual(Buffer.from(check.prepare("SELECT der_cert FROM certificates WHERE sha256hash_hex=?").get(initial.certificateHash).der_cert), foreignCert.der);
  check.close();
});

test("prediction status warns on mismatched certificate hash and pending retiredCertificateHashes when enabled or disabled", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t);
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app };
  await runPredictionCommand({ ...run, action: "on", output() {} });
  const initial = readPredictionSettings(opts);

  const statusText = async (extra = {}) => {
    const lines = [];
    await runPredictionCommand({ ...run, action: "status", output: line => lines.push(line), ...extra });
    return lines.join("\n");
  };

  // Replace on-disk certificate with a different valid certificate (hash mismatch).
  const foreignDir = path.join(opts.root, "foreign-status-cert");
  const foreignCert = createPredictionCertificate(foreignDir);
  assert.notEqual(foreignCert.hash, initial.certificateHash);
  for (const name of ["bridge.pem", "ca.pem", "bridge.key"]) {
    fs.copyFileSync(path.join(foreignDir, name), path.join(initial.credentialsDirectory, name));
  }
  fs.chmodSync(path.join(initial.credentialsDirectory, "bridge.key"), 0o600);

  const mismatched = await statusText();
  assert.match(mismatched, /Warning: Prediction certificate does not match saved settings\. Quit Codex and run ccdx app codex prediction setup\./);
  assert.doesNotMatch(mismatched, /Prediction certificate: valid until/);

  // Enabled with pending retiredCertificateHashes (including duplicate entries) warns with setup instruction.
  writePredictionSettings({
    ...initial,
    certificateHash: foreignCert.hash,
    retiredCertificateHashes: ["OLDHASH1", "OLDHASH1"],
  }, opts);
  const retiredOne = await statusText();
  assert.match(retiredOne, /Warning: 1 superseded prediction certificate trust record still needs cleanup\. Quit Codex and run ccdx app codex prediction setup\./);

  writePredictionSettings({
    ...initial,
    certificateHash: foreignCert.hash,
    retiredCertificateHashes: ["OLDHASH1", "OLDHASH2"],
  }, opts);
  const retiredTwo = await statusText();
  assert.match(retiredTwo, /Warning: 2 superseded prediction certificate trust records still need cleanup\. Quit Codex and run ccdx app codex prediction setup\./);

  // Disabled with pending retiredCertificateHashes still warns, pointing to remove.
  writePredictionSettings({
    ...initial,
    enabled: false,
    certificateHash: foreignCert.hash,
    retiredCertificateHashes: ["OLDHASH1"],
  }, opts);
  const retiredDisabled = await statusText();
  assert.match(retiredDisabled, /Native prediction preference: off/);
  assert.match(retiredDisabled, /Warning: 1 superseded prediction certificate trust record still needs cleanup\. Quit Codex and run ccdx app codex prediction remove\./);
});

test("prediction settings parse UTF-8 BOM-prefixed JSON cleanly and reject malformed BOM files", (t) => {
  const opts = fixture(t);
  const { settings } = predictionPaths(opts);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, Buffer.concat([bom, Buffer.from(JSON.stringify({ version: 1, enabled: true }), "utf8")]));
  assert.deepEqual(readPredictionSettings(opts), { version: 1, enabled: true });

  const broken = Buffer.concat([bom, Buffer.from("{broken", "utf8")]);
  fs.writeFileSync(settings, broken);
  assert.throws(() => readPredictionSettings(opts), /Native prediction settings are invalid/);
  assert.deepEqual(fs.readFileSync(settings), broken);
});

test("prediction remove cleans up remnant credentials in already-disabled state only when Codex is closed and preserves intact credentials", { skip: process.platform === "win32" && "macOS profile filesystem and certificate permissions" }, async t => {
  const opts = fixture(t), paths = predictionPaths(opts);
  const lines = [];
  const run = { ...opts, platform: "darwin", exec: noRunningApp, resolveApp: () => app, output: line => lines.push(line) };
  const runningApp = () => "42";

  // 1. Setup -> normal remove leaves disabled settings with intact reusable credentialsDirectory.
  await runPredictionCommand({ ...run, action: "on" });
  const afterDisable = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(afterDisable.enabled, false);
  assert.equal(afterDisable.store, undefined);
  assert.equal(afterDisable.certificateHash, undefined);
  assert.ok(afterDisable.credentialsDirectory);
  assert.deepEqual(fs.readdirSync(afterDisable.credentialsDirectory).sort(), ["bridge.key", "bridge.pem", "ca.pem"]);

  // Running remove again while credentials are intact keeps them reusable even if Codex is open.
  const repeatIntact = await runPredictionCommand({ ...run, exec: runningApp, action: "off" });
  assert.equal(repeatIntact.cleanupPending, undefined);
  assert.equal(repeatIntact.credentialsDirectory, afterDisable.credentialsDirectory);
  assert.deepEqual(fs.readdirSync(afterDisable.credentialsDirectory).sort(), ["bridge.key", "bridge.pem", "ca.pem"]);

  // 2. Delete bridge.pem in disabled state: while Codex is open, remove must preserve remnant files and mark cleanupPending.
  fs.unlinkSync(path.join(afterDisable.credentialsDirectory, "bridge.pem"));
  lines.length = 0;
  const openBlocked = await runPredictionCommand({ ...run, exec: runningApp, action: "off" });
  assert.equal(openBlocked.enabled, false);
  assert.equal(openBlocked.cleanupPending, true);
  assert.match(lines.join("\n"), /Quit Codex App before changing native prediction setup/i);
  assert.equal(readPredictionSettings(opts).credentialsDirectory, afterDisable.credentialsDirectory);
  assert.equal(fs.existsSync(path.join(afterDisable.credentialsDirectory, "bridge.key")), true);
  assert.equal(fs.existsSync(path.join(afterDisable.credentialsDirectory, "ca.pem")), true);

  // If deletion still fails after Codex quits (EACCES), cleanup stays retryable, then finishes on retry.
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    fs.chmodSync(afterDisable.credentialsDirectory, 0o500);
    try {
      const blocked = await runPredictionCommand({ ...run, action: "off" });
      assert.equal(blocked.enabled, false);
      assert.equal(blocked.cleanupPending, true);
      assert.equal(readPredictionSettings(opts).credentialsDirectory, afterDisable.credentialsDirectory);
      assert.equal(fs.existsSync(path.join(afterDisable.credentialsDirectory, "bridge.key")), true);
    } finally {
      fs.chmodSync(afterDisable.credentialsDirectory, 0o700);
    }
  }

  const cleaned = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(cleaned.enabled, false);
  assert.equal(cleaned.cleanupPending, undefined);
  assert.equal(cleaned.credentialsDirectory, undefined);
  assert.equal(readPredictionSettings(opts).credentialsDirectory, undefined);
  assert.equal(fs.existsSync(afterDisable.credentialsDirectory), false);

  // 3. Legacy flat directory in already-disabled state with missing bridge.pem defers while Codex is open and cleans up once closed.
  createPredictionCertificate(paths.directory);
  writePredictionSettings({ version: 1, enabled: false }, opts);
  const unrelatedFile = path.join(paths.directory, "unrelated.txt");
  fs.writeFileSync(unrelatedFile, "keep me\n");
  fs.unlinkSync(path.join(paths.directory, "bridge.pem"));

  const flatOpenBlocked = await runPredictionCommand({ ...run, exec: runningApp, action: "off" });
  assert.equal(flatOpenBlocked.enabled, false);
  assert.equal(flatOpenBlocked.cleanupPending, true);
  assert.equal(fs.existsSync(path.join(paths.directory, "bridge.key")), true);
  assert.equal(fs.existsSync(path.join(paths.directory, "ca.pem")), true);
  assert.equal(fs.existsSync(unrelatedFile), true);

  const flatCleaned = await runPredictionCommand({ ...run, action: "off" });
  assert.equal(flatCleaned.enabled, false);
  assert.equal(flatCleaned.cleanupPending, undefined);
  assert.equal(fs.existsSync(paths.settings), true);
  assert.equal(fs.existsSync(unrelatedFile), true);
  for (const name of ["bridge.key", "bridge.pem", "ca.pem"]) {
    assert.equal(fs.existsSync(path.join(paths.directory, name)), false);
  }
});

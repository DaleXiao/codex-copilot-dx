import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { installedPredictionApp, predictionAppMatches } from "../src/native-prediction-app.mjs";

function fixture(t) {
  const app = "/Applications/ChatGPT.app", metadata = path.join(app, "Contents/Info.plist");
  const macOsDir = path.join(app, "Contents/MacOS"), executable = path.join(macOsDir, "ChatGPT");
  let generation = 1;
  const enoent = file => Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
  t.mock.method(fs, "existsSync", file => file === metadata || file === macOsDir || file === executable);
  t.mock.method(fs, "statSync", file => {
    assert.ok([metadata, executable].includes(file), "App archives and renderer files must never be inspected");
    return { isFile: () => true, size: 100, mtimeMs: generation };
  });
  t.mock.method(fs, "lstatSync", file => {
    if (file === macOsDir) return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, mode: 0o40755, ino: 10 };
    if (file === executable) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 100, mtimeMs: generation, mode: 0o100755, ino: 11 };
    throw enoent(file);
  });
  t.mock.method(fs, "readdirSync", dir => {
    assert.equal(dir, macOsDir);
    return ["ChatGPT"];
  });
  return { app, metadata, executable, change() { generation++; },
    info: JSON.stringify({ CFBundleIdentifier: "com.openai.codex", CFBundleExecutable: "ChatGPT" }) };
}

test("prediction discovery verifies system identity without requiring an App archive or protocol strings", async t => {
  const f = fixture(t), calls = [];
  const exec = async (command, args, options) => {
    calls.push(command);assert.ok(options.timeout <= 15000);
    if (command.endsWith("plutil")) return { stdout: f.info };
    assert.ok(args.includes("--strict"));assert.match(args[args.indexOf("-R") + 1], /com\.openai\.codex/);
    return { stdout: "" };
  };
  const app = await installedPredictionApp({ platform: "darwin", exec });
  assert.equal(app.identity_version, 2);assert.equal(app.archive, undefined);assert.equal(app.verification, "full");
  assert.match(app.sealFingerprint, /^[0-9a-f]{64}$/);assert.equal(predictionAppMatches(app), true);
  // A legacy macOS v2 record lacking sealFingerprint/verification must not skip re-verification.
  const { sealFingerprint: _seal, verification: _ver, bundleId: _bid, ...legacyMac } = app;
  assert.equal(predictionAppMatches(legacyMac), false);
  assert.equal(predictionAppMatches(legacyMac, { platform: "darwin" }), false);
  assert.equal(predictionAppMatches({ ...app, sealFingerprint: undefined }), false);
  assert.equal(predictionAppMatches({ ...app, verification: undefined }), false);
  await installedPredictionApp({ platform: "darwin", exec });
  assert.equal(calls.filter(s => s.endsWith("codesign")).length, 1);
  f.change();assert.equal(predictionAppMatches(app), false);
  await installedPredictionApp({ platform: "darwin", exec });
  assert.equal(calls.filter(s => s.endsWith("codesign")).length, 2);
});

test("concurrent signature checks share asynchronous work while the event loop remains responsive", async t => {
  const f = fixture(t);let finish, signatures = 0;
  const exec = async command => {
    if (command.endsWith("plutil")) return { stdout: f.info };
    signatures++;await new Promise(resolve => { finish = resolve; });return { stdout: "" };
  };
  const pending = [installedPredictionApp({ platform: "darwin", exec }), installedPredictionApp({ platform: "darwin", exec })];
  await new Promise(resolve => setImmediate(resolve));assert.equal(signatures, 1);assert.equal(typeof finish, "function");
  finish();const apps = await Promise.all(pending);assert.deepEqual(apps[0], apps[1]);assert.notEqual(apps[0], apps[1]);
});

test("foreign identities, signature failures and updates during verification are not adopted", async t => {
  const f = fixture(t);
  await assert.rejects(installedPredictionApp({ platform: "darwin", exec: async () => ({ stdout: f.info.replace("com.openai.codex", "com.example.other") }) }), /Unknown Codex/);
  let calls = 0;
  const invalid = async command => {
    if (command.endsWith("plutil")) return { stdout: f.info };
    calls++;throw Error("invalid signature fixture");
  };
  for (let i = 0; i < 2; i++) await assert.rejects(installedPredictionApp({ platform: "darwin", exec: invalid }), /invalid signature/);
  assert.equal(calls, 2, "failed verification must not become a cached success");
  await assert.rejects(installedPredictionApp({ platform: "darwin", exec: async command => {
    if (command.endsWith("plutil")) return { stdout: f.info };
    f.change();return { stdout: "" };
  } }), /changed during/);
  assert.equal(predictionAppMatches({ app: f.app, archive: "old-layout", size: 1, mtimeMs: 1 }), false);
});

test("macOS prediction discovery prefers Codex.app and falls through to ChatGPT.app when Codex.app has a foreign identity", async t => {
  const codexPlist = path.join("/Applications/Codex.app", "Contents", "Info.plist");
  const codexMacOs = path.join("/Applications/Codex.app", "Contents", "MacOS");
  const codexBin = path.join(codexMacOs, "Codex");
  const gptPlist = path.join("/Applications/ChatGPT.app", "Contents", "Info.plist");
  const gptMacOs = path.join("/Applications/ChatGPT.app", "Contents", "MacOS");
  const gptBin = path.join(gptMacOs, "ChatGPT");
  const enoent = file => Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
  t.mock.method(fs, "existsSync", file => [codexPlist, codexMacOs, codexBin, gptPlist, gptMacOs, gptBin].includes(file));
  t.mock.method(fs, "statSync", file => {
    assert.ok([codexPlist, codexBin, gptPlist, gptBin].includes(file));
    return { isFile: () => true, size: 120, mtimeMs: 42 };
  });
  t.mock.method(fs, "lstatSync", file => {
    if (file === codexMacOs || file === gptMacOs) return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, mode: 0o40755, ino: 20 };
    if (file === codexBin || file === gptBin) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 120, mtimeMs: 42, mode: 0o100755, ino: 21 };
    throw enoent(file);
  });
  t.mock.method(fs, "readdirSync", dir => dir === codexMacOs ? ["Codex"] : dir === gptMacOs ? ["ChatGPT"] : (() => { throw enoent(dir); })());

  // Both valid -> Codex.app is selected first.
  const validBoth = await installedPredictionApp({
    platform: "darwin",
    exec: async (command, args) => {
      if (command.endsWith("plutil")) {
        const isCodex = args.includes(codexPlist);
        return { stdout: JSON.stringify({ CFBundleIdentifier: "com.openai.codex", CFBundleExecutable: isCodex ? "Codex" : "ChatGPT" }) };
      }
      return { stdout: "" };
    },
  });
  assert.equal(validBoth.app, "/Applications/Codex.app");
  assert.equal(predictionAppMatches(validBoth), true);

  // Codex.app has foreign bundle ID -> falls through and adopts valid ChatGPT.app.
  const fallback = await installedPredictionApp({
    platform: "darwin",
    exec: async (command, args) => {
      if (command.endsWith("plutil")) {
        const isCodex = args.includes(codexPlist);
        return { stdout: JSON.stringify({ CFBundleIdentifier: isCodex ? "com.example.foreign" : "com.openai.codex", CFBundleExecutable: isCodex ? "Codex" : "ChatGPT" }) };
      }
      return { stdout: "" };
    },
  });
  assert.equal(fallback.app, "/Applications/ChatGPT.app");
  assert.equal(predictionAppMatches(fallback), true);
});

test("Windows identity_version 2 records stay compatible without macOS seal metadata", t => {
  const exe = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0\\app\\Codex.exe";
  t.mock.method(fs, "statSync", file => {
    assert.equal(file, exe);
    return { isFile: () => true, size: 512, mtimeMs: 99 };
  });
  const winRecord = {
    app: exe,
    family: "OpenAI.Codex_2p2nqsd0c76g0",
    identity_version: 2,
    executable: exe,
    size: 512,
    mtimeMs: 99,
    profile: "C:\\Users\\fixture\\AppData\\Roaming\\Codex",
  };
  assert.equal(predictionAppMatches(winRecord), true);
  assert.equal(predictionAppMatches(winRecord, { platform: "win32" }), true);
  assert.equal(predictionAppMatches({ ...winRecord, size: 513 }), false);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  CODEX_BUNDLE_ID,
  CODEX_TEAM_ID,
  defaultCodexAppCandidates,
  extractMachOResourceDirHashes,
  isAllowedCodexAppPath,
  isTrustedCodexAppLocation,
  parseCodeResourcesFiles2,
  verifyMacCodexBundle,
} from "../src/codex-macos-app.mjs";
import { installedPredictionApp, predictionAppMatches } from "../src/native-prediction-app.mjs";

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function sha256Base64(buffer) {
  return createHash("sha256").update(buffer).digest("base64");
}

// Builds a minimal valid 64-bit little-endian Mach-O slice with LC_CODE_SIGNATURE
// containing an embedded SuperBlob + SHA-256 CodeDirectory whose Special Slot -3
// holds `resourceDirSha256Hex`.
function buildSyntheticMachOSlice(resourceDirSha256Hex) {
  const hashBytes = Buffer.from(resourceDirSha256Hex, "hex");
  assert.equal(hashBytes.length, 32);

  // CodeDirectory layout:
  //   0..43: header (44 bytes)
  //   44..139: 3 special slots (-3, -2, -1) x 32 bytes = 96 bytes
  //   140..171: 1 code slot (32 bytes)
  const cdLen = 44 + 3 * 32 + 32;
  const cd = Buffer.alloc(cdLen);
  cd.writeUInt32BE(0xfade0c02, 0);   // CSMAGIC_CODEDIRECTORY
  cd.writeUInt32BE(cdLen, 4);        // length
  cd.writeUInt32BE(0x20400, 8);      // version
  cd.writeUInt32BE(0, 12);           // flags
  cd.writeUInt32BE(44 + 3 * 32, 16); // hashOffset (slot 0 starts after 3 special slots)
  cd.writeUInt32BE(0, 20);           // identOffset
  cd.writeUInt32BE(3, 24);           // nSpecialSlots
  cd.writeUInt32BE(1, 28);           // nCodeSlots
  cd.writeUInt32BE(4096, 32);        // codeLimit
  cd.writeUInt8(32, 36);             // hashSize
  cd.writeUInt8(2, 37);              // hashType = SHA-256
  // Special slot -3 sits at hashOffset - 3 * 32 = 44
  hashBytes.copy(cd, 44);

  // SuperBlob: header (12 bytes) + 1 index entry (8 bytes) + CodeDirectory
  const sbHeaderLen = 12 + 8;
  const sb = Buffer.alloc(sbHeaderLen + cd.length);
  sb.writeUInt32BE(0xfade0cc0, 0);   // CSMAGIC_EMBEDDED_SIGNATURE
  sb.writeUInt32BE(sb.length, 4);
  sb.writeUInt32BE(1, 8);            // count = 1
  sb.writeUInt32BE(0, 12);           // CSSLOT_CODEDIRECTORY
  sb.writeUInt32BE(sbHeaderLen, 16); // offset
  cd.copy(sb, sbHeaderLen);

  // Mach-O 64-bit header (32 bytes) + LC_CODE_SIGNATURE (16 bytes) + SuperBlob
  const sigOffset = 32 + 16;
  const slice = Buffer.alloc(sigOffset + sb.length);
  slice.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64 (LE -> 0xcffaedfe when read BE)
  slice.writeUInt32LE(1, 16);         // ncmds = 1
  slice.writeUInt32LE(16, 20);        // sizeofcmds = 16
  slice.writeUInt32LE(0x1d, 32);      // LC_CODE_SIGNATURE
  slice.writeUInt32LE(16, 36);        // cmdsize = 16
  slice.writeUInt32LE(sigOffset, 40); // dataoff
  slice.writeUInt32LE(sb.length, 44); // datasize
  sb.copy(slice, sigOffset);
  return slice;
}

function buildSyntheticUniversalMachO(sliceHashes) {
  const slices = sliceHashes.map(buildSyntheticMachOSlice);
  const headerLen = 8 + slices.length * 20;
  const totalLen = headerLen + slices.reduce((sum, s) => sum + s.length, 0);
  const fat = Buffer.alloc(totalLen);
  fat.writeUInt32BE(0xcafebabe, 0);
  fat.writeUInt32BE(slices.length, 4);
  let offset = headerLen;
  for (let i = 0; i < slices.length; i++) {
    fat.writeUInt32BE(offset, 8 + i * 20 + 8);
    fat.writeUInt32BE(slices[i].length, 8 + i * 20 + 12);
    slices[i].copy(fat, offset);
    offset += slices[i].length;
  }
  return fat;
}

function buildCodeResourcesXml(entries) {
  const items = Object.entries(entries).map(([rel, spec]) => {
    const inner = [];
    if (spec.hash2) inner.push(`<key>hash2</key><data>${spec.hash2}</data>`);
    if (spec.symlink !== undefined) inner.push(`<key>symlink</key><string>${spec.symlink}</string>`);
    if (spec.optional) inner.push("<key>optional</key><true/>");
    return `<key>${rel}</key><dict>${inner.join("")}</dict>`;
  }).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>files2</key><dict>\n${items}\n</dict><key>rules2</key><dict/></dict></plist>\n`;
}

function createSyntheticBundle(t, { universal = false, badSecondSlice = false, missingSkydive = true, execName = "ChatGPT", bundleName = "ChatGPT.app" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-macos-bundle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appsRoot = path.join(root, "Applications");
  const app = path.join(appsRoot, bundleName);
  const contents = path.join(app, "Contents");
  const executable = path.join(contents, "MacOS", execName);
  const plist = path.join(contents, "Info.plist");
  const appAsar = path.join(contents, "Resources", "app.asar");
  const webviewAsar = path.join(contents, "Resources", "webview.asar");
  const addon = path.join(contents, "Resources", "app.asar.unpacked", "native.node");
  const cliApp = path.join(contents, "Resources", "codex-cli", "CodexCLI.app");
  const cliBin = path.join(cliApp, "Contents", "MacOS", "codex");
  const framework = path.join(contents, "Frameworks", "Codex Framework.framework");
  const plugin = path.join(contents, "PlugIns", "CodexDockTilePlugin.docktileplugin");
  const skydiveBin = path.join(contents, "Resources", "Skydive.app", "Contents", "MacOS", "Skydive");

  for (const dir of [
    path.dirname(executable), path.dirname(appAsar), path.dirname(addon),
    path.dirname(cliBin), framework, plugin, path.dirname(skydiveBin),
    path.join(contents, "_CodeSignature"),
  ]) fs.mkdirSync(dir, { recursive: true });

  fs.writeFileSync(plist, `<plist><dict><key>CFBundleIdentifier</key><string>${CODEX_BUNDLE_ID}</string></dict></plist>`);
  const appAsarBuf = Buffer.from("synthetic-app-asar-payload");
  const webviewBuf = Buffer.from("synthetic-webview-asar-payload");
  const addonBuf = Buffer.from("synthetic-native-addon");
  const cliBuf = Buffer.from("synthetic-codex-cli");
  const skydiveBuf = Buffer.from("synthetic-skydive");
  fs.writeFileSync(appAsar, appAsarBuf);
  fs.writeFileSync(webviewAsar, webviewBuf);
  fs.writeFileSync(addon, addonBuf);
  fs.writeFileSync(cliBin, cliBuf);
  if (!missingSkydive) fs.writeFileSync(skydiveBin, skydiveBuf);

  const crXml = buildCodeResourcesXml({
    "Resources/app.asar": { hash2: sha256Base64(appAsarBuf) },
    "Resources/webview.asar": { hash2: sha256Base64(webviewBuf) },
    "Resources/app.asar.unpacked/native.node": { hash2: sha256Base64(addonBuf) },
    "Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex": { hash2: sha256Base64(cliBuf) },
    "Resources/Skydive.app/Contents/MacOS/Skydive": { hash2: sha256Base64(skydiveBuf) },
  });
  const crPath = path.join(contents, "_CodeSignature", "CodeResources");
  const crBuf = Buffer.from(crXml, "utf8");
  fs.writeFileSync(crPath, crBuf);
  const crHash = sha256Hex(crBuf);

  const machO = universal
    ? buildSyntheticUniversalMachO([crHash, badSecondSlice ? "00".repeat(32) : crHash])
    : buildSyntheticMachOSlice(crHash);
  fs.writeFileSync(executable, machO);

  return { root, appsRoot, app, executable, plist, appAsar, webviewAsar, addon, cliApp, cliBin, framework, plugin, skydiveBin, crPath };
}

function makeSealedMissingExec(app, { rejectComponent = null, tier1Stderr = null } = {}) {
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, args]);
    if (command.endsWith("plutil")) {
      return { stdout: JSON.stringify({ CFBundleIdentifier: CODEX_BUNDLE_ID, CFBundleExecutable: path.basename(args.at(-1)) === "Info.plist" ? "ChatGPT" : "Codex" }) };
    }
    const target = args.at(-1);
    if (target === app && !args.includes("--ignore-resources")) {
      const stderr = tier1Stderr ?? `${app}: a sealed resource is missing or invalid\nfile missing: ${app}/Contents/Resources/Skydive.app/Contents/MacOS/Skydive\n`;
      throw Object.assign(new Error(`Command failed: codesign\n${stderr}`), { stderr });
    }
    if (rejectComponent && target === rejectComponent) {
      throw new Error(`component verification failed: ${target}`);
    }
    assert.ok(args.includes("--strict"));
    assert.match(args[args.indexOf("-R") + 1], new RegExp(CODEX_TEAM_ID));
    return { stdout: "" };
  };
  return { exec, calls };
}

test("extractMachOResourceDirHashes parses thin and universal binaries and parseCodeResourcesFiles2 extracts files2", async t => {
  const thin = createSyntheticBundle(t);
  const thinHashes = await extractMachOResourceDirHashes(thin.executable);
  assert.equal(thinHashes.length, 1);
  assert.equal(thinHashes[0][0], sha256Hex(fs.readFileSync(thin.crPath)));

  const universal = createSyntheticBundle(t, { universal: true });
  const fatHashes = await extractMachOResourceDirHashes(universal.executable);
  assert.equal(fatHashes.length, 2);
  assert.deepEqual(fatHashes[0], fatHashes[1]);

  const parsed = parseCodeResourcesFiles2(fs.readFileSync(thin.crPath, "utf8"));
  assert.equal(parsed.size, 5);
  assert.ok(parsed.get("Resources/app.asar")?.hash2);
});

test("core-sealed verification adopts bundle when only optional nested Resources helper binary is missing", { skip: process.platform === "win32" && "macOS bundle paths" }, async t => {
  const b = createSyntheticBundle(t, { universal: true, missingSkydive: true });
  const { exec, calls } = makeSealedMissingExec(b.app);
  const verified = await verifyMacCodexBundle(b.app, b.executable, { exec });
  assert.equal(verified.verification, "core_sealed");
  assert.deepEqual(verified.ignoredMissingResources, ["Resources/Skydive.app/Contents/MacOS/Skydive"]);
  // Confirm every nested core component (Framework, PlugIn, CodexCLI.app) was individually codesign-verified.
  const verifiedTargets = calls.filter(([, args]) => args.includes("--verify") && !args.includes("--ignore-resources")).map(([, args]) => args.at(-1));
  for (const target of [b.framework, b.plugin, b.cliApp]) assert.ok(verifiedTargets.includes(target), `expected ${target} to be verified`);
});

test("core-sealed verification fails closed on tampering, missing core resources, rogue files, symlink swaps, or bad nested signatures", { skip: process.platform === "win32" && "macOS bundle paths and symlinks" }, async t => {
  // 1. Tampered CodeResources (Slot -3 mismatch)
  {
    const b = createSyntheticBundle(t);
    fs.appendFileSync(b.crPath, "<!-- tampered -->");
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /CodeResources digest does not match/);
  }
  // 2. Bad second slice in Universal Mach-O
  {
    const b = createSyntheticBundle(t, { universal: true, badSecondSlice: true });
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /CodeResources digest does not match/);
  }
  // 3. Tampered app.asar despite missing Skydive
  {
    const b = createSyntheticBundle(t);
    fs.writeFileSync(b.appAsar, "tampered-asar");
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /digest mismatch: Resources\/app\.asar/);
  }
  // 4. Missing required core resource (webview.asar)
  {
    const b = createSyntheticBundle(t);
    fs.unlinkSync(b.webviewAsar);
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /Required sealed Codex resource is missing: Resources\/webview\.asar/);
  }
  // 5. Rogue unsealed file injected into app.asar.unpacked
  {
    const b = createSyntheticBundle(t);
    fs.writeFileSync(path.join(path.dirname(b.addon), "evil.node"), "rogue");
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /Unsealed file in core Codex directory/);
  }
  // 6. Tier 1 reported file modified -> rejected immediately
  {
    const b = createSyntheticBundle(t);
    const { exec } = makeSealedMissingExec(b.app, {
      tier1Stderr: `${b.app}: a sealed resource is missing or invalid\nfile modified: ${b.app}/Contents/Resources/Skydive.app/Contents/Info.plist\n`,
    });
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /sealed resource is missing or invalid/);
  }
  // 7. Nested CodexCLI.app signature invalid -> rejected
  {
    const b = createSyntheticBundle(t);
    const { exec } = makeSealedMissingExec(b.app, { rejectComponent: b.cliApp });
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /component verification failed/);
  }
  // 8. Symlink swap on app.asar -> rejected
  {
    const b = createSyntheticBundle(t);
    const decoy = path.join(b.root, "decoy.asar");
    fs.writeFileSync(decoy, fs.readFileSync(b.appAsar));
    fs.unlinkSync(b.appAsar);
    fs.symlinkSync(decoy, b.appAsar);
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /not a regular file: Resources\/app\.asar/);
  }
});

test("installedPredictionApp discovers ~/Applications and LaunchServices bundles while rejecting untrusted roots", { skip: process.platform === "win32" && "macOS bundle paths" }, async t => {
  // ~/Applications/Codex.app
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-user-apps-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const emptyAppsRoot = path.join(home, "sys-apps");
  fs.mkdirSync(emptyAppsRoot, { recursive: true });
  const userApp = path.join(home, "Applications", "Codex.app");
  fs.mkdirSync(path.join(userApp, "Contents", "MacOS"), { recursive: true });
  fs.writeFileSync(path.join(userApp, "Contents", "Info.plist"), `<string>${CODEX_BUNDLE_ID}</string>`);
  fs.writeFileSync(path.join(userApp, "Contents", "MacOS", "Codex"), "bin");

  const execOk = async command => command.endsWith("plutil")
    ? { stdout: JSON.stringify({ CFBundleIdentifier: CODEX_BUNDLE_ID, CFBundleExecutable: "Codex" }) }
    : { stdout: "" };
  const foundUser = await installedPredictionApp({ platform: "darwin", home, applicationsRoot: emptyAppsRoot, exec: execOk });
  assert.equal(foundUser.app, userApp);
  assert.equal(foundUser.bundleId, CODEX_BUNDLE_ID);
  assert.equal(predictionAppMatches(foundUser), true);

  // LaunchServices renamed bundle inside /Applications with renamed executable
  const customApp = path.join(emptyAppsRoot, "Codex Beta.app");
  fs.mkdirSync(path.join(customApp, "Contents", "MacOS"), { recursive: true });
  fs.writeFileSync(path.join(customApp, "Contents", "Info.plist"), `<string>${CODEX_BUNDLE_ID}</string>`);
  fs.writeFileSync(path.join(customApp, "Contents", "MacOS", "CodexDesktop"), "bin");
  fs.rmSync(userApp, { recursive: true, force: true });

  const foundLs = await installedPredictionApp({
    platform: "darwin",
    home,
    applicationsRoot: emptyAppsRoot,
    exec: async command => {
      if (command.endsWith("osascript")) return { stdout: `${customApp}\n` };
      if (command.endsWith("plutil")) return { stdout: JSON.stringify({ CFBundleIdentifier: CODEX_BUNDLE_ID, CFBundleExecutable: "CodexDesktop" }) };
      return { stdout: "" };
    },
  });
  assert.equal(foundLs.app, customApp);
  assert.equal(foundLs.executable, path.join(customApp, "Contents", "MacOS", "CodexDesktop"));
  assert.equal(isAllowedCodexAppPath(customApp, { home, applicationsRoot: emptyAppsRoot }), true);
  assert.equal(isAllowedCodexAppPath("/tmp/Evil.app", { home, applicationsRoot: emptyAppsRoot }), false);
});

test("macOS candidate and trust path checks preserve POSIX /Applications paths regardless of host home format", () => {
  const candidates = defaultCodexAppCandidates({ home: "C:\\Users\\runneradmin" });
  assert.equal(candidates[0], "/Applications/Codex.app");
  assert.equal(candidates[1], "/Applications/ChatGPT.app");
  assert.equal(isTrustedCodexAppLocation("/Applications/Codex.app", { home: "C:\\Users\\runneradmin" }), true);
  assert.equal(isAllowedCodexAppPath("/Applications/ChatGPT.app", { home: "C:\\Users\\runneradmin" }), true);
  assert.equal(isAllowedCodexAppPath("/Applications/Other.app", { home: "C:\\Users\\runneradmin" }), false);
  assert.equal(isTrustedCodexAppLocation("/Applications/../tmp/Codex.app", { home: "/Users/alice" }), false);
  assert.equal(isTrustedCodexAppLocation("/Users/alice/Applications/Codex.app", { home: "/Users/alice" }), true);
  assert.equal(isAllowedCodexAppPath("/Users/alice/Applications/Codex.app", { home: "/Users/alice" }), true);
});

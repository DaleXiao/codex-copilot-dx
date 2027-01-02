import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  CODEX_BUNDLE_ID,
  CODEX_CLI_DESIGNATED_REQUIREMENT,
  CODEX_TEAM_ID,
  defaultCodexAppCandidates,
  extractMachOResourceDirHashes,
  isAllowedCodexAppPath,
  isTrustedCodexAppLocation,
  parseCodeResourcesFiles2,
  verifyMacCodexBundle,
} from "../src/codex-macos-app.mjs";
import { EventEmitter } from "node:events";
import net from "node:net";
import { installedPredictionApp, predictionAppMatches } from "../src/native-prediction-app.mjs";
import { prepareImageHostLaunch } from "../src/codex-image-host-launch.mjs";
import { createPredictionCertificate, predictionPaths, readPredictionSettings, updatePredictionTrust, writePredictionSettings } from "../src/native-prediction-profile.mjs";
import { startNativePrediction } from "../src/native-prediction.mjs";
import { createClientIntegration } from "../src/client-integration.mjs";
import { controlCodexLaunch } from "../src/codex-launch-control.mjs";
import { createApplicationControl } from "../src/application-control.mjs";
import { openCodex } from "../src/launcher.mjs";
import { writeServicePreference } from "../src/user-settings.mjs";

const FRAMEWORK_REQ = `(identifier "com.openai.codex.framework") and anchor apple generic and certificate leaf[subject.OU] = "${CODEX_TEAM_ID}"`;
const SPARKLE_REQ = `(identifier "org.sparkle-project.Sparkle") and anchor apple generic and certificate leaf[subject.OU] = "${CODEX_TEAM_ID}"`;
const PLUGIN_REQ = `(identifier "com.openai.codex.docktile") and anchor apple generic and certificate leaf[subject.OU] = "${CODEX_TEAM_ID}"`;
const FRAMEWORK_CDHASH = "a1".repeat(20);
const SPARKLE_X86_CDHASH = "b2".repeat(20);
const SPARKLE_ARM_CDHASH = "c3".repeat(20);
const PLUGIN_CDHASH = "d4".repeat(20);

function escapeXml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");
}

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
    if (spec.cdhash) inner.push(`<key>cdhash</key><data>${Buffer.from(spec.cdhash, "hex").toString("base64")}</data>`);
    if (spec.hash2) inner.push(`<key>hash2</key><data>${spec.hash2}</data>`);
    if (spec.requirement) inner.push(`<key>requirement</key><string>${escapeXml(spec.requirement)}</string>`);
    if (spec.symlink !== undefined) inner.push(`<key>symlink</key><string>${escapeXml(spec.symlink)}</string>`);
    if (spec.optional) inner.push("<key>optional</key><true/>");
    return `<key>${escapeXml(rel)}</key><dict>${inner.join("")}</dict>`;
  }).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>files2</key><dict>\n${items}\n</dict><key>rules2</key><dict/></dict></plist>\n`;
}

function createSyntheticBundle(t, { universal = false, badSecondSlice = false, missingSkydive = true, execName = "ChatGPT", bundleName = "ChatGPT.app", omitFrameworkRequirement = false, omitFrameworkEntry = false } = {}) {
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
  const frameworkBin = path.join(framework, "Versions", "A", "Codex Framework");
  const sparkle = path.join(contents, "Frameworks", "Sparkle.framework");
  const sparkleBin = path.join(sparkle, "Versions", "B", "Sparkle");
  const plugin = path.join(contents, "PlugIns", "CodexDockTilePlugin.docktileplugin");
  const pluginBin = path.join(plugin, "Contents", "MacOS", "CodexDockTilePlugin");
  const skydiveBin = path.join(contents, "Resources", "Skydive.app", "Contents", "MacOS", "Skydive");

  for (const dir of [
    path.dirname(executable), path.dirname(appAsar), path.dirname(addon),
    path.dirname(cliBin), path.dirname(frameworkBin), path.dirname(sparkleBin),
    path.dirname(pluginBin), path.dirname(skydiveBin),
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
  fs.writeFileSync(frameworkBin, "synthetic-framework-bin");
  fs.writeFileSync(sparkleBin, "synthetic-sparkle-bin");
  fs.writeFileSync(pluginBin, "synthetic-plugin-bin");
  if (!missingSkydive) fs.writeFileSync(skydiveBin, skydiveBuf);

  const crEntries = {
    ...(omitFrameworkEntry ? {} : {
      "Frameworks/Codex Framework.framework": {
        cdhash: FRAMEWORK_CDHASH,
        ...(omitFrameworkRequirement ? {} : { requirement: FRAMEWORK_REQ }),
      },
    }),
    "Frameworks/Sparkle.framework": { cdhash: SPARKLE_X86_CDHASH, requirement: SPARKLE_REQ },
    "PlugIns/CodexDockTilePlugin.docktileplugin": { cdhash: PLUGIN_CDHASH, requirement: PLUGIN_REQ },
    "Resources/app.asar": { hash2: sha256Base64(appAsarBuf) },
    "Resources/webview.asar": { hash2: sha256Base64(webviewBuf) },
    "Resources/app.asar.unpacked/native.node": { hash2: sha256Base64(addonBuf) },
    "Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex": { hash2: sha256Base64(cliBuf) },
    "Resources/Skydive.app/Contents/MacOS/Skydive": { hash2: sha256Base64(skydiveBuf) },
  };
  const crXml = buildCodeResourcesXml(crEntries);
  const crPath = path.join(contents, "_CodeSignature", "CodeResources");
  const crBuf = Buffer.from(crXml, "utf8");
  fs.writeFileSync(crPath, crBuf);
  const crHash = sha256Hex(crBuf);

  const machO = universal
    ? buildSyntheticUniversalMachO([crHash, badSecondSlice ? "00".repeat(32) : crHash])
    : buildSyntheticMachOSlice(crHash);
  fs.writeFileSync(executable, machO);

  return { root, appsRoot, app, executable, plist, appAsar, webviewAsar, addon, cliApp, cliBin, framework, frameworkBin, sparkle, sparkleBin, plugin, pluginBin, skydiveBin, crPath };
}

function makeSealedMissingExec(app, { rejectComponent = null, tier1Stderr = null, tier1Pass = false, actualIdentifiers = {}, cdhashOverrides = {} } = {}) {
  const calls = [];
  const defaultIdentifiers = {
    [app]: CODEX_BUNDLE_ID,
    [path.join(app, "Contents", "Frameworks", "Codex Framework.framework")]: "com.openai.codex.framework",
    [path.join(app, "Contents", "Frameworks", "Sparkle.framework")]: "org.sparkle-project.Sparkle",
    [path.join(app, "Contents", "PlugIns", "CodexDockTilePlugin.docktileplugin")]: "com.openai.codex.docktile",
    [path.join(app, "Contents", "Resources", "codex-cli", "CodexCLI.app")]: "codex",
  };
  const identifiers = { ...defaultIdentifiers, ...actualIdentifiers };
  const exec = async (command, args) => {
    calls.push([command, args]);
    if (command.endsWith("plutil")) {
      return { stdout: JSON.stringify({ CFBundleIdentifier: CODEX_BUNDLE_ID, CFBundleExecutable: path.basename(args.at(-1)) === "Info.plist" ? "ChatGPT" : "Codex" }) };
    }
    const target = args.at(-1);
    if (args.includes("--display")) {
      if (target in cdhashOverrides) {
        return { stdout: "", stderr: cdhashOverrides[target] };
      }
      if (target.endsWith("Codex Framework.framework")) {
        return { stdout: "", stderr: `Format=bundle with Mach-O thin (arm64)\nCDHash=${FRAMEWORK_CDHASH}\n` };
      }
      if (target.endsWith("Sparkle.framework")) {
        const arch = args.find(a => a.startsWith("--arch="))?.slice("--arch=".length);
        const hash = arch === "x86_64" ? SPARKLE_X86_CDHASH : SPARKLE_ARM_CDHASH;
        return { stdout: "", stderr: `Format=bundle with Mach-O universal (x86_64 arm64)\nCDHash=${hash}\n` };
      }
      if (target.endsWith("CodexDockTilePlugin.docktileplugin")) {
        return { stdout: "", stderr: `Format=bundle with Mach-O thin (arm64)\nCDHash=${PLUGIN_CDHASH}\n` };
      }
      return { stdout: "", stderr: "" };
    }
    if (target === app && !args.includes("--ignore-resources")) {
      if (tier1Pass) return { stdout: "" };
      const stderr = tier1Stderr ?? `${app}: a sealed resource is missing or invalid\nfile missing: ${app}/Contents/Resources/Skydive.app/Contents/MacOS/Skydive\n`;
      throw Object.assign(new Error(`Command failed: codesign\n${stderr}`), { stderr });
    }
    if (rejectComponent && target === rejectComponent) {
      throw new Error(`component verification failed: ${target}`);
    }
    assert.ok(args.includes("--strict"));
    const req = args[args.indexOf("-R") + 1];
    assert.match(req, new RegExp(CODEX_TEAM_ID));
    const actualId = identifiers[target];
    if (actualId && /identifier\s+"([^"]+)"/.test(req) && !req.includes(`identifier "${actualId}"`)) {
      throw new Error(`designated requirement failed for ${target}: expected ${req}, got ${actualId}`);
    }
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
  assert.equal(parsed.size, 8);
  assert.ok(parsed.get("Resources/app.asar")?.hash2);
  assert.equal(parsed.get("Frameworks/Codex Framework.framework")?.cdhash, FRAMEWORK_CDHASH);
  assert.equal(parsed.get("Frameworks/Codex Framework.framework")?.requirement, FRAMEWORK_REQ);
  assert.equal(parsed.get("Frameworks/Sparkle.framework")?.cdhash, SPARKLE_X86_CDHASH);
});

test("core-sealed verification adopts bundle when only optional nested Resources helper binary is missing", { skip: process.platform === "win32" && "macOS bundle paths" }, async t => {
  const b = createSyntheticBundle(t, { universal: true, missingSkydive: true });
  const { exec, calls } = makeSealedMissingExec(b.app);
  const verified = await verifyMacCodexBundle(b.app, b.executable, { exec });
  assert.equal(verified.verification, "core_sealed");
  assert.deepEqual(verified.ignoredMissingResources, ["Resources/Skydive.app/Contents/MacOS/Skydive"]);
  assert.ok(verified.sealFingerprint);
  // Confirm every nested core component was verified with --all-architectures --deep --strict
  // against the exact parent-seal requirement (never a broad team-only wildcard).
  const nestedVerifyCalls = calls.filter(([, args]) => args.includes("--verify") && !args.includes("--ignore-resources") && args.at(-1) !== b.app);
  const byTarget = new Map(nestedVerifyCalls.map(([, args]) => [args.at(-1), args]));
  for (const [target, expectedReq] of [
    [b.framework, `=${FRAMEWORK_REQ}`],
    [b.sparkle, `=${SPARKLE_REQ}`],
    [b.plugin, `=${PLUGIN_REQ}`],
    [b.cliApp, CODEX_CLI_DESIGNATED_REQUIREMENT],
  ]) {
    const args = byTarget.get(target);
    assert.ok(args, `expected ${target} to be verified`);
    assert.ok(args.includes("--all-architectures"));
    assert.ok(args.includes("--deep"));
    assert.ok(args.includes("--strict"));
    assert.equal(args[args.indexOf("-R") + 1], expectedReq);
  }
  // Confirm universal Sparkle.framework slice CDHash lookup matched the x86_64 slice.
  assert.ok(calls.some(([, args]) => args.includes("--display") && args.includes("--arch=x86_64") && args.at(-1) === b.sparkle));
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
  // 9. Nested framework signed with a different bundle ID even under the SAME OpenAI Team ID -> rejected
  {
    const b = createSyntheticBundle(t);
    const { exec } = makeSealedMissingExec(b.app, {
      actualIdentifiers: { [b.framework]: "com.openai.other.app" },
    });
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /designated requirement failed/);
  }
  // 10. Nested framework passes requirement check but has mismatched CDHash -> rejected
  {
    const b = createSyntheticBundle(t);
    const { exec } = makeSealedMissingExec(b.app, {
      cdhashOverrides: { [b.framework]: `Format=bundle with Mach-O thin (arm64)\nCDHash=${"ff".repeat(20)}\n` },
    });
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /CDHash mismatch: Frameworks\/Codex Framework\.framework/);
  }
  // 11. Unsealed rogue framework dropped in Contents/Frameworks/ -> rejected
  {
    const b = createSyntheticBundle(t);
    fs.mkdirSync(path.join(b.app, "Contents", "Frameworks", "Rogue.framework"), { recursive: true });
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /Unsealed nested component in Codex bundle: Frameworks\/Rogue\.framework/);
  }
  // 12. Required nested framework declared in CodeResources missing on disk -> rejected
  {
    const b = createSyntheticBundle(t);
    fs.rmSync(b.framework, { recursive: true, force: true });
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /Required sealed Codex resource is missing: Frameworks\/Codex Framework\.framework/);
  }
  // 13. Nested entry in CodeResources lacking parent signing requirement -> rejected
  {
    const b = createSyntheticBundle(t, { omitFrameworkRequirement: true });
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /missing parent signing requirement: Frameworks\/Codex Framework\.framework/);
  }
  // 14. Unsealed rogue file injected inside file-sealed CodexCLI.app -> rejected
  {
    const b = createSyntheticBundle(t);
    fs.writeFileSync(path.join(b.cliApp, "Contents", "MacOS", "extra-helper"), "rogue");
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /Unsealed file in core Codex directory: Resources\/codex-cli\/CodexCLI\.app\/Contents\/MacOS\/extra-helper/);
  }
  // 15. Unsealed rogue file dropped in Contents/MacOS -> rejected
  {
    const b = createSyntheticBundle(t);
    fs.writeFileSync(path.join(b.app, "Contents", "MacOS", "extra-bin"), "rogue");
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /Unsealed file in core Codex directory: MacOS\/extra-bin/);
  }
  // 16. Symlinked Contents/Frameworks directory -> rejected
  {
    const b = createSyntheticBundle(t);
    const realFrameworks = path.join(b.root, "relocated-frameworks");
    fs.renameSync(path.join(b.app, "Contents", "Frameworks"), realFrameworks);
    fs.symlinkSync(realFrameworks, path.join(b.app, "Contents", "Frameworks"));
    const { exec } = makeSealedMissingExec(b.app);
    await assert.rejects(verifyMacCodexBundle(b.app, b.executable, { exec }), /not a regular directory: Frameworks/);
  }
});

test("package changes between verification and reuse invalidate cached identity and reject tampered bundles", { skip: process.platform === "win32" && "macOS bundle paths" }, async t => {
  for (const tier1Pass of [false, true]) {
    const b = createSyntheticBundle(t, { missingSkydive: !tier1Pass });
    let failOnSecondVerify = false;
    const base = makeSealedMissingExec(b.app, { tier1Pass });
    let codesignVerifyCalls = 0;
    const exec = async (command, args) => {
      if (command.endsWith("codesign") && args.includes("--verify") && args.at(-1) === b.app && !args.includes("--ignore-resources")) {
        codesignVerifyCalls++;
        if (failOnSecondVerify) throw new Error("package modified after verification");
      }
      return base.exec(command, args);
    };

    const first = await installedPredictionApp({ platform: "darwin", home: b.root, applicationsRoot: b.appsRoot, exec });
    assert.equal(first.verification, tier1Pass ? "full" : "core_sealed");
    assert.equal(predictionAppMatches(first), true);
    assert.equal(codesignVerifyCalls, 1);

    // Unchanged bundle reuses cache cleanly without re-running codesign.
    const second = await installedPredictionApp({ platform: "darwin", home: b.root, applicationsRoot: b.appsRoot, exec });
    assert.deepEqual(second, first);
    assert.equal(codesignVerifyCalls, 1);

    // Mutate a nested framework binary on disk while leaving Info.plist and main executable untouched!
    fs.writeFileSync(b.frameworkBin, "mutated-nested-framework-binary-payload");
    assert.equal(predictionAppMatches(first), false, "nested framework change must invalidate saved app identity");

    // Subsequent discovery must NOT reuse the stale cache entry; it must re-verify and reject.
    failOnSecondVerify = true;
    await assert.rejects(
      installedPredictionApp({ platform: "darwin", home: b.root, applicationsRoot: b.appsRoot, exec }),
      /package modified after verification/,
    );
    assert.equal(codesignVerifyCalls, 2);
  }

  // Adding a rogue framework between verification and reuse invalidates both predictionAppMatches and cache.
  {
    const b = createSyntheticBundle(t, { missingSkydive: true });
    const { exec } = makeSealedMissingExec(b.app);
    const verified = await installedPredictionApp({ platform: "darwin", home: b.root, applicationsRoot: b.appsRoot, exec });
    assert.equal(predictionAppMatches(verified), true);
    fs.mkdirSync(path.join(b.app, "Contents", "Frameworks", "Injected.framework"), { recursive: true });
    assert.equal(predictionAppMatches(verified), false);
    await assert.rejects(
      installedPredictionApp({ platform: "darwin", home: b.root, applicationsRoot: b.appsRoot, exec }),
      /Unsealed nested component in Codex bundle: Frameworks\/Injected\.framework/,
    );
  }
});

test("prepareImageHostLaunch never bypasses parent bundle verification when CodexCLI.app is intact", { skip: process.platform === "win32" && "macOS bundle paths" }, async t => {
  const b = createSyntheticBundle(t, { missingSkydive: true });
  // Tamper with parent app.asar while keeping CodexCLI.app untouched.
  fs.writeFileSync(b.appAsar, "tampered-parent-asar");
  const { exec } = makeSealedMissingExec(b.app);
  await assert.rejects(
    prepareImageHostLaunch({
      env: {},
      home: b.root,
      platform: "darwin",
      persistent: true,
      discoverApp: opts => installedPredictionApp({ ...opts, applicationsRoot: b.appsRoot, exec }),
      exec: async () => ({ stdout: "codex-cli 0.166.0" }),
    }),
    /digest mismatch: Resources\/app\.asar/,
  );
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

function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(err => err ? reject(err) : resolve(port));
    });
  });
}

test("legacy macOS identity_version 2 records re-verify once on upgrade and preserve port and trust", { skip: process.platform === "win32" && "macOS bundle paths and certificate permissions" }, async t => {
  const b = createSyntheticBundle(t, { missingSkydive: true });
  const env = { CODEX_ELECTRON_USER_DATA_PATH: path.join(b.root, "app-profile") };
  const opts = { home: b.root, env, platform: "darwin" };
  const paths = predictionPaths(opts);
  const credentialsDirectory = path.join(paths.directory, "credentials-legacy");
  const cert = createPredictionCertificate(credentialsDirectory, opts);
  await updatePredictionTrust(paths.store, cert);
  const trustBefore = fs.readFileSync(paths.store);
  const execStat = fs.statSync(b.executable);
  const plistPath = path.join(b.app, "Contents", "Info.plist");
  const plistStat = fs.statSync(plistPath);
  const legacyApp = {
    app: b.app,
    identity_version: 2,
    executable: b.executable,
    size: execStat.size,
    mtimeMs: execStat.mtimeMs,
    metadata: plistPath,
    metadataSize: plistStat.size,
    metadataMtimeMs: plistStat.mtimeMs,
  };
  assert.equal(predictionAppMatches(legacyApp), false, "legacy macOS v2 record without sealFingerprint must not skip verification");

  // Seed legacy settings.json with an existing saved port and trust configuration.
  const savedPort = await allocateFreePort();
  writePredictionSettings({
    version: 1,
    enabled: true,
    app: legacyApp,
    store: paths.store,
    certificateHash: cert.hash,
    credentialsDirectory,
    bridgePort: savedPort,
  }, opts);

  const firstRun = { ...opts, applicationsRoot: b.appsRoot };
  const { exec: baseExec } = makeSealedMissingExec(b.app);
  let verifyCount = 0;
  const countingExec = async (command, args, execOpts) => {
    if (command.endsWith("pgrep")) assert.fail("read-only upgrade re-verification must not require Codex to be closed");
    if (command.endsWith("codesign") && args.includes("--verify") && args.at(-1) === b.app && !args.includes("--ignore-resources")) {
      verifyCount++;
    }
    return baseExec(command, args, execOpts);
  };
  const syncEnvExec = (command) => {
    if (command.endsWith("scutil")) return "<dictionary> {}";
    assert.fail(`unexpected sync command during upgrade: ${command}`);
  };

  const upgradedBridge = await startNativePrediction({
    ...firstRun,
    exec: syncEnvExec,
    resolveApp: appOpts => installedPredictionApp({ ...appOpts, exec: countingExec }),
    warning() {},
  });
  t.after(() => upgradedBridge.close());
  assert.equal(verifyCount, 1, "legacy macOS identity triggers exactly one read-only re-verification");
  assert.equal(upgradedBridge.appCurrent(), true);
  assert.equal(Number(new URL(upgradedBridge.pacUrl).port), savedPort, "existing bridgePort must be preserved");
  const savedAfter = readPredictionSettings(opts);
  assert.equal(savedAfter.bridgePort, savedPort);
  assert.equal(savedAfter.store, paths.store);
  assert.equal(savedAfter.certificateHash, cert.hash);
  assert.equal(savedAfter.app.verification, "core_sealed");
  assert.equal(savedAfter.app.bundleId, CODEX_BUNDLE_ID);
  assert.equal(savedAfter.app.codeResources, b.crPath);
  assert.match(savedAfter.app.sealFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(predictionAppMatches(savedAfter.app), true);
  assert.deepEqual(fs.readFileSync(paths.store), trustBefore, "existing trust database must be preserved");

  // Re-checking an already-upgraded identity does not re-verify.
  const unchangedRefresh = await upgradedBridge.refreshApp();
  assert.equal(unchangedRefresh.changed, false);
  assert.equal(verifyCount, 1);

  // If recheckPredictionApp encounters a legacy v2 record (no sealFingerprint), it re-verifies and upgrades it too.
  writePredictionSettings({
    version: 1,
    enabled: true,
    app: legacyApp,
    store: paths.store,
    certificateHash: cert.hash,
    credentialsDirectory,
    bridgePort: savedPort,
  }, opts);
  const upgradedViaRecheck = await upgradedBridge.refreshApp();
  assert.equal(upgradedViaRecheck.changed, true);
  assert.equal(readPredictionSettings(opts).app.sealFingerprint, savedAfter.app.sealFingerprint);
  await upgradedBridge.close();

  // Subsequent startup reuses the upgraded identity without re-running bundle verification.
  const secondBridge = await startNativePrediction({
    ...firstRun,
    exec: syncEnvExec,
    resolveApp: () => assert.fail("upgraded macOS identity must not re-verify when unchanged"),
    warning() {},
  });
  t.after(() => secondBridge.close());
  assert.equal(Number(new URL(secondBridge.pacUrl).port), savedPort);
  await secondBridge.close();
});

test("failed legacy macOS upgrade re-verification preserves settings and keeps WebUI ordinary launch working", { skip: process.platform === "win32" && "macOS bundle paths and certificate permissions" }, async t => {
  const b = createSyntheticBundle(t, { missingSkydive: true });
  const env = { CODEX_ELECTRON_USER_DATA_PATH: path.join(b.root, "app-profile") };
  const opts = { home: b.root, env, platform: "darwin" };
  const paths = predictionPaths(opts);
  const credentialsDirectory = path.join(paths.directory, "credentials-legacy");
  const cert = createPredictionCertificate(credentialsDirectory, opts);
  await updatePredictionTrust(paths.store, cert);
  writeServicePreference("prediction_enabled", true, opts);
  writeServicePreference("image_enabled", true, opts);
  const trustBefore = fs.readFileSync(paths.store);
  const execStat = fs.statSync(b.executable);
  const plistPath = path.join(b.app, "Contents", "Info.plist");
  const plistStat = fs.statSync(plistPath);
  const legacyApp = {
    app: b.app,
    identity_version: 2,
    executable: b.executable,
    size: execStat.size,
    mtimeMs: execStat.mtimeMs,
    metadata: plistPath,
    metadataSize: plistStat.size,
    metadataMtimeMs: plistStat.mtimeMs,
  };
  writePredictionSettings({
    version: 1,
    enabled: true,
    app: legacyApp,
    store: paths.store,
    certificateHash: cert.hash,
    credentialsDirectory,
    bridgePort: 45123,
  }, opts);
  const settingsBefore = fs.readFileSync(paths.settings);

  // Nested framework CDHash mismatch simulates a tampered/untrusted bundle on upgrade.
  const { exec: failingBundleExec } = makeSealedMissingExec(b.app, {
    cdhashOverrides: {
      [b.framework]: `Format=bundle with Mach-O thin (arm64)\nCDHash=${"ff".repeat(20)}\n`,
    },
  });
  const syncEnvExec = (command) => {
    if (command.endsWith("scutil")) return "<dictionary> {}";
    assert.fail(`unexpected sync command: ${command}`);
  };
  await assert.rejects(
    startNativePrediction({
      ...opts,
      applicationsRoot: b.appsRoot,
      exec: syncEnvExec,
      resolveApp: appOpts => installedPredictionApp({ ...appOpts, exec: failingBundleExec }),
      warning() {},
    }),
    /CDHash mismatch.*Codex Framework\.framework/,
  );
  assert.deepEqual(fs.readFileSync(paths.settings), settingsBefore, "failed re-verification must not overwrite legacy settings");
  assert.deepEqual(fs.readFileSync(paths.store), trustBefore, "failed re-verification must preserve trust store");

  // WebUI ordinary launch still opens Codex via bundle ID fallback with pending flags.
  const integration = createClientIntegration({
    port: 2026,
    host: "127.0.0.1",
    home: b.root,
    env,
    platform: "darwin",
    startPrediction: async startOpts => startNativePrediction({
      ...opts,
      ...startOpts,
      applicationsRoot: b.appsRoot,
      exec: syncEnvExec,
      resolveApp: appOpts => installedPredictionApp({ ...appOpts, exec: failingBundleExec }),
      warning() {},
    }),
  });
  t.after(() => integration.close());

  const spawnCalls = [];
  const controller = createApplicationControl({
    platform: "darwin",
    home: b.root,
    env,
    inspect: async () => { throw new Error("process inventory unavailable"); },
    configuration: () => ({ state: "configured", revision: "v1" }),
    openCodexApp: () => controlCodexLaunch("open", {
      home: b.root,
      env,
      platform: "darwin",
      intent: "app",
      configureClient: false,
      integration,
      readSummary: () => ({ enabled: true, configured: true, selected_available: true }),
      prepare: async () => { throw new Error("parent bundle verification failed"); },
      launch: launchOpts => openCodex({
        ...launchOpts,
        log() {},
        spawnImpl(command, args) {
          spawnCalls.push([command, args]);
          const child = new EventEmitter();
          queueMicrotask(() => child.emit("exit", 0));
          return child;
        },
      }),
    }),
  });

  const webResult = await controller.action({ id: "codex", operation: "open" });
  assert.equal(webResult.status, "opened");
  assert.equal(webResult.prediction_pending, true);
  assert.equal(webResult.image_pending, true);
  assert.deepEqual(spawnCalls, [["/usr/bin/open", ["-b", CODEX_BUNDLE_ID]]]);
  assert.deepEqual(fs.readFileSync(paths.settings), settingsBefore, "WebUI fallback must leave legacy settings untouched");
});

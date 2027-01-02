import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

export const CODEX_BUNDLE_ID = "com.openai.codex";
export const CODEX_TEAM_ID = "2DC432GLL2";
export const CODEX_DESIGNATED_REQUIREMENT = `=identifier "${CODEX_BUNDLE_ID}" and anchor apple generic and certificate leaf[subject.OU] = "${CODEX_TEAM_ID}"`;
export const OPENAI_TEAM_REQUIREMENT = `=anchor apple generic and certificate leaf[subject.OU] = "${CODEX_TEAM_ID}"`;
export const CODEX_DEFAULT_EXECUTABLES = Object.freeze(["ChatGPT", "Codex"]);

const MAX_MACH_COMMANDS_BYTES = 4 * 1024 * 1024;
const MAX_CODE_SIGNATURE_BYTES = 4 * 1024 * 1024;
const MAX_CODE_RESOURCES_BYTES = 32 * 1024 * 1024;
const LC_CODE_SIGNATURE = 0x1d;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
const CS_HASHTYPE_SHA256 = 2;
const CS_SHA256_LEN = 32;
const CSSLOT_RESOURCEDIR = 3;

const LAUNCH_SERVICES_SCRIPT = `ObjC.import("AppKit");
var u = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier($("${CODEX_BUNDLE_ID}"));
u && !u.isNil() ? ObjC.unwrap(u.path) : "";`;

export function isSafeBundleExecutableName(name) {
  return typeof name === "string"
    && name.length > 0
    && name.length <= 128
    && !/[\\/\0\r\n]/.test(name)
    && name !== "."
    && name !== "..";
}

export function defaultCodexAppCandidates({ home = os.homedir(), applicationsRoot = "/Applications" } = {}) {
  const joinRoot = root => typeof root === "string" && root.startsWith("/") ? path.posix.join : path.join;
  const joinAppRoot = joinRoot(applicationsRoot);
  const joinHome = joinRoot(home);
  return [
    joinAppRoot(applicationsRoot, "Codex.app"),
    joinAppRoot(applicationsRoot, "ChatGPT.app"),
    joinHome(home, "Applications", "Codex.app"),
    joinHome(home, "Applications", "ChatGPT.app"),
  ];
}

function isWithinPosixDirectory(root, target) {
  if (typeof root !== "string" || !root.startsWith("/")) return false;
  const rel = path.posix.relative(path.posix.resolve(root), path.posix.resolve(target));
  return Boolean(rel) && !rel.startsWith("..") && !path.posix.isAbsolute(rel);
}

export function isTrustedCodexAppLocation(app, { home = os.homedir(), applicationsRoot = "/Applications" } = {}) {
  if (typeof app !== "string" || !app.startsWith("/") || /[\0\r\n]/.test(app) || !app.endsWith(".app")) return false;
  const normalized = path.posix.normalize(app);
  if (normalized !== app) return false;
  return isWithinPosixDirectory(applicationsRoot, app)
    || (typeof home === "string" && home.startsWith("/") && isWithinPosixDirectory(path.posix.join(home, "Applications"), app));
}

// Known standard bundle paths are accepted without disk I/O (preserving unit
// tests and mocked paths). Any other .app inside /Applications or ~/Applications
// is accepted only when its on-disk Info.plist declares com.openai.codex.
export function isAllowedCodexAppPath(app, { home = os.homedir(), applicationsRoot = "/Applications", verified = false } = {}) {
  if (!isTrustedCodexAppLocation(app, { home, applicationsRoot })) return false;
  if (defaultCodexAppCandidates({ home, applicationsRoot }).includes(app)) return true;
  if (verified) return true;
  try {
    const plist = path.join(app, "Contents", "Info.plist");
    const stat = fs.lstatSync(plist);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const raw = fs.readFileSync(plist);
    return raw.includes(Buffer.from(CODEX_BUNDLE_ID, "utf8"));
  } catch {
    return false;
  }
}

export function codexAppExecutablePaths(app, executable = null) {
  const candidates = CODEX_DEFAULT_EXECUTABLES.map(name => `${app}/Contents/MacOS/${name}`);
  if (typeof executable === "string" && executable.startsWith(`${app}/Contents/MacOS/`)) {
    const base = executable.slice(`${app}/Contents/MacOS/`.length);
    if (isSafeBundleExecutableName(base) && !candidates.includes(executable)) candidates.unshift(executable);
  }
  return candidates;
}

export async function lookupLaunchServicesCodexApp({ exec = execute, home = os.homedir(), applicationsRoot = "/Applications" } = {}) {
  try {
    const result = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", LAUNCH_SERVICES_SCRIPT],
      { encoding: "utf8", timeout: 2500, maxBuffer: 8192 });
    const found = String(result?.stdout ?? result).trim();
    if (!found || !isTrustedCodexAppLocation(found, { home, applicationsRoot })) return null;
    return found;
  } catch {
    return null;
  }
}

export function isSealedResourceVerificationError(error) {
  const text = `${error?.stderr || ""}\n${error?.message || ""}`;
  return /a sealed resource is missing or invalid/i.test(text);
}

async function readRange(handle, offset, length) {
  const buffer = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total !== length) throw new Error("Unexpected end of Mach-O binary during signature inspection");
  return buffer;
}

async function extractSliceResourceDirHash(handle, sliceOffset, fileSize) {
  if (sliceOffset < 0 || sliceOffset + 32 > fileSize) throw new Error("Invalid Mach-O slice offset");
  const header = await readRange(handle, sliceOffset, 32);
  const magic = header.readUInt32BE(0);
  let le, headerSize;
  if (magic === 0xcffaedfe) { le = true; headerSize = 32; }
  else if (magic === 0xfeedfacf) { le = false; headerSize = 32; }
  else if (magic === 0xcefaedfe) { le = true; headerSize = 28; }
  else if (magic === 0xfeedface) { le = false; headerSize = 28; }
  else throw new Error("Unsupported Mach-O header magic");

  const u32 = (buf, pos) => le ? buf.readUInt32LE(pos) : buf.readUInt32BE(pos);
  const ncmds = u32(header, 16);
  const sizeofcmds = u32(header, 20);
  if (sizeofcmds === 0 || sizeofcmds > MAX_MACH_COMMANDS_BYTES || sliceOffset + headerSize + sizeofcmds > fileSize) {
    throw new Error("Invalid Mach-O load commands table");
  }

  const cmds = await readRange(handle, sliceOffset + headerSize, sizeofcmds);
  let pos = 0, sigOffset = null, sigSize = null;
  for (let i = 0; i < ncmds && pos + 8 <= cmds.length; i++) {
    const cmd = u32(cmds, pos);
    const cmdsize = u32(cmds, pos + 4);
    if (cmdsize < 8 || pos + cmdsize > cmds.length) throw new Error("Malformed Mach-O load command");
    if (cmd === LC_CODE_SIGNATURE && cmdsize >= 16) {
      sigOffset = u32(cmds, pos + 8);
      sigSize = u32(cmds, pos + 12);
      break;
    }
    pos += cmdsize;
  }
  if (sigOffset === null || sigSize === null || sigSize < 12 || sigSize > MAX_CODE_SIGNATURE_BYTES || sliceOffset + sigOffset + sigSize > fileSize) {
    throw new Error("Mach-O binary has no valid LC_CODE_SIGNATURE blob");
  }

  const sb = await readRange(handle, sliceOffset + sigOffset, sigSize);
  if (sb.readUInt32BE(0) !== CSMAGIC_EMBEDDED_SIGNATURE) throw new Error("Invalid Mach-O embedded signature magic");
  const count = sb.readUInt32BE(8);
  if (12 + count * 8 > sb.length) throw new Error("Malformed Mach-O SuperBlob index");

  const digests = [];
  for (let i = 0; i < count; i++) {
    const blobOff = sb.readUInt32BE(12 + i * 8 + 4);
    if (blobOff + 44 > sb.length) continue;
    if (sb.readUInt32BE(blobOff) !== CSMAGIC_CODEDIRECTORY) continue;
    const blobLen = sb.readUInt32BE(blobOff + 4);
    if (blobLen < 44 || blobOff + blobLen > sb.length) continue;
    const hashOffset = sb.readUInt32BE(blobOff + 16);
    const nSpecialSlots = sb.readUInt32BE(blobOff + 24);
    const hashSize = sb.readUInt8(blobOff + 36);
    const hashType = sb.readUInt8(blobOff + 37);
    if (hashType !== CS_HASHTYPE_SHA256 || hashSize !== CS_SHA256_LEN || nSpecialSlots < CSSLOT_RESOURCEDIR) continue;
    const slotPos = blobOff + hashOffset - CSSLOT_RESOURCEDIR * hashSize;
    if (slotPos < blobOff + 44 || slotPos + hashSize > blobOff + blobLen) continue;
    digests.push(sb.subarray(slotPos, slotPos + hashSize).toString("hex"));
  }
  if (!digests.length) throw new Error("Mach-O CodeDirectory has no SHA-256 CodeResources slot");
  return digests;
}

export async function extractMachOResourceDirHashes(executablePath) {
  const handle = await fsp.open(executablePath, "r");
  try {
    const { size: fileSize } = await handle.stat();
    if (fileSize < 32) throw new Error("Executable is too small to be a Mach-O binary");
    const prefix = await readRange(handle, 0, 8);
    const topMagic = prefix.readUInt32BE(0);
    const sliceOffsets = [];
    if (topMagic === 0xcafebabe) {
      const nfat = prefix.readUInt32BE(4);
      if (nfat < 1 || nfat > 16 || 8 + nfat * 20 > fileSize) throw new Error("Invalid universal Mach-O header");
      const table = await readRange(handle, 8, nfat * 20);
      for (let i = 0; i < nfat; i++) sliceOffsets.push(table.readUInt32BE(i * 20 + 8));
    } else if (topMagic === 0xcafebabf) {
      const nfat = prefix.readUInt32BE(4);
      if (nfat < 1 || nfat > 16 || 8 + nfat * 32 > fileSize) throw new Error("Invalid 64-bit universal Mach-O header");
      const table = await readRange(handle, 8, nfat * 32);
      for (let i = 0; i < nfat; i++) {
        const off = Number(table.readBigUInt64BE(i * 32 + 8));
        if (!Number.isSafeInteger(off)) throw new Error("Unsupported 64-bit Mach-O slice offset");
        sliceOffsets.push(off);
      }
    } else {
      sliceOffsets.push(0);
    }
    const slices = [];
    for (const offset of sliceOffsets) slices.push(await extractSliceResourceDirHash(handle, offset, fileSize));
    return slices;
  } finally {
    await handle.close();
  }
}

function unescapeXml(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function extractBalancedDictBody(xml, openTagEnd) {
  const token = /<\/?dict\s*>/g;
  token.lastIndex = openTagEnd;
  let depth = 1, match;
  while ((match = token.exec(xml)) !== null) {
    if (match[0].startsWith("</")) {
      depth--;
      if (depth === 0) return xml.slice(openTagEnd, match.index);
    } else {
      depth++;
    }
  }
  throw new Error("Unterminated files2 dictionary in CodeResources");
}

export function parseCodeResourcesFiles2(xml) {
  const keyMarker = "<key>files2</key>";
  const keyPos = xml.indexOf(keyMarker);
  if (keyPos < 0) throw new Error("CodeResources is missing files2 section");
  const openPos = xml.indexOf("<dict>", keyPos + keyMarker.length);
  if (openPos < 0) throw new Error("CodeResources files2 section is malformed");
  const body = extractBalancedDictBody(xml, openPos + "<dict>".length);

  const entries = new Map();
  const entryRe = /<key>([^<]+)<\/key>\s*(?:<data>([^<]+)<\/data>|<dict>([\s\S]*?)<\/dict>)/g;
  let match;
  while ((match = entryRe.exec(body)) !== null) {
    const rel = unescapeXml(match[1]);
    if (!rel || rel.startsWith("/") || rel.includes("\0") || rel.split("/").includes("..")) {
      throw new Error(`Unsafe sealed resource path: ${rel}`);
    }
    if (match[2]) {
      entries.set(rel, { hash1: match[2].replace(/\s+/g, ""), hash2: null, symlink: null, optional: false });
    } else {
      const inner = match[3];
      const h2 = /<key>hash2<\/key>\s*<data>([^<]+)<\/data>/.exec(inner);
      const sym = /<key>symlink<\/key>\s*<string>([^<]*)<\/string>/.exec(inner);
      const opt = /<key>optional<\/key>\s*<true\s*\/>/.test(inner);
      entries.set(rel, {
        hash2: h2 ? h2[1].replace(/\s+/g, "") : null,
        symlink: sym ? unescapeXml(sym[1]) : null,
        optional: opt,
      });
    }
  }
  if (!entries.size) throw new Error("CodeResources files2 section is empty");
  return entries;
}

function isAllowedMissingOptionalBundleResource(rel) {
  // Only nested optional helper apps directly under Contents/Resources/<Name>.app/
  // (e.g., Skydive.app, Hyperdrive.app) may tolerate missing binaries.
  // Core runtime paths (codex-cli/, app.asar*, webview.asar, Frameworks/, PlugIns/)
  // are never matched here and always fail closed.
  return /^Resources\/[^/]+\.app\/.+/.test(rel);
}

function isCoreSealedResource(rel) {
  return rel === "Resources/app.asar"
    || rel === "Resources/webview.asar"
    || rel.startsWith("Resources/app.asar.unpacked/")
    || rel.startsWith("Resources/codex-cli/");
}

async function sha256Base64Stream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("base64")));
  });
}

async function assertNoUnsealedFilesInDirectory(rootDir, relPrefix, entries, skipSubdir = null) {
  let items;
  try { items = await fsp.readdir(rootDir, { withFileTypes: true }); }
  catch (error) { if (error?.code === "ENOENT") return; throw error; }
  for (const item of items) {
    const rel = `${relPrefix}/${item.name}`;
    if (skipSubdir && rel === skipSubdir) continue;
    const full = path.join(rootDir, item.name);
    if (item.isDirectory()) {
      await assertNoUnsealedFilesInDirectory(full, rel, entries, skipSubdir);
    } else if (!entries.has(rel)) {
      throw new Error(`Unsealed file in core Codex directory: ${rel}`);
    }
  }
}

function assertTier1FailureAllowsCoreFallback(error, app) {
  const text = `${error?.stderr || ""}\n${error?.message || ""}`;
  if (/(?:^|\n)\s*file (?:modified|added):/i.test(text)) {
    throw error;
  }
  const prefixes = [...new Set([app, (() => { try { return fs.realpathSync(app); } catch { return app; } })()])]
    .map(base => `${base}/Contents/`);
  const missingRe = /(?:^|\n)\s*file missing:\s*(.+)/gi;
  let match;
  while ((match = missingRe.exec(text)) !== null) {
    const reported = match[1].trim();
    const matchedPrefix = prefixes.find(prefix => reported.startsWith(prefix));
    if (!matchedPrefix || !isAllowedMissingOptionalBundleResource(reported.slice(matchedPrefix.length))) {
      throw error;
    }
  }
}

export async function verifyMacCodexBundle(app, executable, { exec = execute } = {}) {
  const codesignOpts = { encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 };
  try {
    await exec("/usr/bin/codesign", ["--verify", "--strict", "-R", CODEX_DESIGNATED_REQUIREMENT, app], codesignOpts);
    return { verification: "full", ignoredMissingResources: [] };
  } catch (tier1Error) {
    if (!isSealedResourceVerificationError(tier1Error)) throw tier1Error;
    assertTier1FailureAllowsCoreFallback(tier1Error, app);

    // Tier 2 (Fail-Closed Core-Sealed Verification):
    // 1. Verify main Mach-O pages, Info.plist, Entitlements, Team OU & Apple Root CA.
    await exec("/usr/bin/codesign", ["--verify", "--strict", "--ignore-resources", "-R", CODEX_DESIGNATED_REQUIREMENT, app], codesignOpts);

    // 2. Anchor Contents/_CodeSignature/CodeResources to the signed Mach-O CodeDirectory Slot -3.
    const codeResourcesPath = path.join(app, "Contents", "_CodeSignature", "CodeResources");
    const crStat = await fsp.lstat(codeResourcesPath);
    if (!crStat.isFile() || crStat.isSymbolicLink() || crStat.size <= 0 || crStat.size > MAX_CODE_RESOURCES_BYTES) {
      throw new Error("Codex CodeResources manifest is unreadable or invalid");
    }
    const [sliceDigests, codeResourcesBuf] = await Promise.all([
      extractMachOResourceDirHashes(executable),
      fsp.readFile(codeResourcesPath),
    ]);
    const actualCodeResourcesHash = createHash("sha256").update(codeResourcesBuf).digest("hex");
    if (!sliceDigests.length || !sliceDigests.every(digests => digests.includes(actualCodeResourcesHash))) {
      throw new Error("Codex CodeResources digest does not match signed Mach-O CodeDirectory");
    }

    // 3. Parse and enforce all sealed core files & strict optional-only missing boundaries.
    const entries = parseCodeResourcesFiles2(codeResourcesBuf.toString("utf8"));
    const ignoredMissingResources = [];
    for (const [rel, entry] of entries) {
      const full = path.join(app, "Contents", rel);
      let stat;
      try { stat = await fsp.lstat(full); }
      catch (error) {
        if (error?.code !== "ENOENT") throw error;
        if (entry.optional) continue;
        if (!isAllowedMissingOptionalBundleResource(rel)) {
          throw new Error(`Required sealed Codex resource is missing: ${rel}`);
        }
        ignoredMissingResources.push(rel);
        continue;
      }
      if (!isCoreSealedResource(rel)) continue;
      if (entry.symlink !== null) {
        if (!stat.isSymbolicLink() || await fsp.readlink(full) !== entry.symlink) {
          throw new Error(`Sealed Codex symlink mismatch: ${rel}`);
        }
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Sealed Codex resource is not a regular file: ${rel}`);
      }
      if (!entry.hash2) {
        throw new Error(`Sealed Codex resource is missing SHA-256 digest: ${rel}`);
      }
      const actualHash = await sha256Base64Stream(full);
      if (actualHash !== entry.hash2) {
        throw new Error(`Sealed Codex core resource digest mismatch: ${rel}`);
      }
    }
    if (!ignoredMissingResources.length) {
      // Tier 1 failed on sealed resources, yet no allowed missing optional helper
      // was found -> refuse to adopt an unexplained sealed-resource failure.
      throw tier1Error;
    }

    // 4. Reject rogue unsealed files inside core runtime directories.
    await assertNoUnsealedFilesInDirectory(path.join(app, "Contents", "Resources", "app.asar.unpacked"), "Resources/app.asar.unpacked", entries);
    await assertNoUnsealedFilesInDirectory(path.join(app, "Contents", "Resources", "codex-cli"), "Resources/codex-cli", entries, "Resources/codex-cli/CodexCLI.app");

    // 5. Individually verify every nested Framework, PlugIn, and bundled CodexCLI.app.
    const nestedTargets = [];
    for (const subdir of ["Frameworks", "PlugIns"]) {
      const dir = path.join(app, "Contents", subdir);
      let items = [];
      try { items = await fsp.readdir(dir, { withFileTypes: true }); }
      catch (error) { if (error?.code !== "ENOENT") throw error; }
      for (const item of items) {
        if (item.name.startsWith(".")) continue;
        nestedTargets.push(path.join(dir, item.name));
      }
    }
    const cliApp = path.join(app, "Contents", "Resources", "codex-cli", "CodexCLI.app");
    try {
      await fsp.access(cliApp);
      nestedTargets.push(cliApp);
    } catch { /* Older or alternate builds without CodexCLI.app do not require it here. */ }

    await Promise.all(nestedTargets.map(target =>
      exec("/usr/bin/codesign", ["--verify", "--strict", "-R", OPENAI_TEAM_REQUIREMENT, target], codesignOpts)));

    // 6. TOCTOU check on CodeResources manifest.
    const crStatAfter = await fsp.lstat(codeResourcesPath);
    if (crStatAfter.size !== crStat.size || crStatAfter.mtimeMs !== crStat.mtimeMs) {
      throw new Error("Codex App CodeResources changed during identity verification");
    }

    return {
      verification: "core_sealed",
      ignoredMissingResources,
      codeResources: codeResourcesPath,
      codeResourcesSize: crStat.size,
      codeResourcesMtimeMs: crStat.mtimeMs,
    };
  }
}

export async function verifyMacCodexCliBundle(cliApp, { exec = execute } = {}) {
  await exec("/usr/bin/codesign", ["--verify", "--strict", "-R", OPENAI_TEAM_REQUIREMENT, cliApp],
    { encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 });
}

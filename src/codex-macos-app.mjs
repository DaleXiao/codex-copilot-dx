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
export const CODEX_CLI_DESIGNATED_REQUIREMENT = `=(identifier "codex" or identifier "com.openai.codex.cli") and anchor apple generic and certificate leaf[subject.OU] = "${CODEX_TEAM_ID}"`;
export const CODEX_DEFAULT_EXECUTABLES = Object.freeze(["ChatGPT", "Codex"]);
const NESTED_CODE_DIRS = Object.freeze(["Frameworks", "PlugIns", "Helpers", "XPCServices", "SharedFrameworks"]);
const SEAL_FINGERPRINT_ROOTS = Object.freeze([
  "_CodeSignature/CodeResources",
  "MacOS",
  "Frameworks",
  "PlugIns",
  "Helpers",
  "XPCServices",
  "SharedFrameworks",
  "Library",
  "Resources/app.asar",
  "Resources/webview.asar",
  "Resources/app.asar.unpacked",
  "Resources/codex-cli",
]);
const MAX_SEAL_FINGERPRINT_ENTRIES = 10_000;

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
      entries.set(rel, { hash1: match[2].replace(/\s+/g, ""), hash2: null, symlink: null, optional: false, cdhash: null, requirement: null });
    } else {
      const inner = match[3];
      const h2 = /<key>hash2<\/key>\s*<data>([^<]+)<\/data>/.exec(inner);
      const sym = /<key>symlink<\/key>\s*<string>([^<]*)<\/string>/.exec(inner);
      const opt = /<key>optional<\/key>\s*<true\s*\/>/.test(inner);
      const cdhashMatch = /<key>cdhash<\/key>\s*<data>([^<]+)<\/data>/.exec(inner);
      const reqMatch = /<key>requirement<\/key>\s*<string>([^<]+)<\/string>/.exec(inner);
      let cdhash = null;
      if (cdhashMatch) {
        const b64 = cdhashMatch[1].replace(/\s+/g, "");
        const decoded = Buffer.from(b64, "base64");
        if (decoded.length < 20 || decoded.length > 32 || decoded.toString("base64").replace(/=+$/, "") !== b64.replace(/=+$/, "")) {
          throw new Error(`Invalid sealed nested-code cdhash: ${rel}`);
        }
        cdhash = decoded.toString("hex");
      }
      let requirement = null;
      if (reqMatch) {
        const decoded = unescapeXml(reqMatch[1]).trim();
        if (!decoded || /[\0\r\n]/.test(decoded)) {
          throw new Error(`Invalid sealed nested-code requirement: ${rel}`);
        }
        requirement = decoded;
      }
      entries.set(rel, {
        hash2: h2 ? h2[1].replace(/\s+/g, "") : null,
        symlink: sym ? unescapeXml(sym[1]) : null,
        optional: opt,
        cdhash,
        requirement,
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

function isNestedCodeDirPath(rel) {
  return NESTED_CODE_DIRS.some(dir => rel.startsWith(`${dir}/`));
}

function isCoreSealedResource(rel) {
  return rel === "Resources/app.asar"
    || rel === "Resources/webview.asar"
    || rel.startsWith("Resources/app.asar.unpacked/")
    || rel.startsWith("Resources/codex-cli/")
    || rel.startsWith("MacOS/")
    || isNestedCodeDirPath(rel);
}

function parseCodesignCdhashes(text) {
  const hashes = new Set();
  const re = /^(?:CDHash|CandidateCDHash\s+sha256|CandidateCDHashFull\s+sha256)=([0-9a-fA-F]{40,64})\s*$/gm;
  let match;
  while ((match = re.exec(text)) !== null) {
    const hex = match[1].toLowerCase();
    hashes.add(hex);
    if (hex.length >= 40) hashes.add(hex.slice(0, 40));
  }
  return [...hashes];
}

function parseCodesignUniversalArches(text) {
  const match = /^Format=.*universal\s+\(([^)]+)\)\s*$/m.exec(text);
  if (!match) return [];
  return match[1].trim().split(/\s+/).filter(arch => /^[a-z0-9_]+$/i.test(arch));
}

async function verifyNestedCodeTarget(targetPath, rel, entry, { exec, codesignOpts }) {
  if (!entry.requirement) {
    throw new Error(`Sealed nested Codex component is missing parent signing requirement: ${rel}`);
  }
  const requirementArg = entry.requirement.startsWith("=") ? entry.requirement : `=${entry.requirement}`;
  await exec("/usr/bin/codesign", ["--verify", "--all-architectures", "--deep", "--strict", "-R", requirementArg, targetPath], codesignOpts);
  if (entry.cdhash) {
    const display = await exec("/usr/bin/codesign", ["--display", "--verbose=3", targetPath], codesignOpts);
    const text = `${display?.stdout || ""}\n${display?.stderr || ""}`;
    let matched = parseCodesignCdhashes(text).includes(entry.cdhash);
    if (!matched) {
      for (const arch of parseCodesignUniversalArches(text)) {
        const sliceDisplay = await exec("/usr/bin/codesign", ["--display", "--verbose=3", `--arch=${arch}`, targetPath], codesignOpts);
        const sliceText = `${sliceDisplay?.stdout || ""}\n${sliceDisplay?.stderr || ""}`;
        if (parseCodesignCdhashes(sliceText).includes(entry.cdhash)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      throw new Error(`Sealed nested Codex component CDHash mismatch: ${rel}`);
    }
  }
}

export function computeBundleSealFingerprint(app, { codeResourcesBuf = null } = {}) {
  if (typeof app !== "string" || !app) return null;
  const contents = path.join(app, "Contents");
  let anyPresent = false;
  for (const rel of SEAL_FINGERPRINT_ROOTS) {
    if (fs.existsSync(path.join(contents, rel))) {
      anyPresent = true;
      break;
    }
  }
  if (!anyPresent) return null;

  const hash = createHash("sha256");
  hash.update("ccdx-bundle-seal-v1\n");
  let count = 0;

  const recordPath = (rel, full) => {
    if (++count > MAX_SEAL_FINGERPRINT_ENTRIES) {
      throw new Error("Codex bundle execution chain exceeds verification entry limit");
    }
    let st;
    try {
      st = fs.lstatSync(full);
    } catch (error) {
      if (error?.code === "ENOENT") {
        hash.update(`absent\0${rel}\n`);
        return;
      }
      throw error;
    }
    const mode = st.mode & 0o7777;
    const ino = Number.isSafeInteger(st.ino) ? st.ino : "";
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(full);
      hash.update(`symlink\0${rel}\0${ino}\0${target}\n`);
      return;
    }
    if (st.isFile()) {
      hash.update(`file\0${rel}\0${st.size}\0${st.mtimeMs}\0${ino}\0${mode}\n`);
      if (rel === "_CodeSignature/CodeResources") {
        let crDigest;
        if (codeResourcesBuf) {
          crDigest = createHash("sha256").update(codeResourcesBuf).digest("hex");
        } else {
          if (st.size <= 0 || st.size > MAX_CODE_RESOURCES_BYTES) {
            throw new Error("Codex CodeResources manifest is unreadable or invalid");
          }
          crDigest = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        }
        hash.update(`cr-sha256\0${crDigest}\n`);
      }
      return;
    }
    if (st.isDirectory()) {
      const names = fs.readdirSync(full).sort();
      hash.update(`dir\0${rel}\0${ino}\0${mode}\0${names.join("\0")}\n`);
      for (const name of names) {
        recordPath(`${rel}/${name}`, path.join(full, name));
      }
      return;
    }
    hash.update(`other\0${rel}\0${ino}\0${mode}\n`);
  };

  for (const rel of SEAL_FINGERPRINT_ROOTS) {
    const full = path.join(contents, rel);
    if (!fs.existsSync(full)) {
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) {
          recordPath(rel, full);
          continue;
        }
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      hash.update(`absent\0${rel}\n`);
      continue;
    }
    recordPath(rel, full);
  }
  return hash.digest("hex");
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

async function assertRegularDirectoryIfPresent(dirPath, rel) {
  let stat;
  try { stat = await fsp.lstat(dirPath); }
  catch (error) { if (error?.code === "ENOENT") return false; throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Core Codex directory is not a regular directory: ${rel}`);
  }
  return true;
}

async function assertNoUnsealedFilesInDirectory(rootDir, relPrefix, entries, skipSubdir = null) {
  if (!await assertRegularDirectoryIfPresent(rootDir, relPrefix)) return;
  const items = await fsp.readdir(rootDir, { withFileTypes: true });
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
  const codeResourcesPath = path.join(app, "Contents", "_CodeSignature", "CodeResources");
  const sealBeforeTier1 = computeBundleSealFingerprint(app);
  if (!sealBeforeTier1) {
    throw new Error("Codex App bundle seal could not be verified");
  }
  try {
    await exec("/usr/bin/codesign", ["--verify", "--strict", "-R", CODEX_DESIGNATED_REQUIREMENT, app], codesignOpts);
    const sealAfterTier1 = computeBundleSealFingerprint(app);
    if (!sealAfterTier1 || sealAfterTier1 !== sealBeforeTier1) {
      throw new Error("Codex App changed during identity verification");
    }
    let crMeta = {};
    if (fs.existsSync(codeResourcesPath)) {
      const crStat = await fsp.lstat(codeResourcesPath);
      if (crStat.isFile() && !crStat.isSymbolicLink()) {
        crMeta = {
          codeResources: codeResourcesPath,
          codeResourcesSize: crStat.size,
          codeResourcesMtimeMs: crStat.mtimeMs,
          ...(Number.isSafeInteger(crStat.ino) ? { codeResourcesIno: crStat.ino } : {}),
        };
      }
    }
    return {
      verification: "full",
      ignoredMissingResources: [],
      ...crMeta,
      sealFingerprint: sealAfterTier1,
    };
  } catch (tier1Error) {
    if (!isSealedResourceVerificationError(tier1Error)) throw tier1Error;
    assertTier1FailureAllowsCoreFallback(tier1Error, app);

    // Tier 2 (Fail-Closed Core-Sealed Verification):
    // 1. Verify main Mach-O pages (all architectures), Info.plist, Entitlements, Team OU & Apple Root CA.
    await exec("/usr/bin/codesign", ["--verify", "--all-architectures", "--strict", "--ignore-resources", "-R", CODEX_DESIGNATED_REQUIREMENT, app], codesignOpts);

    // 2. Anchor Contents/_CodeSignature/CodeResources to the signed Mach-O CodeDirectory Slot -3.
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
    const sealBefore = computeBundleSealFingerprint(app, { codeResourcesBuf });
    if (!sealBefore) {
      throw new Error("Codex App bundle seal could not be verified");
    }

    // 3. Parse and enforce all sealed core files, nested-code entries & strict optional-only missing boundaries.
    const entries = parseCodeResourcesFiles2(codeResourcesBuf.toString("utf8"));
    const ignoredMissingResources = [];
    const nestedCodeTargets = [];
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
      if (entry.requirement !== null || entry.cdhash !== null) {
        if (entry.symlink !== null) {
          if (!stat.isSymbolicLink() || await fsp.readlink(full) !== entry.symlink) {
            throw new Error(`Sealed Codex symlink mismatch: ${rel}`);
          }
          continue;
        }
        if (stat.isSymbolicLink()) {
          throw new Error(`Sealed nested Codex component is a symlink: ${rel}`);
        }
        nestedCodeTargets.push({ rel, target: full, entry });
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

    // 4. Reject rogue unsealed files and unsealed nested components across the execution chain.
    const mainExecName = path.basename(executable);
    const macOsDir = path.join(app, "Contents", "MacOS");
    if (await assertRegularDirectoryIfPresent(macOsDir, "MacOS")) {
      const macOsItems = await fsp.readdir(macOsDir, { withFileTypes: true });
      for (const item of macOsItems) {
        if (item.name === mainExecName && !item.isDirectory() && !item.isSymbolicLink()) continue;
        const rel = `MacOS/${item.name}`;
        if (item.isDirectory()) {
          await assertNoUnsealedFilesInDirectory(path.join(macOsDir, item.name), rel, entries);
        } else if (!entries.has(rel)) {
          throw new Error(`Unsealed file in core Codex directory: ${rel}`);
        }
      }
    }

    await assertNoUnsealedFilesInDirectory(path.join(app, "Contents", "Resources", "app.asar.unpacked"), "Resources/app.asar.unpacked", entries);
    const cliEntry = entries.get("Resources/codex-cli/CodexCLI.app");
    const cliSealedAsNested = Boolean(cliEntry && (cliEntry.requirement !== null || cliEntry.cdhash !== null));
    await assertNoUnsealedFilesInDirectory(
      path.join(app, "Contents", "Resources", "codex-cli"),
      "Resources/codex-cli",
      entries,
      cliSealedAsNested ? "Resources/codex-cli/CodexCLI.app" : null,
    );

    for (const subdir of NESTED_CODE_DIRS) {
      const dir = path.join(app, "Contents", subdir);
      if (!await assertRegularDirectoryIfPresent(dir, subdir)) continue;
      const items = await fsp.readdir(dir, { withFileTypes: true });
      for (const item of items) {
        const rel = `${subdir}/${item.name}`;
        if (!entries.has(rel)) {
          throw new Error(`Unsealed nested component in Codex bundle: ${rel}`);
        }
        const entry = entries.get(rel);
        if (entry.requirement === null && entry.cdhash === null) {
          if (entry.hash2 === null && entry.symlink === null) {
            throw new Error(`Sealed nested Codex component lacks cryptographic seal: ${rel}`);
          }
          if (item.isDirectory()) {
            await assertNoUnsealedFilesInDirectory(path.join(dir, item.name), rel, entries);
          }
        }
      }
    }

    // 5. Verify every nested code target against the authenticated parent seal's exact requirement & CDHash.
    await Promise.all(nestedCodeTargets.map(({ target, rel, entry }) =>
      verifyNestedCodeTarget(target, rel, entry, { exec, codesignOpts })));

    const cliApp = path.join(app, "Contents", "Resources", "codex-cli", "CodexCLI.app");
    if (!cliSealedAsNested) {
      let hasCliApp = false;
      try { await fsp.access(cliApp); hasCliApp = true; } catch { /* Older or alternate builds without CodexCLI.app do not require it here. */ }
      if (hasCliApp) {
        await verifyMacCodexCliBundle(cliApp, { exec });
      }
    }

    // 6. TOCTOU check on CodeResources manifest and entire execution-chain fingerprint.
    const crStatAfter = await fsp.lstat(codeResourcesPath);
    const sealAfter = computeBundleSealFingerprint(app);
    if (!sealAfter
      || crStatAfter.size !== crStat.size || crStatAfter.mtimeMs !== crStat.mtimeMs
      || (Number.isSafeInteger(crStat.ino) && crStatAfter.ino !== crStat.ino)
      || sealAfter !== sealBefore) {
      throw new Error("Codex App CodeResources changed during identity verification");
    }

    return {
      verification: "core_sealed",
      ignoredMissingResources,
      codeResources: codeResourcesPath,
      codeResourcesSize: crStat.size,
      codeResourcesMtimeMs: crStat.mtimeMs,
      ...(Number.isSafeInteger(crStat.ino) ? { codeResourcesIno: crStat.ino } : {}),
      sealFingerprint: sealAfter,
    };
  }
}

export async function verifyMacCodexCliBundle(cliApp, { exec = execute } = {}) {
  await exec("/usr/bin/codesign", ["--verify", "--all-architectures", "--deep", "--strict", "-R", CODEX_CLI_DESIGNATED_REQUIREMENT, cliApp],
    { encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 });
}

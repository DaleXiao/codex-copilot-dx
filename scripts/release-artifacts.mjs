// Build once; npm and GitHub receive the same npm pack artifact.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { RELEASE_TARGETS } from "./release-targets.mjs";
const root = fileURLToPath(new URL("../", import.meta.url)), output = process.argv[2];
if (!output || !path.isAbsolute(output)) throw Error("Supply an absolute artifact directory");
fs.mkdirSync(output, { recursive: true });
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"))).version;
for (const file of ["README.md", "docs/REFERENCE.md"]) {
  const text = fs.readFileSync(path.join(root, file), "utf8");
  for (const match of text.matchAll(/https:\/\/github\.com\/DaleXiao\/codex-copilot-dx\/releases\/download\/([^\s/)]+)\/([^\s)]+?)(?=[\s)]|$)/gi)) {
    if (/^(?:install\.(?:sh|ps1)|codex-copilot-dx-[\d.]+\.tgz)$/.test(match[2])
      && (match[1] !== `v${version}` || match[2].endsWith(".tgz") && match[2] !== `codex-copilot-dx-${version}.tgz`)) {
      throw Error(`Current installation instructions in ${file} differ from package ${version}`);
    }
  }
}
const { PRIVACY_COMPONENT_ABI, PRIVACY_COMPONENT_RELEASE, PRIVACY_IMAGE_MASKING_TARGETS, PRIVACY_LEGACY_INTEL_MAC_RELEASE, privacyPaths } = await import("../src/privacy-model.mjs");
const compareVersions = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
if (!/^\d+\.\d+\.\d+$/.test(PRIVACY_COMPONENT_RELEASE) || compareVersions(PRIVACY_COMPONENT_RELEASE, version) > 0) {
  throw Error(`Privacy component release ${PRIVACY_COMPONENT_RELEASE} exceeds package version ${version}`);
}
const sortedTargets = [...RELEASE_TARGETS].sort();
const sortedImageTargets = [...PRIVACY_IMAGE_MASKING_TARGETS].sort();
if (sortedTargets.length !== sortedImageTargets.length || sortedTargets.some((t, i) => t !== sortedImageTargets[i])) {
  throw Error("Privacy image masking target matrix differs from release targets");
}
const privacyAssets = [];
for (const target of RELEASE_TARGETS) {
  const [platform, arch] = target.split("-");
  const paths = privacyPaths({ platform, arch });
  const expectedAsset = `ccdx-privacy-guard-${PRIVACY_COMPONENT_ABI}-${target}${target.startsWith("win32") ? ".exe" : ""}`;
  if (paths.release !== PRIVACY_COMPONENT_RELEASE || !paths.imageMaskingSupported || paths.name !== expectedAsset) {
    throw Error(`Privacy component runtime target mismatch for ${target}`);
  }
  privacyAssets.push(expectedAsset);
}
const intelMacPaths = privacyPaths({ platform: "darwin", arch: "x64" });
if (intelMacPaths.release !== PRIVACY_LEGACY_INTEL_MAC_RELEASE || intelMacPaths.imageMaskingSupported) {
  throw Error("Intel Mac privacy component boundary drifted from legacy text-only release");
}
const npmCandidates = [
  process.env.npm_execpath,
  path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
  path.join(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
];
let npmCli = npmCandidates.find(candidate => candidate && fs.existsSync(candidate));
if (!npmCli) {
  const windows = process.platform === "win32";
  try {
    const launcher = execFileSync(windows ? "where.exe" : "/usr/bin/which", [windows ? "npm.cmd" : "npm"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim().split(/\r?\n/, 1)[0];
    const cli = windows ? path.join(path.dirname(launcher), "node_modules/npm/bin/npm-cli.js") : fs.realpathSync(launcher);
    if (fs.existsSync(cli)) npmCli = cli;
  } catch { /* Report the missing npm launcher below. */ }
}
if (!npmCli) throw Error("Unable to locate npm CLI");
const result = JSON.parse(execFileSync(process.execPath, [npmCli, "pack", "--ignore-scripts", "--json", "--pack-destination", output], { cwd: root, encoding: "utf8" }));
const entries = Array.isArray(result) ? result : Object.values(result), name = `codex-copilot-dx-${version}.tgz`;
if (entries.length !== 1 || entries[0].filename !== name) throw Error("Unexpected package artifact");
for (const [source, destination] of [["src/release-install.mjs", "ccdx-install.mjs"], ["install/install.sh", "install.sh"], ["install/install.ps1", "install.ps1"]]) {
  const text = fs.readFileSync(path.join(root, source), "utf8");
  if (source.startsWith("install/") && !text.includes(`version${source.endsWith("ps1") ? " = '" : "="}${version}`)) throw Error("Bootstrap version differs from package");
  fs.copyFileSync(path.join(root, source), path.join(output, destination));
}
const names = [name, "ccdx-install.mjs", "install.sh", "install.ps1"];
for (const target of RELEASE_TARGETS) {
  for (const file of [`codex-copilot-dx-${version}-${target}.tgz`, `ccdx-privacy-guard-${PRIVACY_COMPONENT_ABI}-${target}${target.startsWith("win32") ? ".exe" : ""}`]) {
    if (fs.existsSync(path.join(output, file))) names.push(file);
  }
}
fs.writeFileSync(path.join(output, "SHA256SUMS"), names.map(file => `${createHash("sha256").update(fs.readFileSync(path.join(output, file))).digest("hex")}  ${file}\n`).join(""));
fs.writeFileSync(path.join(output, "package-manifest.json"), JSON.stringify({ ...entries[0],
  commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  privacy_component: {
    release: PRIVACY_COMPONENT_RELEASE,
    abi: PRIVACY_COMPONENT_ABI,
    targets: [...RELEASE_TARGETS],
    assets: privacyAssets,
    legacy_intel_mac_release: PRIVACY_LEGACY_INTEL_MAC_RELEASE,
  },
  ...(process.env.CCDX_CI_RUN ? { ci_run: process.env.CCDX_CI_RUN } : {}) }, null, 2) + "\n");
console.log(`Release ${version}: ${entries[0].size} bytes, ${entries[0].files.length} package files; checksummed bootstrap helpers.`);

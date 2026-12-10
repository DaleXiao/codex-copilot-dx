import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { userSettingsPath, servicePreferences } from "./user-settings.mjs";
import { atomicWriteFileIfChangedSync } from "./atomic-file.mjs";
import { readBoundedFileSync } from "./bounded-file.mjs";
import { installedPredictionApp } from "./native-prediction-app.mjs";
import { adapterBaseUrl } from "./running-adapter.mjs";
import { nightlyRuntimeRoot } from "./nightly-update.mjs";

const execute = promisify(execFile);
const PREFIX = "#!/bin/sh\n# CCDX native image host\n";
const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";

export function defaultImageHostEntry(env = process.env) {
  return (env.CCDX_SUPERVISED_SERVICE === "1" && env.CCDX_SUPERVISED_IMAGE_HOST_ENTRY) ||
    fileURLToPath(new URL("../bin/codex-image-host.mjs", import.meta.url));
}

export function imageHostLauncherPath(options = {}) {
  return path.join(path.dirname(userSettingsPath(options)), "native-image-host", "codex-cli");
}

function parseSingleQuotedTokens(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    if (i >= text.length) break;
    if (text[i] !== "'") return null;
    i++;
    let value = "";
    let closed = false;
    while (i < text.length) {
      if (text[i] === "'") {
        if (text.startsWith("'\"'\"'", i)) {
          value += "'";
          i += 5;
          continue;
        }
        i++;
        closed = true;
        break;
      }
      value += text[i++];
    }
    if (!closed) return null;
    tokens.push(value);
  }
  return tokens;
}

function runtimeSnapshotForPath(target, runtimeRoot) {
  if (!target) return null;
  const resolvedRoot = path.resolve(runtimeRoot);
  const rel = path.relative(resolvedRoot, path.resolve(target));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const top = rel.split(path.sep)[0];
  return top && /^(?:current|candidate)-[A-Za-z0-9]{6}$/.test(top) ? path.join(resolvedRoot, top) : null;
}

export function inspectImageHostLauncher({
  env = process.env, home = os.homedir(), platform = process.platform, host = "127.0.0.1", port = 2026,
  entry = defaultImageHostEntry(env),
} = {}) {
  const wrapper = imageHostLauncherPath({ env, home });
  const base = { applicable: platform === "darwin", exists: false, owned: false, valid: false, path: wrapper,
    node: null, entry: null, codex: null, base_url: null, runtime_snapshot: null };
  if (platform !== "darwin") return { ...base, valid: true, status: "not_applicable" };
  if (!fs.existsSync(wrapper)) return { ...base, status: "missing" };
  let content;
  try { content = readBoundedFileSync(wrapper, { encoding: "utf8", maxBytes: 16384 }); }
  catch { return { ...base, exists: true, status: "unreadable" }; }
  if (!content.startsWith(PREFIX)) return { ...base, exists: true, status: "custom" };
  const lines = content.slice(PREFIX.length).split(/\r?\n/).filter(Boolean);
  if (lines.length !== 4 || !lines[0].startsWith("if [ -f ") || !lines[0].endsWith(" ]; then")
    || !lines[1].startsWith("  exec ") || !lines[1].endsWith(' "$@"')
    || lines[2] !== "fi"
    || !lines[3].startsWith("exec ") || !lines[3].endsWith(' "$@"')) {
    return { ...base, exists: true, owned: true, status: "invalid" };
  }
  const ifTokens = parseSingleQuotedTokens(lines[0].slice("if [ -f ".length, -" ]; then".length));
  const execTokens = parseSingleQuotedTokens(lines[1].slice("  exec ".length, -' "$@"'.length));
  const fallbackTokens = parseSingleQuotedTokens(lines[3].slice("exec ".length, -' "$@"'.length));
  if (!ifTokens || ifTokens.length !== 1 || !fallbackTokens || fallbackTokens.length !== 1
    || !execTokens || execTokens.length !== 7 || execTokens[2] !== "--codex" || execTokens[4] !== "--base-url" || execTokens[6] !== "--"
    || ifTokens[0] !== execTokens[1] || fallbackTokens[0] !== execTokens[3]) {
    return { ...base, exists: true, owned: true, status: "invalid" };
  }
  const [parsedNode, parsedEntry, , parsedCodex, , parsedBaseUrl] = execTokens;
  const runtimeRoot = nightlyRuntimeRoot({ home });
  const snapshotDir = runtimeSnapshotForPath(parsedEntry, runtimeRoot);
  const details = { ...base, exists: true, owned: true, node: parsedNode, entry: parsedEntry, codex: parsedCodex,
    base_url: parsedBaseUrl, runtime_snapshot: snapshotDir };
  if (!fs.existsSync(parsedNode)) return { ...details, status: "stale_node" };
  if (!fs.existsSync(parsedEntry)) return { ...details, status: "stale_entry" };
  if (snapshotDir && path.resolve(parsedEntry) !== path.resolve(entry)) return { ...details, status: "stale_entry" };
  if (!fs.existsSync(parsedCodex)) return { ...details, status: "stale_codex" };
  if (parsedBaseUrl !== adapterBaseUrl(host, port) + "/v1") return { ...details, status: "stale_base_url" };
  return { ...details, valid: true, status: "ready" };
}

export async function prepareImageHostLaunch({ env = process.env, home, platform = process.platform, host = "127.0.0.1", port = 2026,
  discoverApp = installedPredictionApp, exec = execute, node = process.execPath,
  entry = defaultImageHostEntry(env) } = {}) {
  if (platform !== "darwin" || !servicePreferences({ env, home }).image_enabled) return null;
  const wrapper = imageHostLauncherPath({ env, home });
  if (env.CODEX_CLI_PATH?.trim() && path.resolve(env.CODEX_CLI_PATH) !== wrapper) throw new Error("A custom Codex CLI route is already configured; image host setup was preserved");
  const app = await discoverApp({ env, platform });
  const codex = path.join(app.app, "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex");
  if (!fs.statSync(codex).isFile()) throw new Error("The verified App has no native Codex runtime");
  const result = await exec(codex, ["--version"], { encoding: "utf8", timeout: 3000, maxBuffer: 4096 });
  const match = /codex-cli\s+(\d+)\.(\d+)\./.exec(String(result?.stdout ?? result));
  if (!match || (Number(match[1]) === 0 && Number(match[2]) < 166)) throw new Error("Native host tools require Codex 0.166 or later");
  for (const value of [node, entry, codex]) if (!path.isAbsolute(value) || /[\0\r\n]/.test(value)) throw new Error("Invalid image host executable path");
  if (fs.existsSync(wrapper) && !fs.readFileSync(wrapper, "utf8").startsWith(PREFIX)) throw new Error("Image host launcher ownership conflict; existing file preserved");
  const hostCommand = [node, entry, "--codex", codex, "--base-url", adapterBaseUrl(host, port) + "/v1", "--"].map(quote).join(" ");
  // The App keeps this wrapper across worker replacements. The installed host
  // entry has a stable path, and the bundled Codex can start if it is absent.
  const content = PREFIX + `if [ -f ${quote(entry)} ]; then\n  exec ${hostCommand} "$@"\nfi\nexec ${quote(codex)} "$@"\n`;
  fs.mkdirSync(path.dirname(wrapper), { recursive: true, mode: 0o700 });
  atomicWriteFileIfChangedSync(wrapper, content, { mode: 0o700 });fs.chmodSync(wrapper, 0o700);
  return { app: app.app, env: { CODEX_CLI_PATH: wrapper } };
}

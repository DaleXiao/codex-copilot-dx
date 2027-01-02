import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFileSync } from "../atomic-file.mjs";
import { readBoundedFileSync } from "../bounded-file.mjs";
import { codexPaths } from "../codex-paths.mjs";
import { codexTomlStatements, configValue, parseCodexToml, validateManagedConfigEdit } from "../config-toml.mjs";
import { withFileLockSync } from "../lock.mjs";
import { adapterBaseUrl, adapterProbeHost } from "../running-adapter.mjs";
import { isLoopbackHost } from "../security.mjs";
import { CCUI_MCP_PATH } from "./protocol.mjs";

const serverPath = ["mcp_servers", "ccui"];
const settingPath = [...serverPath, "enabled"];
const urlPath = [...serverPath, "url"];
const settingError = (code, message, statusCode = 409) => Object.assign(Error(message), { code, statusCode });
const matches = (entry, keys) => entry?.kind === "value" && entry.keys.length === keys.length
  && keys.every((key, index) => entry.keys[index] === key);

function readConfig(file) {
  try { return readBoundedFileSync(file, { maxBytes: 1024 * 1024, encoding: "utf8" }); }
  catch (error) { if (error.code === "ENOENT") return "";throw error; }
}

function setEnabled(content, enabled) {
  const statements = codexTomlStatements(content);
  const existing = statements.find(entry => matches(entry, settingPath));
  if (existing) return content.slice(0, existing.valueStart) + enabled + content.slice(existing.valueEnd);
  const url = statements.find(entry => matches(entry, urlPath));
  if (!url) throw settingError("ccdx_ccui_config_format", "Set enabled in the existing Codex CCUI registration.");
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const end = content.indexOf("\n", url.valueEnd);
  const insertion = end < 0 ? content.length : end + 1;
  const key = settingPath.slice(url.section.length).join(".");
  return content.slice(0, insertion) + (end < 0 ? newline : "") + key + " = " + enabled + newline + content.slice(insertion);
}

// The Codex registration is both the persistent switch and the native client
// setup. The adapter checks the cached state without reading TOML per request.
export function createCcuiConfig({ host, port, ...options } = {}) {
  const { config: file } = codexPaths(options);
  const localHost = adapterProbeHost(host);
  const endpoint = isLoopbackHost(localHost) ? adapterBaseUrl(localHost, port) + CCUI_MCP_PATH : null;
  const off = { value: false, state: "off" };
  const unavailable = { value: false, state: "unavailable" };
  function readState(config) {
    if (!endpoint) return unavailable;
    const server = configValue(config, serverPath);
    if (server === undefined) return off;
    if (server?.url !== endpoint || server.enabled !== undefined && typeof server.enabled !== "boolean") {
      return { value: false, state: "conflict" };
    }
    return server.enabled === false ? off : { value: true, state: "on" };
  }
  function current() {
    try { return readState(parseCodexToml(readConfig(file))); }
    catch { return unavailable; }
  }
  let state = current();
  return {
    enabled: () => state.value,
    snapshot: () => (state = current()),
    set(enabled) {
      if (typeof enabled !== "boolean") throw settingError("ccdx_ccui_invalid", "CCUI requires a boolean.", 400);
      if (!endpoint) throw settingError("ccdx_ccui_unavailable", "CCUI requires a loopback gateway.");
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      try {
        return withFileLockSync(`${file}.ccdx.lock`, () => {
          const before = readConfig(file);
          const config = parseCodexToml(before);
          const live = readState(config);
          if (live.state === "conflict") throw settingError("ccdx_ccui_config_conflict", "Another MCP server uses the ccui name.");
          if (live.value === enabled) return;
          const server = configValue(config, serverPath);
          const newline = before.includes("\r\n") ? "\r\n" : "\n";
          const next = server ? setEnabled(before, enabled)
            : before + (before && !before.endsWith("\n") ? newline : "") + (before ? newline : "")
              + "[mcp_servers.ccui]" + newline + "url = " + JSON.stringify(endpoint) + newline;
          validateManagedConfigEdit(config, next, [urlPath, settingPath]);
          if (!atomicWriteFileSync(file, next, { beforeCommit: () => readConfig(file) === before })) {
            throw settingError("ccdx_ccui_config_changed", "Codex configuration changed. Try again.");
          }
        });
      } finally { state = current(); }
    },
  };
}

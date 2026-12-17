import fs from "node:fs";
import { status } from "./status.mjs";
import { atomicWriteFileIfChangedSync } from "./atomic-file.mjs";
import { adapterBaseUrl } from "./running-adapter.mjs";
import { codexTomlStatements, configValue, parseCodexToml, validateManagedConfigEdit } from "./config-toml.mjs";
import { codexPaths } from "./codex-paths.mjs";
import { codexBaseUrlManaged } from "./codex-api-config.mjs";
import { withFileLockSync } from "./lock.mjs";
import { hasInitialCodexModel, INITIAL_CODEX_EFFORT, INITIAL_CODEX_MODEL } from "./models.mjs";

const MODEL_CONTEXT_WINDOW = 1_000_000;
const MODEL_AUTO_COMPACT_TOKEN_LIMIT = 900_000;
const STARTUP_MANAGED_PATHS = [
  "openai_base_url",
  "model_context_window",
  "model_auto_compact_token_limit",
  "shell_environment_policy.set.OPENAI_BASE_URL",
  "shell_environment_policy.set.OPENAI_API_KEY",
  "features.context_management",
].map((key) => key.split("."));

function sameKeys(left, right) {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function setExistingTomlValue(lines, keys, value) {
  const content = lines.join("\n");
  if (configValue(parseCodexToml(content), keys) === value) return false;
  const entry = codexTomlStatements(content).find((item) => item.kind === "value" && sameKeys(item.keys, keys));
  if (!entry) return false;
  const updated = content.slice(0, entry.valueStart) + JSON.stringify(value) + content.slice(entry.valueEnd);
  lines.splice(0, lines.length, ...updated.split("\n"));
  return true;
}

function setTopLevelTomlDefault(lines, key, value) {
  const content = lines.join("\n");
  if (Object.hasOwn(parseCodexToml(content), key)) return false;
  let end = codexTomlStatements(content).find((item) => item.kind === "table")?.line ?? lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  lines.splice(end, 0, `${key} = ${value}`);
  return true;
}

function setTomlKey(lines, sectionName, key, value) {
  const keys = [...sectionName.split("."), key];
  const content = lines.join("\n");
  if (configValue(parseCodexToml(content), keys) !== undefined) {
    return setExistingTomlValue(lines, keys, value);
  }
  const statements = codexTomlStatements(content);
  const parent = keys.slice(0, -1);
  const table = statements.find((item) => item.kind === "table" && sameKeys(item.keys, parent));
  const dotted = statements.find((item) => item.kind === "value"
    && item.keys.length > parent.length && sameKeys(item.keys.slice(0, parent.length), parent));
  const anchor = table || dotted;
  // Preserve absent and inline environment tables; only edit declarations whose
  // exact value or insertion scope can be identified without rewriting them.
  if (!anchor) return false;
  const scope = table ? table.keys : dotted.section;
  const nextKey = keys.slice(scope.length).join(".");
  const end = statements.find((item) => item.kind === "table" && item.start > anchor.start)?.line ?? lines.length;
  lines.splice(end, 0, `${nextKey} = ${JSON.stringify(value)}`);
  return true;
}

function ensureContextManagementDefault(lines) {
  const content = lines.join("\n");
  const config = parseCodexToml(content);
  if (configValue(config, ["features", "context_management"]) !== undefined) return false;
  const statements = codexTomlStatements(content);
  const table = statements.find((item) => item.kind === "table" && sameKeys(item.keys, ["features"]));
  if (!table) {
    if (Object.hasOwn(config, "features")) return false;
    if (lines.length && lines.at(-1).trim() !== "") lines.push("");
    lines.push("[features]", "context_management = true");
    return true;
  }
  let end = statements.find((item) => item.kind === "table" && item.start > table.start)?.line ?? lines.length;
  while (end > table.line + 1 && lines[end - 1].trim() === "") end -= 1;
  lines.splice(end, 0, "context_management = true");
  return true;
}

export function computeUpdatedCodexConfig(
  content,
  adapterPort = 2026,
  adapterHost = "127.0.0.1",
  { preserveBaseUrl = false } = {},
) {
  const config = parseCodexToml(content);
  const baseUrl = `${adapterBaseUrl(adapterHost, adapterPort)}/v1`;
  const hadTrailingNewline = content.endsWith("\n");
  const lines = content.split("\n");

  let changed = false;
  const openaiLine = `openai_base_url = "${baseUrl}"`;
  if (preserveBaseUrl) { /* The gateway journal owns this field, including preserved user edits. */ }
  else if (!Object.hasOwn(config, "openai_base_url")) {
    lines.unshift(openaiLine);
    changed = true;
  } else {
    changed = setExistingTomlValue(lines, ["openai_base_url"], baseUrl);
  }

  changed = setTopLevelTomlDefault(lines, "model_context_window", MODEL_CONTEXT_WINDOW) || changed;
  changed = setTopLevelTomlDefault(lines, "model_auto_compact_token_limit", MODEL_AUTO_COMPACT_TOKEN_LIMIT) || changed;
  changed = setTomlKey(lines, "shell_environment_policy.set", "OPENAI_BASE_URL", baseUrl) || changed;
  changed = setTomlKey(lines, "shell_environment_policy.set", "OPENAI_API_KEY", "dummy") || changed;
  changed = ensureContextManagementDefault(lines) || changed;

  const joined = lines.join("\n");
  const updated = joined + (hadTrailingNewline && !joined.endsWith("\n") ? "\n" : "");
  validateManagedConfigEdit(config, updated, STARTUP_MANAGED_PATHS);
  return { content: updated, changed };
}

export function initialCodexConfig(adapterPort, adapterHost, initialModels) {
  const baseUrl = `${adapterBaseUrl(adapterHost, adapterPort)}/v1`;
  const initial = hasInitialCodexModel(initialModels)
    ? `model = "${INITIAL_CODEX_MODEL}"\nmodel_reasoning_effort = "${INITIAL_CODEX_EFFORT}"\n`
    : "";
  const base = `openai_base_url = "${baseUrl}"
${initial}model_context_window = ${MODEL_CONTEXT_WINDOW}
model_auto_compact_token_limit = ${MODEL_AUTO_COMPACT_TOKEN_LIMIT}

[shell_environment_policy]
inherit = "core"

[shell_environment_policy.set]
OPENAI_BASE_URL = "${baseUrl}"
OPENAI_API_KEY = "dummy"

[features]
context_management = true
`;
  return base;
}

export function ensureCodexConfig(adapterPort = 2026, options = {}) {
  const filePath = options.filePath || codexPaths(options).config;
  return withFileLockSync(`${filePath}.ccdx.lock`, () => ensureCodexConfigUnlocked(adapterPort, { ...options, filePath }));
}

function ensureCodexConfigUnlocked(adapterPort = 2026, {
  filePath,
  host = "127.0.0.1",
  log = console.log,
  initialModels,
  ...options
} = {}) {
  const baseUrl = `${adapterBaseUrl(host, adapterPort)}/v1`;

  let content;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(filePath));
  } catch (error) {
    if (error?.code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new Error("Codex configuration is not valid UTF-8 TOML; no configuration changes were written");
    }
    if (error?.code !== "ENOENT") throw error;
  }
  // Commit essential configuration independently. Image-only parse/edit/write
  // failures must not roll it back or close an otherwise usable GPT adapter.
  const core = content === undefined
    ? { content: initialCodexConfig(adapterPort, host, initialModels), changed: true }
    : computeUpdatedCodexConfig(content, adapterPort, host, { preserveBaseUrl: codexBaseUrlManaged({ ...options, filePath }) });
  if (!core.changed) {
    log(status("ok", parseCodexToml(core.content).openai_base_url === baseUrl ? `Codex already points to ${baseUrl}` : "Codex configuration unchanged; existing base URL preserved"));
  } else {
    atomicWriteFileIfChangedSync(filePath, core.content);
    log(status("ok", content === undefined ? `Created Codex configuration: ${filePath}` : parseCodexToml(core.content).openai_base_url === baseUrl ? `Configured Codex base URL: ${baseUrl}` : "Codex startup settings updated; existing base URL preserved"));
  }
  const coreSetup = parseCodexToml(core.content).openai_base_url === baseUrl ? "configured" : "preserved";
  return { coreSetup, imageMcpSkipped: false };
}

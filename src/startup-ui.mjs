import { status } from "./status.mjs";
import { terminalCell } from "./terminal-text.mjs";
import { colorTerminalText } from "./terminal-colors.mjs";
import { terminalColorPreference } from "./user-settings.mjs";
import { format } from "node:util";
import { displayWidth } from "./cli-table.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";

// The favicon's three ellipses, rasterized as terminal half-blocks. No runtime
// graphics library or terminal cursor control is needed.
const ATOM = [
  "   ▄▀█▄ ▄█▀▄   ",
  "   █ ▄███▄ █   ",
  " ▄▀▀█▀ ▄ ▀█▀▀▄ ",
  " ▀▄▄█▄ ▀ ▄█▄▄▀ ",
  "   █ ▀███▀ █   ",
  "   ▀▄█▀ ▀█▄▀   ",
];

export function startupBanner({ commandName = "ccdx", version, stream = process.stdout, env = process.env, home, colorTheme } = {}) {
  const title = `${terminalCell(commandName)} v${terminalCell(version)} by Dale Xiao`;
  const color = stream.isTTY === true && !Object.hasOwn(env, "NO_COLOR") && env.TERM !== "dumb";
  if (!color || Number(stream.columns || 80) < 72) return `${title}\nLocal model services for Codex and Claude`;
  const labels = new Map([[1, `${terminalCell(commandName).toUpperCase()} v${terminalCell(version)}`], [2, "by Dale Xiao"], [4, "Local model gateway"]]);
  const theme = colorTheme || terminalColorPreference({ env, home });
  return ATOM.map((line, i) => `${colorTerminalText(line, theme, { output: stream, env })}${labels.has(i) ? `  ${labels.get(i)}` : ""}`).join("\n");
}

export function startupCheck(kind, name, detail) {
  const prefix = status(kind, "").trimEnd();
  return `${prefix.padEnd(8)}${terminalCell(name).padEnd(12)}${terminalCell(detail)}`;
}

export function startupReady({ baseUrl, commandName = "ccdx", reused = false } = {}) {
  return ["", startupCheck("ok", "Ready", reused ? "Using the running service" : "Local service ready"), "",
    `Web UI  ${baseUrl}`, `Help    ${commandName} help`, ...(!reused ? ["Stop    Ctrl+C"] : []), ""].join("\n");
}

export function startupLogger(name, output = console.log) {
  return value => {
    for (const line of String(value).split("\n")) {
      const match = /^\[(OK|INFO|WARN|ERR|WAIT|DEBUG)\]\s+(.*)$/.exec(line);
      output(match ? startupCheck(match[1].toLowerCase(), name, match[2]) : line);
    }
  };
}

// One transient startup row. Authorization instructions and warnings remain
// visible; only ordinary structured checks are replaced by the live region.
export function createStartupPresentation({ output = process.stdout, errorOutput = process.stderr, env = process.env, verbose = false } = {}) {
  const enabled = !verbose && output.isTTY === true && errorOutput.isTTY === true && env.TERM !== "dumb"
    && (!env.CI || /^(0|false|no|off)$/i.test(env.CI)) && (output.columns || 80) >= 40 && (output.rows || 24) >= 16;
  let visible = false;const warnings = [];
  function clear() { if (visible) output.write("\r\x1b[2K");visible = false; }
  return { enabled, warnings, finish: clear,
    log(method, args) {
      const message = redactDiagnosticText(format(...args));
      for (const line of message.split("\n")) {
        const warning = method === "error" || method === "warn" || /^\s*\[(?:WARN|ERR)\]/.test(line);
        const check = /^\[(?:OK|INFO|WAIT)\]\s+([A-Za-z-]+)\s+(.*)$/.exec(line);
        if (!enabled || warning || !check || ["Sign-in", "GitHub"].includes(check[1]) && !/GitHub token found|saved sign-in/i.test(check[2])) {
          clear();
          (warning ? errorOutput : output).write(line + "\n");
          if (warning && warnings.length < 100) warnings.push([method, [line]]);
          continue;
        }
        const scope = ["App", "Config", "Suggestions", "Images"].includes(check[1]) ? "Codex" : check[1] === "Claude" ? "Apps" : check[1];
        let text = `Starting · ${scope}`;
        if (["Service", "Models", "Sources", "M365"].includes(scope)) text += ` · ${check[2]}`;
        while (displayWidth(text) >= (output.columns || 80)) text = [...text].slice(0, -1).join("");
        clear();output.write(`\r\x1b[2K${text}`);visible = true;
      }
    },
  };
}

export function predictionStartupCheck(prediction) {
  if (!prediction?.configured) return startupCheck("info", "Suggestions", "Off");
  const environment = prediction.environment?.status;
  const problem = ["unavailable", "needs_service_restart", "needs_app_relaunch"].includes(environment);
  let detail = prediction.bridge !== "running" ? prediction.bridge === "recovering" ? "Bridge recovering" : "Bridge unavailable"
    : prediction.active === false ? "Paused; trust and route retained"
    : "Running; suggestion display not verified";
  if (problem) detail += environment === "needs_service_restart" ? "; restart CCDX" : environment === "needs_app_relaunch" ? "; relaunch Codex" : "; environment unavailable";
  const warning = prediction.bridge !== "running" || problem || prediction.launch_route === "unverified" && prediction.client_route !== "observed";
  const lines = [startupCheck(warning ? "warn" : "info", "Suggestions", detail)];
  if (prediction.bridge !== "running" && prediction.reason) lines.push(startupCheck("warn", "Reason", prediction.reason));
  if (warning) lines.push(startupCheck("info", "Details", "ccdx app codex prediction status"));
  return lines.join("\n");
}

export function imageStartupCheck({ enabled, prepared, skipped, autoLaunch = true } = {}) {
  if (!enabled) return startupCheck("info", "Images", "Off");
  if (!autoLaunch && !skipped) return startupCheck("info", "Images", "Auto-launch off");
  if (!prepared || skipped) return startupCheck("warn", "Images", "App host not prepared");
  return startupCheck("info", "Images", "App launch prepared; not tested");
}

// Catalog discovery, client configuration and inference access are distinct.
export function providerStartupSummary(data = {}) {
  if (!data.providers) return { catalogs: "Status unavailable; see WebUI", claude: "Configuration not checked", warning: false };
  const connections = data.providers.connections;
  if (connections?.managed) {
    const enabled = connections.providers.filter(provider => provider.enabled);
    const states = { configured: "configured", paused: "paused", disabled: "off", not_configured: "not configured", not_installed: "not installed", preserved: "custom settings kept", configuration_unavailable: "config unavailable", partially_preserved: "partly configured", unavailable: "source unavailable" };
    const sourceLines = enabled.map(provider => `${terminalCell(provider.name)} / ${provider.builtin ? provider.id === "m365" ? terminalCell(connections.m365_state) : "sign-in checked separately" : `${provider.model_count} configured models`}`);
    const claudeLines = connections.clients.filter(client => client.id !== "codex").map(client => `${client.name}: ${!client.enabled ? "off" : client.source ? states[client.setup] || "not checked" : "paused"}`);
    return { catalogs: `${enabled.length} enabled source${enabled.length === 1 ? "" : "s"}`, claude: claudeLines.join(" / "), sourceLines, claudeLines,
      compactSources: sourceLines.length ? sourceLines : ["No source enabled"], compactClaude: claudeLines, warning: connections.clients.some(client => client.setup === "configuration_unavailable") };
  }
  const providers = data.providers, ms = providers?.m365;
  const github = data.profiles?.codex?.models || (data.models?.provider !== "m365" ? data.models : null);
  const found = catalog => ["cache", "live"].includes(catalog?.source) && Number.isSafeInteger(catalog?.models ?? catalog?.total) && (catalog.models ?? catalog.total) > 0;
  const githubFound = found(github), m365Found = ms?.enabled !== false && found(ms?.models);
  const catalog = (name, value) => `${name} ${value.models ?? value.total} (${value.source})`;
  const m365State = { disabled: "off", unsupported: "unsupported", checking: "checking", idle: "not checked", unavailable: "unavailable", ready: "ready" }[ms?.state] || "unknown";
  const count = Number(githubFound) + Number(m365Found);
  const sourceLines = [`${count} source${count === 1 ? "" : "s"} with model lists`,
    githubFound ? catalog("GitHub", github) : github ? "GitHub not discovered" : "GitHub not checked",
    m365Found ? `${catalog("M365", ms.models)}${ms.state !== "ready" ? `, ${m365State}` : ""}` : `M365 ${m365State}`];
  const catalogs = `${sourceLines[0]} / ${sourceLines.slice(1).join("; ")}`;
  const states = { configured: "configured", restored: "settings restored", partially_preserved: "partly configured; custom settings kept", preserved: "custom/managed settings kept", not_installed: "not installed", configuration_unavailable: "config unreadable", not_configured: "not checked" };
  const client = id => states[ms?.claude?.clients?.[id]] || "not checked";
  const gatewayReason = ms?.claude?.reason === "m365_no_claude_models" ? "no Claude models" : m365State;
  const gateway = ms?.claude?.gateway === "running" ? "local service running" : `local service off (${gatewayReason})`;
  const claude = `Code: ${client("code")} / App: ${client("app")} / ${gateway}`;
  const shortStates = { configured: "set", restored: "restored", partially_preserved: "partial", preserved: "custom kept", not_installed: "not installed", configuration_unavailable: "unreadable" };
  return { catalogs, claude, sourceLines, claudeLines: [`Claude Code: ${client("code")}`, `Claude App: ${client("app")}`, gateway],
    compactSources: [`Lists ${count} / ${githubFound ? catalog("GitHub", github) : "GitHub not checked"}`, m365Found ? catalog("M365", ms.models) : `M365 ${m365State}`],
    compactClaude: [`Code: ${shortStates[ms?.claude?.clients?.code] || "unchecked"} / App: ${shortStates[ms?.claude?.clients?.app] || "unchecked"}`,
      ms?.claude?.gateway === "running" ? "Claude service: running" : `Claude service: off (${gatewayReason})`],
    warning: Object.values(ms?.claude?.clients || {}).includes("configuration_unavailable") };
}

export function providerStartupChecks(data) {
  const summary = providerStartupSummary(data);
  return `${startupCheck("info", "Sources", summary.catalogs)}\n${startupCheck(summary.warning ? "warn" : "info", "Claude", summary.claude)}`;
}

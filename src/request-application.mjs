const APPLICATIONS = new Set(["codex_app", "codex_cli", "codex", "claude_app", "claude_code", "claude", "gemini_app", "api"]);
const DECLARED = new Map([["codex-app", "codex_app"], ["codex-cli", "codex_cli"], ["codex", "codex"], ["claude-app", "claude_app"], ["claude-code", "claude_code"]]);
const ORIGINATORS = new Map([["codex desktop", "codex_app"], ["codex_desktop", "codex_app"], ["codex_app", "codex_app"], ["codex_cli_rs", "codex_cli"], ["codex_exec", "codex_cli"], ["codex-cli", "codex_cli"], ["codex", "codex"], ["codex_vscode", "codex"]]);
const hint = value => typeof value === "string" && value.length <= 80 ? value.trim().toLowerCase() : "";
const boundedHeader = (value, maxLength) => typeof value === "string"
  && value.trim().length > 0 && value.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(value);

export function hostedCodexAttribution(headers = {}) {
  const marker = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);
  if (!marker(headers["x-codex-window-id"]) || !marker(headers["x-codex-turn-metadata"])) return undefined;
  for (const value of [headers.originator, headers["user-agent"]]) {
    const source = typeof value === "string" && value.length <= 512 ? value.trim().toLowerCase() : "";
    const name = /^(t3 code|t3code|claude code)(?:\/\d[^\s]*?(?:\s|$)|$)/.exec(source)?.[1];
    if (name) return { request_host: name === "claude code" ? "claude_code" : "t3_code", execution_engine: "codex" };
  }
  return undefined;
}

export function requestApplication(headers = {}, fallback = "api") {
  const declared = DECLARED.get(hint(headers?.["x-ccdx-client"]));
  if (declared) return declared;
  // These are client-reported presentation hints, never routing or auth evidence.
  const originator = ORIGINATORS.get(hint(headers?.originator));
  if (originator) return originator;
  // Accept only a known, versioned Codex agent prefix, never a substring match.
  const agent = headers?.["user-agent"];
  const prefix = typeof agent === "string" && agent.length <= 512
    ? /^(codex desktop|codex_desktop|codex_app|codex_cli_rs|codex_exec|codex-cli|codex_vscode|codex)\/\d[\w.+-]{0,63}(?:\s|$)/i.exec(agent)?.[1] : null;
  const matched = ORIGINATORS.get(hint(prefix));
  if (matched) return matched;
  const fallbackApp = APPLICATIONS.has(fallback)
    ? fallback
    : typeof fallback === "string" && (fallback === "/anthropic" || fallback.startsWith("/anthropic/"))
      ? "claude"
      : "api";
  if (boundedHeader(headers?.["anthropic-version"], 80) || boundedHeader(headers?.["anthropic-beta"], 4096)) {
    return fallbackApp === "claude_app" || fallbackApp === "claude_code" ? fallbackApp : "claude";
  }
  return fallbackApp;
}

export function applicationLabel(value) {
  return APPLICATIONS.has(value) ? value : "api";
}

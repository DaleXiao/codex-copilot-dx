import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { atomicWriteFileIfChangedSync } from "./atomic-file.mjs";
import { parseAdapterAddressOptions } from "./cli-options.mjs";
import { checkRunningAdapter } from "./running-adapter.mjs";

const execFileAsync = promisify(execFile);

export const SERVICE_LABEL = "dev.codex-copilot-dx.service";
const DEFAULT_CLI_ENTRY = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
const STANDARD_DARWIN_PATHS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export function isDaemonMode(cli, env = process.env) {
  return cli?.daemon === true || /^(1|true|yes)$/i.test(String(env?.CCDX_DAEMON || "").trim());
}

export function launchAgentPath({ home = os.homedir() } = {}) {
  return path.join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

export function serviceLogPaths({ home = os.homedir() } = {}) {
  const dir = path.join(home, ".local", "share", "codex-copilot-dx", "logs");
  return {
    dir,
    stdout: path.join(dir, "service.out.log"),
    stderr: path.join(dir, "service.err.log"),
  };
}

export function launchdDomain({ uid = typeof process.getuid === "function" ? process.getuid() : null } = {}) {
  if (!Number.isSafeInteger(uid) || uid < 0) {
    throw Object.assign(new Error("Could not determine macOS user domain for launchd"), { code: "ccdx_service_uid_unavailable" });
  }
  return `gui/${uid}`;
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildDaemonPath(nodePath, env = process.env) {
  const entries = [];
  const add = entry => {
    const trimmed = String(entry || "").trim();
    if (trimmed && !entries.includes(trimmed)) entries.push(trimmed);
  };
  add(path.dirname(nodePath));
  for (const segment of String(env?.PATH || "").split(":")) add(segment);
  for (const segment of STANDARD_DARWIN_PATHS) add(segment);
  return entries.join(":");
}

export function buildServiceEnvironment({ nodePath = process.execPath, env = process.env } = {}) {
  const vars = {
    CCDX_DAEMON: "1",
    CCDX_TERMINAL_ANIMATION: "0",
    PATH: buildDaemonPath(nodePath, env),
  };
  const address = parseAdapterAddressOptions(env);
  if (String(env?.ADAPTER_HOST || "").trim()) vars.ADAPTER_HOST = address.adapterHost;
  if (String(env?.ADAPTER_PORT || "").trim()) vars.ADAPTER_PORT = String(address.adapterPort);
  if (env?.CCDX_CODEX_VISUALIZE === "1") vars.CCDX_CODEX_VISUALIZE = "1";
  return vars;
}

export function renderLaunchAgentPlist({
  label = SERVICE_LABEL,
  nodePath = process.execPath,
  cliEntry = DEFAULT_CLI_ENTRY,
  home = os.homedir(),
  env = process.env,
  logs = serviceLogPaths({ home }),
} = {}) {
  const programArgs = [path.resolve(nodePath), path.resolve(cliEntry), "start", "--no-browser", "--daemon"];
  const envVars = buildServiceEnvironment({ nodePath: programArgs[0], env });
  const envLines = Object.entries(envVars)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join("\n");
  const argLines = programArgs.map(arg => `    <string>${escapeXml(arg)}</string>`).join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argLines,
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    envLines,
    "  </dict>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(home)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>10</integer>",
    "  <key>ProcessType</key>",
    "  <string>Background</string>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logs.stdout)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logs.stderr)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function parseLaunchctlPrint(stdout = "") {
  const text = String(stdout || "");
  const pidMatch = /^\s*pid\s*=\s*(\d+)\s*$/m.exec(text);
  const stateMatch = /^\s*state\s*=\s*([a-zA-Z0-9 _-]+?)\s*$/m.exec(text);
  const exitMatch = /^\s*last exit code\s*=\s*(-?\d+)\s*$/m.exec(text);
  const pid = pidMatch ? Number(pidMatch[1]) : null;
  const state = stateMatch ? stateMatch[1].trim() : null;
  const lastExitCode = exitMatch ? Number(exitMatch[1]) : null;
  return {
    loaded: true,
    running: Number.isSafeInteger(pid) && pid > 0,
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    state,
    lastExitCode: Number.isSafeInteger(lastExitCode) ? lastExitCode : null,
  };
}

function assertDarwin(platform) {
  if (platform !== "darwin") {
    throw Object.assign(
      new Error("Background service management (ccdx service) is currently supported on macOS (launchd) only."),
      { code: "ccdx_service_unsupported_platform" },
    );
  }
}

function isLaunchctlNotFound(error) {
  const details = `${error?.stderr || ""}\n${error?.stdout || ""}\n${error?.message || ""}`;
  return /Could not find service|No such process|service cannot load|Input\/output error/i.test(details)
    && (error?.code === 3 || error?.code === 113 || /Could not find service/i.test(details));
}

async function runLaunchctl(args, exec) {
  return exec("/bin/launchctl", args, { encoding: "utf8", timeout: 10000, maxBuffer: 256 * 1024 });
}

async function inspectLaunchdJob({ domain, label, exec }) {
  try {
    const { stdout } = await runLaunchctl(["print", `${domain}/${label}`], exec);
    return parseLaunchctlPrint(stdout);
  } catch (error) {
    if (isLaunchctlNotFound(error)) {
      return { loaded: false, running: false, pid: null, state: "unloaded", lastExitCode: null };
    }
    throw Object.assign(
      new Error(`launchctl print failed: ${(error?.stderr || error?.message || "unknown error").trim()}`),
      { code: "ccdx_service_launchctl_failed" },
    );
  }
}

async function bootoutLaunchdJob({ domain, label, exec }) {
  try {
    await runLaunchctl(["bootout", `${domain}/${label}`], exec);
    return true;
  } catch (error) {
    if (isLaunchctlNotFound(error)) return false;
    throw Object.assign(
      new Error(`launchctl bootout failed: ${(error?.stderr || error?.message || "unknown error").trim()}`),
      { code: "ccdx_service_launchctl_failed" },
    );
  }
}

export async function inspectServiceDaemon({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  uid,
  host,
  port,
  label = SERVICE_LABEL,
  exec = execFileAsync,
  probeAdapter = checkRunningAdapter,
} = {}) {
  const address = parseAdapterAddressOptions(env);
  const effectiveHost = host || address.adapterHost;
  const effectivePort = port ?? address.adapterPort;
  const logs = serviceLogPaths({ home });
  if (platform !== "darwin") {
    return {
      supported: false,
      platform,
      label,
      plist_path: null,
      installed: false,
      loaded: false,
      running: false,
      pid: null,
      state: "unsupported",
      last_exit_code: null,
      logs,
      listening: false,
      base_url: `http://${effectiveHost === "::1" ? "[::1]" : effectiveHost}:${effectivePort}`,
      version: null,
      managed_by_launchd: false,
    };
  }
  const plistPath = launchAgentPath({ home });
  const installed = fs.existsSync(plistPath);
  const domain = launchdDomain({ uid });
  const job = await inspectLaunchdJob({ domain, label, exec });
  const runningAdapter = await probeAdapter({ host: effectiveHost, port: effectivePort }).catch(() => ({ ok: false }));
  const listening = runningAdapter?.ok === true || runningAdapter?.incompatible === true;
  return {
    supported: true,
    platform,
    label,
    plist_path: plistPath,
    installed,
    loaded: job.loaded,
    running: job.running,
    pid: job.pid,
    state: job.state,
    last_exit_code: job.lastExitCode,
    logs,
    listening,
    base_url: runningAdapter?.baseUrl || `http://${effectiveHost === "::1" ? "[::1]" : effectiveHost}:${effectivePort}`,
    version: runningAdapter?.data?.version || null,
    managed_by_launchd: job.running && listening,
  };
}

export async function installServiceDaemon({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  uid,
  host,
  port,
  nodePath = process.execPath,
  cliEntry = DEFAULT_CLI_ENTRY,
  label = SERVICE_LABEL,
  exec = execFileAsync,
  probeAdapter = checkRunningAdapter,
} = {}) {
  assertDarwin(platform);
  const domain = launchdDomain({ uid });
  const plistPath = launchAgentPath({ home });
  const logs = serviceLogPaths({ home });
  const address = parseAdapterAddressOptions(env);
  const effectiveHost = host || address.adapterHost;
  const effectivePort = port ?? address.adapterPort;

  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.mkdirSync(logs.dir, { recursive: true, mode: 0o700 });
  const xml = renderLaunchAgentPlist({ label, nodePath, cliEntry, home, env, logs });
  const beforeJob = await inspectLaunchdJob({ domain, label, exec });
  const changed = atomicWriteFileIfChangedSync(plistPath, xml, { mode: 0o644 });

  if (beforeJob.loaded) {
    if (changed || !beforeJob.running) {
      await bootoutLaunchdJob({ domain, label, exec });
      await runLaunchctl(["bootstrap", domain, plistPath], exec);
      const after = await inspectServiceDaemon({ platform, home, env, uid, host: effectiveHost, port: effectivePort, label, exec, probeAdapter });
      return { action: "install", status: "reloaded", changed, ...after };
    }
    const after = await inspectServiceDaemon({ platform, home, env, uid, host: effectiveHost, port: effectivePort, label, exec, probeAdapter });
    return { action: "install", status: "already_installed", changed: false, ...after };
  }

  const existing = await probeAdapter({ host: effectiveHost, port: effectivePort }).catch(() => ({ ok: false }));
  if (existing?.ok === true || existing?.incompatible === true) {
    const after = await inspectServiceDaemon({ platform, home, env, uid, host: effectiveHost, port: effectivePort, label, exec, probeAdapter });
    return {
      action: "install",
      status: "installed_pending_stop",
      changed,
      message: `LaunchAgent installed at ${plistPath}, but an unmanaged CCDX service is already listening on ${after.base_url}. Stop it, then run 'ccdx service start'.`,
      ...after,
    };
  }

  await runLaunchctl(["bootstrap", domain, plistPath], exec);
  const after = await inspectServiceDaemon({ platform, home, env, uid, host: effectiveHost, port: effectivePort, label, exec, probeAdapter });
  return { action: "install", status: "installed_and_started", changed, ...after };
}

export async function uninstallServiceDaemon({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  uid,
  label = SERVICE_LABEL,
  exec = execFileAsync,
} = {}) {
  assertDarwin(platform);
  const domain = launchdDomain({ uid });
  const plistPath = launchAgentPath({ home });
  const existed = fs.existsSync(plistPath);
  const unloaded = await bootoutLaunchdJob({ domain, label, exec });
  if (existed) fs.rmSync(plistPath, { force: true });
  return {
    action: "uninstall",
    status: existed || unloaded ? "uninstalled" : "not_installed",
    label,
    plist_path: plistPath,
    installed: false,
    loaded: false,
    running: false,
    logs: serviceLogPaths({ home }),
  };
}

export async function startServiceDaemon({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  uid,
  host,
  port,
  label = SERVICE_LABEL,
  exec = execFileAsync,
  probeAdapter = checkRunningAdapter,
} = {}) {
  assertDarwin(platform);
  const domain = launchdDomain({ uid });
  const plistPath = launchAgentPath({ home });
  const address = parseAdapterAddressOptions(env);
  const effectiveHost = host || address.adapterHost;
  const effectivePort = port ?? address.adapterPort;
  if (!fs.existsSync(plistPath)) {
    throw Object.assign(
      new Error("CCDX LaunchAgent is not installed. Run 'ccdx service install' first."),
      { code: "ccdx_service_not_installed" },
    );
  }
  const job = await inspectLaunchdJob({ domain, label, exec });
  if (job.loaded && job.running) {
    const after = await inspectServiceDaemon({ platform, home, env, uid, host: effectiveHost, port: effectivePort, label, exec, probeAdapter });
    return { action: "start", status: "already_running", ...after };
  }
  if (job.loaded) {
    await runLaunchctl(["kickstart", "-k", `${domain}/${label}`], exec);
  } else {
    const existing = await probeAdapter({ host: effectiveHost, port: effectivePort }).catch(() => ({ ok: false }));
    if (existing?.ok === true || existing?.incompatible === true) {
      throw Object.assign(
        new Error(`Another CCDX process is already listening on ${existing.baseUrl || `http://${effectiveHost}:${effectivePort}`}. Stop it before starting the LaunchAgent service.`),
        { code: "ccdx_service_port_in_use" },
      );
    }
    await runLaunchctl(["bootstrap", domain, plistPath], exec);
  }
  const after = await inspectServiceDaemon({ platform, home, env, uid, host: effectiveHost, port: effectivePort, label, exec, probeAdapter });
  return { action: "start", status: "started", ...after };
}

export async function stopServiceDaemon({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  uid,
  host,
  port,
  label = SERVICE_LABEL,
  exec = execFileAsync,
  probeAdapter = checkRunningAdapter,
} = {}) {
  assertDarwin(platform);
  const domain = launchdDomain({ uid });
  const address = parseAdapterAddressOptions(env);
  const effectiveHost = host || address.adapterHost;
  const effectivePort = port ?? address.adapterPort;
  const job = await inspectLaunchdJob({ domain, label, exec });
  if (!job.loaded) {
    const after = await inspectServiceDaemon({ platform, home, env, uid, host: effectiveHost, port: effectivePort, label, exec, probeAdapter });
    return { action: "stop", status: "not_running", ...after };
  }
  await bootoutLaunchdJob({ domain, label, exec });
  const after = await inspectServiceDaemon({ platform, home, env, uid, host: effectiveHost, port: effectivePort, label, exec, probeAdapter });
  return { action: "stop", status: "stopped", ...after };
}

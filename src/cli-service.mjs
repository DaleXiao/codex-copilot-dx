import { status } from "./status.mjs";
import {
  inspectServiceDaemon,
  installServiceDaemon,
  startServiceDaemon,
  stopServiceDaemon,
  uninstallServiceDaemon,
} from "./service-daemon.mjs";

function formatServiceOutput(result) {
  if (result.supported === false) {
    return status("warn", `Background service management is not supported on ${result.platform} (macOS launchd only).`);
  }
  if (result.action === "install") {
    if (result.status === "installed_pending_stop") {
      return [
        status("warn", result.message),
        status("info", `Logs: ${result.logs.stdout}`),
      ].join("\n");
    }
    const verb = result.status === "reloaded" ? "Reloaded" : result.status === "already_installed" ? "Already installed" : "Installed and started";
    return [
      status("ok", `${verb} LaunchAgent (${result.label})`),
      status("info", `Plist: ${result.plist_path}`),
      status("info", `Logs: ${result.logs.stdout} | ${result.logs.stderr}`),
    ].join("\n");
  }
  if (result.action === "uninstall") {
    return result.status === "uninstalled"
      ? status("ok", `Uninstalled LaunchAgent (${result.label}). Saved settings and logs were kept.`)
      : status("info", `LaunchAgent (${result.label}) is not installed.`);
  }
  if (result.action === "start") {
    return result.status === "already_running"
      ? status("ok", `LaunchAgent (${result.label}) is already running${result.pid ? ` (PID ${result.pid})` : ""}.`)
      : status("ok", `Started LaunchAgent (${result.label})${result.pid ? ` (PID ${result.pid})` : ""}.`);
  }
  if (result.action === "stop") {
    return result.status === "not_running"
      ? status("info", `LaunchAgent (${result.label}) is not running.`)
      : status("ok", `Stopped LaunchAgent (${result.label}).`);
  }
  const lines = [
    status(result.running ? "ok" : result.installed ? "info" : "warn",
      `LaunchAgent (${result.label}): ${result.running ? `running (PID ${result.pid})` : result.installed ? `installed (${result.state || "stopped"})` : "not installed"}`),
    status(result.listening ? "ok" : "info",
      result.listening
        ? `Gateway: listening on ${result.base_url}${result.version ? ` (v${result.version})` : ""}${result.managed_by_launchd ? " [LaunchAgent]" : " [external process]"}`
        : `Gateway: not listening on ${result.base_url}`),
  ];
  if (result.plist_path) lines.push(status("info", `Plist: ${result.plist_path}`));
  if (result.logs?.stdout) lines.push(status("info", `Logs: ${result.logs.stdout}`));
  return lines.join("\n");
}

export async function runServiceCommand({
  action = "status",
  outputFormat,
  host,
  port,
  platform,
  home,
  env,
  uid,
  nodePath,
  cliEntry,
  exec,
  probeAdapter,
} = {}) {
  const options = { host, port, platform, home, env, uid, nodePath, cliEntry, exec, probeAdapter };
  let result;
  if (action === "status") result = await inspectServiceDaemon(options);
  else if (action === "install") result = await installServiceDaemon(options);
  else if (action === "uninstall") result = await uninstallServiceDaemon(options);
  else if (action === "start") result = await startServiceDaemon(options);
  else if (action === "stop") result = await stopServiceDaemon(options);
  else throw new Error(`Unknown service action: ${action}`);
  return {
    result,
    output: outputFormat === "json" ? JSON.stringify(result) : formatServiceOutput(result),
  };
}

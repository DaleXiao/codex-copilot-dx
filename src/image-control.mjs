import { randomUUID } from "node:crypto";
import { adapterBaseUrl, ADAPTER_PROTOCOL_VERSION } from "./running-adapter.mjs";
import { inspectImageHostLauncher } from "./codex-image-host-launch.mjs";
import { resolveImageDockView } from "./codex-image-dock.mjs";
import { imageSetupSummary } from "./image-setup.mjs";
import { readBoundedResponseText } from "./upstream-body.mjs";
import { controlCodexLaunch } from "./codex-launch-control.mjs";

export async function checkImageConnection({ host = "127.0.0.1", port = 2026, fetchImpl = fetch } = {}) {
  const nonce = randomUUID();
  try {
    const response = await fetchImpl(adapterBaseUrl(host, port) + "/_ccdx/health?nonce=" + nonce,
      { redirect: "error", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(2000) });
    const value = JSON.parse(await readBoundedResponseText(response, { maxBytes: 8192, label: "Local image check" }));
    return { state: response.ok && value.name === "codex-copilot-dx" && value.ok === true && value.nonce === nonce
      && value.protocol_version === ADAPTER_PROTOCOL_VERSION ? "verified" : "identity_mismatch", scope: "node_loopback", app_path: "unconfirmed" };
  } catch { return { state: "unreachable", scope: "node_loopback", app_path: "unconfirmed" }; }
}

export async function controlImage(operation, { connection = checkImageConnection, readSummary = imageSetupSummary, inspectLauncher = inspectImageHostLauncher, dock, ...options } = {}) {
  if (!["check", "repair", "open", "focus", "restart"].includes(operation)) throw new Error("Unknown image control");
  if (operation === "check") {
    const checked = await controlCodexLaunch("check", { ...options, readSummary, intent: "image" });
    const summary = readSummary({ ...options, models: options.models || [] });
    const launcher = inspectLauncher(options);
    const runtime = options.state?.snapshot();
    const dockStatus = dock ? resolveImageDockView(await dock.action("status").catch(() => dock.snapshot()), runtime) : undefined;
    return { status: "checked", connection: await connection({ host: options.host, port: options.port }),
      launcher_present: launcher.exists, launcher, ...(dockStatus ? { dock: dockStatus } : {}), runtime, app: checked.app, ...summary };
  }
  return controlCodexLaunch(operation, { ...options, readSummary, intent: "image" });
}

// Runtime evidence only. No prompts, image paths, credentials or raw chat IDs.
export function createImageHostState({
  now = Date.now,
  alive = pid => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
} = {}) {
  const hosts = new Map();
  return {
    report(value) {
      if (!value || Object.keys(value).some(key => !["id", "pid", "event", "thread", "source"].includes(key))
        || !/^[a-f0-9-]{36}$/.test(value.id || "") || !Number.isSafeInteger(value.pid) || value.pid < 1
        || !["connected", "registered", "generated", "failed", "closed"].includes(value.event)
        || value.thread !== undefined && !/^[a-f0-9]{32}$/.test(value.thread)
        || value.source !== undefined && !["session", "ccdx_launch"].includes(value.source)) throw new Error("Invalid image host evidence");
      const previous = hosts.get(value.id);
      if (previous && (previous.pid !== value.pid || (previous.source && value.source && previous.source !== value.source))) {
        throw new Error("Image host identity changed");
      }
      const host = previous || { id: value.id, pid: value.pid, connected: false, threads: [] };
      if (value.source !== undefined) host.source = value.source;
      // A later tool event also proves this host is live, including when CCDX
      // restarted after the host's initial connection report.
      if (["connected", "registered", "generated", "failed"].includes(value.event)) host.connected = true;
      if (value.event === "closed") host.connected = false;
      if (value.event === "registered" && value.thread && !host.threads.includes(value.thread)) {
        host.threads = [...host.threads, value.thread].slice(-32);
      }
      host.event = value.event;
      host.updated_at = now();
      hosts.delete(value.id);
      hosts.set(value.id, host);
      if (hosts.size > 16) hosts.delete(hosts.keys().next().value);
    },
    exportState() {
      return [...hosts.values()]
        .filter(host => host.connected && alive(host.pid))
        .map(host => ({
          id: host.id,
          pid: host.pid,
          connected: true,
          threads: [...host.threads],
          event: host.event,
          updated_at: host.updated_at,
          ...(host.source ? { source: host.source } : {}),
        }));
    },
    importState(values) {
      if (!Array.isArray(values)) return;
      for (const entry of values) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        if (!/^[a-f0-9-]{36}$/.test(entry.id || "") || !Number.isSafeInteger(entry.pid) || entry.pid < 1) continue;
        if (entry.connected !== true || !alive(entry.pid)) continue;
        if (!["connected", "registered", "generated", "failed"].includes(entry.event)) continue;
        const source = entry.source === "session" || entry.source === "ccdx_launch" ? entry.source : undefined;
        const threads = Array.isArray(entry.threads)
          ? [...new Set(entry.threads.filter(id => typeof id === "string" && /^[a-f0-9]{32}$/.test(id)))].slice(-32)
          : [];
        const updatedAt = Number.isSafeInteger(entry.updated_at) ? entry.updated_at : now();
        const existing = hosts.get(entry.id);
        if (existing) {
          if (existing.pid !== entry.pid || (existing.source && source && existing.source !== source)) continue;
          if (!existing.source && source) existing.source = source;
          if ((existing.updated_at || 0) >= updatedAt) {
            existing.threads = [...new Set([...threads, ...existing.threads])].slice(-32);
            continue;
          }
          existing.connected = true;
          existing.threads = [...new Set([...existing.threads, ...threads])].slice(-32);
          existing.event = entry.event;
          existing.updated_at = updatedAt;
          continue;
        }
        hosts.set(entry.id, {
          id: entry.id,
          pid: entry.pid,
          connected: true,
          threads,
          event: entry.event,
          updated_at: updatedAt,
          ...(source ? { source } : {}),
        });
        if (hosts.size > 16) hosts.delete(hosts.keys().next().value);
      }
    },
    snapshot() {
      const values = [...hosts.values()].map(host => ({
        ...host,
        threads: [...host.threads],
        connected: host.connected && alive(host.pid),
      }));
      const connected = values.filter(host => host.connected);
      const sessionConnected = connected.filter(host => host.source === "session");
      return {
        connected: connected.length > 0,
        tool_registration: connected.some(host => host.threads.length) ? "observed" : "unconfirmed",
        dock_connected: sessionConnected.length > 0,
        dock_tool_registration: sessionConnected.some(host => host.threads.length) ? "observed" : "unconfirmed",
        hosts: values,
      };
    },
  };
}

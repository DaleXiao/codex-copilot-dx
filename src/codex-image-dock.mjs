import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { atomicWriteFileSync } from "./atomic-file.mjs";
import { imageHostLauncherPath, inspectImageHostLauncher, prepareImageHostLaunch } from "./codex-image-host-launch.mjs";

const execute = promisify(execFile), label = "com.ccdx.image-host", key = "CODEX_CLI_PATH";
const hash = text => createHash("sha256").update(text).digest("hex");
const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const xml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function resolveImageDockView(dock, runtime) {
  if (!dock) return dock;
  if (dock.saved && dock.state === "pending_reopen") {
    const hasSessionHost = Array.isArray(runtime?.hosts)
      ? runtime.hosts.some(host => host?.connected === true && host.source === "session")
      : runtime?.dock_connected === true;
    if (hasSessionHost) {
      const observed = Array.isArray(runtime?.hosts)
        ? runtime.hosts.some(host => host?.connected === true && host.source === "session" && Array.isArray(host.threads) && host.threads.length > 0)
        : runtime?.dock_tool_registration === "observed";
      return {
        ...dock,
        state: "connected",
        tool_registration: observed ? "observed" : "unconfirmed",
      };
    }
  }
  return dock;
}

export function imageDockPaths(options = {}) {
  const directory = path.dirname(imageHostLauncherPath(options));
  return {
    wrapper: imageHostLauncherPath(options),
    state: path.join(directory, "dock.json"),
    script: path.join(directory, "restore-dock.sh"),
    agent: path.join(options.home || os.homedir(), "Library", "LaunchAgents", label + ".plist"),
  };
}

export function createImageDockControl({
  platform = process.platform,
  exec = execute,
  prepare = prepareImageHostLaunch,
  inspectLauncher = inspectImageHostLauncher,
  uid = () => process.getuid(),
  ...options
} = {}) {
  const paths = imageDockPaths(options);
  let observed = null, serial = Promise.resolve();

  const read = () => {
    if (!fs.existsSync(paths.state)) return null;
    const state = JSON.parse(fs.readFileSync(paths.state, "utf8"));
    if (state.version !== 1 || state.wrapper !== paths.wrapper || state.previous !== null
      || typeof state.agentHash !== "string" || typeof state.scriptHash !== "string") {
      throw new Error("Dock setup ownership is unreadable; existing settings were preserved");
    }
    return state;
  };

  const buildDockFiles = () => {
    const script = "#!/bin/sh\n# CCDX Dock image host\n"
      + `current=$(/bin/launchctl getenv ${key} 2>/dev/null || :)\n`
      + `if [ -n "$current" ] && [ "$current" != ${quote(paths.wrapper)} ]; then exit 0; fi\n`
      + `if ${quote(paths.wrapper)} --ccdx-host-check >/dev/null 2>&1; then\n`
      + `  /bin/launchctl setenv ${key} ${quote(paths.wrapper)}\n`
      + `elif [ "$current" = ${quote(paths.wrapper)} ]; then\n`
      + `  /bin/launchctl unsetenv ${key}\n`
      + "fi\n";
    const agent = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
      + `<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/bin/sh</string><string>${xml(paths.script)}</string></array><key>RunAtLoad</key><true/></dict></plist>\n`;
    return { script, agent };
  };

  const fileExists = file => {
    try { fs.lstatSync(file); return true; }
    catch (error) { return error.code !== "ENOENT"; }
  };

  const matchesExactFile = (file, expected) => {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size !== Buffer.byteLength(expected, "utf8")) return false;
      return fs.readFileSync(file, "utf8") === expected;
    } catch {
      return false;
    }
  };

  const inspectOrphans = () => {
    const agentExists = fileExists(paths.agent);
    const scriptExists = fileExists(paths.script);
    if (!agentExists && !scriptExists) return { present: false, owned: false };
    const expected = buildDockFiles();
    const ownedAgent = !agentExists || matchesExactFile(paths.agent, expected.agent);
    const ownedScript = !scriptExists || matchesExactFile(paths.script, expected.script);
    return { present: true, owned: ownedAgent && ownedScript };
  };

  const owned = state => [
    [paths.agent, state.agentHash],
    [paths.script, state.scriptHash],
  ].every(([file, digest]) => {
    try {
      const stat = fs.lstatSync(file);
      return stat.isFile() && hash(fs.readFileSync(file, "utf8")) === digest;
    } catch (error) {
      return error.code === "ENOENT";
    }
  });

  const launchctl = async args => {
    const result = await exec("/bin/launchctl", args, { encoding: "utf8", timeout: 3000, maxBuffer: 65536 });
    return String(result?.stdout ?? result).trim();
  };

  async function current() {
    try { return await launchctl(["getenv", key]); }
    catch (error) {
      if (error.code === 1 && !String(error.stderr || "").trim()) return "";
      throw new Error("Could not read the GUI session environment");
    }
  }

  async function context() {
    if (await launchctl(["managername"]) !== "Aqua" || await launchctl(["manageruid"]) !== String(uid())) {
      throw new Error("Dock setup requires this user's graphical login session");
    }
  }

  function inspectWrapper() {
    try { return inspectLauncher({ ...options, platform }); }
    catch { return { applicable: platform === "darwin", exists: fs.existsSync(paths.wrapper), owned: false, valid: false, host_check: false, status: "unreadable" }; }
  }

  function snapshot() {
    if (platform !== "darwin") return { supported: false, saved: false, state: "unsupported", tool_registration: "unconfirmed" };
    try {
      const state = read();
      if (!state) {
        const orphans = inspectOrphans();
        const orphanState = orphans.present ? (orphans.owned ? "needs_repair" : "conflict") : null;
        return {
          supported: true,
          saved: false,
          state: observed === "conflict" || orphanState === "conflict" ? "conflict" : orphanState || observed || "disabled",
          tool_registration: "unconfirmed",
        };
      }
      const launcher = inspectWrapper();
      const conflict = !owned(state) || (launcher.exists && !launcher.owned) || observed === "conflict";
      const needsRepair = !fs.existsSync(paths.agent) || !fs.existsSync(paths.script)
        || !launcher.valid || launcher.host_check === false;
      return {
        supported: true,
        saved: true,
        state: conflict ? "conflict" : needsRepair ? "needs_repair" : observed || "unconfirmed",
        tool_registration: "unconfirmed",
      };
    } catch {
      return { supported: true, saved: true, state: "unreadable", tool_registration: "unconfirmed" };
    }
  }

  async function apply(operation) {
    if (platform !== "darwin") throw new Error("Dock image setup is available on macOS only");
    if (!["status", "enable", "disable", "repair"].includes(operation)) throw new Error("Unknown Dock image operation");
    await context();
    const state = read(), value = await current();
    const orphans = state ? null : inspectOrphans();
    if (operation === "status") {
      observed = !state
        ? (value && (!orphans.owned || value !== paths.wrapper)) || (orphans.present && !orphans.owned)
          ? "conflict"
          : orphans.present ? "needs_repair" : "disabled"
        : value && value !== paths.wrapper ? "conflict"
          : value === paths.wrapper ? "pending_reopen" : "needs_repair";
      if (state && owned(state) && observed === "pending_reopen") {
        const launcher = inspectWrapper();
        if (launcher.exists && !launcher.owned) observed = "conflict";
        else if (!launcher.valid || launcher.host_check === false) observed = "needs_repair";
        else {
          try { await exec(paths.wrapper, ["--ccdx-host-check"], { timeout: 3000, maxBuffer: 4096 }); }
          catch { observed = "needs_repair"; }
        }
      }
      return snapshot();
    }
    if (state && !owned(state)) throw new Error("Dock setup files were changed externally; they were preserved");
    if (operation === "disable") {
      if (!state && !orphans.present) return snapshot();
      if (!state && !orphans.owned) throw new Error("Dock setup files were changed externally; they were preserved");
      // RunAtLoad is one-shot. Unload a job restored by an earlier login before removing its files.
      let loaded = false;
      try { await launchctl(["print", `gui/${uid()}/${label}`]); loaded = true; }
      catch (error) { if (error.code !== 113 && error.code !== 3) throw new Error("Could not check the saved login agent"); }
      if (loaded) {
        try { await launchctl(["bootout", `gui/${uid()}/${label}`]); }
        catch (error) { if (error.code !== 113 && error.code !== 3) throw error; }
      }
      if (value === paths.wrapper && await current() === paths.wrapper) {
        await launchctl(["unsetenv", key]);
        if (await current()) throw new Error("Could not restore the GUI session environment");
      }
      if (state) fs.rmSync(paths.state, { force: true });
      let removeError = null;
      for (const file of [paths.agent, paths.script]) {
        try { fs.rmSync(file, { force: true }); }
        catch (error) { if (!removeError) removeError = error; }
      }
      observed = null;
      if (removeError) throw removeError;
      return { ...snapshot(), external_value_preserved: Boolean(value && value !== paths.wrapper) };
    }
    if (operation === "repair" && !state) throw new Error("Enable Dock image setup before repairing it");
    if ((value && value !== paths.wrapper) || (!state && value && !orphans.owned)) {
      throw new Error("A custom Codex CLI path is already set in the GUI session; it was preserved");
    }
    if (!state && orphans.present && !orphans.owned) {
      throw new Error("Dock setup file ownership conflict; existing files were preserved");
    }
    const captureFile = file => {
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile()) return { tracked: true, original: { stat, bytes: fs.readFileSync(file) } };
        return { tracked: false, original: null };
      } catch (error) {
        if (error.code === "ENOENT") return { tracked: true, original: null };
        return { tracked: false, original: null };
      }
    };
    const restoreFile = (file, original, fallbackMode) => {
      if (!original) {
        if (!fileExists(file)) return;
        fs.rmSync(file, { force: true });
        return;
      }
      const targetMode = (original.stat.mode & 0o777) || fallbackMode;
      let stat = null;
      try { stat = fs.lstatSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (stat && stat.isFile()
        && stat.dev === original.stat.dev
        && stat.ino === original.stat.ino
        && stat.size === original.stat.size
        && stat.mtimeMs === original.stat.mtimeMs
        && fs.readFileSync(file).equals(original.bytes)) {
        if ((stat.mode & 0o777) !== targetMode) fs.chmodSync(file, targetMode);
        return;
      }
      atomicWriteFileSync(file, original.bytes, { mode: targetMode, preserveMode: false });
    };
    const originals = new Map();
    const wrapperStatus = inspectWrapper();
    if (!wrapperStatus.exists || wrapperStatus.owned) {
      const captured = captureFile(paths.wrapper);
      if (captured.tracked) originals.set(paths.wrapper, captured.original);
    }
    for (const file of [paths.agent, paths.script, paths.state]) {
      const captured = captureFile(file);
      if (captured.tracked) originals.set(file, captured.original);
    }
    let launch;
    try {
      launch = await prepare({ ...options, platform, persistent: true });
    } catch (error) {
      if (originals.has(paths.wrapper)) {
        try { restoreFile(paths.wrapper, originals.get(paths.wrapper), 0o700); } catch {}
      }
      throw error;
    }
    if (!launch || launch.env.CODEX_CLI_PATH !== paths.wrapper) {
      if (originals.has(paths.wrapper)) {
        try { restoreFile(paths.wrapper, originals.get(paths.wrapper), 0o700); } catch {}
      }
      throw new Error("The image host launcher could not be prepared");
    }
    try {
      const { script, agent } = buildDockFiles();
      for (const file of [paths.script, paths.agent]) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      if (await current() !== value) throw new Error("The GUI session environment changed during setup");
      atomicWriteFileSync(paths.script, script, { mode: 0o700 });
      atomicWriteFileSync(paths.state, JSON.stringify({
        version: 1,
        wrapper: paths.wrapper,
        previous: null,
        agentHash: hash(agent),
        scriptHash: hash(script),
      }) + "\n", { mode: 0o600 });
      atomicWriteFileSync(paths.agent, agent, { mode: 0o600 });
      await launchctl(["setenv", key, paths.wrapper]);
      if (await current() !== paths.wrapper) throw new Error("Dock session environment did not retain the image host path");
    } catch {
      try {
        if (await current() === paths.wrapper && value !== paths.wrapper) await launchctl(["unsetenv", key]);
        for (const [file, original] of originals) {
          restoreFile(file, original, file === paths.script || file === paths.wrapper ? 0o700 : 0o600);
        }
      } catch {
        throw new Error("Dock setup failed and rollback needs repair; inspect Dock image status");
      }
      throw new Error("Dock setup failed; previous settings were restored");
    }
    observed = "pending_reopen";
    return snapshot();
  }

  return {
    snapshot,
    action(operation) {
      const result = serial.then(() => apply(operation));
      serial = result.catch(() => {});
      return result;
    },
  };
}

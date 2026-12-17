import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inspectPackageUpdateEnvironment } from './package-update.mjs';
import { downloadRelease, createNpmReleaseFetch, protectInstallation, stableVersion, writePrivateLaunchers, privateUnixLauncher, remoteDownloadDenied, resolveNpmCliPath, runtimeVerificationScript } from './release-install.mjs';
import { inspectWindowsCommand } from './windows-command.mjs';
import { isVersionGreater } from './version.mjs';
import { readBoundedResponseText } from './upstream-body.mjs';
import { readBoundedFile, readBoundedFileSync } from './bounded-file.mjs';
import { atomicWriteFileSync } from './atomic-file.mjs';

const run = promisify(execFile);
export const NIGHTLY_IDLE_MS = 10 * 60 * 1000;
export function nightlyWindow(now) { return now.getHours() < 4; }
export function nightlyDay(now) { return `${now.getFullYear()}-${now.getMonth()+1}-${now.getDate()}`; }
export function eligiblePatch(current, release, now = Date.now()) {
  const version = stableVersion(release?.version), before = stableVersion(current), published = Date.parse(release?.published_at);
  return Boolean(before && version && isVersionGreater(version, before) && version.split('.').slice(0,2).join('.') === before.split('.').slice(0,2).join('.')
    && Number.isFinite(published) && now - published >= 24 * 60 * 60 * 1000);
}
export function installedUpdateEnvironment(options = {}) {
  const environment = inspectPackageUpdateEnvironment(options);
  if (environment.state !== 'matched') throw new Error('installation_not_owned');
  fs.accessSync(path.dirname(environment.target), fs.constants.W_OK);
  const platform = options.platform || process.platform;
  const windows = platform === 'win32';
  const cli = resolveNpmCliPath({ npm: environment.npm, env: options.env || process.env, platform, execPath: options.execPath });
  if (!cli) throw new Error('npm_unavailable');
  if (windows) {
    if (inspectWindowsCommand({ packageRoot: environment.target }).status !== 'ready') throw new Error('command_not_owned');
  } else {
    const privateInstall = options.env?.CCDX_PRIVATE_INSTALL_PREFIX || process.env.CCDX_PRIVATE_INSTALL_PREFIX;
    for (const name of ['ccdx']) {
      const file = path.join(environment.prefix,'bin',name);
      if (privateInstall && path.resolve(privateInstall) === path.resolve(environment.prefix)) {
        if (readBoundedFileSync(file,{encoding:'utf8',maxBytes:16384}) !== privateUnixLauncher({...environment,name})) throw new Error('command_not_owned');
      } else if (fs.realpathSync(file) !== fs.realpathSync(path.join(environment.target,'bin','cli.mjs'))) throw new Error('command_not_owned');
    }
  }
  return { ...environment, npmCli: cli };
}
export async function lookupNightlyRelease(fetchImpl, { signal } = {}) {
  const response = await fetchImpl('https://api.github.com/repos/DaleXiao/codex-copilot-dx/releases/latest', {
    signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(10000)]), redirect:'error',
    headers:{Accept:'application/vnd.github+json','User-Agent':'codex-copilot-dx'},
  });
  if (!response.ok) { await response.body?.cancel?.().catch(() => {});throw new Error('release_unavailable'); }
  const value = JSON.parse(await readBoundedResponseText(response,{maxBytes:128*1024,signal,label:'Release metadata'}));
  const version = stableVersion(value.tag_name);
  if (!version || value.draft !== false || value.prerelease !== false || !Number.isFinite(Date.parse(value.published_at))) throw new Error('release_invalid');
  return {version,published_at:value.published_at};
}
export async function verifyNightlyRuntime(target, version, { signal, brokerRequired = false } = {}) {
  const program = runtimeVerificationScript(target, version, { brokerRequired });
  await run(process.execPath,['-e',program],{signal,timeout:30000,maxBuffer:65536,windowsHide:true});
  const {stdout}=await run(process.execPath,[path.join(target,'bin/cli.mjs'),'version'],{signal,timeout:15000,maxBuffer:65536,windowsHide:true});
  if (!stdout.includes(`ccdx v${version} `)) throw new Error('command_version_invalid');
}
export function nightlyRuntimeRoot({home=os.homedir()}={}) { return path.join(home,'.local/share/codex-copilot-dx/runtime'); }

const RUNTIME_LEASE = '.ccdx-runtime-owner.json';
const RUNTIME_RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

function processPresent(pid, kill) {
  try { kill(pid, 0);return true; }
  catch (error) { return error?.code !== 'ESRCH'; }
}

export async function readProcessStartTime(pid, { platform = process.platform, exec = run, readFile = fs.promises.readFile, signal } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      if (end < 0) return null;
      const starttime = stat.slice(end + 1).trim().split(/\s+/)[19];
      return /^\d+$/.test(starttime || '') ? `linux:${starttime}` : null;
    }
    if (platform === 'darwin') {
      const { stdout } = await exec('/bin/ps', ['-ww', '-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 3000, maxBuffer: 4096, signal,
        env: { LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
      });
      const text = String(stdout || '').trim();
      if (!text) return null;
      const ms = Date.parse(`${text} UTC`);
      return Number.isFinite(ms) ? `darwin:${new Date(ms).toISOString()}` : null;
    }
    if (platform === 'win32') {
      const script = `try{[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().ToString('o')}catch{}`;
      const { stdout } = await exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', timeout: 3000, maxBuffer: 4096, windowsHide: true, signal,
      });
      const text = String(stdout || '').trim();
      return text && Number.isFinite(Date.parse(text)) ? `win32:${text}` : null;
    }
  } catch { /* Treat unreadable process metadata conservatively. */ }
  return null;
}

function startTimesDiffer(recorded, current) {
  const format = /^(linux):(\d+)$|^(darwin|win32):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,7}Z)$/;
  const before = typeof recorded === 'string' && format.exec(recorded);
  const after = typeof current === 'string' && format.exec(current);
  if (!before || !after || (before[1] ?? before[3]) !== (after[1] ?? after[3])) return false;
  if (before[1]) return BigInt(before[2]) !== BigInt(after[2]);
  const beforeMs = Date.parse(before[4]), afterMs = Date.parse(after[4]);
  if (!Number.isFinite(beforeMs) || !Number.isFinite(afterMs)) return false;
  return before[3] === 'win32' ? Math.abs(beforeMs - afterMs) > 1 : beforeMs !== afterMs;
}

async function leaseHolderPresent(pid, startedAt, { kill, readStartTime }) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (!processPresent(pid, kill)) return false;
  if (typeof startedAt !== 'string' || !startedAt || typeof readStartTime !== 'function') return true;
  let current;
  try { current = await readStartTime(pid); }
  catch { return true; }
  return !startTimesDiffer(startedAt, current);
}

function removeRuntimeDirectorySync(directory) {
  try {
    // Delete payload entries before the lease file so a Windows file lock
    // cannot leave an unowned directory behind without its lease metadata.
    for (const entry of fs.readdirSync(directory)) {
      if (entry === RUNTIME_LEASE) continue;
      fs.rmSync(path.join(directory, entry), RUNTIME_RM_OPTIONS);
    }
    fs.rmSync(directory, RUNTIME_RM_OPTIONS);
  } catch { /* Retain lease so pruneNightlyRuntimes can retry after locks clear. */ }
}

async function removeRuntimeDirectory(directory) {
  for (const entry of await fs.promises.readdir(directory)) {
    if (entry === RUNTIME_LEASE) continue;
    await fs.promises.rm(path.join(directory, entry), RUNTIME_RM_OPTIONS);
  }
  await fs.promises.rm(directory, RUNTIME_RM_OPTIONS);
}

async function findRuntimePayload(directory) {
  for (const relative of [
    ['codex-copilot-dx', 'package.json'],
    ['lib', 'node_modules', 'codex-copilot-dx', 'package.json'],
    ['node_modules', 'codex-copilot-dx', 'package.json'],
  ]) {
    const file = path.join(directory, ...relative);
    try { await fs.promises.access(file); return file; } catch {}
  }
  return null;
}

const LEGACY_UNOWNED_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const PRE_BOOT_MARGIN_MS = 60_000;

function tokenizeCommand(command, platform = process.platform) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) { current += ch; escaped = false; continue; }
    if (platform !== 'win32' && ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function isAbsolutePathForPlatform(value, platform = process.platform) {
  if (!value || typeof value !== 'string') return false;
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
  return path.isAbsolute(value);
}

function executableBasename(token, platform = process.platform) {
  if (!token) return '';
  const cleaned = platform === 'win32' ? token.replace(/\\/g, '/') : token;
  const base = path.posix.basename(cleaned).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

function isRelevantRuntimeCommand(command, platform = process.platform) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const lower = command.toLowerCase();
  if (lower.includes('codex-copilot-dx') || /\bccdx\b/.test(lower)) return true;
  const tokens = tokenizeCommand(command, platform);
  if (!tokens.length) return false;
  const runtimeBins = new Set(['node', 'nodejs', 'ccdx', 'codex-copilot-dx', 'npm', 'npx']);
  let idx = 0;
  if (executableBasename(tokens[0], platform) === 'env') {
    idx = 1;
    while (idx < tokens.length && (tokens[idx].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))) idx++;
  }
  return idx < tokens.length && runtimeBins.has(executableBasename(tokens[idx], platform));
}

async function readProcessCwds(pids, { platform = process.platform, exec = run, signal } = {}) {
  const cwds = new Map();
  const unique = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  const foreign = [];
  for (const pid of unique) {
    if (pid === process.pid) {
      try { cwds.set(pid, process.cwd()); } catch {}
    } else {
      foreign.push(pid);
    }
  }
  if (!foreign.length) return cwds;
  if (platform === 'linux') {
    await Promise.all(foreign.map(async pid => {
      try {
        const link = await fs.promises.readlink(`/proc/${pid}/cwd`);
        if (link) cwds.set(pid, link);
      } catch { /* Process exited or permission denied; leave unresolved to fail closed. */ }
    }));
    return cwds;
  }
  if (platform === 'darwin') {
    try {
      const { stdout } = await exec('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fn', '-p', foreign.join(',')], {
        encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 * 1024, signal,
        env: { LC_ALL: 'C', LANG: 'C' },
      });
      let currentPid = null;
      for (const line of String(stdout || '').split('\n')) {
        if (!line) continue;
        if (line[0] === 'p') {
          const parsed = Number(line.slice(1).trim());
          currentPid = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
        } else if (line[0] === 'n' && currentPid !== null) {
          const value = line.slice(1);
          if (value) cwds.set(currentPid, value);
        }
      }
    } catch { /* lsof unavailable or restricted; leave foreign CWDs unresolved to fail closed. */ }
  }
  return cwds;
}

export async function listActiveProcessCommands({ platform = process.platform, exec = run, readCwds = readProcessCwds, signal } = {}) {
  try {
    if (platform === 'darwin' || platform === 'linux') {
      const { stdout } = await exec(platform === 'darwin' ? '/bin/ps' : 'ps', ['-axww', '-o', 'pid=,args='], {
        encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024, signal,
        env: { LC_ALL: 'C', LANG: 'C' },
      });
      const entries = [];
      let seenSelf = false;
      for (const line of String(stdout || '').split('\n')) {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        const command = match[2];
        if (pid === process.pid) seenSelf = true;
        if (command) entries.push({ pid, command, cwd: null });
      }
      if (!seenSelf || entries.length === 0) return null;
      if (typeof readCwds === 'function') {
        const relevantPids = entries
          .filter(entry => isRelevantRuntimeCommand(entry.command, platform))
          .map(entry => entry.pid);
        if (relevantPids.length) {
          try {
            const cwds = await readCwds(relevantPids, { platform, exec, signal });
            if (cwds instanceof Map) {
              for (const entry of entries) {
                if (cwds.has(entry.pid)) entry.cwd = cwds.get(entry.pid);
              }
            }
          } catch { /* Leave CWDs null to fail closed for ambiguous relevant processes. */ }
        }
      }
      return entries;
    }
    if (platform === 'win32') {
      const script = "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }";
      const { stdout } = await exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, signal,
      });
      const entries = [];
      let seenSelf = false;
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const tab = line.indexOf('\t');
        if (tab <= 0) continue;
        const pid = Number(line.slice(0, tab).trim());
        if (pid === process.pid) seenSelf = true;
        const command = line.slice(tab + 1).trim();
        if (command) entries.push({ pid, command, cwd: pid === process.pid ? process.cwd() : null });
      }
      return seenSelf && entries.length > 0 ? entries : null;
    }
  } catch { /* Treat unreadable process tables conservatively. */ }
  return null;
}

function normalizePathForCompare(value, platform = process.platform) {
  const sep = platform === 'win32' ? '\\' : '/';
  const normalized = platform === 'win32' ? value.replace(/\//g, '\\') : value;
  const trimmed = normalized.length > 1 && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
  return (platform === 'darwin' || platform === 'win32') ? trimmed.toLowerCase() : trimmed;
}

function pathWithinRoots(candidate, roots, platform = process.platform) {
  if (!candidate || typeof candidate !== 'string') return false;
  const sep = platform === 'win32' ? '\\' : '/';
  const forms = [path.resolve(candidate)];
  try {
    const real = fs.realpathSync(candidate);
    if (real && !forms.includes(real)) forms.push(real);
  } catch { /* Candidate may not exist on this host (e.g. cross-platform test fixture). */ }
  for (const form of forms) {
    const target = normalizePathForCompare(form, platform);
    for (const root of roots) {
      if (target === root || target.startsWith(root + sep)) return true;
    }
  }
  return false;
}

const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-C', '--conditions', '--env-file', '--env-file-if-exists',
  '--redirect-warnings', '--diagnostic-dir', '--heapsnapshot-signal',
  '--max-old-space-size', '--title', '--input-type',
]);
const NODE_PATH_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists']);
const NODE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

function extractNodeScriptRefs(tokens, platform = process.platform) {
  let idx = 0;
  if (executableBasename(tokens[0], platform) === 'env') {
    idx = 1;
    while (idx < tokens.length && (tokens[idx].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))) idx++;
  }
  const bin = idx < tokens.length ? executableBasename(tokens[idx], platform) : '';
  const refs = [];
  let hasEval = false;
  let entryScript = null;
  if (bin === 'node' || bin === 'nodejs') {
    idx++;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === '--') { idx++; break; }
      if (tok === '-') { hasEval = true; idx++; break; }
      if (NODE_EVAL_FLAGS.has(tok)) { hasEval = true; idx += 2; continue; }
      const eq = tok.indexOf('=');
      if (tok.startsWith('-') && eq > 0) {
        const flag = tok.slice(0, eq), val = tok.slice(eq + 1);
        if (NODE_EVAL_FLAGS.has(flag)) hasEval = true;
        else if (NODE_PATH_FLAGS.has(flag) && val) refs.push(val);
        idx++;
        continue;
      }
      if (NODE_VALUE_FLAGS.has(tok)) {
        const val = tokens[idx + 1];
        if (NODE_PATH_FLAGS.has(tok) && val) refs.push(val);
        idx += 2;
        continue;
      }
      if (tok.startsWith('-')) { idx++; continue; }
      entryScript = tok;
      refs.push(tok);
      idx++;
      break;
    }
    for (; idx < tokens.length; idx++) {
      const tok = tokens[idx];
      if (tok && !tok.startsWith('-')) refs.push(tok);
    }
    return { isNode: true, bin, hasEval, entryScript, refs };
  }
  // For ccdx / codex-copilot-dx / npm / npx wrappers, collect non-flag path tokens.
  for (let i = idx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.startsWith('-')) continue;
    refs.push(tok);
  }
  return { isNode: false, bin, hasEval, entryScript: tokens[idx] || null, refs };
}

function processCommandsUseDirectory(commands, directory, platform = process.platform) {
  const rawRoots = [path.resolve(directory)];
  try {
    const real = fs.realpathSync(directory);
    if (real && !rawRoots.includes(real)) rawRoots.push(real);
  } catch { /* Keep resolved path when realpath is unavailable. */ }
  const fold = platform === 'darwin' || platform === 'win32';
  const needles = fold ? rawRoots.map(value => value.toLowerCase()) : rawRoots;
  const roots = rawRoots.map(value => normalizePathForCompare(value, platform));

  return commands.some(item => {
    const entry = typeof item === 'string'
      ? { pid: null, command: item, cwd: null }
      : (item && typeof item === 'object' ? item : null);
    if (!entry || typeof entry.command !== 'string' || !entry.command) return false;
    const command = entry.command;
    const cwd = typeof entry.cwd === 'string' && entry.cwd
      ? entry.cwd
      : (entry.pid === process.pid ? (() => { try { return process.cwd(); } catch { return null; } })() : null);

    // 1. Direct absolute path substring match (handles any path formatting).
    const haystack = fold ? command.toLowerCase() : command;
    if (needles.some(needle => haystack.includes(needle))) return true;

    // 2. Process working directory inside the candidate snapshot directory.
    if (cwd && pathWithinRoots(cwd, roots, platform)) return true;

    // 3. Tokenize argv and resolve absolute/relative references against cwd.
    const tokens = tokenizeCommand(command, platform);
    if (!tokens.length) return false;
    const relevant = isRelevantRuntimeCommand(command, platform);
    const { isNode, hasEval, entryScript, refs } = extractNodeScriptRefs(tokens, platform);

    for (const tok of [tokens[0], ...refs]) {
      if (!tok) continue;
      if (isAbsolutePathForPlatform(tok, platform)) {
        if (pathWithinRoots(tok, roots, platform)) return true;
      } else if (cwd && (tok.includes('/') || tok.includes('\\') || tok === '.' || tok === '..' || tok === entryScript)) {
        if (pathWithinRoots(path.resolve(cwd, tok), roots, platform)) return true;
      }
    }

    // 4. Fail closed for relevant Node/CCDX processes whose references cannot be resolved.
    if (relevant && entry.pid !== process.pid) {
      if (isNode) {
        const entryIsAbsolute = isAbsolutePathForPlatform(entryScript, platform);
        const hasUnresolvedRelativeRef = refs.some(ref => !isAbsolutePathForPlatform(ref, platform)
          && (ref === entryScript || ref.includes('/') || ref.includes('\\') || /\.[cm]?[jt]s$/i.test(ref)));
        if (!cwd && (hasEval || !entryIsAbsolute || hasUnresolvedRelativeRef)) return true;
      } else if (!cwd) {
        // Non-node relevant command (e.g. `ccdx` / `npx` / wrapper) without a resolvable cwd.
        const firstAbs = isAbsolutePathForPlatform(tokens[0], platform);
        if (!firstAbs) return true;
      }
    }

    return false;
  });
}

async function isStrictlyPreBoot(dirStat, payloadPath, bootTimeMs) {
  if (!Number.isFinite(bootTimeMs)) return false;
  const cutoff = bootTimeMs - PRE_BOOT_MARGIN_MS;
  if (!(dirStat.mtimeMs < cutoff)) return false;
  try {
    const payloadStat = await fs.promises.lstat(payloadPath);
    return !payloadStat.isSymbolicLink() && payloadStat.mtimeMs < cutoff;
  } catch {
    return false;
  }
}

export async function inspectNightlyRuntimes(root, { now = Date.now, minAgeMs = 300_000, legacyMinAgeMs = LEGACY_UNOWNED_MIN_AGE_MS, exclude = [], kill = process.kill, readProcessStartTime: readStartTime = readProcessStartTime } = {}) {
  const excluded = new Set(exclude.filter(Boolean).map(value => path.resolve(value)));
  let entries;
  try { entries = await fs.promises.readdir(root, { withFileTypes: true }); }
  catch (error) { if (error?.code === 'ENOENT') return { total: 0, staleLeased: 0, partial: 0, legacyUnowned: 0 };throw error; }
  let total = 0, staleLeased = 0, partial = 0, legacyUnowned = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^(?:current|candidate)-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    total++;
    const directory = path.join(root, entry.name), file = path.join(directory, RUNTIME_LEASE);
    if (excluded.has(path.resolve(directory))) continue;
    try {
      let stat;
      try { stat = await fs.promises.lstat(file); }
      catch (error) {
        if (error?.code !== 'ENOENT') continue;
        const dirStat = await fs.promises.lstat(directory);
        if (dirStat.isSymbolicLink()) continue;
        const age = now() - dirStat.mtimeMs;
        if (await findRuntimePayload(directory)) {
          if (age >= Math.max(minAgeMs, legacyMinAgeMs)) legacyUnowned++;
        } else if (age >= minAgeMs) {
          partial++;
        }
        continue;
      }
      if (!stat.isFile() || now() - stat.mtimeMs < minAgeMs) continue;
      const raw = await readBoundedFile(file, { encoding: 'utf8', maxBytes: 1024 });
      const lease = JSON.parse(raw);
      const holders = [
        { pid: lease.owner, startedAt: lease.ownerStartedAt },
        ...(lease.worker === undefined ? [] : [{ pid: lease.worker, startedAt: lease.workerStartedAt }]),
      ];
      let active = false;
      for (const holder of holders) {
        if (await leaseHolderPresent(holder.pid, holder.startedAt, { kill, readStartTime })) {
          active = true;
          break;
        }
      }
      if (!active) staleLeased++;
    } catch { /* Ignore unreadable or concurrently changing runtime directories. */ }
  }
  return { total, staleLeased, partial, legacyUnowned };
}

export async function pruneNightlyRuntimes(root, {
  now = Date.now, minAgeMs = 300_000, legacyMinAgeMs = LEGACY_UNOWNED_MIN_AGE_MS,
  reclaimLegacyUnowned = false, adapterRunning = false, bootTimeMs, uptime = os.uptime,
  platform = process.platform, listProcessCommands = listActiveProcessCommands,
  exclude = [], kill = process.kill, readProcessStartTime: readStartTime = readProcessStartTime,
} = {}) {
  const excluded = new Set(exclude.filter(Boolean).map(value => path.resolve(value)));
  let entries;
  try { entries = await fs.promises.readdir(root, { withFileTypes: true }); }
  catch (error) { if (error?.code === 'ENOENT') return { removed: 0, kept: 0, skippedRunningLegacy: 0 };throw error; }
  let cachedBootTimeMs;
  const resolveBootTimeMs = () => {
    if (cachedBootTimeMs !== undefined) return cachedBootTimeMs;
    if (Number.isFinite(bootTimeMs)) return (cachedBootTimeMs = bootTimeMs);
    if (typeof uptime !== 'function') return (cachedBootTimeMs = Number.NaN);
    try {
      const seconds = Number(uptime());
      cachedBootTimeMs = Number.isFinite(seconds) && seconds >= 0 ? now() - seconds * 1000 : Number.NaN;
    } catch {
      cachedBootTimeMs = Number.NaN;
    }
    return cachedBootTimeMs;
  };
  let removed = 0, kept = 0, skippedRunningLegacy = 0;
  let cachedProcessCommands;
  const activeProcessCommands = async () => {
    if (cachedProcessCommands !== undefined) return cachedProcessCommands;
    if (typeof listProcessCommands !== 'function') return (cachedProcessCommands = null);
    try {
      const result = await listProcessCommands({ platform });
      cachedProcessCommands = Array.isArray(result) ? result : null;
    } catch {
      cachedProcessCommands = null;
    }
    return cachedProcessCommands;
  };
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^(?:current|candidate)-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const directory = path.join(root, entry.name), file = path.join(directory, RUNTIME_LEASE);
    if (excluded.has(path.resolve(directory))) { kept++;continue; }
    try {
      let stat;
      try { stat = await fs.promises.lstat(file); }
      catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        const dirStat = await fs.promises.lstat(directory);
        if (dirStat.isSymbolicLink()) { kept++;continue; }
        const age = now() - dirStat.mtimeMs;
        const payloadPath = await findRuntimePayload(directory);
        if (!payloadPath && age >= minAgeMs) {
          await removeRuntimeDirectory(directory);removed++;
        } else if (reclaimLegacyUnowned && payloadPath && age >= Math.max(minAgeMs, legacyMinAgeMs)) {
          const preBoot = await isStrictlyPreBoot(dirStat, payloadPath, resolveBootTimeMs());
          if (adapterRunning && !preBoot) {
            skippedRunningLegacy++;
            kept++;
          } else {
            const commands = await activeProcessCommands();
            if (commands && !processCommandsUseDirectory(commands, directory, platform)) {
              let leaseAppeared = false;
              try { await fs.promises.lstat(file); leaseAppeared = true; }
              catch (leaseError) { if (leaseError?.code !== 'ENOENT') leaseAppeared = true; }
              if (!leaseAppeared) { await removeRuntimeDirectory(directory);removed++; }
              else kept++;
            } else kept++;
          }
        } else kept++;
        continue;
      }
      if (!stat.isFile() || now() - stat.mtimeMs < minAgeMs) { kept++;continue; }
      const raw = await readBoundedFile(file, { encoding: 'utf8', maxBytes: 1024 });
      const lease = JSON.parse(raw);
      const holders = [
        { pid: lease.owner, startedAt: lease.ownerStartedAt },
        ...(lease.worker === undefined ? [] : [{ pid: lease.worker, startedAt: lease.workerStartedAt }]),
      ];
      let active = false;
      for (const holder of holders) {
        if (await leaseHolderPresent(holder.pid, holder.startedAt, { kill, readStartTime })) {
          active = true;
          break;
        }
      }
      if (!active && raw === await readBoundedFile(file, { encoding: 'utf8', maxBytes: 1024 })) {
        await removeRuntimeDirectory(directory);removed++;
      } else kept++;
    } catch { kept++;/* Unowned or concurrently removed runtime. */ }
  }
  return { removed, kept, skippedRunningLegacy };
}

function ownNightlyRuntime(root, prefix, { readStartTime = readProcessStartTime } = {}) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = fs.mkdtempSync(path.join(root, prefix));
  const file = path.join(directory, RUNTIME_LEASE), owner = process.pid;
  const controller = new AbortController();
  let disposed = false, ownerStartedAt = null, workerPid = null, workerStartedAt = null, workerSeq = 0;
  const payload = () => JSON.stringify({
    owner,
    ...(ownerStartedAt ? { ownerStartedAt } : {}),
    ...(workerPid !== null ? { worker: workerPid } : {}),
    ...(workerPid !== null && workerStartedAt ? { workerStartedAt } : {}),
  });
  const syncLease = () => {
    if (disposed || !fs.existsSync(file)) return;
    try { atomicWriteFileSync(file, payload()); } catch { /* Retain existing lease or ignore removed directory. */ }
  };
  const cleanup = () => {
    disposed = true;
    controller.abort();
    removeRuntimeDirectorySync(directory);
  };
  try { fs.writeFileSync(file, payload(), { mode: 0o600, flag: 'wx' }); }
  catch (error) { cleanup();throw error; }
  let pending = Promise.resolve();
  const track = task => {
    const next = pending.then(task, task).catch(() => {});
    pending = next;
    return next;
  };
  track(async () => {
    if (disposed) return;
    const started = await readStartTime(owner, { signal: controller.signal });
    if (disposed || typeof started !== 'string' || !started) return;
    ownerStartedAt = started;
    syncLease();
  });
  return {
    directory,
    cleanup,
    setWorker(worker) {
      if (disposed || !Number.isSafeInteger(worker) || worker <= 0) return;
      workerPid = worker;
      workerStartedAt = null;
      const seq = ++workerSeq;
      syncLease();
      track(async () => {
        if (disposed || seq !== workerSeq) return;
        const started = await readStartTime(worker, { signal: controller.signal });
        if (disposed || seq !== workerSeq || typeof started !== 'string' || !started) return;
        workerStartedAt = started;
        syncLease();
      });
    },
    flushLease: () => pending,
  };
}

export async function prepareNightlyRelease(release, { environment, root=nightlyRuntimeRoot(), env=process.env, signal,
  fetchImpl=createNpmReleaseFetch(environment.npmCli,{env}), execute=run, verify=verifyNightlyRuntime,
  readProcessStartTime: readStartTime = readProcessStartTime }={}) {
  const version=stableVersion(release?.version);if(!version)throw new Error('release_invalid');
  const runtime=ownNightlyRuntime(root,'candidate-',{readStartTime}),{directory}=runtime;
  const target=path.join(directory,...(process.platform==='win32'?[]:['lib']),'node_modules/codex-copilot-dx');
  const brokerRequired=fs.existsSync(path.join(environment.target,'node_modules/@azure/msal-node-runtime'));
  try {
    let artifact=await downloadRelease(version,{directory,fetchImpl,signal});
    const args=['install','--global','--ignore-scripts','--no-audit','--no-fund'];
    const installArgs=()=>[...args,...(artifact.complete?['--offline']:[])];
    try { await execute(process.execPath,[environment.npmCli,...installArgs(),'--prefix',directory,artifact.file],{env,signal,timeout:300000,maxBuffer:128*1024,windowsHide:true}); }
    catch(error) {
      if(!remoteDownloadDenied(error)||signal?.aborted)throw error;
      artifact=await downloadRelease(version,{directory,fetchImpl,signal,complete:true});
      fs.rmSync(target,{recursive:true,force:true});
      await execute(process.execPath,[environment.npmCli,...installArgs(),'--prefix',directory,artifact.file],{env,signal,timeout:300000,maxBuffer:128*1024,windowsHide:true});
    }
    await verify(target,version,{signal,brokerRequired});
    return { ...runtime, version, target,
      async install() {
        signal?.throwIfAborted();const transaction=protectInstallation(environment);
        try {
          await execute(process.execPath,[environment.npmCli,...installArgs(),'--prefix',environment.prefix,artifact.file],{env,signal,timeout:300000,maxBuffer:128*1024,windowsHide:true});
          await verify(environment.target,version,{signal,brokerRequired});
          const normalize=value=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
          if(env.CCDX_PRIVATE_INSTALL_PREFIX&&normalize(env.CCDX_PRIVATE_INSTALL_PREFIX)===normalize(environment.prefix))await writePrivateLaunchers(environment);
          if (process.platform==='win32') {
            const {inspectWindowsCommand}=await import(new URL('./windows-command.mjs',import.meta.url));
            if(inspectWindowsCommand({packageRoot:environment.target,repair:true}).status!=='ready')throw new Error('command_setup_failed');
          }
          return transaction;
        }catch(error){transaction.rollback();throw error;}
      },
    };
  }catch(error){runtime.cleanup();throw error;}
}
// The foreground supervisor keeps its workers on immutable package trees, so a
// global npm install cannot replace modules under an in-flight request.
export function retainCurrentRuntime(environment,{root=nightlyRuntimeRoot(),copy=fs.cpSync,readProcessStartTime: readStartTime = readProcessStartTime}={}) {
  const runtime=ownNightlyRuntime(root,'current-',{readStartTime}),target=path.join(runtime.directory,'codex-copilot-dx');
  try {
    copy(environment.package_root,target,{recursive:true,verbatimSymlinks:true,mode:fs.constants.COPYFILE_FICLONE});
    void pruneNightlyRuntimes(root,{exclude:[runtime.directory],readProcessStartTime: readStartTime}).catch(()=>{});
    return { ...runtime,target };
  } catch(error){runtime.cleanup();throw error;}
}

export function readNightlyState(file) {
  try {
    const value=JSON.parse(readBoundedFileSync(file,{encoding:'utf8',maxBytes:8192}));
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['attempted_day','paused_version'].includes(key))
      ||value.attempted_day!==null&&!/^\d{4}-\d{1,2}-\d{1,2}$/.test(value.attempted_day||'')
      ||value.paused_version!==null&&!stableVersion(value.paused_version))throw new Error('invalid_update_state');
    return value;
  }catch(error){if(error.code==='ENOENT')return {attempted_day:null,paused_version:null};throw error;}
}

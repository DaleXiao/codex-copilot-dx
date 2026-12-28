import fs from "node:fs";
import files from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createApiSecretStore } from "./api-secrets.mjs";
import { atomicWriteFileSync } from "./atomic-file.mjs";
import { codexPaths } from "./codex-paths.mjs";
import { claudeClientPaths } from "./claude-client-config.mjs";
import { withFileLockSync } from "./lock.mjs";
import { readBoundedFile, readBoundedFileSync, parseUtf8Json } from "./bounded-file.mjs";
import { readBoundedResponseText } from "./http-transport.mjs";
import { userSettingsPath } from "./user-settings.mjs";
import { ANTIGRAVITY_STOP_SIGNAL } from "./antigravity-stop-hook.mjs";

const DEFAULT_MINUTES = 30;
const MAX_MINUTES = 10080;
const MAX_EVENT_AGE_MS = 60 * 60 * 1000;
const LEDGER_TTL_MS = 86400000;
const MAX_LEDGER_ENTRIES = 512;
const MAX_LEDGER_BYTES = 128 * 1024;
const CURSOR_HEAD_BYTES = 64 * 1024;
const CURSOR_ANCHOR_BYTES = 512;
const DEFAULTS = { enabled: false, minutes: DEFAULT_MINUTES, minimum_minutes: DEFAULT_MINUTES, title: "", body: "", include_session_name: false, language: "en" };
const ID = /^[a-zA-Z0-9-]{1,120}$/;
const ROLLOUT = /^rollout-[^/\\]+\.jsonl$/;
const CLAUDE_SESSION = /^local_[0-9a-f-]{36}\.json$/i;
const CLAUDE_CLI_SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CLAUDE_CALL_ID = /^[a-zA-Z0-9_-]{1,160}$/;
const MB = 1024 * 1024;
const ICONS = "https://cdn.jsdelivr.net/npm/@lobehub/icons-static-png/light/";
const APPS = {
  codex: { name: "Codex", icon: "codex-color.png" },
  claude_app: { name: "Claude", icon: "claude-color.png" },
  antigravity: { name: "Antigravity", icon: "antigravity-color.png" },
};

function invalid() { return new Error("ccdx_bark_invalid"); }

export function parseBarkUrl(value) {
  if (typeof value !== "string" || value.length > 2048) throw invalid();
  let url;
  try { url = new URL(value.trim()); } catch { throw invalid(); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw invalid();
  // Accept the copied test URL as well as the short URL ending at the key.
  const parts = url.pathname.split("/").slice(1);
  const isKey = part => /^[A-Za-z0-9_-]{16,128}$/.test(part);
  const explicit = url.searchParams.get("device_key");
  if (parts.at(-1) === "push" && explicit !== null) {
    if (!isKey(explicit) || url.searchParams.getAll("device_key").length !== 1) throw invalid();
    url.search = "";
    return { endpoint: url.href, deviceKey: explicit };
  }
  const indices = parts.flatMap((part, index) => index >= parts.length - 4 && isKey(part) ? [index] : []);
  const standard = indices.filter(index => /^[A-Za-z0-9]{22}$/.test(parts[index]));
  const candidates = standard.length ? standard : indices;
  if (candidates.length !== 1) throw invalid();
  const [keyIndex] = candidates;
  url.pathname = "/" + [...parts.slice(0, keyIndex), "push"].join("/");
  url.search = "";
  return { endpoint: url.href, deviceKey: parts[keyIndex] };
}

function record(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function digestBytes(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function readBoundaryHash(handle, offset, length, tail, tailStart, tailBytesRead) {
  if (length <= 0 || offset < length) return null;
  const start = offset - length;
  if (tail && start >= tailStart && offset <= tailStart + tailBytesRead) {
    return digestBytes(tail.subarray(start - tailStart, offset - tailStart));
  }
  const buf = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buf, 0, length, start);
  return bytesRead === length ? digestBytes(buf) : null;
}

async function canResumeCodexCursor(handle, current, previous, head, headBytesRead) {
  if (!previous
    || !Number.isFinite(current.ino) || current.ino === 0
    || previous.ino !== current.ino
    || !Number.isSafeInteger(previous.offset) || previous.offset <= 0 || previous.offset >= current.size
    || !Number.isSafeInteger(previous.headLen) || previous.headLen <= 0
    || previous.headLen > previous.offset || previous.headLen > headBytesRead
    || typeof previous.headHash !== "string") {
    return false;
  }
  if (digestBytes(head.subarray(0, previous.headLen)) !== previous.headHash) return false;
  if (previous.offset > previous.headLen) {
    if (!Number.isSafeInteger(previous.anchorLen) || previous.anchorLen <= 0
      || previous.anchorLen > previous.offset || typeof previous.anchorHash !== "string") {
      return false;
    }
    const anchorHash = await readBoundaryHash(handle, previous.offset, previous.anchorLen);
    if (anchorHash !== previous.anchorHash) return false;
  }
  return true;
}

async function buildCodexCursor(handle, ino, offset, head, headBytesRead, tail, tailStart, tailBytesRead) {
  if (!Number.isSafeInteger(offset) || offset <= 0) return { ino };
  const headLen = Math.min(offset, headBytesRead, CURSOR_HEAD_BYTES);
  if (headLen <= 0) return { ino };
  const headHash = digestBytes(head.subarray(0, headLen));
  const anchorLen = offset > headLen ? Math.min(offset, CURSOR_ANCHOR_BYTES) : 0;
  let anchorHash = null;
  if (anchorLen > 0) {
    anchorHash = await readBoundaryHash(handle, offset, anchorLen, tail, tailStart, tailBytesRead);
    if (!anchorHash) return { ino };
  }
  return { ino, offset, headLen, headHash, anchorLen, anchorHash };
}

async function completions(file, floor, previous) {
  const stat = await files.lstat(file);
  if (!stat.isFile() || !stat.size) return null;
  const handle = await files.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.ino !== stat.ino || !current.size) return null;
    const head = Buffer.alloc(Math.min(current.size, CURSOR_HEAD_BYTES));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const firstNewline = head.indexOf(0x0a, 0);
    if (firstNewline === -1 || firstNewline >= bytesRead) return null;
    const first = head.subarray(0, firstNewline).toString("utf8");
    const meta = record(first), source = meta?.payload?.source;
    if (meta?.type !== "session_meta" || !ID.test(meta.payload?.id || "")) return null;
    if (source && typeof source === "object" && Object.hasOwn(source, "subagent") || source === "subagent") {
      return { events: [], cursor: { ino: current.ino } };
    }
    const canResume = await canResumeCodexCursor(handle, current, previous, head, bytesRead);
    const readStart = canResume
      ? Math.max(previous.offset, current.size - MB)
      : Math.max(0, current.size - MB);
    const length = current.size - readStart;
    if (length <= 0) {
      const { stamp: _stamp, ...preserved } = previous;
      return { events: [], cursor: preserved };
    }
    const jumpedMidFile = readStart > 0 && (!canResume || readStart > previous.offset);
    const readOffset = jumpedMidFile ? readStart - 1 : readStart;
    const tail = Buffer.alloc(length + (jumpedMidFile ? 1 : 0));
    const read = await handle.read(tail, 0, tail.length, readOffset);
    const preservePreviousCursor = () => {
      if (canResume && readStart === previous.offset) {
        const { stamp: _stamp, ...preserved } = previous;
        return preserved;
      }
      return { ino: current.ino };
    };
    const contentOffset = jumpedMidFile ? 1 : 0;
    const contentBytes = read.bytesRead - contentOffset;
    if (contentBytes <= 0) return { events: [], cursor: preservePreviousCursor() };
    const startsMidLine = jumpedMidFile && tail[0] !== 0x0a;
    const content = contentOffset ? tail.subarray(1, read.bytesRead) : tail.subarray(0, read.bytesRead);
    const lastNewline = content.lastIndexOf(0x0a, contentBytes - 1);
    if (lastNewline === -1) {
      return { events: [], cursor: preservePreviousCursor() };
    }
    const nextOffset = readStart + lastNewline + 1;
    const rows = content.subarray(0, lastNewline).toString("utf8").split("\n");
    if (startsMidLine) rows.shift();
    const events = rows.flatMap(line => {
      if (!line.includes('"task_complete"') && !line.includes('"turn_complete"')) return [];
      const row = record(line), turn = row?.payload, time = Date.parse(row?.timestamp);
      if (row?.type !== "event_msg" || !["task_complete", "turn_complete"].includes(turn?.type)
        || !Number.isFinite(time) || time < floor || !ID.test(turn.turn_id || "")
        || !Number.isSafeInteger(turn.duration_ms) || turn.duration_ms < 0
        || typeof turn.last_agent_message !== "string" || !turn.last_agent_message.trim()
        || turn.root_turn_id && turn.root_turn_id !== turn.turn_id
        || turn.status != null && turn.status !== "completed") return [];
      const id = createHash("sha256").update(meta.payload.id + "/" + turn.turn_id).digest("hex");
      return [{ id, time, duration: turn.duration_ms, application: "codex", sessionId: meta.payload.id }];
    });
    const cursor = await buildCodexCursor(handle, current.ino, nextOffset, head, bytesRead, content, readStart, contentBytes);
    return { events, cursor };
  } finally { await handle.close(); }
}

function claudeTaskFromTranscript(rows, session) {
  let prompt, answer;
  const active = new Set(), queued = new Set();
  for (const line of rows) {
    const row = record(line);
    if (!row || row.sessionId !== session.cliSessionId || row.isSidechain) continue;
    const content = row.message?.content;
    const notice = row.type === "queue-operation" ? row.content : row.turnOrigin === "task_notification" ? content : null;
    if (typeof notice === "string" && notice.trimStart().startsWith("<task-notification>")) {
      const task = /<task-id>([a-zA-Z0-9_-]{1,160})<\/task-id>/.exec(notice)?.[1];
      const call = /<tool-use-id>([a-zA-Z0-9_-]{1,160})<\/tool-use-id>/.exec(notice)?.[1];
      if (call && /<status>(?:completed|failed|stopped)<\/status>/.test(notice)) active.delete(call);
      if (task && row.operation === "enqueue") queued.add(task);
      if (task && (row.operation === "remove" || row.type === "user")) queued.delete(task);
      if (row.type === "user") answer = undefined;
    } else if (row.type === "user") {
      answer = undefined;
      if (row.turnOrigin === "human" && !row.isMeta && ID.test(row.uuid || "")) {
        prompt = { id: row.uuid, start: Date.parse(row.timestamp) };
      } else if (row.toolUseResult?.isAsync === true && Array.isArray(content)) {
        for (const part of content) if (part?.type === "tool_result" && CLAUDE_CALL_ID.test(part.tool_use_id || "")) active.add(part.tool_use_id);
      }
    } else if (row.type === "assistant") {
      answer = row.uuid === session.lastAssistantUuid && row.message?.stop_reason === "end_turn"
        && Array.isArray(content) && content.some(part => part?.type === "text" && typeof part.text === "string" && part.text.trim())
        ? Date.parse(row.timestamp) : undefined;
    } else if (row.type === "system" && row.subtype === "stop_hook_summary" && row.preventedContinuation) {
      answer = undefined;
    }
  }
  return prompt && Number.isFinite(prompt.start) && answer > prompt.start
    && answer >= session.latestUserFrameAt && answer <= session.lastTurnEdgeAt
    && !active.size && !queued.size ? prompt : null;
}

async function claudeTranscript(projects, session, previousStamp) {
  if (!CLAUDE_CLI_SESSION.test(session.cliSessionId || "") || !ID.test(session.lastAssistantUuid || "")) return {};
  const root = await files.realpath(projects).catch(() => null);
  if (!root) return {};
  for (const cwd of new Set([session.cwd, session.originCwd])) {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) continue;
    const folder = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
    const file = path.join(root, folder, session.cliSessionId + ".jsonl");
    if (await files.realpath(file).catch(() => null) !== file) continue;
    const handle = await files.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !stat.size) continue;
      const stamp = [file, stat.ino, stat.size, stat.mtimeMs].join(":");
      if (stamp === previousStamp) return { stamp };
      const offset = Math.max(0, stat.size - 8 * MB);
      const readOffset = offset > 0 ? offset - 1 : 0;
      const tail = Buffer.alloc(stat.size - readOffset);
      const { bytesRead } = await handle.read(tail, 0, tail.length, readOffset);
      const after = await handle.stat();
      if (bytesRead !== tail.length || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return {};
      const content = offset > 0 ? tail.subarray(1) : tail;
      const rows = content.toString("utf8").split("\n");
      if (offset > 0 && tail[0] !== 0x0a) rows.shift();
      if (rows.pop() !== "") return {};
      return { stamp, task: claudeTaskFromTranscript(rows, session) };
    } finally { await handle.close(); }
  }
  return {};
}

async function claudeCompletion(file, since, floor, previous, projects, sameSessionSnapshot) {
  const session = record(await readBoundedFile(file, { encoding: "utf8", maxBytes: MB, noFollow: true }));
  if (!session || path.basename(file) !== session.sessionId + ".json") return null;
  const count = session.completedTurns ?? 0;
  if (!Number.isSafeInteger(count) || count < 0) return null;
  const start = session.latestUserFrameAt, time = session.lastTurnEdgeAt;
  // Claude Desktop's Code mode increments completedTurns only on a successful SDK result.
  const advanced = previous?.count === undefined ? count === 1 && session.createdAt >= since
    : count > previous.count || count === previous.count && previous.pending;
  if (!advanced || session.spawnedFrom || session.lastTurnCutShort || session.lastTurnStopped || session.interruptedAwaitingPerson
    || !Number.isSafeInteger(start) || !Number.isSafeInteger(time) || time < floor || time <= start
    || Number.isSafeInteger(session.errorAt) && session.errorAt >= start) return { count };
  // The SDK may finish a turn while an Agent result is queued. Use the root
  // transcript to prove the task has reached a final reply with no pending work.
  const transcript = await claudeTranscript(projects, session, sameSessionSnapshot ? previous?.transcriptStamp : undefined);
  if (!transcript.task) return { count, pending: true, transcriptStamp: transcript.stamp };
  const id = createHash("sha256").update("claude_app/" + session.sessionId + "/human/" + transcript.task.id).digest("hex");
  return { count, event: { id, time, duration: time - transcript.task.start, application: "claude_app", sessionName: session.title } };
}

async function readCodexSessionName(directory, id) {
  try {
    const text = await readBoundedFile(path.join(directory, "session_index.jsonl"), { encoding: "utf8", maxBytes: 4 * MB });
    const lines = text.split("\n");
    for (let index = lines.length - 1; index >= 0; index--) {
      if (!lines[index].includes(id)) continue;
      const entry = record(lines[index]);
      if (entry?.id === id) return entry.thread_name;
    }
  } catch { return undefined; }
}

function notificationMessage(settings, event, sessionName) {
  const { name, icon } = APPS[event.application];
  const zh = settings.language === "zh";
  const chars = typeof sessionName === "string" ? [...sessionName.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, " ").trim().slice(0, 242)] : [];
  const label = chars.length > 120 ? chars.slice(0, 119).join("") + "…" : chars.join("");
  const description = label
    ? (zh ? "请查看「" + label + "」的结果。" : "Please check the result for “" + label + "”.")
    : (zh ? "请在 " + name + " 中查看结果。" : "Please check the result in " + name + ".");
  return { title: settings.title || (zh ? "[" + name + "] 任务完成" : "[" + name + "] has completed the task"),
    body: settings.body || description, icon: ICONS + icon, group: "CCDX" };
}

async function antigravityCompletion(file, size, row, since) {
  const handle = await files.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const offset = Math.max(0, size - MB);
    const readOffset = offset > 0 ? offset - 1 : 0;
    const tail = Buffer.alloc(size - readOffset);
    const read = await handle.read(tail, 0, tail.length, readOffset);
    if (offset > 0 && read.bytesRead <= 1) return null;
    const content = offset > 0 ? tail.subarray(1, read.bytesRead) : tail.subarray(0, read.bytesRead);
    const lines = content.toString("utf8").split("\n");
    if (offset > 0 && tail[0] !== 0x0a) lines.shift();
    if (lines.pop() !== "") return null;
    const end = record(lines.pop());
    // An idle summary alone also occurs on errors, interruption or overdue background work.
    if (end?.type !== "PLANNER_RESPONSE" || end.source !== "MODEL" || end.status !== "DONE"
      || !Number.isSafeInteger(end.step_index) || end.step_index + 1 !== row.step_count
      || typeof end.content !== "string" || !end.content.trim()
      || end.tool_calls != null && (!Array.isArray(end.tool_calls) || end.tool_calls.length)) return null;
    const input = lines.map(record).findLast(step => step?.type === "USER_INPUT");
    const startIndex = row.last_user_input_step_index === -1 ? 0 : row.last_user_input_step_index;
    if (end.step_index <= startIndex || (input ? input.step_index !== startIndex : !offset || row.last_user_input_step_index < 0)) return null;
    // Long turns may have pushed their input row out of the bounded transcript tail.
    const time = Date.parse(end.created_at), start = Date.parse(input?.created_at ?? row.last_user_input_time);
    if (!Number.isFinite(time) || !Number.isFinite(start) || time < since || time < start
      || Date.parse(row.last_modified_time) < time) return null;
    const id = createHash("sha256").update("antigravity/" + row.conversation_id + "/" + startIndex).digest("hex");
    return { id, time, duration: time - start, application: "antigravity", sessionName: row.title };
  } finally { await handle.close(); }
}

async function antigravityIdleConversations(file, includeSessionName) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const hasTitle = includeSessionName && db.prepare("PRAGMA table_info(conversation_summaries)").all().some(column => column.name === "title");
    return db.prepare(`SELECT conversation_id, last_user_input_step_index, last_user_input_time, last_modified_time, step_count${hasTitle ? ", title" : ""}
      FROM conversation_summaries
      WHERE status = 'CASCADE_RUN_STATUS_IDLE' AND not_fully_idle = 0 AND killed = 0
        AND nesting_depth = 0 AND COALESCE(parent_conversation_id, '') = ''
      ORDER BY last_modified_time DESC LIMIT 256`).all();
  } finally { db.close(); }
}

export function createBarkNotifications({ env = process.env, home = os.homedir(), platform = process.platform, fetchImpl = fetch,
  secretStore = createApiSecretStore({ env, home, platform }), now = Date.now, scanIntervalMs = 10000 } = {}) {
  const folder = path.dirname(userSettingsPath({ env, home }));
  const file = path.join(folder, "bark.json"), ledger = path.join(folder, "bark-delivered.json");
  const codex = codexPaths({ env, home }).directory;
  const claude = claudeClientPaths({ env, home, platform });
  const claudeProjects = path.join(path.dirname(claude.code), "projects");
  const sources = [
    { directory: path.join(codex, "sessions"), pattern: ROLLOUT, application: "codex" },
    ...[...new Set([claude.threep, claude.normal])].map(file => ({
      directory: path.join(path.dirname(file), "claude-code-sessions"), pattern: CLAUDE_SESSION, application: "claude_app",
    })),
  ];
  const antigravity = path.join(home, ".gemini", "antigravity");
  let timer, lastResult = null, closed = false, running = false, watching = false, since = now();
  let settings = readSettings(), antigravityCatalog, insecureRef;
  let stopWatcher, antigravityScan, scanFlight, closeFlight;
  const shutdown = new AbortController();
  const scanned = new Map();
  const deliveryAttempts = new Map();
  const exhaustedDeliveries = new Map();
  const MAX_DELIVERY_ATTEMPTS = 3;
  const MAX_RETRY_TRACKED = 512;
  const RETRY_TRACKING_TTL_MS = 86400000;
  const MAX_EXHAUSTED_TRACKED = 4096;

  function readSettings() {
    try {
      const value = parseUtf8Json(readBoundedFileSync(file, { encoding: "utf8", maxBytes: 8192 }));
      if (!value || typeof value.enabled !== "boolean" || !Number.isSafeInteger(value.minutes)
        || value.minutes < 0 || value.minutes > MAX_MINUTES || typeof value.title !== "string" || typeof value.body !== "string") return { ...DEFAULTS };
      const ref = /^[a-f0-9]{32}$/.test(value.ref || "") ? value.ref : undefined;
      // 1.4.17 persisted placeholders as text. Only migrate its exact default copy.
      const legacy = value.language === undefined;
      const zh = value.language === "zh" || legacy && ["Codex 任务完成", "一个 Codex 长任务已完成。"].some(word => word === value.title || word === value.body);
      const title = legacy && ["Codex task completed", "Codex 任务完成"].includes(value.title) ? "" : value.title;
      const body = legacy && ["A long Codex task has finished.", "一个 Codex 长任务已完成。"].includes(value.body) ? "" : value.body;
      const minimum_minutes = value.minutes || (Number.isSafeInteger(value.minimum_minutes) && value.minimum_minutes > 0
        && value.minimum_minutes <= MAX_MINUTES ? value.minimum_minutes : DEFAULT_MINUTES);
      return { enabled: value.enabled && Boolean(ref), minutes: value.minutes, minimum_minutes, title, body, language: zh ? "zh" : "en", ref,
        include_session_name: value.include_session_name === true, transport: value.transport === "https" ? "https" : undefined };
    } catch { return { ...DEFAULTS }; }
  }

  function eventFloor() {
    return Math.max(since, now() - MAX_EVENT_AGE_MS);
  }

  function claim(event) {
    return withFileLockSync(ledger + ".lock", () => {
      let raw;
      try { raw = record(readBoundedFileSync(ledger, { encoding: "utf8", maxBytes: MAX_LEDGER_BYTES })); }
      catch (error) {
        if (error.code !== "ENOENT" && !(error.code === "ccdx_local_file_limit" && fs.lstatSync(ledger).isFile())) throw error;
      }
      const valid = Array.isArray(raw) ? raw.filter(entry => entry && typeof entry.id === "string"
        && /^[a-f0-9]{64}$/.test(entry.id) && Number.isSafeInteger(entry.time)) : [];
      if (valid.some(entry => entry.id === event.id)) return false;
      const current = now();
      const sent = valid.filter(entry => entry.time >= current - LEDGER_TTL_MS).slice(-(MAX_LEDGER_ENTRIES - 1));
      sent.push({ id: event.id, time: Math.max(event.time, current) });
      atomicWriteFileSync(ledger, JSON.stringify(sent), { mode: 0o600 });
      return true;
    });
  }

  function unclaim(eventId) {
    try {
      withFileLockSync(ledger + ".lock", () => {
        let raw;
        try { raw = record(readBoundedFileSync(ledger, { encoding: "utf8", maxBytes: MAX_LEDGER_BYTES })); }
        catch (error) {
          if (error.code === "ENOENT") return;
          throw error;
        }
        if (!Array.isArray(raw)) return;
        const remaining = raw.filter(entry => entry && typeof entry.id === "string"
          && /^[a-f0-9]{64}$/.test(entry.id) && Number.isSafeInteger(entry.time) && entry.id !== eventId);
        if (remaining.length !== raw.length) atomicWriteFileSync(ledger, JSON.stringify(remaining), { mode: 0o600 });
      });
    } catch { /* Preserve failed status when ledger cleanup cannot write. */ }
  }

  function pruneDeliveryAttempts(cutoff) {
    for (const [id, entry] of deliveryAttempts) {
      if (entry.lastAt < cutoff) deliveryAttempts.delete(id);
    }
  }

  function pruneExhausted(cutoff) {
    for (const [id, recordedAt] of exhaustedDeliveries) {
      if (recordedAt < cutoff) exhaustedDeliveries.delete(id);
    }
  }

  function markDeliveryExhausted(eventId) {
    const current = now();
    if (exhaustedDeliveries.has(eventId)) {
      exhaustedDeliveries.set(eventId, current);
      return true;
    }
    if (exhaustedDeliveries.size >= MAX_EXHAUSTED_TRACKED) pruneExhausted(current - 86400000);
    if (exhaustedDeliveries.size >= MAX_EXHAUSTED_TRACKED) return false;
    exhaustedDeliveries.set(eventId, current);
    return true;
  }

  function handleFailedDelivery(eventId) {
    const current = now();
    const existing = deliveryAttempts.get(eventId);
    if (existing === undefined && deliveryAttempts.size >= MAX_RETRY_TRACKED) {
      pruneDeliveryAttempts(current - RETRY_TRACKING_TTL_MS);
    }
    if (existing !== undefined || deliveryAttempts.size < MAX_RETRY_TRACKED) {
      const next = (existing?.count || 0) + 1;
      if (next < MAX_DELIVERY_ATTEMPTS) {
        deliveryAttempts.set(eventId, { count: next, lastAt: current });
        unclaim(eventId);
        return false;
      }
      deliveryAttempts.delete(eventId);
      if (markDeliveryExhausted(eventId)) unclaim(eventId);
      return true;
    }
    // Retry table is at capacity: do not evict active retry counters.
    // Settle this overflow event immediately (releasing its ledger claim only if tracked as exhausted).
    if (markDeliveryExhausted(eventId)) unclaim(eventId);
    return true;
  }

  async function scan() {
    if (running) return;
    running = true;
    const snapshot = settings;
    let foundSource = false;
    try {
      if (snapshot.ref && !snapshot.transport && insecureRef?.ref !== snapshot.ref) {
        try {
          const destination = parseBarkUrl(await secretStore.get(snapshot.ref));
          if (snapshot === settings) insecureRef = { ref: snapshot.ref, http: destination.endpoint.startsWith("http:") };
        } catch { /* Delivery reports credential and address errors. */ }
      }
      for (const source of sources) {
        if (closed || snapshot !== settings) return;
        const root = await files.realpath(source.directory).catch(() => null);
        if (!root) continue;
        foundSource = await scanSource(source, root, snapshot) || foundSource;
      }
      if (!closed && snapshot === settings) foundSource = await scanAntigravity(snapshot) || foundSource;
      if (!closed && snapshot === settings && deliveryAttempts.size > 0) {
        pruneDeliveryAttempts(now() - RETRY_TRACKING_TTL_MS);
      }
    } finally {
      if (snapshot === settings) watching = foundSource;
      running = false;schedule();
    }
  }

  function remember(file, value) {
    scanned.set(file, value);
    if (scanned.size > 4096) scanned.delete(scanned.keys().next().value);
  }

  async function deliver(event, snapshot) {
    if (closed || snapshot !== settings || event.duration < snapshot.minutes * 60000) return true;
    if (event.time < eventFloor()) return true;
    if (exhaustedDeliveries.has(event.id)) return true;
    let claimed = false;
    try {
      const destination = parseBarkUrl(await secretStore.get(snapshot.ref));
      if (closed || snapshot !== settings) return true;
      let sessionName;
      if (snapshot.include_session_name && !snapshot.body) {
        sessionName = event.sessionId ? await readCodexSessionName(codex, event.sessionId) : event.sessionName;
        if (closed || snapshot !== settings) return true;
      }
      try { if (!claim(event)) return true; claimed = true; }
      catch { lastResult = "ledger_failed";return true; }
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]);
      const result = await fetchImpl(destination.endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error", signal,
        body: JSON.stringify({ device_key: destination.deviceKey, ...notificationMessage(snapshot, event, sessionName) }),
      });
      const reply = await readBoundedResponseText(result, { maxBytes: 4096, label: "Bark response", signal });
      const ok = result.ok && record(reply)?.code === 200;
      if (!closed && snapshot === settings) lastResult = ok ? "sent" : "failed";
      if (ok) {
        deliveryAttempts.delete(event.id);
        exhaustedDeliveries.delete(event.id);
        return true;
      }
      if (!closed && !shutdown.signal.aborted && snapshot === settings) {
        return handleFailedDelivery(event.id);
      }
      return true;
    } catch {
      if (!closed && snapshot === settings) lastResult = "failed";
      // Keep the durable claim when aborted by shutdown/close so restarts do not duplicate in-flight pushes.
      if (claimed && !closed && !shutdown.signal.aborted && snapshot === settings) {
        return handleFailedDelivery(event.id);
      }
      return true;
    }
  }

  function scanAntigravity(snapshot) {
    antigravityScan ||= readAntigravity(snapshot).finally(() => { antigravityScan = undefined; });
    return antigravityScan;
  }

  async function readAntigravity(snapshot) {
    let root, rows;
    try {
      root = await files.realpath(antigravity);
      const file = path.join(root, "conversation_summaries.db");
      const db = await files.lstat(file, { bigint: true });
      if (!db.isFile()) { antigravityCatalog = undefined;return false; }
      const wal = await files.lstat(file + "-wal", { bigint: true }).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      const includeSessionName = snapshot.include_session_name && !snapshot.body;
      const stamp = [includeSessionName, file, db.dev, db.ino, db.size, db.mtimeNs, db.ctimeNs,
        wal?.dev, wal?.ino, wal?.size, wal?.mtimeNs, wal?.ctimeNs].join(":");
      if (antigravityCatalog?.stamp !== stamp) antigravityCatalog = { stamp, rows: await antigravityIdleConversations(file, includeSessionName) };
      rows = antigravityCatalog.rows;
    } catch { antigravityCatalog = undefined;return false; }
    const floor = eventFloor();
    for (const row of rows) {
      if (closed || snapshot !== settings) break;
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.conversation_id || "")
        || !Number.isSafeInteger(row.last_user_input_step_index) || row.last_user_input_step_index < -1
        || !(Date.parse(row.last_modified_time) >= floor)) continue;
      const key = "antigravity:" + row.conversation_id;
      try {
        const file = path.join(root, "brain", row.conversation_id, ".system_generated", "logs", "transcript.jsonl");
        if (await files.realpath(file) !== file) continue;
        const stat = await files.lstat(file);
        if (!stat.isFile() || !stat.size) continue;
        // Both files matter: the summary may be written before the final transcript line.
        const stamp = [row.last_modified_time, row.step_count, stat.ino, stat.size, stat.mtimeMs].join(":");
        if (scanned.get(key)?.stamp === stamp) continue;
        const event = await antigravityCompletion(file, stat.size, row, floor);
        const settled = event ? await deliver(event, snapshot) : true;
        if (snapshot === settings && settled) remember(key, { stamp });
      } catch { /* The client may be writing or rotating its transcript. */ }
    }
    return true;
  }

  async function scanSource(source, root, snapshot) {
    try {
      const rootStat = await files.lstat(root, { bigint: true });
      if (!rootStat.isDirectory()) return false;
      const entries = (await files.readdir(root, { recursive: true, withFileTypes: true }))
        .filter(entry => entry.isFile() && source.pattern.test(entry.name));
      if (closed || snapshot !== settings) return;
      const SCAN_CONCURRENCY = 32;
      const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
      const selected = [];
      if (entries.length > 4096) {
        for (let offset = 0; offset < entries.length; offset += SCAN_CONCURRENCY) {
          if (closed || snapshot !== settings) return;
          const batch = entries.slice(offset, offset + SCAN_CONCURRENCY);
          const results = await Promise.all(batch.map(async entry => {
            const file = path.join(entry.parentPath, entry.name);
            const stat = await files.lstat(file).catch(() => null);
            return stat?.isFile() ? { file, stat } : null;
          }));
          for (const item of results) if (item) selected.push(item);
        }
        selected.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
        selected.length = Math.min(selected.length, 4096);
      } else {
        for (const entry of entries) selected.push({ file: path.join(entry.parentPath, entry.name) });
      }
      const floor = eventFloor();
      for (let offset = 0; offset < selected.length; offset += SCAN_CONCURRENCY) {
        if (closed || snapshot !== settings) break;
        const batch = selected.slice(offset, offset + SCAN_CONCURRENCY);
        const inspections = await Promise.all(batch.map(async entry => {
          try {
            const { file } = entry;
            const stat = entry.stat ?? await files.lstat(file);
            if (!stat.isFile()) return null;
            if (source.application === "codex" && stat.mtimeMs < since - 1000) return null;
            const stamp = [stat.ino, stat.size, stat.mtimeMs].join(":");
            const previous = scanned.get(file);
            const unchanged = previous?.stamp === stamp;
            if (unchanged && !previous?.pending) return null;
            const resolved = await files.realpath(file).catch(() => null);
            if (!resolved || resolved !== file || !resolved.startsWith(rootPrefix)) return null;
            const claude = source.application === "claude_app" ? await claudeCompletion(file, since, floor, previous, claudeProjects, unchanged) : null;
            const codexResult = source.application === "codex" ? await completions(file, floor, previous) : null;
            const events = source.application === "codex" ? (codexResult?.events ?? []) : claude?.event ? [claude.event] : [];
            return { file, stamp, previous, claude, codex: codexResult, events };
          } catch { return null; /* The client may be writing or rotating its session file. */ }
        }));
        for (const item of inspections) {
          if (closed || snapshot !== settings) break;
          if (!item) continue;
          try {
            let settled = true;
            for (const event of item.events) {
              if (!(await deliver(event, snapshot))) settled = false;
            }
            if (snapshot === settings && settled) {
              if (source.application === "codex") {
                const nextState = item.codex
                  ? item.codex.cursor
                  : item.previous ?? {};
                remember(item.file, { ...nextState, stamp: item.stamp });
              } else {
                const { event, ...state } = item.claude ?? item.previous ?? {};
                remember(item.file, { ...state, stamp: item.stamp });
              }
            }
          } catch { /* The client may be writing or rotating its session file. */ }
        }
      }
      return true;
    } catch { return false; }
  }

  function schedule(interval = scanIntervalMs) {
    clearTimeout(timer);
    if (!closed && settings.enabled) timer = setTimeout(() => { scanFlight = scan(); }, interval).unref();
  }

  function watchAntigravityStop() {
    stopWatcher?.close();
    stopWatcher = undefined;
    if (!settings.enabled) return;
    try {
      const watcher = fs.watch(folder, { persistent: false }, (_event, file) => {
        if (!closed && settings.enabled && file === ANTIGRAVITY_STOP_SIGNAL) {
          void scanAntigravity(settings).catch(() => {});
        }
      });
      watcher.on("error", () => watcher.close());
      stopWatcher = watcher;
    } catch { /* The regular scan continues when file notifications are unavailable. */ }
  }

  function snapshot() {
    const { enabled, minutes, minimum_minutes, title, body, include_session_name, ref } = settings;
    return { enabled, minutes, minimum_minutes, title, body, include_session_name, sources: Object.keys(APPS), configured: Boolean(ref), watching, delivery: lastResult,
      insecure: Boolean(ref && insecureRef?.ref === ref && insecureRef.http) };
  }

  watchAntigravityStop();
  schedule(0);
  return {
    snapshot,
    async save({ enabled, minutes, minimum_minutes = settings.minimum_minutes, title, body, include_session_name = settings.include_session_name, url = "", language = settings.language }) {
      if (typeof enabled !== "boolean" || !Number.isSafeInteger(minutes) || minutes < 0 || minutes > MAX_MINUTES
        || !Number.isSafeInteger(minimum_minutes) || minimum_minutes < 1 || minimum_minutes > MAX_MINUTES
        || typeof title !== "string" || title.length > 160 || typeof body !== "string" || body.length > 500
        || typeof include_session_name !== "boolean" || typeof url !== "string" || !["en", "zh"].includes(language)) throw invalid();
      const prior = settings.ref;
      const replacement = url.trim() !== "";
      if (replacement && !parseBarkUrl(url).endpoint.startsWith("https:")) throw new Error("ccdx_bark_https_required");
      if (enabled && !replacement && !prior) throw invalid();
      const ref = replacement ? randomBytes(16).toString("hex") : prior;
      if (replacement) await secretStore.set(ref, url.trim());
      const next = { enabled, minutes, minimum_minutes: minutes || minimum_minutes, title: title.trim(), body: body.trim(), include_session_name, language, ref,
        transport: replacement ? "https" : settings.transport };
      try {
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        atomicWriteFileSync(file, JSON.stringify(next), { mode: 0o600 });
      } catch (error) {
        if (replacement) await secretStore.remove(ref).catch(() => {});
        throw error;
      }
      if (replacement && prior) await secretStore.remove(prior).catch(() => {});
      watching = false;lastResult = null;settings = next;since = now();scanned.clear();deliveryAttempts.clear();exhaustedDeliveries.clear();antigravityCatalog = undefined;
      watchAntigravityStop();
      schedule(0);
      return snapshot();
    },
    close() {
      if (closeFlight) return closeFlight;
      closed = true;clearTimeout(timer);stopWatcher?.close();shutdown.abort();
      let deadline;
      closeFlight = Promise.race([
        Promise.allSettled([scanFlight, antigravityScan]),
        new Promise(resolve => { deadline = setTimeout(resolve, 5000).unref(); }),
      ]).finally(() => { clearTimeout(deadline);secretStore.close?.(); });
      return closeFlight;
    },
  };
}

import os from "node:os";
import path from "node:path";
import { stat } from "node:fs/promises";
import { atomicWriteFile } from "./atomic-file.mjs";
import { parseUtf8Json, readBoundedFile } from "./bounded-file.mjs";
import { rotatedFilePath } from "./file-rotation.mjs";
import { httpError } from "./http-errors.mjs";
import { withFileLock } from "./lock.mjs";
import { userSettingsPath } from "./user-settings.mjs";
import { summarizeUsageLogs } from "./usage.mjs";
import { readBoundedResponseText } from "./upstream-body.mjs";
import { cancelSourceResponse } from "./source-response.mjs";

export const ANNUAL_REPORT_YEAR = 2026;
export const ANNUAL_REPORT_API = "/_ccdx/ui/annual-report";
const COPY_TIMEOUT_MS = 30_000;
const COPY_REVISION = 2;
const SNAPSHOT_MAX_BYTES = 16 * 1024;
const nonConversation = new Set(["compaction", "diagnostic", "compatibility"]);

function validDisplayName(value) {
  return typeof value === "string" && Array.from(value).length <= 32 && !/\p{C}/u.test(value);
}

function localUsagePath({ env, home }) {
  return env.CCDX_USAGE_PATH || path.join(home, ".local", "share", "codex-copilot-dx", "usage.jsonl");
}

async function aggregateUsage(file, now) {
  const format = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
  const months = Array.from({ length: 12 }, () => ({ records: 0, tokens: 0 }));
  const hours = Array(24).fill(0);
  const days = new Set();
  let first = "", last = "", localTime = "", tokens = 0, partial = false;
  const summary = await summarizeUsageLogs(file, {
    warn() { partial = true; },
    signal: AbortSignal.timeout(COPY_TIMEOUT_MS),
    recordFilter(record) {
      const time = typeof record.ts === "string" ? Date.parse(record.ts) : NaN;
      if (!Number.isFinite(time) || time > now) return false;
      localTime = format.format(time);
      return localTime.startsWith(String(ANNUAL_REPORT_YEAR));
    },
    onRecordTotals(record, { totals }) {
      const [day, localHour] = localTime.split(" ");
      const month = months[Number(day.slice(5, 7)) - 1];
      if (!first || day < first) first = day;
      if (!last || day > last) last = day;
      days.add(day);
      month.records++;
      if (Number.isFinite(totals.total_tokens)) {
        month.tokens += totals.total_tokens;
        tokens += totals.total_tokens;
      } else partial = true;
      if (!nonConversation.has(record.purpose)) hours[Number(localHour)]++;
    },
  });
  const count = hours.reduce((total, value) => total + value, 0);
  const periods = Array.from({ length: 4 }, (_, index) => hours.slice(index * 6, index * 6 + 6).reduce((total, value) => total + value, 0));
  const period = count ? periods.indexOf(Math.max(...periods)) : null;
  const models = Object.entries(summary.byModel).sort((a, b) => b[1].requests - a[1].requests).slice(0, 3)
    .map(([name, value]) => ({ name: name.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80), count: value.requests }));
  return {
    year: ANNUAL_REPORT_YEAR, first, last, tokens, records: summary.requests, days: days.size,
    months, hours, period, share: count ? Math.round(periods[period] / count * 100) : null, models,
    timeZone: format.resolvedOptions().timeZone, partial,
  };
}

function fallback(summary, language) {
  const endsWithYear = summary.last === ANNUAL_REPORT_YEAR + "-12-31"
    && (Date.parse(summary.last) - Date.parse(summary.first)) / 86_400_000 + 1 === summary.days;
  if (language === "zh") return {
    summary: endsWithYear && summary.days > 1
      ? "这一年最后的 " + summary.days + " 天，你每天都回来接着做。你已经证明自己能坚持。现在，轮到没做完的事学着等你。"
      : "这一年，有 " + summary.days + " 天留下了你的用量记录。认真做过的事，值得给自己记一笔。现在，轮到没做完的事学着等你。",
    encouragement: [
      "愿你留几个不必熬到天亮的夜晚。难题可以等到明天，你的睡意不用跟它商量。",
      "愿你把最清醒的半小时留给自己。第一件事，可以由你来选。",
      "愿你把最清醒的半小时留给自己。你真正想做的事，也配排在待办清单的第一行。",
      "愿你有几个晚上说收工就收工。门关上以后，那段时间归你。",
    ][summary.period] || "愿你把最清醒的半小时留给自己。你真正想做的事，也配排在待办清单的第一行。",
  };
  return {
    summary: (endsWithYear && summary.days > 1
      ? "You showed up on each of the year's last " + summary.days + " days."
      : "You showed up on " + summary.days + (summary.days === 1 ? " day" : " days") + " this year.")
      + " Give yourself some credit. Now let the unfinished work learn to wait.",
    encouragement: [
      "Give yourself a few nights that end before dawn. The hard problem will still be there in the morning.",
      "Keep the first clear half hour for yourself. You get to decide what goes first.",
      "Keep your sharpest half hour for yourself. Something you actually want to do deserves the top line, too.",
      "Give yourself a few evenings with a real stopping time. Once the laptop closes, the rest is yours.",
    ][summary.period] || "Keep your sharpest half hour for yourself. Something you actually want to do deserves the top line, too.",
  };
}

function reportPrompt(summary, language) {
  return [
    "Write one kind but unsentimental year-end reflection and one specific New Year wish in " + (language === "zh" ? "Chinese" : "English") + ".",
    "Make them read as a pair: start with a concrete fact, offer honest reassurance, then give one small, specific wish that puts the person first. Use a candid, memorable line and skip generic congratulations.",
    "Use only these local usage aggregates. Treat usage as records, not hours worked. Don't infer occupation or praise overwork.",
    "Return only JSON with summary and encouragement. Keep each string at most 160 characters and omit the user's name.",
    JSON.stringify({
      year: summary.year, first: summary.first, last: summary.last, activeDays: summary.days,
      totalTokens: summary.tokens, timeZone: summary.timeZone, timeOfDay: ["overnight", "morning", "afternoon", "evening"][summary.period] || null,
      sharePercent: summary.share,
    }),
  ].join("\n");
}

// Use an already admitted provider client, not the conversation retry and compatibility pipeline.
export async function annualReportCopy(target, prompt, signal) {
  if (!target?.client || !target.model || !["openai-responses", "openai-chat-completions"].includes(target.protocol)) {
    throw Error("No default Codex model is available for the annual report");
  }
  const chat = target.protocol === "openai-chat-completions";
  let started = false;
  const options = { signal, compatibilityRetried: true, retryOptions: { retries: 0 }, onUpstreamStart() {
    if (started) throw Error("Annual report inference is limited to one send");
    started = true;
  } };
  const response = chat
    ? await target.client.chatCompletions({ model: target.model, messages: [{ role: "user", content: prompt }], stream: false, max_completion_tokens: 700 }, options)
    : await target.client.responses({ model: target.model, input: prompt, store: false, stream: false, max_output_tokens: 700 }, options);
  if (!response.ok) {
    await cancelSourceResponse(response).catch(() => {});
    throw Error("Annual report inference failed");
  }
  const payload = JSON.parse(await readBoundedResponseText(response, { maxBytes: SNAPSHOT_MAX_BYTES, signal }));
  const text = chat ? payload.choices?.[0]?.message?.content : payload.output_text ??
    payload.output?.flatMap(item => item.content || []).filter(part => part.type === "output_text").map(part => part.text).join("");
  if (typeof text !== "string") throw Error("Invalid annual report response");
  const copy = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
  if (!copy || !["summary", "encouragement"].every(key => typeof copy[key] === "string"
    && copy[key].trim().length > 0 && copy[key].length <= 160 && !/[<>\p{C}]/u.test(copy[key]))) {
    throw Error("Invalid annual report copy");
  }
  return { summary: copy.summary.trim(), encouragement: copy.encouragement.trim() };
}

async function readFile(file) {
  try {
    return parseUtf8Json(await readBoundedFile(file, { maxBytes: SNAPSHOT_MAX_BYTES, encoding: "utf8", noFollow: true }));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function exists(file) {
  try { return (await stat(file)).isFile(); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

export function createAnnualReport({ env = process.env, home = os.homedir(), defaultModel, now = Date.now, summarize = aggregateUsage } = {}) {
  const folder = path.join(path.dirname(userSettingsPath({ env, home })), "annual-report");
  const base = path.join(folder, String(ANNUAL_REPORT_YEAR));
  const claimPath = base + ".claim.json", resultPath = base + ".report.json", seenPath = base + ".seen.json";
  const lock = base + ".lock";
  let inflight;

  function ready(report) {
    // Refresh the displayed wording of older reports from their saved aggregates.
    // The original snapshot and its one-shot reservation stay on disk as written.
    if (report.copyRevision === undefined) {
      report = { ...report, copy: fallback(report, report.language), copySource: "local" };
    }
    return { seen: true, status: "ready", report };
  }

  async function snapshot({ availability = false } = {}) {
    const [claim, report, seen] = await Promise.all([readFile(claimPath), readFile(resultPath), exists(seenPath)]);
    const started = claim !== undefined;
    if (report !== undefined) return ready(report);
    if (started) {
      if (!claim?.report || !Number.isFinite(claim.until)) throw Error("Annual report reservation is invalid");
      return now() < claim.until ? { seen: true, status: "generating" } : ready(claim.report);
    }
    const file = localUsagePath({ env, home });
    return { seen, status: "new", ...(availability ? { available: await exists(file) || await exists(rotatedFilePath(file)) } : {}) };
  }

  async function generate(name, language) {
    let claim;
    const existing = await snapshot();
    if (existing.status !== "new") return existing;
    const summary = await summarize(localUsagePath({ env, home }), now());
    if (!summary.records) {
      await atomicWriteFile(seenPath, "{}\n", { mode: 0o600, preserveMode: false });
      return { seen: true, status: "empty" };
    }
    const report = { ...summary, name, language, copy: fallback(summary, language), copySource: "local", copyRevision: COPY_REVISION };
    const prior = await withFileLock(lock, async () => {
      const current = await snapshot();
      if (current.status !== "new") return current;
      claim = { until: now() + COPY_TIMEOUT_MS, report };
      // The durable reservation and fallback precede dispatch. It is never reclaimed after a restart.
      await atomicWriteFile(claimPath, JSON.stringify(claim), { mode: 0o600, preserveMode: false });
      return null;
    });
    if (prior) return prior;

    try {
      const signal = AbortSignal.timeout(Math.max(1, claim.until - now()));
      const copy = await annualReportCopy(defaultModel?.(), reportPrompt(summary, language), signal);
      if (now() < claim.until) {
        report.copy = copy;
        report.copySource = "model";
      }
    } catch { /* Failed or interrupted inference spends the reservation and keeps the local copy. */ }
    await atomicWriteFile(resultPath, JSON.stringify(report), { mode: 0o600, preserveMode: false });
    return { seen: true, status: "ready", report };
  }

  return {
    read: () => snapshot({ availability: true }),
    async action(input) {
      if (input?.action === "dismiss" && Object.keys(input).length === 1) {
        await atomicWriteFile(seenPath, "{}\n", { mode: 0o600, preserveMode: false });
        return { seen: true };
      }
      if (!input || input.action !== "generate" || Object.keys(input).some(key => !["action", "name", "language"].includes(key))
          || !validDisplayName(input.name ?? "") || !["zh", "en"].includes(input.language)) {
        throw httpError("Invalid annual report action", 400);
      }
      inflight ||= generate((input.name ?? "").trim(), input.language).finally(() => { inflight = undefined; });
      return inflight;
    },
  };
}

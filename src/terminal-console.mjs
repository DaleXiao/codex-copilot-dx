import { format, stripVTControlCharacters } from "node:util";
import { terminalCell } from "./terminal-text.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";
import { DEFAULT_TERMINAL_ANIMATION_THEME, TERMINAL_ANIMATION_THEMES, isTerminalAnimationTheme, renderTerminalAnimationFrame,
  getTerminalAnimationCycleLength, getTerminalAnimationFrameDelay } from "./terminal-animation.mjs";
import { displayWidth } from "./cli-table.mjs";
import { projectTerminalState, terminalUptime } from "./terminal-state.mjs";
import { colorTerminalText, colorTerminalMotion } from "./terminal-colors.mjs";

const clear = "\r\x1b[2K";
const flagOff = value => /^(0|false|no|off)$/i.test(String(value || ""));

// A bounded status region, independent of file logging and inference delivery.
export function createTerminalConsole({ output = process.stdout, errorOutput = process.stderr, env = process.env,
  snapshot = () => ({}), subscribe, preferences = () => ({}), baseUrl = "", verbose = false,
  timers = { setTimeout, clearTimeout }, now = Date.now } = {}) {
  let running = false, timer = null, lines = 0, frame = 0, lastRead = 0, data = {}, projection = projectTerminalState();
  let imageRuntime = null;
  let notices = 0, lastNotice = "", lastNoticeAt = null, lastPrintedNotice = "", previous = [];
  const formatNotice = (message, max = 360) => {
    const normalized = message.replace(/\s+/g, " ").trim();
    if (normalized.length <= max) return normalized;
    const cut = normalized.slice(0, max - 1);
    const boundary = cut.lastIndexOf(" ");
    return `${boundary >= Math.floor(max * 0.6) ? cut.slice(0, boundary) : cut}…`;
  };
  const isModelOrCopilotNotice = text => /Could not refresh model list|Model refresh timed out|Copilot token/i.test(text);
  const isModelOrCopilotRecovery = text => /^\[OK\]\s+(?:Model catalog refreshed:|.*Copilot token refreshed\b)/.test(text);
  let content = [], styledContent = [], styledTheme, dirty = true, readFailed = false, updatedAt = null, fits = true;
  let current = { theme: DEFAULT_TERMINAL_ANIMATION_THEME, color_theme: "green", terminal_animation_enabled: true };
  let frameDelay = 1000;
  let unsubscribe = null, live = null;
  const mergeActivity = value => live ? { ...value, ...live, providers: { ...value.providers, ...live.providers } } : value;
  const tty = output.isTTY === true && errorOutput.isTTY === true && (!env.CI || flagOff(env.CI)) && env.TERM !== "dumb";
  const supported = () => tty && (Number(output.columns) || 80) >= 40 && (Number(output.rows) || 24) >= 16;
  const resized = () => { if (lines) output.write("\n");lines = 0;previous = [];frame = 0;dirty = true; };
  output.on?.("resize", resized);
  const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
  const clip = (value, width) => {
    let text = "", used = 0;
    for (const { segment } of segmenter.segment(terminalCell(value, { fallback: "" }))) {
      const segWidth = displayWidth(segment);
      if (used + segWidth > width) break;
      text += segment;
      used += segWidth;
    }
    return text;
  };
  const numbers = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
  const compact = value => numbers.format(Number(value) || 0);
  const wrap = (value, width) => {
    const rows = [];let row = "";
    for (const word of terminalCell(value, { fallback: "" }).split(/\s+/)) {
      if (row && displayWidth(`${row} ${word}`) > width) { rows.push(row);row = ""; }
      row += `${row ? " " : ""}${word}`;
    }
    if (row) rows.push(clip(row, width));return rows;
  };
  function table(width, usage, requests, inferenceActive, sum, compactTitle = false) {
    const left = Math.floor((width - 3) / 2), right = width - 3 - left;
    const cell = (label, value, size) => {
      const number = value === undefined ? "" : updatedAt === null && readFailed ? "—" : value === null ? "—" : typeof value === "string" ? value : compact(value), inner = size - 2;
      const text = clip(label, Math.max(0, inner - displayWidth(number) - (number ? 1 : 0)));
      return ` ${text}${" ".repeat(Math.max(0, inner - displayWidth(text) - displayWidth(number)))}${number} `;
    };
    const row = (a, b) => `│${a}│${b}│`;
    const rule = (a, b, c) => `${a}${"─".repeat(left)}${b}${"─".repeat(right)}${c}`;
    const rate = usage.cache_hit_rate;
    const cacheHit = Number.isFinite(rate) && rate >= 0 && rate <= 1 ? `${usage.cache_hit_rate_partial ? "~" : ""}${(rate * 100).toFixed(1)}%` : "—";
    const usageRows = [[left < 23 ? "Records" : "Usage records", usage.records ?? null], ["Input", usage.input_tokens ?? null], [left < 23 ? "Reused" : "Reused input", usage.cached_input_tokens ?? null],
      [left < 23 ? "Written" : "Cache write", usage.cache_write_input_tokens ?? null], ["Output", usage.output_tokens ?? null], [left < 23 ? "Partial" : "Partial records", usage.partial_records ?? null], ["Cache hit", cacheHit]];
    const requestRows = [["Total", requests], ["Active", inferenceActive], ["Completed", sum("completed")], ["Incomplete", sum("incomplete")], ["Failed", sum("failed")], ["Cancelled", sum("cancelled")]];
    if (sum("unknown")) { usageRows.push(["", ""]);requestRows.push(["Unknown", sum("unknown")]); }
    const title = compactTitle ? [`┌─ Usage ${"─".repeat(left - 8)}┬─ Requests ${"─".repeat(right - 11)}┐`]
      : [rule("┌", "┬", "┐"), row(cell("Usage / this run", undefined, left), cell(right < 23 ? "Requests" : "Model requests", undefined, right)), rule("├", "┼", "┤")];
    return [...title,
      ...usageRows.map(([label, value], index) => row(cell(label, value === undefined ? (label ? null : undefined) : value, left), cell(...(requestRows[index] || ["", undefined]), right))), rule("└", "┴", "┘")];
  }
  function render() {
    if (!running || !supported() || verbose) { frameDelay = 1000;return; }
    const width = Math.max(1, Math.min(160, Number(output.columns) || 80) - 1);
    const active = readFailed ? null : projection.activity;
    let motion = active === null ? "?" : active ? "●" : "○";
    frameDelay = subscribe && !active && !readFailed ? Math.max(1000, 10000 - Math.max(0, now() - lastRead)) : 1000;
    if (active && current.terminal_animation_enabled && !flagOff(env.CCDX_TERMINAL_ANIMATION) && width >= 24) {
      frame %= getTerminalAnimationCycleLength(current.theme);
      const metadata = TERMINAL_ANIMATION_THEMES.find(theme => theme.id === current.theme), index = metadata.startFrame + frame;
      motion = renderTerminalAnimationFrame(current.theme, index);
      motion = colorTerminalMotion(motion, current.color_theme, { output, env });
      if (Object.hasOwn(env, "NO_COLOR")) motion = stripVTControlCharacters(motion);
      frame = (frame + 1) % getTerminalAnimationCycleLength(current.theme);
      frameDelay = getTerminalAnimationFrameDelay(current.theme, index) + (frame === 0 ? metadata.loopPauseMs : 0);
    }
    if (dirty) {
      const usage = data.runtime_usage || {}, view = projection;
      const heading = readFailed ? updatedAt === null ? "Status unavailable" : `Previous data / ${new Date(updatedAt).toLocaleTimeString("en-GB")}`
        : `Running for ${terminalUptime(data.uptime_ms)}`;
      const webAddress = baseUrl ? `Web UI: ${baseUrl}` : "Web UI: address unavailable";
      const sourceHeader = view.sources ? `Enabled sources: ${view.sources.length}` : "Enabled sources: unknown";
      const appSize = width < 64 ? 13 : 15, setupSize = Math.max(10, Math.min(20, width - appSize - 7));
      const appRows = view.clients.map(client => `${clip(client.name, appSize - 1).padEnd(appSize)}${clip(client.setup, setupSize - 1).padEnd(setupSize)}${String(readFailed || client.active === null ? "—" : client.active).padStart(6)}`);
      const issue = view.issue?.label;
      const notice = issue ? `Last request issue: ${issue}`
        : lastNotice && notices ? `${notices} ${notices === 1 ? "notice" : "notices"}. Run ccdx status --details.`
          : imageRuntime?.error ? "Image tools need attention. Run ccdx app codex image status." : "";
      content = [clip(heading, width), clip(webAddress, width), sourceHeader,
        ...(view.sources ? wrap(view.sources.map(source => source.name).join(", "), width) : []),
        `${"App".padEnd(appSize)}${"Setup".padEnd(setupSize)}${"Active".padStart(6)}`, ...appRows,
        ...table(width, usage, view.requests, readFailed ? null : view.active, key => view.outcomes[key]),
        clip("Help: ccdx help   Stop: Ctrl+C", width), notice ? clip(notice, width) : ""];
      if (content.length + 1 >= (Number(output.rows) || 24)) {
        const grouped = Object.entries(view.clients.reduce((counts, client) => ({ ...counts, [client.setup]: (counts[client.setup] || 0) + 1 }), {})).map(([state, count]) => `${count} ${state.toLowerCase()}`).join(" · ");
        content = [clip(readFailed ? heading : webAddress, width), sourceHeader, clip(`Apps: ${grouped}`, width),
          ...table(width, usage, view.requests, readFailed ? null : view.active, key => view.outcomes[key], true), notice ? clip(notice, width) : ""];
      }
      dirty = false;
      styledTheme = undefined;
    }
    // Apply color after clipping/layout so escape sequences never consume columns.
    if (styledTheme !== current.color_theme) {
      styledTheme = current.color_theme;
      styledContent = ["klein", "pink"].includes(styledTheme) ? content.map(line => /^[┌│├└]/.test(line)
        ? colorTerminalText(line, styledTheme, { output, env }) : line) : content;
    }
    const body = [...styledContent, `${motion} ${active === null ? "Status unknown" : active ? "Active" : "Idle"}`];
    fits = body.length < (Number(output.rows) || 24);
    if (!fits) { frameDelay = 1000;return; }
    // Animation ticks do not read status; activity notifications update state.
    let update = "";
    if (lines && lines !== body.length) {
      update = `${lines > 1 ? `\x1b[${lines - 1}A` : ""}\r\x1b[J`;lines = 0;previous = [];
    }
    if (!lines) update += `${body.map(line => clear + line).join("\n")}\r`;
    else for (let index = 0; index < body.length; index++) {
      if (body[index] === previous[index]) continue;
      const offset = body.length - 1 - index;
      update += `${offset ? `\x1b[${offset}A` : ""}${clear}${body[index]}\r${offset ? `\x1b[${offset}B` : ""}`;
    }
    if (update) output.write(update);
    previous = body;lines = body.length;
  }
  function tick() {
    if (!running) return;
    if (now() - lastRead >= (subscribe ? 10000 : 1000) || !lastRead) {
      try {
        const next = snapshot(), nextPreferences = preferences();
        data = mergeActivity(next);projection = projectTerminalState(data);current = { ...current, ...nextPreferences };readFailed = false;updatedAt = now();
        if (!isTerminalAnimationTheme(current.theme)) current.theme = DEFAULT_TERMINAL_ANIMATION_THEME;
      } catch { readFailed = true; }
      lastRead = now();
      dirty = true;
    }
    render();
    timer = timers.setTimeout(tick, frameDelay);timer?.unref?.();
  }
  return {
    get enabled() { return supported() && fits && !verbose; },
    start() {
      if (running) return;running = true;live = null;lastRead = 0;tick();
      unsubscribe = subscribe?.(value => {
        if (!running) return;
        live = value;data = mergeActivity(data);projection = projectTerminalState(data);readFailed = false;updatedAt = now();dirty = true;
        if (timer) timers.clearTimeout(timer);tick();
      });
    },
    pause() { running = false;unsubscribe?.();unsubscribe = null;if (timer) timers.clearTimeout(timer);timer = null;if (lines) output.write("\n");lines = 0;previous = [];dirty = true; },
    image(value) { imageRuntime = value;dirty = true; },
    beginRequest() { dirty = true;return () => { dirty = true; }; },
    log(method, args) {
      const message = redactDiagnosticText(format(...args));
      if (verbose) { (method === "error" || method === "warn" ? errorOutput : output).write(`${message}\n`);return; }
      const trimmed = message.trim();
      if (lastNotice && isModelOrCopilotNotice(lastNotice) && isModelOrCopilotRecovery(trimmed)) {
        lastNotice = "";lastNoticeAt = null;dirty = true;return;
      }
      if (method !== "error" && method !== "warn" && !/^\[(WARN|ERR)\]/.test(trimmed)) return;
      notices++;lastNotice = formatNotice(message);lastNoticeAt = now();dirty = true;
      if ((!supported() || !fits) && lastNotice !== lastPrintedNotice) { errorOutput.write(`${lastNotice}\n`);lastPrintedNotice = lastNotice; }
    },
    clearNotice() { lastNotice = "";lastNoticeAt = null;dirty = true; },
    snapshot() { return { notices, last_notice: lastNotice || null, last_notice_at: lastNoticeAt === null ? null : new Date(lastNoticeAt).toISOString(), mode: verbose ? "verbose" : supported() && fits ? "status" : "plain",
      data_state: readFailed ? updatedAt === null ? "unavailable" : "stale" : updatedAt === null ? "unknown" : "current", updated_at: updatedAt === null ? null : new Date(updatedAt).toISOString() }; },
    apply(value) { if (value.theme && value.theme !== current.theme) frame = 0;current = { ...current, ...value };lastRead = 0; },
    cleanup() { running = false;unsubscribe?.();unsubscribe = null;if (timer) timers.clearTimeout(timer);timer = null;if (lines) output.write("\n");lines = 0;output.off?.("resize", resized); },
  };
}

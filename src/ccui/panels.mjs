import { randomUUID } from "node:crypto";
import { createCcuiProjection } from "./stream.mjs";

const lifetimeMs = 30 * 60_000;
const maxPanels = 64;
export const CCUI_MAX_KEYS = 64;
export const CCUI_MAX_TOTAL_UPDATES = 2048;
const maxTotalUpdates = CCUI_MAX_TOTAL_UPDATES;
export const CCUI_VALUE_LIMIT = 1e12;
export const CCUI_LABEL_LIMIT = 100;
export const CCUI_METRIC_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const MAX_DECIMAL_EXPONENT_SPREAD = 24;

const CLIENT_TOOL_CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "shell_call",
  "computer_call",
  "mcp_approval_request",
]);
const CLIENT_TOOL_OUTPUT_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "local_shell_call_output",
  "shell_call_output",
  "computer_call_output",
  "mcp_approval_response",
]);

const isLabel = value => typeof value === "string" && value.trim().length > 0 && value.length <= CCUI_LABEL_LIMIT;
const numeric = value => Number.isFinite(value) && Math.abs(value) <= CCUI_VALUE_LIMIT;

function parseDecimal(num) {
  const normalized = Object.is(num, -0) ? "0" : String(num).toLowerCase();
  const [mantissa, expPart] = normalized.split("e");
  const baseExp = expPart ? Number(expPart) : 0;
  const dot = mantissa.indexOf(".");
  const digits = dot < 0 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1);
  const fracLen = dot < 0 ? 0 : mantissa.length - dot - 1;
  return { digits: BigInt(digits), exp: baseExp - fracLen };
}

function formatDecimal(scaled, scale) {
  if (scaled === 0n) return 0;
  const negative = scaled < 0n;
  const raw = (negative ? -scaled : scaled).toString();
  let text;
  if (scale >= 0) {
    text = raw + "0".repeat(scale);
  } else {
    const shift = -scale;
    text = raw.length > shift
      ? `${raw.slice(0, raw.length - shift)}.${raw.slice(raw.length - shift)}`
      : `0.${"0".repeat(shift - raw.length)}${raw}`;
  }
  return Number(negative ? `-${text}` : text);
}

// Match the WHATWG HTML <input type="range"> step-mismatch sanitization algorithm
// using exact base-10 arithmetic so server, model instructions, and browser agree.
function alignRange(min, max, step, value) {
  const parts = [min, max, step, value].map(parseDecimal);
  const nonZero = parts.filter(p => p.digits !== 0n);
  if (!nonZero.length) return null;
  const minExp = Math.min(...nonZero.map(p => p.exp));
  const maxExp = Math.max(...nonZero.map(p => p.exp));
  if (!Number.isSafeInteger(minExp) || !Number.isSafeInteger(maxExp)
    || maxExp - minExp > MAX_DECIMAL_EXPONENT_SPREAD) return null;
  const [minS, maxS, stepS, valS] = parts.map(p => (
    p.digits === 0n ? 0n : p.digits * (10n ** BigInt(p.exp - minExp))
  ));
  if (stepS <= 0n || minS >= maxS || valS < minS || valS > maxS) return null;
  const span = maxS - minS;
  if (stepS > span) return null;
  const maxK = span / stepS;
  const diff = valS - minS;
  const rem = diff % stepS;
  let k = diff / stepS + (rem * 2n >= stepS ? 1n : 0n);
  if (k > maxK) k = maxK;
  const snappedS = minS + k * stepS;
  const effectiveMaxS = minS + maxK * stepS;
  const snapped = formatDecimal(snappedS, minExp);
  const effectiveMax = formatDecimal(effectiveMaxS, minExp);
  if (!numeric(snapped) || !numeric(effectiveMax)) return null;
  return {
    value: snapped,
    adjustedFrom: snappedS === valS ? null : value,
    effectiveMax,
    maxReachable: effectiveMaxS === maxS,
  };
}

function panelDefinition({ title, range, calculation } = {}) {
  if (!isLabel(title)) throw Error("Provide a panel title.");
  const definition = { title: title.trim() };
  let adjustments = null;
  if (range !== undefined) {
    const { label: name, min, max, step, value } = range ?? {};
    if (!isLabel(name) || ![min, max, step, value].every(numeric)) {
      throw Error("Provide a valid range label, bounds, step, and initial value.");
    }
    const aligned = alignRange(min, max, step, value);
    if (!aligned) throw Error("Provide a valid range label, bounds, step, and initial value.");
    definition.range = { label: name.trim(), min, max: aligned.effectiveMax, step, value: aligned.value };
    if (aligned.adjustedFrom !== null || !aligned.maxReachable) {
      adjustments = {
        ...(aligned.adjustedFrom !== null ? { snappedValueFrom: aligned.adjustedFrom } : {}),
        ...(!aligned.maxReachable ? { adjustedMaxFrom: max, effectiveMax: aligned.effectiveMax } : {}),
      };
    }
  }
  if (calculation !== undefined) {
    const { label: name, metricKey, operation } = calculation ?? {};
    if (!definition.range || !isLabel(name) || typeof metricKey !== "string" || !CCUI_METRIC_KEY.test(metricKey)
      || operation !== "multiply") {
      throw Error("A calculation requires a range, a label, a metric key, and a supported operation.");
    }
    definition.calculation = { label: name.trim(), metricKey, operation };
  }
  return { definition, adjustments };
}

export function extractCcuiRequestContinuation({ sourceScope, sessionId, previousResponseId, input } = {}) {
  const prevId = typeof previousResponseId === "string" && previousResponseId ? previousResponseId : null;
  const trimmedSession = typeof sessionId === "string" ? sessionId.trim() : "";
  const session = trimmedSession && trimmedSession.length <= 264 && !/[\u0000-\u001f\u007f]/.test(trimmedSession)
    ? trimmedSession : null;
  let answeredCallIds = null;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== "object" || !CLIENT_TOOL_OUTPUT_TYPES.has(item.type)) continue;
      const id = item.call_id || item.approval_request_id || item.id;
      if (typeof id === "string" && id) (answeredCallIds ??= new Set()).add(id);
    }
  }
  return {
    sourceScope: typeof sourceScope === "string" ? sourceScope : "",
    sessionId: session,
    previousResponseId: prevId,
    answeredCallIds,
  };
}

export function ccuiResponseOutcome(response) {
  if (!response || response.status !== "completed") return { status: "interrupted", continuation: null };
  let pendingCallIds = null;
  if (Array.isArray(response.output)) {
    for (const item of response.output) {
      if (!item || typeof item !== "object" || !CLIENT_TOOL_CALL_TYPES.has(item.type)) continue;
      const id = item.call_id || item.id;
      if (typeof id === "string" && id) (pendingCallIds ??= new Set()).add(id);
    }
  }
  if (pendingCallIds) {
    const responseId = typeof response.id === "string" && response.id ? response.id : null;
    return { status: "live", continuation: { responseId, pendingCallIds } };
  }
  return { status: "complete", continuation: null };
}

export function createCcuiPanels(now = Date.now) {
  const panels = new Map();
  function prune() {
    for (const [id, panel] of panels) {
      if (panel.expires <= now()) panels.delete(id);
    }
  }
  function get(id) {
    const panel = panels.get(id);
    if (panel && panel.expires > now()) return panel;
    panels.delete(id);
    return null;
  }
  function openEntry(args = {}) {
    const { definition, adjustments } = panelDefinition(args);
    prune();
    if (panels.size >= maxPanels) throw Error("Too many active CCUI panels. Try again after an existing panel expires.");
    const job = randomUUID();
    panels.set(job, {
      rows: new Map(),
      revision: 0,
      totalUpdates: 0,
      expires: now() + lifetimeMs,
      owner: null,
      status: "live",
      ignored: 0,
      dropped: 0,
      unclosed: false,
      scope: null,
      continuation: null,
    });
    return { data: { job, ...definition }, adjustments };
  }
  return {
    open(args = {}) {
      return openEntry(args).data;
    },
    openDetailed(args = {}) {
      return openEntry(args);
    },
    read(job, since) {
      if (typeof job !== "string" || !Number.isSafeInteger(since) || since < 0) throw Error("Invalid CCUI update cursor.");
      const panel = get(job);
      if (!panel) return { patches: [], status: "expired" };
      const patches = [];
      for (const row of panel.rows.values()) {
        if (row.revision > since) patches.push(row);
      }
      patches.sort((a, b) => a.revision - b.revision);
      const truncated = panel.dropped > 0;
      return {
        patches,
        status: panel.status,
        ...(truncated ? { truncated: true, dropped: panel.dropped } : {}),
        ...(panel.ignored > 0 ? { ignored: panel.ignored } : {}),
        ...(panel.unclosed ? { unclosed: true } : {}),
      };
    },
    projection(requestContext = null) {
      if (!panels.size) return null;
      prune();
      const reqSource = typeof requestContext?.sourceScope === "string" && requestContext.sourceScope ? requestContext.sourceScope : null;
      const reqSession = typeof requestContext?.sessionId === "string" && requestContext.sessionId ? requestContext.sessionId : null;
      const scopeMatches = scope => scope.sourceScope === reqSource && scope.sessionId === reqSession;
      const isSuppressibleTerminal = panel => panel.status !== "live" && panel.scope !== null && scopeMatches(panel.scope);
      if (![...panels.values()].some(panel => (panel.status === "live" && !panel.owner) || isSuppressibleTerminal(panel))) return null;
      const owner = {};
      const claimed = new Map();
      if (requestContext && reqSource !== null) {
        for (const [job, panel] of panels) {
          if (panel.status !== "live" || panel.owner || !panel.continuation) continue;
          if (!scopeMatches(panel.continuation)) continue;
          const prevMatch = Boolean(requestContext.previousResponseId
            && panel.continuation.responseId
            && requestContext.previousResponseId === panel.continuation.responseId);
          // Bare call_id matching is only safe when bound to an explicit session and verified source.
          let callMatch = false;
          if (!prevMatch && reqSession !== null && requestContext.answeredCallIds && panel.continuation.pendingCallIds) {
            for (const id of requestContext.answeredCallIds) {
              if (panel.continuation.pendingCallIds.has(id)) { callMatch = true; break; }
            }
          }
          if (prevMatch || callMatch) {
            panel.owner = owner;
            claimed.set(job, panel);
          }
        }
      }
      return createCcuiProjection({
        claim(job) {
          if (claimed.has(job)) return true;
          const panel = get(job);
          if (!panel) return false;
          // Suppress protocol fences for same-scope terminal panels without mutating them (e.g. client retry after 503).
          if (isSuppressibleTerminal(panel)) return true;
          if (panel.status !== "live" || panel.owner) return false;
          if (panel.scope && !scopeMatches(panel.scope)) return false;
          panel.scope ??= { sourceScope: reqSource, sessionId: reqSession };
          panel.owner = owner;
          claimed.set(job, panel);
          return true;
        },
        patch(job, raw) {
          const panel = claimed.get(job);
          if (!panel || panel.status !== "live") return;
          const { key, label, value } = raw ?? {};
          if (typeof key !== "string" || !CCUI_METRIC_KEY.test(key) || !isLabel(label) || !numeric(value)) {
            panel.ignored += 1;
            return;
          }
          if (panel.totalUpdates >= maxTotalUpdates || (!panel.rows.has(key) && panel.rows.size >= CCUI_MAX_KEYS)) {
            panel.dropped += 1;
            return;
          }
          panel.totalUpdates += 1;
          panel.revision += 1;
          panel.rows.set(key, { revision: panel.revision, key, label: label.trim(), value });
        },
        warn(job, kind) {
          const panel = claimed.get(job);
          if (!panel || panel.status !== "live") return;
          if (kind === "unclosed_fence") panel.unclosed = true;
          else panel.ignored += 1;
        },
        finish(status, continuation = null) {
          for (const panel of claimed.values()) {
            if (panel.owner === owner) panel.owner = null;
            if (panel.status !== "live") continue;
            if (status === "retry") continue;
            if (status === "live") {
              panel.continuation = {
                sourceScope: reqSource,
                sessionId: reqSession,
                responseId: continuation?.responseId ?? null,
                pendingCallIds: continuation?.pendingCallIds ?? null,
              };
              continue;
            }
            panel.continuation = null;
            panel.status = status === "complete" && panel.unclosed ? "incomplete" : status;
          }
          claimed.clear();
        },
      });
    },
  };
}

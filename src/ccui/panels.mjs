import { randomUUID } from "node:crypto";
import { createCcuiProjection } from "./stream.mjs";
import { alignCcuiRange, applyCcuiUiPatch, ccuiUiState, isCcuiStateKey, normalizeCcuiState, validateCcuiState, validateCcuiUi } from "./ui.mjs";

const lifetimeMs = 30 * 60_000;
const maxPanels = 64;
export const CCUI_MAX_KEYS = 64;
export const CCUI_MAX_TOTAL_UPDATES = 2048;
const maxTotalUpdates = CCUI_MAX_TOTAL_UPDATES;
export const CCUI_VALUE_LIMIT = 1e12;
export const CCUI_LABEL_LIMIT = 100;
export const CCUI_METRIC_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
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

const alignRange = alignCcuiRange;

function panelDefinition({ title, range, calculation, ui, state } = {}) {
  if (!isLabel(title)) throw Error("Provide a panel title.");
  const definition = { title: title.trim() };
  let adjustments = null, uiKeys = null;
  if (ui !== undefined) {
    const validated = validateCcuiUi(ui);
    const initial = validateCcuiState(state);
    const defaults = ccuiUiState(validated.nodes, initial);
    uiKeys = new Set([...validated.keys, ...defaults.keys]);
    if (uiKeys.size > 64) throw Error("CCUI interface and initial state exceed 64 named keys.");
    definition.ui = validated.nodes;
    definition.state = { ...defaults.state };
  } else if (state !== undefined) throw Error("CCUI state requires a composable interface.");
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
  return { definition, adjustments, uiKeys };
}

function dynamicPanel(panel) {
  if (Array.isArray(panel.ui)) return;
  panel.ui = [];
  panel.state = Object.fromEntries([...panel.rows].filter(([name]) => isCcuiStateKey(name)).map(([name, row]) => [name, row.value]));
  panel.stateKeys = new Set(Object.keys(panel.state));
  panel.uiRevision = 0;
  panel.stateRevision = 0;
}

function mergeUi(panel, validated, { preserve = true } = {}) {
  const defaults = ccuiUiState(validated.nodes);
  const current = new Set([...validated.keys, ...defaults.keys]);
  if (preserve) for (const name of panel.stateKeys || []) if (isCcuiStateKey(name) && panel.state && Object.hasOwn(panel.state, name)) current.add(name);
  if (current.size > 64) throw Error("CCUI interface and state exceed 64 named keys.");
  const next = {};
  for (const name of current) if (panel.state && Object.hasOwn(panel.state, name)) next[name] = panel.state[name];
  for (const [name, value] of Object.entries(defaults.state)) if (!Object.hasOwn(next, name)) next[name] = value;
  panel.ui = validated.nodes;
  panel.state = normalizeCcuiState(validated.nodes, next);
  panel.stateKeys = current;
}

function changedState(panel, value, bump = true) {
  value = normalizeCcuiState(panel.ui, value);
  const next = { ...panel.state };
  let changed = false;
  for (const [name, item] of Object.entries(value)) {
    if (Object.hasOwn(next, name) && next[name] === item) continue;
    next[name] = item;
    changed = true;
  }
  if (!changed) return false;
  panel.state = next;
  if (bump) panel.stateRevision = ++panel.revision;
  return true;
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
    const { definition, adjustments, uiKeys } = panelDefinition(args);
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
      ...(Array.isArray(definition.ui) ? { ui: definition.ui, state: definition.state, stateKeys: uiKeys, uiRevision: 0, stateRevision: 0 } : {}),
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
      const dynamic = Array.isArray(panel.ui);
      return {
        patches,
        status: panel.status,
        ...(truncated ? { truncated: true, dropped: panel.dropped } : {}),
        ...(panel.ignored > 0 ? { ignored: panel.ignored } : {}),
        ...(panel.unclosed ? { unclosed: true } : {}),
        ...(dynamic ? { revision: panel.revision } : {}),
        ...(dynamic && (since === 0 || panel.uiRevision > since) ? { ui: panel.ui } : {}),
        ...(dynamic && (since === 0 || panel.stateRevision > since) ? { state: { ...panel.state } } : {}),
      };
    },
    saveState(job, state) {
      if (typeof job !== "string") throw Error("Invalid CCUI panel.");
      const panel = get(job);
      if (!panel || !Array.isArray(panel.ui)) return { status: panel ? "unavailable" : "expired" };
      const value = validateCcuiState(state, panel.stateKeys);
      if (!value) throw Error("CCUI state is required.");
      changedState(panel, value);
      return { status: panel.status, revision: panel.revision };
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
          const dynamic = raw && (raw.ui !== undefined || raw.patch !== undefined || raw.state !== undefined);
          if (dynamic) {
            if (panel.totalUpdates >= maxTotalUpdates) { panel.dropped += 1;return; }
            try {
              const candidate = { ...panel, state: panel.state ? { ...panel.state } : undefined,
                stateKeys: panel.stateKeys ? new Set(panel.stateKeys) : undefined };
              let uiChanged = false, stateChanged = false;
              if (raw.ui !== undefined) {
                const validated = validateCcuiUi(raw.ui);
                dynamicPanel(candidate);
                if (JSON.stringify(candidate.ui) !== JSON.stringify(validated.nodes)) {
                  mergeUi(candidate, validated);
                  uiChanged = true;
                }
              }
              if (raw.patch !== undefined) {
                if (!Array.isArray(candidate.ui)) throw Error("CCUI patch requires an interface.");
                const validated = applyCcuiUiPatch(candidate.ui, raw.patch);
                mergeUi(candidate, validated);
                uiChanged = true;
              }
              if (raw.state !== undefined) {
                dynamicPanel(candidate);
                const explicit = validateCcuiState(raw.state);
                if (candidate.ui.length === 0) for (const name of Object.keys(explicit || {})) candidate.stateKeys.add(name);
                if (candidate.stateKeys.size > 64) throw Error("CCUI state exceeds 64 named keys.");
                const accepted = validateCcuiState(explicit, candidate.stateKeys);
                stateChanged = changedState(candidate, accepted || {}, false);
              }
              if (uiChanged || stateChanged) {
                panel.ui = candidate.ui;
                panel.state = candidate.state;
                panel.stateKeys = candidate.stateKeys;
                panel.totalUpdates += 1;
                panel.revision += 1;
                if (uiChanged) panel.uiRevision = panel.revision;
                if (stateChanged) panel.stateRevision = panel.revision;
              }
            } catch { panel.ignored += 1; }
            return;
          }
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
          if (Array.isArray(panel.ui) && isCcuiStateKey(key) && (panel.stateKeys.has(key) || panel.stateKeys.size < 64)) {
            panel.stateKeys.add(key);
            if (changedState(panel, { [key]: value }, false)) panel.stateRevision = panel.revision;
          }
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

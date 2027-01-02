import { createHash, randomUUID } from "node:crypto";
import { extractSessionImageClaims, extractToolOutputSavedPaths, isCcuiImagegenCall } from "./assets.mjs";
import { CCUI_JSX_MAX_BYTES, compileCcuiJsx } from "./compiler.mjs";
import { createCcuiProjection } from "./stream.mjs";
import { alignCcuiRange, applyCcuiUiPatch, CCUI_UI_BYTES, ccuiStateValueEqual, ccuiUiState, cloneCcuiStateValue, interactiveCcuiUiKeys, isCcuiStateKey, normalizeCcuiRanges, normalizeCcuiState, reconcileCcuiChoiceState, validateCcuiState, validateCcuiUi } from "./ui.mjs";

const lifetimeMs = 30 * 60_000;
const maxPanels = 64;
export const CCUI_MAX_KEYS = 64;
export const CCUI_MAX_TOTAL_UPDATES = 2048;
export const CCUI_MAX_WAITERS_PER_PANEL = 16;
export const CCUI_PENDING_ASSET_TIMEOUT_MS = 15_000;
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
const CCUI_JOB_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const CCUI_OUTPUT_FENCE_PATTERN = /(?:^|\n) {0,3}(?:`{3,}|~{3,})ccui(?:-jsx)? ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?=[ \t]*(?:\r?\n|$))/g;
const CCUI_COMPLETE_TEXT_PATTERN = /(?:^|\n)Panel ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}) is complete and ready from its initial interface\./g;
const CCUI_MAX_OPENED_PANEL_JOBS = 64;
const CCUI_MAX_PENDING_OPEN_CALLS = 256;
const CCUI_OUTPUT_SCAN_MAX_CHARS = 64 * 1024;
const CCUI_OUTPUT_JSON_MAX_CHARS = 256 * 1024;
const CCUI_OPEN_PANEL_OUTPUT_TYPES = new Set(["function_call_output", "custom_tool_call_output", "mcp_call"]);

const isLabel = value => typeof value === "string" && value.trim().length > 0 && value.length <= CCUI_LABEL_LIMIT;
const numeric = value => Number.isFinite(value) && Math.abs(value) <= CCUI_VALUE_LIMIT;

const alignRange = alignCcuiRange;

function rewriteProgramAssets(stmts, resolveRef) {
  if (!Array.isArray(stmts) || typeof resolveRef !== "function") return;
  const visitExpr = node => {
    if (!node || typeof node !== "object") return;
    if (node.k === "jsx") {
      for (const prop of node.props || []) {
        if (!prop.spread && prop.name === "asset" && prop.val?.k === "lit" && typeof prop.val.v === "string") {
          const id = resolveRef(prop.val.v);
          prop.val = { k: "lit", v: id || "" };
        } else {
          visitExpr(prop.spread ? prop.expr : prop.val);
        }
      }
      for (const ch of node.children || []) visitExpr(ch);
      return;
    }
    for (const val of Object.values(node)) {
      if (Array.isArray(val)) val.forEach(item => { if (item && typeof item === "object") visitExpr(item); });
      else if (val && typeof val === "object") visitExpr(val);
    }
  };
  for (const s of stmts) visitExpr(s);
}

function rewriteUiAssets(nodes, resolveRef, stripped = null) {
  if (!Array.isArray(nodes) || typeof resolveRef !== "function") return;
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    if (node.type === "image" && typeof node.asset === "string") {
      const raw = node.asset;
      const id = resolveRef(raw);
      if (stripped && raw && !id) stripped.set(node.id, raw);
      node.asset = id || "";
    }
    if (Array.isArray(node.children)) rewriteUiAssets(node.children, resolveRef, stripped);
  }
}

function panelDefinition({ title, range, calculation, ui, state, jsx, complete } = {}) {
  if (!isLabel(title)) throw Error("Provide a panel title.");
  if (complete !== undefined && typeof complete !== "boolean") throw Error("CCUI complete must be a boolean.");
  if (complete === true && ui === undefined && jsx === undefined) throw Error("CCUI complete requires an initial ui or jsx interface.");
  const definition = { title: title.trim() };
  let adjustments = null, uiKeys = null, program = null, pendingUiAssets = null, hasStrippedProgramAssets = false;
  if (jsx !== undefined && ui !== undefined) throw Error("Specify either jsx or ui, not both.");
  if (jsx !== undefined) {
    if (typeof jsx !== "string" || !jsx.trim()) throw Error("Provide non-empty CCUI JSX source.");
    const compiled = compileCcuiJsx(jsx, { final: true, programId: 1 });
    if (!compiled.ok) throw Error(compiled.error || "Invalid CCUI JSX.");
    program = compiled.program;
    if (program.assets?.length) {
      rewriteProgramAssets(program.body, () => null);
      program.assets = [];
      hasStrippedProgramAssets = true;
    }
    const initial = validateCcuiState(state, undefined, { allowLists: true });
    uiKeys = new Set([...(program.keys || []), ...Object.keys(initial || {})]);
    if (uiKeys.size > 64) throw Error("CCUI interface and initial state exceed 64 named keys.");
    definition.program = program;
    const normalizedInitial = normalizeCcuiRanges(program.ranges, initial || {});
    definition.state = Object.fromEntries(Object.entries(normalizedInitial).map(([k, v]) => [k, cloneCcuiStateValue(v)]));
  } else if (ui !== undefined) {
    const validated = validateCcuiUi(ui);
    const stripped = new Map();
    rewriteUiAssets(validated.nodes, () => null, stripped);
    if (stripped.size) pendingUiAssets = stripped;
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
  return { definition, adjustments, uiKeys, program, complete: complete === true, pendingUiAssets, hasStrippedProgramAssets };
}

function dynamicPanel(panel, referencedKeys = null) {
  if (Array.isArray(panel.ui)) return;
  panel.ui = [];
  const entries = [...panel.rows].filter(([name]) => isCcuiStateKey(name) && (!referencedKeys?.size || referencedKeys.has(name)));
  panel.state = Object.fromEntries(entries.map(([name, row]) => [name, row.value]));
  panel.stateKeys = new Set(Object.keys(panel.state));
  if (!referencedKeys?.size && panel.stateKeys.size) panel.legacySeededKeys = new Set(panel.stateKeys);
  else delete panel.legacySeededKeys;
  panel.uiRevision = 0;
  panel.stateRevision = 0;
}

function stateChangedFrom(prevState, nextState) {
  const prevKeys = prevState ? Object.keys(prevState) : [];
  const nextKeys = nextState ? Object.keys(nextState) : [];
  if (prevKeys.length !== nextKeys.length) return true;
  for (const name of nextKeys) {
    if (!prevState || !Object.hasOwn(prevState, name) || !ccuiStateValueEqual(prevState[name], nextState[name])) return true;
  }
  return false;
}

function mergeUi(panel, validated, { preserve = true, preferredKeys = null, reconcileAbsent = true } = {}) {
  const prevState = panel.state;
  const defaults = ccuiUiState(validated.nodes, undefined, { reconcileChoices: false });
  const current = new Set([...validated.keys, ...defaults.keys]);
  if (current.size > CCUI_MAX_KEYS) throw Error("CCUI interface and state exceed 64 named keys.");
  const wasLegacySeeded = panel.legacySeededKeys ? new Set(panel.legacySeededKeys) : new Set();
  const nextLegacySeeded = new Set(wasLegacySeeded);
  for (const name of current) nextLegacySeeded.delete(name);
  if (preserve) {
    for (const name of panel.stateKeys || []) {
      if (isCcuiStateKey(name) && !wasLegacySeeded.has(name) && panel.state && Object.hasOwn(panel.state, name)) current.add(name);
    }
    if (current.size > CCUI_MAX_KEYS) throw Error("CCUI interface and state exceed 64 named keys.");
    if (nextLegacySeeded.size) {
      const preferred = preferredKeys ? new Set(preferredKeys) : null;
      if (preferred?.size) {
        for (const name of nextLegacySeeded) {
          if (current.size >= CCUI_MAX_KEYS) break;
          if (preferred.has(name) && isCcuiStateKey(name) && panel.state && Object.hasOwn(panel.state, name)) current.add(name);
        }
      }
      for (const name of nextLegacySeeded) {
        if (current.size >= CCUI_MAX_KEYS) break;
        if (!current.has(name) && isCcuiStateKey(name) && panel.state && Object.hasOwn(panel.state, name)) current.add(name);
      }
      for (const name of [...nextLegacySeeded]) if (!current.has(name)) nextLegacySeeded.delete(name);
    }
  } else {
    nextLegacySeeded.clear();
  }
  if (current.size > CCUI_MAX_KEYS) throw Error("CCUI interface and state exceed 64 named keys.");
  const retired = panel.retiredKeys ? new Set(panel.retiredKeys) : new Set();
  for (const name of current) retired.delete(name);
  for (const name of panel.stateKeys || []) {
    if (!isCcuiStateKey(name) || current.has(name) || wasLegacySeeded.has(name)) continue;
    retired.delete(name);
    retired.add(name);
    while (retired.size > CCUI_MAX_KEYS) retired.delete(retired.values().next().value);
  }
  const next = {};
  for (const name of current) if (panel.state && Object.hasOwn(panel.state, name)) next[name] = panel.state[name];
  for (const [name, value] of Object.entries(defaults.state)) if (!Object.hasOwn(next, name)) next[name] = value;
  const reconciledState = reconcileCcuiChoiceState(validated.nodes, next, { reconcileAbsent });
  const normalizedState = normalizeCcuiState(validated.nodes, reconciledState);
  panel.ui = validated.nodes;
  panel.state = normalizedState;
  panel.stateKeys = current;
  panel.retiredKeys = retired;
  if (nextLegacySeeded.size) panel.legacySeededKeys = nextLegacySeeded;
  else delete panel.legacySeededKeys;
  return stateChangedFrom(prevState, normalizedState);
}

function normalizePanelState(panel, value) {
  let normalized = normalizeCcuiState(panel.ui, value);
  if (panel.program?.ranges?.length) normalized = normalizeCcuiRanges(panel.program.ranges, normalized);
  return normalized;
}

function applyNormalizedState(panel, value, bump = true) {
  const next = { ...panel.state };
  let changed = false;
  for (const [name, item] of Object.entries(value)) {
    if (Object.hasOwn(next, name) && ccuiStateValueEqual(next[name], item)) continue;
    next[name] = cloneCcuiStateValue(item);
    changed = true;
  }
  if (!changed) return false;
  panel.state = next;
  if (bump) panel.stateRevision = ++panel.revision;
  return true;
}

function changedState(panel, value, bump = true) {
  return applyNormalizedState(panel, normalizePanelState(panel, value), bump);
}

const uiSigCache = new WeakMap();
function getUiSig(nodes) {
  if (!Array.isArray(nodes)) return null;
  let sig = uiSigCache.get(nodes);
  if (sig === undefined) {
    sig = JSON.stringify(nodes);
    uiSigCache.set(nodes, sig);
  }
  return sig;
}

const isScalarMetricValue = value => typeof value === "boolean" || numeric(value) || typeof value === "string";

function syncUiMetricLiterals(nodes, prevNodes, candidate, prevState, explicitStateSet) {
  let changed = false;
  const interactive = interactiveCcuiUiKeys(nodes);
  const visit = list => {
    if (!Array.isArray(list)) return;
    for (const node of list) {
      if (node?.type === "metric" && isCcuiStateKey(node.key)
        && !interactive.has(node.key)
        && !explicitStateSet.has(node.key)
        && isScalarMetricValue(node.value)) {
        const prevNode = findCcuiNodeById(prevNodes, node.id);
        const unchangedLiteral = Boolean(prevNode?.type === "metric" && prevNode.key === node.key && Object.is(prevNode.value, node.value));
        if (!unchangedLiteral) {
          const updated = changedState(candidate, { [node.key]: node.value }, false);
          const prevHad = Boolean(prevState && Object.hasOwn(prevState, node.key));
          if (updated || !prevHad || !ccuiStateValueEqual(prevState[node.key], candidate.state[node.key])) changed = true;
        }
      }
      if (Array.isArray(node?.children)) visit(node.children);
    }
  };
  visit(nodes);
  return changed;
}

function findCcuiNodeById(nodes, id) {
  if (!Array.isArray(nodes)) return null;
  for (const node of nodes) {
    if (node?.id === id) return node;
    if (Array.isArray(node?.children)) {
      const found = findCcuiNodeById(node.children, id);
      if (found) return found;
    }
  }
  return null;
}

function normalizeCallId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function normalizeSessionId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 264 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function canonicalJsonValue(value) {
  if (value === null || typeof value !== "object") {
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map(item => (item === undefined || typeof item === "function" || typeof item === "symbol"
      ? null : canonicalJsonValue(item)));
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
    out[key] = canonicalJsonValue(entry);
  }
  return out;
}

function ccuiOpenArgsDigest(args) {
  const normalized = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  return createHash("sha256").update(JSON.stringify(canonicalJsonValue(normalized))).digest("hex");
}

function parseOpenPanelArguments(item) {
  const raw = item.type === "custom_tool_call" && item.arguments === undefined ? item.input : item.arguments;
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  return null;
}

export function isCcuiOpenPanelCall(item) {
  if (!item || typeof item !== "object") return false;
  if (item.type === "function_call" || item.type === "custom_tool_call") {
    if ((item.namespace === "ccui" || item.namespace === "mcp__ccui") && item.name === "open_panel") {
      return true;
    }
    return !item.namespace
      && typeof item.name === "string"
      && /^(?:mcp__ccui__open_panel|ccui(?:__|[:./])open_panel)$/i.test(item.name);
  }
  if (item.type === "mcp_call") {
    return item.server_label === "ccui" && item.name === "open_panel" && !item.error;
  }
  return false;
}

function isCcuiPanelDescriptor(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && typeof value.job === "string" && CCUI_JOB_ID_PATTERN.test(value.job)
    && (typeof value.title === "string" || Array.isArray(value.ui) || Boolean(value.program) || Boolean(value.range)));
}

function collectOpenedPanelJobsFromText(text, add) {
  if (typeof text !== "string" || !text) return;
  if (text.length <= CCUI_OUTPUT_JSON_MAX_CHARS && (text.includes("\"job\"") || text.includes("\"content\""))) {
    const trimmed = text.trimStart();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          collectOpenedPanelJobsFromObject(parsed, add, 1);
          return;
        }
      } catch { /* ignore non-JSON tool text */ }
    }
  }
  const bounded = text.length > CCUI_OUTPUT_SCAN_MAX_CHARS ? text.slice(0, CCUI_OUTPUT_SCAN_MAX_CHARS) : text;
  if (bounded.includes("ccui")) {
    for (const match of bounded.matchAll(CCUI_OUTPUT_FENCE_PATTERN)) add(match[1]);
  }
  if (bounded.includes("is complete and ready from its initial interface.")) {
    for (const match of bounded.matchAll(CCUI_COMPLETE_TEXT_PATTERN)) add(match[1]);
  }
}

function collectOpenedPanelJobsFromParts(parts, add, depth = 0) {
  if (!Array.isArray(parts) || depth > 2) return;
  for (const part of parts) {
    if (typeof part === "string") {
      collectOpenedPanelJobsFromText(part, add);
    } else if (part && typeof part === "object") {
      if (typeof part.text === "string") collectOpenedPanelJobsFromText(part.text, add);
      else collectOpenedPanelJobsFromObject(part, add, depth + 1);
    }
  }
}

function collectOpenedPanelJobsFromObject(obj, add, depth = 0) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || depth > 2 || obj.isError === true) return;
  if (isCcuiPanelDescriptor(obj)) add(obj.job);
  if (isCcuiPanelDescriptor(obj.structuredContent)) add(obj.structuredContent.job);
  if (Array.isArray(obj.content)) collectOpenedPanelJobsFromParts(obj.content, add, depth + 1);
}

function collectOpenedPanelJobsFromOutput(output, add) {
  if (typeof output === "string") {
    collectOpenedPanelJobsFromText(output, add);
  } else if (Array.isArray(output)) {
    collectOpenedPanelJobsFromParts(output, add, 0);
  } else if (output && typeof output === "object") {
    collectOpenedPanelJobsFromObject(output, add, 0);
  }
}

function extractOpenedPanelOutputs(input, assetInput) {
  if (!Array.isArray(input) || !input.length) return null;
  const callItemsById = new Map();
  const recordCalls = items => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      if (!CLIENT_TOOL_CALL_TYPES.has(item.type) && item.type !== "mcp_call") continue;
      const callId = normalizeCallId(item.call_id);
      const itemId = normalizeCallId(item.id);
      const record = id => {
        if (!id) return;
        const existing = callItemsById.get(id);
        if (existing && !isCcuiOpenPanelCall(existing)) return;
        callItemsById.set(id, item);
      };
      if (callId) record(callId);
      if (itemId && itemId !== callId) record(itemId);
    }
  };
  recordCalls(assetInput);
  if (input !== assetInput) recordCalls(input);

  let outputs = null;
  const seenKeys = new Set();

  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    if (!item || typeof item !== "object" || !CCUI_OPEN_PANEL_OUTPUT_TYPES.has(item.type)) continue;
    let callId = null;
    let isMcpCall = false;
    let verifiedInRequestCall = false;
    if (item.type === "mcp_call") {
      if (!isCcuiOpenPanelCall(item)) continue;
      callId = normalizeCallId(item.call_id || item.id);
      if (!callId) continue;
      isMcpCall = true;
      verifiedInRequestCall = true;
    } else {
      callId = normalizeCallId(item.call_id);
      if (!callId) continue;
      const callItem = callItemsById.get(callId);
      if (callItem) {
        if (!isCcuiOpenPanelCall(callItem)) continue;
        verifiedInRequestCall = true;
      }
    }
    const add = id => {
      if (typeof id !== "string" || !CCUI_JOB_ID_PATTERN.test(id)) return;
      const job = id.toLowerCase();
      const key = `${callId}\0${job}`;
      if (seenKeys.has(key)) return;
      if (outputs && outputs.length >= CCUI_MAX_OPENED_PANEL_JOBS) return;
      seenKeys.add(key);
      (outputs ??= []).push({ callId, job, isMcpCall, verifiedInRequestCall });
    };
    collectOpenedPanelJobsFromOutput(item.output, add);
    if (outputs && outputs.length >= CCUI_MAX_OPENED_PANEL_JOBS) break;
  }
  return outputs;
}

export function extractCcuiRequestContinuation({ sourceScope, sessionId, previousResponseId, input, assetInput } = {}) {
  const prevId = typeof previousResponseId === "string" && previousResponseId ? previousResponseId : null;
  const session = normalizeSessionId(sessionId);
  let answeredCallIds = null;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== "object" || !CLIENT_TOOL_OUTPUT_TYPES.has(item.type)) continue;
      const id = item.call_id || item.approval_request_id || item.id;
      if (typeof id === "string" && id) (answeredCallIds ??= new Set()).add(id);
    }
  }
  const effectiveAssetInput = Array.isArray(assetInput) ? assetInput : input;
  const sessionImageClaims = extractSessionImageClaims(effectiveAssetInput);
  const sessionImagePaths = [];
  const seenPaths = new Set();
  for (const { savedPath } of sessionImageClaims) {
    if (!seenPaths.has(savedPath)) {
      seenPaths.add(savedPath);
      sessionImagePaths.push(savedPath);
    }
  }
  return {
    sourceScope: typeof sourceScope === "string" ? sourceScope : "",
    sessionId: session,
    previousResponseId: prevId,
    answeredCallIds,
    openedPanelOutputs: extractOpenedPanelOutputs(input, effectiveAssetInput),
    sessionImageClaims,
    sessionImagePaths,
    toolOutputSavedPaths: extractToolOutputSavedPaths(input),
  };
}

export function ccuiResponseOutcome(response) {
  if (!response || response.status !== "completed") return { status: "interrupted", continuation: null };
  let pendingCallIds = null;
  let pendingImagegenCallIds = null;
  if (Array.isArray(response.output)) {
    for (const item of response.output) {
      if (!item || typeof item !== "object" || !CLIENT_TOOL_CALL_TYPES.has(item.type)) continue;
      const id = item.call_id || item.id;
      if (typeof id === "string" && id) {
        (pendingCallIds ??= new Set()).add(id);
        if (isCcuiImagegenCall(item) && typeof item.call_id === "string") {
          const normalizedImagegenCallId = item.call_id.trim();
          if (normalizedImagegenCallId && normalizedImagegenCallId.length <= 256 && !/[\u0000-\u001f\u007f]/.test(normalizedImagegenCallId)) {
            (pendingImagegenCallIds ??= new Set()).add(normalizedImagegenCallId);
          }
        }
      }
    }
  }
  if (pendingCallIds) {
    const responseId = typeof response.id === "string" && response.id ? response.id : null;
    return {
      status: "live",
      continuation: {
        responseId,
        pendingCallIds,
        ...(pendingImagegenCallIds ? { pendingImagegenCallIds } : {}),
      },
    };
  }
  return { status: "complete", continuation: null };
}

export function createCcuiPanels(now = Date.now, options = {}) {
  const panels = new Map();
  const pendingOpenCalls = new Map();
  const assetStore = options.assetStore || null;
  const pendingAssetTimeoutMs = Number.isSafeInteger(options.pendingAssetTimeoutMs)
    && options.pendingAssetTimeoutMs > 0
    ? Math.min(lifetimeMs, options.pendingAssetTimeoutMs)
    : CCUI_PENDING_ASSET_TIMEOUT_MS;
  function notifyWaiters(panel) {
    if (!panel?.waiters?.size) return;
    for (const wake of panel.waiters) wake();
    panel.waiters.clear();
  }
  function clearPendingAssets(panel, notify = false) {
    if (!panel) return false;
    const wasAwaiting = Boolean(panel.awaitingInitialAssets);
    delete panel.pendingUiAssets;
    delete panel.hasStrippedProgramAssets;
    panel.awaitingInitialAssets = false;
    panel.pendingAssetsDeadline = 0;
    if (notify && wasAwaiting) notifyWaiters(panel);
    return wasAwaiting;
  }
  function syncPendingAssets(panel, currentTime = now()) {
    if (!panel?.awaitingInitialAssets) return false;
    if (currentTime < panel.pendingAssetsDeadline) return true;
    clearPendingAssets(panel, true);
    return false;
  }
  function effectivePanelStatus(panel, currentTime = now()) {
    if (!panel) return "expired";
    return syncPendingAssets(panel, currentTime) ? "live" : panel.status;
  }
  function collectRequestImageClaims(requestContext, pendingImagegenCallIds = null) {
    const claims = [];
    const seen = new Set();
    const addClaim = (callId, savedPath) => {
      if (typeof callId !== "string" || !callId || typeof savedPath !== "string" || !savedPath) return;
      const key = `${callId}\0${savedPath}`;
      if (seen.has(key)) return;
      seen.add(key);
      claims.push({ callId, savedPath });
    };
    if (Array.isArray(requestContext?.sessionImageClaims)) {
      for (const claim of requestContext.sessionImageClaims) {
        if (claim && typeof claim === "object") addClaim(claim.callId, claim.savedPath);
      }
    }
    if (pendingImagegenCallIds?.size && requestContext?.toolOutputSavedPaths?.size) {
      for (const callId of pendingImagegenCallIds) {
        const callPaths = requestContext.toolOutputSavedPaths.get(callId);
        if (Array.isArray(callPaths)) for (const p of callPaths) addClaim(callId, p);
      }
    }
    return claims;
  }
  function resolvePendingPanelAssets(panel, { finalizeComplete = true } = {}) {
    if (!assetStore || !panel) return false;
    const wasAwaiting = Boolean(panel.awaitingInitialAssets);
    let resolvedAny = false;
    if (panel.pendingUiAssets?.size && Array.isArray(panel.ui)) {
      const mapNodes = nodes => nodes.map(node => {
        if (!node || typeof node !== "object") return node;
        let next = node;
        if (node.type === "image" && node.asset === "" && panel.pendingUiAssets.has(node.id)) {
          const id = assetStore.resolveRef(panel, panel.pendingUiAssets.get(node.id));
          if (id) {
            next = { ...next, asset: id };
            panel.pendingUiAssets.delete(node.id);
            resolvedAny = true;
          }
        }
        if (Array.isArray(node.children)) {
          const children = mapNodes(node.children);
          if (children.some((child, i) => child !== node.children[i])) {
            next = next === node ? { ...node, children } : { ...next, children };
          }
        }
        return next;
      });
      const nextUi = mapNodes(panel.ui);
      if (!panel.pendingUiAssets.size) delete panel.pendingUiAssets;
      if (resolvedAny) {
        panel.ui = nextUi;
        panel.revision += 1;
        panel.uiRevision = panel.revision;
      }
    }
    if (panel.hasStrippedProgramAssets && panel.program && panel.lastJsx) {
      if (panel.assets?.size) {
        const compiled = compileCcuiJsx(panel.lastJsx, { final: true });
        if (compiled.ok && compiled.program.assets?.length) {
          const resolve = ref => assetStore.resolveRef(panel, ref);
          rewriteProgramAssets(compiled.program.body, resolve);
          const resolvedIds = [...new Set(compiled.program.assets.map(resolve).filter(Boolean))];
          compiled.program.assets = resolvedIds;
          if (resolvedIds.length) {
            panel.program = compiled.program;
            panel.revision += 1;
            panel.programRevision = panel.revision;
            delete panel.hasStrippedProgramAssets;
            resolvedAny = true;
          }
        }
      }
    }
    const remainingPending = Boolean(panel.pendingUiAssets?.size || panel.hasStrippedProgramAssets);
    const shouldFinalize = panel.status === "complete" && (finalizeComplete || !remainingPending);
    if (shouldFinalize) clearPendingAssets(panel, false);
    if (resolvedAny || (shouldFinalize && wasAwaiting)) notifyWaiters(panel);
    return resolvedAny;
  }
  function bumpDiag(panel) {
    panel.diagVersion += 1;
  }
  function clearJsxFenceState(panel) {
    panel.jsxFenceActive = false;
    panel.jsxBaseline = null;
    panel.activeJsxProgramId = null;
    panel.activeJsxFenceOwner = null;
    panel.activeJsxFence = null;
  }
  function rollbackJsxFence(panel) {
    if (!panel.jsxFenceActive || !panel.jsxBaseline) return;
    const base = panel.jsxBaseline;
    panel.program = base.program;
    panel.ui = base.ui;
    panel.lastJsx = base.lastJsx;
    panel.uiRevision = base.uiRevision;
    panel.programRevision = base.programRevision;
    panel.stateRevision = base.stateRevision;
    panel.stateKeys = base.stateKeys ? new Set(base.stateKeys) : undefined;
    if (base.program || Array.isArray(base.ui)) {
      const restored = Object.fromEntries(Object.entries(base.state || {}).map(([k, v]) => [k, cloneCcuiStateValue(v)]));
      if (panel.state && base.stateKeys) {
        for (const [k, v] of Object.entries(panel.state)) {
          if (!base.stateKeys.has(k)) continue;
          if (Array.isArray(base.ui)) {
            try {
              const valid = validateCcuiState({ [k]: v });
              const normalized = normalizeCcuiState(base.ui, valid);
              const checked = reconcileCcuiChoiceState(base.ui, normalized, { reconcileAbsent: false });
              if (checked[k] === normalized[k]) restored[k] = normalized[k];
            } catch { /* ignore JSX-only or invalid values when restoring JSON UI baseline */ }
          } else {
            try {
              const valid = validateCcuiState({ [k]: v }, null, { allowLists: true });
              const normalized = base.program?.ranges?.length ? normalizeCcuiRanges(base.program.ranges, valid) : valid;
              restored[k] = cloneCcuiStateValue(normalized[k]);
            } catch { /* ignore values incompatible with baseline JSX ranges */ }
          }
        }
      }
      if (Array.isArray(base.ui)) {
        const finalRestored = normalizeCcuiState(base.ui, reconcileCcuiChoiceState(base.ui, restored));
        for (const k of Object.keys(finalRestored)) panel.stateKeys?.add(k);
        panel.state = finalRestored;
      } else {
        panel.state = restored;
      }
      if (panel.revision > base.revision) {
        panel.revision += 1;
        if (panel.program) panel.programRevision = panel.revision;
        else if (Array.isArray(panel.ui)) panel.uiRevision = panel.revision;
        panel.stateRevision = panel.revision;
      }
    } else {
      panel.state = base.state;
      if (panel.revision > base.revision) {
        panel.revision += 1;
        panel.clearRevision = panel.revision;
      } else {
        panel.revision = base.revision;
      }
    }
    clearJsxFenceState(panel);
  }
  function prune() {
    const currentTime = now();
    for (const [id, panel] of panels) {
      if (panel.expires <= currentTime) { notifyWaiters(panel); panels.delete(id); continue; }
      syncPendingAssets(panel, currentTime);
    }
    for (const [callId, call] of pendingOpenCalls) {
      if (call.expires <= currentTime) pendingOpenCalls.delete(callId);
    }
  }
  function get(id) {
    const panel = panels.get(id);
    if (panel && panel.expires > now()) return panel;
    if (panel) notifyWaiters(panel);
    panels.delete(id);
    return null;
  }
  function bindObservedOpenCall(panel, job, call) {
    call.claimedPanelJob = job;
    panel.openedBy = {
      callId: call.callId,
      responseId: call.responseId,
      sourceScope: call.sourceScope,
      sessionId: call.sessionId,
    };
    panel.scope = { sourceScope: call.sourceScope, sessionId: call.sessionId };
  }
  function hasUnclaimedMatchingOpenCall(panel, currentTime) {
    for (const call of pendingOpenCalls.values()) {
      if (call.expires <= currentTime || call.claimedPanelJob !== null || call.argsDigest !== panel.argsDigest) continue;
      if (panel.hintSessionId !== null && call.sessionId !== panel.hintSessionId) continue;
      return true;
    }
    return false;
  }
  function hasAuthorizedUnclaimedOpenCall(panel, currentTime, callScopeAuthorized) {
    for (const call of pendingOpenCalls.values()) {
      if (call.expires <= currentTime || call.claimedPanelJob !== null || call.argsDigest !== panel.argsDigest) continue;
      if (panel.hintSessionId !== null && call.sessionId !== panel.hintSessionId) continue;
      if (callScopeAuthorized(call)) return true;
    }
    return false;
  }
  function openEntry(args = {}, meta = undefined) {
    const { definition, adjustments, uiKeys, program, complete, pendingUiAssets, hasStrippedProgramAssets } = panelDefinition(args);
    prune();
    if (panels.size >= maxPanels) throw Error("Too many active CCUI panels. Try again after an existing panel expires.");
    const currentTime = now();
    const job = randomUUID();
    const awaitingInitialAssets = Boolean(complete && assetStore && (pendingUiAssets?.size || hasStrippedProgramAssets));
    panels.set(job, {
      rows: new Map(),
      revision: 0,
      totalUpdates: 0,
      expires: currentTime + lifetimeMs,
      owner: null,
      status: complete ? "complete" : "live",
      awaitingInitialAssets,
      pendingAssetsDeadline: awaitingInitialAssets ? currentTime + pendingAssetTimeoutMs : 0,
      ignored: 0,
      dropped: 0,
      unclosed: false,
      diagVersion: 0,
      deliveredDiagVersion: 0,
      clearRevision: 0,
      jsxFenceActive: false,
      jsxBaseline: null,
      jsxProgramSeq: program ? 1 : 0,
      activeJsxProgramId: null,
      activeJsxFenceOwner: null,
      activeJsxFence: null,
      scope: null,
      openedBy: null,
      argsDigest: ccuiOpenArgsDigest(args),
      hintSessionId: normalizeSessionId(meta?.sessionId),
      continuation: null,
      waiters: new Set(),
      retiredKeys: new Set(),
      ...(pendingUiAssets ? { pendingUiAssets } : {}),
      ...(hasStrippedProgramAssets ? { hasStrippedProgramAssets: true } : {}),
      ...(Array.isArray(definition.ui) ? { ui: definition.ui, state: definition.state, stateKeys: uiKeys, uiRevision: 0, stateRevision: 0 } : {}),
      ...(program ? { program, programRevision: 0, state: definition.state || {}, stateKeys: uiKeys || new Set(), stateRevision: 0, lastJsx: args.jsx || "" } : {}),
    });
    return { data: { job, ...definition }, adjustments };
  }
  function buildRead(panel, since, ackDiag = true) {
    if (!panel) return { patches: [], status: "expired" };
    const status = effectivePanelStatus(panel);
    if (ackDiag && panel.deliveredDiagVersion < panel.diagVersion) panel.deliveredDiagVersion = panel.diagVersion;
    const patches = [];
    for (const row of panel.rows.values()) {
      if (row.revision > since) patches.push(row);
    }
    patches.sort((a, b) => a.revision - b.revision);
    const truncated = panel.dropped > 0;
    const dynamic = Array.isArray(panel.ui);
    const hasProgram = Boolean(panel.program);
    const stateDynamic = dynamic || hasProgram;
    const clearedProgram = !stateDynamic && panel.clearRevision > 0;
    return {
      patches,
      status,
      ...(truncated ? { truncated: true, dropped: panel.dropped } : {}),
      ...(panel.ignored > 0 ? { ignored: panel.ignored } : {}),
      ...(panel.unclosed ? { unclosed: true } : {}),
      ...(stateDynamic || clearedProgram ? { revision: panel.revision } : {}),
      ...(dynamic && (since === 0 || panel.uiRevision > since) ? { ui: panel.ui } : {}),
      ...(hasProgram && (since === 0 || panel.programRevision > since) ? { program: panel.program } : {}),
      ...(clearedProgram && panel.clearRevision > since ? { program: null } : {}),
      ...(stateDynamic && (since === 0 || panel.stateRevision > since)
        ? { state: Object.fromEntries(Object.entries(panel.state || {}).map(([k, v]) => [k, cloneCcuiStateValue(v)])) } : {}),
    };
  }
  return {
    open(args = {}, meta = undefined) {
      return openEntry(args, meta).data;
    },
    openDetailed(args = {}, meta = undefined) {
      return openEntry(args, meta);
    },
    observeResponse(requestContext, response) {
      const reqSource = typeof requestContext?.sourceScope === "string" && requestContext.sourceScope ? requestContext.sourceScope : null;
      if (!requestContext || reqSource === null || response?.status !== "completed" || !Array.isArray(response.output)) return;
      const reqSession = normalizeSessionId(requestContext.sessionId);
      const responseId = typeof response.id === "string" && response.id ? response.id : null;
      let pruned = false;
      for (const item of response.output) {
        if (!isCcuiOpenPanelCall(item)) continue;
        const callId = normalizeCallId(item.call_id || item.id);
        if (!callId) continue;
        const parsedArgs = parseOpenPanelArguments(item);
        if (!parsedArgs) continue;
        if (!pruned) { prune(); pruned = true; }
        const currentTime = now();
        const existing = pendingOpenCalls.get(callId);
        if (existing && existing.expires > currentTime && existing.claimedPanelJob !== null) {
          continue;
        }
        if (existing) pendingOpenCalls.delete(callId);
        while (pendingOpenCalls.size >= CCUI_MAX_PENDING_OPEN_CALLS) {
          pendingOpenCalls.delete(pendingOpenCalls.keys().next().value);
        }
        const entry = {
          callId,
          responseId,
          sourceScope: reqSource,
          sessionId: reqSession,
          argsDigest: ccuiOpenArgsDigest(parsedArgs),
          expires: currentTime + lifetimeMs,
          claimedPanelJob: null,
        };
        pendingOpenCalls.set(callId, entry);
        if (item.type === "mcp_call" && item.output !== undefined && item.output !== null) {
          const outputJobs = new Set();
          collectOpenedPanelJobsFromOutput(item.output, id => {
            if (typeof id === "string" && CCUI_JOB_ID_PATTERN.test(id)) outputJobs.add(id.toLowerCase());
          });
          for (const job of outputJobs) {
            const panel = get(job);
            if (!panel || panel.openedBy || panel.scope) continue;
            if (panel.hintSessionId && panel.hintSessionId !== reqSession) continue;
            if (panel.argsDigest !== entry.argsDigest) continue;
            bindObservedOpenCall(panel, job, entry);
            if (panel.status === "complete" && panel.awaitingInitialAssets && assetStore && Array.isArray(requestContext.sessionImageClaims)) {
              const claims = collectRequestImageClaims(requestContext);
              if (claims.length) assetStore.registerPaths(panel, claims, reqSession);
              resolvePendingPanelAssets(panel, {
                finalizeComplete: ccuiResponseOutcome(response).status === "complete",
              });
            }
            break;
          }
        }
      }
    },
    read(job, since) {
      if (typeof job !== "string" || !Number.isSafeInteger(since) || since < 0) throw Error("Invalid CCUI update cursor.");
      return buildRead(get(job), since);
    },
    readWait(job, since, waitMs = 0, signal = null) {
      if (typeof job !== "string" || !Number.isSafeInteger(since) || since < 0) throw Error("Invalid CCUI update cursor.");
      const panel = get(job);
      const currentTime = now();
      const effectiveStatus = effectivePanelStatus(panel, currentTime);
      const hasImmediate = !panel || effectiveStatus !== "live" || panel.revision > since || panel.diagVersion > panel.deliveredDiagVersion;
      const timeout = Number.isSafeInteger(waitMs) ? Math.max(0, Math.min(15000, waitMs)) : 0;
      if (hasImmediate || timeout <= 0 || signal?.aborted) return Promise.resolve(buildRead(panel, since, !signal?.aborted));
      const waitLimit = panel.awaitingInitialAssets
        ? Math.max(1, Math.min(timeout, panel.pendingAssetsDeadline - currentTime))
        : timeout;
      return new Promise(resolve => {
        let settled = false;
        let timer = null;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          panel.waiters.delete(done);
          signal?.removeEventListener?.("abort", done);
          resolve(buildRead(get(job), since, !signal?.aborted));
        };
        const onTimeout = () => {
          if (settled) return;
          if (panel.awaitingInitialAssets) {
            const remaining = panel.pendingAssetsDeadline - now();
            if (remaining > 0 && remaining <= 25 && now === Date.now) {
              timer = setTimeout(onTimeout, remaining);
              timer.unref?.();
              return;
            }
          }
          done();
        };
        timer = setTimeout(onTimeout, waitLimit);
        timer.unref?.();
        while (panel.waiters.size >= CCUI_MAX_WAITERS_PER_PANEL) {
          const oldest = panel.waiters.values().next().value;
          if (!oldest) break;
          oldest();
        }
        panel.waiters.add(done);
        signal?.addEventListener?.("abort", done, { once: true });
      });
    },
    async readAsset(job, asset) {
      if (typeof job !== "string" || typeof asset !== "string") throw Error("Invalid CCUI asset request.");
      const panel = get(job);
      if (!panel) throw Error("CCUI panel expired.");
      if (!assetStore) throw Error("CCUI asset bridge unavailable.");
      const result = await assetStore.readAsset(panel, asset);
      if (!result) throw Error("CCUI asset not found.");
      return result;
    },
    saveState(job, state) {
      if (typeof job !== "string") throw Error("Invalid CCUI panel.");
      const panel = get(job);
      if (!panel || (!Array.isArray(panel.ui) && !panel.program)) return { status: panel ? "unavailable" : "expired" };
      if (panel.program) {
        const value = validateCcuiState(state, null, { allowLists: true });
        if (!value) throw Error("CCUI state is required.");
        const normalized = normalizePanelState(panel, value);
        const nextKeys = new Set(panel.stateKeys || []);
        for (const k of Object.keys(normalized)) nextKeys.add(k);
        if (nextKeys.size > CCUI_MAX_KEYS) throw Error("CCUI state exceeds 64 named keys.");
        const merged = { ...(panel.state || {}), ...normalized };
        if (Buffer.byteLength(JSON.stringify(merged)) > CCUI_UI_BYTES) throw Error("CCUI state exceeds its byte limit.");
        panel.stateKeys = nextKeys;
        panel.state ??= {};
        if (applyNormalizedState(panel, normalized)) notifyWaiters(panel);
        return { status: effectivePanelStatus(panel), revision: panel.revision };
      }
      const raw = validateCcuiState(state);
      if (!raw) throw Error("CCUI state is required.");
      const allowed = new Set(panel.stateKeys || []);
      const promoted = [];
      for (const name of Object.keys(raw)) {
        if (!allowed.has(name) && panel.retiredKeys?.has(name) && allowed.size < CCUI_MAX_KEYS) {
          allowed.add(name);
          promoted.push(name);
        }
      }
      const value = validateCcuiState(state, allowed);
      const normalized = normalizePanelState(panel, value);
      if (promoted.length) {
        panel.stateKeys = allowed;
        for (const name of promoted) panel.retiredKeys.delete(name);
      }
      if (panel.legacySeededKeys) {
        for (const name of Object.keys(normalized)) panel.legacySeededKeys.delete(name);
        if (!panel.legacySeededKeys.size) delete panel.legacySeededKeys;
      }
      const changed = applyNormalizedState(panel, normalized, false);
      const reconciled = reconcileCcuiChoiceState(panel.ui, panel.state || {});
      const reconciledChanged = stateChangedFrom(panel.state, reconciled);
      if (reconciledChanged) {
        for (const name of Object.keys(reconciled)) panel.stateKeys?.add(name);
        panel.state = reconciled;
      }
      if (changed || reconciledChanged) {
        panel.stateRevision = ++panel.revision;
        notifyWaiters(panel);
      }
      return { status: effectivePanelStatus(panel), revision: panel.revision };
    },
    projection(requestContext = null) {
      if (!panels.size) return null;
      prune();
      const reqSource = typeof requestContext?.sourceScope === "string" && requestContext.sourceScope ? requestContext.sourceScope : null;
      const reqSession = normalizeSessionId(requestContext?.sessionId);
      const scopeMatches = scope => scope.sourceScope === reqSource && scope.sessionId === reqSession;
      const callScopeAuthorized = call => {
        if (!call || !scopeMatches(call)) return false;
        if (call.sessionId === null) {
          return Boolean(call.responseId && requestContext?.previousResponseId && call.responseId === requestContext.previousResponseId);
        }
        return true;
      };
      const registerPanelAssets = (panel, pendingImagegenCallIds = null) => {
        if (!assetStore) return;
        const effectiveSession = panel.scope?.sessionId ?? reqSession;
        const claims = collectRequestImageClaims(requestContext, pendingImagegenCallIds);
        if (claims.length) {
          assetStore.registerPaths(panel, claims, effectiveSession);
        }
        resolvePendingPanelAssets(panel, { finalizeComplete: true });
      };
      if (requestContext && reqSource !== null && requestContext.openedPanelOutputs?.length) {
        const currentTime = now();
        for (const { callId, job, isMcpCall, verifiedInRequestCall } of requestContext.openedPanelOutputs) {
          const panel = get(job);
          if (!panel || panel.status !== "complete" || panel.owner) continue;
          if (panel.scope) {
            if (scopeMatches(panel.scope)) registerPanelAssets(panel);
            continue;
          }
          if (panel.hintSessionId && panel.hintSessionId !== reqSession) continue;
          const recordedCall = pendingOpenCalls.get(callId);
          const validRecorded = recordedCall && recordedCall.expires > currentTime ? recordedCall : null;
          if (validRecorded) {
            if (!panel.openedBy
              && callScopeAuthorized(validRecorded)
              && (validRecorded.claimedPanelJob === null || validRecorded.claimedPanelJob === job)
              && panel.argsDigest === validRecorded.argsDigest) {
              bindObservedOpenCall(panel, job, validRecorded);
              registerPanelAssets(panel);
            }
            continue;
          }
          if ((isMcpCall || verifiedInRequestCall) && !panel.openedBy && !hasUnclaimedMatchingOpenCall(panel, currentTime)) {
            panel.scope = { sourceScope: reqSource, sessionId: reqSession };
            registerPanelAssets(panel);
          }
        }
      }
      const isSuppressibleTerminal = panel => panel.status !== "live" && panel.scope !== null && scopeMatches(panel.scope);
      if (![...panels.values()].some(panel => (panel.status === "live" && !panel.owner) || isSuppressibleTerminal(panel))) return null;
      const owner = {};
      const claimed = new Map();
      if (requestContext && reqSource !== null) {
        for (const [job, panel] of panels) {
          if (panel.status !== "live" || panel.owner || !panel.continuation) continue;
          if (!scopeMatches(panel.continuation)) continue;
          if (panel.scope && !scopeMatches(panel.scope)) continue;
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
            panel.scope ??= { sourceScope: reqSource, sessionId: reqSession };
            panel.owner = owner;
            claimed.set(job, panel);
            registerPanelAssets(panel, panel.continuation.pendingImagegenCallIds);
          }
        }
        if (requestContext.openedPanelOutputs?.length) {
          const currentTime = now();
          for (const { callId, job } of requestContext.openedPanelOutputs) {
            if (claimed.has(job)) continue;
            const panel = get(job);
            if (!panel || panel.status !== "live" || panel.owner || panel.continuation) continue;
            if (panel.hintSessionId && panel.hintSessionId !== reqSession) continue;
            if (panel.scope && !scopeMatches(panel.scope)) continue;
            const recordedCall = pendingOpenCalls.get(callId);
            if (!recordedCall || recordedCall.expires <= currentTime || !callScopeAuthorized(recordedCall)) continue;
            if (panel.openedBy) {
              if (panel.openedBy.callId !== callId || !scopeMatches(panel.openedBy) || recordedCall.claimedPanelJob !== job) continue;
            } else {
              if (recordedCall.claimedPanelJob !== null || panel.argsDigest !== recordedCall.argsDigest) continue;
              bindObservedOpenCall(panel, job, recordedCall);
            }
            if (panel.scope && !scopeMatches(panel.scope)) continue;
            panel.owner = owner;
            claimed.set(job, panel);
            registerPanelAssets(panel);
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
          if (panel.hintSessionId && panel.hintSessionId !== reqSession) return false;
          if (!panel.scope && !panel.openedBy) {
            const currentTime = now();
            if (hasUnclaimedMatchingOpenCall(panel, currentTime)) {
              if (!requestContext || reqSource === null || !hasAuthorizedUnclaimedOpenCall(panel, currentTime, callScopeAuthorized)) {
                return false;
              }
            }
          }
          panel.scope ??= { sourceScope: reqSource, sessionId: reqSession };
          panel.owner = owner;
          claimed.set(job, panel);
          registerPanelAssets(panel);
          return true;
        },
        patch(job, raw) {
          const panel = claimed.get(job);
          if (!panel || panel.status !== "live") return;
          if (raw && typeof raw.jsx === "string") {
            const isFinal = Boolean(raw.jsxFinal);
            const hasFenceId = raw.jsxFence !== undefined && raw.jsxFence !== null;
            const sameFence = Boolean(
              panel.jsxFenceActive
              && panel.activeJsxProgramId !== null
              && (!hasFenceId || (panel.activeJsxFenceOwner === owner && panel.activeJsxFence === raw.jsxFence)),
            );
            if (Buffer.byteLength(raw.jsx) > CCUI_JSX_MAX_BYTES) {
              rollbackJsxFence(panel);
              panel.ignored += 1; bumpDiag(panel); notifyWaiters(panel);
              return;
            }
            if (panel.totalUpdates >= maxTotalUpdates) { panel.dropped += 1; bumpDiag(panel); notifyWaiters(panel); return; }
            if (sameFence && raw.jsx === panel.lastJsx && panel.program && (!panel.program.streaming || !isFinal)) {
              if (isFinal) {
                if (panel.program.final !== true) panel.program = { ...panel.program, final: true };
                clearJsxFenceState(panel);
              }
              return;
            }
            const nextProgramId = sameFence ? panel.activeJsxProgramId : (panel.jsxProgramSeq || 0) + 1;
            const compiled = compileCcuiJsx(raw.jsx, { final: isFinal, programId: nextProgramId });
            if (!compiled.ok) {
              if (isFinal) {
                if (compiled.code === "key_limit" || compiled.code === "size_limit") rollbackJsxFence(panel);
                else clearJsxFenceState(panel);
                panel.ignored += 1; bumpDiag(panel); notifyWaiters(panel);
              }
              return;
            }
            const baseState = sameFence && panel.jsxBaseline ? panel.jsxBaseline.state : panel.state;
            const nextKeys = new Set(Object.keys(baseState || {}));
            for (const k of Object.keys(panel.state || {})) nextKeys.add(k);
            for (const k of compiled.program.keys || []) nextKeys.add(k);
            let normalizedRanges = null;
            if (compiled.program.ranges?.length && panel.state) {
              try {
                normalizedRanges = normalizeCcuiRanges(compiled.program.ranges, panel.state);
              } catch {
                if (isFinal) { rollbackJsxFence(panel); panel.ignored += 1; bumpDiag(panel); notifyWaiters(panel); }
                return;
              }
            }
            if (nextKeys.size > CCUI_MAX_KEYS) {
              if (isFinal) { rollbackJsxFence(panel); panel.ignored += 1; bumpDiag(panel); notifyWaiters(panel); }
              return;
            }
            if (compiled.program.assets?.length) {
              const resolve = ref => assetStore ? assetStore.resolveRef(panel, ref) : null;
              rewriteProgramAssets(compiled.program.body, resolve);
              compiled.program.assets = [...new Set(compiled.program.assets.map(resolve).filter(Boolean))];
            }
            if (nextProgramId > (panel.jsxProgramSeq || 0)) panel.jsxProgramSeq = nextProgramId;
            if (!isFinal && !sameFence) {
              panel.jsxFenceActive = true;
              panel.activeJsxProgramId = nextProgramId;
              panel.activeJsxFenceOwner = owner;
              panel.activeJsxFence = hasFenceId ? raw.jsxFence : null;
              panel.jsxBaseline = {
                program: panel.program || null,
                ui: panel.ui,
                state: panel.state ? Object.fromEntries(Object.entries(panel.state).map(([k, v]) => [k, cloneCcuiStateValue(v)])) : undefined,
                stateKeys: panel.stateKeys ? new Set(panel.stateKeys) : undefined,
                lastJsx: panel.lastJsx || "",
                revision: panel.revision,
                uiRevision: panel.uiRevision || 0,
                programRevision: panel.programRevision || 0,
                stateRevision: panel.stateRevision || 0,
              };
            } else if (isFinal) {
              clearJsxFenceState(panel);
            }
            const switchedFromUi = Array.isArray(panel.ui);
            if (switchedFromUi) { panel.ui = null; panel.uiRevision = 0; delete panel.pendingUiAssets; }
            panel.state ??= {};
            panel.stateKeys = nextKeys;
            panel.stateRevision ??= 0;
            panel.program = compiled.program;
            let normalizedChanged = false;
            if (normalizedRanges) {
              for (const [k, v] of Object.entries(normalizedRanges)) {
                if (!ccuiStateValueEqual(panel.state[k], v)) { panel.state[k] = v; normalizedChanged = true; }
              }
            }
            panel.lastJsx = raw.jsx;
            panel.totalUpdates += 1;
            panel.revision += 1;
            panel.programRevision = panel.revision;
            if (normalizedChanged || switchedFromUi) panel.stateRevision = panel.revision;
            notifyWaiters(panel);
            return;
          }
          const dynamic = raw && (raw.ui !== undefined || raw.patch !== undefined || raw.state !== undefined);
          if (dynamic) {
            if (panel.totalUpdates >= maxTotalUpdates) { panel.dropped += 1; bumpDiag(panel); notifyWaiters(panel); return; }
            try {
              const candidate = { ...panel, state: panel.state ? { ...panel.state } : undefined,
                stateKeys: panel.stateKeys ? new Set(panel.stateKeys) : undefined,
                retiredKeys: panel.retiredKeys ? new Set(panel.retiredKeys) : new Set(),
                legacySeededKeys: panel.legacySeededKeys ? new Set(panel.legacySeededKeys) : undefined };
              let uiChanged = false, stateChanged = false, switchedFromProgram = false, clearPendingUiAssets = false;
              let nextPendingUiAssets = null;
              const resolveUiAsset = ref => assetStore ? assetStore.resolveRef(panel, ref) : null;
              const explicitStateKeys = raw.state && typeof raw.state === "object" && !Array.isArray(raw.state)
                ? Object.keys(raw.state)
                : [];
              const explicitStateSet = new Set(explicitStateKeys);
              if (raw.ui !== undefined) {
                const validated = validateCcuiUi(raw.ui);
                rewriteUiAssets(validated.nodes, resolveUiAsset);
                clearPendingUiAssets = true;
                nextPendingUiAssets = null;
                const prevUi = Array.isArray(candidate.ui) ? candidate.ui : null;
                const prevState = candidate.state;
                if (candidate.program) {
                  const scalarState = Object.fromEntries(
                    Object.entries(candidate.state || {}).filter(([k, v]) => isCcuiStateKey(k)
                      && (typeof v === "boolean" || numeric(v) || (typeof v === "string" && v.length <= 1000))),
                  );
                  const legacySeeded = new Set();
                  const seedTarget = validated.nodes.length > 0
                    ? new Set([...validated.keys, ...explicitStateKeys])
                    : null;
                  for (const [name, row] of panel.rows) {
                    if (!isCcuiStateKey(name) || Object.hasOwn(scalarState, name)) continue;
                    if (seedTarget?.size) {
                      if (!seedTarget.has(name)) continue;
                    } else if (Object.keys(scalarState).length >= CCUI_MAX_KEYS) {
                      break;
                    } else {
                      legacySeeded.add(name);
                    }
                    scalarState[name] = row.value;
                  }
                  candidate.ui = [];
                  candidate.state = scalarState;
                  candidate.stateKeys = new Set(Object.keys(scalarState));
                  candidate.legacySeededKeys = legacySeeded.size ? legacySeeded : undefined;
                  candidate.program = null;
                  candidate.lastJsx = "";
                  candidate.uiRevision = 0;
                  candidate.stateRevision = 0;
                  switchedFromProgram = true;
                } else {
                  const migratedFromLegacy = !Array.isArray(candidate.ui);
                  const seedTarget = migratedFromLegacy && validated.nodes.length > 0
                    ? new Set([...validated.keys, ...explicitStateKeys])
                    : null;
                  dynamicPanel(candidate, seedTarget);
                  if (migratedFromLegacy) {
                    uiChanged = true;
                    if (Object.keys(candidate.state || {}).length > 0) stateChanged = true;
                  }
                }
                if (switchedFromProgram || getUiSig(candidate.ui) !== getUiSig(validated.nodes)) {
                  if (mergeUi(candidate, validated, { preferredKeys: explicitStateKeys, reconcileAbsent: raw.state === undefined })) stateChanged = true;
                  if (syncUiMetricLiterals(validated.nodes, prevUi, candidate, prevState, explicitStateSet)) {
                    stateChanged = true;
                    if (raw.state === undefined) {
                      const reconciled = reconcileCcuiChoiceState(validated.nodes, candidate.state || {});
                      if (stateChangedFrom(candidate.state, reconciled)) {
                        for (const name of Object.keys(reconciled)) candidate.stateKeys.add(name);
                        candidate.state = reconciled;
                      }
                    }
                  }
                  uiChanged = true;
                }
              }
              if (raw.patch !== undefined) {
                if (!Array.isArray(candidate.ui)) throw Error("CCUI patch requires an interface.");
                const prevState = candidate.state;
                const validated = applyCcuiUiPatch(candidate.ui, raw.patch);
                rewriteUiAssets(validated.nodes, resolveUiAsset);
                if (!clearPendingUiAssets && (nextPendingUiAssets || panel.pendingUiAssets)?.size) {
                  const currentPending = nextPendingUiAssets || panel.pendingUiAssets;
                  const survivingStripped = new Set();
                  const skipChildren = Object.hasOwn(raw.patch.set, "children");
                  const collectSurviving = (list, insideReplacedChildren = false) => {
                    for (const node of list) {
                      if (!node || typeof node !== "object") continue;
                      const replacedSelf = node.id === raw.patch.id && Object.hasOwn(raw.patch.set, "asset");
                      if (!insideReplacedChildren && !replacedSelf && node.type === "image" && node.asset === "" && currentPending.has(node.id)) {
                        survivingStripped.add(node.id);
                      }
                      if (Array.isArray(node.children)) {
                        collectSurviving(node.children, insideReplacedChildren || (skipChildren && node.id === raw.patch.id));
                      }
                    }
                  };
                  collectSurviving(validated.nodes);
                  nextPendingUiAssets = new Map();
                  for (const id of survivingStripped) nextPendingUiAssets.set(id, currentPending.get(id));
                }
                if (mergeUi(candidate, validated, { preferredKeys: explicitStateKeys, reconcileAbsent: raw.state === undefined })) stateChanged = true;
                uiChanged = true;
                if (raw.patch?.set && Object.hasOwn(raw.patch.set, "value")) {
                  const patchedNode = findCcuiNodeById(validated.nodes, raw.patch.id);
                  if (patchedNode?.type === "metric" && isCcuiStateKey(patchedNode.key)
                    && !explicitStateSet.has(patchedNode.key)
                    && !interactiveCcuiUiKeys(validated.nodes).has(patchedNode.key)
                    && isScalarMetricValue(patchedNode.value)) {
                    const changed = changedState(candidate, { [patchedNode.key]: patchedNode.value }, false);
                    const prevHad = Boolean(prevState && Object.hasOwn(prevState, patchedNode.key));
                    if (changed || !prevHad || !ccuiStateValueEqual(prevState[patchedNode.key], candidate.state[patchedNode.key])) {
                      stateChanged = true;
                      if (raw.state === undefined) {
                        const reconciled = reconcileCcuiChoiceState(validated.nodes, candidate.state || {});
                        if (stateChangedFrom(candidate.state, reconciled)) {
                          for (const name of Object.keys(reconciled)) candidate.stateKeys.add(name);
                          candidate.state = reconciled;
                        }
                      }
                    }
                  }
                }
              }
              if (raw.state !== undefined) {
                if (candidate.program && raw.ui === undefined && raw.patch === undefined) {
                  candidate.state ??= {};
                  candidate.stateKeys ??= new Set();
                  candidate.stateRevision ??= 0;
                  const explicit = validateCcuiState(raw.state, null, { allowLists: true });
                  const normalized = normalizePanelState(candidate, explicit || {});
                  const nextKeys = new Set(candidate.stateKeys);
                  for (const name of Object.keys(normalized)) nextKeys.add(name);
                  if (nextKeys.size > CCUI_MAX_KEYS) throw Error("CCUI state exceeds 64 named keys.");
                  const merged = { ...candidate.state, ...normalized };
                  if (Buffer.byteLength(JSON.stringify(merged)) > CCUI_UI_BYTES) throw Error("CCUI state exceeds its byte limit.");
                  candidate.stateKeys = nextKeys;
                  stateChanged = applyNormalizedState(candidate, normalized, false);
                } else {
                  if (!Array.isArray(candidate.ui)) throw Error("CCUI state requires a composable interface.");
                  const explicit = validateCcuiState(raw.state);
                  if (candidate.ui.length === 0 && explicit) {
                    const incoming = Object.keys(explicit);
                    const needed = incoming.filter(name => !candidate.stateKeys.has(name)).length;
                    const overflow = candidate.stateKeys.size + needed - CCUI_MAX_KEYS;
                    if (overflow > 0 && candidate.legacySeededKeys?.size) {
                      const incomingSet = new Set(incoming);
                      let evicted = 0;
                      for (const name of [...candidate.legacySeededKeys]) {
                        if (evicted >= overflow) break;
                        if (incomingSet.has(name)) continue;
                        candidate.legacySeededKeys.delete(name);
                        candidate.stateKeys.delete(name);
                        if (candidate.state) delete candidate.state[name];
                        evicted += 1;
                      }
                      if (evicted > 0) stateChanged = true;
                    }
                    for (const name of incoming) candidate.stateKeys.add(name);
                  }
                  if (candidate.stateKeys.size > CCUI_MAX_KEYS) throw Error("CCUI state exceeds 64 named keys.");
                  const accepted = validateCcuiState(explicit, candidate.stateKeys);
                  if (changedState(candidate, accepted || {}, false)) stateChanged = true;
                  if (candidate.legacySeededKeys && accepted) {
                    for (const name of Object.keys(accepted)) candidate.legacySeededKeys.delete(name);
                  }
                  const reconciled = reconcileCcuiChoiceState(candidate.ui, candidate.state || {});
                  if (stateChangedFrom(candidate.state, reconciled)) {
                    for (const name of Object.keys(reconciled)) candidate.stateKeys.add(name);
                    candidate.state = reconciled;
                    stateChanged = true;
                  }
                }
              }
              if (uiChanged || stateChanged) {
                const clearedTransition = !Array.isArray(panel.ui) && panel.clearRevision > 0;
                if (switchedFromProgram) {
                  delete panel.hasStrippedProgramAssets;
                  panel.program = null;
                  panel.lastJsx = "";
                  panel.programRevision = 0;
                  clearJsxFenceState(panel);
                }
                if (candidate.ui !== undefined) panel.ui = candidate.ui;
                if (clearPendingUiAssets) delete panel.pendingUiAssets;
                else if (nextPendingUiAssets) {
                  if (nextPendingUiAssets.size) panel.pendingUiAssets = nextPendingUiAssets;
                  else delete panel.pendingUiAssets;
                }
                panel.state = candidate.state;
                panel.stateKeys = candidate.stateKeys;
                panel.retiredKeys = candidate.retiredKeys;
                if (candidate.legacySeededKeys?.size) panel.legacySeededKeys = candidate.legacySeededKeys;
                else delete panel.legacySeededKeys;
                panel.totalUpdates += 1;
                panel.revision += 1;
                if (uiChanged || clearedTransition) panel.uiRevision = panel.revision;
                if (stateChanged || switchedFromProgram) panel.stateRevision = panel.revision;
                notifyWaiters(panel);
              }
            } catch { panel.ignored += 1; bumpDiag(panel); notifyWaiters(panel); }
            return;
          }
          const { key, label, value } = raw ?? {};
          if (typeof key !== "string" || !CCUI_METRIC_KEY.test(key) || !isLabel(label) || !numeric(value)) {
            panel.ignored += 1;
            bumpDiag(panel);
            notifyWaiters(panel);
            return;
          }
          if (panel.totalUpdates >= maxTotalUpdates || (!panel.rows.has(key) && panel.rows.size >= CCUI_MAX_KEYS)) {
            panel.dropped += 1;
            bumpDiag(panel);
            notifyWaiters(panel);
            return;
          }
          panel.totalUpdates += 1;
          panel.revision += 1;
          panel.rows.set(key, { revision: panel.revision, key, label: label.trim(), value });
          if (Array.isArray(panel.ui) && isCcuiStateKey(key) && !interactiveCcuiUiKeys(panel.ui).has(key) && (panel.stateKeys.has(key) || panel.stateKeys.size < 64)) {
            panel.stateKeys.add(key);
            let mirrored = changedState(panel, { [key]: value }, false);
            const reconciled = reconcileCcuiChoiceState(panel.ui, panel.state || {});
            if (stateChangedFrom(panel.state, reconciled)) {
              for (const name of Object.keys(reconciled)) panel.stateKeys.add(name);
              panel.state = reconciled;
              mirrored = true;
            }
            if (mirrored) {
              panel.legacySeededKeys?.delete(key);
              if (panel.legacySeededKeys && !panel.legacySeededKeys.size) delete panel.legacySeededKeys;
              panel.stateRevision = panel.revision;
            }
          }
          notifyWaiters(panel);
        },
        warn(job, kind) {
          const panel = claimed.get(job);
          if (!panel || panel.status !== "live") return;
          if (kind === "oversized_record") rollbackJsxFence(panel);
          if (kind === "unclosed_fence") {
            clearJsxFenceState(panel);
            if (!panel.unclosed) { panel.unclosed = true; bumpDiag(panel); }
          } else {
            panel.ignored += 1;
            bumpDiag(panel);
          }
          notifyWaiters(panel);
        },
        finish(status, continuation = null) {
          for (const panel of claimed.values()) {
            if (panel.owner === owner) panel.owner = null;
            if (panel.status !== "live") continue;
            if (status === "retry") {
              if (panel.jsxFenceActive) {
                rollbackJsxFence(panel);
                notifyWaiters(panel);
              }
              continue;
            }
            clearJsxFenceState(panel);
            if (status === "live") {
              panel.continuation = {
                sourceScope: reqSource,
                sessionId: reqSession,
                responseId: continuation?.responseId ?? null,
                pendingCallIds: continuation?.pendingCallIds ?? null,
                pendingImagegenCallIds: continuation?.pendingImagegenCallIds ?? null,
              };
              continue;
            }
            panel.continuation = null;
            delete panel.pendingUiAssets;
            delete panel.hasStrippedProgramAssets;
            panel.status = status === "complete" && panel.unclosed ? "incomplete" : status;
            notifyWaiters(panel);
          }
          claimed.clear();
        },
      });
    },
  };
}

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODEX_GPT6_MODEL, resolveCopilotPriorityTierModel } from "./models.mjs";
import { sourceModels } from "./client-model-plan.mjs";
import { restoreCopilotAstraUltra } from "./clients/codex-models.mjs";
import { catalogCapabilities, effectiveInputTokenLimit } from "./model-capabilities.mjs";

// GPT-6 Sol/Luna compatibility metadata comes from OpenAI Codex's public models
// catalog at commit 0a2eb4696c26ac33204bcd255721ab30220a4774. GPT-6.1 Sol
// identity and defaults come from commit ab84d71f5767e4a565ce81c2c426287cb48c7918.
// GPT-6.3 Astra identity, defaults, and audio modality come from rust-v0.177.3
// (commit 58a34cdec079e88962bd271f0e280f682f35b437).
// The installed client's Astra or Sol entry supplies its schema and instructions.
const GPT6_COMPATIBILITY_SPECS = new Map([
  ["gpt-6.3-astra", Object.freeze({
    display_name: "GPT-6.3-Astra",
    description: "Our most capable and intuitive model.",
    default_reasoning_level: "low",
    input_modalities: Object.freeze(["text", "image", "audio"]),
    priority: 0,
  })],
  ["gpt-6.1-sol", Object.freeze({
    display_name: "GPT-6.1-Sol",
    description: "Latest workhorse model for coding and everyday work.",
    default_reasoning_level: "low",
    priority: 1,
  })],
  ["gpt-6-sol", Object.freeze({
    display_name: "GPT-6-Sol",
    description: "Workhorse model for coding and everyday work.",
    default_reasoning_level: "medium",
    shell_type: "shell_command",
    priority: 2,
    node_repl_auto_review_required: true,
  })],
  ["gpt-6-luna", Object.freeze({
    display_name: "GPT-6-Luna",
    description: "Fast and affordable model for easier tasks.",
    default_reasoning_level: "medium",
    shell_type: "shell_command",
    priority: 3,
    node_repl_auto_review_required: false,
  })],
]);
const MANAGED_GPT6_MODELS = new Set([CODEX_GPT6_MODEL, ...GPT6_COMPATIBILITY_SPECS.keys()]);

export { CODEX_GPT6_MODEL };

export const CODEX_APP_BINARY_PATHS = [
  "/Applications/Codex.app/Contents/Resources/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex",
  "/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  path.join(os.homedir(), "Applications", "Codex.app", "Contents", "Resources", "codex"),
  path.join(os.homedir(), "Applications", "ChatGPT.app", "Contents", "Resources", "codex"),
  path.join(os.homedir(), "Applications", "Codex.app", "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
  path.join(os.homedir(), "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
];
const CODEX_MODEL_CATALOG_TIMEOUT_MS = 5_000;
const CODEX_MODEL_CATALOG_MAX_BUFFER = 8 * 1024 * 1024;
const CODEX_MODEL_CATALOG_FAILURE_BACKOFF_MS = 5_000;

function objectRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function codexCatalogIsValid(catalog) {
  if (!objectRecord(catalog) || !Array.isArray(catalog.models) || catalog.models.length === 0) return false;
  const slugs = new Set();
  for (const model of catalog.models) {
    const slug = String(model?.slug || "").trim();
    if (!objectRecord(model) || !slug || slugs.has(slug)) return false;
    slugs.add(slug);
  }
  return true;
}

function copilotModelData(models) {
  if (!objectRecord(models) || !Array.isArray(models.data) || models.data.length === 0) return null;
  return models.data;
}

function supportsResponses(model) {
  const endpoints = Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : [];
  return endpoints.includes("/responses") || endpoints.includes("/v1/responses");
}

function isEligibleOpenAIModel(model, id) {
  const vendor = String(model?.vendor || model?.owned_by || "").trim().toLowerCase();
  return String(model?.id || "").trim() === id
    && vendor === "openai"
    && String(model?.policy?.state || "").trim().toLowerCase() === "enabled"
    && model?.model_picker_enabled === true
    && supportsResponses(model);
}

export function isEligibleCopilotGpt6(copilotModels, id = CODEX_GPT6_MODEL) {
  const data = copilotModelData(copilotModels);
  if (!data) return false;
  const matches = data.filter((model) => String(model?.id || "").trim() === id);
  return matches.length === 1 && isEligibleOpenAIModel(matches[0], id);
}

function copilotModel(copilotModels, id) {
  return copilotModelData(copilotModels)?.find((model) => String(model?.id || "").trim() === id);
}

function advertisedReasoningEfforts(model) {
  const values = model?.reasoning_efforts ?? model?.capabilities?.supports?.reasoning_effort;
  return new Set(Array.isArray(values) ? values.map((value) => String(value)) : []);
}

function effortAdvertised(reasoning, effort) {
  return reasoning.has(effort) || (effort === "persistent" && reasoning.has("disabled"));
}

function clampCodexContextLimits(model, upstream) {
  const upstreamLimit = effectiveInputTokenLimit(catalogCapabilities(upstream));
  if (!upstreamLimit) return model;
  const next = { ...model };
  let changed = false;
  if (Number.isSafeInteger(next.context_window) && next.context_window > upstreamLimit) {
    next.context_window = upstreamLimit;
    changed = true;
  }
  if (Number.isSafeInteger(next.max_context_window)) {
    if (next.max_context_window > upstreamLimit) {
      next.max_context_window = upstreamLimit;
      changed = true;
    }
  } else if (next.max_context_window === undefined || next.max_context_window === null) {
    next.max_context_window = upstreamLimit;
    changed = true;
  }
  const effectiveWindow = Number.isSafeInteger(next.context_window) && next.context_window > 0
    ? next.context_window
    : Number.isSafeInteger(next.max_context_window) && next.max_context_window > 0
      ? next.max_context_window
      : upstreamLimit;
  const maxAutoCompact = Math.max(1, Math.floor((effectiveWindow * 9) / 10));
  if (Number.isSafeInteger(next.auto_compact_token_limit) && next.auto_compact_token_limit > maxAutoCompact) {
    next.auto_compact_token_limit = maxAutoCompact;
    changed = true;
  }
  return changed ? next : model;
}

function catalogModelForCopilot(model, copilotModels, { filterReasoning = false, nativeGitHub = false } = {}) {
  const upstream = copilotModel(copilotModels, model.slug);
  const reasoning = advertisedReasoningEfforts(upstream);
  const patched = {
    ...structuredClone(model),
    visibility: "list",
    supported_reasoning_levels: filterReasoning && reasoning.size && Array.isArray(model.supported_reasoning_levels)
      ? model.supported_reasoning_levels.filter(({ effort }) => effortAdvertised(reasoning, effort))
      : model.supported_reasoning_levels,
  };
  // Resolve visible speed controls before checking the shared effort list.
  const fast = model.slug === "gpt-6.3-astra" && nativeGitHub
    ? resolveCopilotPriorityTierModel(model.slug, "priority", copilotModels)
    : isEligibleCopilotGpt6(copilotModels, `${model.slug}-fast`);
  if (!fast) {
    patched.additional_speed_tiers = [];
    patched.service_tiers = [];
    delete patched.default_service_tier;
  }
  // A literal upstream "ultra" cannot opt the client into delegation. Only
  // restore the native preset after checking the same routes as the managed picker.
  if (model.slug === "gpt-6.3-astra" && Array.isArray(patched.supported_reasoning_levels)) {
    const enabled = reasoning.size > 0 && upstream.capabilities?.reasoning !== false
      && upstream.capabilities?.supports?.reasoning !== false;
    patched.supported_reasoning_levels = patched.supported_reasoning_levels
      .filter(({ effort }) => effort !== "ultra" && (enabled || effort !== "persistent"));
    if (enabled && nativeGitHub) restoreCopilotAstraUltra(patched, model, upstream, copilotModels);
  }
  // Only repair a supplied mapping that no longer names an advertised wire effort.
  const levels = patched.supported_reasoning_levels;
  if (Array.isArray(levels) && patched.multi_agent_reasoning_effort != null
    && (!levels.some(level => level.effort === patched.multi_agent_reasoning_effort)
      || (reasoning.size && !effortAdvertised(reasoning, patched.multi_agent_reasoning_effort)))) {
    const supported = levels.filter(level => level.effort !== "ultra" && level.effort !== "persistent"
      && (!reasoning.size || effortAdvertised(reasoning, level.effort)));
    const effort = supported.at(-1)?.effort;
    if (effort) patched.multi_agent_reasoning_effort = effort;
  }
  return clampCodexContextLimits(patched, upstream);
}

function compatibilityTemplate(codexCatalog, slug) {
  const candidates = slug === "gpt-6.3-astra"
    ? ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", CODEX_GPT6_MODEL]
    : slug === "gpt-6.1-sol"
      ? ["gpt-6-sol"]
      : [CODEX_GPT6_MODEL];
  for (const candidate of candidates) {
    const match = codexCatalog.models.find((model) => model.slug === candidate);
    if (match) return match;
  }
  return null;
}

function compatibilityModel(codexCatalog, slug) {
  const isGpt61Sol = slug === "gpt-6.1-sol";
  const isGpt63Astra = slug === "gpt-6.3-astra";
  const template = compatibilityTemplate(codexCatalog, slug);
  const spec = GPT6_COMPATIBILITY_SPECS.get(slug);
  if (!template || !spec || ((isGpt61Sol || isGpt63Astra) && !Array.isArray(template.supported_reasoning_levels))) return null;
  return {
    ...structuredClone(template),
    ...structuredClone(spec),
    slug,
    supports_parallel_tool_calls: true,
    multi_agent_reasoning_effort: isGpt61Sol || isGpt63Astra ? "xhigh" : null,
    supports_experimental_context: false,
    minimal_client_version: isGpt63Astra
      ? (template.minimal_client_version || "0.158.0")
      : isGpt61Sol ? "0.158.0" : "0.155.0",
  };
}

function insertByPriority(models, model) {
  const priority = Number(model.priority);
  const index = models.findIndex((candidate) => Number.isFinite(priority)
    && Number.isFinite(Number(candidate.priority))
    && Number(candidate.priority) > priority);
  if (index < 0) models.push(model);
  else models.splice(index, 0, model);
}

export function buildCodexModelResponse({ copilotModels, codexCatalog, restrictToUpstream = false } = {}) {
  if (!copilotModelData(copilotModels) || !codexCatalogIsValid(codexCatalog)) return null;

  const bundledSlugs = new Set(codexCatalog.models.map(({ slug }) => slug));
  const available = restrictToUpstream ? null : new Set(
    sourceModels({ id: "github", registry: { models: copilotModels } }, "codex").map(model => String(model.id || "").trim()),
  );
  const models = codexCatalog.models.map((model) => {
    if (restrictToUpstream) {
      return isEligibleCopilotGpt6(copilotModels, model.slug)
        ? { ...catalogModelForCopilot(model, copilotModels, { filterReasoning: true }), upgrade: null }
        : { ...model, visibility: "hide", upgrade: null };
    }
    if (!MANAGED_GPT6_MODELS.has(model.slug)) {
      if (!available.has(model.slug)) return model.visibility === "hide" ? model : { ...model, visibility: "hide" };
      return clampCodexContextLimits(model, copilotModel(copilotModels, model.slug));
    }
    if (!isEligibleCopilotGpt6(copilotModels, model.slug)) return { ...model, visibility: "hide" };
    return catalogModelForCopilot(model, copilotModels, {
      nativeGitHub: true,
      filterReasoning: model.slug === "gpt-6.1-sol" || model.slug === "gpt-6.3-astra",
    });
  });
  for (const slug of GPT6_COMPATIBILITY_SPECS.keys()) {
    if (bundledSlugs.has(slug) || !isEligibleCopilotGpt6(copilotModels, slug)) continue;
    const model = compatibilityModel(codexCatalog, slug);
    if (!model) continue;
    insertByPriority(models, { ...catalogModelForCopilot(model, copilotModels, { filterReasoning: true }), ...(restrictToUpstream ? { upgrade: null } : {}) });
  }

  return { ...copilotModels, object: copilotModels.object || "list", models };
}

function binaryCacheKey(binaryPath, stats) {
  return [
    binaryPath,
    stats.dev,
    stats.ino,
    stats.size,
    stats.mtimeMs,
    stats.ctimeMs,
  ].map((part) => String(part ?? "")).join(":");
}

async function installedCodexBinaries(binaryPaths, statFn) {
  const installed = [];
  for (const binaryPath of binaryPaths) {
    let stats;
    try {
      stats = await statFn(binaryPath);
    } catch {
      continue;
    }
    if (stats && typeof stats.isFile === "function" && stats.isFile()) {
      installed.push({ binaryPath, key: binaryCacheKey(binaryPath, stats) });
    }
  }
  return installed;
}

function runCodexCommand(execFileFn, binaryPath, args, options) {
  return new Promise((resolve, reject) => {
    try {
      execFileFn(binaryPath, args, options, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
    } catch (error) {
      reject(error);
    }
  });
}

function parsedCodexVersion(stdout) {
  const match = /^(?:codex-cli|codex)\s+(\S+)$/.exec(String(stdout).trim());
  return match?.[1] || null;
}

function wholeSemver(value) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(String(value || "").trim());
  if (!match) return null;
  if (match[4]?.split(".").some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) {
    return null;
  }
  return `${match[1]}.${match[2]}.${match[3]}`;
}

function normalizedBackoff(value) {
  return Number.isFinite(value) && value >= 0 ? value : CODEX_MODEL_CATALOG_FAILURE_BACKOFF_MS;
}

export function createCodexModelCatalog({
  binaryPath,
  execFileFn = execFile,
  statFn = fs.promises.stat,
  timeoutMs = CODEX_MODEL_CATALOG_TIMEOUT_MS,
  maxBuffer = CODEX_MODEL_CATALOG_MAX_BUFFER,
  failureBackoffMs = CODEX_MODEL_CATALOG_FAILURE_BACKOFF_MS,
  now = Date.now,
} = {}) {
  const binaryPaths = binaryPath === undefined
    ? CODEX_APP_BINARY_PATHS
    : [binaryPath].filter((candidate) => typeof candidate === "string" && path.isAbsolute(candidate));
  const commandOptions = {
    encoding: "utf8",
    maxBuffer,
    timeout: timeoutMs,
    windowsHide: true,
  };
  const backoffMs = normalizedBackoff(failureBackoffMs);
  const versionCache = new Map();
  const versionFailures = new Map();
  const versionPending = new Map();
  const catalogCache = new Map();
  const exactCatalogCache = new Map();
  const ambiguousVersions = new Set();
  const catalogFailures = new Map();
  const catalogPending = new Map();
  let activeBinaryKeys = new Set();
  let lastObservation = null;

  function retainCurrentEntries(map) {
    for (const key of map.keys()) {
      if (!activeBinaryKeys.has(key)) map.delete(key);
    }
  }

  async function probeVersion(candidate) {
    if (versionCache.has(candidate.key)) return versionCache.get(candidate.key);
    const failure = versionFailures.get(candidate.key);
    if (failure && now() < failure.retryAt) return null;
    if (versionPending.has(candidate.key)) return versionPending.get(candidate.key);

    const promise = (async () => {
      try {
        const stdout = await runCodexCommand(execFileFn, candidate.binaryPath, ["--version"], commandOptions);
        const version = parsedCodexVersion(stdout);
        if (!wholeSemver(version)) throw new Error("Invalid Codex version output");
        if (activeBinaryKeys.has(candidate.key)) {
          versionCache.set(candidate.key, version);
          versionFailures.delete(candidate.key);
        }
        return version;
      } catch {
        if (activeBinaryKeys.has(candidate.key)) {
          versionFailures.set(candidate.key, { retryAt: now() + backoffMs });
        }
        return null;
      }
    })();
    versionPending.set(candidate.key, promise);
    try {
      return await promise;
    } finally {
      if (versionPending.get(candidate.key) === promise) versionPending.delete(candidate.key);
    }
  }

  async function selectBinary(clientVersion) {
    const installed = await installedCodexBinaries(binaryPaths, statFn);
    activeBinaryKeys = new Set(installed.map((candidate) => candidate.key));
    for (const map of [versionCache, versionFailures, catalogCache, catalogFailures]) {
      retainCurrentEntries(map);
    }
    if (installed.length === 0) return null;
    const rawVersion = String(clientVersion || "").trim();
    if (!rawVersion) return installed[0];
    const expectedVersion = wholeSemver(rawVersion);
    if (!expectedVersion) return null;
    const exact = rawVersion !== expectedVersion;
    for (const candidate of installed) {
      const version = await probeVersion(candidate);
      if (version && (exact ? version === rawVersion : wholeSemver(version) === expectedVersion)) return { ...candidate, fullVersion: version, precision: exact ? "exact" : "core_only" };
    }
    return null;
  }

  async function loadCatalog(candidate) {
    if (catalogCache.has(candidate.key)) return catalogCache.get(candidate.key);
    const failure = catalogFailures.get(candidate.key);
    if (failure && now() < failure.retryAt) return null;
    if (catalogPending.has(candidate.key)) return catalogPending.get(candidate.key);

    const promise = (async () => {
      try {
        const stdout = await runCodexCommand(
          execFileFn,
          candidate.binaryPath,
          ["debug", "models", "--bundled"],
          commandOptions,
        );
        const catalog = JSON.parse(String(stdout));
        if (!codexCatalogIsValid(catalog)) throw new Error("Invalid Codex model catalog");
        if (activeBinaryKeys.has(candidate.key)) {
          catalogCache.set(candidate.key, catalog);
          catalogFailures.delete(candidate.key);
        }
        return catalog;
      } catch {
        if (activeBinaryKeys.has(candidate.key)) {
          catalogFailures.set(candidate.key, { retryAt: now() + backoffMs });
        }
        return null;
      }
    })();
    catalogPending.set(candidate.key, promise);
    try {
      return await promise;
    } finally {
      if (catalogPending.get(candidate.key) === promise) catalogPending.delete(candidate.key);
    }
  }

  async function load({ clientVersion = "" } = {}) {
    const requested = String(clientVersion || "").trim(), core = wholeSemver(requested);
    const exact = Boolean(core && requested !== core);
    const candidate = await selectBinary(clientVersion);
    let catalog = candidate ? await loadCatalog(candidate) : null;
    let app = candidate?.binaryPath.match(/(?:^|\/)(ChatGPT|Codex)\.app\//)?.[1];
    let source = catalog ? "bundled" : "unavailable";
    if (candidate && catalog && exact && !ambiguousVersions.has(requested)) {
      const previous = exactCatalogCache.get(requested);
      if (previous && previous.key !== candidate.key) {
        exactCatalogCache.delete(requested);ambiguousVersions.add(requested);
        if (ambiguousVersions.size > 8) ambiguousVersions.delete(ambiguousVersions.values().next().value);
      } else if (!previous) try {
        const stats = await statFn(candidate.binaryPath);
        if (stats?.isFile?.() && binaryCacheKey(candidate.binaryPath, stats) === candidate.key) {
          exactCatalogCache.set(requested, { key: candidate.key, catalog, app: app || null });
          while (exactCatalogCache.size > 2) exactCatalogCache.delete(exactCatalogCache.keys().next().value);
        }
      } catch { /* A changing App cannot supply a verified retained catalog. */ }
    } else if (!candidate && exact && exactCatalogCache.has(requested) && !ambiguousVersions.has(requested)) {
      const previous = exactCatalogCache.get(requested);catalog = previous.catalog;app = previous.app;source = "cached_bundled";
    }
    lastObservation = {
      client_version: core || null,
      application: app ? `${app}.app` : candidate || source === "cached_bundled" ? "custom binary" : null,
      source,
      matched: Boolean(catalog && core),
      match_precision: catalog && core ? exact ? "exact" : "core_only" : null,
      observed_at: new Date(now()).toISOString(),
    };
    return catalog;
  }

  return { load, snapshot: () => ({
    last_request: lastObservation ? { ...lastObservation } : null,
    observed_versions: [...new Set([...versionCache.values()].map(wholeSemver).filter(Boolean))].slice(0, 8),
    client_cache_verified: false,
  }) };
}

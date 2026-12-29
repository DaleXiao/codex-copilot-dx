import { modelIsResponsesOnly, resolveCopilotPriorityTierModel } from "../models.mjs";
import { effectiveInputTokenLimit } from "../model-capabilities.mjs";

const REASONING_EFFORT_DESCRIPTIONS = Object.freeze({
  persistent: "Keep working on long-running tasks",
});

// Codex resolves Ultra to the native multi-agent effort before sending Responses.
// Keep the alias in the picker only, never in the provider's capability list.
export function restoreCopilotAstraUltra(entry, template, upstream, github) {
  if (template?.slug !== "gpt-6.3-astra" || template.multi_agent_version !== "v2"
    || !modelIsResponsesOnly(upstream) || !Array.isArray(template.supported_reasoning_levels)) return;
  const target = template.multi_agent_reasoning_effort;
  const levels = entry.supported_reasoning_levels;
  if (!["low", "medium", "high", "xhigh", "max"].includes(target)
    || !template.supported_reasoning_levels.some(level => level.effort === target)
    || !levels.some(level => level.effort === target) || levels.some(level => level.effort === "ultra")) return;
  const preset = template.supported_reasoning_levels.find(level => level.effort === "ultra");
  if (!preset) return;
  // The picker has one effort list for both speeds. A Fast variant can be
  // present in the full source registry without being selected separately.
  const offersFast = entry.default_service_tier === "priority"
    || (Array.isArray(entry.additional_speed_tiers) && entry.additional_speed_tiers.includes("fast"))
    || (Array.isArray(entry.service_tiers) && entry.service_tiers.some(tier => tier?.id === "priority"));
  if (offersFast && !resolveCopilotPriorityTierModel(template.slug, "priority", github, target)) return;
  const persistent = levels.findIndex(level => level.effort === "persistent");
  entry.supported_reasoning_levels = levels.toSpliced(persistent < 0 ? levels.length : persistent, 0, { ...preset });
}

// Codex's native catalog is an application projection, not provider metadata.
export function codexModelEntry(model, { priority = 0, name = "", template = {} } = {}) {
  const values = model.capability?.values || {}, efforts = values.reasoning === false ? [] : values.reasoning_efforts || [];
  const defaultEffort = efforts.find(effort => effort !== "persistent") || efforts[0] || null;
  const templateTools = Array.isArray(template.experimental_supported_tools) ? template.experimental_supported_tools : [];
  const experimentalTools = efforts.includes("persistent") && !templateTools.includes("clock")
    ? [...templateTools, "clock"]
    : templateTools;
  const inputWindow = effectiveInputTokenLimit(values);
  const contextWindow = inputWindow || template.context_window || null;
  const maxContextWindow = inputWindow || template.max_context_window || null;
  const autoCompactLimit = Number.isSafeInteger(template.auto_compact_token_limit) && template.auto_compact_token_limit > 0
    && Number.isSafeInteger(contextWindow) && contextWindow > 0
    ? Math.min(template.auto_compact_token_limit, Math.max(1, Math.floor((contextWindow * 9) / 10)))
    : template.auto_compact_token_limit;
  return { shell_type: "unified_exec", availability_nux: null, upgrade: null, additional_speed_tiers: [], service_tiers: [],
    base_instructions: "", support_verbosity: false, default_verbosity: null, apply_patch_tool_type: null,
    supports_reasoning_summary_parameter: false, default_reasoning_summary: "none", truncation_policy: { mode: "bytes", limit: 10000 },
    ...template,
    ...(Object.hasOwn(template, "auto_compact_token_limit") ? { auto_compact_token_limit: autoCompactLimit } : {}),
    experimental_supported_tools: experimentalTools,
    input_modalities: values.input_modalities || template.input_modalities || ["text"],
    slug: model.public_id || model.id, display_name: model.display_name || template.display_name || model.name || model.id, description: model.description || template.description || name, visibility: "list", supported_in_api: true, priority,
    default_reasoning_level: defaultEffort, supported_reasoning_levels: efforts.map(effort => ({ effort, description: REASONING_EFFORT_DESCRIPTIONS[effort] || effort })),
    context_window: contextWindow, max_context_window: maxContextWindow };
}
export function codexClientCatalog(plan, githubModels = () => null) {
  const needsNativeCatalog = plan.models.some(model => model.source_id === "github");
  return Object.assign((value, nativeCatalog) => {
    const github = needsNativeCatalog ? githubModels() : null;
    return { ...value, models: plan.models.map((model, priority) => {
      const template = model.source_id === "github" ? nativeCatalog?.models?.find(entry => entry.slug === model.id) : undefined;
      const entry = codexModelEntry(model, { priority, template, name: model.source_name || model.source_id });
      if (model.source_id === "github" && model.id === "gemini-4-carbon") entry.use_responses_lite = true;
      if (model.source_id === "github" && !resolveCopilotPriorityTierModel(model.id, "priority", github)) {
        entry.additional_speed_tiers = [];entry.service_tiers = [];delete entry.default_service_tier;
      }
      if (template) restoreCopilotAstraUltra(entry, template, model, github);
      return entry;
    }) };
  }, { needsNativeCatalog });
}

export function codexSourceCatalog(source) {
  return value => ({ ...value, models: source.models("gpt").map((model, priority) => {
    const entry = codexModelEntry({ ...model, capability: model.protocol_capabilities?.responses || model.capability }, { priority, name: source.name || source.id });
    if (source.id === "github" && model.id === "gemini-4-carbon") entry.use_responses_lite = true;
    return entry;
  }) });
}

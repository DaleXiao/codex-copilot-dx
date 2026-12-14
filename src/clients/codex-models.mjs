import { resolveCopilotPriorityTierModel } from "../models.mjs";

const REASONING_EFFORT_DESCRIPTIONS = Object.freeze({
  persistent: "Keep working on long-running tasks",
});

// Codex's native catalog is an application projection, not provider metadata.
export function codexModelEntry(model, { priority = 0, name = "", template = {} } = {}) {
  const values = model.capability?.values || {}, efforts = values.reasoning === false ? [] : values.reasoning_efforts || [];
  const defaultEffort = efforts.find(effort => effort !== "persistent") || efforts[0] || null;
  const templateTools = Array.isArray(template.experimental_supported_tools) ? template.experimental_supported_tools : [];
  const experimentalTools = efforts.includes("persistent") && !templateTools.includes("clock")
    ? [...templateTools, "clock"]
    : templateTools;
  return { shell_type: "unified_exec", availability_nux: null, upgrade: null, additional_speed_tiers: [], service_tiers: [],
    base_instructions: "", support_verbosity: false, default_verbosity: null, apply_patch_tool_type: null,
    supports_reasoning_summary_parameter: false, default_reasoning_summary: "none", truncation_policy: { mode: "bytes", limit: 10000 },
    ...template,
    experimental_supported_tools: experimentalTools,
    input_modalities: values.input_modalities || template.input_modalities || ["text"],
    slug: model.public_id || model.id, display_name: model.display_name || template.display_name || model.name || model.id, description: model.description || template.description || name, visibility: "list", supported_in_api: true, priority,
    default_reasoning_level: defaultEffort, supported_reasoning_levels: efforts.map(effort => ({ effort, description: REASONING_EFFORT_DESCRIPTIONS[effort] || effort })),
    context_window: values.context_window || template.context_window || null, max_context_window: values.context_window || template.max_context_window || null };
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

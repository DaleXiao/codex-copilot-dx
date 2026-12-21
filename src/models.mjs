import { isImageModel } from "./image-models.mjs";

export const CODEX_AUTO_REVIEW_MODEL = "codex-auto-review";
export const DEFAULT_CODEX_AUTO_REVIEW_MODEL = "gpt-6.1-sol";
export const CODEX_GPT6_MODEL = "gpt-6-astra";
export const INITIAL_CODEX_MODEL = "gpt-6.2-sol";
export const INITIAL_CODEX_EFFORT = "high";
export const AUTO_REVIEW_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "minimal", "none"];

export function autoReviewReasoningEfforts(model) {
  const advertised = model?.capabilities?.supports?.reasoning_effort;
  const supported = new Set(Array.isArray(advertised) ? advertised : []);
  const id = String(model?.id || "").trim();
  const gpt61Sol = id === "gpt-6.1-sol" || id === "gpt-6.1-sol-fast";
  return AUTO_REVIEW_REASONING_EFFORTS.filter((effort) => supported.has(effort)
    && !(gpt61Sol && ["none", "minimal"].includes(effort)));
}

function hasOpenAIEndpoint(model) {
  const endpoints = Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : [];
  return endpoints.includes("/responses") || endpoints.includes("/v1/responses") || (endpoints.includes("/chat/completions") || endpoints.includes("/v1/chat/completions"));
}

// Endpoint-based routing helpers. A model is "responses-only" when it exposes a
// /responses endpoint but does NOT accept /chat/completions. These read the real
// model metadata so new models (e.g. gpt-5.6-*) route correctly without a hardcoded list.
export function modelEndpoints(model) {
  return Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : [];
}

export function modelSupportsChatCompletions(model) {
  return modelEndpoints(model).some(path => ["/chat/completions", "/v1/chat/completions"].includes(path));
}

export function isGeminiModelId(model) {
  return typeof model === "string" && /(?:^|[/.])gemini[-_.]/i.test(model);
}

export function isGemini4OrLaterModelId(model) {
  return typeof model === "string"
    && /(?:^|[/.])gemini-(?:(?:[4-9]|\d{2,})(?:[._-]|$)|helium(?:[._-]|$))/i.test(model);
}

export function canonicalGeminiModelId(model) {
  if (typeof model !== "string") return "";
  const normalized = model.trim().toLowerCase().replace(/^models\//, "");
  if (normalized === "gemini-helium") return "gemini-4-helium";
  if (normalized.startsWith("gemini-helium-")) return "gemini-4-" + normalized.slice("gemini-".length);
  return normalized;
}

export function isEquivalentGeminiModelId(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const canonical = canonicalGeminiModelId(left);
  return Boolean(canonical) && canonical === canonicalGeminiModelId(right);
}

export function modelIsResponsesOnly(model) {
  const endpoints = modelEndpoints(model);
  const hasResponses = endpoints.includes("/responses") || endpoints.includes("/v1/responses");
  return hasResponses && !(endpoints.includes("/chat/completions") || endpoints.includes("/v1/chat/completions"));
}

const MAI_FAMILY = /^mai(?:[\s._-]|$)/i;
export function copilotClaudeProtocol(model) {
  if (typeof model?.id !== "string" || !model.id.trim() || isImageModel(model) || model.model_picker_enabled === false
    || model.policy?.state && model.policy.state !== "enabled") return null;
  if (modelSupportsChatCompletions(model)) return "chat";
  if (!modelIsResponsesOnly(model)) return null;
  // Avocet was cataloged before all accounts advertised a MAI family or label.
  if (model.id === "avocet" || [model.id, model.capabilities?.family, model.name, model.display_name]
    .some(value => typeof value === "string" && MAI_FAMILY.test(value.trim()))) return "responses";
  return null;
}

export function resolveCopilotPriorityTierModel(model, serviceTier, models, effort) {
  const baseModel = String(model || "").trim();
  if (!baseModel.startsWith("gpt-") || serviceTier !== "priority") return null;
  const fastModelId = `${baseModel}-fast`;
  const fastModel = copilotModelData(models)
    .find((entry) => String(entry?.id || "").trim() === fastModelId);
  const vendor = String(fastModel?.vendor || fastModel?.owned_by || "").trim().toLowerCase();
  const policy = String(fastModel?.policy?.state || "").trim().toLowerCase();
  if (vendor !== "openai"
    || policy !== "enabled"
    || fastModel?.model_picker_enabled !== true
    || !modelIsResponsesOnly(fastModel)) {
    return null;
  }
  // Codex sends Ultra as an ordinary effort. Preserve that effort on the base
  // route if a stale picker or a direct request pairs it with incompatible Fast.
  if (baseModel === "gpt-6.3-astra" && effort != null) {
    const supports = fastModel.capabilities?.supports;
    const efforts = fastModel.reasoning_efforts ?? supports?.reasoning_effort;
    if (fastModel.capabilities?.reasoning === false || supports?.reasoning === false || !Array.isArray(efforts)) return null;
    const supported = effort === "disabled" || effort === "persistent"
      ? efforts.includes("disabled") || efforts.includes("persistent")
      : efforts.includes(effort);
    if (!supported) return null;
  }
  return fastModelId;
}

export function copilotModelData(models) {
  const data = Array.isArray(models) ? models : models?.data;
  return Array.isArray(data) ? data : [];
}

export function hasInitialCodexModel(catalog) {
  return copilotModelData(catalog).some(model => (model?.public_id ?? model?.id) === INITIAL_CODEX_MODEL
    && model.model_picker_enabled !== false && (!model.policy?.state || model.policy.state === "enabled")
    && hasOpenAIEndpoint(model) && (model.capability ? model.capability.values.reasoning !== false
      && model.capability.values.reasoning_efforts?.includes(INITIAL_CODEX_EFFORT) : autoReviewReasoningEfforts(model).includes(INITIAL_CODEX_EFFORT)));
}

export function modelContextWindowTokens(models, id) {
  const model = copilotModelData(models).find((entry) => String(entry?.id || "").trim() === id);
  const limit = model?.capabilities?.limits?.max_context_window_tokens;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
}

export function modelMaxPromptImages(models, id) {
  const model = copilotModelData(models).find((entry) => String(entry?.id || "").trim() === id);
  const limit = model?.capabilities?.limits?.vision?.max_prompt_images;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
}

function uniqueIds(models, predicate) {
  const ids = [];
  const seen = new Set();
  for (const model of models) {
    if (!predicate(model)) continue;
    const id = String(model.id || "").trim();
    if (!id || seen.has(id)) continue;
    ids.push(id);
    seen.add(id);
  }
  return ids;
}

export function gptModelIdsFromCopilotModels(models) {
  return uniqueIds(copilotModelData(models), (model) => {
    const id = String(model?.id || "").trim();
    return id.startsWith("gpt-")
      && model?.model_picker_enabled !== false
      && hasOpenAIEndpoint(model);
  });
}

export function responsesModelIdsFromCopilotModels(models) {
  return uniqueIds(copilotModelData(models), (model) => {
    const id = String(model?.id || "").trim();
    const endpoints = modelEndpoints(model);
    return id !== CODEX_AUTO_REVIEW_MODEL
      && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id)
      && model?.model_picker_enabled !== false
      && (endpoints.includes("/responses") || endpoints.includes("/v1/responses"));
  });
}

export function resolveOpenAIModel(model, env = process.env, options = {}) {
  const requestedModel = String(model || "");
  if (requestedModel !== CODEX_AUTO_REVIEW_MODEL) {
    return { requestedModel, upstreamModel: requestedModel };
  }

  const configuredModel = String(env.CCDX_AUTO_REVIEW_MODEL || options.autoReviewModel || "").trim();
  return {
    requestedModel,
    upstreamModel: configuredModel || DEFAULT_CODEX_AUTO_REVIEW_MODEL,
  };
}

export function codexAutoReviewModelStatus(models, env = process.env, options = {}) {
  const { upstreamModel } = resolveOpenAIModel(CODEX_AUTO_REVIEW_MODEL, env, options);
  const model = copilotModelData(models).find((entry) => String(entry?.id || "").trim() === upstreamModel);
  if (!model) return { available: false, upstreamModel, reason: "model is not advertised" };
  const endpoints = modelEndpoints(model);
  const available = endpoints.includes("/responses") || endpoints.includes("/v1/responses");
  return {
    available,
    upstreamModel,
    reason: available ? "" : "model does not advertise a Responses endpoint",
  };
}

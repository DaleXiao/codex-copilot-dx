import { defaultCopilotClient } from "../copilot.mjs";
import { applyCopilotResponsesRequestPolicies, stripUnsupportedGpt6ServiceTier } from "../copilot-responses-policy.mjs";
import { hasCopilotResponseRetryPolicy, openCopilotResponse, selectCopilotResponseRetryWithHistory } from "../copilot-responses-compat.mjs";
import { CODEX_AUTO_REVIEW_MODEL, copilotClaudeProtocol, isGeminiModelId, modelIsResponsesOnly, modelSupportsChatCompletions, resolveCopilotPriorityTierModel } from "../models.mjs";
import { responsesBodyHasInputAudio, responsesBodyUsesCustomTools } from "../responses-bridge.mjs";
import { createRoutePlan } from "../route-plan.mjs";
import { accessError } from "../access-settings.mjs";
import { copilotMessages } from "../copilot-messages.mjs";
import { copilotClaudeReasoningEfforts } from "../model-capabilities.mjs";

const RESPONSES_ONLY_FALLBACK = new Set([
  "gpt-6.3-astra",
  "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.5", "gpt-5.4",
  "gpt-5.4-mini", "gpt-5.3-codex", "gpt-5.2-codex",
]);

function normalizeCopilotPersistentEffort(body, upstreamModel, models) {
  const effort = body?.reasoning?.effort;
  if (effort !== "persistent" && effort !== "disabled") return;
  const list = Array.isArray(models) ? models : Array.isArray(models?.data) ? models.data : [];
  const entry = list.find((model) => String(model?.id || "").trim() === upstreamModel);
  const advertised = entry?.capabilities?.supports?.reasoning_effort;
  if (Array.isArray(advertised) && advertised.length) {
    if (advertised.includes("disabled")) {
      body.reasoning.effort = "disabled";
    } else if (advertised.includes("persistent")) {
      body.reasoning.effort = "persistent";
    } else {
      const fallback = advertised.filter((level) => level !== "ultra").at(-1);
      if (fallback) body.reasoning.effort = fallback;
    }
    return;
  }
  if (effort === "persistent") body.reasoning.effort = "disabled";
}

function isResponsesOnly(model, endpoints) {
  if (endpoints) {
    const entry = { supported_endpoints: endpoints };
    if (modelSupportsChatCompletions(entry)) return false;
    if (modelIsResponsesOnly(entry)) return true;
  }
  return RESPONSES_ONLY_FALLBACK.has(model);
}

export function createGithubProvider({ client = defaultCopilotClient, profileId = "codex", registry } = {}) {
  const profile = typeof profileId === "function" ? profileId : () => profileId;
  return Object.freeze({
    id: "github",
    client: { ...client, ...(typeof client.chatCompletions === "function" || typeof client.responses === "function" ? {
      messages(body, options = {}) {
        const catalog = registry?.models, models = Array.isArray(catalog) ? catalog : catalog?.data;
        const model = Array.isArray(models) ? models.find(entry => entry?.id === body.model)
          : { id: body.model, supported_endpoints: client.getCachedModelEndpoints?.(body.model) };
        const protocol = copilotClaudeProtocol(model);
        if (protocol === "responses" && typeof client.responses === "function")
          return copilotMessages(client, body, { ...options, reasoningEfforts: copilotClaudeReasoningEfforts(model) }, protocol);
        if (protocol === "chat" && typeof client.chatCompletions === "function") return copilotMessages(client, body, options, protocol);
        throw accessError("ccdx_api_model_unavailable", 503);
      },
    } : {}) },
    profileId: profile,
    selectModel(body, { requestedModel, upstreamModel }, models) {
      const priorityTierModel = requestedModel === upstreamModel
        ? resolveCopilotPriorityTierModel(upstreamModel, body.service_tier, models, body.reasoning?.effort) : null;
      if (priorityTierModel) {
        upstreamModel = priorityTierModel;
        delete body.service_tier;
      }
      stripUnsupportedGpt6ServiceTier(body, requestedModel, upstreamModel, priorityTierModel);
      normalizeCopilotPersistentEffort(body, upstreamModel, models);
      return { upstreamModel, forceResponses: Boolean(priorityTierModel) };
    },
    route(body, { requestedModel, upstreamModel, forceResponses, surface, getCachedModelEndpoints = client.getCachedModelEndpoints }) {
      let protocol = "openai-responses";
      if (surface === "responses") {
        const endpoints = getCachedModelEndpoints(upstreamModel);
        const nativeBase = forceResponses || requestedModel === CODEX_AUTO_REVIEW_MODEL || isResponsesOnly(upstreamModel, endpoints);
        const customTools = nativeBase ? false : responsesBodyUsesCustomTools(body);
        const hasAudio = nativeBase ? false : responsesBodyHasInputAudio(body);
        const native = nativeBase
          || ((customTools || hasAudio || body?.tool_choice?.type === "allowed_tools") && Array.isArray(endpoints)
            && (endpoints.includes("/responses") || endpoints.includes("/v1/responses")));
        const geminiChat = isGeminiModelId(upstreamModel) && Array.isArray(endpoints)
          && modelSupportsChatCompletions({ supported_endpoints: endpoints });
        if (customTools && !native && !geminiChat) {
          const message = `Model ${upstreamModel} has custom tool items that cannot be represented by Chat Completions, and cached endpoint metadata does not confirm Responses support`;
          throw Object.assign(new Error(message), { statusCode: 400, code: "ccdx_custom_tools_require_responses",
            jsonBody: { error: { message, type: "invalid_request_error", code: "ccdx_custom_tools_require_responses", model: upstreamModel } } });
        }
        protocol = native ? "openai-responses" : "openai-chat-completions";
      }
      // Preserve the established GitHub replay identity across the extraction.
      return createRoutePlan({ disposition: "relay", origin: "ccdx", profile: profile(), protocol, model: upstreamModel, surface });
    },
    applyRequestPolicies: applyCopilotResponsesRequestPolicies,
    compatibility: Object.freeze({ openResponse: openCopilotResponse,
      hasRetry: hasCopilotResponseRetryPolicy, selectRetry: selectCopilotResponseRetryWithHistory }),
  });
}

export const defaultGithubProvider = createGithubProvider();

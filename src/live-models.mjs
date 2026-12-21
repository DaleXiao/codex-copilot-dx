import { antigravityCopilotModels } from "./antigravity-models.mjs";
import { sourceModels } from "./client-model-plan.mjs";
import { isImageModel, imageModelCatalog } from "./image-models.mjs";
import os from "node:os";
import { publicModelCatalog } from "./provider-metadata.mjs";
import { uniqueModelEntries } from "./model-catalog.mjs";
import { createAbortAwareSingleflight } from "./bounded-result-cache.mjs";
import { githubTokenFingerprint } from "./github-identity.mjs";
import { validateGithubToken } from "./auth.mjs";
import { AUTH_PROFILE_CODEX, readAuthProfileCredentials } from "./auth-profile.mjs";
import { buildHeaders, FALLBACK_VSCODE_VERSION, parseApiBase } from "./copilot.mjs";
import { MAX_UPSTREAM_ERROR_BODY_BYTES, MAX_UPSTREAM_MODEL_CATALOG_BYTES, readBoundedErrorBodyText, readBoundedResponseText } from "./upstream-body.mjs";

const DEFAULT_MODELS_TIMEOUT_MS = 10000;
const modelFlights = new WeakMap();
const SUPPORTED_ENDPOINTS = [
  ["responses", new Set(["/responses", "/v1/responses"])],
  ["chat", new Set(["/chat/completions"])],
];

function safeText(value, fallback = "") {
  const text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text || fallback;
}

function endpointLabels(model) {
  const advertised = new Set(Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : []);
  return SUPPORTED_ENDPOINTS
    .filter(([, values]) => [...values].some((value) => advertised.has(value)))
    .map(([label]) => label);
}

export function selectableCopilotModels(payload) {
  const raw = Array.isArray(payload) ? payload : payload?.data;
  const data = Array.isArray(raw) ? uniqueModelEntries(raw) : raw;
  if (!Array.isArray(data)) throw new Error("Copilot models response contained no model list");

  const models = [];
  const seen = new Set();
  for (const model of data) {
    if (model?.model_picker_enabled !== true) continue;
    const policyState = safeText(model?.policy?.state).toLowerCase();
    if (policyState && policyState !== "enabled") continue;
    const capabilityType = safeText(model?.capabilities?.type).toLowerCase();
    if (capabilityType && capabilityType !== "chat") continue;

    const id = safeText(model?.id);
    const endpoints = endpointLabels(model);
    if (!id.startsWith("gpt-") || id === "codex-auto-review" || !endpoints.length || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      vendor: safeText(model?.vendor || model?.owned_by, "Unknown"),
      endpoints,
      preview: model?.preview === true,
    });
  }

  models.sort((left, right) => left.vendor.localeCompare(right.vendor, "en")
    || left.id.localeCompare(right.id, "en"));
  return { advertised: data.length, models };
}

export function publicCopilotModelCatalog(payload) {
  const data=uniqueModelEntries(Array.isArray(payload)?payload:payload.data);
  const codex=new Set(sourceModels({id:"github",registry:{models:{data}}},"codex").map(model=>model.id));
  const claude=new Set(sourceModels({id:"github",registry:{models:{data}}},"claude_app").map(model=>model.id));
  const antigravity=new Set(antigravityCopilotModels({data}).map(model=>model.model));
  return publicModelCatalog(data,{
    selectable:model=>codex.has(model.id)||claude.has(model.id)||antigravity.has(model.id)||imageModelCatalog([model]).length>0,
    clients:model=>[...(codex.has(model.id)||isImageModel(model)?["codex"]:[]),...(claude.has(model.id)?["claude_app"]:[]),...(antigravity.has(model.id)?["antigravity"]:[])],
  });
}

function validationFailure(validation) {
  const httpStatus = validation?.status ? ` (HTTP ${validation.status})` : "";
  return `GitHub Copilot authentication failed: ${validation?.reason || "unknown error"}${httpStatus}`;
}

function readModelCredentials(home) {
  let credentials;
  try {
    credentials = readAuthProfileCredentials(AUTH_PROFILE_CODEX, { home });
  } catch (error) {
    throw new Error(`Could not read the GitHub token: ${error.message}`);
  }
  if (credentials.valid) return credentials;
  if (!credentials.configured) throw new Error("GitHub token not found. Start ccdx once to log in.");
  if (credentials.reason === "empty_token") throw new Error("GitHub token file is empty. Start ccdx again to log in.");
  throw new Error(`GitHub token is unavailable (${credentials.reason || "unknown"}). Start ccdx again to log in.`);
}

export async function fetchLiveCopilotModels({
  home = os.homedir(),
  fetchImpl = fetch,
  timeoutMs = DEFAULT_MODELS_TIMEOUT_MS,
  vscodeVersion = FALLBACK_VSCODE_VERSION,
  signal,
  includeAll = false,
} = {}) {
  const credentials = readModelCredentials(home);
  let flights = modelFlights.get(fetchImpl);
  if (!flights) { flights = createAbortAwareSingleflight();modelFlights.set(fetchImpl, flights); }
  const key = `${home}\0${githubTokenFingerprint(credentials.token)}\0${vscodeVersion}\0${timeoutMs}\0${includeAll}`;
  const result = await flights.run(key, sharedSignal => lookupLiveModels(credentials, { fetchImpl, timeoutMs, vscodeVersion, includeAll, signal: sharedSignal }), { signal });
  return structuredClone(result); // Independent callers retain independent catalog values.
}

async function lookupLiveModels(credentials, { fetchImpl, timeoutMs, vscodeVersion, includeAll, signal }) {
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const validation = await validateGithubToken(credentials.token, {
      fetchImpl,
      signal: controller.signal,
    });
    if (controller.signal.aborted) throw new Error(`Live model lookup timed out after ${timeoutMs}ms`);
    if (!validation.ok) throw new Error(validationFailure(validation));

    const tokenData = validation.copilotTokenData;
    const apiBase = parseApiBase(tokenData);
    const headers = buildHeaders({
      token: tokenData.token,
      version: vscodeVersion,
      initiator: "user",
      vision: false,
    });
    const response = await fetchImpl(`${apiBase}/models`, {
      headers,
      redirect: "error",
      signal: controller.signal,
    });
    const body = response.ok
      ? await readBoundedResponseText(response, {
        maxBytes: MAX_UPSTREAM_MODEL_CATALOG_BYTES,
        label: "Copilot live model catalog",
        signal: controller.signal,
      })
      : await readBoundedErrorBodyText(response, {
        maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES,
        label: "Copilot live model catalog",
        signal: controller.signal,
      });
    if (!response.ok) {
      const detail = safeText(body).slice(0, 240);
      throw new Error(`Copilot models endpoint returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
    }

    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("Copilot models endpoint returned invalid JSON");
    }
    const catalog = selectableCopilotModels(payload);
    if (includeAll) {
      catalog.models = publicCopilotModelCatalog(payload);
    }
    let upstreamHost = "GitHub Copilot";
    try { upstreamHost = new URL(apiBase).hostname; } catch {}
    return { ...catalog, profile: AUTH_PROFILE_CODEX, upstreamHost: safeText(upstreamHost, "GitHub Copilot") };
  } catch (error) {
    if (controller.signal.aborted && !/timed out/.test(error?.message || "")) {
      throw new Error(`Live model lookup timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

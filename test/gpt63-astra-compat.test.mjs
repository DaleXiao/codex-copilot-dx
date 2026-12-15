import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { buildCodexModelResponse, CODEX_GPT6_MODEL } from "../src/codex-model-catalog.mjs";
import { stripUnsupportedGpt6ServiceTier } from "../src/copilot-responses-policy.mjs";
import {
  catalogCapabilities,
  claudeEffortPrefix,
  claudeEffortsExpressible,
  constrainModelRequest,
  resolveModelCapabilities,
  validCapabilities,
} from "../src/model-capabilities.mjs";
import { checkedApi } from "../src/access-settings.mjs";
import { codexClientCatalog, codexModelEntry } from "../src/clients/codex-models.mjs";
import { compileClientModels } from "../src/client-model-plan.mjs";
import { createGithubProvider } from "../src/providers/github.mjs";
import { invokeAdapter } from "../test-support/adapter.mjs";
import { apiModelMetadata } from "../src/providers/api-model-metadata.mjs";
import { responsesBodyHasInputAudio, responsesToChat } from "../src/responses-bridge.mjs";
import { normalizeCallLessToolOutputs } from "../src/responses-tool-output.mjs";
import { createReasoningIncludedCache, responseReasoningContext } from "../src/reasoning-included.mjs";
import { safeUpstreamResponseHeaders } from "../src/upstream-headers.mjs";
import { createResponsesHandler } from "../src/responses-handler.mjs";
import { requestOptionsEvidence } from "../src/response-failures.mjs";
import { applyRequestObservation, createInitialRequestContext } from "../src/stream-performance-context.mjs";

function copilotEntry(id, { efforts = ["low", "medium", "high", "xhigh", "max"], supports = {}, endpoints = ["/responses"] } = {}) {
  return {
    id,
    vendor: "OpenAI",
    policy: { state: "enabled" },
    model_picker_enabled: true,
    supported_endpoints: endpoints,
    capabilities: { supports: { vision: true, reasoning_effort: efforts, ...supports } },
  };
}

async function withServer(handler, run) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: error.message } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function sseResponse(events, headers = {}) {
  const payload = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(payload));
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
}

test("buildCodexModelResponse synthesizes eligible GPT-6.3-Astra with audio modality and filtered efforts", () => {
  const clientSol = {
    slug: "gpt-6.2-sol",
    visibility: "list",
    priority: 1,
    minimal_client_version: "0.168.0",
    supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
      .map((effort) => ({ effort, description: `Desc ${effort}` })),
    additional_speed_tiers: ["fast"],
    service_tiers: [{ id: "priority", name: "Fast" }],
    client_instructions: { keep: true },
  };
  const codexCatalog = { models: [{ slug: CODEX_GPT6_MODEL, visibility: "list" }, clientSol] };
  const response = buildCodexModelResponse({
    copilotModels: { data: [copilotEntry("gpt-6.3-astra"), copilotEntry("gpt-6.1-sol")] },
    codexCatalog,
  });
  const astra = response.models.find((m) => m.slug === "gpt-6.3-astra");
  assert.ok(astra);
  assert.equal(astra.display_name, "GPT-6.3-Astra");
  assert.equal(astra.description, "Our most capable and intuitive model.");
  assert.equal(astra.default_reasoning_level, "low");
  assert.equal(astra.priority, 0);
  assert.equal(astra.visibility, "list");
  assert.equal(astra.minimal_client_version, "0.168.0");
  assert.equal(astra.multi_agent_reasoning_effort, "xhigh");
  assert.deepEqual(astra.input_modalities, ["text", "image", "audio"]);
  assert.deepEqual(astra.supported_reasoning_levels.map(({ effort }) => effort), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(astra.additional_speed_tiers, []);
  assert.deepEqual(astra.service_tiers, []);
  assert.deepEqual(astra.client_instructions, { keep: true });
  assert.ok(response.models.findIndex((m) => m.slug === "gpt-6.3-astra") < response.models.findIndex((m) => m.slug === "gpt-6.2-sol"));
});

test("client-provided GPT-6.3-Astra wins, honors wire disabled as persistent, and keeps persistent out of multi-agent repair", () => {
  const clientAstra = {
    slug: "gpt-6.3-astra",
    display_name: "GPT-6.3-Astra",
    visibility: "hide",
    priority: 0,
    input_modalities: ["text", "image", "audio"],
    experimental_supported_tools: ["clock"],
    multi_agent_reasoning_effort: "xhigh",
    supported_reasoning_levels: ["low", "high", "max", "ultra", "persistent"].map((effort) => ({ effort })),
  };
  const upstreamWithDisabled = copilotEntry("gpt-6.3-astra", { efforts: ["low", "high", "max", "disabled"] });
  const visible = buildCodexModelResponse({
    copilotModels: { data: [upstreamWithDisabled] },
    codexCatalog: { models: [clientAstra] },
  }).models[0];
  assert.equal(visible.visibility, "list");
  assert.deepEqual(visible.supported_reasoning_levels.map(({ effort }) => effort), ["low", "high", "max", "persistent"]);
  assert.equal(visible.multi_agent_reasoning_effort, "max");
  assert.deepEqual(visible.input_modalities, ["text", "image", "audio"]);
  assert.deepEqual(visible.experimental_supported_tools, ["clock"]);

  const hidden = buildCodexModelResponse({
    copilotModels: { data: [copilotEntry(CODEX_GPT6_MODEL)] },
    codexCatalog: { models: [clientAstra] },
  }).models[0];
  assert.equal(hidden.visibility, "hide");
});

const nativeAstra = {
  slug: "gpt-6.3-astra",
  multi_agent_version: "v2",
  multi_agent_reasoning_effort: "xhigh",
  additional_speed_tiers: ["fast"],
  service_tiers: [{ id: "priority", name: "Fast" }],
  supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
    .map(effort => ({ effort, description: `Native ${effort}` })),
};

function astraCatalogs(upstream, template = nativeAstra, source = "github", fast) {
  const registry = { models: { data: fast ? [upstream, fast] : [upstream] } };
  const plan = compileClientModels({
    client: "codex", enabled: () => true, source: () => ({ id: source, registry }),
    binding: { enabled: true, allowed: [source], deployments: [{ source, model: upstream.id }] },
  });
  const codexCatalog = { models: [template] };
  const managed = codexClientCatalog(plan, () => registry.models)({}, codexCatalog).models[0];
  const direct = buildCodexModelResponse({
    copilotModels: registry.models, codexCatalog, restrictToUpstream: source !== "github",
  }).models[0];
  return { managed, direct, plan };
}

test("Copilot Astra keeps native Ultra as a Codex preset without changing provider efforts", () => {
  for (const extra of [[], ["disabled"], ["persistent"]]) {
    const base = ["low", "medium", "high", "xhigh", "max"];
    const upstream = copilotEntry(nativeAstra.slug, { efforts: [...base, ...extra] });
    const { managed, direct, plan } = astraCatalogs(upstream);
    const persistent = extra.length ? ["persistent"] : [];
    for (const entry of [managed, direct]) {
      assert.deepEqual(entry.supported_reasoning_levels.map(level => level.effort), [...base, "ultra", ...persistent]);
      assert.equal(entry.supported_reasoning_levels[5].description, "Native ultra");
      assert.equal(entry.multi_agent_reasoning_effort, "xhigh");
    }
    assert.equal(managed.default_reasoning_level, "low");
    assert.deepEqual(plan.models[0].capability.values.reasoning_efforts, [...base, ...persistent]);
    assert.deepEqual(upstream.capabilities.supports.reasoning_effort, [...base, ...extra]);
  }
});

test("Astra Ultra requires native delegation and its advertised Copilot effort", () => {
  const upstream = copilotEntry(nativeAstra.slug);
  for (const result of [
    astraCatalogs(upstream, { ...nativeAstra, multi_agent_version: null }),
    astraCatalogs(upstream, { ...nativeAstra, multi_agent_reasoning_effort: null }),
    astraCatalogs(upstream, { ...nativeAstra, supported_reasoning_levels: nativeAstra.supported_reasoning_levels.slice(0, 5) }),
    astraCatalogs(copilotEntry(nativeAstra.slug, { efforts: ["low", "max", "disabled"] })),
    astraCatalogs(copilotEntry(nativeAstra.slug, { endpoints: ["/responses", "/chat/completions"] })),
    astraCatalogs(upstream, nativeAstra, "m365"),
  ]) {
    for (const entry of [result.managed, result.direct]) {
      assert.ok(!entry.supported_reasoning_levels.some(level => level.effort === "ultra"));
    }
  }
});

test("Astra mode templates alone cannot enable Ultra or Persistent", () => {
  for (const options of [{ efforts: [] }, { supports: { reasoning: false } }]) {
    const { managed, direct } = astraCatalogs(copilotEntry(nativeAstra.slug, options));
    for (const entry of [managed, direct]) {
      assert.ok(!entry.supported_reasoning_levels.some(({ effort }) => ["ultra", "persistent"].includes(effort)));
    }
  }
});

test("a literal Copilot ultra never bypasses native Astra eligibility or erases ordinary efforts", () => {
  const base = ["low", "high", "xhigh", "max"];
  for (const [efforts, endpoints, template, eligible] of [
    [base, ["/responses"], nativeAstra, true],
    [base, ["/responses", "/chat/completions"], nativeAstra, false],
    [["low", "high", "max"], ["/responses", "/chat/completions"], nativeAstra, false],
    [["low", "high", "max"], ["/responses"], nativeAstra, false],
    [base, ["/responses"], { ...nativeAstra, multi_agent_version: null }, false],
  ]) {
    const upstream = copilotEntry(nativeAstra.slug, { efforts: [...efforts, "ultra"], endpoints });
    const { managed, direct, plan } = astraCatalogs(upstream, template);
    for (const entry of [managed, direct]) {
      assert.deepEqual(entry.supported_reasoning_levels.map(level => level.effort),
        eligible ? [...efforts, "ultra"] : efforts);
    }
    assert.deepEqual(plan.models[0].capability.values.reasoning_efforts, efforts);
    assert.deepEqual(upstream.capabilities.supports.reasoning_effort, [...efforts, "ultra"]);
  }
  assert.equal(validCapabilities({ reasoning_efforts: ["ultra"] }), false);
});

test("Astra checks the full Fast catalog before offering Ultra in either picker", () => {
  const upstream = copilotEntry(nativeAstra.slug, { efforts: ["low", "high", "xhigh", "max"] });
  for (const [efforts, compatible] of [
    [["low", "high", "max"], false],
    [["low", "high", "max", "ultra"], false],
    [[], false],
    [["low", "xhigh"], true],
  ]) {
    const fast = copilotEntry("gpt-6.3-astra-fast", { efforts });
    const { managed, direct, plan } = astraCatalogs(upstream, nativeAstra, "github", fast);
    assert.equal(plan.models.length, 1, "the Fast variant is not selected separately");
    for (const entry of [managed, direct]) {
      assert.deepEqual(entry.service_tiers, nativeAstra.service_tiers);
      assert.deepEqual(entry.additional_speed_tiers, ["fast"]);
      assert.deepEqual(entry.supported_reasoning_levels.map(level => level.effort),
        ["low", "high", "xhigh", "max", ...(compatible ? ["ultra"] : [])]);
    }
  }
});

test("unavailable Fast does not block standard Astra Ultra, even with a literal ultra label", () => {
  const upstream = copilotEntry(nativeAstra.slug, { efforts: ["low", "xhigh", "ultra", "disabled"] });
  const fast = copilotEntry("gpt-6.3-astra-fast", { efforts: ["low"] });
  for (const unavailable of [undefined, { ...fast, model_picker_enabled: false },
    { ...fast, supported_endpoints: ["/responses", "/chat/completions"] }]) {
    const { managed, direct } = astraCatalogs(upstream, nativeAstra, "github", unavailable);
    for (const entry of [managed, direct]) {
      assert.deepEqual(entry.service_tiers, []);
      assert.deepEqual(entry.additional_speed_tiers, []);
      assert.deepEqual(entry.supported_reasoning_levels.map(level => level.effort), ["low", "xhigh", "ultra", "persistent"]);
    }
  }
});

test("Astra priority requests keep the requested effort on a compatible Responses route", async () => {
  const model = nativeAstra.slug, fast = model + "-fast";
  const base = copilotEntry(model, { efforts: ["low", "high", "xhigh", "max"] });
  for (const [fastEfforts, effort, expected] of [
    [["low", "high", "max"], "xhigh", model],
    [[], "xhigh", model],
    [["low", "high", "max"], "high", fast],
    [["low", "xhigh"], "xhigh", fast],
  ]) {
    const data = [base, copilotEntry(fast, { efforts: fastEfforts })];
    let sent;
    const reply = await invokeAdapter({
      codexModelRegistry: { models: { data } },
      getCachedModelEndpointsFn: () => ["/responses"],
      responsesFn: async body => {
        sent = structuredClone(body);
        return Response.json({ id: "resp_astra_priority", status: "completed", output: [] });
      },
    }, { body: { model, input: "test", service_tier: "priority", reasoning: { effort } } });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(sent.model, expected);
    assert.equal(sent.reasoning.effort, effort);
    assert.equal(Object.hasOwn(sent, "service_tier"), false);
  }
});

test("stripUnsupportedGpt6ServiceTier covers dotted GPT-6.x models as well as gpt-6-*", () => {
  for (const id of ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"]) {
    const body = { model: id, service_tier: "priority" };
    stripUnsupportedGpt6ServiceTier(body, id, id, null);
    assert.equal(body.service_tier, undefined, id);
  }
  const fastMapped = { model: "gpt-6.3-astra", service_tier: "priority" };
  stripUnsupportedGpt6ServiceTier(fastMapped, "gpt-6.3-astra", "gpt-6.3-astra-fast", "gpt-6.3-astra-fast");
  assert.equal(fastMapped.service_tier, "priority");
  const other = { model: "gpt-5.6-sol", service_tier: "priority" };
  stripUnsupportedGpt6ServiceTier(other, "gpt-5.6-sol", "gpt-5.6-sol", null);
  assert.equal(other.service_tier, "priority");
});

test("Copilot gpt-6.3-astra preserves audio modality on Responses without inferring from bare names", () => {
  assert.deepEqual(catalogCapabilities({ id: "gpt-6.3-astra" }), {});

  const copilotAstra = copilotEntry("gpt-6.3-astra");
  const resolved = resolveModelCapabilities(copilotAstra, { builtin: true });
  assert.deepEqual(resolved.values.input_modalities, ["text", "image", "audio"]);

  const noVision = resolveModelCapabilities(copilotEntry("gpt-6.3-astra", { supports: { vision: false } }), { builtin: true });
  assert.deepEqual(noVision.values.input_modalities, ["text", "audio"]);

  const audioFalse = resolveModelCapabilities(copilotEntry("gpt-6.3-astra", { supports: { audio: false } }), { builtin: true });
  assert.deepEqual(audioFalse.values.input_modalities, ["text", "image"]);

  const chatOnly = resolveModelCapabilities(copilotAstra, { builtin: true, protocol: "chat" });
  assert.deepEqual(chatOnly.values.input_modalities, ["text", "image"]);

  const explicitCustom = catalogCapabilities({ id: "custom-omni", capabilities: { supports: { vision: true, audio: true } } });
  assert.deepEqual(explicitCustom.input_modalities, ["text", "image", "audio"]);

  const anthropicAudio = apiModelMetadata({
    type: "model",
    max_tokens: 8192,
    capabilities: { image_input: { supported: true }, audio_input: { supported: true } },
  }, { deployment: "a".repeat(32), checked_at: "2026-12-14T00:00:00.000Z" });
  assert.deepEqual(anthropicAudio.protocols.messages.input_modalities, ["text", "image", "audio"]);

  const codexEntry = codexClientCatalog({
    models: [{ id: "gpt-6.3-astra", public_id: "gpt-6.3-astra", source_id: "github", capability: resolved }],
  })({ data: [] }, { models: [{ slug: "gpt-6.3-astra", input_modalities: ["text", "image", "audio"] }] }).models[0];
  assert.deepEqual(codexEntry.input_modalities, ["text", "image", "audio"]);
});

test("persistent reasoning effort integrates across capabilities, settings, Codex projection, and wire mapping", () => {
  assert.equal(validCapabilities({ reasoning_efforts: ["low", "medium", "high", "persistent"] }), true);
  assert.equal(claudeEffortsExpressible({ reasoning_efforts: ["low", "medium", "high", "persistent"] }), false);
  assert.deepEqual(claudeEffortPrefix({ reasoning_efforts: ["low", "medium", "high", "persistent"] }), []);

  const validated = checkedApi({
    id: "api_test",
    name: "Test API",
    enabled: true,
    base_url: "https://example.test/v1",
    endpoints: { responses: "https://example.test/v1/responses" },
    auth_header: "bearer",
    secret_ref: "a".repeat(32),
    models: [{ id: "gpt-6.3-astra", protocols: ["responses"], reasoning_efforts: ["low", "high", "persistent"] }],
  });
  assert.deepEqual(validated.models[0].reasoning_efforts, ["low", "high", "persistent"]);

  const fromWireCatalog = catalogCapabilities({
    id: "custom-model",
    capabilities: { supports: { reasoning_effort: ["low", "high", "disabled"] } },
  });
  assert.deepEqual(fromWireCatalog.reasoning_efforts, ["low", "high", "persistent"]);

  const entry = codexModelEntry({
    id: "gpt-6.3-astra",
    capability: { values: { reasoning_efforts: ["persistent", "low", "high"] } },
  });
  assert.equal(entry.default_reasoning_level, "low");
  assert.deepEqual(entry.experimental_supported_tools, ["clock"]);
  assert.equal(entry.supported_reasoning_levels[0].description, "Keep working on long-running tasks");

  const capability = { values: { reasoning_efforts: ["low", "high", "persistent"] } };
  const wireDisabled = constrainModelRequest({ model: "m", reasoning: { effort: "disabled" } }, capability, "responses");
  assert.equal(wireDisabled.body.reasoning.effort, "disabled");

  const rewritten = constrainModelRequest({ model: "m", reasoning: { effort: "persistent" } }, capability, "responses");
  assert.equal(rewritten.body.reasoning.effort, "disabled");
  assert.deepEqual(rewritten.applied, ["persistent_effort"]);

  assert.throws(
    () => constrainModelRequest({ model: "m", reasoning: { effort: "disabled" } }, { values: { reasoning_efforts: ["low", "high"] } }, "responses"),
    { code: "ccdx_api_effort_unavailable" },
  );

  // GitHub Copilot clamps unsupported persistent/disabled to highest advertised non-ultra effort
  const provider = createGithubProvider();
  const clampedBody = { model: "gpt-6.3-astra", reasoning: { effort: "disabled" } };
  provider.selectModel(clampedBody, { requestedModel: "gpt-6.3-astra", upstreamModel: "gpt-6.3-astra" }, {
    data: [copilotEntry("gpt-6.3-astra", { efforts: ["low", "medium", "high", "max", "ultra"] })],
  });
  assert.equal(clampedBody.reasoning.effort, "max");

  const keptBody = { model: "gpt-6.3-astra", reasoning: { effort: "persistent" } };
  provider.selectModel(keptBody, { requestedModel: "gpt-6.3-astra", upstreamModel: "gpt-6.3-astra" }, {
    data: [copilotEntry("gpt-6.3-astra", { efforts: ["low", "max", "disabled"] })],
  });
  assert.equal(keptBody.reasoning.effort, "disabled");

  // Diagnostics & observability recognize persistent / disabled
  assert.equal(requestOptionsEvidence({ reasoning: { effort: "persistent" } }).reasoning_effort, "persistent");
  assert.equal(requestOptionsEvidence({ reasoning: { effort: "disabled" } }).reasoning_effort, "disabled");
  const obs = createInitialRequestContext();
  applyRequestObservation(obs, { reasoning_effort_requested: "persistent", reasoning_effort_sent: "disabled" });
  assert.equal(obs.reasoning_effort_requested, "persistent");
  assert.equal(obs.reasoning_effort_sent, "disabled");
});

test("input_audio routes natively on dual-endpoint Copilot models and bridges only when audioSupport is opted in", () => {
  const audioReq = {
    model: "gpt-6.3-astra",
    input: [{
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "Transcribe this" },
        { type: "input_audio", audio_url: "data:audio/x-wav;base64,UklGRg==" },
        { type: "input_audio", audio_url: "data:audio/ogg;codecs=opus;base64,T2dnUw==" },
        { type: "input_audio", input_audio: { data: "data:audio/mpeg;base64,SUQz", format: "mp3" } },
      ],
    }],
  };
  assert.equal(responsesBodyHasInputAudio(audioReq), true);
  assert.equal(responsesBodyHasInputAudio({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }), false);

  // Default responsesToChat MUST continue rejecting input_audio
  assert.throws(() => responsesToChat(audioReq), (error) => error.statusCode === 400 && error.code === "ccdx_responses_chat_incompatible");

  // Opt-in audioSupport converts all valid formats cleanly
  const converted = responsesToChat(audioReq, { audioSupport: true });
  assert.deepEqual(converted.messages[0].content, [
    { type: "text", text: "Transcribe this" },
    { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
    { type: "input_audio", input_audio: { data: "T2dnUw==", format: "ogg" } },
    { type: "input_audio", input_audio: { data: "SUQz", format: "mp3" } },
  ]);

  // Call-less tool output with input_audio normalizes and bridges under audioSupport
  const receipt = { input: [{ type: "function_call_output", name: "record", output: [{ type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" }] }] };
  assert.ok(normalizeCallLessToolOutputs(receipt));
  const receiptChat = responsesToChat({ model: "custom", ...receipt }, { audioSupport: true });
  assert.equal(receiptChat.messages[0].content[1].type, "input_audio");
  assert.deepEqual(receiptChat.messages[0].content[1].input_audio, { data: "UklGRg==", format: "wav" });

  // Invalid / unsupported input_audio shapes still fail cleanly with 400 even with audioSupport: true
  for (const bad of [
    { type: "input_audio", file_id: "file_123" },
    { type: "input_audio", audio_url: "https://example.test/a.wav" },
    { type: "input_audio", audio_url: "data:image/png;base64,AAAA" },
    { type: "input_audio", input_audio: { data: "AAAA" } },
  ]) {
    assert.throws(
      () => responsesToChat({ model: "m", input: [{ type: "message", role: "user", content: [bad] }] }, { audioSupport: true }),
      (error) => error.statusCode === 400 && error.code === "ccdx_responses_chat_incompatible",
    );
  }

  // GitHub provider routes dual-endpoint model with input_audio natively to Responses, and falls back on Chat-only
  const provider = createGithubProvider();
  const dualRoute = provider.route(audioReq, {
    requestedModel: "gpt-6.3-astra",
    upstreamModel: "gpt-6.3-astra",
    forceResponses: false,
    surface: "responses",
    getCachedModelEndpoints: () => ["/chat/completions", "/responses"],
  });
  assert.equal(dualRoute.protocol, "openai-responses");

  const chatOnlyRoute = provider.route(audioReq, {
    requestedModel: "gpt-4o",
    upstreamModel: "gpt-4o",
    forceResponses: false,
    surface: "responses",
    getCachedModelEndpoints: () => ["/chat/completions"],
  });
  assert.equal(chatOnlyRoute.protocol, "openai-chat-completions");
});

test("reasoning-included cache enforces bounded LRU and revocation semantics", () => {
  assert.equal(responseReasoningContext(null), "");
  assert.equal(responseReasoningContext({}), "");
  assert.equal(responseReasoningContext({ reasoning: { effort: "high" } }), "-");
  assert.equal(responseReasoningContext({ reasoning: { context: "all_turns" } }), "all_turns");
  assert.equal(responseReasoningContext({ reasoning: { context: "current_turn" } }), "current_turn");

  const cache = createReasoningIncludedCache({ maxEntries: 2 });
  cache.observe("k1", "all_turns");
  cache.observe("k2", "all_turns");
  assert.equal(cache.has("k1"), true); // refreshes k1 as MRU
  cache.observe("k3", "all_turns"); // evicts k2
  assert.equal(cache.has("k2"), false);
  assert.equal(cache.has("k1"), true);
  assert.equal(cache.has("k3"), true);

  cache.observe("k1", ""); // missing reasoning leaves memory intact
  assert.equal(cache.has("k1"), true);
  cache.observe("k1", "-"); // reasoning without context revokes
  assert.equal(cache.has("k1"), false);
  cache.observe("k3", "current_turn");
  assert.equal(cache.has("k3"), false);

  // Explicit upstream false header must never be overridden by inferred reasoningIncluded
  const explicitFalse = safeUpstreamResponseHeaders(new Headers({ "x-reasoning-included": "false" }), {
    allowReasoningIncluded: true,
    reasoningIncluded: true,
  });
  assert.equal(explicitFalse["X-Reasoning-Included"], undefined);
  const inferred = safeUpstreamResponseHeaders(new Headers(), {
    allowReasoningIncluded: true,
    reasoningIncluded: true,
  });
  assert.equal(inferred["X-Reasoning-Included"], "true");
});

test("custom API Responses relay scopes X-Reasoning-Included inheritance strictly to verified continuations", async (t) => {
  const originalUsage = process.env.CCDX_DISABLE_USAGE;
  process.env.CCDX_DISABLE_USAGE = "1";
  t.after(() => { if (originalUsage === undefined) delete process.env.CCDX_DISABLE_USAGE; else process.env.CCDX_DISABLE_USAGE = originalUsage; });

  const customProvider = {
    id: "api_relay",
    client: { getCachedModelEndpoints: () => ["/v1/responses"] },
    profileId: () => "api:api_relay:profile1",
    selectModel: (_body, selection) => ({ upstreamModel: selection.upstreamModel, forceResponses: false }),
    route: (_body, { upstreamModel, surface }) => ({
      disposition: "relay",
      origin: "ccdx",
      profile: "api:api_relay:profile1",
      protocol: "openai-responses",
      model: upstreamModel,
      surface,
    }),
    applyRequestPolicies() {},
  };

  const commonHandlerOptions = {
    acquireRequest: () => () => {},
    requestBodyTimeoutMs: 5000,
    upstreamTimeoutMs: 5000,
    streamHandshakeTimeoutMs: 5000,
    streamIdleTimeoutMs: 5000,
    keepaliveIntervalMs: 5000,
  };

  const makeHandler = (responsesFn) => createResponsesHandler({
    ...commonHandlerOptions,
    provider: customProvider,
    reasoningIncludedCache: createReasoningIncludedCache(),
    modelRegistry: { models: { data: [{ id: "gpt-6.3-astra", supported_endpoints: ["/v1/responses"] }] } },
    responsesFn,
  });

  const postResponses = async (baseUrl, body, headers = {}) => {
    const resp = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ model: "gpt-6.3-astra", input: "hello", ...body }),
    });
    const text = await resp.text();
    assert.equal(resp.status, 200, text);
    return resp.headers.get("x-reasoning-included");
  };

  // 1) Reviewer repro: independent requests without session_id / previous_response_id NEVER inherit across requests.
  {
    let turn = 0;
    const handler = makeHandler(async (body) => {
      turn += 1;
      if (turn === 1) {
        return sseResponse([
          { type: "response.created", sequence_number: 0, response: { id: "resp_ri_anon_1", object: "response", status: "in_progress", model: body.model, reasoning: { context: "all_turns" }, output: [] } },
          { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_anon_1", object: "response", status: "completed", model: body.model, output: [] } },
        ]);
      }
      if (turn === 2) {
        return sseResponse([
          { type: "response.created", sequence_number: 0, response: { id: "resp_ri_anon_2", object: "response", status: "in_progress", model: body.model, output: [] } },
          { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_anon_2", object: "response", status: "completed", model: body.model, output: [] } },
        ]);
      }
      return new Response(JSON.stringify({ id: "resp_ri_anon_3", object: "response", status: "completed", model: body.model, output: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await withServer(handler, async (baseUrl) => {
      assert.equal(await postResponses(baseUrl, { stream: true }), "true", "Turn 1 current-turn SSE evidence");
      assert.equal(await postResponses(baseUrl, { stream: true }), null, "Unrelated SSE request must NOT inherit");
      assert.equal(await postResponses(baseUrl, { stream: false }), null, "Unrelated JSON request must NOT inherit");
    });
  }

  // 2) Same-session SSE/JSON continuation, delayed response.completed enable, current_turn revocation, and failed turn guard.
  {
    let turn = 0;
    const handler = makeHandler(async (body) => {
      turn += 1;
      if (turn === 1) {
        return sseResponse([
          { type: "response.created", sequence_number: 0, response: { id: "resp_ri_sess_1", object: "response", status: "in_progress", model: body.model, reasoning: { context: "all_turns" }, output: [] } },
          { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_sess_1", object: "response", status: "completed", model: body.model, output: [] } },
        ]);
      }
      if (turn === 2) {
        return sseResponse([
          { type: "response.created", sequence_number: 0, response: { id: "resp_ri_sess_2", object: "response", status: "in_progress", model: body.model, output: [] } },
          { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_sess_2", object: "response", status: "completed", model: body.model, output: [] } },
        ]);
      }
      if (turn === 3) {
        return new Response(JSON.stringify({ id: "resp_ri_sess_3", object: "response", status: "completed", model: body.model, output: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (turn === 4) {
        return sseResponse([
          { type: "response.created", sequence_number: 0, response: { id: "resp_ri_sess_4", object: "response", status: "in_progress", model: body.model, reasoning: { context: "current_turn" }, output: [] } },
          { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_sess_4", object: "response", status: "completed", model: body.model, output: [] } },
        ]);
      }
      if (turn === 5) {
        const chunks = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", sequence_number: 0, response: { id: "resp_ri_sess_5", object: "response", status: "in_progress", model: body.model, output: [] } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", sequence_number: 1, response: { id: "resp_ri_sess_5", object: "response", status: "completed", model: body.model, reasoning: { context: "all_turns" }, output: [] } })}\n\n`,
        ];
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(Buffer.from(chunks[0]));
            await new Promise((resolve) => setTimeout(resolve, 10));
            controller.enqueue(Buffer.from(chunks[1]));
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (turn === 6) {
        return new Response(JSON.stringify({ id: "resp_ri_sess_6", object: "response", status: "completed", model: body.model, output: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id: "resp_ri_sess_7", object: "response", status: "failed", model: body.model, reasoning: { context: "all_turns" }, output: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await withServer(handler, async (baseUrl) => {
      const hdr = { session_id: "sess-continuity-1" };
      assert.equal(await postResponses(baseUrl, { stream: true }, hdr), "true", "Turn 1 SSE response.created all_turns");
      assert.equal(await postResponses(baseUrl, { stream: true }, hdr), "true", "Turn 2 SSE inherited in same session");
      assert.equal(await postResponses(baseUrl, { stream: false }, hdr), "true", "Turn 3 JSON inherited from SSE");
      assert.equal(await postResponses(baseUrl, { stream: true }, hdr), null, "Turn 4 SSE revoked by current_turn");
      assert.equal(await postResponses(baseUrl, { stream: true }, hdr), null, "Turn 5 SSE absent before completed re-enables");
      assert.equal(await postResponses(baseUrl, { stream: false }, hdr), "true", "Turn 6 JSON inherited from Turn 5 completed");
      assert.equal(await postResponses(baseUrl, { stream: false }, hdr), null, "Turn 7 JSON failed never emits header");
    });
  }

  // 3) Verified previous_response_id continuation across SSE/JSON without session_id, including revocation and branch isolation.
  {
    let turn = 0;
    const handler = makeHandler(async (body) => {
      turn += 1;
      if (turn === 1) {
        const chunks = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", sequence_number: 0, response: { id: "resp_ri_chain_1", object: "response", status: "in_progress", model: body.model, output: [] } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", sequence_number: 1, response: { id: "resp_ri_chain_1", object: "response", status: "completed", model: body.model, reasoning: { context: "all_turns" }, output: [] } })}\n\n`,
        ];
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(Buffer.from(chunks[0]));
            await new Promise((resolve) => setTimeout(resolve, 10));
            controller.enqueue(Buffer.from(chunks[1]));
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (turn === 2) {
        return sseResponse([
          { type: "response.created", sequence_number: 0, response: { id: "resp_ri_chain_2", object: "response", status: "in_progress", model: body.model, output: [] } },
          { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_chain_2", object: "response", status: "completed", model: body.model, output: [] } },
        ]);
      }
      if (turn === 3) {
        return new Response(JSON.stringify({ id: "resp_ri_chain_3", object: "response", status: "completed", model: body.model, output: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (turn === 4) {
        return new Response(JSON.stringify({ id: "resp_ri_chain_unlinked", object: "response", status: "completed", model: body.model, output: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (turn === 5) {
        return new Response(JSON.stringify({ id: "resp_ri_chain_4", object: "response", status: "completed", model: body.model, reasoning: { context: "current_turn" }, output: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (turn === 6) {
        return sseResponse([
          { type: "response.created", sequence_number: 0, response: { id: "resp_ri_chain_5", object: "response", status: "in_progress", model: body.model, output: [] } },
          { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_chain_5", object: "response", status: "completed", model: body.model, output: [] } },
        ]);
      }
      return new Response(JSON.stringify({ id: "resp_ri_chain_branch", object: "response", status: "completed", model: body.model, output: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await withServer(handler, async (baseUrl) => {
      assert.equal(await postResponses(baseUrl, { stream: true }), null, "Chain Turn 1 completed enables children");
      assert.equal(await postResponses(baseUrl, { stream: true, previous_response_id: "resp_ri_chain_1" }), "true", "Chain Turn 2 SSE inherits from verified parent");
      assert.equal(await postResponses(baseUrl, { stream: false, previous_response_id: "resp_ri_chain_2" }), "true", "Chain Turn 3 JSON inherits across propagated parent");
      assert.equal(await postResponses(baseUrl, { stream: false }), null, "Unlinked request on same account+model does not inherit");
      assert.equal(await postResponses(baseUrl, { stream: false, previous_response_id: "resp_ri_chain_3" }), null, "Chain Turn 4 current_turn revokes child");
      assert.equal(await postResponses(baseUrl, { stream: true, previous_response_id: "resp_ri_chain_4" }), null, "Chain Turn 5 stays revoked after current_turn");
      assert.equal(await postResponses(baseUrl, { stream: false, previous_response_id: "resp_ri_chain_2" }), "true", "Sibling branch from resp_ri_chain_2 remains intact");
    });
  }

  // 4) Two independent sessions interleaved on the same account and model stay strictly isolated.
  {
    const script = [
      (body) => sseResponse([
        { type: "response.created", sequence_number: 0, response: { id: "resp_ri_a1", object: "response", status: "in_progress", model: body.model, reasoning: { context: "all_turns" }, output: [] } },
        { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_a1", object: "response", status: "completed", model: body.model, output: [] } },
      ]),
      (body) => sseResponse([
        { type: "response.created", sequence_number: 0, response: { id: "resp_ri_b1", object: "response", status: "in_progress", model: body.model, output: [] } },
        { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_b1", object: "response", status: "completed", model: body.model, output: [] } },
      ]),
      (body) => new Response(JSON.stringify({ id: "resp_ri_a2", object: "response", status: "completed", model: body.model, output: [] }), { status: 200, headers: { "content-type": "application/json" } }),
      (body) => new Response(JSON.stringify({ id: "resp_ri_b2", object: "response", status: "completed", model: body.model, output: [] }), { status: 200, headers: { "content-type": "application/json" } }),
      (body) => new Response(JSON.stringify({ id: "resp_ri_b3", object: "response", status: "completed", model: body.model, reasoning: { context: "all_turns" }, output: [] }), { status: 200, headers: { "content-type": "application/json" } }),
      (body) => sseResponse([
        { type: "response.created", sequence_number: 0, response: { id: "resp_ri_a3", object: "response", status: "in_progress", model: body.model, reasoning: { context: "current_turn" }, output: [] } },
        { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_a3", object: "response", status: "completed", model: body.model, output: [] } },
      ]),
      (body) => sseResponse([
        { type: "response.created", sequence_number: 0, response: { id: "resp_ri_b4", object: "response", status: "in_progress", model: body.model, output: [] } },
        { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_b4", object: "response", status: "completed", model: body.model, output: [] } },
      ]),
      (body) => new Response(JSON.stringify({ id: "resp_ri_a4", object: "response", status: "completed", model: body.model, output: [] }), { status: 200, headers: { "content-type": "application/json" } }),
    ];
    let index = 0;
    const handler = makeHandler(async (body) => script[index++](body));
    await withServer(handler, async (baseUrl) => {
      const sessA = { session_id: "sess-interleave-A" };
      const sessB = { session_id: "sess-interleave-B" };
      assert.equal(await postResponses(baseUrl, { stream: true }, sessA), "true", "Session A Turn 1 all_turns");
      assert.equal(await postResponses(baseUrl, { stream: true }, sessB), null, "Session B Turn 1 must not inherit from A");
      assert.equal(await postResponses(baseUrl, { stream: false }, sessA), "true", "Session A Turn 2 inherits");
      assert.equal(await postResponses(baseUrl, { stream: false }, sessB), null, "Session B Turn 2 remains isolated");
      assert.equal(await postResponses(baseUrl, { stream: false }, sessB), "true", "Session B Turn 3 declares all_turns");
      assert.equal(await postResponses(baseUrl, { stream: true }, sessA), null, "Session A Turn 3 current_turn revokes A");
      assert.equal(await postResponses(baseUrl, { stream: true }, sessB), "true", "Session B Turn 4 unaffected by A revocation");
      assert.equal(await postResponses(baseUrl, { stream: false }, sessA), null, "Session A Turn 4 stays revoked");
    });
  }

  // 5) Explicit upstream X-Reasoning-Included headers take precedence and explicit false revokes inheritance.
  {
    const script = [
      // Turn 1: explicit header "true" without body reasoning -> passes through on Turn 1 without fabricating cache
      (body) => new Response(JSON.stringify({ id: "resp_ri_hdr_1", object: "response", status: "completed", model: body.model, output: [] }), {
        status: 200,
        headers: { "content-type": "application/json", "x-reasoning-included": "true" },
      }),
      // Turn 2: upstream intentionally omits header and body reasoning -> must stay null
      (body) => new Response(JSON.stringify({ id: "resp_ri_hdr_2", object: "response", status: "completed", model: body.model, output: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      // Turn 3: body declares all_turns -> enables inheritance
      (body) => new Response(JSON.stringify({ id: "resp_ri_hdr_3", object: "response", status: "completed", model: body.model, reasoning: { context: "all_turns" }, output: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      // Turn 4: explicit header "false" overrides & revokes cached inheritance
      (body) => sseResponse([
        { type: "response.created", sequence_number: 0, response: { id: "resp_ri_hdr_4", object: "response", status: "in_progress", model: body.model, output: [] } },
        { type: "response.completed", sequence_number: 1, response: { id: "resp_ri_hdr_4", object: "response", status: "completed", model: body.model, output: [] } },
      ], { "x-reasoning-included": "false" }),
      // Turn 5: omits header & reasoning -> stays null because Turn 4 revoked
      (body) => new Response(JSON.stringify({ id: "resp_ri_hdr_5", object: "response", status: "completed", model: body.model, output: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      // Turn 6: explicit header "true" wins even when body says current_turn, while body revokes future turns
      (body) => new Response(JSON.stringify({ id: "resp_ri_hdr_6", object: "response", status: "completed", model: body.model, reasoning: { context: "current_turn" }, output: [] }), {
        status: 200,
        headers: { "content-type": "application/json", "x-reasoning-included": "true" },
      }),
      // Turn 7: omits header & reasoning -> null because Turn 6 body declared current_turn
      (body) => new Response(JSON.stringify({ id: "resp_ri_hdr_7", object: "response", status: "completed", model: body.model, output: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ];
    let index = 0;
    const handler = makeHandler(async (body) => script[index++](body));
    await withServer(handler, async (baseUrl) => {
      const hdr = { session_id: "sess-explicit-headers" };
      assert.equal(await postResponses(baseUrl, { stream: false }, hdr), "true", "Explicit upstream true header passes through");
      assert.equal(await postResponses(baseUrl, { stream: false }, hdr), null, "Explicit header alone does not synthesize future turns");
      assert.equal(await postResponses(baseUrl, { stream: false }, hdr), "true", "Body all_turns enables session inheritance");
      assert.equal(await postResponses(baseUrl, { stream: true }, hdr), null, "Explicit upstream false header suppresses and revokes");
      assert.equal(await postResponses(baseUrl, { stream: false }, hdr), null, "Revocation from explicit false persists");
      assert.equal(await postResponses(baseUrl, { stream: false }, hdr), "true", "Explicit upstream true wins on current turn");
      assert.equal(await postResponses(baseUrl, { stream: false }, hdr), null, "Body current_turn keeps next turn uninherited");
    });
  }

  // 6) GitHub Copilot Responses relay passes through explicit header and NEVER synthesizes from body reasoning.context.
  {
    let turn = 0;
    const githubHandler = createResponsesHandler({
      ...commonHandlerOptions,
      provider: createGithubProvider(),
      modelRegistry: { models: { data: [copilotEntry("gpt-6.3-astra")] } },
      getCachedModelEndpointsFn: () => ["/responses"],
      responsesFn: async (body) => {
        turn += 1;
        return new Response(JSON.stringify({
          id: `resp_ri_gh_${turn}`, object: "response", status: "completed", model: body.model, reasoning: { context: "all_turns" }, output: [],
        }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            ...(turn === 2 ? { "x-reasoning-included": "true" } : {}),
          },
        });
      },
    });
    await withServer(githubHandler, async (baseUrl) => {
      assert.equal(await postResponses(baseUrl, { stream: false }, { session_id: "sess-gh" }), null);
      assert.equal(await postResponses(baseUrl, { stream: false }, { session_id: "sess-gh" }), "true");
    });
  }
});

test("HTTP Responses bridges input_audio only for custom Chat models declaring audio modality", async (t) => {
  const originalUsage = process.env.CCDX_DISABLE_USAGE;
  process.env.CCDX_DISABLE_USAGE = "1";
  t.after(() => { if (originalUsage === undefined) delete process.env.CCDX_DISABLE_USAGE; else process.env.CCDX_DISABLE_USAGE = originalUsage; });
  let capturedChatBody = null;
  const customChatProvider = {
    id: "api_audio_chat",
    client: { getCachedModelEndpoints: () => ["/v1/chat/completions"] },
    profileId: () => "api:api_audio_chat:p1",
    selectModel: (_body, selection) => ({ upstreamModel: selection.upstreamModel, forceResponses: false }),
    route: (_body, { upstreamModel, surface }) => ({
      disposition: "relay",
      origin: "ccdx",
      profile: "api:api_audio_chat:p1",
      protocol: "openai-chat-completions",
      model: upstreamModel,
      surface,
    }),
    applyRequestPolicies() {},
  };

  const handler = createResponsesHandler({
    acquireRequest: () => () => {},
    requestBodyTimeoutMs: 5000,
    upstreamTimeoutMs: 5000,
    streamHandshakeTimeoutMs: 5000,
    streamIdleTimeoutMs: 5000,
    keepaliveIntervalMs: 5000,
    provider: customChatProvider,
    modelRegistry: {
      models: {
        data: [{
          id: "audio-chat-model",
          supported_endpoints: ["/v1/chat/completions"],
          protocol_capabilities: { chat: { values: { input_modalities: ["text", "audio"] } } },
        }],
      },
    },
    chatCompletionsFn: async (body) => {
      capturedChatBody = body;
      return new Response(JSON.stringify({
        id: "chatcmpl_1",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  await withServer(handler, async (baseUrl) => {
    const resp = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "audio-chat-model",
        stream: false,
        input: [{
          type: "message",
          role: "user",
          content: [{ type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" }],
        }],
      }),
    });
    assert.equal(resp.status, 200);
    assert.deepEqual(capturedChatBody.messages[0].content, [
      { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
    ]);
  });
});

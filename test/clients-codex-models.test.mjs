import test from "node:test";
import assert from "node:assert/strict";
import { codexClientCatalog, codexSourceCatalog } from "../src/clients/codex-models.mjs";
import { resolveModelCapabilities } from "../src/model-capabilities.mjs";

const model = { id: "gpt-fixture", public_id: "gpt-fixture", source_id: "github", source_name: "GitHub",
  capability: { values: { input_modalities: ["text"], reasoning_efforts: ["low", "high"] } } };
const fast = { id: "gpt-fixture-fast", vendor: "openai", model_picker_enabled: true,
  policy: { state: "enabled" }, supported_endpoints: ["/responses"] };
const nativeCatalog = { models: [{ slug: "gpt-fixture", input_modalities: ["text", "image"], additional_speed_tiers: ["fast"],
  service_tiers: [{ id: "priority" }], default_service_tier: "priority" }] };

test("managed Codex catalog reflects the full GitHub source and explicit input modalities", () => {
  const registry = { data: [] }, project = codexClientCatalog({ models: [model] }, () => registry);
  let result = project({ data: [model] }, nativeCatalog).models[0];
  assert.deepEqual(result.input_modalities, ["text"]);assert.deepEqual(result.additional_speed_tiers, []);
  assert.deepEqual(result.service_tiers, []);assert.equal(result.default_service_tier, undefined);
  registry.data.push(fast);
  result = project({ data: [model] }, nativeCatalog).models[0];
  assert.deepEqual(result.additional_speed_tiers, ["fast"]);assert.deepEqual(result.service_tiers, [{ id: "priority" }]);
  assert.equal(result.default_service_tier, "priority");
  for (const patch of [{ policy: { state: "disabled" } }, { model_picker_enabled: false }, { supported_endpoints: ["/responses", "/chat/completions"] }]) {
    registry.data[0] = { ...fast, ...patch };result = project({ data: [model] }, nativeCatalog).models[0];
    assert.deepEqual(result.additional_speed_tiers, []);assert.deepEqual(result.service_tiers, []);
  }
});

test("unknown modalities retain the existing native template while explicit vision remains available", () => {
  const project = values => codexClientCatalog({ models: [{ ...model, capability: { values } }] })(
    { data: [model] }, nativeCatalog).models[0];
  assert.deepEqual(project({}).input_modalities, ["text", "image"]);
  assert.deepEqual(project({ input_modalities: ["text", "image"] }).input_modalities, ["text", "image"]);
  assert.deepEqual(project({ input_modalities: ["text"] }).input_modalities, ["text"]);
});

test("Copilot image capability keeps explicit false separate from unknown template fallback", () => {
  for (const [vision,expected] of [[true,["text","image"]],[false,["text"]],[undefined,["text","image"]],["false",["text","image"]]]) {
    const capability=resolveModelCapabilities({capabilities:{supports:{vision}}},{builtin:true});
    const result=codexClientCatalog({models:[{...model,capability}]} )({},nativeCatalog).models[0];
    assert.deepEqual(result.input_modalities,expected);
  }
});

test("only GitHub Carbon uses Responses Lite for the native standalone web tool", () => {
  const carbon = { ...model, id: "gemini-4-carbon", public_id: "gemini-4-carbon" };
  const apiCarbon = { ...carbon, source_id: "api_other", public_id: "api_other/carbon" };
  const result = codexClientCatalog({ models: [carbon, model, apiCarbon] })({ data: [] },
    { models: [{ slug: "gemini-4-carbon", use_responses_lite: false }, { slug: "gpt-fixture", use_responses_lite: false }] });
  assert.equal(result.models[0].use_responses_lite, true);
  assert.equal(result.models[1].use_responses_lite, false);
  assert.equal(result.models[2].use_responses_lite, undefined);
  assert.equal(codexSourceCatalog({ id: "github", models: () => [carbon] })({}).models[0].use_responses_lite, true);
  assert.equal(codexSourceCatalog({ id: "api_other", models: () => [carbon] })({}).models[0].use_responses_lite, undefined);
});

test("Codex model catalog advertises prompt input token limits and clamps template auto-compact budgets", () => {
  const copilotCapability = (maxContext, maxPrompt) => resolveModelCapabilities({
    capabilities: { limits: { max_context_window_tokens: maxContext, ...(maxPrompt === undefined ? {} : { max_prompt_tokens: maxPrompt }), max_output_tokens: 128000 } },
  }, { builtin: true });
  const luna = { ...model, id: "gpt-6-luna", public_id: "gpt-6-luna", capability: copilotCapability(1_000_000, 872_000) };
  const sol61 = { ...model, id: "gpt-6.1-sol", public_id: "gpt-6.1-sol", capability: copilotCapability(1_050_000, 922_000) };
  const sol62 = { ...model, id: "gpt-6.2-sol", public_id: "gpt-6.2-sol", capability: copilotCapability(1_050_000, 1_050_000) };
  const inputOnly = { ...model, id: "api-input-only", public_id: "api-input-only", source_id: "api_one", capability: { values: { max_input_tokens: 128_000 } } };
  const contextOnly = { ...model, id: "api-context-only", public_id: "api-context-only", source_id: "api_one", capability: { values: { context_window: 200_000 } } };
  const fallback = { ...model, id: "gpt-template-only", public_id: "gpt-template-only", capability: { values: {} } };
  const catalog = {
    models: [
      { slug: "gpt-6-luna", context_window: 272_000, max_context_window: 872_000, auto_compact_token_limit: 900_000 },
      { slug: "gpt-6.1-sol", context_window: 500_000, max_context_window: 872_000, auto_compact_token_limit: 200_000 },
      { slug: "gpt-6.2-sol", context_window: 500_000, max_context_window: 872_000 },
      { slug: "gpt-template-only", context_window: 272_000, max_context_window: 500_000 },
    ],
  };
  const result = codexClientCatalog({ models: [luna, sol61, sol62, inputOnly, contextOnly, fallback] })({ data: [] }, catalog).models;
  const bySlug = Object.fromEntries(result.map(entry => [entry.slug, entry]));

  assert.equal(bySlug["gpt-6-luna"].context_window, 872_000);
  assert.equal(bySlug["gpt-6-luna"].max_context_window, 872_000);
  assert.equal(bySlug["gpt-6-luna"].auto_compact_token_limit, 784_800);

  assert.equal(bySlug["gpt-6.1-sol"].context_window, 922_000);
  assert.equal(bySlug["gpt-6.1-sol"].max_context_window, 922_000);
  assert.equal(bySlug["gpt-6.1-sol"].auto_compact_token_limit, 200_000);

  assert.equal(bySlug["gpt-6.2-sol"].context_window, 1_050_000);
  assert.equal(bySlug["gpt-6.2-sol"].max_context_window, 1_050_000);
  assert.equal(Object.hasOwn(bySlug["gpt-6.2-sol"], "auto_compact_token_limit"), false);

  assert.equal(bySlug["api-input-only"].context_window, 128_000);
  assert.equal(bySlug["api-input-only"].max_context_window, 128_000);

  assert.equal(bySlug["api-context-only"].context_window, 200_000);
  assert.equal(bySlug["api-context-only"].max_context_window, 200_000);

  assert.equal(bySlug["gpt-template-only"].context_window, 272_000);
  assert.equal(bySlug["gpt-template-only"].max_context_window, 500_000);

  const sourceProjected = codexSourceCatalog({ id: "api_one", models: () => [luna] })({}).models[0];
  assert.equal(sourceProjected.context_window, 872_000);
  assert.equal(sourceProjected.max_context_window, 872_000);
});

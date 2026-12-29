import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CODEX_APP_BINARY_PATHS,
  buildCodexModelResponse,
  CODEX_GPT6_MODEL,
  createCodexModelCatalog,
  isEligibleCopilotGpt6,
} from "../src/codex-model-catalog.mjs";

const bundledGpt6 = {
  slug: CODEX_GPT6_MODEL,
  display_name: "GPT-6-Astra",
  visibility: "hide",
  additional_speed_tiers: ["fast"],
  service_tiers: [{ id: "priority", name: "Fast" }],
  default_service_tier: null,
  supported_reasoning_levels: [
    { effort: "low", description: "Light reasoning" },
    { effort: "ultra", description: "Delegated reasoning" },
  ],
  unknown_capability: { future: true },
};

const bundledCatalog = {
  models: [
    { slug: "gpt-5.6-sol", visibility: "list", metadata: { keep: true } },
    bundledGpt6,
  ],
};
const bundledGpt6WithoutDefaultTier = { ...bundledGpt6 };
delete bundledGpt6WithoutDefaultTier.default_service_tier;

function copilotGpt6(overrides = {}) {
  return {
    id: CODEX_GPT6_MODEL,
    vendor: "OpenAI",
    policy: { state: "enabled" },
    model_picker_enabled: true,
    supported_endpoints: ["/responses"],
    ...overrides,
  };
}

function copilotModel(id, efforts = ["low", "medium", "high", "xhigh", "max"]) {
  return copilotGpt6({
    id,
    capabilities: { supports: { reasoning_effort: efforts } },
  });
}

test("Codex catalog loader uses safe argv and caches by binary stat", async () => {
  let binaryMtime = 10;
  let versionExecutions = 0;
  let catalogExecutions = 0;
  const calls = [];
  const loader = createCodexModelCatalog({
    binaryPath: "/Applications/ChatGPT.app/Contents/Resources/codex",
    statFn: async () => ({
      dev: 1,
      ino: 2,
      size: 3,
      mtimeMs: binaryMtime,
      ctimeMs: 5,
      isFile: () => true,
    }),
    execFileFn: (file, args, options, callback) => {
      calls.push({ file, args, options });
      if (args[0] === "--version") {
        versionExecutions += 1;
        callback(null, "codex-cli 0.153.1-alpha.5\n", "");
      } else {
        catalogExecutions += 1;
        callback(null, JSON.stringify(bundledCatalog), "");
      }
    },
    timeoutMs: 1_234,
    maxBuffer: 98_765,
  });

  assert.deepEqual(await loader.load({ clientVersion: "0.153.1" }), bundledCatalog);
  assert.deepEqual(await loader.load({ clientVersion: "0.153.1" }), bundledCatalog);
  assert.equal(versionExecutions, 1);
  assert.equal(catalogExecutions, 1);
  assert.deepEqual(calls[0], {
    file: "/Applications/ChatGPT.app/Contents/Resources/codex",
    args: ["--version"],
    options: {
      encoding: "utf8",
      maxBuffer: 98_765,
      timeout: 1_234,
      windowsHide: true,
    },
  });
  assert.deepEqual(calls[1].args, ["debug", "models", "--bundled"]);

  assert.equal(await loader.load({ clientVersion: "arbitrary-query" }), null);
  assert.equal(versionExecutions, 1);
  assert.equal(catalogExecutions, 1);
  binaryMtime += 1;
  assert.deepEqual(await loader.load({ clientVersion: "0.153.1" }), bundledCatalog);
  assert.equal(versionExecutions, 2);
  assert.equal(catalogExecutions, 2);
});

test("an alpha Codex binary matches the whole semver sent by the App", async () => {
  let executions = 0;
  const loader = createCodexModelCatalog({
    binaryPath: "/trusted/codex",
    statFn: async () => ({ size: 1, mtimeMs: 1, isFile: () => true }),
    execFileFn: (_file, args, _options, done) => {
      executions += 1;
      if (args[0] === "--version") done(null, "codex-cli 0.154.0-alpha.5\n", "");
      else done(null, JSON.stringify(bundledCatalog), "");
    },
  });

  assert.deepEqual(await loader.load({ clientVersion: "0.154.0" }), bundledCatalog);
  assert.equal(executions, 2);
  assert.equal(await loader.load({ clientVersion: "0.154" }), null);
  assert.equal(await loader.load({ clientVersion: "0.154.0-alpha.01" }), null);
  assert.equal(executions, 2);
});

test("an explicitly identified old alpha keeps its verified catalog after the installed binary changes", async () => {
  let version = "0.158.0-alpha.2.1", mtime = 1;
  const old = { models: [{ slug: "old-catalog" }] }, current = { models: [{ slug: "new-catalog" }] };
  const loader = createCodexModelCatalog({ binaryPath: "/trusted/codex",
    statFn: async () => ({ size: 1, mtimeMs: mtime, isFile: () => true }),
    execFileFn: (_file, args, _options, done) => done(null, args[0] === "--version" ? `codex-cli ${version}\n` : JSON.stringify(mtime === 1 ? old : current), "") });
  assert.deepEqual(await loader.load({ clientVersion: "0.158.0-alpha.2.1" }), old);
  version = "0.158.0-alpha.3.0";mtime = 2;
  assert.deepEqual(await loader.load({ clientVersion: "0.158.0-alpha.2.1" }), old);
  assert.equal(loader.snapshot().last_request.source, "cached_bundled");
  assert.deepEqual(await loader.load({ clientVersion: "0.158.0-alpha.3.0" }), current);
  assert.deepEqual(await loader.load({ clientVersion: "0.158.0" }), current);
  assert.equal(loader.snapshot().last_request.match_precision, "core_only");
});

test("an unseen alpha is not matched solely by its shared base version", async () => {
  const loader = createCodexModelCatalog({ binaryPath: "/trusted/codex", statFn: async () => ({ size: 1, mtimeMs: 1, isFile: () => true }),
    execFileFn: (_file, args, _options, done) => done(null, args[0] === "--version" ? "codex-cli 0.158.0-alpha.3.0\n" : JSON.stringify(bundledCatalog), "") });
  assert.equal(await loader.load({ clientVersion: "0.158.0-alpha.2.1" }), null);
});

test("an App replaced during catalog extraction is never retained as a verified old version", async () => {
  let version = "0.158.0-alpha.2.1", mtime = 1;
  const loader = createCodexModelCatalog({ binaryPath: "/trusted/codex", statFn: async () => ({ size: 1, mtimeMs: mtime, isFile: () => true }),
    execFileFn: (_file, args, _options, done) => {
      if (args[0] === "--version") return done(null, `codex-cli ${version}\n`, "");
      version = "0.158.0-alpha.3.0";mtime = 2;done(null, JSON.stringify(bundledCatalog), "");
    } });
  assert.deepEqual(await loader.load({ clientVersion: "0.158.0-alpha.2.1" }), bundledCatalog);
  assert.equal(await loader.load({ clientVersion: "0.158.0-alpha.2.1" }), null);
});

test("different binaries with the same exact version are not retained as an unambiguous old catalog", async () => {
  let version = "0.158.0-alpha.2.1", mtime = 1;
  const loader = createCodexModelCatalog({ binaryPath: "/trusted/codex", statFn: async () => ({ size: 1, mtimeMs: mtime, isFile: () => true }),
    execFileFn: (_file, args, _options, done) => done(null, args[0] === "--version" ? `codex-cli ${version}\n` : JSON.stringify(bundledCatalog), "") });
  assert.deepEqual(await loader.load({ clientVersion: version }), bundledCatalog);
  mtime = 2;assert.deepEqual(await loader.load({ clientVersion: version }), bundledCatalog);
  version = "0.158.0-alpha.3.0";mtime = 3;
  assert.equal(await loader.load({ clientVersion: "0.158.0-alpha.2.1" }), null);
});

test("Codex catalog loader selects the first installed trusted app binary", async () => {
  const checked = [];
  let executedPath;
  const loader = createCodexModelCatalog({
    statFn: async (binaryPath) => {
      checked.push(binaryPath);
      if (binaryPath === CODEX_APP_BINARY_PATHS[0]) {
        const error = new Error("missing");
        error.code = "ENOENT";
        throw error;
      }
      return { size: 1, mtimeMs: 2, isFile: () => true };
    },
    execFileFn: (binaryPath, _args, _options, done) => {
      executedPath = binaryPath;
      done(null, JSON.stringify(bundledCatalog), "");
    },
  });

  assert.deepEqual(await loader.load(), bundledCatalog);
  assert.deepEqual(checked, CODEX_APP_BINARY_PATHS);
  assert.equal(executedPath, CODEX_APP_BINARY_PATHS[1]);
});

test("Codex catalog loader finds the bundled CLI in the current ChatGPT App layout", async () => {
  const binaryPath = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
  const calls = [];
  const loader = createCodexModelCatalog({
    statFn: async (candidate) => {
      if (candidate !== binaryPath) throw new Error("missing");
      return { size: 1, mtimeMs: 1, isFile: () => true };
    },
    execFileFn: (candidate, args, _options, done) => {
      calls.push({ candidate, args });
      done(null, args[0] === "--version"
        ? "codex-cli 0.158.0-alpha.2.1\n"
        : JSON.stringify(bundledCatalog), "");
    },
  });

  assert.deepEqual(await loader.load({ clientVersion: "0.158.0-alpha.2.1" }), bundledCatalog);
  assert.deepEqual(calls, [
    { candidate: binaryPath, args: ["--version"] },
    { candidate: binaryPath, args: ["debug", "models", "--bundled"] },
  ]);
});

test("Codex catalog loader selects the installed binary matching clientVersion", async () => {
  const versionByPath = new Map([
    [CODEX_APP_BINARY_PATHS[0], "0.152.0"],
    [CODEX_APP_BINARY_PATHS[1], "0.153.1"],
  ]);
  const calls = [];
  const loader = createCodexModelCatalog({
    statFn: async (binaryPath) => {
      if (!versionByPath.has(binaryPath)) throw new Error("missing");
      return { size: binaryPath.length, mtimeMs: 1, isFile: () => true };
    },
    execFileFn: (binaryPath, args, _options, done) => {
      calls.push({ binaryPath, args });
      if (args[0] === "--version") {
        done(null, `codex-cli ${versionByPath.get(binaryPath)}\n`, "");
      } else {
        done(null, JSON.stringify(bundledCatalog), "");
      }
    },
  });

  assert.deepEqual(await loader.load({ clientVersion: "0.153.1" }), bundledCatalog);
  assert.deepEqual(calls, [
    { binaryPath: CODEX_APP_BINARY_PATHS[0], args: ["--version"] },
    { binaryPath: CODEX_APP_BINARY_PATHS[1], args: ["--version"] },
    { binaryPath: CODEX_APP_BINARY_PATHS[1], args: ["debug", "models", "--bundled"] },
  ]);
  assert.equal(await loader.load({ clientVersion: "0.154.0" }), null);
  assert.equal(calls.length, 3);
});

test("different concurrent clientVersion queries share one bundled catalog read", async () => {
  let versionCallback;
  let catalogCallback;
  let versionExecutions = 0;
  let catalogExecutions = 0;
  const loader = createCodexModelCatalog({
    binaryPath: "/trusted/codex",
    statFn: async () => ({ size: 1, mtimeMs: 1, isFile: () => true }),
    execFileFn: (_file, args, _options, done) => {
      if (args[0] === "--version") {
        versionExecutions += 1;
        versionCallback = done;
      } else {
        catalogExecutions += 1;
        catalogCallback = done;
      }
    },
  });
  const withoutVersion = loader.load();
  const withVersion = loader.load({ clientVersion: "0.153.1" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(versionExecutions, 1);
  assert.equal(catalogExecutions, 1);
  versionCallback(null, "codex-cli 0.153.1\n", "");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(catalogExecutions, 1);
  catalogCallback(null, JSON.stringify(bundledCatalog), "");
  assert.deepEqual(await Promise.all([withoutVersion, withVersion]), [bundledCatalog, bundledCatalog]);
});

test("catalog failures use a finite backoff and stat changes retry immediately", async () => {
  let time = 1_000;
  let binaryMtime = 1;
  let executions = 0;
  const loader = createCodexModelCatalog({
    binaryPath: "/trusted/codex",
    statFn: async () => ({ size: 1, mtimeMs: binaryMtime, isFile: () => true }),
    execFileFn: (_file, _args, _options, done) => {
      executions += 1;
      done(null, '{"models":[{}]}', "");
    },
    now: () => time,
  });

  assert.equal(await loader.load(), null);
  assert.equal(await loader.load(), null);
  assert.equal(executions, 1);
  binaryMtime += 1;
  assert.equal(await loader.load(), null);
  assert.equal(executions, 2);
  time += 5_001;
  assert.equal(await loader.load(), null);
  assert.equal(executions, 3);
});

test("version probe failures use a finite backoff and stat changes retry immediately", async () => {
  let time = 1_000;
  let binaryMtime = 1;
  let executions = 0;
  const loader = createCodexModelCatalog({
    binaryPath: "/trusted/codex",
    statFn: async () => ({ size: 1, mtimeMs: binaryMtime, isFile: () => true }),
    execFileFn: (_file, args, _options, done) => {
      executions += 1;
      assert.deepEqual(args, ["--version"]);
      done(new Error("probe failed"), "", "");
    },
    now: () => time,
  });

  assert.equal(await loader.load({ clientVersion: "0.153.1" }), null);
  assert.equal(await loader.load({ clientVersion: "0.153.1" }), null);
  assert.equal(executions, 1);
  binaryMtime += 1;
  assert.equal(await loader.load({ clientVersion: "0.153.1" }), null);
  assert.equal(executions, 2);
  time += 5_001;
  assert.equal(await loader.load({ clientVersion: "0.153.1" }), null);
  assert.equal(executions, 3);
});

test("Codex catalog loader rejects relative binary paths", async () => {
  const relative = createCodexModelCatalog({ binaryPath: "codex" });
  assert.equal(await relative.load(), null);
});

test("dual model response exposes eligible GPT-6 and preserves available native models and Copilot data", () => {
  const copilotModels = {
    object: "list",
    data: [copilotGpt6(), { id: "gpt-5.6-sol", supported_endpoints: ["/responses"] }],
    upstream_extension: { keep: true },
  };
  const originalCatalog = structuredClone(bundledCatalog);
  const originalCopilot = structuredClone(copilotModels);
  const response = buildCodexModelResponse({ copilotModels, codexCatalog: bundledCatalog });

  assert.deepEqual(copilotModels, originalCopilot);
  assert.deepEqual(bundledCatalog, originalCatalog);
  assert.deepEqual(response.data, copilotModels.data);
  assert.equal(response.object, "list");
  assert.deepEqual(response.upstream_extension, { keep: true });
  assert.deepEqual(response.models[0], bundledCatalog.models[0]);
  assert.deepEqual(response.models[1], {
    ...bundledGpt6WithoutDefaultTier,
    visibility: "list",
    additional_speed_tiers: [],
    service_tiers: [],
  });
  assert.equal(Object.hasOwn(response.models[1], "default_service_tier"), false);
  assert.deepEqual(response.models[1].supported_reasoning_levels, bundledGpt6.supported_reasoning_levels);
  assert.equal(response.models[1].supported_reasoning_levels.at(-1).effort, "ultra");
  assert.deepEqual(response.models[1].unknown_capability, { future: true });
});

test("native picker visibility follows catalog availability for Terra and other bundled models", () => {
  const slugs = ["gpt-5.6-terra", "gpt-6.1-terra", "gpt-restricted", "gpt-hidden", "gpt-unroutable"];
  const codexCatalog = { models: slugs.map(slug => ({ slug, visibility: "list", metadata: { keep: true } })) };
  const copilotModels = { data: [
    copilotModel("gpt-6.1-terra"),
    copilotGpt6({ id: "gpt-restricted", policy: { state: "disabled" } }),
    copilotGpt6({ id: "gpt-hidden", model_picker_enabled: false }),
    copilotGpt6({ id: "gpt-unroutable", supported_endpoints: ["/embeddings"] }),
  ] };
  const response = buildCodexModelResponse({ copilotModels, codexCatalog });
  assert.deepEqual(response.models.filter(model => model.visibility === "list").map(model => model.slug), ["gpt-6.1-terra"]);
  assert.deepEqual(response.models[0], { ...codexCatalog.models[0], visibility: "hide" });
  assert.deepEqual(response.data, copilotModels.data);
  assert.ok(codexCatalog.models.every(model => model.visibility === "list"));
});

test("dual model response advertises GPT-6 Fast only with an exact eligible fast model", () => {
  const response = buildCodexModelResponse({
    copilotModels: { data: [copilotGpt6({ additional_speed_tiers: ["fast"] })] },
    codexCatalog: bundledCatalog,
  });
  assert.equal(response.object, "list");
  assert.deepEqual(response.models[1], {
    ...bundledGpt6WithoutDefaultTier,
    visibility: "list",
    additional_speed_tiers: [],
    service_tiers: [],
  });
  assert.equal(Object.hasOwn(response.models[1], "default_service_tier"), false);

  const fastVariant = buildCodexModelResponse({
    copilotModels: { data: [
      copilotGpt6(),
      copilotGpt6({ id: `${CODEX_GPT6_MODEL}-fast` }),
    ] },
    codexCatalog: bundledCatalog,
  });
  assert.deepEqual(fastVariant.models[1].additional_speed_tiers, ["fast"]);
  assert.deepEqual(fastVariant.models[1].service_tiers, bundledGpt6.service_tiers);
  assert.equal(fastVariant.models[1].default_service_tier, null);
});

test("missing client entries use the installed GPT-6 schema only for exact eligible Copilot models", () => {
  const response = buildCodexModelResponse({
    copilotModels: { data: [copilotGpt6(), copilotModel("gpt-6-sol"), copilotModel("gpt-6-luna")] },
    codexCatalog: bundledCatalog,
  });
  assert.deepEqual(response.models.map(({ slug }) => slug), [
    "gpt-5.6-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna",
  ]);
  const sol = response.models.find(({ slug }) => slug === "gpt-6-sol");
  const luna = response.models.find(({ slug }) => slug === "gpt-6-luna");
  assert.equal(sol.display_name, "GPT-6-Sol");
  assert.equal(sol.default_reasoning_level, "medium");
  assert.deepEqual(sol.supported_reasoning_levels.map(({ effort }) => effort), ["low"]);
  assert.equal(sol.unknown_capability.future, true);
  assert.equal(sol.model_messages, undefined, "fixture Astra has no messages and fallback must not invent them");
  assert.deepEqual(sol.additional_speed_tiers, []);
  assert.equal(luna.node_repl_auto_review_required, false);
  assert.deepEqual(luna.additional_speed_tiers, []);

  const ineligible = buildCodexModelResponse({
    copilotModels: { data: [
      copilotGpt6(),
      copilotModel("gpt-6-sol", []),
      copilotGpt6({ id: "gpt-6-luna", vendor: "Microsoft" }),
    ] },
    codexCatalog: bundledCatalog,
  });
  assert.equal(ineligible.models.some(({ slug }) => slug === "gpt-6-sol"), true);
  assert.equal(ineligible.models.some(({ slug }) => slug === "gpt-6-luna"), false);
});

test("client-provided GPT-6 Sol and Luna entries win over compatibility metadata", () => {
  const clientSol = { slug: "gpt-6-sol", visibility: "hide", priority: 77,
    supported_reasoning_levels: [{ effort: "high" }], future_client_field: { keep: true } };
  const clientLuna = { slug: "gpt-6-luna", visibility: "hide", priority: 78,
    supported_reasoning_levels: [{ effort: "max" }], future_client_field: { keep: true } };
  const response = buildCodexModelResponse({
    copilotModels: { data: [copilotGpt6(), copilotModel("gpt-6-sol"), copilotModel("gpt-6-luna")] },
    codexCatalog: { models: [...bundledCatalog.models, clientSol, clientLuna] },
  });
  for (const original of [clientSol, clientLuna]) {
    const model = response.models.find(({ slug }) => slug === original.slug);
    assert.equal(model.visibility, "list");
    assert.equal(model.priority, original.priority);
    assert.deepEqual(model.supported_reasoning_levels, original.supported_reasoning_levels);
    assert.deepEqual(model.future_client_field, { keep: true });
    assert.deepEqual(model.additional_speed_tiers, []);
    assert.deepEqual(model.service_tiers, []);
  }
});

test("eligible GPT-6.1 Sol uses the installed Sol schema without inventing Fast or Ultra", () => {
  const clientSol = {
    slug: "gpt-6-sol", visibility: "list", priority: 2,
    supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"]
      .map((effort) => ({ effort })),
    additional_speed_tiers: ["fast"],
    service_tiers: [{ id: "priority", name: "Fast" }],
    client_capability: { keep: true },
  };
  const codexCatalog = { models: [...bundledCatalog.models, clientSol] };
  const original = structuredClone(codexCatalog);
  const copilotModels = { data: [copilotModel("gpt-6.1-sol")] };
  const response = buildCodexModelResponse({ copilotModels, codexCatalog });
  const next = response.models.find((model) => model.slug === "gpt-6.1-sol");

  assert.deepEqual(codexCatalog, original);
  assert.deepEqual(response.models[0], { ...codexCatalog.models[0], visibility: "hide" });
  assert.equal(next.display_name, "GPT-6.1-Sol");
  assert.equal(next.default_reasoning_level, "low");
  assert.equal(next.priority, 1);
  assert.equal(next.visibility, "list");
  assert.deepEqual(next.supported_reasoning_levels.map(({ effort }) => effort),
    ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(next.client_capability, { keep: true });
  assert.deepEqual(next.additional_speed_tiers, []);
  assert.deepEqual(next.service_tiers, []);
  assert.equal(Object.hasOwn(next, "default_service_tier"), false);
});

test("client-provided GPT-6.1 Sol entry wins; ineligible upstream cannot expose it", () => {
  const clientModel = {
    slug: "gpt-6.1-sol", visibility: "hide", display_name: "Client 6.1",
    supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }],
    client_capability: { future: true },
  };
  const codexCatalog = { models: [...bundledCatalog.models, clientModel] };
  const eligible = buildCodexModelResponse({
    copilotModels: { data: [copilotModel("gpt-6.1-sol")] }, codexCatalog,
  }).models.find(({ slug }) => slug === "gpt-6.1-sol");
  assert.equal(eligible.display_name, "Client 6.1");
  assert.equal(eligible.visibility, "list");
  assert.deepEqual(eligible.client_capability, { future: true });
  assert.deepEqual(eligible.supported_reasoning_levels, [{ effort: "low" }]);
  const futureClient = { ...clientModel };
  delete futureClient.supported_reasoning_levels;
  const future = buildCodexModelResponse({
    copilotModels: { data: [copilotModel("gpt-6.1-sol")] },
    codexCatalog: { models: [...bundledCatalog.models, futureClient] },
  }).models.find(({ slug }) => slug === "gpt-6.1-sol");
  assert.equal(future.visibility, "list");
  assert.equal(future.supported_reasoning_levels, undefined);

  for (const upstream of [
    [copilotGpt6()],
    [copilotGpt6({ id: "gpt-6.1-sol", vendor: "Microsoft" })],
    [copilotGpt6({ id: "gpt-6.1-sol", model_picker_enabled: false })],
    [copilotGpt6({ id: "gpt-6.1-sol", supported_endpoints: ["/chat/completions"] })],
    [copilotModel("gpt-6.1-sol", ["low"]), copilotModel("gpt-6.1-sol", ["low"])],
    [copilotGpt6({ id: "gpt-6.1-sol", policy: { state: "disabled" } })],
  ]) {
    const response = buildCodexModelResponse({ copilotModels: { data: upstream }, codexCatalog });
    assert.equal(response.models.find(({ slug }) => slug === "gpt-6.1-sol").visibility, "hide");
  }
  const missing = buildCodexModelResponse({
    copilotModels: { data: [copilotGpt6()] },
    codexCatalog: { models: bundledCatalog.models },
  });
  assert.equal(missing.models.some(({ slug }) => slug === "gpt-6.1-sol"), false);
});

test("multi-agent effort repairs only unsupported mappings and preserves valid choices and order", () => {
  const levels = ["low", "high", "max", "ultra"].map(effort => ({ effort, description: `Keep ${effort}` }));
  const client = { slug: "gpt-6.1-sol", visibility: "hide", supported_reasoning_levels: levels,
    multi_agent_reasoning_effort: "xhigh", multi_agent_version: "v2", default_reasoning_level: "low", model_messages: { keep: true } };
  const upstream = copilotModel("gpt-6.1-sol");
  upstream.capabilities.supports.reasoning_effort = ["low", "high", "max", "ultra"];
  const build = entry => buildCodexModelResponse({ copilotModels: { data: [upstream] }, codexCatalog: { models: [entry] } }).models[0];
  const repaired = build(client);
  assert.equal(repaired.multi_agent_reasoning_effort, "max");
  assert.deepEqual(repaired.supported_reasoning_levels, levels);
  assert.equal(repaired.multi_agent_version, "v2");
  assert.equal(repaired.default_reasoning_level, "low");
  assert.deepEqual(repaired.model_messages, { keep: true });
  assert.equal(build({ ...client, multi_agent_reasoning_effort: "high" }).multi_agent_reasoning_effort, "high");
  assert.equal(build({ ...client, multi_agent_reasoning_effort: null }).multi_agent_reasoning_effort, null);
  assert.equal(client.multi_agent_reasoning_effort, "xhigh");
});

test("GPT-6 remains hidden unless the Copilot entry is unambiguously eligible", () => {
  const ineligible = [
    copilotGpt6({ vendor: "Microsoft" }),
    copilotGpt6({ policy: { state: "disabled" } }),
    copilotGpt6({ model_picker_enabled: false }),
    copilotGpt6({ supported_endpoints: ["/chat/completions"] }),
  ];
  for (const model of ineligible) {
    const payload = { object: "list", data: [model] };
    assert.equal(isEligibleCopilotGpt6(payload), false);
    const models = buildCodexModelResponse({ copilotModels: payload, codexCatalog: {
      models: [bundledCatalog.models[0], { ...bundledGpt6, visibility: "list" }],
    } }).models;
    assert.deepEqual(models[0], { ...bundledCatalog.models[0], visibility: "hide" });
    assert.equal(models[1].visibility, "hide");
  }

  const duplicate = { data: [copilotGpt6(), copilotGpt6()] };
  assert.equal(isEligibleCopilotGpt6(duplicate), false);
  assert.equal(
    buildCodexModelResponse({ copilotModels: duplicate, codexCatalog: bundledCatalog }).models[1].visibility,
    "hide",
  );
});

test("unrelated Copilot entries without ids do not suppress an eligible GPT-6 catalog", () => {
  const response = buildCodexModelResponse({
    copilotModels: { data: [null, {}, copilotGpt6()] },
    codexCatalog: bundledCatalog,
  });
  assert.equal(response.models[1].visibility, "list");
});

test("dual model response rejects malformed schemas", () => {
  assert.equal(buildCodexModelResponse({ copilotModels: { data: [] }, codexCatalog: bundledCatalog }), null);
  assert.equal(buildCodexModelResponse({
    copilotModels: { data: [copilotGpt6()] },
    codexCatalog: { models: [{ slug: "duplicate" }, { slug: "duplicate" }] },
  }), null);
  assert.equal(buildCodexModelResponse({
    copilotModels: { data: [copilotGpt6()] },
    codexCatalog: { models: [{}] },
  }), null);
});

test("dual model response clamps managed, compatibility, and native models to upstream prompt token limits", () => {
  const codexCatalog = {
    models: [
      { slug: "gpt-5.6-sol", visibility: "list", context_window: 1_050_000, max_context_window: 1_050_000, auto_compact_token_limit: 950_000 },
      { slug: "gpt-5.6-luna", visibility: "list", context_window: 272_000 },
      { ...bundledGpt6, context_window: 272_000, max_context_window: 1_000_000 },
      { slug: "gpt-6-sol", visibility: "hide", priority: 2, context_window: 1_000_000, max_context_window: 1_000_000, auto_compact_token_limit: 900_000,
        supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }] },
      { slug: "gpt-6-luna", visibility: "hide", priority: 3, context_window: 1_000_000, max_context_window: 1_000_000, auto_compact_token_limit: 900_000 },
    ],
  };
  const original = structuredClone(codexCatalog);
  const withLimits = (entry, maxContext, maxPrompt) => ({
    ...entry,
    capabilities: { ...entry.capabilities, limits: { max_context_window_tokens: maxContext, max_prompt_tokens: maxPrompt, max_output_tokens: 128_000 } },
  });
  const copilotModels = {
    data: [
      withLimits({ id: "gpt-5.6-sol", supported_endpoints: ["/responses"] }, 1_050_000, 922_000),
      withLimits({ id: "gpt-5.6-luna", supported_endpoints: ["/responses"] }, 1_050_000, 922_000),
      withLimits(copilotGpt6(), 1_000_000, 872_000),
      withLimits(copilotModel("gpt-6-sol", ["low", "medium", "high"]), 1_000_000, 872_000),
      withLimits(copilotModel("gpt-6-luna"), 1_000_000, 872_000),
      withLimits(copilotModel("gpt-6.1-sol", ["low", "medium", "high"]), 1_050_000, 922_000),
    ],
  };
  const response = buildCodexModelResponse({ copilotModels, codexCatalog });
  assert.deepEqual(codexCatalog, original);
  const bySlug = Object.fromEntries(response.models.map(model => [model.slug, model]));

  assert.equal(bySlug["gpt-5.6-sol"].context_window, 922_000);
  assert.equal(bySlug["gpt-5.6-sol"].max_context_window, 922_000);
  assert.equal(bySlug["gpt-5.6-sol"].auto_compact_token_limit, 829_800);

  assert.equal(bySlug["gpt-5.6-luna"].context_window, 272_000);
  assert.equal(bySlug["gpt-5.6-luna"].max_context_window, 922_000);

  assert.equal(bySlug[CODEX_GPT6_MODEL].context_window, 272_000);
  assert.equal(bySlug[CODEX_GPT6_MODEL].max_context_window, 872_000);

  assert.equal(bySlug["gpt-6-luna"].context_window, 872_000);
  assert.equal(bySlug["gpt-6-luna"].max_context_window, 872_000);
  assert.equal(bySlug["gpt-6-luna"].auto_compact_token_limit, 784_800);

  assert.equal(bySlug["gpt-6.1-sol"].context_window, 922_000);
  assert.equal(bySlug["gpt-6.1-sol"].max_context_window, 922_000);
  assert.equal(bySlug["gpt-6.1-sol"].auto_compact_token_limit, 829_800);
});

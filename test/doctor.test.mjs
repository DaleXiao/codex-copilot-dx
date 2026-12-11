import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { githubTokenPath } from "../src/auth.mjs";
import {
  collectDoctorChecks as collectActualChecks,
  inspectAdapterCompatibility,
  inspectAuthProfiles,
  inspectAuthProfilesOnline,
  inspectCodexConfig,
  inspectGitHubTokenOnline,
  runDoctor as runActualDoctor,
  selectCompatibilityModels,
} from "../src/doctor.mjs";
const diagnosticFixtures = { inspectUpdateEnvironmentFn: () => ({ state: "checkout" }),
  inspectCredentialPermissionsFn: file => fs.existsSync(file) ? "private" : "missing" };
const collectDoctorChecks = options => collectActualChecks({ ...diagnosticFixtures, ...options });
const runDoctor = options => runActualDoctor({ ...diagnosticFixtures, ...options });

test("full doctor reports environment and permission evidence without mutation; config-only skips both", async () => {
  const home = configuredHome();
  const token = fs.readFileSync(githubTokenPath(home));
  const checks = await collectDoctorChecks({ home, checkAdapter: false,
    inspectUpdateEnvironmentFn: () => ({ state: "different", node: "/node", npm: "/npm", package_root: "/old", prefix: "/new", target: "/new/package" }),
    inspectCredentialPermissionsFn: () => "review" });
  assert.ok(checks.some(check => check.kind === "warn" && /target=\/new\/package/.test(check.message)));
  assert.ok(checks.some(check => check.kind === "warn" && /broader access/.test(check.message)));
  assert.deepEqual(fs.readFileSync(githubTokenPath(home)), token);
  await collectDoctorChecks({ home, configOnly: true, inspectUpdateEnvironmentFn() { assert.fail(); }, inspectCredentialPermissionsFn() { assert.fail(); } });
});

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o600 });
}

function configuredHome(host = "127.0.0.1") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-doctor-"));
  writeFile(githubTokenPath(home), "ghu_test\n");
  const urlHost = host.includes(":") ? `[${host}]` : host;
  writeFile(path.join(home, ".codex", "config.toml"), `openai_base_url = "http://${urlHost}:2026/v1"
model_context_window = 1000000
model_auto_compact_token_limit = 900000

[shell_environment_policy]
inherit = "core"

[shell_environment_policy.set]
OPENAI_BASE_URL = "http://${urlHost}:2026/v1"
OPENAI_API_KEY = "dummy"

[features]
context_management = true
`);
  return home;
}

test("collectDoctorChecks reports only configured Codex surfaces", async () => {
  const checks = await collectDoctorChecks({
    home: configuredHome(),
    checkAdapter: false,
  });

  assert.equal(checks.every((check) => ["ok", "info"].includes(check.kind)), true);
  assert.equal(checks.some((check) => /Codex authentication profile uses the legacy path/.test(check.message)), true);
  assert.equal(checks.some((check) => /Codex base URL points/.test(check.message)), true);
  assert.equal(checks.some((check) => /Claude|PM Studio/.test(check.message)), false);
});

test("doctor config checks report missing data and honor IPv6 loopback", async () => {
  const missing = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-doctor-missing-"));
  const checks = await collectDoctorChecks({ home: missing, checkAdapter: false });
  assert.equal(checks.filter((check) => check.kind === "warn").length, 3);

  const home = configuredHome("::1");
  const configChecks = inspectCodexConfig({ home, host: "::1", port: 2026 });
  assert.equal(configChecks.every((check) => check.kind === "ok"), true);
  assert.equal(configChecks.some((check) => check.message === "Codex base URL points to http://[::1]:2026/v1"), true);
  assert.equal(configChecks.some((check) => check.message === "Codex shell OPENAI_API_KEY uses the dummy placeholder"), true);
});

test("inspectAuthProfiles never exposes credential material", () => {
  const home = configuredHome();
  const checks = inspectAuthProfiles({ home });
  assert.equal(checks.every((check) => ["ok", "info"].includes(check.kind)), true);
  assert.equal(JSON.stringify(checks).includes("ghu_test"), false);
});

test("inspectGitHubTokenOnline validates Codex access and models without changing the token", async () => {
  const home = configuredHome();
  const before = fs.readFileSync(githubTokenPath(home));
  const calls = [];
  const checks = await inspectGitHubTokenOnline({
    home,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init });
      if (url.endsWith("/user")) return Response.json({ login: "octocat", id: 1 });
      if (url.endsWith("/copilot_internal/v2/token")) {
        return Response.json({
          token: "service-token",
          endpoints: { api: "https://api.enterprise.githubcopilot.com" },
        });
      }
      return Response.json({ data: [{ id: "gpt-5.6-sol" }] });
    },
    timeoutMs: 100,
  });

  assert.deepEqual(checks.map(({ kind }) => kind), ["ok", "ok"]);
  assert.match(checks[0].message, /octocat/);
  assert.match(checks[1].message, /1 models/);
  assert.equal(calls[2].url, "https://api.enterprise.githubcopilot.com/models");
  assert.deepEqual(fs.readFileSync(githubTokenPath(home)), before);
});

test("inspectGitHubTokenOnline rejects an unsafe advertised API endpoint before catalog access", async () => {
  const home = configuredHome();
  const calls = [];
  const checks = await inspectGitHubTokenOnline({
    home,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith("/user")) return Response.json({ login: "octocat", id: 1 });
      if (url.endsWith("/copilot_internal/v2/token")) {
        return Response.json({
          token: "service-token",
          endpoints: { api: "https://user:secret@unsafe.example.test" },
        });
      }
      throw new Error(`catalog request must not start: ${url}`);
    },
    timeoutMs: 100,
  });

  assert.equal(calls.length, 2);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].kind, "warn");
  assert.match(checks[0].message, /CCDX_INVALID_COPILOT_API_ENDPOINT/);
});

test("inspectAuthProfilesOnline is Codex-only", async () => {
  const home = configuredHome();
  const checks = await inspectAuthProfilesOnline({
    home,
    fetchImpl: async () => new Response("forbidden", { status: 403 }),
  });
  assert.equal(checks.length, 1);
  assert.match(checks[0].message, /GitHub Copilot authentication failed/);
  await assert.rejects(
    inspectAuthProfilesOnline({ home, profile: "claude" }),
    /Doctor profile must be codex/,
  );
});

test("selectCompatibilityModels prefers a Responses-only GPT model", () => {
  assert.deepEqual(selectCompatibilityModels({ data: [
    { id: "gpt-chat", supported_endpoints: ["/responses", "/chat/completions"] },
    { id: "claude-sonnet", supported_endpoints: ["/chat/completions"] },
    { id: "gpt-responses", supported_endpoints: ["/v1/responses"] },
  ] }), { responsesModel: "gpt-responses" });
});

test("inspectAdapterCompatibility checks auto-review, native Responses, history stream, and compact", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    if (url.endsWith("/v1/models")) {
      return Response.json({ data: [{ id: "gpt-responses", supported_endpoints: ["/responses"] }] });
    }
    if (url.endsWith("/v1/responses/compact")) {
      return Response.json({
        id: "compact-1",
        object: "response.compaction",
        output: [{ type: "compaction", encrypted_content: "opaque" }],
      });
    }
    if (body?.stream) {
      return new Response('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-stream","status":"completed","output":[]}}\n\n', { status: 200 });
    }
    return Response.json({ id: `resp-${calls.length}`, status: "completed", output: [] });
  };

  const checks = await inspectAdapterCompatibility({ fetchImpl, timeoutMs: 100 });

  assert.deepEqual(checks.map(({ kind }) => kind), ["ok", "ok", "ok", "ok", "ok"]);
  assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), [
    "/v1/models",
    "/v1/responses",
    "/v1/responses",
    "/v1/responses",
    "/v1/responses/compact",
  ]);
  assert.equal(calls[1].body.model, "codex-auto-review");
  assert.equal(calls[3].body.previous_response_id, "resp-3");
});

test("inspectAdapterCompatibility isolates an Auto-review failure from native Responses checks", async () => {
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith("/v1/models")) {
      return Response.json({ data: [{ id: "gpt-responses", supported_endpoints: ["/responses"] }] });
    }
    if (body?.model === "codex-auto-review") {
      return Response.json({ error: "model_not_supported" }, { status: 400 });
    }
    if (url.endsWith("/v1/responses/compact")) {
      return Response.json({
        id: "compact-1",
        object: "response.compaction",
        output: [{ type: "compaction", encrypted_content: "opaque" }],
      });
    }
    if (body?.stream) {
      return new Response('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-stream","status":"completed","output":[]}}\n\n', { status: 200 });
    }
    return Response.json({ id: "resp-native", status: "completed", output: [] });
  };

  const checks = await inspectAdapterCompatibility({ fetchImpl, timeoutMs: 100 });

  assert.equal(checks.some((check) => check.kind === "err" && /Codex Auto-review failed/.test(check.message)), true);
  assert.equal(checks.some((check) => check.kind === "ok" && /Native Responses/.test(check.message)), true);
  assert.equal(checks.some((check) => check.kind === "ok" && /Responses stream and history compatibility/.test(check.message)), true);
  assert.equal(checks.some((check) => check.kind === "ok" && /Responses compact/.test(check.message)), true);
});

test("collectDoctorChecks requires a compatible running adapter for compatibility probes", async () => {
  const checks = await collectDoctorChecks({
    home: configuredHome(),
    checkAdapter: false,
    compat: true,
    checkRunningAdapterFn: async () => ({ ok: false }),
  });
  assert.equal(checks.some((check) => check.kind === "err" && /require a running/.test(check.message)), true);
});

test("runDoctor reports both App observations in a bounded summary", async () => {
  const lines = [];
  const checks = await runDoctor({
    home: configuredHome(),
    checkAdapter: false,
    commandName: "ccdx",
    log: (line) => lines.push(line),
  });

  assert.equal(checks.every((check) => ["ok", "info"].includes(check.kind)), true);
  assert.equal(lines[0], "ccdx doctor");
  assert.match(lines.at(-1), new RegExp(`Summary: ${checks.filter(check => check.kind === "ok").length} passed, 0 warning\\(s\\), 0 error\\(s\\)`));
  assert.equal(lines.some((line) => /Claude App:/.test(line)), true);
  assert.equal(lines.some((line) => /Codex App:/.test(line)), true);
  assert.equal(lines.some((line) => /PM Studio/.test(line)), false);
});

test("collectDoctorChecks reports Antigravity model catalog slot usage, warnings, and corruption", async () => {
  const { antigravityCatalogIdentifiersPath } = await import("../src/antigravity-catalog-state.mjs");
  const home = configuredHome();
  const configDir = path.join(home, ".config");
  const env = { XDG_CONFIG_HOME: configDir, APPDATA: configDir };
  const slotsPath = antigravityCatalogIdentifiersPath({ home, env });

  // Below threshold: info only.
  const low = Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`ccdx-copilot-model-${i}`, `MODEL_PLACEHOLDER_M${500 + i}`]));
  writeFile(slotsPath, JSON.stringify(low));
  const lowChecks = await collectDoctorChecks({ home, env, checkAdapter: false });
  const lowSlot = lowChecks.find(check => check.id === "antigravity-catalog-slots");
  assert.equal(lowSlot?.kind, "info");
  assert.match(lowSlot?.message, /22\/100/);

  // Above 80% threshold: warning with doctor --fix hint.
  const high = Object.fromEntries(Array.from({ length: 85 }, (_, i) => [`ccdx-copilot-model-${i}`, `MODEL_PLACEHOLDER_M${500 + i}`]));
  writeFile(slotsPath, JSON.stringify(high));
  const highChecks = await collectDoctorChecks({ home, env, checkAdapter: false });
  const highSlot = highChecks.find(check => check.id === "antigravity-catalog-slots");
  assert.equal(highSlot?.kind, "warn");
  assert.match(highSlot?.message, /85\/100/);
  assert.equal(highSlot?.fix, "ccdx doctor --fix");

  // Running adapter reporting omitted models also warns even below 80.
  writeFile(slotsPath, JSON.stringify(low));
  const omittedChecks = await collectDoctorChecks({
    home, env, checkAdapter: true,
    checkRunningAdapterFn: async () => ({ ok: true, baseUrl: "http://127.0.0.1:2026", data: { version: "1.6.4", gemini: { google_models_omitted: 2 } } }),
    inspectCodexClientFn: async () => [],
  });
  const omittedSlot = omittedChecks.find(check => check.id === "antigravity-catalog-slots");
  assert.equal(omittedSlot?.kind, "warn");
  assert.match(omittedSlot?.message, /2 model\(s\) omitted/);

  // Corrupt JSON: warn and preserve.
  writeFile(slotsPath, "{corrupt");
  const corruptChecks = await collectDoctorChecks({ home, env, checkAdapter: false });
  const corruptSlot = corruptChecks.find(check => check.id === "antigravity-catalog-slots");
  assert.equal(corruptSlot?.kind, "warn");
  assert.match(corruptSlot?.message, /could not be read/);
});

test("collectDoctorChecks reports stale image host launcher, stale runtimes, and non-direct prediction launch guidance", async () => {
  const home = configuredHome();
  const env = { XDG_CONFIG_HOME: path.join(home, ".config") };

  // F-04: non-direct proxy + prediction enabled + codex_auto_launch off -> prediction-launch guidance.
  const proxyEnv = {
    summary: { status: "adapted", network: { source: "system HTTPS", type: "http", bypass_rules: 0, cidr_rules: 0 }, tls: { extra_ca: "not_set" } },
  };
  const nonDirect = await collectDoctorChecks({
    home, env, platform: "darwin", checkAdapter: false,
    readPredictionSettingsFn: () => ({ enabled: true }),
    inspectPredictionEnvironmentFn: () => proxyEnv,
    inspectImageHostLauncherFn: () => ({ applicable: true, exists: true, owned: true, valid: false, status: "stale_entry" }),
  });
  const launchHint = nonDirect.find(check => check.id === "prediction-launch");
  assert.equal(launchHint?.kind, "info");
  assert.equal(launchHint?.fix, "ccdx app codex prediction open");
  assert.match(launchHint?.message, /--proxy-pac-url/);

  // F-02: stale launcher warns with doctor --fix hint.
  const launcherWarn = nonDirect.find(check => check.id === "image-host-launcher");
  assert.equal(launcherWarn?.kind, "warn");
  assert.equal(launcherWarn?.fix, "ccdx doctor --fix");
  assert.match(launcherWarn?.message, /stale_entry/);

  // Direct proxy or codex_auto_launch on does not emit prediction-launch hint.
  const direct = await collectDoctorChecks({
    home, env: { ...env, CCDX_AUTO_LAUNCH: "1" }, platform: "darwin", checkAdapter: false,
    readPredictionSettingsFn: () => ({ enabled: true }),
    inspectPredictionEnvironmentFn: () => proxyEnv,
    inspectImageHostLauncherFn: () => ({ applicable: true, exists: true, owned: true, valid: true, status: "ready" }),
  });
  assert.equal(direct.some(check => check.id === "prediction-launch"), false);
  assert.equal(direct.find(check => check.id === "image-host-launcher")?.kind, "ok");

  // F-03: stale/legacy unowned runtime snapshots warn with doctor --fix hint.
  const runtimeRoot = path.join(home, ".local", "share", "codex-copilot-dx", "runtime");
  fs.mkdirSync(runtimeRoot, { recursive: true });
  const runtimeChecks = await collectDoctorChecks({
    home, env, platform: "darwin", checkAdapter: false,
    inspectNightlyRuntimesFn: async () => ({ total: 3, staleLeased: 0, partial: 0, legacyUnowned: 2 }),
  });
  const runtimeCheck = runtimeChecks.find(check => check.id === "nightly-runtimes");
  assert.equal(runtimeCheck?.kind, "ok");
  assert.equal(runtimeCheck?.fix, undefined);
  assert.match(runtimeCheck?.message, /older runtime snapshots kept because they lack a lease: 2/);
});

test("collectDoctorChecks and repairDoctor detect and reclaim CoreML e5rt cache debris", async () => {
  const { repairDoctor } = await import("../src/doctor-repair.mjs");
  const home = configuredHome();
  const env = { XDG_CONFIG_HOME: path.join(home, ".config") };

  const checks = await collectDoctorChecks({
    home,
    env,
    platform: "darwin",
    checkAdapter: true,
    checkRunningAdapterFn: async () => ({
      ok: true,
      baseUrl: "http://127.0.0.1:2026",
      data: { version: "1.6.15", local_privacy: { backend: "CoreML", device: null } },
    }),
    inspectCodexClientFn: async () => [],
    inspectPrivacyE5rtCacheFn: async () => ({
      applicable: true,
      exists: true,
      totalBytes: 2 * 1024 ** 3,
      deadTmpCount: 12,
      deadTmpBytes: 1.5 * 1024 ** 3,
      staleOsBuilds: 1,
      staleOsBuildBytes: 200 * 1024 ** 2,
      emptyModelDirs: 2,
      overBudgetDirs: 0,
      overBudgetBytes: 0,
      missingAnalyticsDirs: 1,
      reclaimableBytes: 1.7 * 1024 ** 3,
    }),
  });
  const cacheWarn = checks.find(check => check.id === "privacy-e5rt-cache");
  assert.equal(cacheWarn?.kind, "warn");
  assert.equal(cacheWarn?.fix, "ccdx doctor --fix");
  assert.match(cacheWarn?.message, /12 orphaned temp bundle/);
  if (process.arch === "arm64") {
    const devWarn = checks.find(check => check.id === "privacy-coreml-device");
    assert.equal(devWarn?.kind, "warn");
    assert.match(devWarn?.message, /Neural Engine/);
  }

  let prunedArgs = null;
  const repairs = await repairDoctor({
    home,
    env,
    host: "127.0.0.1",
    port: 2026,
    platform: "darwin",
    inspectE5rtCache: async () => ({ exists: true, totalBytes: 1024 * 1024 }),
    pruneE5rtCache: async opts => {
      prunedArgs = opts;
      return { removedEntries: 3, removedBytes: 900 * 1024, remainingBytes: 124 * 1024, removedLegacyCacheFiles: 1 };
    },
  });
  const e5Repair = repairs.find(check => check.id === "privacy-e5rt-cache");
  assert.equal(e5Repair?.kind, "ok");
  assert.equal(e5Repair?.result, "fixed_verified");
  assert.equal(prunedArgs?.purgeMissingAnalytics, true);
  assert.match(e5Repair?.message, /reclaimed/);
});

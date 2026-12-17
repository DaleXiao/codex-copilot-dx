import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { parse } from "smol-toml";
import { retireLegacyImages, legacyImageProviderPath } from "../src/image-retirement.mjs";
import { clientStateFingerprint } from "../src/service-worker.mjs";
import { switchServiceVersion } from "../src/service-supervisor.mjs";
import { computeImageMcpCodexConfig } from "../src/config.mjs";
import { codexPaths } from "../src/codex-paths.mjs";
import { claudeClientPaths } from "../src/claude-client-config.mjs";
import { accessSettingsPath } from "../src/access-settings.mjs";
import { userSettingsPath } from "../src/user-settings.mjs";
import { readBoundedFileSync } from "../src/bounded-file.mjs";
import { authProfilePaths, readAuthProfileCredentials } from "../src/auth-profile.mjs";
import { m365Paths } from "../src/m365-settings.mjs";
import { readPredictionSettings } from "../src/native-prediction-profile.mjs";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-image-retirement-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const codexPath = path.join(home, ".codex", "config.toml"), provider = legacyImageProviderPath({ home, env: {} });
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });fs.mkdirSync(path.dirname(provider), { recursive: true });
  fs.writeFileSync(provider, "malformed legacy credential must not be read");
  return { home, env: {}, codexPath, provider };
}
const oldServer = '[mcp_servers.ccdx_image]\nurl = "http://127.0.0.1:2026/mcp/image"\nenabled = true\ntool_timeout_sec = 210\n';
function owned(file, kind, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const hash = createHash("sha256").update(body).digest("hex");
  fs.writeFileSync(file, (kind === "helper" ? `// ccdx:image-helper:${hash}\n` : `<!-- ccdx:image-${kind}:${hash} -->\n`) + body);
}

test("upgrade retires owned MCP, credential, skill, references and helper while preserving historical image files", t => {
  const f = fixture(t), skill = path.join(path.dirname(f.codexPath), "skills", "ccdx-image");
  const other = '[mcp_servers.other]\ncommand = "keep"\n';
  fs.writeFileSync(f.codexPath, 'openai_base_url = "http://127.0.0.1:2026/v1"\n' + oldServer + other);
  for (const [file, kind] of [["SKILL.md", "skill"], ["scripts/generate.mjs", "helper"], ["references/editing.md", "reference"], ["references/helper.md", "reference"]]) owned(path.join(skill, file), kind, "original CCDX guidance\n");
  const saved = path.join(f.home, ".local", "share", "codex-copilot-dx", "images", "image.png");fs.mkdirSync(path.dirname(saved), { recursive: true });fs.writeFileSync(saved, "historical pixels");
  const result = retireLegacyImages(f);
  assert.equal(result.preserved, false);assert.equal(result.credentialRemoved, true);
  assert.equal(fs.existsSync(f.provider), false);assert.equal(fs.existsSync(skill), false);
  const config = parse(fs.readFileSync(f.codexPath, "utf8"));assert.equal(config.mcp_servers.ccdx_image, undefined);assert.equal(config.mcp_servers.other.command, "keep");
  assert.equal(fs.readFileSync(saved, "utf8"), "historical pixels");
  assert.equal(retireLegacyImages(f).changed, false);
});

test("retirement preserves customized files, shared inline TOML and unrelated settings, but still deletes the old credential", t => {
  for (const declaration of ['[mcp_servers.ccdx_image]\nurl = "https://user.example/mcp"\n', 'mcp_servers = { ccdx_image = { url = "http://127.0.0.1:2026/mcp/image", enabled = true, tool_timeout_sec = 210 }, other = { command = "keep" } }\n']) {
    const f = fixture(t), before = declaration + '[features]\ncontext_management = true\n';fs.writeFileSync(f.codexPath, before);
    const skill = path.join(path.dirname(f.codexPath), "skills", "ccdx-image", "SKILL.md");fs.mkdirSync(path.dirname(skill), { recursive: true });fs.writeFileSync(skill, "user-modified instructions");
    const result = retireLegacyImages(f);assert.equal(result.preserved, true);assert.equal(fs.existsSync(f.provider), false);
    assert.equal(fs.readFileSync(f.codexPath, "utf8"), before);assert.equal(fs.readFileSync(skill, "utf8"), "user-modified instructions");
  }
});

test("legacy marker variants and isolated TOML declarations remain safely removable", t => {
  const declarations = [oldServer, '["mcp_servers"."ccdx_image"]\nurl = "http://127.0.0.1:2026/mcp/image"\nenabled = true\ntool_timeout_sec = 210\n',
    'mcp_servers.ccdx_image = { url = "http://127.0.0.1:2026/mcp/image", enabled = true, tool_timeout_sec = 210 }\n'];
  for (const declaration of declarations) for (const marker of ["", "# ccdx:image-mcp:start\n", "# ccdx:image-mcp:end\n"]) {
    const before = 'openai_base_url = "http://127.0.0.1:2026/v1"\n' + marker + declaration + '[features]\ncontext_management = true\n';
    const result = computeImageMcpCodexConfig(before, { enabled: false });assert.equal(parse(result.content).mcp_servers?.ccdx_image, undefined);
    assert.equal(parse(result.content).features.context_management, true);
  }
  assert.throws(() => computeImageMcpCodexConfig("", { enabled: true }), /retired/);
});

test("warm-worker fingerprint keeps legacy image state observable until retirement activation", t => {
  const f = fixture(t);
  const before = clientStateFingerprint(f);
  assert.equal(clientStateFingerprint(f), before);
  assert.equal(fs.existsSync(f.provider), true, "Inspection must not retire an old worker's state");
  fs.writeFileSync(f.provider, "changed legacy image credential");
  assert.notEqual(clientStateFingerprint(f), before);
  retireLegacyImages(f);
  const retired = clientStateFingerprint(f);
  assert.equal(clientStateFingerprint(f), retired);
});

test("cross-version handoff keeps v1.7.3 clientStateFingerprint identical when legacy image-provider.json is absent or present", async t => {
  // Exact v1.7.3 fingerprint contract (including legacy image-provider.json path even when absent).
  function v173Fingerprint(options) {
    const codex = codexPaths(options), connections = accessSettingsPath(options);
    const github = authProfilePaths("codex", options);
    const legacyProvider = path.join(path.dirname(connections), "image-provider.json");
    const files = [
      codex.config, path.join(codex.directory, "auth.json"), connections, userSettingsPath(options),
      github.tokenPath, legacyProvider, m365Paths(options).settings, m365Paths(options).gateway,
      path.join(path.dirname(connections), "client-gateway-keys.json"),
      path.join(path.dirname(connections), "codex-gateway-owner.json"),
      ...Object.values(claudeClientPaths(options)),
    ];
    const hash = createHash("sha256");
    const credentials = readAuthProfileCredentials("codex", options);
    hash.update(JSON.stringify([credentials.valid, credentials.identity?.id ?? null, credentials.identity?.login ?? null]));
    for (const file of files) {
      hash.update(file);
      try { hash.update(readBoundedFileSync(file, { maxBytes: 8 * 1024 * 1024 })); }
      catch (error) { if (error.code !== "ENOENT") throw error; hash.update("missing"); }
    }
    const prediction = readPredictionSettings(options);
    hash.update(JSON.stringify([
      prediction.enabled, prediction.store ?? null, prediction.certificateHash ?? null,
      prediction.credentialsDirectory ?? null, prediction.app?.app ?? null, prediction.app?.profile ?? null,
    ]));
    return hash.digest("hex");
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-fp-cross-version-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const profile = { home, env: { XDG_CONFIG_HOME: path.join(home, ".config") } };

  // 1. Legacy image-provider.json ABSENT -> v1.7.3 worker and current worker produce identical fingerprints.
  const provider = legacyImageProviderPath(profile);
  assert.equal(fs.existsSync(provider), false);
  const oldAbsent = v173Fingerprint(profile);
  const newAbsent = clientStateFingerprint(profile);
  assert.equal(newAbsent, oldAbsent);

  // Simulate supervisor handoff from v1.7.3 worker to current worker on the absent-file profile.
  const business = [{ id: "codex", enabled: true, source: "github", default_model: "gpt-5.4", scopes: [], models: [["github", "gpt-5.4"]], default_unavailable: false }];
  const baseline = { fingerprint: oldAbsent, business, activity: { active: 0, total: 1 }, health: {} };
  const oldWorker = {
    async call(action) {
      if (action === "inspect") return { busy: false, fingerprint: oldAbsent, business, activity: { active: 0, total: 1 }, health: {} };
      if (action === "quiesce") return { fingerprint: oldAbsent, business, activity: { active: 0, total: 1 }, state: { ok: true } };
      return {};
    },
    async stop() {},
  };
  const switched = await switchServiceVersion({
    worker: oldWorker,
    current: { cleanup() {} },
    candidate: { target: "next", version: "1.7.4", async install() { return { commit() {}, rollback() {} }; } },
    baseline,
    launch: () => ({
      ready: Promise.resolve({ version: "1.7.4", fingerprint: clientStateFingerprint(profile), business, health: {} }),
      async call(action) {
        if (action === "promote") return { fingerprint: clientStateFingerprint(profile), business, health: {} };
        return {};
      },
      async stop() {},
    }),
  });
  assert.equal(switched.version, "1.7.4");

  // 2. Legacy image-provider.json PRESENT -> still matches v1.7.3 worker byte-for-byte.
  fs.mkdirSync(path.dirname(provider), { recursive: true });
  fs.writeFileSync(provider, '{"legacy":true}');
  assert.equal(clientStateFingerprint(profile), v173Fingerprint(profile));
  assert.notEqual(clientStateFingerprint(profile), oldAbsent);
});

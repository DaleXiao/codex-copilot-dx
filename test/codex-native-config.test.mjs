import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'smol-toml';
import { ensureCodexConfig } from "../src/config.mjs";
import { codexBaseUrlManaged, configureCodexApi } from '../src/codex-api-config.mjs';
import { accessSettingsPath } from '../src/access-settings.mjs';

function fixture(t, before = '') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccdx-native-config-')), env = {};
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const directory = path.join(home, '.codex'), file = path.join(directory, 'config.toml');fs.mkdirSync(directory);fs.writeFileSync(file, before);
  const journal = path.join(path.dirname(accessSettingsPath({ home, env })), 'codex-gateway-owner.json');
  const options = { home, env, native: true, baseUrl: 'http://127.0.0.1:2026/v1', model: 'gpt-replay' };
  return { options, file, journal, read: () => parse(fs.readFileSync(file, 'utf8')) };
}

test('a process exit between Codex config and ownership writes recovers without overwriting user edits', t => {
  for (const scenario of ['activate', 'restore', 'edit-model']) {
    const restore = scenario === 'restore';
    const original = 'openai_base_url = "https://original.test/v1"\n';
    const f = fixture(t, original);
    if (restore) configureCodexApi(f.options);
    const moduleUrl = new URL('../src/codex-api-config.mjs', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import fs from 'node:fs';
      import { configureCodexApi } from ${JSON.stringify(moduleUrl)};
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (to === ${JSON.stringify(f.file)}) {
          if (process.platform === 'win32') process.exit(19);
          process.kill(process.pid, 'SIGKILL');
        }
      };
      configureCodexApi(${JSON.stringify({ ...f.options, restore })});
    `], { encoding: 'utf8' });
    assert.ok(child.status === 19 || child.signal === 'SIGKILL', child.stderr);
    const pending = f.journal + '.pending';
    assert.equal(fs.existsSync(pending), true);
    assert.equal(fs.existsSync(f.journal), restore);
    assert.equal(f.read().openai_base_url, restore ? 'https://original.test/v1' : f.options.baseUrl);

    fs.appendFileSync(f.file, '\n[projects."/edited-after-crash"]\ntrust_level = "trusted"\n');
    if (scenario === 'edit-model') {
      fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('"gpt-replay"', '"user-choice"'));
    }
    const edited = fs.readFileSync(f.file, 'utf8');
    const result = configureCodexApi({ ...f.options, restore });
    assert.equal(result.state, restore ? 'unchanged' : scenario === 'edit-model' ? 'preserved' : 'configured');
    assert.equal(fs.readFileSync(f.file, 'utf8'), edited);
    assert.equal(fs.existsSync(pending), false);
    assert.equal(fs.existsSync(f.journal), !restore);
    if (scenario === 'activate') {
      configureCodexApi({ ...f.options, restore: true });
      assert.equal(f.read().openai_base_url, 'https://original.test/v1');
      assert.equal(f.read().projects['/edited-after-crash'].trust_level, 'trusted');
    }
  }
});

test("the first native configuration sets high only for a catalog-supported GPT-6.2 Sol", t => {
  for (const [fresh, supportsHigh] of [[true, true], [true, false], [false, true]]) {
    const f = fixture(t, 'model = "user-choice"\nmodel_reasoning_effort = "low"\n');
    if (fresh) fs.unlinkSync(f.file);
    const nativeModels = [{ public_id: "gpt-6.2-sol", supported_endpoints: ["/responses"],
      capability: { values: { reasoning_efforts: supportsHigh ? ["high"] : ["low"] } } }];
    const options = { ...f.options, model: undefined, nativeModels };
    configureCodexApi(options);
    const initialized = fresh && supportsHigh;
    assert.equal(f.read().model, initialized ? "gpt-6.2-sol" : fresh ? undefined : "user-choice");
    assert.equal(f.read().model_reasoning_effort, initialized ? "high" : fresh ? undefined : "low");
    if (initialized) {
      fs.writeFileSync(f.file, fs.readFileSync(f.file, "utf8").replace('"high"', '"medium"'));
      configureCodexApi(options);
      assert.equal(f.read().model_reasoning_effort, "medium");
      configureCodexApi({ ...options, restore: true });
      assert.equal(f.read().model, undefined);
      assert.equal(f.read().model_reasoning_effort, "medium");
    }
  }
});

test("the first connection sync can wait for the account catalog once", t => {
  for (const chooseManually of [false, true]) {
    const f = fixture(t);
    fs.unlinkSync(f.file);
    const options = { ...f.options, model: undefined };
    configureCodexApi({ ...options, nativeCatalogReady: false });
    assert.equal(f.read().model, undefined);
    if (chooseManually) fs.appendFileSync(f.file, '\nmodel = "user-choice"\n');
    const nativeModels = [{ public_id: "gpt-6.2-sol", supported_endpoints: ["/responses"],
      capability: { values: { reasoning_efforts: ["high"] } } }];
    configureCodexApi({ ...options, nativeModels });
    assert.equal(f.read().model, chooseManually ? "user-choice" : "gpt-6.2-sol");
    assert.equal(f.read().model_reasoning_effort, chooseManually ? undefined : "high");
    assert.equal(JSON.parse(fs.readFileSync(f.journal)).initialDefaultPending, undefined);
  }
});

test('native takeover owns the base URL, retains OpenAI identity and restores exact root declarations', t => {
  const before = '# unchanged\n"model" = "original"\nopenai_base_url = "https://previous.test/v1" # restore this\n[features]\ncontext_management = true\n';
  const f = fixture(t, before);
  assert.equal(configureCodexApi(f.options).state, 'configured');
  assert.equal(f.read().model_provider, undefined);assert.equal(f.read().model_providers, undefined);
  assert.equal(f.read().openai_base_url, f.options.baseUrl);assert.equal(f.read().model, 'gpt-replay');
  const owner = JSON.parse(fs.readFileSync(f.journal));assert.equal(owner.mode, 'openai');assert.match(owner.beforeBase, /previous.test/);
  assert.equal(configureCodexApi(f.options).changed, false);
  configureCodexApi({ ...f.options, restore: true });assert.equal(fs.readFileSync(f.file, 'utf8'), before);assert.equal(fs.existsSync(f.journal), false);
});

test('v1 gateways and the temporary manual OpenAI repair migrate without changing sign-in', t => {
  for (const manual of [false, true]) {
    const f = fixture(t, 'model = "original"\nopenai_base_url = "http://127.0.0.1:2026/v1"\n');
    const auth = path.join(path.dirname(f.file), 'auth.json'), bytes = '{"auth_mode":"chatgpt","tokens":{"access_token":"synthetic-only"}}';fs.writeFileSync(auth, bytes);
    configureCodexApi({ ...f.options, native: false, model: 'ccdx/model-123', apiKey: 'd'.repeat(64) });
    const owner = JSON.parse(fs.readFileSync(f.journal));owner.version = 1;delete owner.mode;fs.writeFileSync(f.journal, JSON.stringify(owner));
    if (manual) fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('model_provider = "ccdx_gateway"\n', ''));
    assert.equal(configureCodexApi(f.options).state, 'configured');assert.equal(f.read().model_provider, undefined);assert.ok(f.read().model_providers?.ccdx_gateway);
    assert.equal(f.read().model, 'gpt-replay');assert.equal(fs.readFileSync(auth, 'utf8'), bytes);
    configureCodexApi({ ...f.options, restore: true });assert.equal(f.read().model, 'original');assert.equal(f.read().openai_base_url, f.options.baseUrl);
  }
});

test('native and private gateways can switch repeatedly and restore the original base URL', t => {
  const f = fixture(t, 'model_provider = "openai"\nmodel = "original"\nopenai_base_url = "https://previous.test/v1"\n');
  configureCodexApi(f.options);
  for (let i = 0; i < 2; i++) {
    configureCodexApi({ ...f.options, native: false, apiKey: 'd'.repeat(64), model: 'private-replay' });assert.equal(f.read().model_provider, 'ccdx_gateway');
    configureCodexApi(f.options);assert.equal(f.read().model_provider, 'openai');assert.ok(f.read().model_providers?.ccdx_gateway);
  }
  configureCodexApi({ ...f.options, restore: true });assert.equal(f.read().openai_base_url, 'https://previous.test/v1');assert.equal(f.read().model, 'original');
});

test('native synchronization preserves a user-edited model and refuses to overwrite a changed base', t => {
  const f = fixture(t);configureCodexApi(f.options);
  fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('model = "gpt-replay"', 'model = "user-choice"'));
  assert.equal(configureCodexApi(f.options).state, 'preserved');assert.equal(f.read().model, 'user-choice');
  const edited = fs.readFileSync(f.file, 'utf8').replace(f.options.baseUrl, 'https://user-choice.test/v1');fs.writeFileSync(f.file, edited);
  assert.equal(configureCodexApi(f.options).state, 'preserved');assert.equal(configureCodexApi({ ...f.options, restore: true }).state, 'preserved');assert.equal(fs.readFileSync(f.file, 'utf8'), edited);
});

test('routing-only repair retains model ownership until restoration', t => {
  const f = fixture(t, 'model = "original"\n');configureCodexApi({ ...f.options, native: false, apiKey: 'd'.repeat(64) });
  configureCodexApi({ ...f.options, model: undefined });assert.equal(f.read().model, 'gpt-replay');assert.equal(f.read().model_provider, undefined);
  configureCodexApi({ ...f.options, restore: true });assert.equal(f.read().model, 'original');
});


test('normal startup defers an owned base URL to reconciliation and preserves user edits', t => {
  const f = fixture(t);configureCodexApi(f.options);
  fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace(f.options.baseUrl, 'https://user-edited.test/v1'));
  ensureCodexConfig(2026, { ...f.options, log() {} });assert.equal(f.read().openai_base_url, 'https://user-edited.test/v1');
  assert.equal(configureCodexApi(f.options).state, 'preserved');
});


test('native ID migration backs up only a complete recognized qualified model cache', t => {
  const f = fixture(t), cache = path.join(path.dirname(f.file), 'models_cache.json');
  const models = [{ route_id: 'ccdx/model-123', public_id: 'gpt-replay' }];
  const bytes = JSON.stringify({ client_version: '0.164.0', models: [{ slug: models[0].route_id }] });fs.writeFileSync(cache, bytes);
  configureCodexApi({ ...f.options, nativeModels: models });assert.equal(fs.existsSync(cache), false);assert.equal(fs.readFileSync(cache + '.ccdx-qualified.bak', 'utf8'), bytes);
  if (process.platform !== 'win32') assert.equal(fs.statSync(cache + '.ccdx-qualified.bak').mode & 0o777, 0o600);
  fs.writeFileSync(cache, JSON.stringify({ models: [{ slug: 'unrelated' }] }));const unrelated = fs.readFileSync(cache);
  configureCodexApi({ ...f.options, nativeModels: models });assert.ok(fs.readFileSync(cache).equals(unrelated));
});

test('Codex auth.json, ownership journal, pending transaction, and models_cache.json accept UTF-8 BOM', t => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const f = fixture(t, 'model = "original"\nopenai_base_url = "https://original.test/v1"\n');
  const codexDir = path.dirname(f.file);
  const auth = path.join(codexDir, 'auth.json');
  const cache = path.join(codexDir, 'models_cache.json');
  const models = [{ route_id: 'ccdx/model-123', public_id: 'gpt-replay' }];

  // 1. BOM-prefixed auth.json preserves ChatGPT sign-in detection on private gateway configuration.
  fs.writeFileSync(auth, Buffer.concat([bom, Buffer.from(JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'synthetic-only' } }), 'utf8')]));
  assert.equal(configureCodexApi({ ...f.options, native: false, apiKey: 'b'.repeat(64) }).state, 'configured');
  assert.equal(f.read().model_providers.ccdx_gateway.requires_openai_auth, true);

  // 2. BOM-prefixed models_cache.json is recognized and backed up byte-for-byte on native migration.
  const bomCache = Buffer.concat([bom, Buffer.from(JSON.stringify({ client_version: '0.164.0', models: [{ slug: models[0].route_id }] }), 'utf8')]);
  fs.writeFileSync(cache, bomCache);
  assert.equal(configureCodexApi({ ...f.options, nativeModels: models }).state, 'configured');
  assert.equal(fs.existsSync(cache), false);
  assert.equal(fs.readFileSync(cache + '.ccdx-qualified.bak').equals(bomCache), true);

  // 3. BOM-prefixed codex-gateway-owner.json is accepted by codexBaseUrlManaged and configureCodexApi (including restore).
  fs.writeFileSync(f.journal, Buffer.concat([bom, fs.readFileSync(f.journal)]));
  assert.equal(codexBaseUrlManaged(f.options), true);
  assert.equal(configureCodexApi(f.options).state, 'configured');
  assert.equal(configureCodexApi({ ...f.options, restore: true }).state, 'configured');
  assert.equal(f.read().openai_base_url, 'https://original.test/v1');
  assert.equal(fs.existsSync(f.journal), false);

  // 4. BOM-prefixed pending transaction journal recovers cleanly.
  const moduleUrl = new URL('../src/codex-api-config.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import fs from 'node:fs';
    import { configureCodexApi } from ${JSON.stringify(moduleUrl)};
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(f.file)}) process.exit(19);
    };
    configureCodexApi(${JSON.stringify(f.options)});
  `], { encoding: 'utf8' });
  assert.equal(child.status, 19, child.stderr);
  const pending = f.journal + '.pending';
  assert.equal(fs.existsSync(pending), true);
  fs.writeFileSync(pending, Buffer.concat([bom, fs.readFileSync(pending)]));
  assert.equal(configureCodexApi(f.options).state, 'configured');
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(f.journal), true);

  // 5. Malformed BOM-prefixed ownership journal still fails closed.
  const broken = Buffer.concat([bom, Buffer.from('{broken', 'utf8')]);
  fs.writeFileSync(f.journal, broken);
  assert.throws(() => codexBaseUrlManaged(f.options), { code: 'ccdx_codex_config_invalid' });
  assert.throws(() => configureCodexApi(f.options), { code: 'ccdx_codex_config_invalid' });
  assert.deepEqual(fs.readFileSync(f.journal), broken);
});

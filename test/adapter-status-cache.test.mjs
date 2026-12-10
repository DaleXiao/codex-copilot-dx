import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createAdapterHandler } from "../src/adapter.mjs";
import { startClaudeGateway } from "../src/claude-gateway.mjs";
import { userSettingsPath } from "../src/user-settings.mjs";

function makeTempConfigDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-adapter-status-"));
}

test("adapter status avoids redundant user-settings reads when Antigravity runtime is active", async (t) => {
  const dir = makeTempConfigDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CONFIG_HOME: dir };
  const settingsPath = userSettingsPath({ env, home: dir });
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ gemini_antigravity_enabled: true }));

  const handler = createAdapterHandler({
    env,
    dashboardOptions: { home: dir },
    codexClient: {
      chatCompletions: async () => new Response("", { status: 500 }),
      responses: async () => new Response("", { status: 500 }),
      responsesCompact: async () => new Response("", { status: 500 }),
      listModels: async () => ({ data: [] }),
      getCachedModelEndpoints: () => null,
    },
  });
  t.after(() => handler.cleanup());

  const countSettingsReads = (fn) => {
    const origOpenSync = fs.openSync;
    let reads = 0;
    fs.openSync = function patchedOpen(target, ...rest) {
      if (String(target) === settingsPath) reads++;
      return origOpenSync.call(this, target, ...rest);
    };
    try {
      return { value: fn(), reads };
    } finally {
      fs.openSync = origOpenSync;
    }
  };

  const beforeLoad = countSettingsReads(() => handler.snapshot());
  assert.deepEqual(beforeLoad.value.gemini, {
    configured: true,
    enabled: true,
    route_observed: false,
  });

  // Trigger lazy Antigravity runtime initialization via a non-routed loopback control GET
  const req = new EventEmitter();
  req.method = "GET";
  req.url = "/antigravity/v1internal:unknown";
  req.headers = { host: "127.0.0.1:2026" };
  req.socket = { remoteAddress: "127.0.0.1" };
  const res = new EventEmitter();
  res.headers = {};
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.writeHead = (code) => { res.statusCode = code; res.headersSent = true; };
  res.end = () => { res.writableEnded = true; res.writableFinished = true; res.emit("finish"); };
  await handler(req, res);
  assert.equal(res.statusCode, 400);

  const afterLoad = countSettingsReads(() => handler.snapshot());
  assert.equal(afterLoad.value.gemini.enabled, true);
  assert.equal(afterLoad.value.gemini.configured, true);
  // antigravity.snapshot() uses its own stat-cached settings reader; adapter.mjs must not perform a discarded uncached read.
  assert.equal(beforeLoad.reads, 1);
  assert.equal(afterLoad.reads, 0);

  // Corrupt config.json still produces the exact error payload.
  fs.writeFileSync(settingsPath, "{broken");
  const invalid = handler.snapshot();
  assert.deepEqual(invalid.gemini, { enabled: false, error: "ccdx_antigravity_settings_invalid" });
});

test("claude gateway classifies x-ccdx-client consistently across onRequest and usage recording", async (t) => {
  const token = "ccdx_test_" + "a".repeat(64);
  const seen = [];
  const recorded = [];
  const server = await startClaudeGateway({
    port: 0,
    apiKey: token,
    provider: {
      id: "m365",
      profileId: () => "test-profile",
      models: () => [],
      client: {
        messages: async () => Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 5, output_tokens: 3 },
        }),
      },
    },
    onRequest: info => seen.push(info.client),
    record: entry => recorded.push(entry?.client),
  });
  t.after(() => server.close());

  const cases = [
    ["claude-app", "claude_app"],
    ["claude-code", "claude_code"],
    [undefined, "claude"],
  ];
  for (const [header, expected] of cases) {
    seen.length = 0;
    recorded.length = 0;
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": token,
        ...(header ? { "x-ccdx-client": header } : {}),
      },
      body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    await response.json();
    assert.deepEqual(seen, [expected]);
    assert.deepEqual(recorded, [expected]);
  }
});

test("suggestion-mcp does not export unused runSuggestionStdio", async () => {
  const mod = await import("../src/suggestion-mcp.mjs");
  assert.equal("runSuggestionStdio" in mod, false);
});

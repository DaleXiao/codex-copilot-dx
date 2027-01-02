import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  clearResponseHistoryForTests,
  createAdapterHandler,
  startAdapter,
} from "../src/adapter.mjs";
import { ADAPTER_HEALTH_PATH } from "../src/running-adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/protocol.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { createApiNetwork } from "../src/providers/api-network.mjs";
import { apiTargetAllowed } from "../src/api-target.mjs";
import { userSettingsPath } from "../src/user-settings.mjs";
import { invokeHandler, sseResponse } from "../test-support/adapter.mjs";
import { testEnvironment } from "./helpers/environment.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const syntheticKey = "a".repeat(64);

function invoke(handler, url, body, headers = {}, remoteAddress = "127.0.0.1") {
  return invokeHandler(handler, {
    url,
    body,
    headers: { host: "127.0.0.1:2026", "content-type": "application/json", ...headers },
    remoteAddress,
    waitForFinish: true,
  });
}

async function mcpCall(handler, method, params, headers = {}) {
  const response = await invoke(handler, CCUI_MCP_PATH, { jsonrpc: "2.0", id: 1, method, params }, headers);
  return { status: response.status, body: JSON.parse(response.text) };
}

function makeFakeTransport(handler) {
  return (options, reply) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = (body) => {
      queueMicrotask(() => {
        const result = handler({ ...options, body });
        const response = new PassThrough();
        response.statusCode = result.status ?? 200;
        response.headers = { "content-type": "application/json", ...(result.headers || {}) };
        reply(response);
        response.end(typeof result.body === "string" ? result.body : JSON.stringify(result.body));
      });
    };
    return req;
  };
}

test("cold import of src/adapter.mjs and disabled traffic never load CCUI or compaction modules until demanded", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lazy-probe-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const probeScript = `
    import assert from "node:assert/strict";
    import module from "node:module";
    import { MessageChannel } from "node:worker_threads";

    const loaded = new Set();
    let flushResolve = null;
    const { port1, port2 } = new MessageChannel();
    port1.on("message", (msg) => {
      if (msg && msg.type === "flushed") {
        const resolve = flushResolve;
        flushResolve = null;
        resolve?.();
        return;
      }
      loaded.add(msg);
    });
    port1.unref();

    const flushLoader = () => new Promise((resolve) => {
      flushResolve = resolve;
      port1.postMessage({ type: "flush" });
    });

    const hookSource = \`
      let outPort;
      export function initialize(port) {
        outPort = port;
        port.on("message", (msg) => {
          if (msg && msg.type === "flush") outPort.postMessage({ type: "flushed" });
        });
      }
      export async function resolve(specifier, context, nextResolve) {
        const result = await nextResolve(specifier, context);
        if (result?.url?.startsWith("file:")) outPort?.postMessage(result.url);
        return result;
      }
    \`;
    module.register("data:text/javascript," + encodeURIComponent(hookSource), {
      parentURL: import.meta.url,
      data: port2,
      transferList: [port2],
    });

    const hasLoaded = (suffix) => [...loaded].some((url) => url.endsWith(suffix));
    const lazyModules = [
      "/src/context-compaction.mjs",
      "/src/context-compaction-plan.mjs",
      "/src/context-compaction-wire.mjs",
      "/src/ccui/assets.mjs",
      "/src/ccui/panels.mjs",
      "/src/ccui/mcp.mjs",
    ];

    const { createAdapterHandler } = await import("./src/adapter.mjs");
    const { invokeHandler } = await import("./test-support/adapter.mjs");

    await flushLoader();
    for (const suffix of lazyModules) {
      assert.equal(hasLoaded(suffix), false, "cold import must not load " + suffix);
    }

    const handler = createAdapterHandler({
      compactionKey: () => "${syntheticKey}",
      getCachedModelEndpointsFn: () => ["/responses"],
      modelRegistry: { models: { data: [{ id: "lazy-model", capabilities: { limits: { max_context_window_tokens: 16000 } } }] } },
      responsesFn: async (body) => {
        if (body.stream) {
          const completed = {
            type: "response.completed",
            response: {
              id: "resp_summary",
              status: "completed",
              model: "lazy-model",
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "lazy summary ok" }] }],
              usage: { input_tokens: 5, output_tokens: 3, input_tokens_details: { cached_tokens: 0 } },
            },
          };
          return new Response("data: " + JSON.stringify(completed) + "\\n\\n", { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({
          id: "resp_plain",
          object: "response",
          status: "completed",
          model: "lazy-model",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        });
      },
      responsesCompactFn: async () => new Response(null, { status: 404 }),
    });

    try {
      // Plain /v1/responses with CCUI disabled and non-loopback /mcp/ccui rejection must NOT load lazy modules.
      const plain = await invokeHandler(handler, {
        url: "/v1/responses",
        body: { model: "lazy-model", stream: false, input: "hello" },
        headers: { host: "127.0.0.1:2026", "content-type": "application/json", originator: "codex_desktop" },
        remoteAddress: "127.0.0.1",
        waitForFinish: true,
      });
      assert.equal(plain.status, 200);

      const deniedMcp = await invokeHandler(handler, {
        url: "/mcp/ccui",
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        headers: { host: "127.0.0.1:2026", origin: "http://127.0.0.1:2026", "content-type": "application/json" },
        remoteAddress: "127.0.0.1",
        waitForFinish: true,
      });
      assert.equal(deniedMcp.status, 403);

      await flushLoader();
      for (const suffix of lazyModules) {
        assert.equal(hasLoaded(suffix), false, "disabled traffic must not load " + suffix);
      }

      // First /v1/responses/compact request loads context-compaction and wire on demand, still without CCUI.
      const compact = await invokeHandler(handler, {
        url: "/v1/responses/compact",
        body: {
          model: "lazy-model",
          max_output_tokens: 512,
          input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "keep" }] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "history" }] },
            { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
          ],
        },
        headers: { host: "127.0.0.1:2026", "content-type": "application/json" },
        remoteAddress: "127.0.0.1",
        waitForFinish: true,
      });
      assert.equal(compact.status, 200);
      const compactData = JSON.parse(compact.text);
      assert.ok(compactData.output.some((item) => item.type === "compaction" && item.encrypted_content.startsWith("ccdx-compaction-v1:")));

      await flushLoader();
      assert.equal(hasLoaded("/src/context-compaction.mjs"), true);
      assert.equal(hasLoaded("/src/context-compaction-wire.mjs"), true);
      assert.equal(hasLoaded("/src/ccui/assets.mjs"), false);
      assert.equal(hasLoaded("/src/ccui/panels.mjs"), false);
      assert.equal(hasLoaded("/src/ccui/mcp.mjs"), false);

      // Native loopback /mcp/ccui loads CCUI modules on demand.
      const mcp = await invokeHandler(handler, {
        url: "/mcp/ccui",
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        headers: { host: "127.0.0.1:2026", "content-type": "application/json" },
        remoteAddress: "127.0.0.1",
        waitForFinish: true,
      });
      assert.equal(mcp.status, 200);
      assert.deepEqual(JSON.parse(mcp.text).result.tools, []);

      await flushLoader();
      assert.equal(hasLoaded("/src/ccui/assets.mjs"), true);
      assert.equal(hasLoaded("/src/ccui/panels.mjs"), true);
      assert.equal(hasLoaded("/src/ccui/mcp.mjs"), true);
    } finally {
      handler.cleanup?.();
      port1.close();
    }
  `;

  const result = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
    cwd: rootDir,
    env: testEnvironment(home, { CCDX_M365: "0", CCDX_AUTO_LAUNCH: "0", CCDX_DISABLE_TOKEN_DISCOVERY: "1" }),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("lazy CCUI activates cleanly when enabled, shares singleflight state, and shuts down cleanly", async (t) => {
  let turn = 0;
  let openedJob = null;
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async () => {
      turn++;
      if (turn === 1) {
        return Response.json({
          id: "resp_turn_1",
          object: "response",
          status: "completed",
          model: "gpt-6.2-sol",
          output: [{
            type: "function_call",
            call_id: "call_open_1",
            namespace: "ccui",
            name: "open_panel",
            arguments: JSON.stringify({ title: "Lazy Panel" }),
          }],
        });
      }
      const raw = `Intro\n\`\`\`ccui ${openedJob}\n{"key":"price","label":"Price","value":42}\n\`\`\`\nOutro`;
      const item = { id: "msg_2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: raw, annotations: [] }] };
      return sseResponse([
        { type: "response.output_text.delta", sequence_number: 0, item_id: "msg_2", output_index: 0, content_index: 0, delta: raw },
        { type: "response.output_text.done", sequence_number: 1, item_id: "msg_2", output_index: 0, content_index: 0, text: raw },
        { type: "response.output_item.done", sequence_number: 2, output_index: 0, item },
        { type: "response.completed", sequence_number: 3, response: { id: "resp_turn_2", status: "completed", output: [item] } },
      ]);
    },
  });
  t.after(() => {
    handler.cleanup?.();
    clearResponseHistoryForTests();
  });

  // Turn 1 hits /v1/responses BEFORE /mcp/ccui is ever called; CCUI must observe open_panel call.
  const t1 = await invoke(handler, "/v1/responses", {
    model: "gpt-6.2-sol",
    stream: false,
    input: "Show me a panel",
  }, { originator: "codex_desktop", session_id: "sess_lazy_1" });
  assert.equal(t1.status, 200);

  // Concurrent /mcp/ccui calls must share the singleflight panels store.
  const [listReply, openReply] = await Promise.all([
    mcpCall(handler, "tools/list", {}, { session_id: "sess_lazy_1" }),
    mcpCall(handler, "tools/call", { name: "open_panel", arguments: { title: "Lazy Panel" } }, { session_id: "sess_lazy_1" }),
  ]);
  assert.equal(listReply.status, 200);
  assert.ok(listReply.body.result.tools.some((tool) => tool.name === "open_panel"));
  assert.equal(openReply.status, 200);
  openedJob = openReply.body.result.structuredContent.job;
  assert.ok(openedJob);

  // Turn 2 streams updates into the opened panel and strips the protocol fence from the visible reply.
  const t2 = await invoke(handler, "/v1/responses", {
    model: "gpt-6.2-sol",
    stream: true,
    input: [
      { type: "function_call", call_id: "call_open_1", namespace: "ccui", name: "open_panel", arguments: JSON.stringify({ title: "Lazy Panel" }) },
      { type: "function_call_output", call_id: "call_open_1", output: JSON.stringify({ job: openedJob, title: "Lazy Panel" }) },
    ],
  }, { originator: "codex_desktop", session_id: "sess_lazy_1" });
  assert.equal(t2.status, 200);
  assert.doesNotMatch(t2.text, /```ccui/);

  const readReply = await mcpCall(handler, "tools/call", { name: "read_updates", arguments: { job: openedJob, since: 0 } });
  assert.equal(readReply.status, 200);
  assert.deepEqual(readReply.body.result.structuredContent, {
    patches: [{ revision: 1, key: "price", label: "Price", value: 42 }],
    status: "complete",
  });

  // Start and close a real listener cleanly with lazy CCUI/compaction never touched.
  const server = await startAdapter(0, "127.0.0.1", { log() {}, terminalActivity: null });
  try {
    const health = await fetch(`http://127.0.0.1:${server.address().port}${ADAPTER_HEALTH_PATH}`, {
      headers: { connection: "close" },
    });
    assert.equal(health.status, 200);
    await health.json();
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("lazy compaction and CCUI reject activation cleanly after handler.cleanup()", async () => {
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
    compactionKey: () => syntheticKey,
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesCompactFn: async () => new Response(null, { status: 404 }),
  });
  handler.cleanup();

  const mcpAfterClose = await invoke(handler, CCUI_MCP_PATH, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(mcpAfterClose.status, 503);

  const compactAfterClose = await invoke(handler, "/v1/responses/compact", {
    model: "gpt-5.6-sol",
    input: [{ type: "message", role: "user", content: "hi" }],
  });
  assert.equal(compactAfterClose.status, 503);
});

test("lazy compaction honors context_compaction_enabled user setting on /v1/responses/compact and inline trigger", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lazy-compact-"));
  const settingsFile = userSettingsPath({ home, env: {} });
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    clearResponseHistoryForTests();
  });

  for (const enabled of [false, true]) {
    fs.writeFileSync(settingsFile, JSON.stringify({ context_compaction_enabled: enabled }));
    let summaries = 0;
    const handler = createAdapterHandler({
      env: {},
      dashboardOptions: { home },
      compactionKey: () => syntheticKey,
      getCachedModelEndpointsFn: () => ["/responses"],
      modelRegistry: { models: { data: [{ id: "lazy-compact-model", capabilities: { limits: { max_context_window_tokens: 16000 } } }] } },
      responsesCompactFn: async () => new Response(JSON.stringify({ error: { message: "Not Found" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
      responsesFn: async (body) => {
        if (body.input?.at(-1)?.type === "compaction_trigger") {
          return new Response(null, { status: 404 });
        }
        summaries++;
        const completed = {
          type: "response.completed",
          response: {
            id: "resp_sum_" + summaries,
            status: "completed",
            model: "lazy-compact-model",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "condensed facts" }] }],
            usage: { input_tokens: 8, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
          },
        };
        return new Response("data: " + JSON.stringify(completed) + "\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    });
    try {
      const input = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "keep" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "step 1 done" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
      ];
      const compactRes = await invoke(handler, "/v1/responses/compact", {
        model: "lazy-compact-model",
        input,
        max_output_tokens: 512,
      });
      assert.equal(compactRes.status, enabled ? 200 : 404);

      const inlineRes = await invoke(handler, "/v1/responses", {
        model: "lazy-compact-model",
        stream: false,
        input: [...input, { type: "compaction_trigger" }],
        max_output_tokens: 512,
      });
      assert.equal(inlineRes.status, enabled ? 200 : 404);
      assert.equal(summaries, enabled ? 2 : 0);
    } finally {
      handler.cleanup();
    }
  }
});

test("custom API model discovery falls back to {base}/v1/models on 404 when base_url has no version segment", async (t) => {
  for (const [baseUrl, primaryPath, fallbackPath] of [
    ["https://api.example.test", "/models", "/v1/models"],
    ["https://api.example.test/", "/models", "/v1/models"],
    ["https://api.example.test/openai", "/openai/models", "/openai/v1/models"],
    ["https://api.example.test/openai/", "/openai/models", "/openai/v1/models"],
  ]) {
    const requestedPaths = [];
    let observedTargets = null;
    const provider = createApiProvider({
      config: {
        id: "api_fallback_ok",
        name: "Fallback API",
        base_url: baseUrl,
        endpoints: { responses: `${baseUrl.replace(/\/+$/, "")}/v1/responses` },
        auth_header: "bearer",
        secret_ref: "b".repeat(32),
        models: [{ id: "m-one", protocols: ["responses"] }],
      },
      env: {},
      platform: "linux",
      secrets: { get: async () => "synthetic-api-key" },
      networkFactory: async (input) => {
        observedTargets = input.targets;
        return createApiNetwork({
          ...input,
          requestImpl: makeFakeTransport((req) => {
            requestedPaths.push(req.path);
            if (req.path === primaryPath) return { status: 404, body: { error: { message: "Not Found" } } };
            if (req.path === fallbackPath) return { status: 200, body: { data: [{ id: "m-one" }, { id: "m-two" }] } };
            return { status: 500, body: { error: "unexpected path" } };
          }),
        });
      },
    });
    t.after(() => provider.close());

    const models = await provider.discover();
    assert.deepEqual(models.map((m) => m.id), ["m-one", "m-two"], baseUrl);
    assert.deepEqual(requestedPaths, [primaryPath, fallbackPath], baseUrl);
    assert.ok(observedTargets.includes(`https://api.example.test${fallbackPath}`), baseUrl);
  }
});

test("custom API model discovery paginates on the fallback {base}/v1/models URL and satisfies apiTargetAllowed", async (t) => {
  const requestedPaths = [];
  const provider = createApiProvider({
    config: {
      id: "api_fallback_page",
      name: "Paginated Fallback",
      base_url: "https://api.example.test/gateway",
      endpoints: { responses: "https://api.example.test/gateway/v1/responses" },
      auth_header: "bearer",
      secret_ref: "c".repeat(32),
      models: [{ id: "model-1", protocols: ["responses"] }],
    },
    env: {},
    platform: "linux",
    secrets: { get: async () => "synthetic-api-key" },
    networkFactory: async (input) => {
      const normalizedTargets = input.targets.map((raw) => new URL(raw).href);
      assert.equal(
        apiTargetAllowed("https://api.example.test/gateway/v1/models?after_id=model-1", normalizedTargets, "GET"),
        true,
      );
      return createApiNetwork({
        ...input,
        requestImpl: makeFakeTransport((req) => {
          requestedPaths.push(req.path);
          if (req.path === "/gateway/models") return { status: 404, body: { error: "not found" } };
          if (req.path === "/gateway/v1/models") {
            return { status: 200, body: { data: [{ id: "model-1" }], has_more: true, last_id: "model-1" } };
          }
          if (req.path === "/gateway/v1/models?after_id=model-1") {
            return { status: 200, body: { data: [{ id: "model-2" }], has_more: false } };
          }
          return { status: 500, body: { error: "unexpected" } };
        }),
      });
    },
  });
  t.after(() => provider.close());

  const models = await provider.discover();
  assert.deepEqual(models.map((m) => m.id), ["model-1", "model-2"]);
  assert.deepEqual(requestedPaths, [
    "/gateway/models",
    "/gateway/v1/models",
    "/gateway/v1/models?after_id=model-1",
  ]);
});

test("custom API model discovery does not retry on 401/403/429/500, succeeds in 1 call on 200, and stops after fallback 404", async (t) => {
  // 1. Primary 200 -> 1 call only.
  {
    const urls = [];
    const provider = createApiProvider({
      config: {
        id: "api_primary_200",
        name: "Primary OK",
        base_url: "https://api.example.test",
        endpoints: { responses: "https://api.example.test/responses" },
        auth_header: "bearer",
        secret_ref: "d".repeat(32),
        models: [{ id: "m1", protocols: ["responses"] }],
      },
      env: {},
      secrets: { get: async () => "synthetic-key" },
      networkFactory: async () => ({
        close() {},
        async fetch(url) {
          urls.push(url);
          return Response.json({ data: [{ id: "m1" }] });
        },
      }),
    });
    t.after(() => provider.close());
    const models = await provider.discover();
    assert.deepEqual(models.map((m) => m.id), ["m1"]);
    assert.deepEqual(urls, ["https://api.example.test/models"]);
  }

  // 2. Primary 401/403/429/500/503 -> NO fallback retry.
  for (const status of [401, 403, 429, 500, 503]) {
    const urls = [];
    const provider = createApiProvider({
      config: {
        id: `api_no_retry_${status}`,
        name: `Status ${status}`,
        base_url: "https://api.example.test",
        endpoints: { responses: "https://api.example.test/v1/responses" },
        auth_header: "bearer",
        secret_ref: "e".repeat(32),
        models: [{ id: "m1", protocols: ["responses"] }],
      },
      env: {},
      secrets: { get: async () => "synthetic-key" },
      networkFactory: async () => ({
        close() {},
        async fetch(url) {
          urls.push(url);
          return Response.json({ error: { message: `http ${status}` } }, {
            status,
            headers: status === 429 ? { "Retry-After": "15" } : {},
          });
        },
      }),
    });
    t.after(() => provider.close());

    await assert.rejects(provider.discover(), (error) => {
      assert.equal(error.code, `ccdx_api_catalog_http_${status}`);
      assert.equal(error.statusCode, status === 401 || status === 403 ? status : 502);
      if (status === 429) assert.equal(error.retryAfterMs, 15000);
      return true;
    });
    assert.deepEqual(urls, ["https://api.example.test/models"], `status ${status} must not retry fallback`);
  }

  // 3. Both primary /models and fallback /v1/models return 404 -> exactly 2 calls and rejects with 404 code.
  {
    const urls = [];
    const provider = createApiProvider({
      config: {
        id: "api_double_404",
        name: "Double 404",
        base_url: "https://api.example.test",
        endpoints: { responses: "https://api.example.test/v1/responses" },
        auth_header: "bearer",
        secret_ref: "f".repeat(32),
        models: [{ id: "m1", protocols: ["responses"] }],
      },
      env: {},
      secrets: { get: async () => "synthetic-key" },
      networkFactory: async () => ({
        close() {},
        async fetch(url) {
          urls.push(url);
          return Response.json({ error: { message: "missing" } }, { status: 404 });
        },
      }),
    });
    t.after(() => provider.close());

    await assert.rejects(provider.discover(), { code: "ccdx_api_catalog_http_404", statusCode: 502 });
    assert.deepEqual(urls, ["https://api.example.test/models", "https://api.example.test/v1/models"]);
  }
});

test("custom API model discovery does not fallback when base_url already ends with a version segment, respects abort signal, and stays within the 8-target cap", async (t) => {
  // 1. Versioned base_url -> no extra target and no second call on 404.
  for (const baseUrl of [
    "https://api.example.test/v1",
    "https://api.example.test/v1/",
    "https://api.example.test/openai/v1",
    "https://api.example.test/v2",
    "https://api.example.test/v1beta",
  ]) {
    const urls = [];
    let observedTargets = null;
    const provider = createApiProvider({
      config: {
        id: "api_versioned",
        name: "Versioned",
        base_url: baseUrl,
        endpoints: { responses: `${baseUrl.replace(/\/+$/, "")}/responses` },
        auth_header: "bearer",
        secret_ref: "1".repeat(32),
        models: [{ id: "m1", protocols: ["responses"] }],
      },
      env: {},
      secrets: { get: async () => "synthetic-key" },
      networkFactory: async ({ targets }) => {
        observedTargets = targets;
        return {
          close() {},
          async fetch(url) {
            urls.push(url);
            return Response.json({ error: { message: "not found" } }, { status: 404 });
          },
        };
      },
    });
    t.after(() => provider.close());

    await assert.rejects(provider.discover(), { code: "ccdx_api_catalog_http_404", statusCode: 502 });
    assert.deepEqual(urls, [`${baseUrl.replace(/\/+$/, "")}/models`], baseUrl);
    assert.equal(observedTargets.some((target) => target.endsWith("/v1/models") && target !== `${baseUrl.replace(/\/+$/, "")}/models`), false, baseUrl);
  }

  // 2. Abort signal triggered while handling primary 404 prevents the fallback request.
  {
    const controller = new AbortController();
    const urls = [];
    const provider = createApiProvider({
      config: {
        id: "api_abort_404",
        name: "Abort 404",
        base_url: "https://api.example.test",
        endpoints: { responses: "https://api.example.test/v1/responses" },
        auth_header: "bearer",
        secret_ref: "2".repeat(32),
        models: [{ id: "m1", protocols: ["responses"] }],
      },
      env: {},
      secrets: { get: async () => "synthetic-key" },
      networkFactory: async () => ({
        close() {},
        async fetch(url) {
          urls.push(url);
          const body = new ReadableStream({
            start(streamController) {
              streamController.enqueue(new TextEncoder().encode('{"error":{"message":"not found"}}'));
              streamController.close();
              controller.abort(Object.assign(new Error("cancelled"), { name: "AbortError" }));
            },
          });
          return new Response(body, { status: 404, headers: { "content-type": "application/json" } });
        },
      }),
    });
    t.after(() => provider.close());

    await assert.rejects(provider.discover({ signal: controller.signal }), { name: "AbortError" });
    assert.deepEqual(urls, ["https://api.example.test/models"]);
  }

  // 3. Full 4-protocol provider with versionless base_url stays <= 8 targets on both Linux and WinHTTP worker config.
  {
    let winWorkerTargets = null;
    const provider = createApiProvider({
      config: {
        id: "api_all_four",
        name: "All Four Protocols",
        base_url: "https://api.example.test",
        endpoints: {
          responses: "https://api.example.test/v1/responses",
          chat: "https://api.example.test/v1/chat/completions",
          messages: "https://api.example.test/v1/messages",
          gemini: "https://api.example.test/v1beta/models",
        },
        auth_header: "bearer",
        secret_ref: "3".repeat(32),
        models: [{ id: "m1", protocols: ["responses", "chat", "messages", "gemini"] }],
      },
      env: {},
      platform: "win32",
      secrets: { get: async () => "synthetic-key" },
      networkFactory: async (input) => createApiNetwork({
        ...input,
        startWindowsNetwork: async (workerOpts) => {
          winWorkerTargets = workerOpts.apiTargets;
          return {
            healthy: () => true,
            close() {},
            requestImpl: makeFakeTransport((req) => {
              if (req.path === "/v1beta/models") return { status: 200, body: { models: [] } };
              if (req.path === "/models") return { status: 404, body: { error: "missing" } };
              if (req.path === "/v1/models") return { status: 200, body: { data: [{ id: "m1" }] } };
              return { status: 500, body: { error: "unexpected" } };
            }),
          };
        },
      }),
    });
    t.after(() => provider.close());

    const discovered = await provider.discover();
    assert.deepEqual(discovered.map((m) => m.id), ["m1"]);
    assert.ok(Array.isArray(winWorkerTargets));
    assert.equal(winWorkerTargets.length, 8);
    assert.ok(winWorkerTargets.includes("https://api.example.test/models"));
    assert.ok(winWorkerTargets.includes("https://api.example.test/v1/models"));
  }
});

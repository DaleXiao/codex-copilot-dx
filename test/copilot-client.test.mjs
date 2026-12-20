import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import {
  copilotRuntimeStatus,
  createCopilotClient,
  fetchCopilotUpstream,
  getCopilotToken,
  listModels,
  resetCopilotTokenForTests,
} from "../src/copilot.mjs";
import { MAX_UPSTREAM_MODEL_CATALOG_BYTES } from "../src/http-transport.mjs";
import { createCopilotClientRuntime } from "../src/copilot-client.mjs";
import { createStreamPerformanceMetrics } from "../src/stream-performance.mjs";
import { runWithRequestContext } from "../src/request-context.mjs";
import { SOURCE_HTTP_CONTEXT } from "../src/source-response.mjs";
import { proveUpstreamNotSent, upstreamProvenNotSent } from "../src/source-transport.mjs";

function writeToken(home, name, token) {
  const filePath = path.join(home, name, "github_token");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, token, { mode: 0o600 });
  return filePath;
}

function authHeader(options) {
  return new Headers(options?.headers).get("authorization");
}

test("createCopilotClient: isolated clients keep credentials, API bases, refreshes, and model metadata separate", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-clients-"));
  const primaryPath = writeToken(home, "primary", "github_enterprise");
  const secondaryPath = writeToken(home, "secondary", "github_secondary");
  const calls = [];
  let degraded = false;
  const fetchImpl = async (url, options = {}) => {
    const target = String(url);
    const authorization = authHeader(options);
    calls.push({ target, authorization });
    if (target === "https://api.github.com/copilot_internal/v2/token") {
      const enterprise = authorization === "token github_enterprise";
      return Response.json({
        token: enterprise ? "service_enterprise" : "service_secondary",
        expires_at: Math.floor(Date.now() / 1000) + 1800,
        endpoints: { api: enterprise ? "https://enterprise.example" : "https://secondary.example" },
      });
    }
    if (target.endsWith("/models")) {
      const enterprise = target.startsWith("https://enterprise.example");
      if (enterprise && degraded) return Response.json({
        data: [{ id: "embedding-only", supported_endpoints: ["/embeddings"] }],
      });
      return Response.json({
        data: [{ id: "shared-model" }, {
          id: "shared-model",
          supported_endpoints: enterprise ? ["/responses"] : ["/chat/completions"],
        }],
      });
    }
    if (target.endsWith("/chat/completions")) {
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };

  const primary = createCopilotClient({
    profile: "codex",
    tokenPath: primaryPath,
    tokenFetchImpl: fetchImpl,
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "enterprise-user", id: 1 }),
  });
  const secondary = createCopilotClient({
    profile: "secondary",
    tokenPath: secondaryPath,
    tokenFetchImpl: fetchImpl,
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "secondary-user", id: 2 }),
  });

  const catalogs = await Promise.all([
    primary.listModels({ fetchImpl }),
    secondary.listModels({ fetchImpl }),
  ]);

  for (const result of catalogs) assert.equal(JSON.parse(result.body).data.length, 1);
  primary.cacheModelEndpoints({ data: [{ id: "shared-model", supported_endpoints: ["/responses"] }, { id: "shared-model", supported_endpoints: ["/chat/completions"] }] });

  assert.equal(primary.getApiBase(), "https://enterprise.example");
  assert.equal(secondary.getApiBase(), "https://secondary.example");
  assert.deepEqual(primary.getCachedModelEndpoints("shared-model"), ["/responses"]);
  assert.deepEqual(secondary.getCachedModelEndpoints("shared-model"), ["/chat/completions"]);
  assert.equal(primary.runtimeStatus().profile, "codex");
  assert.equal(secondary.runtimeStatus().profile, "secondary");
  degraded = true;
  await primary.listModels({ fetchImpl });
  assert.deepEqual(primary.getCachedModelEndpoints("shared-model"), ["/responses"]);

  await Promise.all([
    primary.chatCompletions({ model: "shared-model", messages: [] }, { fetchImpl }),
    secondary.chatCompletions({ model: "shared-model", messages: [] }, { fetchImpl }),
  ]);

  const chatCalls = calls.filter(({ target }) => target.endsWith("/chat/completions"));
  assert.deepEqual(chatCalls, [
    { target: "https://enterprise.example/chat/completions", authorization: "Bearer service_enterprise" },
    { target: "https://secondary.example/chat/completions", authorization: "Bearer service_secondary" },
  ]);
  assert.equal(calls.filter(({ target }) => target === "https://api.github.com/copilot_internal/v2/token").length, 2);
});

test("createCopilotClient: request fetch injection never receives the long-lived GitHub token", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-client-fetch-boundary-"));
  const tokenPath = writeToken(home, "codex", "github_enterprise");
  const tokenCalls = [];
  const upstreamCalls = [];
  const tokenFetchImpl = async (url, options = {}) => {
    tokenCalls.push({ target: String(url), authorization: authHeader(options) });
    return Response.json({
      token: "service_enterprise",
      expires_at: Math.floor(Date.now() / 1000) + 1800,
      endpoints: { api: "https://enterprise.example" },
    });
  };
  const requestFetchImpl = async (url, options = {}) => {
    const target = String(url);
    const authorization = authHeader(options);
    upstreamCalls.push({ target, authorization });
    assert.equal(target.startsWith("https://api.github.com/"), false);
    assert.equal(authorization, "Bearer service_enterprise");
    if (target.endsWith("/models")) {
      return Response.json({ data: [{ id: "gpt-test", supported_endpoints: ["/responses"] }] });
    }
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
  };
  const client = createCopilotClient({
    profile: "codex",
    tokenPath,
    tokenFetchImpl,
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "enterprise-user", id: 1 }),
  });

  await client.listModels({ fetchImpl: requestFetchImpl });
  await client.chatCompletions({ model: "gpt-test", messages: [] }, { fetchImpl: requestFetchImpl });
  await client.responses({ model: "gpt-test", input: "hello", stream: false }, { fetchImpl: requestFetchImpl });

  assert.deepEqual(tokenCalls, [{
    target: "https://api.github.com/copilot_internal/v2/token",
    authorization: "token github_enterprise",
  }]);
  assert.deepEqual(upstreamCalls.map(({ target }) => target), [
    "https://enterprise.example/models",
    "https://enterprise.example/chat/completions",
    "https://enterprise.example/responses",
  ]);
});

test("createCopilotClient: starts the upstream phase only after token and payload preparation", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-client-upstream-phase-"));
  const tokenPath = writeToken(home, "codex", "github_enterprise");
  const sequence = [];
  const client = createCopilotClient({
    profile: "codex",
    tokenPath,
    tokenFetchImpl: async () => {
      sequence.push("token");
      return Response.json({
        token: "service_enterprise",
        expires_at: Math.floor(Date.now() / 1000) + 1800,
        endpoints: { api: "https://enterprise.example" },
      });
    },
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "enterprise-user", id: 1 }),
  });

  await client.responses({ model: "gpt-test", stream: false, input: "hello" }, {
    fetchImpl: async () => {
      sequence.push("fetch");
      return Response.json({ id: "resp_phase", status: "completed", output: [] });
    },
    onUpstreamStart: () => sequence.push("upstream"),
  });

  assert.deepEqual(sequence, ["token", "upstream", "fetch"]);
});

test("Copilot Chat observes final wire bytes without including request content", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-chat-wire-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tokenPath = writeToken(home, "codex", "github_enterprise");
  const client = createCopilotClient({ profile: "codex", tokenPath, allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "enterprise-user", id: 1 }),
    tokenFetchImpl: async () => Response.json({ token: "service_enterprise",
      expires_at: Math.floor(Date.now() / 1000) + 1800, endpoints: { api: "https://enterprise.example" } }) });
  const observed = [];
  const input = { model: "gemini-4-carbon", stream: true, messages: [{ role: "user", content: "中文测试" }] };
  await runWithRequestContext({ streamPerformance: { upstreamStarted: () => {}, observeContext: value => observed.push(value) } }, () => client.chatCompletions(input, {
    fetchImpl: async (_url, init) => {
      const outgoingBytes = Buffer.byteLength(init.body);
      assert.deepEqual(observed, [{ payload_bytes: outgoingBytes }]);
      assert.equal(init.headers["Content-Length"], String(outgoingBytes));
      assert.equal(JSON.parse(init.body).stream_options.include_usage, true);
      return Response.json({ choices: [] });
    },
  }));
});

test("real POST records body written before a silent upstream times out, without retry", { timeout: 5000 }, async t => {
  const body = JSON.stringify({ model: "gemini-4-carbon", input: "测试" });
  let received, requests = 0;
  const bodyRead = new Promise(resolve => { received = resolve; });
  const server = createServer(async req => {
    requests++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received(Buffer.concat(chunks).toString());
  });
  t.after(() => { server.closeAllConnections();server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const performance = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  const streamPerformance = performance.begin("antigravity");
  streamPerformance.upstreamStarted();
  const url = `http://127.0.0.1:${server.address().port}/chat/completions`;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const result = runWithRequestContext({ streamPerformance }, () => fetchCopilotUpstream(url, {
    method: "POST", body, signal: controller.signal,
  }, { observeBodyWrite: true, retries: 0 }));
  const timeout = assert.rejects(result, { name: "AbortError" });
  assert.equal(await bodyRead, body);
  const [attempt] = streamPerformance.attemptTimings();
  assert.ok(attempt.body_sent_ms >= attempt.started_ms);
  assert.equal(attempt.headers_ms, null);
  assert.equal(attempt.http_status, null);
  controller.abort();
  await timeout;
  assert.equal(requests, 1);
  streamPerformance.finish({ failed: true, statusCode: 504 });
  assert.deepEqual(performance.snapshot().recent_requests[0].attempts, [attempt]);
});

test("createCopilotClient: bounds model catalogs before parsing or caching them", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-client-model-limit-"));
  const tokenPath = writeToken(home, "codex", "github_enterprise");
  let cancelled = false;
  const client = createCopilotClient({
    profile: "codex",
    tokenPath,
    tokenFetchImpl: async () => Response.json({
      token: "service_enterprise",
      expires_at: Math.floor(Date.now() / 1000) + 1800,
      endpoints: { api: "https://enterprise.example" },
    }),
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "enterprise-user", id: 1 }),
  });

  await assert.rejects(client.listModels({
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(MAX_UPSTREAM_MODEL_CATALOG_BYTES + 1, 0x78));
      },
      cancel() { cancelled = true; },
    }), { status: 200 }),
  }), (error) => error.statusCode === 502 && error.code === "ccdx_upstream_response_too_large");
  assert.equal(cancelled, true);
  assert.equal(client.getCachedModelEndpoints("gpt-test"), null);
});

test("createCopilotClient: non-Codex profiles require an isolated credential source", () => {
  assert.throws(
    () => createCopilotClient({ profile: "secondary" }),
    /requires an isolated tokenPath or readGithubCredentials loader/,
  );
  assert.throws(
    () => createCopilotClient({ profile: "secondary", tokenPath: "" }),
    /requires an isolated tokenPath or readGithubCredentials loader/,
  );
  assert.throws(
    () => createCopilotClient({
      profile: "secondary",
      tokenPath: "/profiles/secondary/github_token",
      allowTokenDiscovery: true,
    }),
    /cannot enable legacy token discovery/,
  );
});

test("createCopilotClient: a fail-closed isolated refresh does not disturb the primary client", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-client-failure-"));
  const primaryPath = writeToken(home, "primary", "github_enterprise");
  const secondaryPath = writeToken(home, "secondary", "github_secondary_expired");
  let primaryTokenCalls = 0;
  let secondaryTokenCalls = 0;
  const fetchImpl = async (url, options = {}) => {
    const target = String(url);
    const authorization = authHeader(options);
    if (target === "https://api.github.com/copilot_internal/v2/token") {
      if (authorization === "token github_enterprise") {
        primaryTokenCalls += 1;
        return Response.json({
          token: "service_enterprise",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://enterprise.example" },
        });
      }
      secondaryTokenCalls += 1;
      return new Response("denied", { status: 401 });
    }
    if (target === "https://enterprise.example/chat/completions") {
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };
  const primary = createCopilotClient({
    profile: "codex",
    tokenPath: primaryPath,
    tokenFetchImpl: fetchImpl,
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "enterprise-user", id: 1 }),
  });
  const secondary = createCopilotClient({
    profile: "secondary",
    tokenPath: secondaryPath,
    tokenFetchImpl: fetchImpl,
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "secondary-user", id: 2 }),
    reauthMessage: (reason) => `${reason} Reauthorize only the secondary profile.`,
  });

  await primary.chatCompletions({ model: "gpt", messages: [] }, { fetchImpl });
  await assert.rejects(
    secondary.chatCompletions({ model: "alternate", messages: [] }, { fetchImpl }),
    (error) => error.statusCode === 401 && /only the secondary profile/.test(error.message),
  );
  await primary.chatCompletions({ model: "gpt", messages: [] }, { fetchImpl });

  assert.equal(primaryTokenCalls, 1);
  assert.equal(secondaryTokenCalls, 1);
  assert.equal(primary.runtimeStatus().token_cached, true);
  assert.equal(secondary.runtimeStatus().token_cached, false);
});

test("createCopilotClient: rejects an inactive isolated credential snapshot before token exchange", async () => {
  let fetchCalls = 0;
  const secondary = createCopilotClient({
    profile: "secondary",
    tokenPath: "/profiles/secondary/github_token",
    allowTokenDiscovery: false,
    readGithubCredentials: () => ({
      configured: true,
      valid: false,
      reason: "token_metadata_mismatch",
      token: "must-not-be-used",
    }),
  });

  await assert.rejects(
    secondary.getCopilotToken({ fetchImpl: async () => { fetchCalls += 1; } }),
    (error) => error.statusCode === 401
      && /token_metadata_mismatch/.test(error.message)
      && /Reconnect the affected account/.test(error.message),
  );
  assert.equal(fetchCalls, 0);
});

test("resetCopilotTokenForTests preserves legacy model-flight cancellation semantics", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-default-reset-"));
  writeToken(home, path.join(".local", "share", "copilot-api"), "github_default");
  const fetchImpl = async (url, options = {}) => {
    const target = String(url);
    if (target.endsWith("/copilot_internal/v2/token")) {
      return Response.json({
        token: "service_default",
        expires_at: Math.floor(Date.now() / 1000) + 1800,
      });
    }
    if (target === "https://api.github.com/user") {
      return Response.json({ login: "default-user", id: 1 });
    }
    if (target.endsWith("/models")) {
      return new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason || new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };

  resetCopilotTokenForTests();
  await getCopilotToken({ home, fetchImpl });
  const pending = listModels({ fetchImpl });
  await Promise.resolve();
  assert.equal(copilotRuntimeStatus().model_list_flights, 1);
  resetCopilotTokenForTests();
  assert.equal(copilotRuntimeStatus().model_list_flights, 0);
  await assert.rejects(pending, (error) => error?.name === "AbortError");
});

test("createCopilotClient: queued chatCompletions and responses refresh expired token and apiBase after admission", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-client-queue-token-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tokenPath = writeToken(home, "codex", "github_queue");
  let clock = 1_700_000_000_000;
  let tokenVersion = 0;
  let failTokenRefresh = false;
  const seen = [];
  let gate = Promise.withResolvers();
  let paused = false;
  const sourceContext = {
    descriptor: () => ({ id: "github" }),
    scheduler: {
      run: async (_descriptor, work, meta) => {
        if (!paused) {
          paused = true;
          await gate.promise;
        }
        return work(meta.args);
      },
    },
  };
  const client = createCopilotClient({
    profile: "codex",
    tokenPath,
    now: () => clock,
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "queue-user", id: 7 }),
    tokenFetchImpl: async () => {
      if (failTokenRefresh) return new Response("unauthorized", { status: 401 });
      tokenVersion++;
      return Response.json({
        token: `service_v${tokenVersion}`,
        expires_at: Math.floor(clock / 1000) + 600,
        endpoints: { api: `https://v${tokenVersion}.copilot.example` },
      });
    },
  });
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), auth: authHeader(init) });
    return Response.json({ id: "resp_ok", status: "completed", output: [], choices: [] });
  };
  // Prime v1 token.
  assert.equal(await client.getCopilotToken(), "service_v1");
  // Enqueue a responses call while v1 is active; advance clock past v1 expiry before admission completes.
  const queuedResponses = client.responses({ model: "mai-model", stream: false, input: "hello" }, { fetchImpl, [SOURCE_HTTP_CONTEXT]: sourceContext });
  await Promise.resolve();
  clock += 700_000;
  gate.resolve();
  await queuedResponses;
  assert.deepEqual(seen.at(-1), { url: "https://v2.copilot.example/responses", auth: "Bearer service_v2" });

  // Also verify chatCompletions refreshes stale tokens post-admission.
  paused = false;
  gate = Promise.withResolvers();
  const queuedChat = client.chatCompletions({ model: "gpt-4o", stream: false, messages: [{ role: "user", content: "hi" }] }, { fetchImpl, [SOURCE_HTTP_CONTEXT]: sourceContext });
  await Promise.resolve();
  clock += 700_000;
  gate.resolve();
  await queuedChat;
  assert.deepEqual(seen.at(-1), { url: "https://v3.copilot.example/chat/completions", auth: "Bearer service_v3" });

  // A 401 token refresh failure inside post-admission responses() must preserve its 401 (never wrapped as 502).
  clock += 700_000;
  failTokenRefresh = true;
  await assert.rejects(
    client.responses({ model: "mai-model", stream: false, input: "fail" }, { fetchImpl, [SOURCE_HTTP_CONTEXT]: sourceContext }),
    error => error.statusCode === 401,
  );
});

test("createCopilotClient.responses preserves transport cause, code, proven-unsent mark, and observes body writes", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-responses-transport-meta-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tokenPath = writeToken(home, "codex", "github_meta");
  const client = createCopilotClient({
    profile: "codex",
    tokenPath,
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "meta-user", id: 9 }),
    tokenFetchImpl: async () => Response.json({
      token: "service_meta",
      expires_at: Math.floor(Date.now() / 1000) + 1800,
      endpoints: { api: "https://meta.copilot.example" },
    }),
  });
  const rootCause = Object.assign(new Error("socket reset during TLS"), { code: "ECONNRESET", syscall: "read" });
  const networkErr = proveUpstreamNotSent(Object.assign(new TypeError("fetch failed"), { cause: rootCause }));
  await assert.rejects(
    client.responses({ model: "mai-model", stream: true, input: "hi" }, {
      retries: 0,
      fetchImpl: async () => { throw networkErr; },
    }),
    error => error.statusCode === 502
      && error.code === "ccdx_api_network_unavailable"
      && error.cause === networkErr
      && error.transport?.code === "ECONNRESET"
      && upstreamProvenNotSent(error) === true,
  );

  // Verify observeBodyWrite: true is forwarded to fetchCopilotUpstream on responses().
  let capturedFetchOptions = null;
  const runtime = createCopilotClientRuntime({
    profile: "codex",
    tokenPath,
    defaultApiBase: "https://meta.copilot.example",
    parseApiBase: data => data.endpoints?.api || "https://meta.copilot.example",
    buildHeaders: () => ({}),
    getVSCodeVersion: () => "1.0.0",
    computeInitiator: () => "user",
    computeVision: () => false,
    responsesEndpointPath: () => "/responses",
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "meta-user", id: 9 }),
    tokenFetchImpl: async () => Response.json({
      token: "service_meta",
      expires_at: Math.floor(Date.now() / 1000) + 1800,
      endpoints: { api: "https://meta.copilot.example" },
    }),
    fetchCopilotUpstream: async (url, _init, opts) => {
      if (String(url).includes("/copilot_internal/v2/token")) {
        return Response.json({
          token: "service_meta",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://meta.copilot.example" },
        });
      }
      capturedFetchOptions = opts;
      return Response.json({ id: "resp_ok", status: "completed", output: [] });
    },
  });
  await runtime.responses({ model: "mai-model", stream: true, input: "check-body-sent" });
  assert.equal(capturedFetchOptions?.observeBodyWrite, true);
});

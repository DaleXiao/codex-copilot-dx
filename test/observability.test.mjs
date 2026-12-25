import { EventEmitter, once } from "node:events";
import http from "node:http";
import net from "node:net";
import { Readable } from "node:stream";
import test from "node:test";
import assert from "node:assert/strict";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createManagementHandler } from "../src/management-routes.mjs";
import { ACTIVITY_EVENTS_PATH } from "../src/activity-events.mjs";

test("client catalog runtime metadata excludes executable paths, arbitrary fields and internal-cache claims", () => {
  const payload = runtimeStatusPayload({ codexModelCatalog: { snapshot: () => ({
    client_cache_verified: true, credential: "secret-token", observed_versions: ["0.162.0", "private-path"],
    last_request: { client_version: "0.161.0", application: "ChatGPT.app", source: "bundled", matched: true,
      observed_at: "2026-10-08T00:00:00.000Z", binaryPath: "/private/secret-bin", prompt: "private-prompt" },
  }) } });
  assert.equal(payload.models.client_catalog.client_cache_verified, false);
  assert.deepEqual(payload.models.client_catalog.observed_versions, ["0.162.0"]);
  assert.equal(payload.models.client_catalog.last_request.client_version, "0.161.0");
  assert.doesNotMatch(JSON.stringify(payload), /secret-token|private-path|private-prompt|secret-bin/);
});
import {
  ADAPTER_STATUS_PATH,
  classifyAdapterRoute,
  createRequestMetrics,
  isLoopbackAddress,
  isLoopbackHostHeader,
  runtimeStatusPayload,
} from "../src/observability.mjs";

async function invoke(handler, {
  method = "GET",
  url = "/missing",
  remoteAddress = "127.0.0.1",
  headers = {},
} = {}) {
  const req = Readable.from([]);
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress };

  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.destroyed = false;
  res.writableEnded = false;
  res.writableFinished = false;
  const chunks = [];
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.writeHead = (statusCode, responseHeaders = {}) => {
    res.statusCode = statusCode;
    Object.assign(res.headers, responseHeaders);
    return res;
  };
  res.write = (chunk) => {
    chunks.push(Buffer.from(chunk));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) chunks.push(Buffer.from(chunk));
    res.writableEnded = true;
    res.writableFinished = true;
    res.emit("finish");
    return res;
  };

  await handler(req, res);
  return {
    statusCode: res.statusCode,
    headers: res.headers,
    body: Buffer.concat(chunks).toString("utf8"),
  };
}

test("request metrics use fixed protocol route buckets and complete exactly once", () => {
  let now = 100;
  const metrics = createRequestMetrics({ now: () => now });
  const finish = metrics.begin("responses");
  now = 125;
  finish({ statusCode: 200 });
  finish({ statusCode: 500 });
  const fail = metrics.begin("unknown-route");
  now = 140;
  fail({ statusCode: 503, aborted: true });

  const snapshot = metrics.snapshot();
  assert.equal(snapshot.total, 2);
  assert.equal(snapshot.completed, 2);
  assert.equal(snapshot.errors, 1);
  assert.equal(snapshot.aborted, 1);
  assert.equal(snapshot.by_route.responses.status_2xx, 1);
  assert.equal(snapshot.by_route.not_found.status_5xx, 1);
  assert.deepEqual(Object.keys(snapshot.by_route), [
    "antigravity",
    "antigravity_control",
    "responses",
    "responses_compact",
    "search",
    "models",
    "messages",
    "messages_count_tokens",
    "claude_models",
    "image_mcp",
    "images",
    "not_found",
  ]);
});

test("a failed Antigravity model stream retains its HTTP status and counts as an error", () => {
  const metrics = createRequestMetrics();
  metrics.begin("antigravity")({ statusCode: 200, modelError: true });
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.errors, 1);
  assert.equal(snapshot.by_route.antigravity.status_2xx, 1);
  assert.equal(snapshot.by_route.antigravity.errors, 1);
});

test("model activity excludes catalogs, token counting and image tool discovery and ends once", () => {
  const metrics = createRequestMetrics();
  for (const route of ["models", "messages_count_tokens", "claude_models", "image_mcp", "images", "not_found"]) metrics.begin(route);
  assert.equal(runtimeStatusPayload({ metrics }).model_activity.active, 0);
  const finish = metrics.begin("responses"), compact = metrics.begin("responses_compact"), claude = metrics.begin("messages"), search = metrics.begin("search");
  assert.equal(runtimeStatusPayload({ metrics, imageGeneration: { active: 2 } }).model_activity.active, 6);
  finish({ aborted: true });finish({ aborted: true });compact();claude();search();
  assert.equal(runtimeStatusPayload({ metrics, imageGeneration: { active: 0 } }).model_activity.active, 0);
  assert.equal(runtimeStatusPayload({ metrics, imageGeneration: { active: -1 } }).model_activity.active, null);
});

test("route classification recognizes only supported Codex routes", () => {
  assert.equal(classifyAdapterRoute("POST", "/v1/responses"), "responses");
  assert.equal(classifyAdapterRoute("POST", "/v1/responses/compact"), "responses_compact");
  assert.equal(classifyAdapterRoute("POST", "/v1/alpha/search"), "search");
  assert.equal(classifyAdapterRoute("GET", "/v1/models"), "models");
  assert.equal(classifyAdapterRoute("POST", "/mcp/image"), "image_mcp");
  assert.equal(classifyAdapterRoute("POST", "/v1/messages"), "not_found");
  assert.equal(classifyAdapterRoute("GET", "/pm-ccdx/models"), "not_found");
  assert.equal(classifyAdapterRoute("GET", "/other"), "not_found");
});

test("Antigravity generation metrics recognize both service path forms", () => {
  for (const separator of [":", "/"]) {
    for (const method of ["generateContent", "streamGenerateContent"]) {
      assert.equal(classifyAdapterRoute("POST", "/antigravity/v1internal" + separator + method), "antigravity");
    }
    assert.equal(classifyAdapterRoute("POST", "/antigravity/v1internal" + separator + "fetchAvailableModels"), "antigravity_control");
  }
  assert.equal(classifyAdapterRoute("POST","/antigravity/gateway/v1beta/models/ccdx-gemini-test:generateContent"),"antigravity");
  assert.equal(classifyAdapterRoute("GET","/antigravity/gateway/v1beta/models"),"antigravity_control");
});

test("native image status reports local zero counters without an upstream request", async () => {
  const result = await invoke(createAdapterHandler(), { url: ADAPTER_STATUS_PATH, headers: { host: "127.0.0.1:2026" } });
  const payload = JSON.parse(result.body);
  assert.equal(payload.image_generation.native, true);assert.equal(payload.image_generation.total, 0);
  assert.equal(payload.requests.by_route.image_mcp.total, 0);
  assert.equal(payload.logging.debug.enabled, false);
  assert.equal(payload.logging.usage.pending_records, 0);
});

test("loopback checks do not trust non-loopback or malformed addresses", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("127.999.0.1"), false);
  assert.equal(isLoopbackAddress("10.0.0.5"), false);
  assert.equal(isLoopbackAddress(""), false);
  assert.equal(isLoopbackHostHeader(undefined), false);
  assert.equal(isLoopbackHostHeader(null), false);
  assert.equal(isLoopbackHostHeader(""), false);
  assert.equal(isLoopbackHostHeader("127.0.0.1:2026"), true);
  assert.equal(isLoopbackHostHeader("[::1]:2026"), true);
  assert.equal(isLoopbackHostHeader("localhost:2026"), true);
  assert.equal(isLoopbackHostHeader("dashboard.example:2026"), false);
  assert.equal(isLoopbackHostHeader("bad@127.0.0.1:2026"), false);
  assert.equal(isLoopbackHostHeader("127.0.0.1:2026/path"), false);
});

test("dashboard assets serve on loopback without initializing image tools or affecting request metrics", async () => {
  const metrics = createRequestMetrics();
  const handler = createAdapterHandler({ requestMetrics: metrics });
  const request = { headers: { host: "127.0.0.1:2026" } };
  const page = await invoke(handler, { url: "/", ...request });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers["Content-Type"], /^text\/html/);
  assert.match(page.headers["Content-Security-Policy"], /default-src 'none'/);
  assert.match(page.headers["Content-Security-Policy"], /font-src 'self'/);
  assert.match(page.body, /CCDX Dashboard/);
  assert.match(page.body, /id="theme-toggle"/);
  assert.match(page.body, /data-i18n-title="activity_updates_live"/);
  for (const url of ["/inter-latin.woff2", "/geist.woff2"]) {
    const font = await invoke(handler, { url, ...request });
    assert.equal(font.statusCode, 200);
    assert.equal(font.headers["Content-Type"], "font/woff2");
    assert.equal(font.body.slice(0, 4), "wOF2");
  }
  for (const [url, type] of [["/ui.css", "text/css"], ["/theme.js", "text/javascript"], ["/language.js", "text/javascript"], ["/refresh.js", "text/javascript"], ["/status.js", "text/javascript"], ["/usage.js", "text/javascript"], ["/ui.js", "text/javascript"]]) {
    const asset = await invoke(handler, { url, ...request });
    assert.equal(asset.statusCode, 200);
    assert.match(asset.headers["Content-Type"], new RegExp(`^${type}`));
    assert.ok(asset.body.length > 0);
  }
  const dashboard = await invoke(handler, { url: "/dashboard.js", ...request });
  assert.equal(dashboard.statusCode, 200);
  assert.doesNotMatch(dashboard.body, /globalThis\.ccdxToolMachines\s*=/);
  const machine = await invoke(handler, { url: "/tool-activity-machines.js", ...request });
  assert.equal(machine.statusCode, 200);
  assert.match(machine.body, /globalThis\.ccdxToolMachines\s*=/);
  assert.doesNotMatch(dashboard.body, /globalThis\.ccdxToolArm\s*=/);
  const arm = await invoke(handler, { url: "/tool-activity-arm.js", ...request });
  assert.equal(arm.statusCode, 200);
  assert.match(arm.body, /globalThis\.ccdxToolArm\s*=/);
  assert.doesNotMatch(dashboard.body, /globalThis\.ccdxToolWarehouse\s*=/);
  assert.doesNotMatch(dashboard.body, /function mountClient\(/);
  const warehouse = await invoke(handler, { url: "/tool-activity-warehouse.js", ...request });
  assert.equal(warehouse.statusCode, 200);
  assert.match(warehouse.body, /globalThis\.ccdxToolWarehouse\s*=/);
  const delivery = await invoke(handler, { url: "/tool-activity-delivery.js", ...request });
  assert.equal(delivery.statusCode, 200);
  assert.match(delivery.body, /globalThis\.ccdxToolDelivery\s*=/);
  assert.doesNotMatch(dashboard.body, /globalThis\.ccdxToolLoader\s*=/);
  const loader = await invoke(handler, { url: "/tool-activity-loader.js", ...request });
  assert.equal(loader.statusCode, 200);
  assert.match(loader.body, /globalThis\.ccdxToolLoader\s*=/);
  const head = await invoke(handler, { method: "HEAD", url: "/", ...request });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, "");
  const poster = await invoke(handler, { url: "/tool-activity-robot.webp", ...request });
  assert.equal(poster.statusCode, 200);
  assert.equal(poster.headers["Content-Type"], "image/webp");
  assert.ok(Number(poster.headers["Content-Length"]) > 0);
  assert.ok(poster.headers.ETag);
  const posterHead = await invoke(handler, { method: "HEAD", url: "/tool-activity-robot.webp", ...request });
  assert.equal(posterHead.statusCode, 200);
  assert.equal(posterHead.headers["Content-Length"], poster.headers["Content-Length"]);
  assert.equal(posterHead.body, "");
  const posterCached = await invoke(handler, { url: "/tool-activity-robot.webp", headers: { ...request.headers, "if-none-match": poster.headers.ETag } });
  assert.equal(posterCached.statusCode, 304);
  assert.equal(posterCached.body, "");
  assert.equal(metrics.snapshot().total, 0);
  const snapshot = await invoke(handler, { url: ADAPTER_STATUS_PATH, ...request });
  assert.equal(JSON.parse(snapshot.body).image_generation.native, true);assert.equal(JSON.parse(snapshot.body).image_generation.total, 0);
  assert.equal(JSON.parse(snapshot.body).requests.total, 0);
});

test("dashboard and local status reject LAN clients and hostile Host headers", async () => {
  const handler = createAdapterHandler();
  for (const url of ["/", "/ui.css", "/theme.js", "/language.js", "/refresh.js", "/status.js", "/usage.js", "/ui.js", "/tool-activity-arm.js", "/tool-activity-loader.js"]) {
    const lan = await invoke(handler, { url, remoteAddress: "10.0.0.5", headers: { host: "127.0.0.1:2026" } });
    const rebinding = await invoke(handler, { url, headers: { host: "dashboard.example:2026" } });
    assert.equal(lan.statusCode, 403);
    assert.equal(rebinding.statusCode, 403);
  }
  const rebindingStatus = await invoke(handler, { url: ADAPTER_STATUS_PATH, headers: { host: "dashboard.example:2026" } });
  assert.equal(rebindingStatus.statusCode, 403);
  const rebindingCache = await invoke(handler, { url: "/_ccdx/cache", headers: { host: "dashboard.example:2026" } });
  assert.equal(rebindingCache.statusCode, 403);
});

test("runtime status exposes only bounded Codex client and model health", () => {
  const codexClient = {
    runtimeStatus: () => ({
      token_cached: true,
      token_expires_in_ms: 90_000,
      token_refresh_in_flight: false,
      token_refresh_backoff_ms: 0,
      account_bound: true,
      upstream_host: "api.githubcopilot.com",
      model_endpoint_cache_entries: 4,
      model_list_flights: 1,
      token: "secret-token",
      login: "secret-login",
      credential_path: "/private/token",
    }),
  };
  const payload = runtimeStatusPayload({
    codexClient,
    codexModelRegistry: {
      source: "live",
      models: { data: [{ id: "gpt-a" }, { id: "gpt-b" }] },
      cache_path: "/private/models",
    },
  });

  assert.deepEqual(payload.routing, { responses: "codex" });
  assert.deepEqual(Object.keys(payload.profiles), ["codex"]);
  assert.deepEqual(payload.models, { source: "live", models: 2 });
  assert.strictEqual(payload.copilot, payload.profiles.codex.client);
  assert.strictEqual(payload.models, payload.profiles.codex.models);
  const serialized = JSON.stringify(payload);
  for (const secret of ["secret-token", "secret-login", "/private/token", "/private/models"]) {
    assert.equal(serialized.includes(secret), false);
  }
});

test("runtime status exposes bounded model-cache refresh diagnostics", () => {
  const savedAtMs = Date.now() - 5000;
  const payload = runtimeStatusPayload({
    codexModelRegistry: {
      source: "cache",
      models: { data: [{ id: "gpt-a" }] },
      cacheState: "stale",
      cacheSavedAtMs: savedAtMs,
      refreshInFlight: true,
      generation: 3,
      lastError: "Copilot models returned HTTP 503",
      lastErrorAtMs: savedAtMs + 1000,
    },
  });

  assert.equal(payload.models.cache_state, "stale");
  assert.equal(payload.models.cache_age_ms >= 5000, true);
  assert.equal(payload.models.refresh_in_flight, true);
  assert.equal(payload.models.generation, 3);
  assert.equal(payload.models.last_error, "Copilot models returned HTTP 503");
  assert.equal(payload.models.last_error_at_ms, savedAtMs + 1000);
});

test("runtime status is loopback-only, owns request ids, and excludes its probes from metrics", async () => {
  const metrics = createRequestMetrics();
  const handler = createAdapterHandler({ requestMetrics: metrics });
  const missing = await invoke(handler, {
    headers: { "x-request-id": "caller-value-is-not-trusted" },
  });
  assert.equal(missing.statusCode, 404);
  assert.match(missing.headers["X-Request-Id"], /^[a-f0-9-]{36}$/);
  assert.notEqual(missing.headers["X-Request-Id"], "caller-value-is-not-trusted");

  const local = await invoke(handler, { url: ADAPTER_STATUS_PATH, headers: { host: "127.0.0.1:2026" } });
  assert.equal(local.statusCode, 200);
  assert.equal(local.headers["Cache-Control"], "no-store");
  const payload = JSON.parse(local.body);
  assert.equal(payload.requests.total, 1);
  assert.equal(payload.requests.by_route.not_found.status_4xx, 1);
  assert.equal(typeof payload.process.rss_bytes, "number");
  assert.equal(typeof payload.stream_performance.by_route.responses.ttft_ms.samples, "number");
  assert.equal(Object.hasOwn(payload.copilot, "token"), false);
  assert.deepEqual(Object.keys(payload.profiles), ["codex"]);
  assert.deepEqual(payload.routing, { responses: "codex" });

  const remote = await invoke(handler, {
    url: ADAPTER_STATUS_PATH,
    remoteAddress: "10.0.0.5",
    headers: { host: "127.0.0.1:2026", "x-forwarded-for": "127.0.0.1" },
  });
  assert.equal(remote.statusCode, 403);
  assert.deepEqual(JSON.parse(remote.body), { error: "Runtime status is available only from loopback" });
  assert.equal(metrics.snapshot().total, 1);
});

test("summary status bypasses provider and stream diagnostics while matching the full projection", async () => {
  let snapshots = 0;
  const metrics = createRequestMetrics();
  const finish = metrics.begin("responses");
  const handler = createAdapterHandler({
    requestMetrics: metrics,
    providerRuntime: { snapshot() { snapshots++;return { codex_provider: "github" }; } },
  });
  const headers = { host: "127.0.0.1:2026" };
  try {
    const summary = JSON.parse((await invoke(handler, { url: ADAPTER_STATUS_PATH + "?scope=summary", headers })).body);
    assert.equal(snapshots, 0);
    const full = JSON.parse((await invoke(handler, { url: ADAPTER_STATUS_PATH, headers })).body);
    assert.equal(snapshots, 1);
    assert.equal(summary.model_activity.active, 1);
    assert.deepEqual(summary, Object.fromEntries(Object.keys(summary).map(key =>
      [key, key === "scope" || key === "uptime_ms" ? summary[key] : full[key]])));
  } finally {
    finish();handler.cleanup?.();
  }
});

async function rawHttp10Request(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    socket.setTimeout(5000, () => socket.destroy(new Error("Timed out waiting for the HTTP/1.0 response")));
    const chunks = [];
    socket.on("data", chunk => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const splitIndex = text.indexOf("\r\n\r\n");
      const head = splitIndex === -1 ? text : text.slice(0, splitIndex);
      const body = splitIndex === -1 ? "" : text.slice(splitIndex + 4);
      const statusLine = head.split("\r\n")[0] || "";
      const match = /^HTTP\/\d\.\d\s+(\d{3})\b/.exec(statusLine);
      resolve({ statusCode: match ? Number(match[1]) : 0, statusLine, head, body });
    });
  });
}

test("HTTP/1.0 loopback requests without a Host header are rejected across management, inference, image, and health routes", async t => {
  const pacUrl = "http://127.0.0.1:23456/proxy.pac";
  const handler = createAdapterHandler({
    nativePredictionPac: () => pacUrl,
    listModelsFn: async () => ({ status: 200, body: JSON.stringify({ data: [{ id: "gpt-fixture" }] }) }),
    imagesEnabled: () => true,
    imagesAllowed: () => true,
    imageModels: () => [{ id: "gpt-image-1.5", editing: true }],
  });
  const server = http.createServer(handler);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    handler.cleanup?.();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();

  for (const [label, raw] of [
    ["GET /_ccdx/status", "GET /_ccdx/status HTTP/1.0\r\n\r\n"],
    [`GET ${ACTIVITY_EVENTS_PATH}`, `GET ${ACTIVITY_EVENTS_PATH} HTTP/1.0\r\n\r\n`],
    ["GET /_ccdx/cache", "GET /_ccdx/cache HTTP/1.0\r\n\r\n"],
    ["POST /_ccdx/cache", "POST /_ccdx/cache HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: 18\r\n\r\n{\"action\":\"clean\"}"],
    ["GET /", "GET / HTTP/1.0\r\n\r\n"],
    ["GET /_ccdx/ui/context", "GET /_ccdx/ui/context HTTP/1.0\r\nX-CCDX-Dashboard: 1\r\n\r\n"],
    ["GET /v1/models", "GET /v1/models HTTP/1.0\r\n\r\n"],
    ["POST /v1/responses", "POST /v1/responses HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}"],
    ["POST /v1/responses/compact", "POST /v1/responses/compact HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}"],
    ["POST /v1/images/generations", "POST /v1/images/generations HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}"],
  ]) {
    const response = await rawHttp10Request(port, raw);
    assert.equal(response.statusCode, 403, `${label}: expected 403, got ${response.statusLine} ${response.body}`);
  }

  const healthNoHost = await rawHttp10Request(port, "GET /_ccdx/health HTTP/1.0\r\n\r\n");
  assert.equal(healthNoHost.statusCode, 403, healthNoHost.body);
  assert.equal(healthNoHost.body.includes("native_prediction_pac"), false);
  assert.equal(healthNoHost.body.includes(pacUrl), false);

  const healthWithHost = await rawHttp10Request(port, `GET /_ccdx/health HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  assert.equal(healthWithHost.statusCode, 200, healthWithHost.body);
  assert.equal(JSON.parse(healthWithHost.body).native_prediction_pac, pacUrl);

  const statusWithHost = await rawHttp10Request(port, `GET /_ccdx/status HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  assert.equal(statusWithHost.statusCode, 200, statusWithHost.body);

  const cacheWithHost = await rawHttp10Request(port, `GET /_ccdx/cache HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  assert.equal(cacheWithHost.statusCode, 200, cacheWithHost.body);

  // Also verify createManagementHandler directly omits native_prediction_pac on /_ccdx/health without a loopback Host header.
  const management = createManagementHandler({ nativePredictionPac: () => pacUrl });
  const directNoHost = await invoke((req, res) => management(req, res, "/_ccdx/health"), { url: "/_ccdx/health", headers: {} });
  assert.equal(directNoHost.statusCode, 200);
  const directNoHostBody = JSON.parse(directNoHost.body);
  assert.equal(Object.hasOwn(directNoHostBody, "native_prediction_pac"), false);
  const directWithHost = await invoke((req, res) => management(req, res, "/_ccdx/health"), { url: "/_ccdx/health", headers: { host: "127.0.0.1:2026" } });
  assert.equal(directWithHost.statusCode, 200);
  assert.equal(JSON.parse(directWithHost.body).native_prediction_pac, pacUrl);
});

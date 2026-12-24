import { test } from "node:test";
import assert from "node:assert/strict";
import { formatAdapterStatus, readAdapterStatus } from "../src/cli-status.mjs";

test("native prediction status does not equate an observed route with visible suggestions", () => {
  const output = formatAdapterStatus({ data: statusPayload({ client_integrations: {
    prediction: { configured: true, bridge: "running", client_route: "observed" },
  } }) });
  assert.match(output, /running/);assert.match(output, /observed/);assert.match(output, /unknown/i);
});

test("status distinguishes image outcomes from input optimization and reports logging pressure", () => {
  const output = formatAdapterStatus({ baseUrl: "http://127.0.0.1:2026", data: statusPayload({
    image_generation: { active: 1, succeeded: 4, failed: 2, busy: 1, cancelled: 3, delivery_failures: 1 },
    http_errors: { total: 3, by_category: { inference: 1, capability: 2, protocol: 0, route: 0, other: 0 },
      actionable_recent: [{ http_status: 400, model: "gpt-unselected", code: "ccdx_api_model_unavailable", reason: "ccdx_model_not_selected", origin: "client_validation", upstream_attempts: 0 }] },
    logging: { usage: { pending_records: 2, pending_bytes: 100, dropped_records: 3, write_failures: 1 }, debug: { enabled: false } },
  }) });
  assert.match(output, /Image generation: 1 active, 4 succeeded, 2 failed \(1 busy\), 3 cancelled, 1 delivery failures/);
  assert.match(output, /\[WARN\]\s+Usage logging: 2 pending.*3 dropped, 1 write failures/);
  assert.doesNotMatch(output, /Debug logging/);
  assert.match(output, /1 generation, 2 capability\/access/);
  assert.match(output, /reason=ccdx_model_not_selected/);
});

function statusPayload(overrides = {}) {
  return {
    ok: true,
    name: "codex-copilot-dx",
    version: "0.5.0",
    pid: 1234,
    uptime_ms: 125000,
    process: { rss_bytes: 220 * 1024 * 1024, heap_used_bytes: 145 * 1024 * 1024 },
    requests: { total: 20, active: 1, completed: 19, errors: 2, aborted: 1, status_4xx: 2, status_5xx: 0 },
    stream_performance: {
      by_route: {
        responses: {
          ttft_ms: { avg: 1605.8, samples: 12 },
          tpot_us: { avg: 5621.6, samples: 11, unit: "us" },
          output_tokens_per_second: { avg: 177.9, samples: 11, unit: "token/s" },
        },
      },
    },
    admission: { activeRequests: 1, queued: 0, rejected: 0, timedOut: 0, waitMsAvg: 0 },
    response_history: { entries: 116, bytes: 64 * 1024 * 1024, evicted: 89 },
    image_optimization: {
      cache_entries: 5,
      cache_bytes: 380000,
      cache_max_bytes: 64 * 1024 * 1024,
      cache_hits: 476,
      cache_misses: 4,
    },
    image_history_pressure: {
      active_recovery_trees: 1,
      adapted_requests: 7,
      historical_images_omitted: 42,
      timeouts_recorded: 2,
    },
    copilot: { token_cached: true, token_expires_in_ms: 90000 },
    models: { models: 42 },
    limits: {
      max_body_bytes: 64 * 1024 * 1024,
      max_decoded_body_bytes: 128 * 1024 * 1024,
      max_upstream_body_bytes: 30 * 1024 * 1024,
      max_codex_raw_body_bytes: 128 * 1024 * 1024,
      response_history_max_bytes: 64 * 1024 * 1024,
    },
    ...overrides,
  };
}

test("readAdapterStatus: reads the loopback status endpoint once", async () => {
  const calls = [];
  const data = statusPayload();
  const result = await readAdapterStatus({
    host: "::1",
    port: 4321,
    timeoutMs: 100,
    fetchImpl: async (...args) => {
      calls.push(args);
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  assert.equal(result.baseUrl, "http://[::1]:4321");
  assert.deepEqual(result.data, data);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "http://[::1]:4321/_ccdx/status");
  assert.equal(calls[0][1].redirect, "error");
  assert.equal(calls[0][1].headers.Accept, "application/json");
});

test("formatAdapterStatus: summarizes runtime health with invocation-aware identity", () => {
  const output = formatAdapterStatus({
    baseUrl: "http://127.0.0.1:2026",
    data: statusPayload(),
  }, { commandName: "codex-copilot-dx" });

  assert.match(output, /^codex-copilot-dx status/m);
  assert.match(output, /Adapter 0\.5\.0.*PID 1234.*uptime 2m 5s/);
  assert.match(output, /19\/20 completed, 1 active, 2 4xx, 0 5xx, 1 aborted/);
  assert.match(output, /TTFT avg 1605\.8ms \(12 samples\), output avg 177\.9token\/s/);
  assert.match(output, /Conversation buffer: 64\.0MiB \/ 64\.0MiB, 116 entries, 89 evicted/);
  assert.match(output, /Image cache: 5 entries, 99\.2% hits/);
  assert.match(output, /Visual history: 1 recovery trees, 7 adapted requests, 42 older images omitted, 2 timeouts/);
  assert.match(output, /Models: 42 total; Copilot token cached/);
  assert.match(output, /request body 64\.0MiB, decoded body 128\.0MiB, Copilot outbound 30\.0MiB, Codex compressed 128\.0MiB/);
  assert.doesNotMatch(output, /Profiles:|Routing:/);
});

test("formatAdapterStatus: reports model terminal outcomes separately from HTTP status", () => {
  const payload = statusPayload();
  payload.stream_performance.by_route.responses.terminal_outcomes = {
    totals: { completed: 12, incomplete: 2, failed: 1, cancelled: 3, unknown: 0 },
  };
  const output = formatAdapterStatus({ baseUrl: "http://127.0.0.1:2026", data: payload });
  assert.match(output, /Model outcomes: 12 completed, 2 incomplete, 1 failed, 3 cancelled/);
  assert.match(output, /19\/20 completed, 1 active, 2 4xx/);
});

test("formatAdapterStatus: aggregates model outcomes across all routes including Antigravity and shows Antigravity stream speed", () => {
  const payload = statusPayload();
  payload.stream_performance.by_route.responses.terminal_outcomes = {
    totals: { completed: 0, incomplete: 0, failed: 0, cancelled: 0, unknown: 0 },
  };
  payload.stream_performance.by_route.antigravity = {
    ttft_ms: { avg: 2400.5, samples: 8 },
    output_tokens_per_second: { avg: 68.4, samples: 7, unit: "token/s" },
    terminal_outcomes: {
      totals: { completed: 18, incomplete: 1, failed: 2, cancelled: 0, unknown: 0 },
    },
  };
  const output = formatAdapterStatus({ baseUrl: "http://127.0.0.1:2026", data: payload });
  assert.match(output, /Model outcomes: 18 completed, 1 incomplete, 2 failed, 0 cancelled, 0 without terminal/);
  assert.match(output, /Antigravity stream: TTFT avg 2400\.5ms \(8 samples\), output avg 68\.4token\/s \(7 samples; gateway estimate\)/);
});

test("formatAdapterStatus: warns about history pressure without calling markers failed requests", () => {
  const output = formatAdapterStatus({ baseUrl: "http://127.0.0.1:2026", data: statusPayload({
    response_history: {
      entries: 25, bytes: 63 * 1024 * 1024, evicted: 256,
      tree_count: 3, largest_tree_bytes: 40 * 1024 * 1024,
      lookup_misses: 2, evicted_lookup_misses: 1,
    },
  }) });
  assert.match(output, /256 evicted ID markers/);
  assert.match(output, /History near limit/);
  assert.match(output, /largest tree 40\.0MiB across 3 trees/);
  assert.match(output, /2 lookup misses, 1 for evicted IDs/);
});

test("formatAdapterStatus: summarizes the Codex profile and Responses routing when available", () => {
  const output = formatAdapterStatus({
    baseUrl: "http://127.0.0.1:2026",
    data: statusPayload({
      profiles: {
        codex: {
          mode: "legacy",
          client: { token_cached: true, token_expires_in_ms: 90_000 },
          models: { source: "live", models: 42 },
        },
        claude: {
          mode: "isolated",
          client: { token_cached: true, token_expires_in_ms: 90_000 },
          models: { source: "legacy", models: 8 },
        },
      },
      routing: { responses: "codex", messages: "claude" },
      requests: {
        total: 10,
        completed: 10,
        by_route: {
          responses: { total: 4, active: 1, errors: 1 },
          pm_models: { total: 2, active: 0, errors: 0 },
          pm_chat_completions: { total: 4, active: 1, errors: 1 },
        },
      },
    }),
  });

  assert.match(output, /Profile: Codex legacy: token cached \(1m 30s remaining\), 42 models \(live\)/);
  assert.match(output, /Routing: \/v1\/responses -> Codex/);
  assert.doesNotMatch(output, /Claude|\/v1\/messages|PM relay/);
});

test("formatAdapterStatus: warns when the running adapter is older than the CLI", () => {
  const output = formatAdapterStatus({
    baseUrl: "http://127.0.0.1:2026",
    data: statusPayload({ version: "0.4.44" }),
  }, { cliVersion: "0.5.0" });

  assert.match(output, /\[WARN\]\s+Adapter 0\.4\.44.*this CLI is 0\.5\.0.*stop the running adapter before switching versions/);
});

test("formatAdapterStatus: tolerates absent optional metrics", () => {
  const output = formatAdapterStatus({
    baseUrl: "http://127.0.0.1:2026",
    data: statusPayload({
      process: undefined,
      requests: undefined,
      stream_performance: undefined,
      admission: undefined,
      response_history: undefined,
      image_optimization: undefined,
      image_history_pressure: undefined,
      copilot: undefined,
      models: undefined,
      limits: undefined,
    }),
  });

  assert.match(output, /Requests: n\/a\/n\/a completed/);
  assert.match(output, /TTFT avg n\/a \(n\/a samples\), output avg n\/a/);
  assert.match(output, /Memory: RSS n\/a, heap n\/a/);
  assert.match(output, /Copilot token not cached/);
});

test("formatAdapterStatus: reports recent response.failed diagnostics without terminal injection", () => {
  const output = formatAdapterStatus({
    baseUrl: "http://127.0.0.1:2026",
    data: {
      ok: true,
      name: "codex-copilot-dx",
      version: "0.7.8",
      pid: 1,
      response_failures: {
        total: 2,
        retried: 1,
        recent: [{
          model: "gpt-5.6-sol\u001b[31m",
          code: "invalid_request_body",
          message: "Encrypted content rejected\nsecond line",
          retried: true,
          retry_policy: "encrypted-replay-rejected",
        }],
      },
    },
  }, { cliVersion: "0.7.8" });

  assert.match(output, /Response failures: 2 observed, 1 compatibility retries/);
  assert.match(output, /gpt-5\.6-sol invalid_request_body: Encrypted content rejected second line/);
  assert.doesNotMatch(output, /\u001b\[31m/);
});

test("readAdapterStatus: reports HTTP, JSON, protocol, connection, and timeout failures", async (t) => {
  await t.test("HTTP", async () => {
    await assert.rejects(
      readAdapterStatus({ fetchImpl: async () => new Response("forbidden", { status: 403 }) }),
      /returned HTTP 403/,
    );
  });

  await t.test("invalid JSON", async () => {
    await assert.rejects(
      readAdapterStatus({ fetchImpl: async () => new Response("not-json", { status: 200 }) }),
      /returned invalid JSON/,
    );
  });

  await t.test("incompatible payload", async () => {
    await assert.rejects(
      readAdapterStatus({
        fetchImpl: async () => new Response(JSON.stringify({ ok: true, name: "other", version: "1", pid: 1 })),
      }),
      /incompatible status payload/,
    );
  });

  await t.test("not running", async () => {
    const error = new Error("fetch failed", { cause: { code: "ECONNREFUSED" } });
    await assert.rejects(
      readAdapterStatus({ fetchImpl: async () => { throw error; } }),
      /adapter is not running/,
    );
  });

  await t.test("timeout", async () => {
    const fetchImpl = async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    await assert.rejects(
      readAdapterStatus({ timeoutMs: 5, fetchImpl }),
      /timed out after 5ms/,
    );
  });
});

// One installed native Codex, synthetic source only: verifies HTTP 400/413/422
// context-overflow translation to SSE response.failed triggers ContextWindowExceeded
// without wasted retries and enables automatic pre-turn compaction recovery, while
// preserving content-policy rejection precedence. No user profile or live calls.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createAdapterHandler } from "../src/adapter.mjs";
import { buildCodexModelResponse } from "../src/codex-model-catalog.mjs";
import { createContextCompactionService } from "../src/context-compaction.mjs";
import { testEnvironment } from "../test/helpers/environment.mjs";

const binary = process.argv[2] === "--codex" && process.argv[3];
assert.ok(binary && path.isAbsolute(binary), "Use --codex /absolute/path");

const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-native-ctx-overflow-"));
const fact = "RETAINED_OVERFLOW_RECOVERY_FACT";
const env = testEnvironment(directory, {
  CODEX_HOME: directory,
  XDG_CONFIG_HOME: path.join(directory, "settings"),
  CCDX_DISABLE_USAGE: "1",
  HTTP_PROXY: "http://127.0.0.1:1",
  HTTPS_PROXY: "http://127.0.0.1:1",
  NO_PROXY: "127.0.0.1,localhost",
});
const wait = async (promise, label, timeout = 25000) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(label + " timed out")), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

let child;
let server;
let handler;
let sequence = 0;
let realCalls = 0;
let compactRequests = 0;
let summaryCalls = 0;
const attemptsByCase = new Map();

globalThis.fetch = async () => {
  realCalls++;
  throw Error("Live source calls forbidden");
};

const streamReply = (model, text) => {
  const id = "resp_overflow_replay_" + ++sequence;
  const item = {
    type: "message",
    id: "msg_" + sequence,
    role: "assistant",
    phase: "final_answer",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const response = {
    id,
    object: "response",
    model,
    status: "completed",
    output: [item],
    usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
  };
  return new Response(
    [
      { type: "response.created", response: { ...response, output: [], status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ]
      .map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
};

const chatStreamReply = (model, text) => new Response(
  [
    `data: ${JSON.stringify({ id: "chatcmpl_" + ++sequence, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "chatcmpl_" + sequence, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join(""),
  { status: 200, headers: { "content-type": "text/event-stream" } },
);

const noteAttempt = (key) => {
  attemptsByCase.set(key, (attemptsByCase.get(key) || 0) + 1);
};

const watchdog = setTimeout(() => {
  console.error("Native context-overflow replay exceeded its bounded deadline");
  process.exit(124);
}, 90000);
watchdog.unref();

try {
  const bundled = JSON.parse(execFileSync(binary, ["debug", "models", "--bundled"], {
    env,
    encoding: "utf8",
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
  }));
  const registry = {
    models: {
      data: [
        { id: "gpt-5.5", model_picker_enabled: true, policy: { state: "enabled" }, supported_endpoints: ["/responses"], capabilities: { type: "chat", limits: { max_context_window_tokens: 128000 } } },
        { id: "gemini-4-carbon", vendor: "Google", model_picker_enabled: true, policy: { state: "enabled" }, supported_endpoints: ["/chat/completions"], capabilities: { type: "chat", supports: { reasoning_effort: ["low", "high"] }, limits: { max_context_window_tokens: 128000 } } },
      ],
    },
  };
  const compaction = createContextCompactionService({ recordUsageFn() {} });

  let mode = "ok";
  let compactMode = "404";
  let recoveredAfterCompaction = false;
  let recoveredFromCopilotPromptLimit = false;
  const responsesSource = async (body) => {
    if (body.input.some((item) => item.type === "compaction_trigger")) {
      compactRequests++;
      if (compactMode === "copilot_prompt_limit") {
        return Response.json({
          error: {
            code: "model_max_prompt_tokens_exceeded",
            message: "prompt token count of 1118193 exceeds the limit of 872000",
          },
        }, { status: 400 });
      }
      return Response.json({ error: { code: "unsupported_compaction" } }, { status: 400 });
    }
    if (body.instructions?.startsWith("Compress the quoted")) {
      summaryCalls++;
      assert.match(JSON.stringify(body.input), new RegExp(fact));
      return streamReply(body.model, "Continuation summary: " + fact);
    }
    noteAttempt(mode);
    if (mode === "copilot_400_window") {
      return new Response(JSON.stringify({
        error: {
          message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
          code: "invalid_request_body",
        },
      }), {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8", "x-request-id": "req-copilot-400-window" },
      });
    }
    if (mode === "copilot_400_prompt_limit") {
      return new Response(JSON.stringify({
        error: {
          message: "prompt token count of 1118193 exceeds the limit of 872000",
          code: "model_max_prompt_tokens_exceeded",
        },
      }), {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8", "x-request-id": "req-copilot-400-limit" },
      });
    }
    if (mode === "sse_malformed_error") {
      return new Response(
        `event: error\ndata: ${JSON.stringify({
          type: "error",
          sequence_number: 1,
          code: "model_max_prompt_tokens_exceeded",
          message: "prompt token count of 1118193 exceeds the limit of 872000",
          plan_type: 42,
          resets_at: "soon",
        })}\n\n`,
        {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-request-id": "req-sse-malformed-error" },
        },
      );
    }
    if (mode === "sse_malformed_failed") {
      return new Response(
        `event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          sequence_number: 1,
          response: {
            id: "resp_malformed_failed",
            object: "response",
            status: "failed",
            model: body.model,
            output: [],
            error: {
              type: 123,
              code: "context_length_exceeded",
              message: "Your input exceeds the context window of this model.",
              plan_type: 42,
              resets_at: "soon",
            },
          },
        })}\n\n`,
        {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-request-id": "req-sse-malformed-failed" },
        },
      );
    }
    if (mode === "http_413_overflow") {
      return new Response(JSON.stringify({
        error: {
          code: "context_window_exceeded",
          message: "Prompt exceeds maximum context length",
        },
      }), {
        status: 413,
        headers: { "content-type": "application/json", "x-request-id": "req-http-413" },
      });
    }
    if (mode === "http_422_overflow") {
      return new Response(JSON.stringify({
        error: {
          code: "invalid_request_body",
          message: "Your input exceeds the context window of this model.",
        },
      }), {
        status: 422,
        headers: { "content-type": "application/json", "x-request-id": "req-http-422" },
      });
    }
    if (mode === "policy_prompt_too_long") {
      return new Response(JSON.stringify({
        error: {
          type: "invalid_request_error",
          message: "Your request was rejected by the content policy. The prompt is too long to scan safely.",
        },
      }), {
        status: 400,
        headers: { "content-type": "application/json", "x-request-id": "req-policy-400" },
      });
    }
    if (mode === "recover_after_overflow") {
      assert.match(JSON.stringify(body.input), new RegExp(fact));
      recoveredAfterCompaction = true;
      return streamReply(body.model, "RECOVERED_OK " + fact);
    }
    if (mode === "recover_from_copilot_prompt_limit") {
      assert.match(JSON.stringify(body.input), new RegExp(fact));
      recoveredFromCopilotPromptLimit = true;
      return streamReply(body.model, "RECOVERED_PROMPT_LIMIT_OK " + fact);
    }
    return streamReply(body.model, fact);
  };

  const chatSource = async (body) => {
    noteAttempt(mode);
    if (mode === "chat_400_window") {
      return new Response(JSON.stringify({
        error: {
          message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
          code: "invalid_request_body",
        },
      }), {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8", "x-request-id": "req-chat-400-window" },
      });
    }
    return chatStreamReply(body.model, fact);
  };

  const catalog = buildCodexModelResponse({ copilotModels: registry.models, codexCatalog: bundled });
  handler = createAdapterHandler({
    env,
    dashboardOptions: { home: directory },
    openAIModelEnv: env,
    compaction,
    compactionKey: () => "a".repeat(64),
    modelRegistry: registry,
    getCachedModelEndpointsFn: (model) => (model === "gemini-4-carbon" ? ["/chat/completions"] : ["/responses"]),
    responsesFn: responsesSource,
    chatCompletionsFn: chatSource,
    responsesCompactFn: async () => {
      compactRequests++;
      if (compactMode === "copilot_prompt_limit") {
        return Response.json({
          error: {
            code: "model_max_prompt_tokens_exceeded",
            message: "prompt token count of 1118193 exceeds the limit of 872000",
          },
        }, { status: 400 });
      }
      return new Response(null, { status: 404 });
    },
  });

  server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(catalog));
    } else {
      handler(req, res);
    }
  });
  server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  await fs.writeFile(path.join(directory, "models.json"), JSON.stringify(catalog));
  await fs.writeFile(
    path.join(directory, "config.toml"),
    `model="gpt-5.5"\nmodel_provider="openai"\nopenai_base_url="http://127.0.0.1:${port}/v1"\nmodel_catalog_json=${JSON.stringify(path.join(directory, "models.json"))}\ncheck_for_update_on_startup=false\n[analytics]\nenabled=false\n[feedback]\nenabled=false\n[features]\ncontext_management=true\nshell_snapshot=false\napps=false\nplugins=false\n`,
  );
  await fs.writeFile(path.join(directory, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-only" }));

  child = spawn(binary, ["app-server"], { env, cwd: directory, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  let next = 0;
  let stderr = "";
  const pending = new Map();
  const events = [];
  child.stderr.on("data", (value) => { stderr = (stderr + value).slice(-4000); });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let boundary;
    while ((boundary = buffer.indexOf("\n")) >= 0) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 1);
      if (!raw) continue;
      const event = JSON.parse(raw);
      const callback = pending.get(event.id);
      if (callback) {
        pending.delete(event.id);
        event.error ? callback.reject(Error(JSON.stringify(event.error))) : callback.resolve(event.result);
      } else {
        events.push(event);
      }
    }
  });

  const call = (method, params) => wait(new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  }), method);
  const until = (predicate, label) => wait((async () => {
    for (;;) {
      const event = events.find(predicate);
      if (event) return event;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })(), label);

  await call("initialize", { clientInfo: { name: "ccdx-context-overflow-replay", version: "1" }, capabilities: { experimentalApi: true } });
  child.stdin.write('{"method":"initialized","params":{}}\n');

  const startThread = async (model = "gpt-5.5") => (
    await call("thread/start", { cwd: directory, model, approvalPolicy: "never", sandbox: "read-only" })
  ).thread.id;
  const runTurn = async (threadId, text) => {
    const result = await call("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] });
    const ended = await until((event) => event.method === "turn/completed" && event.params.turn.id === result.turn.id, "turn " + text);
    return ended.params.turn;
  };

  // 1a. Malformed SSE bare `event: error` triggers contextWindowExceeded AND subsequent pre-turn compaction
  //     recovers using Copilot's reported 872000 prompt limit even when catalog limits are absent.
  const limitRecoveryThread = await startThread("gpt-5.5");
  mode = "ok";
  const limitSeedTurn = await runTurn(limitRecoveryThread, "ESTABLISH_LIMIT_RECOVERY_FACT");
  assert.equal(limitSeedTurn.status, "completed", stderr + JSON.stringify(limitSeedTurn.error));

  mode = "sse_malformed_error";
  const sseMalformedTurn = await runTurn(limitRecoveryThread, "TRIGGER_SSE_MALFORMED_ERROR");
  assert.equal(sseMalformedTurn.status, "failed", stderr + JSON.stringify(sseMalformedTurn));
  assert.equal(sseMalformedTurn.error?.codexErrorInfo, "contextWindowExceeded", stderr + JSON.stringify(sseMalformedTurn.error));
  assert.equal(attemptsByCase.get("sse_malformed_error"), 1, "Malformed SSE error must not waste retries");

  const gptEntry = registry.models.data.find((entry) => entry.id === "gpt-5.5");
  const savedLimits = gptEntry.capabilities.limits;
  const compactionCountBeforeLimitRecovery = events.filter((event) => event.method === "item/completed" && event.params.item?.type === "contextCompaction").length;
  const summaryCallsBeforeLimitRecovery = summaryCalls;
  try {
    delete gptEntry.capabilities.limits;
    compactMode = "copilot_prompt_limit";
    mode = "recover_from_copilot_prompt_limit";
    const limitRecoveredTurn = await runTurn(limitRecoveryThread, "CONTINUE_AFTER_SSE_MALFORMED_ERROR");
    assert.equal(limitRecoveredTurn.status, "completed", stderr + JSON.stringify(limitRecoveredTurn.error));
  } finally {
    gptEntry.capabilities.limits = savedLimits;
    compactMode = "404";
  }
  const compactionCountAfterLimitRecovery = events.filter((event) => event.method === "item/completed" && event.params.item?.type === "contextCompaction").length;
  assert.equal(compactionCountAfterLimitRecovery, compactionCountBeforeLimitRecovery + 1, "Malformed SSE overflow must trigger pre-turn compaction on next turn");
  assert.equal(recoveredFromCopilotPromptLimit, true);
  assert.equal(summaryCalls > summaryCallsBeforeLimitRecovery, true, "Catalog-less compaction must extract 872000 prompt limit and summarize");

  // 1b. Original Copilot HTTP 400 text/plain invalid_request_body context-window overflow ->
  //    Codex classifies ContextWindowExceeded with 0 retries AND automatically compacts on next turn.
  const recoveryThread = await startThread("gpt-5.5");
  mode = "ok";
  const seedTurn = await runTurn(recoveryThread, "ESTABLISH_BASELINE_FACT");
  assert.equal(seedTurn.status, "completed", stderr + JSON.stringify(seedTurn.error));

  mode = "copilot_400_window";
  const overflowTurn = await runTurn(recoveryThread, "TRIGGER_COPILOT_400_WINDOW");
  assert.equal(overflowTurn.status, "failed", stderr + JSON.stringify(overflowTurn));
  assert.equal(overflowTurn.error?.codexErrorInfo, "contextWindowExceeded", stderr + JSON.stringify(overflowTurn.error));
  assert.equal(attemptsByCase.get("copilot_400_window"), 1, "Codex must not retry context overflow");

  const compactionCountBefore = events.filter((event) => event.method === "item/completed" && event.params.item?.type === "contextCompaction").length;
  mode = "recover_after_overflow";
  const recoveredTurn = await runTurn(recoveryThread, "CONTINUE_AFTER_OVERFLOW");
  assert.equal(recoveredTurn.status, "completed", stderr + JSON.stringify(recoveredTurn.error));
  const compactionCountAfter = events.filter((event) => event.method === "item/completed" && event.params.item?.type === "contextCompaction").length;
  assert.equal(compactionCountAfter, compactionCountBefore + 1, "Next turn must automatically trigger pre-turn compaction after ContextWindowExceeded");
  assert.equal(recoveredAfterCompaction, true);
  assert.equal(compactRequests >= 2 && summaryCalls >= 2, true, "Auto-compaction must execute through CCDX compaction path");

  // 2. Copilot HTTP 400 model_max_prompt_tokens_exceeded, malformed SSE response.failed,
  //    HTTP 413, HTTP 422, and Chat-bridged HTTP 400 ->
  //    all produce contextWindowExceeded in Codex 0.166.0 with exactly 1 upstream attempt (0 retries).
  for (const scenario of [
    { key: "copilot_400_prompt_limit", model: "gpt-5.5" },
    { key: "sse_malformed_failed", model: "gpt-5.5" },
    { key: "http_413_overflow", model: "gpt-5.5" },
    { key: "http_422_overflow", model: "gpt-5.5" },
    { key: "chat_400_window", model: "gemini-4-carbon" },
  ]) {
    const threadId = await startThread(scenario.model);
    mode = scenario.key;
    const failedTurn = await runTurn(threadId, "TRIGGER_" + scenario.key);
    assert.equal(failedTurn.status, "failed", `${scenario.key}: ${stderr}${JSON.stringify(failedTurn)}`);
    assert.equal(failedTurn.error?.codexErrorInfo, "contextWindowExceeded", `${scenario.key}: ${JSON.stringify(failedTurn.error)}`);
    assert.equal(attemptsByCase.get(scenario.key), 1, `${scenario.key} must not waste retries`);
  }

  // 3. Negative control: content-policy rejection mentioning "prompt is too long" MUST NOT trigger
  //    contextWindowExceeded or auto-compaction on the subsequent turn.
  const policyThread = await startThread("gpt-5.5");
  mode = "ok";
  const policySeed = await runTurn(policyThread, "POLICY_BASELINE");
  assert.equal(policySeed.status, "completed", stderr + JSON.stringify(policySeed.error));

  const compactionsBeforePolicy = compactRequests;
  mode = "policy_prompt_too_long";
  const policyTurn = await runTurn(policyThread, "TRIGGER_POLICY_REJECTION");
  assert.equal(policyTurn.status, "failed", stderr + JSON.stringify(policyTurn));
  assert.notEqual(policyTurn.error?.codexErrorInfo, "contextWindowExceeded", JSON.stringify(policyTurn.error));
  assert.equal(attemptsByCase.get("policy_prompt_too_long"), 1);

  mode = "ok";
  const postPolicyTurn = await runTurn(policyThread, "CONTINUE_AFTER_POLICY");
  assert.equal(postPolicyTurn.status, "completed", stderr + JSON.stringify(postPolicyTurn.error));
  assert.equal(compactRequests, compactionsBeforePolicy, "Content-policy rejection must not saturate context tokens or trigger compaction");

  // 4. Verify local CCDX status diagnostics retained raw upstream status, code, and upstream_code.
  const statusJson = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/_ccdx/status`, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => resolve(JSON.parse(raw)));
    }).on("error", reject);
  });
  const recent = statusJson.http_errors.actionable_recent;
  const byReqId = new Map(recent.map((row) => [row.upstream_request_id, row]));
  assert.equal(byReqId.get("req-copilot-400-window")?.code, "invalid_request_body");
  assert.equal(byReqId.get("req-copilot-400-window")?.upstream_code, "context_length_exceeded");
  assert.equal(byReqId.get("req-copilot-400-window")?.http_status, 200);
  assert.equal(byReqId.get("req-copilot-400-window")?.upstream_http_status, 400);
  assert.equal(byReqId.get("req-copilot-400-limit")?.code, "model_max_prompt_tokens_exceeded");
  assert.equal(byReqId.get("req-copilot-400-limit")?.upstream_code, "context_length_exceeded");
  assert.equal(byReqId.get("req-http-413")?.upstream_http_status, 413);
  assert.equal(byReqId.get("req-http-422")?.upstream_http_status, 422);
  assert.equal(byReqId.get("req-chat-400-window")?.upstream_code, "context_length_exceeded");
  assert.equal(byReqId.get("req-policy-400")?.upstream_code, "content_policy_violation");
  assert.equal(byReqId.get("req-policy-400")?.http_status, 400);
  assert.equal(byReqId.get("req-policy-400")?.upstream_http_status, undefined);
  assert.equal(realCalls, 0);

  console.log(JSON.stringify({
    nativeClient: true,
    copilot400Window: { codexErrorInfo: overflowTurn.error.codexErrorInfo, attempts: attemptsByCase.get("copilot_400_window"), autoCompactedNextTurn: true, recovered: recoveredAfterCompaction },
    copilot400PromptLimit: { codexErrorInfo: "contextWindowExceeded", attempts: attemptsByCase.get("copilot_400_prompt_limit") },
    sseMalformedError: { codexErrorInfo: sseMalformedTurn.error.codexErrorInfo, attempts: attemptsByCase.get("sse_malformed_error"), catalogLessPromptLimitRecovered: recoveredFromCopilotPromptLimit },
    sseMalformedFailed: { codexErrorInfo: "contextWindowExceeded", attempts: attemptsByCase.get("sse_malformed_failed") },
    http413Overflow: { codexErrorInfo: "contextWindowExceeded", attempts: attemptsByCase.get("http_413_overflow") },
    http422Overflow: { codexErrorInfo: "contextWindowExceeded", attempts: attemptsByCase.get("http_422_overflow") },
    chatBridged400Window: { codexErrorInfo: "contextWindowExceeded", attempts: attemptsByCase.get("chat_400_window") },
    contentPolicyNegativeControl: { codexErrorInfo: policyTurn.error?.codexErrorInfo, triggeredCompaction: compactRequests !== compactionsBeforePolicy },
    liveSourceCalls: realCalls,
  }));
} finally {
  clearTimeout(watchdog);
  if (child && child.exitCode === null) {
    const ended = once(child, "exit");
    child.kill();
    try {
      await wait(ended, "shutdown", 2000);
    } catch {
      child.kill("SIGKILL");
      await wait(ended, "forced shutdown", 2000);
    }
  }
  handler?.dispose?.();
  server?.closeAllConnections();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await fs.rm(directory, { recursive: true, force: true });
}

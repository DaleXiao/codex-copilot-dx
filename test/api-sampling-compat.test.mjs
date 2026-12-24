import test from "node:test";
import assert from "node:assert/strict";
import { createApiProvider } from "../src/providers/api.mjs";
import {
  applyLearnedSamplingPolicy,
  parseSamplingRefusal,
  planSamplingRetry,
  samplingThinkingState,
} from "../src/sampling-compat.mjs";

function makeProvider(fetchImpl, overrides = {}) {
  return createApiProvider({
    config: {
      id: "api_sampling",
      name: "Sampling Fixture",
      base_url: "https://example.test/v1",
      endpoints: {
        chat: "https://example.test/v1/chat/completions",
        responses: "https://example.test/v1/responses",
        messages: "https://example.test/v1/messages",
        gemini: "https://example.test/v1beta/models",
      },
      secret_ref: "a".repeat(32),
      auth_header: "bearer",
      models: [
        { id: "kimi-k2.5", protocols: ["chat", "responses", "messages"] },
        { id: "o3-mini", protocols: ["responses", "chat"] },
        { id: "claude-opus-4-7", protocols: ["messages"] },
        { id: "gemini-2.5-pro", protocols: ["gemini"] },
      ],
      ...overrides,
    },
    env: {},
    secrets: { get: async () => "synthetic-key" },
    networkFactory: async () => ({
      close() {},
      fetch: fetchImpl,
    }),
  });
}

test("parseSamplingRefusal extracts fixed-value and omit refusals strictly", () => {
  assert.deepEqual(
    parseSamplingRefusal(400, JSON.stringify({ error: { message: "invalid request: invalid temperature: only 1 is allowed for this model" } })),
    { kind: "fixed_value", field: "temperature", value: 1 },
  );
  assert.deepEqual(
    parseSamplingRefusal(422, JSON.stringify({ error: { message: "Invalid parameter 'temperature': only 0.6 is allowed for this model" } })),
    { kind: "fixed_value", field: "temperature", value: 0.6 },
  );
  assert.deepEqual(
    parseSamplingRefusal(400, 'invalid \\"topP\\": only 0.95 is allowed'),
    { kind: "fixed_value", field: "top_p", value: 0.95 },
  );
  assert.deepEqual(
    parseSamplingRefusal(400, JSON.stringify({ error: { message: "top_k: only 40 is allowed" } })),
    { kind: "fixed_value", field: "top_k", value: 40 },
  );
  assert.deepEqual(
    parseSamplingRefusal(400, JSON.stringify({ error: { message: "presence_penalty: only -0.5 is allowed" } })),
    { kind: "fixed_value", field: "presence_penalty", value: -0.5 },
  );
  assert.deepEqual(
    parseSamplingRefusal(400, JSON.stringify({ error: { message: "frequency_penalty: only 0 is allowed" } })),
    { kind: "fixed_value", field: "frequency_penalty", value: 0 },
  );
  assert.deepEqual(
    parseSamplingRefusal(400, JSON.stringify({ error: { message: "temperature: only 1 is allowed; temperature: only 1.0 is allowed" } })),
    { kind: "fixed_value", field: "temperature", value: 1 },
  );

  // OpenAI default-only / unsupported and Anthropic deprecated refusals -> omit
  assert.deepEqual(
    parseSamplingRefusal(400, JSON.stringify({
      error: { message: "Unsupported value: 'temperature' does not support 0.5 with this model. Only the default (1) value is supported." },
    })),
    { kind: "omit", field: "temperature" },
  );
  assert.deepEqual(
    parseSamplingRefusal(400, JSON.stringify({
      error: { message: "Unsupported parameter: 'top_p' is not supported with this model." },
    })),
    { kind: "omit", field: "top_p" },
  );
  assert.deepEqual(
    parseSamplingRefusal(400, JSON.stringify({
      error: { message: "`temperature` is deprecated for this model" },
    })),
    { kind: "omit", field: "temperature" },
  );

  // Negative cases: non-400/422, ranges, lists, extra 'only', conflicts, out-of-range
  assert.equal(parseSamplingRefusal(500, "temperature: only 1 is allowed"), null);
  assert.equal(parseSamplingRefusal(429, "temperature: only 1 is allowed"), null);
  assert.equal(parseSamplingRefusal(400, "temperature: only 0 to 1 is allowed"), null);
  assert.equal(parseSamplingRefusal(400, "temperature: only 0.6 or 1 is allowed"), null);
  assert.equal(parseSamplingRefusal(400, "temperature: only 0.6 is allowed; only use valid numbers"), null);
  assert.equal(parseSamplingRefusal(400, "temperature: only 0.6 is allowed; temperature: only 1 is allowed"), null);
  assert.equal(parseSamplingRefusal(400, "temperature: only 0.6 is allowed; top_p: only 0.95 is allowed"), null);
  assert.equal(parseSamplingRefusal(400, "temperature: only 2.5 is allowed"), null);
  assert.equal(parseSamplingRefusal(400, "top_p: only 0 is allowed"), null);
  assert.equal(parseSamplingRefusal(400, "top_k: only 1.5 is allowed"), null);
  assert.equal(parseSamplingRefusal(400, "presence_penalty: only 3 is allowed"), null);
  assert.equal(parseSamplingRefusal(400, JSON.stringify({ error: { message: "x".repeat(5000) + " temperature: only 1 is allowed" } })), null);

  // Conflicting fixed-value + unsupported/deprecated/not-allowed directives must fail closed
  assert.equal(
    parseSamplingRefusal(400, JSON.stringify({
      error: { message: "temperature: only 1 is allowed; Unsupported parameter: 'temperature' is not supported with this model." },
    })),
    null,
  );
  assert.equal(
    parseSamplingRefusal(400, JSON.stringify({
      error: { message: "temperature: only 1 is allowed; `temperature` is deprecated for this model" },
    })),
    null,
  );
  assert.equal(
    parseSamplingRefusal(400, JSON.stringify({
      error: { message: "temperature: only 1 is allowed; temperature is not supported for this model" },
    })),
    null,
  );
  assert.equal(
    parseSamplingRefusal(400, JSON.stringify({
      error: { message: "Unsupported parameter: 'temperature' is not supported with this model. Unsupported parameter: 'top_p' is not supported with this model." },
    })),
    null,
  );
});

test("samplingThinkingState and applyLearnedSamplingPolicy scope modes and preserve untouched bodies", () => {
  assert.equal(samplingThinkingState("chat", { model: "m" }), "default");
  assert.equal(samplingThinkingState("chat", { thinking: { type: "disabled" } }), "off");
  assert.equal(samplingThinkingState("chat", { thinking: { type: "enabled" } }), "on");
  assert.equal(samplingThinkingState("chat", { enable_thinking: false }), "off");
  assert.equal(samplingThinkingState("chat", { enable_thinking: true }), "on");
  assert.equal(samplingThinkingState("responses", { reasoning: { effort: "none" } }), "off");
  assert.equal(samplingThinkingState("responses", { reasoning: { effort: "high" } }), "on");
  assert.equal(samplingThinkingState("messages", { output_config: { effort: "none" } }), "off");
  assert.equal(samplingThinkingState("gemini", { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }), "off");
  assert.equal(samplingThinkingState("gemini", { generationConfig: { thinkingConfig: { thinkingLevel: "NONE" } } }), "off");
  assert.equal(samplingThinkingState("gemini", { generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } } }), "on");
  assert.equal(samplingThinkingState("gemini", { generationConfig: { thinkingConfig: {} } }), "default");
  assert.equal(samplingThinkingState("gemini", { generationConfig: { thinkingConfig: { thinkingLevel: "THINKING_LEVEL_UNSPECIFIED" } } }), "default");
  assert.equal(samplingThinkingState("gemini", { generation_config: { thinking_config: { thinking_level: "thinking_level_unspecified" } } }), "default");
  assert.equal(samplingThinkingState("gemini", { generationConfig: { thinkingConfig: { thinkingLevel: "THINKING_LEVEL_UNSPECIFIED", includeThoughts: true } } }), "default");
  assert.equal(samplingThinkingState("gemini", { generationConfig: { thinkingConfig: { thinkingBudget: -1 } } }), "default");
  assert.equal(samplingThinkingState("gemini", { generationConfig: { thinkingConfig: { thinkingLevel: "THINKING_LEVEL_UNSPECIFIED", thinkingBudget: 1024 } } }), "on");
  assert.equal(samplingThinkingState("gemini", { generationConfig: { thinkingConfig: { thinkingLevel: "THINKING_LEVEL_UNSPECIFIED", thinkingBudget: 0 } } }), "off");

  const original = { model: "m", messages: [] };
  const unchanged = applyLearnedSamplingPolicy(original, "chat", { temperature: { kind: "omit" } });
  assert.equal(unchanged.body, original);
  assert.deepEqual(unchanged.appliedFields, []);

  assert.equal(planSamplingRetry({ model: "m", temperature: 1 }, "chat", { kind: "fixed_value", field: "temperature", value: 1 }), null);
  assert.equal(planSamplingRetry({ model: "m" }, "chat", { kind: "omit", field: "temperature" }), null);
});

test("Chat API recovers fixed-value temperature refusal (present or omitted) and isolates overrides by thinking state", async () => {
  const seen = [];
  const provider = makeProvider(async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    const thinkingDisabled = body.thinking?.type === "disabled";
    const required = thinkingDisabled ? 0.6 : 1;
    if (body.temperature !== required) {
      return Response.json(
        { error: { message: `invalid request: invalid temperature: only ${required} is allowed for this model` } },
        { status: 400 },
      );
    }
    return Response.json({ id: "ok", choices: [] });
  });

  try {
    // 1) Caller passes temperature: 0.5 with thinking enabled -> retries once with temperature: 1
    const first = await provider.client.chatCompletions({
      model: "kimi-k2.5",
      temperature: 0.5,
      thinking: { type: "enabled" },
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(first.status, 200);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].temperature, 0.5);
    assert.equal(seen[1].temperature, 1);

    // 2) Subsequent request in same thinking=on state applies learned temperature=1 proactively (no 400)
    const second = await provider.client.chatCompletions({
      model: "kimi-k2.5",
      temperature: 0.2,
      thinking: { type: "enabled" },
      messages: [{ role: "user", content: "again" }],
    });
    assert.equal(second.status, 200);
    assert.equal(seen.length, 3);
    assert.equal(seen[2].temperature, 1);

    // 3) Request with thinking=disabled omits temperature -> does NOT inherit thinking=on override;
    //    hits 400 and learns temperature=0.6 independently for thinking=off
    const third = await provider.client.chatCompletions({
      model: "kimi-k2.5",
      thinking: { type: "disabled" },
      messages: [{ role: "user", content: "fast" }],
    });
    assert.equal(third.status, 200);
    assert.equal(seen.length, 5);
    assert.equal(Object.hasOwn(seen[3], "temperature"), false);
    assert.equal(seen[4].temperature, 0.6);

    // 4) Subsequent thinking=off request applies temperature=0.6 proactively
    const fourth = await provider.client.chatCompletions({
      model: "kimi-k2.5",
      thinking: { type: "disabled" },
      messages: [{ role: "user", content: "fast again" }],
    });
    assert.equal(fourth.status, 200);
    assert.equal(seen.length, 6);
    assert.equal(seen[5].temperature, 0.6);
  } finally {
    await provider.close();
  }
});

test("Responses, Messages, and Gemini recover omit/fixed sampling refusals and forget stale learned rules", async () => {
  const seen = [];
  let rejectLearnedTemperature = false;
  const provider = makeProvider(async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, body });

    if (url.endsWith("/responses")) {
      if (Object.hasOwn(body, "temperature")) {
        return Response.json({
          error: { message: "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported." },
        }, { status: 400 });
      }
      return Response.json({ id: "resp_ok", output: [] });
    }

    if (url.endsWith("/messages")) {
      if (Object.hasOwn(body, "top_p")) {
        return Response.json({ error: { message: "`top_p` is deprecated for this model" } }, { status: 400 });
      }
      return Response.json({ id: "msg_ok", content: [] });
    }

    if (url.includes("/models/gemini-2.5-pro:")) {
      const topP = body.generationConfig?.topP;
      if (rejectLearnedTemperature) {
        return Response.json({ error: { message: "server policy changed: invalid request" } }, { status: 400 });
      }
      if (topP !== 0.95) {
        return Response.json({ error: { message: "Invalid generationConfig.topP: only 0.95 is allowed" } }, { status: 400 });
      }
      return Response.json({ candidates: [] });
    }

    return Response.json({ error: { message: "unexpected url" } }, { status: 500 });
  });

  try {
    // Responses: omits temperature on default-only refusal and remembers
    const r1 = await provider.client.responses({
      model: "o3-mini",
      temperature: 0.2,
      input: [{ role: "user", content: "hello" }],
    });
    assert.equal(r1.status, 200);
    assert.equal(seen[0].body.temperature, 0.2);
    assert.equal(Object.hasOwn(seen[1].body, "temperature"), false);

    const r2 = await provider.client.responses({
      model: "o3-mini",
      temperature: 0.7,
      input: [{ role: "user", content: "second" }],
    });
    assert.equal(r2.status, 200);
    assert.equal(seen.length, 3);
    assert.equal(Object.hasOwn(seen[2].body, "temperature"), false);

    // Messages: omits deprecated top_p and remembers
    const m1 = await provider.client.messages({
      model: "claude-opus-4-7",
      max_tokens: 64,
      top_p: 0.8,
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(m1.status, 200);
    assert.equal(seen[3].body.top_p, 0.8);
    assert.equal(Object.hasOwn(seen[4].body, "top_p"), false);

    // Gemini: adapts generationConfig.topP -> 0.95 and remembers
    const g1 = await provider.client.gemini({
      model: "gemini-2.5-pro",
      request: {
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
        generationConfig: { topP: 0.8 },
      },
    });
    assert.equal(g1.status, 200);
    assert.equal(seen[5].body.generationConfig.topP, 0.8);
    assert.equal(seen[6].body.generationConfig.topP, 0.95);

    const g2 = await provider.client.gemini({
      model: "gemini-2.5-pro",
      request: {
        contents: [{ role: "user", parts: [{ text: "second" }] }],
        generationConfig: { topP: 0.7 },
      },
    });
    assert.equal(g2.status, 200);
    assert.equal(seen[7].body.generationConfig.topP, 0.95);

    // Stale-rule recovery: unrecoverable 400 after applying learned topP forgets the rule
    rejectLearnedTemperature = true;
    const g3 = await provider.client.gemini({
      model: "gemini-2.5-pro",
      request: {
        contents: [{ role: "user", parts: [{ text: "stale" }] }],
        generationConfig: { topP: 0.7 },
      },
    });
    assert.equal(g3.status, 400);
    assert.equal(seen[8].body.generationConfig.topP, 0.95);

    // Next request sends caller's original topP=0.7 again (learned rule was forgotten)
    rejectLearnedTemperature = false;
    const g4 = await provider.client.gemini({
      model: "gemini-2.5-pro",
      request: {
        contents: [{ role: "user", parts: [{ text: "relearn" }] }],
        generationConfig: { topP: 0.7 },
      },
    });
    assert.equal(g4.status, 200);
    assert.equal(seen[9].body.generationConfig.topP, 0.7);
    assert.equal(seen[10].body.generationConfig.topP, 0.95);
  } finally {
    await provider.close();
  }
});

test("already-matching fixed sampling value does not futilely retry or leak internal fields", async () => {
  let calls = 0;
  const provider = makeProvider(async () => {
    calls++;
    return Response.json(
      { error: { message: "temperature: only 1 is allowed; secret-echo-do-not-leak" } },
      { status: 400 },
    );
  });

  try {
    const res = await provider.client.chatCompletions({
      model: "kimi-k2.5",
      temperature: 1,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(res.status, 400);
    assert.equal(calls, 1);
    const body = await res.json();
    assert.equal(body.error.upstream_code, "ccdx_sampling_parameter_refused");
    assert.equal(body.error.param, "temperature");
    assert.equal(Object.hasOwn(body.error, "sampling_refusal"), false);
    assert.doesNotMatch(JSON.stringify(body), /secret-echo-do-not-leak/);
  } finally {
    await provider.close();
  }
});

test("ordinary Responses sampling overrides stay isolated from /responses/compact", async () => {
  const seen = [];
  const provider = makeProvider(async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, body });
    if (url.endsWith("/responses/compact")) {
      if (Object.hasOwn(body, "temperature")) {
        return Response.json(
          { error: { message: "Unknown parameter: 'temperature'." } },
          { status: 400 },
        );
      }
      return Response.json({ id: "cmp_ok", output: [] });
    }
    if (url.endsWith("/responses")) {
      if (body.temperature !== 1) {
        return Response.json(
          { error: { message: "invalid temperature: only 1 is allowed for this model" } },
          { status: 400 },
        );
      }
      return Response.json({ id: "resp_ok", output: [] });
    }
    return Response.json({ error: { message: "unexpected url" } }, { status: 500 });
  });

  try {
    // 1) Baseline /compact without temperature returns 200
    const compactBefore = await provider.client.responsesCompact({
      model: "kimi-k2.5",
      input: [{ role: "user", content: "compact before" }],
    });
    assert.equal(compactBefore.status, 200);
    assert.equal(Object.hasOwn(seen[0].body, "temperature"), false);

    // 2) Ordinary /responses learns fixed temperature=1 via single retry
    const resp1 = await provider.client.responses({
      model: "kimi-k2.5",
      input: [{ role: "user", content: "generate" }],
    });
    assert.equal(resp1.status, 200);
    assert.equal(Object.hasOwn(seen[1].body, "temperature"), false);
    assert.equal(seen[2].body.temperature, 1);

    // 3) Subsequent /compact without sampling fields must NOT inherit /responses temperature=1
    const compactAfter = await provider.client.responsesCompact({
      model: "kimi-k2.5",
      input: [{ role: "user", content: "compact after" }],
    });
    assert.equal(compactAfter.status, 200);
    assert.equal(Object.hasOwn(seen[3].body, "temperature"), false);

    // 4) Subsequent ordinary /responses still proactively applies learned temperature=1
    const resp2 = await provider.client.responses({
      model: "kimi-k2.5",
      input: [{ role: "user", content: "generate again" }],
    });
    assert.equal(resp2.status, 200);
    assert.equal(seen[4].body.temperature, 1);
  } finally {
    await provider.close();
  }
});

test("conflicting fixed-value and unsupported sampling refusal surfaces unchanged without retry", async () => {
  let calls = 0;
  const provider = makeProvider(async () => {
    calls++;
    return Response.json(
      { error: { message: "temperature: only 1 is allowed; Unsupported parameter: 'temperature' is not supported with this model." } },
      { status: 400 },
    );
  });

  try {
    const res = await provider.client.chatCompletions({
      model: "kimi-k2.5",
      temperature: 0.5,
      messages: [{ role: "user", content: "conflict" }],
    });
    assert.equal(res.status, 400);
    assert.equal(calls, 1);
    const body = await res.json();
    assert.notEqual(body.error.upstream_code, "ccdx_sampling_parameter_refused");
  } finally {
    await provider.close();
  }
});

test("Gemini THINKING_LEVEL_UNSPECIFIED uses default scope and does not inherit HIGH sampling overrides", async () => {
  const seen = [];
  const provider = makeProvider(async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    const level = body.generationConfig?.thinkingConfig?.thinkingLevel;
    if (level === "HIGH" && body.generationConfig?.temperature !== 1) {
      return Response.json(
        { error: { message: "Invalid generationConfig.temperature: only 1 is allowed for this model" } },
        { status: 400 },
      );
    }
    return Response.json({ candidates: [] });
  });

  try {
    // 1) Explicit default (THINKING_LEVEL_UNSPECIFIED) with temperature 0.6 succeeds as-is
    const before = await provider.client.gemini({
      model: "gemini-2.5-pro",
      request: {
        contents: [{ role: "user", parts: [{ text: "default before" }] }],
        generationConfig: {
          temperature: 0.6,
          thinkingConfig: { thinkingLevel: "THINKING_LEVEL_UNSPECIFIED" },
        },
      },
    });
    assert.equal(before.status, 200);
    assert.equal(seen[0].generationConfig.temperature, 0.6);

    // 2) HIGH request learns fixed temperature=1 via single retry
    const high1 = await provider.client.gemini({
      model: "gemini-2.5-pro",
      request: {
        contents: [{ role: "user", parts: [{ text: "high once" }] }],
        generationConfig: {
          temperature: 0.6,
          thinkingConfig: { thinkingLevel: "HIGH" },
        },
      },
    });
    assert.equal(high1.status, 200);
    assert.equal(seen[1].generationConfig.temperature, 0.6);
    assert.equal(seen[2].generationConfig.temperature, 1);

    // 3) Re-sending THINKING_LEVEL_UNSPECIFIED must keep temperature=0.6 (default scope, not HIGH)
    const after = await provider.client.gemini({
      model: "gemini-2.5-pro",
      request: {
        contents: [{ role: "user", parts: [{ text: "default after" }] }],
        generationConfig: {
          temperature: 0.6,
          thinkingConfig: { thinkingLevel: "THINKING_LEVEL_UNSPECIFIED" },
        },
      },
    });
    assert.equal(after.status, 200);
    assert.equal(seen[3].generationConfig.temperature, 0.6);

    // 4) Subsequent HIGH request still proactively applies learned temperature=1
    const high2 = await provider.client.gemini({
      model: "gemini-2.5-pro",
      request: {
        contents: [{ role: "user", parts: [{ text: "high twice" }] }],
        generationConfig: {
          temperature: 0.6,
          thinkingConfig: { thinkingLevel: "HIGH" },
        },
      },
    });
    assert.equal(high2.status, 200);
    assert.equal(seen[4].generationConfig.temperature, 1);
  } finally {
    await provider.close();
  }
});

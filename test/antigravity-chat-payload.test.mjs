import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import sharp from "sharp";
import {
  computeAntigravityReasoningOverhead,
  enforceAntigravityChatByteBudget,
  findAntigravityCurrentTurnStart,
  prepareAntigravityChatPayload,
} from "../src/antigravity-chat-payload.mjs";
import { createAntigravityHandler } from "../src/antigravity-handler.mjs";
import { withChatStreamUsage } from "../src/stream-contract.mjs";
import { createAntigravityContinuationStore } from "../src/antigravity-continuation-store.mjs";
import { antigravityCopilotModels } from "../src/antigravity-models.mjs";

const catalog = {
  data: [
    {
      id: "gemini-4-carbon",
      supported_endpoints: ["/chat/completions"],
      capabilities: {
        supports: { vision: true, reasoning_effort: ["low", "medium", "high"] },
        limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 64_000 },
      },
    },
  ],
};
const alias = antigravityCopilotModels(catalog)[2].id;
const sse = (content = "ok") => new Response(
  "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } },
);

async function makeLargePngBase64(width = 640, height = 480, seed = 1) {
  const raw = Buffer.allocUnsafe(width * height * 3);
  let state = (seed * 2654435761) >>> 0;
  for (let i = 0; i < raw.length; i += 3) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const x = (i / 3) % width;
    const y = Math.floor((i / 3) / width);
    raw[i] = ((x * 3 + (state >>> 24)) & 255);
    raw[i + 1] = ((y * 5 + ((state >>> 16) & 255)) & 255);
    raw[i + 2] = (((x ^ y) + ((state >>> 8) & 255)) & 255);
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
  return png.toString("base64");
}

function fakeImageDataUrl(tag, payloadLength = 200) {
  const raw = Buffer.from(`${tag}:${"A".repeat(payloadLength)}`);
  return `data:image/png;base64,${raw.toString("base64")}`;
}

function invoke(handler, value, { url = "/antigravity/v1internal:streamGenerateContent?alt=sse", headers = {}, gateway } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(value))]);
  req.method = "POST";
  req.url = url;
  req.headers = {
    host: "127.0.0.1:2026",
    "content-type": "application/json",
    authorization: "Bearer GOOGLE_FIXTURE",
    ...headers,
  };
  req.socket = { remoteAddress: "127.0.0.1" };
  const res = new EventEmitter();
  const chunks = [];
  Object.assign(res, {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    statusCode: 200,
    headers: {},
    writeHead(status, responseHeaders) {
      this.statusCode = status;
      this.headers = responseHeaders;
      this.headersSent = true;
      return this;
    },
    flushHeaders() {
      this.emit("headers-flushed");
    },
    write(chunk) {
      chunks.push(Buffer.from(chunk));
      return true;
    },
    end(chunk) {
      if (chunk) this.write(chunk);
      this.writableEnded = true;
      this.writableFinished = true;
      this.emit("finish");
    },
    destroy() {
      this.destroyed = true;
      this.emit("close");
    },
  });
  const done = handler(req, res, gateway).then(() => ({
    status: res.statusCode,
    text: Buffer.concat(chunks).toString("utf8"),
    res,
  }));
  return { done, req, res };
}

test("prepareAntigravityChatPayload compresses large PNGs to WebP via sharp without mutating input", async () => {
  const pngBase64 = await makeLargePngBase64(512, 384, 7);
  const originalUrl = `data:image/png;base64,${pngBase64}`;
  assert.ok(Buffer.byteLength(pngBase64, "base64") > 120 * 1024, "fixture PNG must exceed optimization threshold");

  const chat = {
    model: "gemini-4-carbon",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "compare these two frames" },
          { type: "image_url", image_url: { url: originalUrl } },
          { type: "image_url", image_url: { url: originalUrl } },
        ],
      },
    ],
  };
  const originalBytes = Buffer.byteLength(JSON.stringify(chat));

  const prepared = await prepareAntigravityChatPayload(chat);

  assert.equal(prepared.adapted, true);
  assert.equal(prepared.imagesTotal, 2);
  assert.equal(prepared.imagesKept, 2);
  assert.equal(prepared.imagesOmitted, 0);
  assert.ok(prepared.bodyBytes < originalBytes * 0.5, `expected substantial WebP compression: ${prepared.bodyBytes} vs ${originalBytes}`);
  const outParts = prepared.chat.messages[0].content;
  assert.match(outParts[1].image_url.url, /^data:image\/webp;base64,/);
  assert.equal(outParts[1].image_url.url, outParts[2].image_url.url, "duplicate frames reuse one optimized output");
  assert.equal(chat.messages[0].content[1].image_url.url, originalUrl, "caller chat must remain unmutated");
});

test("prepareAntigravityChatPayload enforces the 50-image cap by dropping duplicates first then oldest", async () => {
  const dup = fakeImageDataUrl("dup-frame", 48);
  const unique = i => fakeImageDataUrl(`frame-${i}`, 48);
  const chat = {
    model: "gemini-4-carbon",
    messages: [
      { role: "user", content: [{ type: "image_url", image_url: { url: dup } }] },
      { role: "user", content: [{ type: "image_url", image_url: { url: unique(1) } }] },
      { role: "user", content: [{ type: "image_url", image_url: { url: unique(2) } }] },
      { role: "user", content: [{ type: "image_url", image_url: { url: unique(3) } }] },
      { role: "assistant", content: "Finished reviewing earlier frames." },
      {
        role: "user",
        content: [
          { type: "text", text: "latest" },
          { type: "image_url", image_url: { url: dup } },
          { type: "image_url", image_url: { url: unique(4) } },
        ],
      },
    ],
  };

  const prepared = await prepareAntigravityChatPayload(chat, {
    maxImages: 4,
    skipInitialOptimization: true,
    maxBytes: 1024 * 1024,
  });

  assert.equal(prepared.adapted, true);
  assert.equal(prepared.imagesTotal, 6);
  assert.equal(prepared.imagesKept, 4);
  assert.equal(prepared.imagesOmitted, 2);
  // Message 0 held the older duplicate and becomes a text omission placeholder.
  assert.deepEqual(prepared.chat.messages[0].content, [
    { type: "text", text: "[Earlier image omitted to stay within the upstream 4-image request limit.]" },
  ]);
  // Message 1 was the oldest remaining unique image and is omitted next.
  assert.deepEqual(prepared.chat.messages[1].content, [
    { type: "text", text: "[Earlier image omitted to stay within the upstream 4-image request limit.]" },
  ]);
  // Latest duplicate occurrence in message 4 is preserved.
  const keptUrls = prepared.chat.messages.flatMap(m =>
    Array.isArray(m.content) ? m.content.filter(p => p.type === "image_url").map(p => p.image_url.url) : [],
  );
  assert.deepEqual(keptUrls, [unique(2), unique(3), dup, unique(4)]);
  assert.equal(chat.messages[0].content[0].type, "image_url", "original input must not be mutated");
});

test("prepareAntigravityChatPayload progressively recompresses oversize images before trimming history", async () => {
  const imgA = fakeImageDataUrl("frame-a", 1200);
  const imgB = fakeImageDataUrl("frame-b", 600);
  const calls = [];
  const optimizeImage = async (dataUrl, opts = {}) => {
    calls.push({ quality: opts.quality, maxDim: opts.maxDim, force: Boolean(opts.force) });
    if (opts.force && opts.quality === 75) return fakeImageDataUrl("q75", 400);
    if (opts.force && opts.quality === 65) return fakeImageDataUrl("q65", 120);
    return dataUrl;
  };
  const chat = {
    model: "gemini-4-carbon",
    messages: [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: imgA } },
          { type: "image_url", image_url: { url: imgB } },
        ],
      },
    ],
  };

  const prepared = await prepareAntigravityChatPayload(chat, {
    optimizeImage,
    maxBytes: 900,
    profiles: [
      { maxDim: 1600, quality: 75 },
      { maxDim: 1280, quality: 65 },
    ],
  });

  assert.equal(prepared.adapted, true);
  assert.equal(prepared.stage, "q65");
  assert.ok(prepared.bodyBytes <= 900, `expected <= 900b, got ${prepared.bodyBytes}`);
  assert.ok(calls.some(c => c.force && c.quality === 75));
  assert.ok(calls.some(c => c.force && c.quality === 65));
  assert.equal(prepared.imagesOmitted, 0);
});

test("prepareAntigravityChatPayload trims historical images then historical tool outputs while preserving current turn", async () => {
  const oldImg = fakeImageDataUrl("old-frame", 900);
  const curImg = fakeImageDataUrl("cur-frame", 120);
  const chat = {
    model: "gemini-4-carbon",
    messages: [
      { role: "user", content: [{ type: "image_url", image_url: { url: oldImg } }, { type: "text", text: "turn 1" }] },
      { role: "assistant", content: null, tool_calls: [{ id: "call_old", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_old", content: "X".repeat(3000) },
      { role: "assistant", content: "done turn 1" },
      { role: "user", content: [{ type: "image_url", image_url: { url: curImg } }, { type: "text", text: "turn 2" }] },
    ],
  };
  assert.equal(findAntigravityCurrentTurnStart(chat.messages), 4);

  const prepared = await prepareAntigravityChatPayload(chat, {
    skipInitialOptimization: true,
    maxBytes: 1200,
  });

  assert.equal(prepared.adapted, true);
  assert.equal(prepared.imagesOmitted, 1);
  assert.equal(prepared.toolOutputsOmitted, 1);
  assert.ok(prepared.bodyBytes <= 1200, `expected <= 1200b, got ${prepared.bodyBytes}`);
  // Historical image was removed from turn 1 while keeping turn 1 text.
  assert.deepEqual(prepared.chat.messages[0].content, [{ type: "text", text: "turn 1" }]);
  // Historical tool message retains role and tool_call_id.
  assert.equal(prepared.chat.messages[2].role, "tool");
  assert.equal(prepared.chat.messages[2].tool_call_id, "call_old");
  assert.match(prepared.chat.messages[2].content, /^\[CCDX: earlier tool output omitted to fit the upstream request byte budget; original_bytes=\d+\.\]$/);
  // Current turn image and text stay intact.
  assert.equal(prepared.chat.messages[4].content[0].image_url.url, curImg);
  // Original chat object untouched.
  assert.equal(chat.messages[2].content.length, 3000);
});

test("prepareAntigravityChatPayload rejects single oversized current turn with structured 413 noRetry", async () => {
  const chat = {
    model: "gemini-4-carbon",
    messages: [{ role: "user", content: "Z".repeat(2000) }],
  };
  await assert.rejects(
    prepareAntigravityChatPayload(chat, { maxBytes: 500 }),
    error => {
      assert.equal(error.statusCode, 413);
      assert.equal(error.code, "ccdx_request_body_too_large");
      assert.equal(error.noRetry, true);
      assert.equal(error.jsonBody.error.limit_bytes, 500);
      assert.ok(error.jsonBody.error.actual_bytes > 500);
      assert.equal(error.jsonBody.error.stage, "chat");
      return true;
    },
  );
});

test("computeAntigravityReasoningOverhead reserves room for reasoning_opaque so final wire stays within budget", () => {
  const opaque = "R".repeat(800);
  const chat = {
    model: "gemini-4-carbon",
    messages: [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "run", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "T".repeat(1200) },
      { role: "assistant", content: "ok" },
      { role: "user", content: "turn 2" },
    ],
  };
  const attach = input => ({
    ...input,
    messages: input.messages.map((m, idx) => idx === 1 ? { ...m, reasoning_opaque: opaque } : m),
  });

  const overhead = computeAntigravityReasoningOverhead(chat, attach);
  assert.ok(overhead >= 800);

  const enforced = enforceAntigravityChatByteBudget(chat, {
    targetBytes: 1600,
    extraOverheadBytes: overhead,
  });
  const wire = attach(enforced.chat);
  const wireBytes = Buffer.byteLength(JSON.stringify(wire));
  assert.ok(wireBytes <= 1600, `expected wireBytes <= 1600, got ${wireBytes}`);
  assert.equal(wire.messages[1].reasoning_opaque, opaque);
  assert.equal(enforced.toolOutputsOmitted, 1);
});

test("prepareAntigravityChatPayload cancels promptly when signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort(new DOMException("cancelled", "AbortError"));
  await assert.rejects(
    prepareAntigravityChatPayload({ model: "gemini-4-carbon", messages: [{ role: "user", content: "hi" }] }, {
      assertActive: () => controller.signal.throwIfAborted(),
      signal: controller.signal,
    }),
    error => error.name === "AbortError",
  );
});

test("Antigravity Copilot route optimizes PNG images via sharp on both GenAI and Chat gateways", async () => {
  const pngBase64 = await makeLargePngBase64(512, 384, 19);
  const sent = [];
  const handler = createAntigravityHandler({
    enabled: () => true,
    models: () => catalog,
    client: {
      async chatCompletions(value, options) {
        await options.onUpstreamStart();
        sent.push({ value, bodyText: options.bodyText });
        return sse("seen");
      },
    },
  });

  // 1) GenAI / Code Assist gateway with inlineData PNG
  const genaiRes = await invoke(handler, {
    contents: [
      {
        role: "user",
        parts: [
          { text: "inspect frame" },
          { inlineData: { mimeType: "image/png", data: pngBase64 } },
        ],
      },
    ],
  }, { gateway: { model: alias, launch: {}, method: "streamGenerateContent" } }).done;
  assert.equal(genaiRes.status, 200, genaiRes.text);
  assert.equal(sent.length, 1);
  assert.match(sent[0].value.messages[0].content[1].image_url.url, /^data:image\/webp;base64,/);
  assert.equal(sent[0].bodyText, JSON.stringify(sent[0].value));

  // 2) OpenAI Chat gateway with image_url PNG
  const chatRes = await invoke(handler, {
    model: alias,
    stream: true,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "inspect chat frame" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
        ],
      },
    ],
  }, { gateway: { launch: {}, method: "chat-completions" } }).done;
  assert.equal(chatRes.status, 200, chatRes.text);
  assert.equal(sent.length, 2);
  assert.match(sent[1].value.messages[0].content[1].image_url.url, /^data:image\/webp;base64,/);
  assert.equal(sent[1].bodyText, JSON.stringify(sent[1].value));
});

test("historical tool output trimming for byte budget never corrupts continuation verification on subsequent turns", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-budget-cont-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => {
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const sent = [];
  let step = 0;
  const handler = createAntigravityHandler({
    enabled: () => true,
    models: () => catalog,
    continuationStore: store,
    continuationOwner: () => "owner",
    sourceProfile: () => "profile",
    guardSource: () => "profile",
    resolveCopilotConversationModel: () => alias,
    antigravityPayloadOptions: { maxBytes: 2200 },
    client: {
      async chatCompletions(value, options) {
        await options.onUpstreamStart();
        sent.push({ value, bodyText: options.bodyText });
        step += 1;
        if (step === 1) {
          return new Response(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_big","type":"function","function":{"name":"read_log","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return sse(`reply-${step}`);
      },
    },
  });

  const gateway = { model: alias, launch: {}, method: "streamGenerateContent" };
  const sessionId = "budget-cont-session";
  const tools = [{ functionDeclarations: [{ name: "read_log", parameters: { type: "OBJECT", properties: {} } }] }];
  const hugeToolOutput = "L".repeat(1600);

  // Turn 1: model issues tool call call_big.
  const turn1Contents = [{ role: "user", parts: [{ text: "<USER_REQUEST>\nread the log\n</USER_REQUEST>" }] }];
  const r1 = await invoke(handler, { sessionId, contents: turn1Contents, tools }, { gateway }).done;
  assert.equal(r1.status, 200, r1.text);
  assert.match(r1.text, /"functionCall"/);

  // Turn 2: current turn submits huge tool output (must NOT be trimmed because it is the current turn).
  const turn2Contents = [
    ...turn1Contents,
    { role: "model", parts: [{ functionCall: { id: "call_big", name: "read_log", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "call_big", name: "read_log", response: { output: hugeToolOutput } } }] },
  ];
  const r2 = await invoke(handler, { sessionId, contents: turn2Contents, tools }, { gateway }).done;
  assert.equal(r2.status, 200, r2.text);
  assert.equal(sent.length, 2);
  const turn2Tool = sent[1].value.messages.find(m => m.role === "tool");
  assert.ok(turn2Tool.content.includes(hugeToolOutput), "current-turn tool output must stay intact");

  // Turn 3: new user turn pushes total bytes over 2200 -> historical tool output is trimmed on wire,
  // while continuation ledger records the authentic unmutated tool output!
  const turn3Contents = [
    ...turn2Contents,
    { role: "model", parts: [{ text: "reply-2" }] },
    { role: "user", parts: [{ text: "<USER_REQUEST>\n" + "follow up ".repeat(40) + "\n</USER_REQUEST>" }] },
  ];
  const r3 = await invoke(handler, { sessionId, contents: turn3Contents, tools }, { gateway }).done;
  assert.equal(r3.status, 200, r3.text);
  assert.equal(sent.length, 3);
  assert.ok(Buffer.byteLength(sent[2].bodyText) <= 2200, `expected wire <= 2200, got ${Buffer.byteLength(sent[2].bodyText)}`);
  const turn3Tool = sent[2].value.messages.find(m => m.role === "tool");
  assert.match(turn3Tool.content, /^\[CCDX: earlier tool output omitted/);

  // Turn 4: Antigravity resends the full original un-trimmed tool output history -> continuation MUST verify cleanly!
  const turn4Contents = [
    ...turn3Contents,
    { role: "model", parts: [{ text: "reply-3" }] },
    { role: "user", parts: [{ text: "<USER_REQUEST>\nfinal check\n</USER_REQUEST>" }] },
  ];
  const r4 = await invoke(handler, { sessionId, contents: turn4Contents, tools }, { gateway }).done;
  assert.equal(r4.status, 200, `continuation must accept original un-trimmed tool output: ${r4.text}`);
  assert.equal(sent.length, 4);
  assert.ok(Buffer.byteLength(sent[3].bodyText) <= 2200);
});

test("Antigravity Copilot route returns 413 noRetry before dispatch and handles privacy expansion safely", async () => {
  const sent = [];
  let expandPrivacy = false;
  const handler = createAntigravityHandler({
    enabled: () => true,
    models: () => catalog,
    antigravityPayloadOptions: { maxBytes: 1200 },
    privacy: {
      async prepareSession(input) {
        if (!expandPrivacy) {
          return { body: input, count: 0, restoreText: v => v, restoreValue: v => v, restoreToolValue: v => v, release() {} };
        }
        const expanded = structuredClone(input);
        expanded.messages.at(-1).content = "P".repeat(1500);
        return { body: expanded, count: 1, restoreText: v => v, restoreValue: v => v, restoreToolValue: v => v, release() {} };
      },
    },
    client: {
      async chatCompletions(value, options) {
        await options.onUpstreamStart();
        sent.push(value);
        return sse("ok");
      },
    },
  });

  // Direct oversized current turn -> 413 without calling upstream.
  const huge = await invoke(handler, {
    model: alias,
    requestType: "agent",
    request: { contents: [{ role: "user", parts: [{ text: "A".repeat(2000) }] }] },
  }).done;
  assert.equal(huge.status, 413, huge.text);
  assert.equal(huge.res.headers["x-should-retry"], "false");
  const hugeBody = JSON.parse(huge.text);
  assert.equal(hugeBody.error.code, "ccdx_request_body_too_large");
  assert.equal(sent.length, 0);

  // Small turn that expands past maxBytes after privacy redaction -> 413 without calling upstream.
  expandPrivacy = true;
  const privacyHuge = await invoke(handler, {
    model: alias,
    requestType: "agent",
    request: { contents: [{ role: "user", parts: [{ text: "small secret" }] }] },
  }).done;
  assert.equal(privacyHuge.status, 413, privacyHuge.text);
  assert.equal(privacyHuge.res.headers["x-should-retry"], "false");
  assert.equal(sent.length, 0);
});

test("Antigravity Copilot compaction still receives oversized text history while optimizing images", async () => {
  const pngBase64 = await makeLargePngBase64(512, 384, 31);
  let compactionReceived = null;
  const handler = createAntigravityHandler({
    enabled: () => true,
    models: () => catalog,
    antigravityPayloadOptions: { maxBytes: 1500 },
    resolveCompactionSource: () => ({ source: "github", model: alias }),
    compaction: {
      async run({ body, native, options }) {
        compactionReceived = body;
        // Simulate compaction shrinking the giant text history before dispatching via native().
        const shrunk = { ...body, messages: [{ role: "user", content: "compacted summary" }] };
        return native(shrunk, options);
      },
    },
    client: {
      async chatCompletions(_value, options) {
        await options.onUpstreamStart();
        return sse("compacted ok");
      },
    },
  });

  const res = await invoke(handler, {
    model: alias,
    requestType: "summarization",
    request: {
      contents: [
        {
          role: "user",
          parts: [
            { text: "H".repeat(5000) },
            { inlineData: { mimeType: "image/png", data: pngBase64 } },
          ],
        },
      ],
    },
  }).done;

  assert.equal(res.status, 200, res.text);
  assert.ok(compactionReceived, "compaction service must receive the oversized text history");
  assert.match(compactionReceived.messages[0].content[1].image_url.url, /^data:image\/webp;base64,/);
});

test("image count overflow rejects before dropping distinct current-turn attachments", async () => {
  const content = [1, 2].map(i => ({ type: "image_url", image_url: { url: fakeImageDataUrl(`current-${i}`) } }));
  const chat = { messages: [{ role: "user", content }] };
  await assert.rejects(
    prepareAntigravityChatPayload(chat, { maxImages: 1, skipInitialOptimization: true }),
    { statusCode: 413, code: "ccdx_antigravity_image_count_limit", noRetry: true },
  );
  assert.equal(chat.messages[0].content.length, 2);
});

test("byte limits preserve the whole current turn across serial tool calls", async () => {
  const currentImage = fakeImageDataUrl("current-attachment", 1600);
  const chat = { messages: [
    { role: "user", content: [{ type: "image_url", image_url: { url: currentImage } }] },
    { role: "assistant", tool_calls: [{ id: "first" }] },
    { role: "tool", tool_call_id: "first", content: "first current result ".repeat(120) },
    { role: "assistant", tool_calls: [{ id: "second" }] },
    { role: "tool", tool_call_id: "second", content: "second current result" },
  ] };
  await assert.rejects(
    prepareAntigravityChatPayload(chat, { maxBytes: 1200, skipInitialOptimization: true }),
    { statusCode: 413, noRetry: true },
  );
  assert.equal(findAntigravityCurrentTurnStart(chat.messages), 0);
});

test("the byte budget includes the streaming usage option added by transport", async () => {
  let maxBytes = 2000;
  const sent = [];
  const request = {
    model: alias,
    stream: true,
    messages: [{ role: "user", content: "synthetic streaming budget" }],
  };
  const gateway = { launch: {}, method: "chat-completions" };
  const handler = createAntigravityHandler({
    enabled: () => true,
    models: () => catalog,
    antigravityPayloadOptions: { get maxBytes() { return maxBytes; } },
    client: {
      async chatCompletions(wire, options) {
        await options.onUpstreamStart();
        sent.push({ wire, bytes: Buffer.byteLength(JSON.stringify(withChatStreamUsage(wire))) });
        return sse();
      },
    },
  });
  assert.equal((await invoke(handler, request, { gateway }).done).status, 200);
  maxBytes = sent[0].bytes - 1;
  const overflow = await invoke(handler, request, { gateway }).done;
  assert.equal(overflow.status, 413, overflow.text);
  assert.equal(sent.length, 1);
});

test("saved upstream_body_limit_mib hot-reloads on Antigravity and Copilot Responses payload preparation while env keeps precedence", async t => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { prepareResponsesPayload } = await import("../src/image-optimization.mjs");
  const { writeUpstreamBodyLimitMib } = await import("../src/user-settings.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-upstream-hotreload-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {};
  const MIB = 1024 * 1024;
  const chat = { model: "gemini-4-carbon", messages: [{ role: "user", content: "hello" }] };
  const reqBody = { model: "gpt-5.4", input: [{ type: "message", role: "user", content: "hello" }] };

  const initialChat = await prepareAntigravityChatPayload(chat, { env, home, skipInitialOptimization: true });
  const initialResponses = await prepareResponsesPayload(reqBody, { env, home, useSavedLimit: true, skipInitialOptimization: true });
  assert.equal(initialChat.targetBytes, 30 * MIB);
  assert.equal(initialResponses.targetBytes, 30 * MIB);

  writeUpstreamBodyLimitMib(48, { env, home });
  const raisedChat = await prepareAntigravityChatPayload(chat, { env, home, skipInitialOptimization: true });
  const raisedEnforced = enforceAntigravityChatByteBudget(chat, { env, home });
  const raisedResponses = await prepareResponsesPayload(reqBody, { env, home, useSavedLimit: true, skipInitialOptimization: true });
  assert.equal(raisedChat.targetBytes, 48 * MIB);
  assert.equal(raisedEnforced.targetBytes, 48 * MIB);
  assert.equal(raisedResponses.targetBytes, 48 * MIB);

  const envOverride = { CCDX_MAX_UPSTREAM_BODY_BYTES: String(20 * MIB) };
  assert.equal((await prepareAntigravityChatPayload(chat, { env: envOverride, home, skipInitialOptimization: true })).targetBytes, 20 * MIB);
  assert.equal((await prepareResponsesPayload(reqBody, { env: envOverride, home, useSavedLimit: true, skipInitialOptimization: true })).targetBytes, 20 * MIB);

  writeUpstreamBodyLimitMib(null, { env, home });
  assert.equal((await prepareAntigravityChatPayload(chat, { env, home, skipInitialOptimization: true })).targetBytes, 30 * MIB);
});

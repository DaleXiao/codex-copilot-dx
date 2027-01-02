import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { optimizeImageDataUrl, prepareResponsesPayload } from "../src/image-optimization.mjs";
import { MIB, writeUpstreamBodyLimitMib } from "../src/user-settings.mjs";

test("only Copilot payloads use the saved outbound request limit, with environment priority", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-copilot-outbound-scope-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: path.join(home, "config") };
  const body = { model: "test-model", input: "synthetic request" };
  writeUpstreamBodyLimitMib(8, { env, home });

  assert.equal((await prepareResponsesPayload(body, { env, home })).targetBytes, 30 * MIB);
  assert.equal((await prepareResponsesPayload(body, { env, home, useSavedLimit: true })).targetBytes, 8 * MIB);

  env.CCDX_MAX_UPSTREAM_BODY_BYTES = String(42 * MIB);
  for (const useSavedLimit of [false, true]) {
    assert.equal((await prepareResponsesPayload(body, { env, home, useSavedLimit })).targetBytes, 42 * MIB);
  }
});

for (const stringified of [false, true]) {
  for (const changes of [false, true]) {
    test(`image payload reuses exact serialization after a ${changes ? "successful" : "no-op"} profile (${stringified ? "tool JSON" : "message"})`, async () => {
      const original = `data:image/png;base64,${Buffer.alloc(9000, 65).toString("base64")}`;
      const reduced = `data:image/webp;base64,${Buffer.alloc(300, 66).toString("base64")}`;
      const parts = [
        { type: "input_text", text: '保留引号 " 和换行\n' },
        { type: "input_image", image_url: original, detail: "high" },
      ];
      const body = {
        model: "gpt-5.6-sol",
        input: [stringified
          ? { type: "function_call_output", call_id: "call_image", output: JSON.stringify(parts) }
          : { type: "message", role: "user", content: parts }],
      };
      const stringify = JSON.stringify;
      const warn = console.warn;
      let serializations = 0;
      const qualities = [];
      JSON.stringify = function (value, ...args) {
        if (value === body) serializations += 1;
        return stringify(value, ...args);
      };
      console.warn = () => {};
      let result;
      try {
        result = await prepareResponsesPayload(body, {
          maxBytes: 2000,
          profiles: [{ maxDim: 1600, quality: 75 }],
          optimizeImage: async (value, { quality }) => {
            qualities.push(quality);
            assert.equal(value, original);
            return changes && quality === 75 ? reduced : value;
          },
        });
      } finally {
        JSON.stringify = stringify;
        console.warn = warn;
      }
      assert.equal(serializations, changes ? 2 : 1);
      assert.deepEqual(qualities, [82, 75]);
      assert.equal(result.bodyText, JSON.stringify(body));
      assert.equal(result.bodyBytes, Buffer.byteLength(result.bodyText));
      assert.equal(result.overBudget, !changes);
      assert.equal(result.adapted, changes);
      const outputParts = stringified ? JSON.parse(body.input[0].output) : body.input[0].content;
      assert.deepEqual(outputParts, [parts[0], { type: "input_image", image_url: changes ? reduced : original, detail: "high" }]);
    });
  }
}

test("prepareResponsesPayload defers base64 byte sizing on under-budget cache hits and still rejects line breaks", async () => {
  const validSmall = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const uppercaseDuplicate = validSmall.replace("image/png", "IMAGE/PNG");
  const withNewline = `data:image/png;base64,AAAA\nBBBB`;
  const withCarriageReturn = `data:image/png;base64,AAAA\rBBBB`;

  assert.equal(await optimizeImageDataUrl(withNewline), withNewline);
  assert.equal(await optimizeImageDataUrl(withCarriageReturn), withCarriageReturn);

  // Prime cache with the small image (returns unchanged below IMG_MIN_BYTES once cached).
  await optimizeImageDataUrl(validSmall, { model: "gpt-5.6-sol" });

  const originalByteLength = Buffer.byteLength;
  let base64ByteLengthCalls = 0;
  Buffer.byteLength = function countedByteLength(value, encoding) {
    if (encoding === "base64") base64ByteLengthCalls += 1;
    return originalByteLength.call(this, value, encoding);
  };
  try {
    const body = {
      model: "gpt-5.6-sol",
      input: [{
        type: "message",
        role: "user",
        content: [
          { type: "input_image", image_url: validSmall },
          { type: "input_image", image_url: uppercaseDuplicate },
          { type: "input_image", image_url: withNewline },
          { type: "input_image", image_url: withCarriageReturn },
        ],
      }],
    };
    const result = await prepareResponsesPayload(body, { maxBytes: 1024 * 1024 });
    assert.equal(result.overBudget, false);
    assert.equal(base64ByteLengthCalls, 0);
    assert.equal(body.input[0].content[2].image_url, withNewline);
    assert.equal(body.input[0].content[3].image_url, withCarriageReturn);
  } finally {
    Buffer.byteLength = originalByteLength;
  }
});

test("prepareResponsesPayload oversize fallback recompresses pre-mutation originals and ignores zero-byte base64", async () => {
  const original = `data:IMAGE/PNG;base64,${Buffer.alloc(6000, 70).toString("base64")}`;
  const baseOptimized = `data:image/webp;base64,${Buffer.alloc(4000, 71).toString("base64")}`;
  const oversizeOptimized = `data:image/webp;base64,${Buffer.alloc(200, 72).toString("base64")}`;
  const zeroDecoded = "data:image/png;base64,===";
  const seenForceInputs = [];
  const warn = console.warn;
  console.warn = () => {};
  try {
    const body = {
      model: "gpt-5.6-sol",
      input: [{
        type: "message",
        role: "user",
        content: [
          { type: "input_image", image_url: original },
          { type: "input_image", image_url: original.replace("IMAGE/PNG", "image/png") },
          { type: "input_image", image_url: zeroDecoded },
        ],
      }],
    };
    const result = await prepareResponsesPayload(body, {
      maxBytes: 2000,
      profiles: [{ maxDim: 1600, quality: 75 }],
      optimizeImage: async (value, { force }) => {
        if (value === zeroDecoded) return value;
        if (!force) return baseOptimized;
        seenForceInputs.push(value);
        return oversizeOptimized;
      },
    });
    assert.equal(result.adapted, true);
    assert.equal(result.overBudget, false);
    assert.deepEqual(seenForceInputs, [original]);
    assert.equal(body.input[0].content[0].image_url, oversizeOptimized);
    assert.equal(body.input[0].content[1].image_url, oversizeOptimized);
    assert.equal(body.input[0].content[2].image_url, zeroDecoded);
  } finally {
    console.warn = warn;
  }
});

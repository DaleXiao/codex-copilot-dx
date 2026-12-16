import { test } from "node:test";
import assert from "node:assert/strict";
import { responsesHistoricalImageStats } from "../src/responses-byte-budget.mjs";
import {
  adaptivePayloadTargetBytes,
  applyResponsesImagePressure,
  createResponsesImagePressureController,
  responsesImagePressureEligible,
} from "../src/responses-image-pressure.mjs";
import { setResponseHistoryPressureRoot } from "../src/responses-request.mjs";

function imageMessage(index, size = 128) {
  return {
    type: "message",
    role: "user",
    content: [{
      type: "input_image",
      image_url: `data:image/png;base64,${Buffer.alloc(size, index + 1).toString("base64")}`,
    }],
  };
}

function requestContext(historicalImages, current = [{ type: "message", role: "user", content: "continue" }]) {
  return {
    body: {
      model: "gpt-5.6-sol",
      stream: true,
      input: [
        ...Array.from({ length: historicalImages }, (_, index) => imageMessage(index)),
        ...structuredClone(current),
      ],
    },
    currentInputStart: historicalImages,
    historyRootId: "resp_root",
  };
}

test("adaptive image history skips serialization when no historical images exist", () => {
  const context = requestContext(0);
  const serializable = context.body;
  let serializations = 0;
  context.body = {
    ...serializable,
    toJSON() {
      serializations += 1;
      return serializable;
    },
  };

  const result = applyResponsesImagePressure(context);

  assert.equal(serializations, 0);
  assert.equal(result.adapted, false);
  assert.equal(result.initialBodyBytes, null);
  assert.equal(result.bodyBytes, null);
});

test("adaptive image history leaves the normal 24-image window byte-for-byte unchanged", () => {
  const context = requestContext(24);
  const before = JSON.stringify(context.body);

  const result = applyResponsesImagePressure(context);

  assert.equal(result.adapted, false);
  assert.equal(result.pressureEligible, false);
  assert.equal(JSON.stringify(context.body), before);
});

test("adaptive image history keeps current images and at most 16 recent historical images", () => {
  const current = [imageMessage(30), { type: "message", role: "user", content: "current text" }];
  const currentImage = current[0].content[0].image_url;
  const context = requestContext(25, current);

  const result = applyResponsesImagePressure(context);
  const stats = responsesHistoricalImageStats(context.body.input, context.currentInputStart);

  assert.equal(result.mode, "pressure");
  assert.equal(result.imagesOmitted, 9);
  assert.equal(Object.hasOwn(result, "bodyText"), false);
  assert.equal(stats.historicalImages, 16);
  assert.equal(stats.currentImages, 1);
  assert.equal(context.body.input.at(-2).content[0].image_url, currentImage);
  assert.equal(context.body.input.at(-1).content, "current text");
});

test("adaptive image history recovery mode uses the stricter 8-image window", () => {
  const context = requestContext(20);

  const result = applyResponsesImagePressure(context, { mode: "recovery" });

  assert.equal(result.mode, "recovery");
  assert.equal(result.imagesOmitted, 12);
  assert.equal(result.historicalImages, 8);
  assert.equal(result.currentImages, 0);
});

test("adaptive image history can trigger on body bytes without dropping current input", () => {
  const current = [imageMessage(20, 1024)];
  const currentImage = current[0].content[0].image_url;
  const context = requestContext(2, current);

  const result = applyResponsesImagePressure(context, {
    policy: {
      triggerHistoricalImages: 99,
      triggerBodyBytes: 1000,
      pressureHistoricalImages: 16,
      pressureBodyBytes: 1800,
    },
  });

  assert.equal(result.pressureEligible, true);
  assert.ok(result.imagesOmitted > 0);
  assert.equal(responsesHistoricalImageStats(context.body.input, context.currentInputStart).currentImages, 1);
  assert.equal(context.body.input.at(-1).content[0].image_url, currentImage);
});

test("image pressure eligibility is read-only and recovery-only application is a no-op before timeout", () => {
  const context = requestContext(25);
  const before = JSON.stringify(context.body);
  const controller = createResponsesImagePressureController();

  assert.equal(responsesImagePressureEligible(context), true);
  assert.equal(controller.isEligible(context), true);
  assert.equal(controller.applyRecovery(context), null);
  assert.equal(JSON.stringify(context.body), before);

  controller.markTimeout(context.historyRootId, { eligible: true });
  const recovery = controller.applyRecovery(context);
  assert.equal(recovery.mode, "recovery");
  assert.equal(recovery.historicalImages, 8);
});

test("image pressure recovery is isolated per history tree and clears after two successes", () => {
  const controller = createResponsesImagePressureController();
  assert.equal(controller.markTimeout("resp_a", { eligible: true }), true);

  const treeA = requestContext(10);
  treeA.historyRootId = "resp_a";
  const treeB = requestContext(10);
  treeB.historyRootId = "resp_b";

  assert.equal(controller.apply(treeA).historicalImages, 8);
  assert.equal(controller.apply(treeB).adapted, false);
  assert.equal(controller.snapshot().active_recovery_trees, 1);
  assert.equal(controller.markSuccess("resp_a"), false);
  assert.equal(controller.markSuccess("resp_a"), true);
  assert.equal(controller.snapshot().active_recovery_trees, 0);
});

test("image pressure recovery expires and remains bounded", () => {
  let timestamp = 0;
  const controller = createResponsesImagePressureController({
    now: () => timestamp,
    maxEntries: 2,
    recoveryTtlMs: 100,
  });
  controller.markTimeout("resp_a", { eligible: true });
  controller.markTimeout("resp_b", { eligible: true });
  controller.markTimeout("resp_c", { eligible: true });
  assert.equal(controller.snapshot().active_recovery_trees, 2);

  timestamp = 101;
  assert.equal(controller.snapshot().active_recovery_trees, 0);
});

test("image pressure cooperatively stops long synchronous scans", () => {
  const context = requestContext(256);
  const deadline = new Error("prepare deadline exceeded");
  let checks = 0;

  assert.throws(() => applyResponsesImagePressure(context, {
    assertActive() {
      checks += 1;
      if (checks === 4) throw deadline;
    },
  }), (error) => error === deadline);
  assert.equal(checks, 4);
});

test("stateless multi-turn visual history adapts earlier screenshots while preserving historyInputItems and trailing turn", () => {
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "start" }] },
  ];
  for (let turn = 1; turn <= 12; turn += 1) {
    input.push(
      { type: "function_call", call_id: `call_${turn}`, name: "cua_repl", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: `call_${turn}`,
        output: [{
          type: "input_image",
          image_url: `data:image/png;base64,${Buffer.alloc(128, turn).toString("base64")}`,
        }],
      },
    );
  }
  const latestUrl = input.at(-1).output[0].image_url;
  const originalSnapshot = structuredClone(input);
  const context = {
    body: { model: "gemini-4-neon", stream: true, input },
    currentInputStart: 0,
    historyRootId: null,
    historyInputItems: input,
  };
  setResponseHistoryPressureRoot(context, "session:stateless-thread");
  const controller = createResponsesImagePressureController({
    policy: { triggerHistoricalImages: 6, pressureHistoricalImages: 4 },
  });

  const result = controller.apply(context);
  assert.equal(result.adapted, true);
  assert.equal(result.historicalImages, 4);
  assert.equal(result.currentImages, 1);
  assert.equal(context.body.input.at(-1).output[0].image_url, latestUrl);
  assert.deepEqual(context.historyInputItems, originalSnapshot);
});

test("image pressure controller tracks bounded expiring learned 413 payload ceilings", () => {
  assert.equal(adaptivePayloadTargetBytes(5_000_000, 0), 3_250_000);
  assert.equal(adaptivePayloadTargetBytes(3_250_000, 1), 1_625_000);

  let timestamp = 1000;
  const controller = createResponsesImagePressureController({
    now: () => timestamp,
    maxEntries: 2,
    recoveryTtlMs: 500,
  });

  assert.equal(controller.payloadCeiling("session:a"), null);
  assert.equal(controller.recordPayloadTooLarge("session:a", {
    rejectedBytes: 5_000_000,
    succeededBytes: 3_100_000,
    imagesOmitted: 4,
  }), 3_100_000);
  assert.equal(controller.payloadCeiling("session:a"), 3_100_000);
  // Learned 413 ceilings stay active across normal turn successes until TTL expiry or clear.
  controller.markSuccess("session:a");
  controller.markSuccess("session:a");
  assert.equal(controller.payloadCeiling("session:a"), 3_100_000);

  controller.recordPayloadTooLarge("session:b", { rejectedBytes: 4_000_000 });
  controller.recordPayloadTooLarge("session:c", { rejectedBytes: 4_000_000 });
  assert.equal(controller.payloadCeiling("session:a"), null);
  assert.equal(controller.snapshot().active_payload_ceilings, 2);
  assert.equal(controller.snapshot().payload_413_recorded, 3);
  assert.equal(controller.snapshot().payload_413_adaptations, 1);
  assert.equal(controller.snapshot().historical_images_omitted, 4);

  assert.equal(controller.clear("session:b"), true);
  assert.equal(controller.payloadCeiling("session:b"), null);
  timestamp = 1600;
  assert.equal(controller.payloadCeiling("session:c"), null);
  assert.equal(controller.snapshot().active_payload_ceilings, 0);

  const scoped = createResponsesImagePressureController({
    now: () => timestamp,
    recoveryTtlMs: 1_000,
  });
  scoped.recordPayloadTooLarge('["chat","github","codex","gpt-4o"]\0session:shared', {
    rejectedBytes: 5_000_000,
    succeededBytes: 2_500_000,
    rootId: "session:shared",
  });
  scoped.recordPayloadTooLarge('["chat","api_custom","api:v1","gpt-4o"]\0session:shared', {
    rejectedBytes: 4_000_000,
    succeededBytes: 2_000_000,
    rootId: "session:shared",
  });
  scoped.recordPayloadTooLarge('["chat","github","codex","gpt-4o"]\0session:other', {
    rejectedBytes: 4_000_000,
    succeededBytes: 2_200_000,
    rootId: "session:other",
  });
  assert.equal(scoped.snapshot().active_payload_ceilings, 3);
  assert.equal(scoped.markTimeout('["chat","github","codex","gpt-4o"]\0session:shared', {
    eligible: true,
    rootId: "session:shared",
  }), true);
  assert.equal(scoped.markTimeout('["responses","github","codex","gpt-4o"]\0session:shared', {
    eligible: true,
    rootId: "session:shared",
  }), true);
  assert.equal(scoped.markTimeout('["chat","github","codex","gpt-4o"]\0session:other', {
    eligible: true,
    rootId: "session:other",
  }), true);
  assert.equal(scoped.snapshot().active_recovery_trees, 3);
  assert.equal(scoped.clear("session:shared"), true);
  assert.equal(scoped.payloadCeiling('["chat","github","codex","gpt-4o"]\0session:shared'), null);
  assert.equal(scoped.payloadCeiling('["chat","api_custom","api:v1","gpt-4o"]\0session:shared'), null);
  assert.equal(scoped.payloadCeiling('["chat","github","codex","gpt-4o"]\0session:other'), 2_200_000);
  assert.equal(scoped.snapshot().active_recovery_trees, 1);
  assert.equal(scoped.markSuccess('["chat","github","codex","gpt-4o"]\0session:shared'), false);
  assert.equal(scoped.markSuccess('["chat","github","codex","gpt-4o"]\0session:other'), false);
  assert.equal(scoped.markSuccess('["chat","github","codex","gpt-4o"]\0session:other'), true);
  assert.equal(scoped.snapshot().active_recovery_trees, 0);
});

test("image pressure skips JSON.stringify on below-threshold multi-MB base64 payloads and falls back on toJSON", () => {
  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = function (...args) {
    stringifyCalls += 1;
    return originalStringify.apply(this, args);
  };
  try {
    // 2 MB raw -> ~2.67 MB base64 (> triggerBodyBytes / 6 so worst-case 6x exceeds 4 MB,
    // while exact UTF-8 byte length of clean ASCII base64 is safely below 4 MB).
    const largeImage = imageMessage(0, 2 * 1024 * 1024);
    const context = {
      body: {
        model: "gpt-5.6-sol",
        stream: true,
        input: [largeImage, { type: "message", role: "user", content: "continue" }],
      },
      currentInputStart: 1,
      historyRootId: "resp_fast",
    };

    assert.equal(responsesImagePressureEligible(context), false);
    const normal = applyResponsesImagePressure(context);
    assert.equal(normal.adapted, false);
    assert.equal(normal.pressureEligible, false);
    assert.equal(normal.initialBodyBytes, null);
    assert.equal(stringifyCalls, 0);

    // Recovery mode also skips serialization when safely under recovery image & byte thresholds.
    const smallRecovery = requestContext(2);
    const recoverySkipped = applyResponsesImagePressure(smallRecovery, { mode: "recovery" });
    assert.equal(recoverySkipped.adapted, false);
    assert.equal(recoverySkipped.initialBodyBytes, null);
    assert.equal(stringifyCalls, 0);

    // Recovery mode triggers exact serialization and trims when exceeding recoveryBodyBytes.
    const largeRecovery = {
      body: {
        model: "gpt-5.6-sol",
        stream: true,
        input: [imageMessage(0, 1200), imageMessage(1, 1200), { type: "message", role: "user", content: "continue" }],
      },
      currentInputStart: 2,
      historyRootId: "resp_rec",
    };
    const adaptedRecovery = applyResponsesImagePressure(largeRecovery, {
      mode: "recovery",
      policy: { recoveryHistoricalImages: 8, recoveryBodyBytes: 2000, triggerBodyBytes: 50000 },
    });
    assert.equal(adaptedRecovery.adapted, true);
    assert.equal(adaptedRecovery.mode, "recovery");
    assert.ok(stringifyCalls > 0);

    // Objects with custom toJSON() bypass the upper-bound shortcut and fall back to exact JSON.stringify.
    stringifyCalls = 0;
    const expanded = requestContext(2);
    expanded.body.extra = { toJSON: () => "x".repeat(5000) };
    const result = applyResponsesImagePressure(expanded, {
      policy: { triggerHistoricalImages: 24, triggerBodyBytes: 2000, pressureBodyBytes: 1500 },
    });
    assert.ok(stringifyCalls > 0);
    assert.equal(result.pressureEligible, true);
    assert.equal(result.adapted, true);
  } finally {
    JSON.stringify = originalStringify;
  }
});

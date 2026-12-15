import {
  responsesHistoricalImageStats,
  trimResponsesHistoricalImages,
} from "./responses-byte-budget.mjs";
import { responseHistoryPressureRootId } from "./responses-request.mjs";

const MIB = 1024 * 1024;

export function adaptivePayloadTargetBytes(rejectedBytes, attempt = 0) {
  const bytes = Number.isFinite(rejectedBytes) && rejectedBytes > 0 ? Math.floor(rejectedBytes) : 0;
  if (bytes <= 1) return 1;
  const factor = attempt === 0 ? 0.65 : 0.5;
  return Math.min(bytes - 1, Math.max(1, Math.floor(bytes * factor)));
}

const DEFAULT_RESPONSES_IMAGE_PRESSURE_POLICY = Object.freeze({
  triggerHistoricalImages: 24,
  triggerBodyBytes: 18 * MIB,
  pressureHistoricalImages: 16,
  pressureBodyBytes: 16 * MIB,
  recoveryHistoricalImages: 8,
  recoveryBodyBytes: 10 * MIB,
});

function normalizedPolicy(policy = {}) {
  return { ...DEFAULT_RESPONSES_IMAGE_PRESSURE_POLICY, ...policy };
}

function bodyPayload(body, assertActive) {
  assertActive?.();
  const bodyText = JSON.stringify(body);
  assertActive?.();
  return { bodyText, bodyBytes: Buffer.byteLength(bodyText) };
}

export function responsesImagePressureEligible(reqContext, {
  assertActive,
  policy: policyOverrides,
} = {}) {
  const policy = normalizedPolicy(policyOverrides);
  const currentInputStart = Number.isFinite(reqContext?.currentInputStart)
    ? reqContext.currentInputStart
    : 0;
  const images = responsesHistoricalImageStats(reqContext?.body?.input, currentInputStart, { assertActive });
  if (images.historicalImages === 0) return false;
  if (images.historicalImages > policy.triggerHistoricalImages) return true;
  return bodyPayload(reqContext?.body, assertActive).bodyBytes > policy.triggerBodyBytes;
}

export function applyResponsesImagePressure(reqContext, {
  assertActive,
  mode = "normal",
  policy: policyOverrides,
} = {}) {
  const policy = normalizedPolicy(policyOverrides);
  const body = reqContext?.body;
  const currentInputStart = Number.isFinite(reqContext?.currentInputStart)
    ? reqContext.currentInputStart
    : 0;
  assertActive?.();
  const initialImages = responsesHistoricalImageStats(body?.input, currentInputStart, { assertActive });
  if (initialImages.historicalImages === 0) {
    return {
      mode: "normal",
      pressureEligible: false,
      adapted: false,
      imagesOmitted: 0,
      initialBodyBytes: null,
      bodyBytes: null,
      initialHistoricalImages: 0,
      historicalImages: 0,
      currentImages: initialImages.currentImages,
      overBudget: false,
      overImageBudget: false,
    };
  }

  const initial = bodyPayload(body, assertActive);
  const pressureEligible = initialImages.historicalImages > 0 && (
    initialImages.historicalImages > policy.triggerHistoricalImages
      || initial.bodyBytes > policy.triggerBodyBytes
  );
  const recovery = mode === "recovery";
  const maxHistoricalImages = recovery
    ? policy.recoveryHistoricalImages
    : policy.pressureHistoricalImages;
  const targetBytes = recovery ? policy.recoveryBodyBytes : policy.pressureBodyBytes;
  const shouldAdapt = initialImages.historicalImages > 0 && (recovery
    ? initialImages.historicalImages > maxHistoricalImages || initial.bodyBytes > targetBytes
    : pressureEligible);

  if (!shouldAdapt) {
    return {
      mode: "normal",
      pressureEligible,
      adapted: false,
      imagesOmitted: 0,
      initialBodyBytes: initial.bodyBytes,
      bodyBytes: initial.bodyBytes,
      initialHistoricalImages: initialImages.historicalImages,
      historicalImages: initialImages.historicalImages,
      currentImages: initialImages.currentImages,
      overBudget: false,
      overImageBudget: false,
    };
  }

  if (Array.isArray(reqContext?.historyInputItems) && reqContext.historyInputItems === body?.input) {
    reqContext.historyInputItems = structuredClone(reqContext.historyInputItems);
  }
  const trimmed = trimResponsesHistoricalImages(body, {
    assertActive,
    currentInputStart,
    maxHistoricalImages,
    targetBytes,
    initialBodyText: initial.bodyText,
    initialBodyBytes: initial.bodyBytes,
  });
  const { bodyText: _bodyText, ...trimmedResult } = trimmed;
  return {
    mode: recovery ? "recovery" : "pressure",
    pressureEligible: pressureEligible || recovery,
    initialBodyBytes: initial.bodyBytes,
    initialHistoricalImages: initialImages.historicalImages,
    ...trimmedResult,
  };
}

export function createResponsesImagePressureController({
  now = Date.now,
  maxEntries = 256,
  recoveryTtlMs = 10 * 60 * 1000,
  successesToClear = 2,
  policy: policyOverrides,
} = {}) {
  const policy = normalizedPolicy(policyOverrides);
  const recovery = new Map();
  const payloadCeilings = new Map();
  const counters = {
    adaptedRequests: 0,
    imagesOmitted: 0,
    recoveryActivations: 0,
    timeoutsRecorded: 0,
    payload413Recorded: 0,
    payload413Adaptations: 0,
  };

  const pruneMap = (map, timestamp) => {
    for (const [key, state] of map) {
      if (state.expiresAt <= timestamp) map.delete(key);
    }
    while (map.size > maxEntries) map.delete(map.keys().next().value);
  };

  const prune = () => {
    const timestamp = now();
    pruneMap(recovery, timestamp);
    pruneMap(payloadCeilings, timestamp);
  };

  const modeFor = (rootId) => {
    prune();
    return rootId && recovery.has(rootId) ? "recovery" : "normal";
  };

  return Object.freeze({
    apply(reqContext, { assertActive } = {}) {
      const result = applyResponsesImagePressure(reqContext, {
        assertActive,
        mode: modeFor(responseHistoryPressureRootId(reqContext)),
        policy,
      });
      if (result.adapted) {
        counters.adaptedRequests += 1;
        counters.imagesOmitted += result.imagesOmitted;
      }
      return result;
    },
    isEligible(reqContext, { assertActive } = {}) {
      return responsesImagePressureEligible(reqContext, { assertActive, policy });
    },
    applyRecovery(reqContext, { assertActive } = {}) {
      if (modeFor(responseHistoryPressureRootId(reqContext)) !== "recovery") return null;
      const result = applyResponsesImagePressure(reqContext, {
        assertActive,
        mode: "recovery",
        policy,
      });
      if (result.adapted) {
        counters.adaptedRequests += 1;
        counters.imagesOmitted += result.imagesOmitted;
      }
      return result;
    },
    payloadCeiling(key) {
      if (!key) return null;
      prune();
      return payloadCeilings.get(key)?.targetBytes ?? null;
    },
    recordPayloadTooLarge(key, { rejectedBytes, succeededBytes = 0, imagesOmitted = 0, rootId = null } = {}) {
      if (!key || !(Number.isFinite(rejectedBytes) && rejectedBytes > 0)) return null;
      prune();
      const rejected = Math.floor(rejectedBytes);
      const existing = payloadCeilings.get(key);
      const candidateTarget = Number.isFinite(succeededBytes) && succeededBytes > 0 && succeededBytes < rejected
        ? Math.max(1, Math.floor(succeededBytes))
        : adaptivePayloadTargetBytes(rejected, 0);
      const targetBytes = existing && existing.targetBytes < rejected
        ? Math.min(existing.targetBytes, candidateTarget)
        : candidateTarget;
      const normalizedRootId = typeof rootId === "string" && rootId ? rootId : (existing?.rootId || null);
      payloadCeilings.delete(key);
      payloadCeilings.set(key, {
        targetBytes,
        rejectedBytes: rejected,
        rootId: normalizedRootId,
        expiresAt: now() + recoveryTtlMs,
      });
      counters.payload413Recorded += 1;
      if (succeededBytes > 0 && succeededBytes < rejected) {
        counters.payload413Adaptations += 1;
        counters.adaptedRequests += 1;
        if (imagesOmitted > 0) counters.imagesOmitted += imagesOmitted;
      }
      prune();
      return targetBytes;
    },
    recordPayloadAdaptation({ imagesOmitted = 0 } = {}) {
      counters.payload413Adaptations += 1;
      counters.adaptedRequests += 1;
      if (imagesOmitted > 0) counters.imagesOmitted += imagesOmitted;
    },
    markTimeout(key, { eligible = false, rootId = null } = {}) {
      if (!key || !eligible) return false;
      prune();
      const existing = recovery.get(key);
      const normalizedRootId = typeof rootId === "string" && rootId ? rootId : (existing?.rootId || null);
      recovery.delete(key);
      recovery.set(key, {
        expiresAt: now() + recoveryTtlMs,
        successes: 0,
        ...(normalizedRootId ? { rootId: normalizedRootId } : {}),
      });
      counters.timeoutsRecorded += 1;
      if (!existing) counters.recoveryActivations += 1;
      prune();
      return true;
    },
    markSuccess(key) {
      if (!key) return false;
      prune();
      const state = recovery.get(key);
      if (!state) return false;
      state.successes += 1;
      if (state.successes >= successesToClear) {
        recovery.delete(key);
        return true;
      }
      return false;
    },
    clear(rootId) {
      if (!rootId) return false;
      let clearedRecovery = recovery.delete(rootId);
      for (const [key, state] of recovery) {
        if (state.rootId === rootId) {
          recovery.delete(key);
          clearedRecovery = true;
        }
      }
      let clearedCeiling = payloadCeilings.delete(rootId);
      for (const [key, state] of payloadCeilings) {
        if (state.rootId === rootId) {
          payloadCeilings.delete(key);
          clearedCeiling = true;
        }
      }
      return clearedRecovery || clearedCeiling;
    },
    snapshot() {
      prune();
      return {
        active_recovery_trees: recovery.size,
        active_payload_ceilings: payloadCeilings.size,
        adapted_requests: counters.adaptedRequests,
        historical_images_omitted: counters.imagesOmitted,
        recovery_activations: counters.recoveryActivations,
        timeouts_recorded: counters.timeoutsRecorded,
        payload_413_recorded: counters.payload413Recorded,
        payload_413_adaptations: counters.payload413Adaptations,
        recovery_ttl_ms: recoveryTtlMs,
        pressure_image_limit: policy.pressureHistoricalImages,
        recovery_image_limit: policy.recoveryHistoricalImages,
      };
    },
  });
}

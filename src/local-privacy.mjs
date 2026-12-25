import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { DEFAULT_PRIVACY_MODE, DEFAULT_PRIVACY_OCR_ENGINE, PRIVACY_MODES, PRIVACY_OCR_ENGINES, readUserSettings, userSettingsPath } from "./user-settings.mjs";
import { withFileLockSync } from "./lock.mjs";
import { atomicWriteFileIfChangedSync } from "./atomic-file.mjs";
import { createChangeSignal } from "./activity-events.mjs";
import { createPrivacyModel, privacyFailure, privacyPaths, PRIVACY_MODEL_REVISION } from "./privacy-model.mjs";
import { maskPrivacyRequest, observePrivacyDelivery, protectPrivacyResponse, createPrivacyRuleCache, PRIVACY_RULE_CACHE_MIN_LENGTH, privacySessionMappings, restorePrivacyMappings } from "./privacy-transform.mjs";
import { maskPrivacyImages, requestHasInlineImages } from "./privacy-image.mjs";
import { createPrivacyDetection, PRIVACY_BATCH_BYTES } from "./privacy-detection.mjs";
import { createPrivacyDetectionCacheStore } from "./privacy-detection-cache-store.mjs";
import { acquireSharedPrivacyLease, clearCompiledPrivacyCaches, clearLegacyCompiledPrivacyCaches, hasCompiledPrivacyCache, hasForeignActivePrivacyLease, hasLegacyCompiledPrivacyCache, measureRegularFileBytes, probePrivacyDiskCacheBytes, withExclusivePrivacyDirectories } from "./privacy-cache-maintenance.mjs";
import { markRequestObservation, markRequestPhase } from "./stream-performance.mjs";

const WINDOWS_ANTIGRAVITY_LARGE_WAIT_MS = 45_000;
const BALANCED_NORMAL_WAIT_MS = 15_000;
const BALANCED_BEHIND_WAIT_MS = 2_000;
const BALANCED_BEHIND_DURATION_MS = 60_000;
const CACHE_PROBE_TTL_MS = 2_000;

export function createLocalPrivacy(options = {}) {
  const changes = createChangeSignal(), secret = randomBytes(32), responses = new WeakMap(), policies = new WeakMap();
  const now = options.now || Date.now;
  const balancedWaitMs = Number.isSafeInteger(options.balancedWaitMs) && options.balancedWaitMs > 0 ? options.balancedWaitMs : BALANCED_NORMAL_WAIT_MS;
  const behindWaitMs = Number.isSafeInteger(options.behindWaitMs) && options.behindWaitMs > 0 ? options.behindWaitMs : BALANCED_BEHIND_WAIT_MS;
  const behindDurationMs = Number.isSafeInteger(options.behindDurationMs) && options.behindDurationMs > 0 ? options.behindDurationMs : BALANCED_BEHIND_DURATION_MS;
  const env = options.env ?? process.env;
  const resolvePersistCache = saved => env.CCDX_PRIVACY_PERSIST_CACHE === "1"
    ? true
    : env.CCDX_PRIVACY_PERSIST_CACHE === "0"
      ? false
      : saved.privacy_persist_cache === true;
  const settingsOptions = { ...options, strict: true }, absentPolicy = { enabled: false, personal: false, mode: DEFAULT_PRIVACY_MODE, images: false, ocr_engine: DEFAULT_PRIVACY_OCR_ENGINE, persist_cache: env.CCDX_PRIVACY_PERSIST_CACHE === "1" };
  let cachedPolicy;
  const settings = () => {
    const file = userSettingsPath(settingsOptions), stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) { cachedPolicy = undefined;return absentPolicy; }
    const previous = cachedPolicy?.stat;
    // Check on every decision. No TTL: in-place edits, replacements and
    // permission changes invalidate the last strictly validated policy.
    if (previous && cachedPolicy.file === file && stat.ino !== 0n && previous.ino === stat.ino && previous.dev === stat.dev
      && previous.mtimeNs === stat.mtimeNs && previous.ctimeNs === stat.ctimeNs && previous.size === stat.size && previous.mode === stat.mode) return cachedPolicy.policy;
    const saved = readUserSettings(settingsOptions);
    const policy = {
      enabled: saved.privacy_enabled === true,
      personal: saved.privacy_personal === true,
      mode: saved.privacy_mode ?? DEFAULT_PRIVACY_MODE,
      images: saved.privacy_images === true,
      ocr_engine: saved.privacy_ocr_engine ?? DEFAULT_PRIVACY_OCR_ENGINE,
      persist_cache: resolvePersistCache(saved),
    };
    cachedPolicy = { file, stat, policy };return policy;
  };
  const livePolicySafe = () => {
    try { return settings(); }
    catch { return null; }
  };
  const allowsPersistence = live => live?.enabled === true && live.persist_cache === true;
  const isPersistenceAllowed = () => allowsPersistence(livePolicySafe());
  let initialized = false;
  let generation = 0, pending = null, ocrPending = null, disposed = false, clearingDiskCaches = false, lastResponse = null, lastCacheAction = null;
  let keyLoaded = false, actionError = null, lastCheck = null, behindUntil = 0;
  let policyEpoch = 0, lastPersistenceAllowed = isPersistenceAllowed(), confirmedComponentRelease = null;
  let cacheProbeAt = -Infinity, cacheProbeKey = "", cacheProbeValue = null;
  const invalidateCacheProbe = () => { cacheProbeAt = -Infinity;cacheProbeKey = "";cacheProbeValue = null; };
  const lockTimeoutMs = Number.isSafeInteger(options.lockTimeoutMs) && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : undefined;
  const model = options.model || createPrivacyModel({
    ...options,
    onCacheMaintenance: invalidateCacheProbe,
    changed: () => {
      if (initialized) syncDiskCache({ allowLoadKey: false, forceUnlink: false });
      changes.changed();
    },
  });
  const paths = model.paths || privacyPaths(options);
  const fallbackLeaseIds = new Set();
  const ownLeaseIds = () => {
    const ids = new Set(fallbackLeaseIds);
    const modelIds = typeof model.activeLeaseIds === "function" ? model.activeLeaseIds() : null;
    if (modelIds) for (const id of modelIds) ids.add(id);
    return ids;
  };
  const rules = createPrivacyRuleCache();
  const diskCache = createPrivacyDetectionCacheStore({ ...options, isPersistenceAllowed });
  function cacheSnapshot(detector, detectionSnap, ruleStats) {
    const diskSnap = detectionSnap?.disk_cache;
    const probeKey = `${detector?.state || ""}:${diskSnap?.saves ?? 0}:${diskSnap?.last_load_status || ""}`;
    const currentNow = now();
    if (!cacheProbeValue || cacheProbeKey !== probeKey || currentNow - cacheProbeAt >= CACHE_PROBE_TTL_MS) {
      cacheProbeValue = probePrivacyDiskCacheBytes({ encryptedCachePath: diskCache.filePath, paths });
      cacheProbeKey = probeKey;
      cacheProbeAt = currentNow;
    }
    const memoryDetectionBytes = Number.isSafeInteger(detectionSnap?.cache_bytes) && detectionSnap.cache_bytes > 0 ? detectionSnap.cache_bytes : 0;
    const memoryRuleBytes = Number.isSafeInteger(ruleStats?.bytes) && ruleStats.bytes > 0 ? ruleStats.bytes : 0;
    const memoryWindowBytes = detector?.state === "ready" && Number.isSafeInteger(detector?.window_cache_bytes) && detector.window_cache_bytes > 0
      ? detector.window_cache_bytes
      : 0;
    const memoryBytes = memoryDetectionBytes + memoryRuleBytes + memoryWindowBytes;
    const legacySharedBytes = Number.isSafeInteger(cacheProbeValue.legacy_shared_bytes) && cacheProbeValue.legacy_shared_bytes > 0 ? cacheProbeValue.legacy_shared_bytes : 0;
    const legacyCoremlBytes = Number.isSafeInteger(cacheProbeValue.legacy_coreml_bytes) && cacheProbeValue.legacy_coreml_bytes > 0 ? cacheProbeValue.legacy_coreml_bytes : 0;
    const legacyE5rtBytes = Number.isSafeInteger(cacheProbeValue.legacy_e5rt_bytes) && cacheProbeValue.legacy_e5rt_bytes > 0 ? cacheProbeValue.legacy_e5rt_bytes : 0;
    const legacyInstallPresent = cacheProbeValue.legacy_install_present === true;
    return {
      total_bytes: cacheProbeValue.disk_bytes + memoryBytes,
      disk_bytes: cacheProbeValue.disk_bytes,
      memory_bytes: memoryBytes,
      encrypted_disk_bytes: cacheProbeValue.encrypted_disk_bytes,
      coreml_bytes: cacheProbeValue.coreml_bytes,
      e5rt_bytes: cacheProbeValue.e5rt_bytes,
      memory_detection_bytes: memoryDetectionBytes,
      memory_rule_bytes: memoryRuleBytes,
      memory_window_bytes: memoryWindowBytes,
      legacy_shared_bytes: legacySharedBytes,
      legacy_coreml_bytes: legacyCoremlBytes,
      legacy_e5rt_bytes: legacyE5rtBytes,
      legacy_install_present: legacyInstallPresent,
      legacy_shared_preserved_reason: (legacySharedBytes > 0 || legacyInstallPresent) ? "legacy_unmanaged" : null,
    };
  }
  const readCacheState = () => model.cacheState?.() ?? model.snapshot?.();
  function syncPolicyEpoch(allowed = isPersistenceAllowed()) {
    if (lastPersistenceAllowed && !allowed) policyEpoch++;
    lastPersistenceAllowed = allowed;
    return allowed;
  }
  function resolveActualComponentRelease(detector) {
    if (detector?.state !== "ready") return null;
    return typeof detector.component_release === "string" && detector.component_release
      ? detector.component_release
      : null;
  }
  function reconcileComponentState(detector) {
    const actualRelease = resolveActualComponentRelease(detector);
    if (actualRelease) {
      if (confirmedComponentRelease !== null && confirmedComponentRelease !== actualRelease) {
        detection.clearMemoryCache();
      }
      confirmedComponentRelease = actualRelease;
    } else if (confirmedComponentRelease !== null) {
      detection.clearMemoryCache();
      confirmedComponentRelease = null;
    }
    return actualRelease;
  }
  function isStagedUpgradeReadyForIdleSwitch(detector) {
    return Boolean(
      detector?.state === "ready"
      && detector.component_update === "staged"
      && typeof detector.component_release === "string"
      && detector.component_release
      && typeof detector.target_component_release === "string"
      && detector.target_component_release
      && detector.component_release !== detector.target_component_release
      && detector.pending_checks === 0
      && !detection.busy()
      && !model.busy()
    );
  }
  function syncDiskCache({ allowLoadKey = false, forceUnlink = true, detector = readCacheState(), persistenceAllowed } = {}) {
    if (disposed) return;
    const actualRelease = reconcileComponentState(detector);
    const allowed = syncPolicyEpoch(persistenceAllowed);
    if (!allowed) {
      diskCache.deactivateAndWipe({ unlinkDisk: true, forceUnlink });
      return;
    }
    if (!actualRelease) {
      diskCache.deactivateAndWipe({ unlinkDisk: false });
      return;
    }
    if (!keyLoaded) {
      if (!allowLoadKey) return;
      loadKey();
    }
    const modelRevision = options.modelRevision ?? PRIVACY_MODEL_REVISION;
    diskCache.activate({ keyBytes: secret, modelRevision, componentRelease: actualRelease });
  }
  const detectionModel = typeof model.activeLeaseIds === "function"
    ? model
    : {
      snapshot: () => model.snapshot?.(),
      find: async (texts, findOptions) => {
        const lease = await acquireSharedPrivacyLease(paths, {
          ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
          createBusyError: () => privacyFailure("shared_cache_busy"),
        });
        if (lease.id) fallbackLeaseIds.add(lease.id);
        try {
          return await model.find(texts, findOptions);
        } finally {
          if (lease.id) fallbackLeaseIds.delete(lease.id);
          lease.release();
        }
      },
    };
  const detection = createPrivacyDetection(detectionModel, {
    ...options,
    persistentCache: diskCache,
    requireComponentAttribution: true,
    getPersistencePolicyState: () => ({ allowed: syncPolicyEpoch(), policyEpoch }),
    onBatchExecuted: () => {
      syncDiskCache({ allowLoadKey: false, forceUnlink: false });
    },
  });
  initialized = true;
  const splitWindowsAntigravity = env.CCDX_ANTIGRAVITY_PRIVACY_PIECES === "1";
  const revision = saved => createHash("sha256").update(JSON.stringify(saved)).digest("hex");
  const isPpocrSupported = (detector = model.snapshot?.() || {}) => (
    detector.ppocr_supported !== undefined
      ? Boolean(detector.ppocr_supported)
      : Array.isArray(detector.ocr_engines) && detector.ocr_engines.length > 0
        ? detector.ocr_engines.includes("ppocr")
        : Boolean(paths.ppocrSupported)
  );
  const effectiveOcrEngine = (engine, ppocrSupported) => (!ppocrSupported && engine === "ppocr" ? "system" : engine);
  const snapshot = () => { const saved = settings(), detector = model.snapshot(), detectionSnap = detection.snapshot(), ruleStats = rules.stats(), behindRemaining = behindUntil > now() ? behindUntil - now() : 0, ppocrSupported = isPpocrSupported(detector);return { ...detector, ...saved,
    ocr_engine: effectiveOcrEngine(saved.ocr_engine, ppocrSupported),
    image_masking_supported: detector.image_masking_supported ?? (detector.image_masking === true ? true : Boolean(paths.imageMaskingSupported)),
    ppocr_supported: ppocrSupported,
    effective_enabled: saved.enabled && detector.state === "ready",
    behind_until: behindRemaining > 0 ? new Date(behindUntil).toISOString() : null, behind_remaining_ms: behindRemaining,
    behind_wait_ms: behindWaitMs, normal_wait_ms: balancedWaitMs,
    last_check: lastCheck && { ...lastCheck,
      ...(lastCheck.continuing ? { continuing: detection.busy() || detector.pending_checks > 0 } : {}) }, last_response: lastResponse && { ...lastResponse }, detection: detectionSnap, rule_cache: ruleStats,
    cache: cacheSnapshot(detector, detectionSnap, ruleStats),
    ...(lastCacheAction ? { last_cache_action: { ...lastCacheAction } } : {}),
    ...(actionError ? { error: actionError } : {}), revision: revision(saved), action_pending: Boolean(pending), ocr_action_pending: Boolean(ocrPending), scope: saved.images ? "conversation_text_and_images" : "conversation_text" }; };
  function loadKey() {
    if (keyLoaded) return;
    const file = path.join(path.dirname(userSettingsPath(options)), "privacy-key");fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    withFileLockSync(file + ".lock", () => {
      try { const bytes = fs.readFileSync(file);if (bytes.length !== 32) throw privacyFailure("key_invalid");bytes.copy(secret); }
      catch (error) { if (error.code !== "ENOENT") throw error;fs.writeFileSync(file, secret, { mode: 0o600, flag: "wx" }); }
    });keyLoaded = true;
  }
  function save(values, expected) {
    const file = userSettingsPath(options);fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    withFileLockSync(file + ".lock", () => {
      const saved = readUserSettings({ ...options, strict: true });
      if (expected && revision(settings()) !== expected) throw privacyFailure("settings_changed");
      atomicWriteFileIfChangedSync(file, JSON.stringify({ ...saved, ...values }, null, 2) + "\n", { mode: 0o600 });
    });changes.changed();
  }
  const find = (texts, options) => detection.find(texts, options);
  async function prepare(body, { protocol, client, signal, res, policy, onSession, onPrivacyWarmCancel } = {}) {
    const live = policy ? livePolicySafe() : settings();
    const saved = policy || live;
    const persistenceAllowed = allowsPersistence(live);
    if (!saved.enabled) {
      if (diskCache.isActive()) syncDiskCache({ persistenceAllowed });
      return body;
    }
    if (disposed) throw privacyFailure("engine_unavailable");
    if (clearingDiskCaches) throw privacyFailure("busy");
    loadKey();
    const detectorBefore = readCacheState();
    if (isStagedUpgradeReadyForIdleSwitch(detectorBefore)) {
      detection.clearMemoryCache();
      diskCache.deactivateAndWipe({ unlinkDisk: false });
    } else {
      syncDiskCache({ allowLoadKey: true, forceUnlink: false, detector: detectorBefore, persistenceAllowed });
    }
    markRequestPhase("privacy");
    const start = performance.now();
    const balanced = saved.mode === "balanced";
    const behind = balanced && behindUntil > now();
    const windowsAntigravity = client === "gemini" && (options.platform ?? process.platform) === "win32";
    const largeWaitMs = windowsAntigravity ? WINDOWS_ANTIGRAVITY_LARGE_WAIT_MS : 60_000;
    let deadline, session, timer, textKeys, timing, partial = null;
    let budget = options.checkTimeoutMs ?? (balanced ? (behind ? behindWaitMs : balancedWaitMs) : 15000);
    const arm = () => {
      clearTimeout(timer);timer = setTimeout(() => deadline.abort(privacyFailure("check_timeout", "waiting")), Math.max(1, budget - (performance.now() - start)));
      timer.unref?.();
    };
    const onPlan = plan => {
      const previous = budget;
      if (!balanced && options.checkTimeoutMs === undefined && (plan.pending_bytes >= PRIVACY_BATCH_BYTES || plan.pending_windows > 1)) budget = largeWaitMs;
      if ((budget !== previous && timer) || (!timer && (plan.texts > 0 || plan.pending_windows > 0))) arm();
      markRequestObservation({ ...(Number.isSafeInteger(plan.pending_bytes) ? { privacy_pending_bytes: plan.pending_bytes, privacy_new_bytes: plan.new_bytes } : {}),
        ...(Number.isSafeInteger(plan.pending_windows) ? { privacy_pending_windows: plan.pending_windows } : {}), privacy_wait_budget_ms: budget });
    };
    try { session = await maskPrivacyRequest(body, { protocol, client, personal: saved.personal, secret,
      find: (texts, context) => detection.find(texts, { ...context, createSignal() {
        deadline = new AbortController();return signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      },
        newestFirst: balanced,
        allowPartial: balanced,
        onPartial(info) { partial = info; },
        splitLargeTexts: splitWindowsAntigravity && windowsAntigravity && (protocol === "chat" || protocol === "gemini"),
        keepActiveAfterTimeout: (balanced || windowsAntigravity) && (() => deadline?.signal.aborted && !signal?.aborted ? (options.warmGraceMs ?? WINDOWS_ANTIGRAVITY_LARGE_WAIT_MS) : 0),
        subscribeWarmCancel: cancel => {
          if (!signal && !onPrivacyWarmCancel) return;
          signal?.addEventListener("abort", cancel, { once: true });
          const unsubscribe = onPrivacyWarmCancel?.(cancel);
          if (signal?.aborted) cancel();
          return () => { signal?.removeEventListener("abort", cancel);unsubscribe?.(); };
        },
        onWait({ queueMs, engineMs }) { markRequestObservation({ privacy_queue_ms: queueMs, privacy_engine_ms: engineMs }); },
        onKey(text, key) { if (text.length >= PRIVACY_RULE_CACHE_MIN_LENGTH) (textKeys ||= new Map()).set(text, key); } }),
      rules: (text, personal) => rules.find(text, personal, textKeys?.get(text)), onPlan, onTiming: value => { timing=value; },
      signal }); }
    catch (error) {
      const failure = deadline?.signal.aborted && !signal?.aborted ? privacyFailure("check_timeout", "waiting") : error;
      const elapsed = Math.round(performance.now() - start), cancelled = signal?.aborted === true;
      lastCheck = { state: cancelled ? "cancelled" : "failed", mode: saved.mode, at: new Date().toISOString(), elapsed_ms: elapsed,
        code: /^ccdx_privacy_[a-z_]+$/.test(failure?.code || "") ? failure.code : cancelled ? "ccdx_privacy_cancelled" : "ccdx_privacy_unavailable",
        continuing: !cancelled && ["ccdx_privacy_check_timeout", "ccdx_privacy_busy"].includes(failure?.code) && failure?.retryAfter === 5, wait_budget_ms: budget };
      markRequestObservation({ privacy_ms: elapsed, privacy_state: cancelled ? "cancelled" : "failed" });changes.changed();throw failure;
    } finally { clearTimeout(timer);textKeys?.clear(); }
    if (signal?.aborted) { session.release();throw signal.reason; }
    body = null;
    let imageResult = null;
    if (saved.images && requestHasInlineImages(session.body, protocol)) {
      const ppocrSupported = isPpocrSupported();
      try {
        imageResult = await maskPrivacyImages(session.body, {
          protocol,
          mode: saved.mode,
          personal: saved.personal,
          engine: effectiveOcrEngine(saved.ocr_engine, ppocrSupported),
          ocrImage: typeof model.ocrImage === "function"
            ? args => model.ocrImage(args)
            : async () => ({ unread: true, reason: paths.imageMaskingSupported ? "component_upgrade_required" : "platform_unsupported" }),
          redactImage: typeof model.redactImage === "function"
            ? args => model.redactImage(args)
            : async () => ({ unread: true, reason: paths.imageMaskingSupported ? "component_upgrade_required" : "platform_unsupported" }),
          detectTexts: (texts, ctx) => detection.find(texts, {
            ...ctx,
            allowPartial: balanced,
            newestFirst: balanced,
          }),
          mintPlaceholder: session.mintPlaceholder,
          signal,
        });
        session.body = imageResult.body;
        session.count += imageResult.count;
      } catch (error) {
        session.release();
        const elapsedFail = Math.round(performance.now() - start), cancelled = signal?.aborted === true;
        lastCheck = {
          state: cancelled ? "cancelled" : "failed",
          mode: saved.mode,
          at: new Date().toISOString(),
          elapsed_ms: elapsedFail,
          code: /^ccdx_privacy_[a-z_]+$/.test(error?.code || "") ? error.code : cancelled ? "ccdx_privacy_cancelled" : "ccdx_privacy_image_unread",
          continuing: false,
          wait_budget_ms: budget,
        };
        markRequestObservation({ privacy_ms: elapsedFail, privacy_state: cancelled ? "cancelled" : "failed", privacy_error: lastCheck.code });
        changes.changed();
        throw error;
      }
    }
    const imageSummary = imageResult?.images > 0
      ? {
        images: imageResult.images,
        redacted_images: imageResult.redacted_images,
        unread_images: imageResult.unread_images,
        ...(imageResult.unread_reasons.length ? { unread_reasons: imageResult.unread_reasons } : {}),
      }
      : null;
    const elapsed = Math.round(performance.now() - start);
    if (partial) {
      if (partial.reason === "timeout") behindUntil = now() + behindDurationMs;
      if (partial.reason !== "engine_error") actionError = null;
      markRequestObservation({ privacy_count: session.count, privacy_ms: elapsed, privacy_state: partial.state,
        privacy_checked_texts: partial.checked_texts, privacy_fallback_texts: partial.fallback_texts,
        ...(imageSummary ? { privacy_images: imageSummary.images, privacy_redacted_images: imageSummary.redacted_images, privacy_unread_images: imageSummary.unread_images } : {}),
        ...(partial.reason === "engine_error" && partial.error_code ? { privacy_error: partial.error_code } : {}) });
      lastCheck = { state: partial.state, mode: saved.mode, reason: partial.reason,
        checked_texts: partial.checked_texts, fallback_texts: partial.fallback_texts,
        ...(partial.error_code ? { code: partial.error_code } : {}),
        ...(imageSummary || {}),
        at: new Date().toISOString(), elapsed_ms: elapsed, count: session.count, wait_budget_ms: budget,
        continuing: partial.reason === "timeout" && (detection.busy() || model.snapshot().pending_checks > 0), ...(timing ? { timing } : {}) };
    } else {
      markRequestObservation({
        privacy_count: session.count, privacy_ms: elapsed, privacy_state: "checked",
        ...(imageSummary ? { privacy_images: imageSummary.images, privacy_redacted_images: imageSummary.redacted_images, privacy_unread_images: imageSummary.unread_images } : {}),
      });
      actionError = null;
      lastCheck = { state: "checked", mode: saved.mode, at: new Date().toISOString(), elapsed_ms: elapsed, count: session.count, wait_budget_ms: budget, ...(imageSummary || {}), ...(timing ? { timing } : {}) };
    }
    changes.changed();
    const masked = session.body;
    if (onSession) { onSession(session);return masked; }
    session.body = null;
    if (res && session.count) attachSession(res, session);
    return masked;
  }
  function attachSession(res, session) {
      session.body = null;
      let current = responses.get(res);
      if (!current) {
        const sessions = [];
        current = { count: session.count, sessions,
          restoreText: (value, observe) => sessions.reduce((text, item) => item.restoreText(text, observe), value),
          restoreValue: (value, observe) => sessions.reduce((text, item) => item.restoreValue(text, observe), value),
          restoreToolValue: (value, observe) => sessions.reduce((text, item) => item.restoreToolValue(text, observe), value),
          release: () => { sessions.forEach(item => item.release());sessions.length = 0;responses.delete(res); } };
        responses.set(res, current);sessions.push(session);protectPrivacyResponse(res, current, {
          onFailure(details) { lastResponse = { state: "failed", at: new Date().toISOString(), ...details };changes.changed(); },
          onComplete() { lastResponse = { state: "completed", at: new Date().toISOString() };changes.changed(); },
        });
      } else current.sessions.push(session);
  }
  function triggerComponentUpgrade() {
    if (typeof model.download !== "function" || pending || clearingDiskCaches) return;
    const current = ++generation;
    const work = (async () => {
      await model.download({ background: true });
      if (disposed || current !== generation) return;
      const detector = model.snapshot?.() || {};
      if (detector.state === "ready" && !detection.busy() && !detector.pending_checks
        && detector.component_release && detector.target_component_release
        && detector.component_release !== detector.target_component_release
        && detector.component_update === "staged") {
        detection.clearMemoryCache();
        diskCache.deactivateAndWipe({ unlinkDisk: false });
        await model.load();
        if (disposed || current !== generation) return;
        syncDiskCache({ allowLoadKey: true, forceUnlink: true });
      }
    })();
    pending = work;
    void work.catch(() => {
      // Non-destructive background upgrade: preserve verified legacy text redaction while reporting component_update_error.
    }).finally(() => {
      if (pending === work) pending = null;
      invalidateCacheProbe();
      changes.changed();
    });
  }
  async function action(input) {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["action", "revision", "personal", "mode", "text", "persist_cache", "images", "ocr_engine", "confirm_legacy"].includes(key))) throw privacyFailure("action_invalid");
    if (input.action === "try") {
      if (clearingDiskCaches) throw privacyFailure("busy");
      const detectorBefore = model.snapshot?.() || {};
      if (typeof input.text !== "string" || Buffer.byteLength(input.text) > 8192 || detectorBefore.state !== "ready") throw privacyFailure("preview_unavailable");
      if (isStagedUpgradeReadyForIdleSwitch(detectorBefore)) {
        detection.clearMemoryCache();
        diskCache.deactivateAndWipe({ unlinkDisk: false });
      } else {
        syncDiskCache({ allowLoadKey: false, forceUnlink: false, detector: detectorBefore });
      }
      const start = performance.now(), session = await maskPrivacyRequest({ input: input.text }, { protocol: "responses", client: "preview", personal: settings().personal, secret, find });
      const output = { text: session.body.input, count: session.count, elapsed_ms: Math.round(performance.now() - start) };session.release();changes.changed();return output;
    }
    const before = settings();if (input.revision !== revision(before)) throw privacyFailure("settings_changed");
    if (input.action === "personal") {
      if (typeof input.personal !== "boolean") throw privacyFailure("action_invalid");save({ privacy_personal: input.personal }, input.revision);
    } else if (input.action === "images") {
      if (typeof input.images !== "boolean") throw privacyFailure("action_invalid");
      if (input.images && !snapshot().image_masking_supported) throw privacyFailure("image_platform_unsupported");
      save({ privacy_images: input.images }, input.revision);
      if (!input.images) void model.unloadOcr?.().catch(() => {});
      else {
        const detector = model.snapshot?.() || {};
        if (detector.state === "ready" && !detector.image_masking
          && detector.target_component_release && detector.component_release !== detector.target_component_release) {
          triggerComponentUpgrade();
        }
      }
    } else if (input.action === "upgrade_component") {
      if (!snapshot().image_masking_supported) throw privacyFailure("image_platform_unsupported");
      if (pending || clearingDiskCaches) return snapshot();
      triggerComponentUpgrade();
    } else if (input.action === "ocr_engine") {
      if (!PRIVACY_OCR_ENGINES.includes(input.ocr_engine)) throw privacyFailure("action_invalid");
      if (input.ocr_engine === "ppocr" && !snapshot().ppocr_supported) throw privacyFailure("ocr_platform_unsupported");
      save({ privacy_ocr_engine: input.ocr_engine }, input.revision);
    } else if (input.action === "ocr_download") {
      if (!snapshot().image_masking_supported) throw privacyFailure("image_platform_unsupported");
      if (!snapshot().ppocr_supported) throw privacyFailure("ocr_platform_unsupported");
      if (typeof model.downloadOcr !== "function") throw privacyFailure("download_unavailable");
      if (ocrPending) return snapshot();
      const work = model.downloadOcr();
      ocrPending = work;
      void work.catch(() => {}).finally(() => { if (ocrPending === work) ocrPending = null;changes.changed(); });
    } else if (input.action === "ocr_cancel") {
      model.cancelOcrDownload?.();
    } else if (input.action === "ocr_remove") {
      if (typeof model.removeOcr !== "function") throw privacyFailure("action_invalid");
      if (pending || ocrPending || clearingDiskCaches) throw privacyFailure("busy");
      const work = model.removeOcr();
      ocrPending = work;
      try {
        await work;
      } finally {
        if (ocrPending === work) ocrPending = null;
        changes.changed();
      }
      if (before.ocr_engine === "ppocr") save({ privacy_ocr_engine: DEFAULT_PRIVACY_OCR_ENGINE });
    } else if (input.action === "persist_cache") {
      if (typeof input.persist_cache !== "boolean") throw privacyFailure("action_invalid");
      if (!input.persist_cache) { policyEpoch++;lastPersistenceAllowed = false; }
      save({ privacy_persist_cache: input.persist_cache }, input.revision);
      syncDiskCache({ allowLoadKey: input.persist_cache, forceUnlink: true });
      invalidateCacheProbe();
    } else if (input.action === "mode") {
      if (!PRIVACY_MODES.includes(input.mode)) throw privacyFailure("action_invalid");behindUntil = 0;save({ privacy_mode: input.mode }, input.revision);
    } else if (input.action === "clear_cache") {
      if (pending || clearingDiskCaches || detection.busy() || model.busy()) throw privacyFailure("busy");
      const detector = model.snapshot?.() || {};
      invalidateCacheProbe();
      const beforeCache = cacheSnapshot(detector, detection.snapshot(), rules.stats());
      const hasCompiledCache = hasCompiledPrivacyCache(paths);
      const hasEncryptedDiskCache = measureRegularFileBytes(diskCache.filePath) > 0;
      const hadNativeWindowCache = detector.state === "ready" && Number.isSafeInteger(detector.window_cache_bytes) && detector.window_cache_bytes > 0;
      if ((hasCompiledCache || hasEncryptedDiskCache) && hasForeignActivePrivacyLease(paths, { ignoreLeaseIds: ownLeaseIds() })) {
        throw privacyFailure("shared_cache_busy");
      }
      const current = ++generation;
      actionError = null;
      behindUntil = 0;
      if (hasCompiledCache || hadNativeWindowCache) {
        clearingDiskCaches = true;
        const clearWork = (async () => {
          const stopResult = model.stopAndWait ? await model.stopAndWait() : (model.stop?.(), { drained: true });
          if (stopResult && stopResult.drained === false) throw privacyFailure("busy");
          if (disposed || current !== generation) return;
          await withExclusivePrivacyDirectories(
            paths,
            async () => {
              if (disposed || current !== generation) return;
              detection.clearCache();
              rules.clear();
              await clearCompiledPrivacyCaches(paths);
            },
            {
              ignoreLeaseIds: ownLeaseIds(),
              ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
              createBusyError: () => privacyFailure("shared_cache_busy"),
            },
          );
        })();
        pending = clearWork;
        let clearError = null;
        try {
          await clearWork;
        } catch (error) {
          clearError = error;
        } finally {
          clearingDiskCaches = false;
          if (pending === clearWork) pending = null;
          invalidateCacheProbe();
        }
        if (!disposed && current === generation && settings().enabled) {
          const reloadWork = (async () => {
            await model.load();
            if (disposed || current !== generation) return;
            syncDiskCache({ allowLoadKey: true, forceUnlink: true });
          })();
          pending = reloadWork;
          void reloadWork
            .catch(error => {
              if (current === generation && !disposed && settings().enabled) {
                actionError = /^ccdx_privacy_[a-z_]+$/.test(error?.code || "") ? error.code : "ccdx_privacy_unavailable";
              }
            })
            .finally(() => {
              if (pending === reloadWork) pending = null;
              invalidateCacheProbe();
              changes.changed();
            });
        }
        if (clearError) {
          changes.changed();
          throw clearError;
        }
      } else if (hasEncryptedDiskCache) {
        clearingDiskCaches = true;
        const clearWork = (async () => {
          await withExclusivePrivacyDirectories(
            paths,
            async () => {
              if (disposed || current !== generation) return;
              detection.clearCache();
              rules.clear();
            },
            {
              ignoreLeaseIds: ownLeaseIds(),
              ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
              createBusyError: () => privacyFailure("shared_cache_busy"),
            },
          );
        })();
        pending = clearWork;
        try {
          await clearWork;
        } catch (error) {
          invalidateCacheProbe();
          changes.changed();
          throw error;
        } finally {
          clearingDiskCaches = false;
          if (pending === clearWork) pending = null;
          invalidateCacheProbe();
        }
      } else {
        detection.clearCache();
        rules.clear();
        invalidateCacheProbe();
      }
      const afterCache = cacheSnapshot(model.snapshot?.() || {}, detection.snapshot(), rules.stats());
      lastCacheAction = {
        action: "clear_cache",
        at: new Date().toISOString(),
        cleared_bytes: Math.max(0, beforeCache.total_bytes - afterCache.total_bytes),
        preserved_legacy_bytes: afterCache.legacy_shared_bytes,
        preserved_legacy_install: afterCache.legacy_install_present,
        reason: afterCache.legacy_shared_bytes > 0 ? "legacy_unmanaged" : null,
      };
    } else if (input.action === "clear_legacy_cache") {
      if (input.confirm_legacy !== true) throw privacyFailure("action_invalid");
      if (pending || clearingDiskCaches || detection.busy() || model.busy()) throw privacyFailure("busy");
      const detector = model.snapshot?.() || {};
      invalidateCacheProbe();
      const beforeCache = cacheSnapshot(detector, detection.snapshot(), rules.stats());
      const hasLegacyCache = hasLegacyCompiledPrivacyCache(paths);
      if (hasLegacyCache && hasForeignActivePrivacyLease(paths, { ignoreLeaseIds: ownLeaseIds() })) {
        throw privacyFailure("shared_cache_busy");
      }
      if (hasLegacyCache) {
        const current = generation;
        const clearWork = (async () => {
          if (disposed || current !== generation) return;
          await withExclusivePrivacyDirectories(
            paths,
            async () => {
              if (disposed || current !== generation) return;
              await clearLegacyCompiledPrivacyCaches(paths);
            },
            {
              ignoreLeaseIds: ownLeaseIds(),
              ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
              createBusyError: () => privacyFailure("shared_cache_busy"),
            },
          );
        })();
        pending = clearWork;
        try {
          await clearWork;
        } catch (error) {
          invalidateCacheProbe();
          changes.changed();
          throw error;
        } finally {
          if (pending === clearWork) pending = null;
          invalidateCacheProbe();
        }
      }
      const afterCache = cacheSnapshot(model.snapshot?.() || {}, detection.snapshot(), rules.stats());
      lastCacheAction = {
        action: "clear_legacy_cache",
        at: new Date().toISOString(),
        cleared_bytes: Math.max(0, beforeCache.legacy_shared_bytes - afterCache.legacy_shared_bytes),
        preserved_legacy_bytes: afterCache.legacy_shared_bytes,
        preserved_legacy_install: afterCache.legacy_install_present,
        reason: afterCache.legacy_shared_preserved_reason,
      };
    } else if (input.action === "disable") {
      generation++;policyEpoch++;lastPersistenceAllowed = false;actionError = null;behindUntil = 0;save({ privacy_enabled: false }, input.revision);diskCache.deactivateAndWipe({ unlinkDisk: true, forceUnlink: true });detection.cancelQueued();model.stop();
      invalidateCacheProbe();
    } else if (input.action === "remove") {
      if (pending || clearingDiskCaches || detection.busy() || model.busy()) throw privacyFailure("busy");
      if (hasForeignActivePrivacyLease(paths, { ignoreLeaseIds: ownLeaseIds() })) throw privacyFailure("shared_cache_busy");
      invalidateCacheProbe();
      const beforeCache = cacheSnapshot(model.snapshot?.() || {}, detection.snapshot(), rules.stats());
      const current = ++generation;
      actionError = null;
      behindUntil = 0;
      clearingDiskCaches = true;
      const removeWork = (async () => {
        if (typeof model.activeLeaseIds === "function") {
          await model.remove();
        } else {
          const stopResult = model.stopAndWait ? await model.stopAndWait() : (model.stop?.(), { drained: true });
          if (stopResult && stopResult.drained === false) throw privacyFailure("busy");
          if (disposed || current !== generation) return;
          await withExclusivePrivacyDirectories(
            paths,
            async () => {
              if (disposed || current !== generation) return;
              await model.remove();
              await clearCompiledPrivacyCaches(paths);
            },
            {
              ignoreLeaseIds: ownLeaseIds(),
              ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
              createBusyError: () => privacyFailure("shared_cache_busy"),
            },
          );
        }
      })();
      pending = removeWork;
      let removeError = null;
      try {
        await removeWork;
      } catch (error) {
        removeError = error;
      } finally {
        clearingDiskCaches = false;
        if (pending === removeWork) pending = null;
        invalidateCacheProbe();
      }
      if (removeError) {
        if (!disposed && current === generation && settings().enabled) {
          const reloadWork = (async () => {
            await model.load();
            if (disposed || current !== generation) return;
            syncDiskCache({ allowLoadKey: true, forceUnlink: true });
          })();
          pending = reloadWork;
          void reloadWork
            .catch(error => {
              if (current === generation && !disposed && settings().enabled) {
                actionError = /^ccdx_privacy_[a-z_]+$/.test(error?.code || "") ? error.code : "ccdx_privacy_unavailable";
              }
            })
            .finally(() => {
              if (pending === reloadWork) pending = null;
              invalidateCacheProbe();
              changes.changed();
            });
        }
        changes.changed();
        throw removeError;
      }
      policyEpoch++;lastPersistenceAllowed = false;
      save({ privacy_enabled: false, privacy_images: false });
      diskCache.deactivateAndWipe({ unlinkDisk: true, forceUnlink: true });
      detection.cancelQueued();
      detection.clearCache();
      rules.clear();
      invalidateCacheProbe();
      const afterCache = cacheSnapshot(model.snapshot?.() || {}, detection.snapshot(), rules.stats());
      lastCacheAction = {
        action: "remove",
        at: new Date().toISOString(),
        cleared_bytes: Math.max(0, beforeCache.total_bytes - afterCache.total_bytes),
        preserved_legacy_bytes: afterCache.legacy_shared_bytes,
        preserved_legacy_install: afterCache.legacy_install_present,
        reason: afterCache.legacy_shared_preserved_reason,
      };
    } else if (input.action === "enable") {
      if (input.mode !== undefined && !PRIVACY_MODES.includes(input.mode)) throw privacyFailure("action_invalid");
      if (pending) return snapshot();
      const current = ++generation, requestedMode = input.mode;
      const work = (async () => {
        actionError = null;behindUntil = 0;loadKey();
        if (!await model.installed({ current: true })) {
          const hadLegacy = await model.installed({ current: false });
          try {
            await model.download({ background: model.snapshot().state === "ready" || hadLegacy });
          } catch (error) {
            if (!hadLegacy && !await model.installed({ current: false })) throw error;
          }
        }
        if (current !== generation) return;
        if (isStagedUpgradeReadyForIdleSwitch(model.snapshot?.() || {})) {
          detection.clearMemoryCache();
          diskCache.deactivateAndWipe({ unlinkDisk: false });
        }
        await model.load();if (current !== generation) return;
        save({ privacy_enabled: true, ...(requestedMode ? { privacy_mode: requestedMode } : {}) }, input.revision);
        syncDiskCache({ allowLoadKey: true, forceUnlink: true });
      })();pending = work;
      void work.catch(error => { if (current === generation) actionError = /^ccdx_privacy_[a-z_]+$/.test(error.code || "") ? error.code : "ccdx_privacy_unavailable"; }).finally(() => { if (pending === work) pending = null;invalidateCacheProbe();changes.changed(); });
    } else throw privacyFailure("action_invalid");
    changes.changed();return snapshot();
  }
  function warm() {
    const current = generation;
    const allowed = syncPolicyEpoch();
    if (!allowed) diskCache.deactivateAndWipe({ unlinkDisk: true, forceUnlink: true });
    if (clearingDiskCaches) return;
    const saved = settings();
    if (saved.enabled) {
      void model.load().then(() => {
        if (disposed || current !== generation) return;
        syncDiskCache({ allowLoadKey: true, forceUnlink: false });
        changes.changed();
      }).catch(error => { if (current !== generation || !settings().enabled) return;actionError = /^ccdx_privacy_[a-z_]+$/.test(error.code || "") ? error.code : "ccdx_privacy_unavailable";changes.changed(); });
    }
  }
  try { warm(); } catch { /* Invalid preferences remain visible and are never rewritten. */ }
  return { snapshot, action, prepare, subscribe: changes.subscribe,
    busy: () => Boolean(pending || ocrPending || clearingDiskCaches || detection.busy() || model.busy()),
    imagesEnabled: () => { try { const live = settings();return live.enabled === true && live.images === true; } catch { return false; } },
    async prepareSession(body, context) {
      let session;
      const masked = await prepare(body, { ...context, onSession: value => { session = value; } });
      if (!session) return { body: masked, count: 0, restoreText: value => value, restoreValue: value => value, restoreToolValue: value => value, release() {} };
      if (!session.count) return session;
      const observed = observePrivacyDelivery(session);
      session.body = null;
      return observed;
    },
    wrap(fn, context) {
      if (!fn) return fn;
      const policy = context.res && policies.get(context.res) || settings();if (context.res) policies.set(context.res, policy);
      if (!policy.enabled) return fn;
      return async (body, options = {}) => {
        let masked = await prepare(body, { ...context, policy, signal: options.signal });
        if (options.signal?.aborted) throw options.signal.reason;
        if (!settings().enabled) model.stop();
        const pending = fn(masked, masked === body ? options : { ...options, bodyText: undefined });
        body = undefined;
        masked = undefined;
        options = undefined;
        return pending;
      };
    },
    restoreResponse: (res, value) => responses.get(res)?.restoreValue(value) || value,
    restoreToolValue: (res, value) => responses.get(res)?.restoreToolValue(value) || value,
    responseMappings(res) {
      const entries = new Map();for (const session of responses.get(res)?.sessions || []) for (const [token, value] of privacySessionMappings(session)) entries.set(token, value);
      return [...entries];
    },
    async importResponseMappings(res, entries) { const session = await restorePrivacyMappings(entries);if (session.count) attachSession(res, session); },
    settingsChanged() { actionError = null;syncDiskCache({ allowLoadKey: false, forceUnlink: true });invalidateCacheProbe();const saved = settings();if (!saved.enabled) { generation++;behindUntil = 0;detection.cancelQueued();model.stop(); }else warm();changes.changed(); },
    close() { disposed = true;generation++;detection.close();model.close();rules.clear();secret.fill(0); } };
}

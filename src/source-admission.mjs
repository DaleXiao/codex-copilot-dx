import { createHash } from "node:crypto";
import { isDisturbed } from "node:stream";
import { currentRequestContext } from "./request-context.mjs";
import { readSafeUpstreamReason } from "./safe-upstream-error.mjs";
import { trackSourceResponse, sourceResponseFailed, sourceResponseStreamLimit, notifyUpstreamErrorHeaders, SOURCE_HTTP_CONTEXT, SOURCE_HTTP_CLIENT } from "./source-response.mjs";
import { parseRetryAfterMs } from "./upstream-headers.mjs";

const MAX_LIMIT = 128;
const MAX_QUEUE_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BYTES = 4096;
const BODY_METHODS = new Set(["arrayBuffer", "blob", "bytes", "formData", "json", "text", "clone"]);
const immediate = value => value;
const abortError = signal => signal?.reason || Object.assign(new Error("Request cancelled"), { name: "AbortError" });
const failure = (code, message, retryAfterMs = 1000, statusCode = 503) => Object.assign(new Error(message), { code, statusCode, retryAfterMs,
  sourceQueue: true, origin: "source_admission", jsonBody: { type: "error", error: { type: statusCode === 429 ? "rate_limit_error" : "api_error", code, message } } });
const fingerprint = value => createHash("sha256").update(value).digest("hex");
const validLimit = value => value === null || Number.isSafeInteger(value) && value >= 1 && value <= MAX_LIMIT;
export const SOURCE_ADMISSION = Symbol("source admission");
export const SOURCE_LIMIT_EVIDENCE = Symbol("source limit evidence");
const SOURCE_STREAM_LIMIT = Symbol("source stream limit");
export const ADMISSION_STREAM_LIMIT_CODES = new Set([
  "rate_limit_error",
  "rate_limit_exceeded",
  "ramp_limit_exceeded",
  "concurrency_limit",
  "concurrency_limit_exceeded",
  "too_many_concurrent_requests",
  "insufficient_quota",
  "credit_balance_exhausted",
  "quota_exceeded",
  "quota_exhausted",
  "model_quota_exceeded",
  "enforced_spend_limit_reached",
]);
const QUOTA_CODE_RE = /insufficient_quota|credit_balance_exhausted|quota_exceeded|quota_exhausted|enforced_spend_limit_reached|model_.*quota|spend_limit|credit_balance|quota/i;
const ACCOUNT_QUOTA_CODE_RE = /insufficient_quota|credit_balance_exhausted|quota_exhausted|enforced_spend_limit_reached/i;
const CONCURRENCY_CODE_RE = /concurr|too_many_concurrent|parallel_requests/i;
const RATE_CODE_RE = /rate_limit|ramp_limit/i;
const SOURCE_SCOPES = new Set(["source", "account", "organization", "project"]);
const QUOTA_MESSAGE_RE = /\b(?:individual quota reached|exhausted your capacity on this model)\b/i;
const CONCURRENCY_MESSAGE_RE = /\b(?:concurrent requests|concurrency limit|too many parallel)\b/i;

function limitCodeRank(code) {
  const raw = typeof code === "string" ? code.trim() : "";
  if (!raw) return 0;
  if (QUOTA_CODE_RE.test(raw)) return 3;
  if (CONCURRENCY_CODE_RE.test(raw)) return 2;
  if (RATE_CODE_RE.test(raw)) return 1;
  return 0;
}

function errorLayersOf(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const out = [];
  const push = value => {
    if (value && typeof value === "object" && !Array.isArray(value) && !out.includes(value)) out.push(value);
  };
  push(body.response?.error);
  push(body.error);
  push(body.response);
  push(body);
  return out;
}

function bestSourceLimitSignal(body) {
  const layers = errorLayersOf(body);
  const layerRanks = new Map();
  let best = null;
  const consider = (rawCode, layer, scope) => {
    const code = typeof rawCode === "string" ? rawCode.trim() : "";
    if (!code) return;
    const rank = limitCodeRank(code);
    if (rank <= 0) return;
    layerRanks.set(layer, Math.max(layerRanks.get(layer) || 0, rank));
    const exact = ADMISSION_STREAM_LIMIT_CODES.has(code) || ADMISSION_STREAM_LIMIT_CODES.has(code.toLowerCase());
    if (!best || rank > best.rank || (rank === best.rank && exact && !best.exact)) {
      best = { code, rank, exact, owner: layer, scope: typeof scope === "string" ? scope : undefined };
    }
  };
  for (const layer of layers) {
    const detailsScope = typeof layer.details?.scope === "string" ? layer.details.scope : undefined;
    consider(layer.details?.error_code, layer, detailsScope);
    consider(layer.upstream_code, layer, detailsScope);
    consider(layer.code, layer, detailsScope);
    consider(layer.error_type, layer, detailsScope);
    consider(layer.type, layer, detailsScope);
    if (typeof layer.error === "string") consider(layer.error, layer, detailsScope);
  }
  return { layers, layerRanks, best };
}

export function observeSourceStreamFailure(response, error) {
  sourceResponseFailed(response);
  const { best } = bestSourceLimitSignal({ error });
  const code = best?.code || error?.details?.error_code || error?.upstream_code || error?.code || error?.type;
  if (ADMISSION_STREAM_LIMIT_CODES.has(code) || (best && best.rank > 0)) {
    if (response?.[SOURCE_STREAM_LIMIT]) response[SOURCE_STREAM_LIMIT](error);
    else sourceResponseStreamLimit(response, error);
  }
}
export function admittedSource(source, scheduler) {
  if (!source?.client || !scheduler) return source;
  if (!source.admissionRevision) {
    return { ...source, client: scheduler.wrap(source.client, () => ({ source: source.id, account: source.profileId() })) };
  }
  const descriptor = { source: source.id, account: source.admissionAccount, revision: source.admissionRevision };
  scheduler.registerDeployment(descriptor);
  return { ...source, client: scheduler.wrap(source.client, () => descriptor) };
}

export function sourceLimitFeedback(status, headers, body, now = Date.now()) {
  if (status !== 429) return null;
  let delay = parseRetryAfterMs(headers, now) ?? 0;
  const { layers, layerRanks, best } = bestSourceLimitSignal(body);
  const code = best?.code || "";
  const eligibleLayers = best
    ? [best.owner, ...layers.filter(layer => layer !== best.owner && ((layerRanks.get(layer) || 0) === 0 || layerRanks.get(layer) === best.rank))]
    : layers;
  const messageOf = layer => (typeof layer?.message === "string" && layer.message.trim() ? layer.message.slice(0, MAX_ERROR_BYTES) : "");
  const allMessages = layers.map(messageOf).filter(Boolean);
  const scope = eligibleLayers.map(layer => (typeof layer?.details?.scope === "string" ? layer.details.scope : "")).find(Boolean) || "";
  const param = eligibleLayers.map(layer => (typeof layer?.param === "string" ? layer.param : "")).find(Boolean) || "";
  const modelScoped = scope === "model" || param === "model" || /^model_.*quota/i.test(code);
  const quotaMessageLayers = layers.filter(layer => QUOTA_MESSAGE_RE.test(messageOf(layer)));
  const quotaMessageMatch = quotaMessageLayers.length > 0;
  if (best?.rank === 3 || quotaMessageMatch) {
    const authoritativeQuotaLayers = best?.rank === 3
      ? [best.owner, ...layers.filter(layer => layer !== best.owner && (layerRanks.get(layer) || 0) === best.rank)]
      : quotaMessageLayers;
    const wrapperQuotaLayers = layers.filter(layer => !authoritativeQuotaLayers.includes(layer) && (layerRanks.get(layer) || 0) === 0);
    const quotaLayers = [...authoritativeQuotaLayers, ...wrapperQuotaLayers];
    const extractResetMs = targetLayers => {
      for (const text of targetLayers.map(messageOf).filter(Boolean)) {
        const reset = /\b(?:quota will reset after|resets in)\s+(\d+h(?:\d+m)?(?:\d+(?:\.\d+)?s)?|\d+m(?:\d+(?:\.\d+)?s)?|\d+(?:\.\d+)?s)/i.exec(text)?.[1];
        if (!reset) continue;
        const duration = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(reset);
        if (duration) {
          return (Number(duration[1] || 0) * 3600 + Number(duration[2] || 0) * 60 + Number(duration[3] || 0)) * 1000;
        }
      }
      return 0;
    };
    const authScope = authoritativeQuotaLayers.map(layer => (typeof layer?.details?.scope === "string" ? layer.details.scope : "")).find(Boolean) || "";
    const authParam = authoritativeQuotaLayers.map(layer => (typeof layer?.param === "string" ? layer.param : "")).find(Boolean) || "";
    const wrapperScope = wrapperQuotaLayers.map(layer => (typeof layer?.details?.scope === "string" ? layer.details.scope : "")).find(Boolean) || "";
    const wrapperParam = wrapperQuotaLayers.map(layer => (typeof layer?.param === "string" ? layer.param : "")).find(Boolean) || "";
    const accountQuotaCode = !/^model_.*quota/i.test(code) && ACCOUNT_QUOTA_CODE_RE.test(code);
    const quotaScope = authScope || (accountQuotaCode && wrapperScope === "model" ? "" : wrapperScope);
    const quotaParam = authParam || (accountQuotaCode && wrapperParam === "model" ? "" : wrapperParam);
    const quotaModelScoped = quotaScope === "model" || quotaParam === "model" || /^model_.*quota/i.test(code);
    const accountQuota = accountQuotaCode || SOURCE_SCOPES.has(quotaScope);
    const modelTextLayers = accountQuotaCode ? authoritativeQuotaLayers : quotaLayers;
    const resolvedScope = quotaModelScoped || modelTextLayers.map(messageOf).some(text => /on this model/i.test(text)) || !accountQuota ? "model" : "source";
    const authResetMs = extractResetMs(authoritativeQuotaLayers);
    if (authResetMs > 0) {
      delay = Math.max(delay, authResetMs);
    } else {
      const wrapperResetMs = extractResetMs(wrapperQuotaLayers);
      if (wrapperResetMs > 0) {
        delay = resolvedScope === "source"
          ? Math.max(delay || 300000, wrapperResetMs)
          : Math.max(delay, wrapperResetMs);
      }
    }
    return { kind: "quota", scope: resolvedScope, delay: delay || 300000 };
  }
  if (best?.rank === 2 || allMessages.some(text => CONCURRENCY_MESSAGE_RE.test(text))) {
    const limit = eligibleLayers.map(layer => layer?.limit).find(value => Number.isSafeInteger(value) && value >= 1 && value <= MAX_LIMIT);
    return { kind: "concurrency", scope: modelScoped ? "model" : "source", delay: delay || 1000,
      ...(limit !== undefined ? { limit } : {}) };
  }
  const knownRate = best?.rank === 1;
  const sourceScoped = SOURCE_SCOPES.has(scope);
  return { kind: knownRate ? "rate" : "unknown", scope: sourceScoped ? "source" : "model", delay: delay || 1000 };
}

// Request-body reservations and source slots have different owners. A source
// slot ends when its actual upstream body ends/cancels, never at its headers.
export function createSourceAdmission({ now = Date.now, initialLimit = MAX_LIMIT, maxQueued = 16,
  maxQueuedBytes = MAX_QUEUE_BYTES, waitTimeoutMs = 30000, stableMs = 60000, onStable = () => {}, learned = {} } = {}) {
  const groups = new Map(), limits = new Map(), clients = new WeakMap();
  const deployments = new Map();
  let closed = false, queuedBytes = 0;
  const groupFor = ({ source, account = source, revision }) => {
    const identity = source + "\0" + account;
    let group = groups.get(identity);
    if (!group) {
      if (groups.size >= 64) {
        const idle = [...groups].find(([, value]) => !value.active && !value.queue.length);
        if (!idle) throw failure("ccdx_source_capacity", "Source scheduler is busy. Retry shortly.");
        clearTimeout(idle[1].timer);groups.delete(idle[0]);
      }
      const deployment = revision && deployments.get(source);
      const activeRevision = deployment?.account === account ? deployment.revision : revision;
      const key = fingerprint(activeRevision ? identity + "\0" + activeRevision : identity);
      const saved = learned[key], restored = validLimit(saved?.limit) && saved?.limit !== null && now() >= saved.at && now() - saved.at < 86400000;
      group = { source, key, revision: activeRevision, deploymentEpoch: 0, limit: restored ? saved.limit : initialLimit, active: 0, queue: [], models: new Map(), lastClient: null,
        epoch: 0, stableAt: now(), successes: 0, readyToGrow: false, lastStableNotice: now(), pausedUntil: 0, reason: null, timer: null, completed: 0, rejected: 0 };
      groups.set(identity, group);
    }
    return group;
  };
  const capacity = group => Math.min(group.limit, limits.get(group.source) || MAX_LIMIT);
  const modelState = (group, model) => {
    if (!group.models.has(model)) {
      if (group.models.size >= 128) {
        const idle = [...group.models].find(([id, value]) => !value.active && value.until <= now() && !group.queue.some(entry => entry.model === id));
        if (!idle) return null;
        group.models.delete(idle[0]);
      }
      group.models.set(model, { active: 0, limit: MAX_LIMIT, maximum: MAX_LIMIT, maximumUntil: 0, until: 0, reason: null, epoch: 0, successes: 0, stableAt: now() });
    }
    return group.models.get(model);
  };
  const readyAt = (group, entry) => Math.max(group.pausedUntil, group.models.get(entry.model)?.until || 0);
  const fits = (group, entry) => group.active < capacity(group)
    && (group.models.get(entry.model)?.active || 0) < (group.models.get(entry.model)?.limit || MAX_LIMIT)
    && readyAt(group, entry) <= now();
  function arm(group) {
    clearTimeout(group.timer);group.timer = null;
    if (!group.queue.length) return;
    const times = group.queue.map(entry => readyAt(group, entry)).filter(at => at > now());
    if (times.length) { group.timer = setTimeout(() => drain(group), Math.max(1, Math.min(...times) - now()));group.timer.unref?.(); }
  }
  function drain(group) {
    if (closed) return;
    if (!group.queue.length) { if (group.timer) { clearTimeout(group.timer);group.timer = null; }return; }
    while (group.queue.length && group.active < capacity(group)) {
      let index = group.queue.findIndex(entry => entry.client !== group.lastClient && fits(group, entry));
      if (index < 0) index = group.queue.findIndex(entry => fits(group, entry));
      if (index < 0) break;
      const [entry] = group.queue.splice(index, 1);queuedBytes -= entry.bytes;entry.cleanup();activate(group, entry);
    }
    arm(group);
  }
  function feedback(group, entry, value) {
    if (!value || !entry.currentDeployment()) return;
    const until = now() + Math.min(7 * 86400000, value.delay);
    const model = modelState(group, entry.model);
    if (value.scope === "source") { group.pausedUntil = Math.max(group.pausedUntil, until);group.reason = value.kind; }
    else if (model) { model.until = Math.max(model.until, until);model.reason = value.kind; }
    // Unknown 429s briefly space the account, without inventing a permanent
    // account-wide quota rejection from one model's response.
    if (value.scope === "model") group.pausedUntil = Math.max(group.pausedUntil, Math.min(until, now() + 1000));
    if (value.kind === "concurrency" && (value.scope === "model" ? model && entry.modelEpoch === model.epoch : entry.epoch === group.epoch)) {
      const next = value.limit || Math.max(1, Math.floor((value.scope === "model" ? entry.modelInflight : entry.inflight) / 2));
      if (value.scope === "model" && model) {
        model.limit = Math.min(model.limit, next);if (value.limit) { model.maximum = value.limit;model.maximumUntil = now() + stableMs; }
        model.epoch++;model.successes = 0;model.stableAt = now();
      } else {
        group.limit = Math.min(group.limit, next);if (value.limit) { group.advertised = value.limit;group.advertisedUntil = now() + stableMs; }
        group.epoch++;group.successes = 0;group.readyToGrow = false;group.stableAt = now();
      }
    }
    arm(group);
  }
  class Lease {
    constructor(group, model, client, revision) { this.group = group;this.model = model;this.client = client;this.revision = revision;this.deploymentEpoch = group.deploymentEpoch;this.epoch = group.epoch;this.bytes = 0;this.released = false;this.observed = false; }
    currentDeployment() { return this.revision === this.group.revision && this.deploymentEpoch === this.group.deploymentEpoch; }
    limit(value) { this.observed = true;feedback(this.group, this, value); }
    streamFailure(error, headers) { const value = sourceLimitFeedback(429, headers, { error }, now());if (value?.kind !== "unknown") this.limit(value); }
    observe(status, headers, body) {
      const group = this.group, entry = this;
      if (!entry.currentDeployment()) return;
      if (!this.headersObserved) {
        this.headersObserved = true;
        const declared = headers?.get?.("x-ratelimit-concurrency-limit");
        if (declared && /^\d{1,3}$/.test(declared) && validLimit(Number(declared))) {
          group.advertised = Number(declared);group.advertisedUntil = now() + stableMs;group.limit = Math.min(group.limit, group.advertised);
        }
      }
      if (status !== 429) return;
      this.responseAt ??= now();
      this.observed = true;
      const value = sourceLimitFeedback(status, headers, body, this.responseAt);
      value.delay = Math.max(0, this.responseAt + value.delay - now());
      feedback(group, entry, value);
    }
    release(success = false) {
      if (this.released) return;this.released = true;
      const group = this.group, entry = this, model = this.modelState;group.active--;if (model) model.active--;group.completed++;
      if (success && !this.observed && entry.currentDeployment()) {
        group.successes = Math.min(8, group.successes + 1);
        const mature = group.successes >= 8 && now() - group.stableAt >= stableMs;
        group.readyToGrow ||= mature;
        if (group.readyToGrow) {
          const ceiling = limits.get(group.source) || MAX_LIMIT;
          if (group.queue.length && group.limit < ceiling) {
            group.limit = Math.min(group.advertisedUntil > now() ? group.advertised : MAX_LIMIT, group.limit + 1);
            group.readyToGrow = false;group.stableAt = now();group.successes = 0;
          } else if (group.limit >= ceiling) { group.readyToGrow = false;group.stableAt = now();group.successes = 0; }
          if (mature && now() - group.lastStableNotice >= stableMs && group.limit <= ceiling && (group.epoch || group.limit !== initialLimit)) {
            group.lastStableNotice = now();try { onStable(group.key, group.limit); } catch { /* Metadata persistence cannot fail inference. */ }
          }
        }
        if (model) {
          model.successes = Math.min(8, model.successes + 1);
          if (group.queue.some(waiter => waiter.model === entry.model) && model.limit < capacity(group) && model.successes >= 8 && now() - model.stableAt >= stableMs) {
            model.limit = Math.min(model.maximumUntil > now() ? model.maximum : MAX_LIMIT, model.limit + 1);model.stableAt = now();model.successes = 0;
          }
        }
      }
      drain(group);
    }
  }
  function activate(group, entry) {
    group.active++;group.lastClient = entry.client;
    const model = modelState(group, entry.model);if (model) model.active++;
    entry.epoch = group.epoch;entry.modelEpoch = model?.epoch;entry.inflight = group.active;entry.modelInflight = model?.active || 1;
    entry.modelState = model;return entry.resolve(entry);
  }
  function acquire(descriptor, { signal, model = "unknown", client = "other", bytes, bodyText } = {}) {
    if (closed) throw failure("ccdx_source_closed", "The source scheduler is stopping.");
    if (signal?.aborted) throw abortError(signal);
    const group = groupFor(descriptor), entry = new Lease(group, model, client, descriptor.revision);
    if (!group.queue.length && fits(group, entry)) { entry.resolve = immediate;return activate(group, entry); }
    const delay = Math.max(0, readyAt(group, entry) - now());
    if (delay >= waitTimeoutMs) throw failure("ccdx_source_limited", "The source is limited. Retry after its recovery time.", delay, 429);
    const size = bytes === undefined ? typeof bodyText === "string" ? Math.max(1, Buffer.byteLength(bodyText)) : 1 : typeof bytes === "function" ? bytes() : bytes;
    entry.bytes = Number.isSafeInteger(size) && size >= 0 ? Math.max(1, size) : maxQueuedBytes + 1;
    if (group.queue.length >= maxQueued || entry.bytes + queuedBytes > maxQueuedBytes) {
      group.rejected++;throw failure("ccdx_source_queue_full", "The source is busy and its waiting queue is full. Retry shortly.", Math.max(1000, delay));
    }
    const started = now(), tracker = currentRequestContext()?.streamPerformance;
    return new Promise((resolve, reject) => {
      const remove = () => { const index = group.queue.indexOf(entry);if (index >= 0) { group.queue.splice(index, 1);queuedBytes -= entry.bytes; } };
      const fail = error => { remove();entry.cleanup();reject(error);drain(group); };
      const cancelled = () => fail(Object.assign(new Error("Waiting for the source was cancelled."), { name: "AbortError", code: "ccdx_source_queue_cancelled", sourceQueue: true, origin: "source_admission" }));
      const timer = setTimeout(() => fail(failure("ccdx_source_queue_timeout", "Waiting for the source timed out. Retry shortly.")), waitTimeoutMs);
      timer.unref?.();
      entry.cleanup = () => { clearTimeout(timer);signal?.removeEventListener("abort", cancelled); };
      entry.resolve = value => { tracker?.observeContext?.({ source_queue_ms: Math.max(0, Math.round(now() - started)) });resolve(value); };
      entry.reject = fail;queuedBytes += entry.bytes;group.queue.push(entry);
      signal?.addEventListener("abort", cancelled, { once: true });
      if (signal?.aborted) cancelled();else drain(group);
    });
  }
  async function run(descriptor, perform, options = {}) {
    const acquired = acquire(descriptor, options), lease = acquired instanceof Promise ? await acquired : acquired;
    let response;
    try { if (options.signal?.aborted) throw abortError(options.signal);response = await perform(options.args); }
    catch (error) { lease.release();throw error; }
    if (!(response instanceof Response)) { lease.release();return response; }
    lease.observe(response.status, response.headers);
    const observedLimit = response[SOURCE_LIMIT_EVIDENCE];let bodyObserved = Boolean(observedLimit);
    if (observedLimit) { lease.limit(observedLimit);lease.release(false); }
    if (response.status === 429 || response.status >= 500) notifyUpstreamErrorHeaders(response, options.onUpstreamErrorHeaders);
    if (!response.body) { lease.release(response.ok);return response; }
    if (response.status === 429 && !observedLimit) {
      try { await readSafeUpstreamReason(response.clone(), { signal: options.signal, maxBytes: MAX_ERROR_BYTES,
        onSourceLimit: value => { bodyObserved = true;lease.observe(response.status, response.headers, value);lease.release(false); } }); }
      catch (error) { void response.body.cancel(error).catch(() => {});lease.release(false);throw error; }
    }
    if (options.sourceBodyManaged) {
      trackSourceResponse(response, lease, { signal: options.signal, bodyObserved, waitTimeoutMs, captureLimit: response.status === 429 && !bodyObserved ? MAX_ERROR_BYTES : 0 });
      return response;
    }
    let state;
    const reader = response.body.getReader();let ended = false, cancelled = false, errorBytes = 0, fragments = [];
    const finish = success => {
      if (ended) return;ended = true;options.signal?.removeEventListener("abort", cancel);
      if (fragments.length) { try { lease.observe(response.status, response.headers, JSON.parse(Buffer.concat(fragments).toString())); } catch {}fragments = []; }
      try { reader.releaseLock(); } catch {}if (state) state.finish(success);else lease.release(success);
    };
    const cancel = () => { cancelled = true;void reader.cancel(options.signal?.reason).catch(() => {}).finally(() => finish(false)); };
    options.signal?.addEventListener("abort", cancel, { once: true });
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) { finish(response.ok && (!cancelled || Boolean(state?.accepted)) && !options.signal?.aborted);controller.close();return; }
          if (response.status === 429 && !bodyObserved && errorBytes <= MAX_ERROR_BYTES) {
            errorBytes += next.value.byteLength;
            if (errorBytes <= MAX_ERROR_BYTES) {
              const chunk = Buffer.isBuffer(next.value) ? next.value
                : ArrayBuffer.isView(next.value) ? Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength)
                  : Buffer.from(next.value);
              fragments.push(chunk);
            } else fragments = [];
          }
          controller.enqueue(next.value);
        } catch (error) { finish(false);controller.error(error); }
      },
      async cancel(reason) { cancelled = true;try { await reader.cancel(reason); } finally { finish(response.ok && Boolean(state?.accepted) && !options.signal?.aborted); } },
    });
    if (options.signal?.aborted) cancel();
    // Streaming callers need only the observed body. Keep native metadata and
    // policy markers without rebuilding Headers for every stream. Native body
    // convenience methods and clone share one lazily created consumption view.
    let consumption;
    const result = new Proxy(response, { get(target, key) {
      if (key === "body") return consumption ? consumption.body : body;
      if (key === "bodyUsed") return consumption ? consumption.bodyUsed : isDisturbed(body);
      if (BODY_METHODS.has(key) && typeof target[key] === "function") return (...args) => {
        consumption ||= new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
        return consumption[key](...args);
      };
      return Reflect.get(target, key, target);
    } });
    Object.defineProperty(result, SOURCE_STREAM_LIMIT, { value: error => {
      const value = sourceLimitFeedback(429, response.headers, { error }, now());if (value?.kind !== "unknown") lease.limit(value);
    } });
    state = trackSourceResponse(result, lease, { externalObserver: true, waitTimeoutMs });
    return result;
  }
  return {
    run,
    registerDeployment(descriptor) {
      const { source, account, revision } = descriptor;
      if (!deployments.has(source) && deployments.size >= 64) deployments.delete(deployments.keys().next().value);
      deployments.set(source, descriptor);
      const identity = source + "\0" + account, group = groups.get(identity);
      if (!group || group.revision === revision) return;
      // Keep leases in the account pool while discarding evidence from the replaced endpoints.
      const time = now();
      Object.assign(group, { key: fingerprint(identity + "\0" + revision), revision, limit: initialLimit,
        epoch: 0, stableAt: time, successes: 0, readyToGrow: false, lastStableNotice: time,
        pausedUntil: 0, reason: null, advertised: undefined, advertisedUntil: 0 });
      group.deploymentEpoch++;
      group.models.clear();
      drain(group);
    },
    wrap(client, descriptor) {
      if (!client || clients.has(client) || client[SOURCE_ADMISSION]?.scheduler === this) return clients.get(client) || client;
      const wrapped = { ...client };
      const sourceContext = { scheduler: this, descriptor };
      for (const method of ["responses", "responsesCompact", "messages", "chatCompletions", "images", "gemini"]) {
        if (typeof client[method] !== "function") continue;
        const perform = args => client[method](...args);
        wrapped[method] = (...args) => {
          const index = method === "images" ? 1 : 0, body = args[index], options = args[index + 1] || {};
          if (options.countTokens) return client[method](...args);
          if (client[SOURCE_HTTP_CLIENT]) { args[index + 1] = { ...options, [SOURCE_HTTP_CONTEXT]: sourceContext };return client[method](...args); }
          return run(descriptor(), perform, { args, signal: options.signal, model: body?.model, sourceBodyManaged: options.sourceBodyManaged === true,
            onUpstreamErrorHeaders: options.onUpstreamErrorHeaders,
            client: currentRequestContext()?.application || "other", bytes: () => Buffer.byteLength(options.bodyText || JSON.stringify(body || {})) });
        };
      }
      wrapped[SOURCE_ADMISSION] = { scheduler: this, descriptor };
      clients.set(client, wrapped);return wrapped;
    },
    configure(source, limit) {
      if (!validLimit(limit)) throw failure("ccdx_source_limit_invalid", "Choose Auto or a maximum concurrency from 1 to 128.", 0, 400);
      if (limit === null) limits.delete(source);else limits.set(source, limit);
      for (const group of groups.values()) if (group.source === source) drain(group);
    },
    snapshot() {
      return [...groups.values()].map(group => ({ source: group.source, active: group.active, queued: group.queue.length,
        limit: capacity(group), maximum: limits.get(group.source) || null, mode: "auto", retry_after_ms: Math.max(0, group.pausedUntil - now()),
        reason: group.pausedUntil > now() ? group.reason : null, completed: group.completed, rejected: group.rejected,
        model_limits: [...group.models].filter(([, state]) => state.until > now() || state.limit < MAX_LIMIT)
          .map(([model, state]) => ({ model, limit: state.limit, retry_after_ms: Math.max(0, state.until - now()), reason: state.until > now() ? state.reason : null })) }));
    },
    close() { closed = true;for (const group of groups.values()) { clearTimeout(group.timer);for (const entry of [...group.queue]) entry.reject(failure("ccdx_source_closed", "The source scheduler is stopping.")); } },
  };
}

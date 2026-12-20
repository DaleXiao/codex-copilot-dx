import fs from "node:fs";
import os from "node:os";
import {
  fetchGithubIdentity,
  githubReauthMessage,
  githubTokenPath,
  importDiscoveredGithubToken,
  readGithubTokenMetadata,
  writeGithubTokenMetadata,
} from "./auth.mjs";
import {
  githubIdentitiesEqual,
  githubIdentityLabel,
  githubTokenFingerprint,
  normalizeGithubIdentity,
} from "./github-identity.mjs";
import { status } from "./status.mjs";
import { cancelResponseBody } from "./auth-device-flow.mjs";
import { abortError, isAbortError, waitForSingleflight } from "./async-signal.mjs";
import { readBoundedResponseText } from "./upstream-body.mjs";

const GITHUB_API = "https://api.github.com";
const SYNC_REFRESH_LEAD_MS = 60 * 1000;
const PROACTIVE_REFRESH_LEAD_MS = 5 * 60 * 1000;
const PROACTIVE_RETRY_BACKOFF_MS = 15 * 1000;

function refreshError(message, { statusCode, transient = false } = {}) {
  const error = new Error(message);
  if (statusCode) error.statusCode = statusCode;
  if (transient) error.transient = true;
  return error;
}

function transientRefreshError(error) {
  let message = "Copilot token request failed";
  try {
    if (typeof error?.message === "string" && error.message) message = error.message;
  } catch {}
  const wrapped = new Error(message, { cause: error });
  try {
    if (typeof error?.code === "string") wrapped.code = error.code;
    if (Number.isInteger(error?.statusCode)) wrapped.statusCode = error.statusCode;
  } catch {}
  wrapped.transient = true;
  return wrapped;
}

function copilotProfileLabel(profile) {
  if (profile === "codex") return "Copilot";
  const name = String(profile || "profile");
  return `${name[0].toUpperCase()}${name.slice(1)} Copilot`;
}

export function createCopilotTokenSession({
  profile = "codex",
  home: fixedHome,
  tokenPath: configuredTokenPath,
  readGithubCredentials,
  allowTokenDiscovery = profile === "codex" && configuredTokenPath === undefined,
  readGithubIdentity: readProfileGithubIdentity,
  writeGithubIdentity: writeProfileGithubIdentity,
  reauthMessage,
  tokenFetchImpl = fetch,
  defaultApiBase,
  parseApiBase,
  fetchCopilotUpstream,
  proactiveRefreshLeadMs = PROACTIVE_REFRESH_LEAD_MS,
  now: nowFn = Date.now,
} = {}) {
  const hasIsolatedTokenPath = typeof configuredTokenPath === "function"
    || (typeof configuredTokenPath === "string" && configuredTokenPath.trim().length > 0);
  if (profile !== "codex" && !hasIsolatedTokenPath && typeof readGithubCredentials !== "function") {
    throw new Error(`Authentication profile ${profile} requires an isolated tokenPath or readGithubCredentials loader`);
  }
  if (profile !== "codex" && allowTokenDiscovery) {
    throw new Error(`Authentication profile ${profile} cannot enable legacy token discovery`);
  }

  let apiBase = defaultApiBase;
  let copilotToken = null;
  let copilotTokenIssuedAt = 0;
  let copilotTokenExpiry = 0;
  let refreshFlight = null;
  let tokenSourceKey = null;
  let githubFingerprint = "";
  let githubIdentity = null;
  let refreshRetryAt = 0;
  let proactiveRetryAt = 0;
  let sessionEpoch = 0;

  const resolveHome = (home) => fixedHome || home || os.homedir();
  const usesDefaultTokenStore = configuredTokenPath === undefined && typeof readGithubCredentials !== "function";
  const resolveTokenPath = (home) => {
    if (typeof configuredTokenPath === "function") return configuredTokenPath(resolveHome(home));
    return configuredTokenPath || githubTokenPath(resolveHome(home));
  };
  const formatReauth = (reason, home) => {
    if (typeof reauthMessage === "function") {
      return reauthMessage(reason, {
        profile,
        home: resolveHome(home),
        tokenPath: resolveTokenPath(home),
      });
    }
    if (usesDefaultTokenStore) return githubReauthMessage(reason, resolveHome(home));
    return `${reason}\nReconnect the affected account in its application; other saved accounts were kept.`;
  };

  async function loadCredentials(home) {
    const resolvedHome = resolveHome(home);
    const tokenFile = resolveTokenPath(resolvedHome);
    if (typeof readGithubCredentials === "function") {
      const credentials = await readGithubCredentials({
        profile,
        home: resolvedHome,
        tokenPath: tokenFile,
      });
      if (!credentials || credentials.valid === false || !String(credentials.token || "").trim()) {
        const reason = credentials?.reason ? ` (${credentials.reason})` : "";
        throw refreshError(formatReauth(`${profile} authentication profile is invalid${reason}.`, resolvedHome), {
          statusCode: 401,
        });
      }
      return {
        token: String(credentials.token).trim(),
        identity: normalizeGithubIdentity(credentials.identity),
        sourceKey: credentials.paths?.tokenPath || tokenFile,
      };
    }
    if (!fs.existsSync(tokenFile)) {
      const message = usesDefaultTokenStore
        ? "GitHub token not found. Run ccdx again to log in."
        : formatReauth(`GitHub token for ${profile} profile was not found.`, resolvedHome);
      throw refreshError(message, { statusCode: 401 });
    }
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    if (!token) {
      const reason = profile === "codex" ? "GitHub token file is empty." : `GitHub token for ${profile} profile is empty.`;
      throw refreshError(formatReauth(reason, resolvedHome), { statusCode: 401 });
    }
    return { token, identity: null, sourceKey: tokenFile };
  }

  async function identityForToken(token, credentialsIdentity, { home, fetchImpl, signal }) {
    if (credentialsIdentity) return credentialsIdentity;
    let cached = null;
    if (typeof readProfileGithubIdentity === "function") {
      cached = await readProfileGithubIdentity(token, {
        profile,
        home: resolveHome(home),
        tokenPath: resolveTokenPath(home),
      });
    } else if (usesDefaultTokenStore) {
      cached = readGithubTokenMetadata(resolveHome(home), token);
    }
    if (cached) return cached;
    const identity = await fetchGithubIdentity(token, { fetchImpl, signal });
    return identity.ok ? identity : null;
  }

  function persistIdentity(identity, home, token) {
    if (!identity) return;
    if (typeof writeProfileGithubIdentity === "function") {
      writeProfileGithubIdentity(identity, {
        profile,
        home: resolveHome(home),
        token,
        tokenPath: resolveTokenPath(home),
      });
    } else if (usesDefaultTokenStore) {
      writeGithubTokenMetadata(identity, resolveHome(home), token);
    }
  }

  function cacheTokenData(data, {
    sourceKey,
    githubToken,
    identity,
    allowAccountSwitch = false,
  }) {
    if (!data.token) throw new Error("Copilot token response missing token field");
    const nextApiBase = parseApiBase(data);
    const fingerprint = githubTokenFingerprint(githubToken);
    const normalizedIdentity = normalizeGithubIdentity(identity);
    const tokenChanged = Boolean(githubFingerprint && fingerprint !== githubFingerprint);
    if (!allowAccountSwitch && githubIdentity && normalizedIdentity
      && !githubIdentitiesEqual(githubIdentity, normalizedIdentity)) {
      const profileLabel = profile === "codex" ? "" : `${profile} `;
      throw new Error(`Refusing to switch ${profileLabel}GitHub Copilot account from ${githubIdentityLabel(githubIdentity)} to ${githubIdentityLabel(normalizedIdentity)} while the adapter is running. Restart ccdx to switch accounts intentionally.`);
    }
    if (!allowAccountSwitch && githubIdentity && tokenChanged && !normalizedIdentity) {
      const profileLabel = profile === "codex" ? "" : `${profile} `;
      const error = new Error(`The saved ${profileLabel}GitHub token changed, but its account could not be verified. Keeping the running adapter bound to the existing GitHub account.`);
      error.transient = true;
      throw error;
    }
    if (!allowAccountSwitch && !githubIdentity && tokenChanged) {
      const profileLabel = profile === "codex" ? "" : `${profile} `;
      const error = new Error(`The saved ${profileLabel}GitHub token changed before the running adapter verified its bound account. Keeping the running adapter bound to the original token; restart ccdx to switch accounts intentionally.`);
      error.transient = true;
      throw error;
    }
    const issuedAt = nowFn();
    copilotToken = data.token;
    apiBase = nextApiBase;
    copilotTokenIssuedAt = issuedAt;
    copilotTokenExpiry = typeof data.expires_at === "number"
      ? data.expires_at * 1000
      : issuedAt + 25 * 60 * 1000;
    tokenSourceKey = sourceKey;
    githubFingerprint = fingerprint;
    if (normalizedIdentity) githubIdentity = normalizedIdentity;
    refreshRetryAt = 0;
    proactiveRetryAt = 0;
    console.log(status("ok", `${copilotProfileLabel(profile)} token refreshed`));
    return copilotToken;
  }

  async function refresh({
    signal,
    home,
    env = process.env,
    fetchImpl = tokenFetchImpl,
    tokenRetryOptions,
  } = {}) {
    const epoch = sessionEpoch;
    const resolvedHome = resolveHome(home);
    const credentials = await loadCredentials(resolvedHome);
    let response;
    try {
      response = await fetchCopilotUpstream(`${GITHUB_API}/copilot_internal/v2/token`, {
        headers: { Authorization: `token ${credentials.token}`, Accept: "application/json" },
        signal,
      }, { fetchImpl, ...tokenRetryOptions });
    } catch (error) {
      if (!isAbortError(error, signal)) throw transientRefreshError(error);
      throw error;
    }
    if (!response.ok) {
      cancelResponseBody(response);
      if ((response.status === 401 || response.status === 403) && allowTokenDiscovery) {
        const imported = await importDiscoveredGithubToken({
          home: resolvedHome,
          env,
          fetchImpl,
          signal,
          excludeTokens: [credentials.token],
          expectedIdentity: githubIdentity,
          requireExplicitWithoutExpectedIdentity: Boolean(githubFingerprint && !githubIdentity),
          validateSavedToken: true,
        });
        if (imported?.validation?.copilotTokenData?.token) {
          if (signal?.aborted || epoch !== sessionEpoch) throw abortError(signal);
          const explicit = imported.source?.type === "env" || imported.source?.type === "token-file";
          return cacheTokenData(imported.validation.copilotTokenData, {
            sourceKey: credentials.sourceKey,
            githubToken: imported.token,
            identity: imported.validation,
            allowAccountSwitch: explicit,
          });
        }
      }
      if (response.status === 401 || response.status === 403) {
        const prefix = profile === "codex" ? "Failed to get Copilot token" : `Failed to get Copilot token for ${profile} profile`;
        const reason = `${prefix}: ${response.status}.`;
        if (!usesDefaultTokenStore || typeof reauthMessage === "function") {
          throw refreshError(formatReauth(`${reason} The saved GitHub token may be expired, revoked, or missing Copilot access.`, resolvedHome), {
            statusCode: response.status,
          });
        }
        // A Copilot denial is not proof that the underlying GitHub credential
        // expired. Only GitHub's own 401 can justify reauthorization guidance.
        const identity = response.status === 401
          ? await fetchGithubIdentity(credentials.token, { fetchImpl, signal, timeoutMs: 4000 }) : null;
        if (signal?.aborted) throw abortError(signal);
        const message = identity?.status === 401
          ? formatReauth(`${reason} GitHub also rejected the saved credential.`, resolvedHome)
          : `${reason} The saved GitHub credential was preserved. ${response.status === 403 || identity?.ok
            ? "Check Copilot account access and network policy; this response does not establish that a new login is needed."
            : "GitHub credential validity could not be confirmed; check network access before changing authentication."}`;
        throw refreshError(message, { statusCode: response.status });
      }
      const prefix = profile === "codex" ? "Failed to get Copilot token" : `Failed to get Copilot token for ${profile} profile`;
      throw refreshError(`${prefix}: ${response.status}`, {
        statusCode: response.status,
        transient: response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500,
      });
    }
    let data;
    try {
      if (response?.body || typeof response?.text === "function") {
        const text = await readBoundedResponseText(response, {
          maxBytes: 256 * 1024,
          label: "Copilot token response",
          signal,
        });
        data = JSON.parse(text);
      } else {
        data = await response.json();
      }
    } catch (error) {
      if (!isAbortError(error, signal)) throw transientRefreshError(error);
      throw error;
    }
    const identity = await identityForToken(credentials.token, credentials.identity, {
      home: resolvedHome,
      fetchImpl,
      signal,
    });
    if (signal?.aborted || epoch !== sessionEpoch) throw abortError(signal);
    const token = cacheTokenData(data, {
      sourceKey: credentials.sourceKey,
      githubToken: credentials.token,
      identity,
    });
    persistIdentity(identity, resolvedHome, credentials.token);
    return token;
  }

  function canUseCached(sourceKey, now = nowFn(), allowCurrent = false) {
    return Boolean(copilotToken
      && (tokenSourceKey === sourceKey || allowCurrent)
      && now < copilotTokenExpiry);
  }

  function startRefreshFlight(sourceKey, options, home, allowCurrent, { proactive = false } = {}) {
    const now = nowFn();
    const controller = new AbortController();
    const tokenRetryOptions = options.tokenRetryOptions
      ?? (canUseCached(sourceKey, now, allowCurrent) ? { retries: 0 } : undefined);
    const flight = {
      key: sourceKey,
      controller,
      waiters: proactive ? 1 : 0,
      foreground: !proactive,
      settled: false,
      promise: null,
    };
    flight.promise = refresh({ ...options, home, signal: controller.signal, tokenRetryOptions })
      .catch((error) => {
        const fallbackNow = nowFn();
        if (!flight.foreground) {
          if (canUseCached(sourceKey, fallbackNow, allowCurrent)) {
            proactiveRetryAt = Math.min(copilotTokenExpiry, fallbackNow + PROACTIVE_RETRY_BACKOFF_MS);
          }
          throw error;
        }
        if (error?.transient && canUseCached(sourceKey, fallbackNow, allowCurrent)) {
          refreshRetryAt = Math.min(copilotTokenExpiry, fallbackNow + 5000);
          const profileLabel = copilotProfileLabel(profile);
          console.warn(status("warn", `${profileLabel} token refresh failed temporarily; using the existing token until ${new Date(copilotTokenExpiry).toISOString()} (${error.message})`));
          return copilotToken;
        }
        throw error;
      })
      .finally(() => {
        flight.settled = true;
        if (proactive) flight.waiters = Math.max(0, flight.waiters - 1);
        if (refreshFlight === flight) refreshFlight = null;
      });
    if (proactive) flight.promise.catch(() => {});
    refreshFlight = flight;
    return flight;
  }

  function getToken(options = {}) {
    const home = resolveHome(options.home);
    const sourceKey = resolveTokenPath(home);
    const now = nowFn();
    const allowCurrent = options.home === undefined || fixedHome !== undefined;
    if (canUseCached(sourceKey, now, allowCurrent) && now < copilotTokenExpiry - SYNC_REFRESH_LEAD_MS) {
      const ttl = copilotTokenExpiry - copilotTokenIssuedAt;
      const effectiveProactiveLeadMs = ttl > SYNC_REFRESH_LEAD_MS * 2
        ? Math.min(proactiveRefreshLeadMs, Math.floor(ttl * 0.25))
        : 0;
      if (effectiveProactiveLeadMs > SYNC_REFRESH_LEAD_MS
        && now >= copilotTokenExpiry - effectiveProactiveLeadMs
        && now >= proactiveRetryAt
        && !options.signal?.aborted) {
        if (refreshFlight?.controller.signal.aborted) refreshFlight = null;
        if (!refreshFlight) startRefreshFlight(sourceKey, options, home, allowCurrent, { proactive: true });
      }
      return Promise.resolve(copilotToken);
    }
    if (canUseCached(sourceKey, now, allowCurrent) && now < refreshRetryAt) return Promise.resolve(copilotToken);
    if (options.signal?.aborted) return Promise.reject(abortError(options.signal));

    let flight = refreshFlight?.key === sourceKey ? refreshFlight : null;
    if (flight?.controller.signal.aborted) {
      if (refreshFlight === flight) refreshFlight = null;
      flight = null;
    }
    if (!flight) {
      flight = startRefreshFlight(sourceKey, options, home, allowCurrent);
    } else {
      flight.foreground = true;
    }
    return waitForSingleflight(flight, options.signal);
  }

  async function reuseVerifiedAuth(imported, { home } = {}) {
    const validation = imported?.validation, data = validation?.copilotTokenData;
    if (imported?.imported !== true || validation?.ok !== true || typeof data?.token !== "string" || !data.token.trim()
      || typeof data.expires_at !== "number" || !Number.isFinite(data.expires_at * 1000)) return false;
    try {
      const credentials = await loadCredentials(home), identity = normalizeGithubIdentity(validation);
      const savedIdentity = credentials.identity || (typeof readProfileGithubIdentity === "function"
        ? await readProfileGithubIdentity(credentials.token, { profile, home: resolveHome(home), tokenPath: resolveTokenPath(home) })
        : usesDefaultTokenStore ? readGithubTokenMetadata(resolveHome(home), credentials.token) : null);
      if (copilotToken || refreshFlight || data.expires_at * 1000 <= nowFn() + SYNC_REFRESH_LEAD_MS
        || credentials.token !== imported.token || !identity || !savedIdentity
        || !githubIdentitiesEqual(savedIdentity, identity)
        || (githubIdentity && !githubIdentitiesEqual(githubIdentity, identity))
        || (!githubIdentity && githubFingerprint && githubTokenFingerprint(credentials.token) !== githubFingerprint)) return false;
      cacheTokenData(data, { sourceKey: credentials.sourceKey, githubToken: credentials.token, identity });
      return true;
    } catch { return false; } // Normal refresh remains responsible for credential/transport errors.
  }

  function runtimeStatus(now = nowFn()) {
    let upstreamHost = "unknown";
    try { upstreamHost = new URL(apiBase).hostname; } catch {}
    return {
      profile,
      token_cached: Boolean(copilotToken),
      token_expires_in_ms: copilotToken ? Math.max(0, copilotTokenExpiry - now) : null,
      token_refresh_in_flight: Boolean(refreshFlight),
      token_refresh_backoff_ms: Math.max(0, refreshRetryAt - now),
      account_bound: Boolean(githubIdentity),
      upstream_host: upstreamHost,
    };
  }

  function resetForTests() {
    sessionEpoch += 1;
    refreshFlight?.controller.abort();
    copilotToken = null;
    copilotTokenIssuedAt = 0;
    copilotTokenExpiry = 0;
    refreshFlight = null;
    tokenSourceKey = null;
    githubFingerprint = "";
    githubIdentity = null;
    refreshRetryAt = 0;
    proactiveRetryAt = 0;
    apiBase = defaultApiBase;
  }

  function invalidateCredentials() {
    sessionEpoch += 1;
    refreshFlight?.controller.abort();
    refreshFlight = null;
    copilotToken = null; copilotTokenIssuedAt = 0; copilotTokenExpiry = 0; refreshRetryAt = 0; proactiveRetryAt = 0;
    // Keep the account binding. Switching accounts still requires a restart.
  }

  return Object.freeze({
    getToken,
    reuseVerifiedAuth,
    getApiBase: () => apiBase,
    runtimeStatus,
    invalidateCredentials,
    resetForTests,
  });
}

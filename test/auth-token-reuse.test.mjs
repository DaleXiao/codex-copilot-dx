import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureAuth, githubTokenPath, importDiscoveredGithubToken, readGithubTokenMetadata, writeToken } from "../src/auth.mjs";
import { createCopilotClient } from "../src/copilot.mjs";

const identity = { login: "fixture-account", id: "1" };
const tokenData = (token = "verified-service") => ({ token, expires_at: Math.floor(Date.now() / 1000) + 1800,
  endpoints: { api: "https://copilot.example.test" } });
const imported = (data = tokenData(), token = "ghu_fixture", account = identity) => ({ imported: true, token,
  validation: { ok: true, ...account, copilotTokenData: data } });
function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-auth-reuse-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    if (url === "https://api.github.com/user") return Response.json(identity);
    if (url === "https://api.github.com/copilot_internal/v2/token") return options.exchange ? options.exchange(init) : Response.json(tokenData());
    if (url === "https://copilot.example.test/models") return Response.json({ data: [{ id: "fixture-model", supported_endpoints: ["/responses"] }] });
    throw Error(`Unexpected external request: ${url}`);
  };
  const client = createCopilotClient({ home, tokenFetchImpl: fetchImpl });t.after(() => client.resetForTests());
  return { home, calls, client, fetchImpl, exchanges: () => calls.filter(url => url.endsWith("/copilot_internal/v2/token")).length };
}

test("startup import reuses its verified service token for catalog and concurrent requests", async t => {
  const f = fixture(t);let reused = false;
  await ensureAuth({ home: f.home, env: { CCDX_GITHUB_TOKEN: "ghu_fixture" }, fetchImpl: f.fetchImpl, log() {},
    onImportedAuth: async result => { reused = await f.client.reuseVerifiedAuth(result); } });
  assert.deepEqual(await Promise.all(Array.from({ length: 20 }, () => f.client.getCopilotToken())), Array(20).fill("verified-service"));
  assert.equal((await f.client.listModels({ fetchImpl: f.fetchImpl })).status, 200);
  assert.equal(f.exchanges(), 1, "Discovery's service token is not exchanged a second time");
  assert.equal(reused, true);
  assert.equal(f.client.getApiBase(), "https://copilot.example.test");
  const before = f.calls.length;
  await ensureAuth({ home: f.home, env: {}, fetchImpl: f.fetchImpl, log() {}, onImportedAuth() { assert.fail("Saved credentials do not trigger another handoff"); } });
  assert.equal(f.calls.length, before);
  const files = [];
  const walk = directory => { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);if (entry.isDirectory()) walk(file);else files.push(fs.readFileSync(file, "utf8"));
  } };
  walk(f.home);assert.doesNotMatch(files.join("\n"), /verified-service/);
});

test("stale, invalid and mismatched handoffs leave normal refresh and saved credentials intact", async t => {
  const f = fixture(t);writeToken("ghu_fixture", f.home, identity);
  const saved = fs.readFileSync(githubTokenPath(f.home));
  const candidates = [
    imported({ ...tokenData(), expires_at: Math.floor(Date.now() / 1000) - 1 }),
    imported({ ...tokenData(), expires_at: Math.floor(Date.now() / 1000) + 30 }),
    imported({ token: "missing-expiry" }), imported({ ...tokenData(), expires_at: Number.MAX_VALUE }),
    imported({ ...tokenData(), token: " " }), { ...imported(), validation: { ...imported().validation, ok: false } },
    imported(tokenData(), "different-credential"), imported(tokenData(), "ghu_fixture", { login: "other", id: "2" }),
  ];
  for (const candidate of candidates) assert.equal(await f.client.reuseVerifiedAuth(candidate), false);
  assert.equal(f.client.runtimeStatus().token_cached, false);assert.equal(f.exchanges(), 0);
  assert.deepEqual(fs.readFileSync(githubTokenPath(f.home)), saved);
  assert.equal(await f.client.getCopilotToken(), "verified-service");assert.equal(f.exchanges(), 1);
});

test("a service token already in use is not replaced by a handoff", async t => {
  const f = fixture(t);writeToken("ghu_fixture", f.home, identity);
  assert.equal(await f.client.getCopilotToken(), "verified-service");
  assert.equal(await f.client.reuseVerifiedAuth(imported(tokenData("replacement"))), false);
  assert.equal(await f.client.getCopilotToken(), "verified-service");assert.equal(f.exchanges(), 1);
});

test("a handoff cannot overtake the runtime's existing refresh", async t => {
  let release, started;const began = new Promise(resolve => { started = resolve; });
  const f = fixture(t, { exchange: () => new Promise(resolve => { release = () => resolve(Response.json(tokenData("runtime-refresh")));started(); }) });
  writeToken("ghu_fixture", f.home, identity);
  const flight = f.client.getCopilotToken();await began;
  assert.equal(await f.client.reuseVerifiedAuth(imported()), false);
  release();assert.equal(await flight, "runtime-refresh");assert.equal(f.exchanges(), 1);
});

test("credential invalidation keeps account binding when a different imported account is offered", async t => {
  const f = fixture(t);writeToken("ghu_fixture", f.home, identity);await f.client.getCopilotToken();
  f.client.invalidateCredentials();const other = { login: "other-account", id: "2" };
  writeToken("ghu_other", f.home, other);
  assert.equal(await f.client.reuseVerifiedAuth(imported(tokenData("other-service"), "ghu_other", other)), false);
  assert.equal(f.client.runtimeStatus().account_bound, true);assert.equal(f.client.runtimeStatus().token_cached, false);
  await assert.rejects(f.client.getCopilotToken(), /Refusing to switch/);
});

test("runtime auto-discovery on 401 does not overwrite saved disk token with a different account when metadata is absent", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-auth-discovery-preserve-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const accountA = { login: "account-a", id: "101" };
  const accountB = { login: "account-b", id: "202" };
  writeToken("ghu_account_a", home, accountA);
  const opencodePath = path.join(home, ".local", "share", "opencode", "auth.json");
  fs.mkdirSync(path.dirname(opencodePath), { recursive: true });
  fs.writeFileSync(opencodePath, JSON.stringify({ "github-copilot": { type: "oauth", refresh: "ghu_account_b" } }));
  let rejectA = false;
  const fetchImpl = async (url, init = {}) => {
    const auth = init.headers?.Authorization || "";
    if (url === "https://api.github.com/user") {
      if (auth === "token ghu_account_a") return Response.json(accountA);
      if (auth === "token ghu_account_b") return Response.json(accountB);
      return new Response("unauthorized", { status: 401 });
    }
    if (url === "https://api.github.com/copilot_internal/v2/token") {
      if (auth === "token ghu_account_a") {
        if (rejectA) return new Response("unauthorized", { status: 401 });
        return Response.json(tokenData("service-a"));
      }
      if (auth === "token ghu_account_b") return Response.json(tokenData("service-b"));
      return new Response("unauthorized", { status: 401 });
    }
    throw Error(`Unexpected external request: ${url}`);
  };
  const client = createCopilotClient({ home, env: {}, allowTokenDiscovery: true, tokenFetchImpl: fetchImpl });
  t.after(() => client.resetForTests());
  assert.equal(await client.getCopilotToken(), "service-a");
  // Simulate missing metadata file on disk while runtime is already bound to Account A.
  fs.rmSync(githubTokenPath(home) + ".meta.json", { force: true });
  rejectA = true;
  client.invalidateCredentials();
  await assert.rejects(client.getCopilotToken(), /reauthenticate|401|GitHub token/i);
  assert.equal(fs.readFileSync(githubTokenPath(home), "utf8").trim(), "ghu_account_a");
});

test("an unverified initial /user lookup prevents silent account switching and blocks non-explicit discovery", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-auth-unverified-bind-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const accountA = { login: "account-a", id: "301" };
  const accountB = { login: "account-b", id: "402" };
  writeToken("ghu_account_a", home);
  const opencodePath = path.join(home, ".local", "share", "opencode", "auth.json");
  fs.mkdirSync(path.dirname(opencodePath), { recursive: true });
  fs.writeFileSync(opencodePath, JSON.stringify({ "github-copilot": { type: "oauth", refresh: "ghu_account_b" } }));
  let userAvailable = false, rejectA = false;
  const fetchImpl = async (url, init = {}) => {
    const auth = init.headers?.Authorization || "";
    if (url === "https://api.github.com/user") {
      if (!userAvailable) return new Response("unavailable", { status: 503 });
      if (auth === "token ghu_account_a") return Response.json(accountA);
      if (auth === "token ghu_account_b") return Response.json(accountB);
      return new Response("unauthorized", { status: 401 });
    }
    if (url === "https://api.github.com/copilot_internal/v2/token") {
      if (auth === "token ghu_account_a") {
        if (rejectA) return new Response("unauthorized", { status: 401 });
        return Response.json(tokenData("service-a"));
      }
      if (auth === "token ghu_account_b") return Response.json(tokenData("service-b"));
      return new Response("unauthorized", { status: 401 });
    }
    throw Error(`Unexpected external request: ${url}`);
  };
  const client = createCopilotClient({ home, env: {}, allowTokenDiscovery: true, tokenFetchImpl: fetchImpl });
  t.after(() => client.resetForTests());
  assert.equal(await client.getCopilotToken(), "service-a");
  // Token swap to Account B before Account A's identity is verified must be rejected.
  writeToken("ghu_account_b", home, accountB);
  userAvailable = true;
  client.invalidateCredentials();
  assert.equal(await client.reuseVerifiedAuth(imported(tokenData("service-b"), "ghu_account_b", accountB)), false);
  await assert.rejects(client.getCopilotToken(), /changed before the running adapter verified its bound account/);
  // Non-explicit discovery on 401 while unverified must not switch to Account B or overwrite Account A on disk.
  userAvailable = false;
  writeToken("ghu_account_a", home);
  fs.rmSync(githubTokenPath(home) + ".meta.json", { force: true });
  rejectA = true;
  await assert.rejects(client.getCopilotToken(), /401|GitHub token|reauthenticate/i);
  assert.equal(fs.readFileSync(githubTokenPath(home), "utf8").trim(), "ghu_account_a");
  // Once Account A recovers and /user is available, same-token refresh succeeds and binds Account A.
  rejectA = false;
  userAvailable = true;
  assert.equal(await client.getCopilotToken(), "service-a");
  assert.equal(client.runtimeStatus().account_bound, true);
});

test("conflicting CCDX_GITHUB_LOGIN is refused before discovery or disk overwrite when runtime is bound to another account", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-auth-login-conflict-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const accountA = { login: "account-a", id: "501" };
  const accountB = { login: "account-b", id: "602" };
  writeToken("ghu_account_a", home, accountA);
  const opencodePath = path.join(home, ".local", "share", "opencode", "auth.json");
  fs.mkdirSync(path.dirname(opencodePath), { recursive: true });
  fs.writeFileSync(opencodePath, JSON.stringify({ "github-copilot": { type: "oauth", refresh: "ghu_account_b" } }));

  // Direct importDiscoveredGithubToken check: must refuse before calling fetchImpl or overwriting disk.
  let directFetches = 0;
  await assert.rejects(
    importDiscoveredGithubToken({
      home,
      env: { CCDX_GITHUB_LOGIN: "account-b" },
      expectedIdentity: accountA,
      excludeTokens: ["ghu_account_a"],
      validateSavedToken: true,
      fetchImpl: async () => { directFetches++; throw Error("should not probe upstream on conflicting runtime binding"); },
    }),
    /Refusing to switch GitHub Copilot account from account-a to account-b/,
  );
  assert.equal(directFetches, 0);
  assert.equal(fs.readFileSync(githubTokenPath(home), "utf8").trim(), "ghu_account_a");
  assert.equal(readGithubTokenMetadata(home, "ghu_account_a")?.login, "account-a");

  // Full Copilot client 401 refresh check: runtime bound to A + CCDX_GITHUB_LOGIN=account-b must preserve A on disk.
  let rejectA = false;
  const fetchImpl = async (url, init = {}) => {
    const auth = init.headers?.Authorization || "";
    if (url === "https://api.github.com/user") {
      if (auth === "token ghu_account_a") return Response.json(accountA);
      if (auth === "token ghu_account_b") return Response.json(accountB);
      return new Response("unauthorized", { status: 401 });
    }
    if (url === "https://api.github.com/copilot_internal/v2/token") {
      if (auth === "token ghu_account_a") {
        if (rejectA) return new Response("unauthorized", { status: 401 });
        return Response.json(tokenData("service-a"));
      }
      if (auth === "token ghu_account_b") return Response.json(tokenData("service-b"));
      return new Response("unauthorized", { status: 401 });
    }
    throw Error(`Unexpected external request: ${url}`);
  };
  const client = createCopilotClient({ home, allowTokenDiscovery: true, tokenFetchImpl: fetchImpl });
  t.after(() => client.resetForTests());
  assert.equal(await client.getCopilotToken({ env: {} }), "service-a");
  rejectA = true;
  client.invalidateCredentials();
  await assert.rejects(
    client.getCopilotToken({ env: { CCDX_GITHUB_LOGIN: "account-b" } }),
    /Refusing to switch GitHub Copilot account from account-a to account-b/,
  );
  assert.equal(fs.readFileSync(githubTokenPath(home), "utf8").trim(), "ghu_account_a");
  assert.equal(readGithubTokenMetadata(home, "ghu_account_a")?.login, "account-a");
});

test("id-only runtime binding still refuses conflicting CCDX_GITHUB_LOGIN when validating a saved token", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-auth-id-login-conflict-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const accountA = { login: "account-a", id: "501" };
  writeToken("ghu_account_a", home, accountA);
  const fetchImpl = async (url, init = {}) => {
    const auth = init.headers?.Authorization || "";
    if (url === "https://api.github.com/user" && auth === "token ghu_account_a") return Response.json(accountA);
    if (url === "https://api.github.com/copilot_internal/v2/token" && auth === "token ghu_account_a") return Response.json(tokenData("service-a"));
    return new Response("unauthorized", { status: 401 });
  };
  await assert.rejects(
    importDiscoveredGithubToken({
      home,
      env: { CCDX_GITHUB_LOGIN: "account-b" },
      expectedIdentity: { id: "501" },
      validateSavedToken: true,
      fetchImpl,
    }),
    /Refusing to switch GitHub Copilot account from .* to account-b/,
  );
  assert.equal(fs.readFileSync(githubTokenPath(home), "utf8").trim(), "ghu_account_a");
});

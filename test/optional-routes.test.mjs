import { Readable } from "node:stream";
import test from "node:test";
import assert from "node:assert/strict";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createRequestMetrics } from "../src/observability.mjs";
import { ADAPTER_STATUS_PATH } from "../src/running-adapter.mjs";
import {
  isOptionalRoute,
  isWellKnownDiscoveryPath,
  isWellKnownDiscoveryRoute,
} from "../src/optional-routes.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

async function invoke(handler, { method = "GET", url, headers = {} }) {
  const req = Readable.from([]);
  req.method = method;
  req.url = url;
  req.headers = { host: "127.0.0.1:2026", ...headers };
  req.socket = { remoteAddress: "127.0.0.1" };
  const result = await invokeAdapterRequest({}, req, handler);
  return { statusCode: result.status, headers: result.headers, body: result.text };
}

test("well-known OAuth/OIDC discovery matcher accepts base paths and bounded safe subpaths only", () => {
  const validPaths = [
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/",
    "/.well-known/openid-configuration",
    "/.well-known/openid-configuration/",
    "/.well-known/oauth-protected-resource/mcp/ccui",
    "/.well-known/oauth-protected-resource/mcp/ccui/",
    "/.well-known/oauth-protected-resource/mcp/image",
    "/.well-known/oauth-authorization-server/mcp/ccui",
    "/.well-known/oauth-authorization-server/mcp/image",
    "/.well-known/openid-configuration/mcp/ccui",
    "/.well-known/openid-configuration/anthropic/v1",
    "/.well-known/oauth-protected-resource/v1.0/mcp_server-1",
    "/.well-known/oauth-protected-resource/a/b/c/d/e/f",
  ];
  for (const pathname of validPaths) {
    assert.equal(isWellKnownDiscoveryPath(pathname), true, pathname);
    assert.equal(isWellKnownDiscoveryRoute("GET", pathname), true, `GET ${pathname}`);
    assert.equal(isWellKnownDiscoveryRoute("HEAD", pathname), true, `HEAD ${pathname}`);
    assert.equal(isOptionalRoute("GET", pathname), true, `optional GET ${pathname}`);
    assert.equal(isOptionalRoute("HEAD", pathname), true, `optional HEAD ${pathname}`);
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", "", undefined]) {
      assert.equal(isWellKnownDiscoveryRoute(method, pathname), false, `${String(method)} ${pathname}`);
      assert.equal(isOptionalRoute(method, pathname), false, `optional ${String(method)} ${pathname}`);
    }
  }

  const invalidPaths = [
    "",
    null,
    undefined,
    123,
    "/",
    "/missing",
    "/.well-known",
    "/.well-known/",
    "/.well-known/security.txt",
    "/.well-known/acme-challenge/token",
    "/.well-known/jwks.json",
    "/.well-known/oauth-authorization-server-extra",
    "/.well-known/oauth-protected-resource.json",
    "/.well-known/openid-configuration2",
    "/mcp/ccui/.well-known/openid-configuration",
    "/.WELL-KNOWN/oauth-protected-resource",
    "/.well-known/oauth-protected-resource//",
    "/.well-known/oauth-protected-resource//mcp/ccui",
    "/.well-known/oauth-protected-resource/mcp//ccui",
    "/.well-known/oauth-protected-resource/.",
    "/.well-known/oauth-protected-resource/..",
    "/.well-known/oauth-protected-resource/mcp/../ccui",
    "/.well-known/oauth-protected-resource/.hidden",
    "/.well-known/oauth-protected-resource/foo..bar",
    "/.well-known/oauth-protected-resource/%2e%2e/secret",
    "/.well-known/oauth-protected-resource/mcp%2fccui",
    "/.well-known/oauth-protected-resource/mcp\\ccui",
    "/.well-known/oauth-protected-resource/mcp/cc ui",
    "/.well-known/oauth-protected-resource/mcp/ccui?q=1",
    "/.well-known/oauth-protected-resource/mcp/<script>",
    "/.well-known/oauth-protected-resource/a/b/c/d/e/f/g",
    `/.well-known/oauth-protected-resource/${"a".repeat(65)}`,
    `/.well-known/oauth-protected-resource/${"a".repeat(60)}/${"b".repeat(60)}/${"c".repeat(10)}`,
  ];
  for (const pathname of invalidPaths) {
    assert.equal(isWellKnownDiscoveryPath(pathname), false, String(pathname));
    assert.equal(isWellKnownDiscoveryRoute("GET", pathname), false, `GET ${String(pathname)}`);
    assert.equal(isWellKnownDiscoveryRoute("HEAD", pathname), false, `HEAD ${String(pathname)}`);
  }
});

test("well-known OAuth/OIDC discovery probes return clean 404 without polluting not_found metrics or http_errors", async t => {
  const metrics = createRequestMetrics();
  const handler = createAdapterHandler({ requestMetrics: metrics });
  t.after(() => handler.cleanup?.());

  const probeUrls = [
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
    "/.well-known/openid-configuration",
    "/.well-known/oauth-protected-resource/mcp/ccui",
    "/.well-known/oauth-protected-resource/mcp/image",
    "/.well-known/oauth-authorization-server/mcp/ccui",
    "/.well-known/openid-configuration/mcp/ccui",
    "/.well-known/oauth-protected-resource/mcp/ccui?secret=probe-token",
  ];
  for (const url of probeUrls) {
    const getRes = await invoke(handler, { method: "GET", url });
    assert.equal(getRes.statusCode, 404, `GET ${url}`);
    assert.equal(getRes.headers["Content-Type"], "application/json");
    assert.equal(getRes.headers["Cache-Control"], "no-store");
    assert.deepEqual(JSON.parse(getRes.body), { error: "Not found" });

    const headRes = await invoke(handler, { method: "HEAD", url });
    assert.equal(headRes.statusCode, 404, `HEAD ${url}`);
    assert.equal(headRes.headers["Content-Type"], "application/json");
    assert.equal(headRes.headers["Cache-Control"], "no-store");
    assert.equal(headRes.body, "");
  }

  const afterProbes = JSON.parse((await invoke(handler, { url: ADAPTER_STATUS_PATH })).body);
  assert.equal(afterProbes.requests.total, 0);
  assert.equal(afterProbes.requests.errors, 0);
  assert.equal(afterProbes.requests.status_4xx, 0);
  assert.equal(afterProbes.requests.by_route.not_found.total, 0);
  assert.equal(afterProbes.requests.by_route.not_found.errors, 0);
  assert.equal(afterProbes.requests.by_route.not_found.status_4xx, 0);
  assert.equal(afterProbes.http_errors.total, 0);
  assert.equal(afterProbes.http_errors.by_category.route, 0);
  assert.equal(afterProbes.http_errors.recent.length, 0);
  assert.equal(afterProbes.http_errors.route_recent.length, 0);
  assert.equal(afterProbes.http_errors.actionable_recent.length, 0);
  assert.doesNotMatch(JSON.stringify(afterProbes), /probe-token|mcp\/ccui/);

  const nonDiscovery = [
    ["GET", "/missing"],
    ["GET", "/.well-known/security.txt"],
    ["GET", "/.well-known/oauth-protected-resource/%2e%2e/secret"],
    ["POST", "/.well-known/oauth-protected-resource/mcp/ccui"],
  ];
  for (const [method, url] of nonDiscovery) {
    const res = await invoke(handler, { method, url });
    assert.equal(res.statusCode, 404, `${method} ${url}`);
    assert.deepEqual(JSON.parse(res.body), { error: "Not found" });
  }

  const afterMisses = JSON.parse((await invoke(handler, { url: ADAPTER_STATUS_PATH })).body);
  assert.equal(afterMisses.requests.total, nonDiscovery.length);
  assert.equal(afterMisses.requests.by_route.not_found.total, nonDiscovery.length);
  assert.equal(afterMisses.requests.by_route.not_found.status_4xx, nonDiscovery.length);
  assert.equal(afterMisses.http_errors.total, nonDiscovery.length);
  assert.equal(afterMisses.http_errors.by_category.route, nonDiscovery.length);
  assert.equal(afterMisses.http_errors.route_recent.length, nonDiscovery.length);
  for (const entry of afterMisses.http_errors.route_recent) {
    assert.equal(entry.route, "not_found");
    assert.equal(entry.target, "unrecognized_path");
  }
  assert.doesNotMatch(JSON.stringify(afterMisses), /security\.txt|%2e%2e|secret|mcp\/ccui/);
});

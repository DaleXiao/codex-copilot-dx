import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeDecodedBodyLimitMib } from "../src/user-settings.mjs";

const transportUrl = new URL("../src/http-transport.mjs", import.meta.url).href;
const observabilityUrl = new URL("../src/observability.mjs", import.meta.url).href;
const probeScript = `
import { Readable } from "node:stream";
import { readJsonBody } from ${JSON.stringify(transportUrl)};
import { runtimeStatusPayload } from ${JSON.stringify(observabilityUrl)};
const request = Readable.from([]);
request.headers = { "content-length": String(129 * 1024 * 1024) };
let error;
try { await readJsonBody(request); } catch (value) { error = value; }
console.log(JSON.stringify({ limit: runtimeStatusPayload().limits.max_decoded_body_bytes, status: error?.statusCode, message: error?.message }));
`;

test("saved decoded-body limit applies only after startup and env retains precedence", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-decoded-startup-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "xdg") };
  const probe = (override) => {
    const childEnv = { ...process.env, ...env, CCDX_MAX_BODY_BYTES: String(256 * 1024 * 1024) };
    delete childEnv.CCDX_MAX_DECODED_BODY_BYTES;
    if (override) childEnv.CCDX_MAX_DECODED_BODY_BYTES = override;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      env: childEnv, encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim());
  };
  try {
    assert.deepEqual(probe(), {
      limit: 128 * 1024 * 1024, status: 413,
      message: "Decoded request body exceeds 134217728 bytes",
    });
    writeDecodedBodyLimitMib(256, { env, home });
    const saved = probe();
    assert.equal(saved.limit, 256 * 1024 * 1024);
    assert.equal(saved.status, 400);
    assert.match(saved.message, /request body/);
    assert.equal(probe("134217728").limit, 128 * 1024 * 1024);
    writeDecodedBodyLimitMib(null, { env, home });
    assert.equal(probe().limit, 128 * 1024 * 1024);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("uncompressed requests honor maxDecodedBodyBytes above 64 MiB while compressed and explicit raw caps remain enforced", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-decoded-identity-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "xdg") };
  const identityProbeScript = `
import { Readable } from "node:stream";
import { readJsonBody } from ${JSON.stringify(transportUrl)};
async function check(headers) {
  const request = Readable.from([]);
  request.headers = headers;
  try {
    await readJsonBody(request);
    return { status: 200, message: "" };
  } catch (error) {
    return { status: error?.statusCode, message: error?.message };
  }
}
console.log(JSON.stringify({
  uncompressed80: await check({ "content-length": String(80 * 1024 * 1024) }),
  uncompressed129: await check({ "content-length": String(129 * 1024 * 1024) }),
  uncompressed200: await check({ "content-length": String(200 * 1024 * 1024) }),
  gzip65: await check({ "content-length": String(65 * 1024 * 1024), "content-encoding": "gzip" }),
}));
`;
  const runProbe = (extraEnv = {}) => {
    const childEnv = { ...process.env, ...env, ...extraEnv };
    delete childEnv.CCDX_MAX_BODY_BYTES;
    delete childEnv.CCDX_MAX_DECODED_BODY_BYTES;
    if (extraEnv.CCDX_MAX_BODY_BYTES !== undefined) childEnv.CCDX_MAX_BODY_BYTES = extraEnv.CCDX_MAX_BODY_BYTES;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", identityProbeScript], {
      env: childEnv, encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim());
  };

  try {
    // Default 128 MiB decoded cap: 80 MiB uncompressed passes size check (400 on empty JSON),
    // 129 MiB uncompressed fails as Decoded request body, gzip 65 MiB still fails at 64 MiB raw cap.
    const defaults = runProbe();
    assert.equal(defaults.uncompressed80.status, 400);
    assert.match(defaults.uncompressed80.message, /request body/);
    assert.deepEqual(defaults.uncompressed129, {
      status: 413,
      message: "Decoded request body exceeds 134217728 bytes",
    });
    assert.deepEqual(defaults.gzip65, {
      status: 413,
      message: "Raw request body exceeds 67108864 bytes",
    });

    // Saved 256 MiB decoded cap: 200 MiB uncompressed passes size check without setting CCDX_MAX_BODY_BYTES.
    writeDecodedBodyLimitMib(256, { env, home });
    const raised = runProbe();
    assert.equal(raised.uncompressed200.status, 400);
    assert.match(raised.uncompressed200.message, /request body/);
    assert.deepEqual(raised.gzip65, {
      status: 413,
      message: "Raw request body exceeds 67108864 bytes",
    });

    // Explicit CCDX_MAX_BODY_BYTES still enforces the raw cap even on uncompressed requests.
    const explicitRaw = runProbe({ CCDX_MAX_BODY_BYTES: String(64 * 1024 * 1024) });
    assert.deepEqual(explicitRaw.uncompressed80, {
      status: 413,
      message: "Raw request body exceeds 67108864 bytes",
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

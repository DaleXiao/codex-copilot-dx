import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PRIVACY_COMPONENT_RELEASE } from "../src/privacy-model.mjs";

test("GitHub shipping is verified before an npm receipt exists, and the final receipt can be amended", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-public-receipt-"));t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const version = "1.3.10", targets = ["darwin-arm64", "win32-arm64", "win32-x64"];
  const names = [`codex-copilot-dx-${version}.tgz`, "ccdx-install.mjs", "install.sh", "install.ps1",
    ...targets.map(target => `codex-copilot-dx-${version}-${target}.tgz`), ...targets.map(target => `ccdx-privacy-guard-1-${target}${target.startsWith("win32") ? ".exe" : ""}`)];
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  fs.writeFileSync(path.join(directory, "package-manifest.json"), JSON.stringify({ version }));
  for (const name of names) fs.writeFileSync(path.join(directory, name), `synthetic bytes for ${name}`);
  fs.writeFileSync(path.join(directory, "SHA256SUMS"), names.map(name => `${sha(fs.readFileSync(path.join(directory, name)))}  ${name}\n`).join(""));
  for (const target of targets) {
    const name = `codex-copilot-dx-${version}-${target}.tgz`, bytes = fs.readFileSync(path.join(directory, name));
    fs.writeFileSync(path.join(directory, name + ".manifest.json"), JSON.stringify({ version, target, size: bytes.length,
      integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") }));
  }
  fs.writeFileSync(path.join(directory, "release-receipt.json"), '{"npm":{"latest":null}}');
  const preload = path.join(directory, "public.cjs"), calls = path.join(directory, "calls.json");
  fs.writeFileSync(preload, `const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto');
    const directory=process.env.ASSET_FIXTURE;
    cp.execFileSync=()=>JSON.stringify({isDraft:process.env.ASSET_DRAFT==='1',assets:fs.readdirSync(directory).filter(name=>name==='SHA256SUMS'||name==='release-receipt.json'||name.endsWith('.tgz')||name.startsWith('ccdx-privacy-guard-1-')||['ccdx-install.mjs','install.sh','install.ps1'].includes(name)).map(name=>{const bytes=fs.readFileSync(path.join(directory,name));return{name,size:bytes.length,digest:'sha256:'+crypto.createHash('sha256').update(bytes).digest('hex')};})});
    globalThis.fetch=async url=>{const parsed=new URL(url),name=parsed.pathname.split('/').pop(),file=path.join(directory,'calls.json'),calls=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):[];calls.push(name);fs.writeFileSync(file,JSON.stringify(calls));let bytes=fs.readFileSync(path.join(directory,name));
      if(name===process.env.CORRUPT_PUBLIC_ASSET)bytes=Buffer.from('wrong asset');
      if(name==='release-receipt.json'){const cached=path.join(directory,'cdn-receipt.bin');if(!fs.existsSync(cached))fs.writeFileSync(cached,bytes);const sha=crypto.createHash('sha256').update(bytes).digest('hex');if(parsed.searchParams.get('ccdx_sha256')!==sha)bytes=fs.readFileSync(cached);}
      return new Response(bytes);};require('node:module').syncBuiltinESMExports();`);
  const run = (mode, env = {}) => spawnSync(process.execPath, ["--require", preload, fileURLToPath(new URL("../scripts/verify-release-assets.mjs", import.meta.url)), directory, mode],
    { env: { ...process.env, ASSET_FIXTURE: directory, GITHUB_REPOSITORY: "fixture/repo", ...env }, encoding: "utf8" });
  fs.rmSync(path.join(directory, "release-receipt.json"));
  const shipping = run("shipping");assert.equal(shipping.status, 0, shipping.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(calls)), [...names, "SHA256SUMS"]);
  assert.equal(fs.existsSync(path.join(directory, "public-assets-receipt.json")), false);
  assert.notEqual(run("shipping", { ASSET_DRAFT: "1" }).status, 0);
  assert.notEqual(run("shipping", { CORRUPT_PUBLIC_ASSET: names[0] }).status, 0);
  fs.writeFileSync(path.join(directory, "release-receipt.json"), '{"npm":{"latest":null}}');
  fs.writeFileSync(calls, "[]");
  assert.equal(run("shipping").status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(calls)), [...names, "SHA256SUMS"]);
  fs.writeFileSync(calls, "[]");
  const first = run("public");assert.equal(first.status, 0, first.stderr);assert.equal(JSON.parse(fs.readFileSync(calls)).length, 12);
  const before = JSON.parse(fs.readFileSync(path.join(directory, "public-assets-receipt.json")));
  fs.writeFileSync(path.join(directory, "release-receipt.json"), '{"npm":{"latest":"1.3.10"}}');fs.writeFileSync(calls, "[]");
  const updated = run("receipt");assert.equal(updated.status, 0, updated.stderr);assert.deepEqual(JSON.parse(fs.readFileSync(calls)), ["release-receipt.json"]);
  const after = JSON.parse(fs.readFileSync(path.join(directory, "public-assets-receipt.json")));assert.equal(after.assets.length, 12);
  assert.deepEqual(after.assets.filter(row => row.name !== "release-receipt.json"), before.assets.filter(row => row.name !== "release-receipt.json"));
  assert.notEqual(after.assets.at(-1).sha256, before.assets.at(-1).sha256);
  fs.appendFileSync(path.join(directory, names[0]), "changed");fs.writeFileSync(calls, "[]");
  assert.notEqual(run("receipt").status, 0);assert.deepEqual(JSON.parse(fs.readFileSync(calls)), []);
});

test("release manifest couples privacy_component version, targets, and assets with SHA256SUMS verification", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-manifest-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const pack = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/release-artifacts.mjs", import.meta.url)), directory], { encoding: "utf8" });
  assert.equal(pack.status, 0, pack.stderr);

  const manifestPath = path.join(directory, "package-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const version = manifest.version;
  assert.ok(manifest.privacy_component, "package-manifest.json must declare privacy_component metadata");
  assert.equal(version, JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  assert.equal(manifest.privacy_component.release, "1.7.3");
  assert.equal(manifest.privacy_component.release, PRIVACY_COMPONENT_RELEASE);
  assert.equal(manifest.privacy_component.abi, 1);
  assert.deepEqual([...manifest.privacy_component.targets].sort(), ["darwin-arm64", "win32-arm64", "win32-x64"]);
  assert.deepEqual(manifest.privacy_component.assets, [
    "ccdx-privacy-guard-1-darwin-arm64",
    "ccdx-privacy-guard-1-win32-arm64.exe",
    "ccdx-privacy-guard-1-win32-x64.exe",
  ]);
  assert.equal(manifest.privacy_component.legacy_intel_mac_release, "1.3.13");

  // Materialize synthetic platform runtimes + privacy components to test verify-release-assets.mjs end-to-end.
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const targets = manifest.privacy_component.targets;
  const names = [
    `codex-copilot-dx-${version}.tgz`,
    "ccdx-install.mjs",
    "install.sh",
    "install.ps1",
    ...targets.map(target => `codex-copilot-dx-${version}-${target}.tgz`),
    ...manifest.privacy_component.assets,
  ];
  for (const name of names) {
    const file = path.join(directory, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, `synthetic bytes for ${name}`);
  }
  fs.writeFileSync(path.join(directory, "SHA256SUMS"), names.map(name => `${sha(fs.readFileSync(path.join(directory, name)))}  ${name}\n`).join(""));
  for (const target of targets) {
    const name = `codex-copilot-dx-${version}-${target}.tgz`, bytes = fs.readFileSync(path.join(directory, name));
    fs.writeFileSync(path.join(directory, name + ".manifest.json"), JSON.stringify({
      version, target, size: bytes.length,
      integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
    }));
  }
  const preload = path.join(directory, "verify.cjs");
  fs.writeFileSync(preload, `const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto');
    const directory=process.env.ASSET_FIXTURE;
    cp.execFileSync=()=>JSON.stringify({isDraft:false,assets:fs.readdirSync(directory).filter(name=>name==='SHA256SUMS'||name.endsWith('.tgz')||name.startsWith('ccdx-privacy-guard-1-')||['ccdx-install.mjs','install.sh','install.ps1'].includes(name)).map(name=>{const bytes=fs.readFileSync(path.join(directory,name));return{name,size:bytes.length,digest:'sha256:'+crypto.createHash('sha256').update(bytes).digest('hex')};})});
    globalThis.fetch=async url=>{const name=new URL(url).pathname.split('/').pop();return new Response(fs.readFileSync(path.join(directory,name)));};
    require('node:module').syncBuiltinESMExports();`);
  const runVerify = () => spawnSync(process.execPath, ["--require", preload, fileURLToPath(new URL("../scripts/verify-release-assets.mjs", import.meta.url)), directory, "shipping"],
    { env: { ...process.env, ASSET_FIXTURE: directory, GITHUB_REPOSITORY: "fixture/repo" }, encoding: "utf8" });

  assert.equal(runVerify().status, 0, runVerify().stderr);

  // Future privacy_component.release > version must fail verification.
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, privacy_component: { ...manifest.privacy_component, release: "9.9.9" } }));
  assert.notEqual(runVerify().status, 0);

  // Missing target in privacy_component must fail verification.
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, privacy_component: { ...manifest.privacy_component, targets: ["darwin-arm64"] } }));
  assert.notEqual(runVerify().status, 0);

  // Missing privacy_component on >= 1.7.0 release must fail verification.
  const withoutPrivacy = { ...manifest };
  delete withoutPrivacy.privacy_component;
  fs.writeFileSync(manifestPath, JSON.stringify(withoutPrivacy));
  assert.notEqual(runVerify().status, 0);
});

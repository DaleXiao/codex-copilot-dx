import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { createServiceControl } from "../src/service-control.mjs";

const options = new Map();for (let i = 2; i < process.argv.length; i += 2) options.set(process.argv[i], process.argv[i + 1]);
const module = await import(pathToFileURL(options.get("--playwright")).href), { chromium, webkit } = module.default || module;
globalThis.fetch = async () => { throw Error("Live provider requests are forbidden"); };
const report = [];
for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]].filter(([name]) => !options.get("--engines") || options.get("--engines").split(",").includes(name))) {
  for (const [palette, language, mode, width] of [["green", "en", "light", 1280], ["mono", "zh", "dark", 420]]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-browser-"));let stage = "not_downloaded", downloads = 0, calls = 0, invalid = false;
    const model = { snapshot: () => ({ state: stage, download_bytes: 38958270, downloaded_bytes: stage === "ready" ? 38958270 : 0, backend: "CPU" }),
      installed: async () => stage !== "not_downloaded", download: async () => { downloads++;stage = "installed"; }, load: async () => { stage = "ready"; },
      find: async texts => { calls++;if (invalid) throw Object.assign(Error("synthetic invalid result"), { code: "ccdx_privacy_engine_invalid" });return texts.map(() => []); }, stop: () => { stage = "installed"; }, remove: async () => { stage = "not_downloaded"; }, close() {}, busy: () => false };
    const privacy = createLocalPrivacy({ home, env: {}, model }), runtime = { privacy, snapshot: () => null };
    const serviceControl = createServiceControl({ home, env: {}, providerRuntime: runtime });
    const handler = createAdapterHandler({ privacy, env: {}, dashboardOptions: { home, env: {}, serviceControl, authStatusFn: () => ({ profiles: {} }) } });
    const server = http.createServer(handler);await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const browser = await engine.launch({ headless: true, ...(options.get("--channel") ? { channel: options.get("--channel") } : {}) });
    const page = await browser.newPage({ viewport: { width, height: 900 } });page.setDefaultTimeout(12000);
    const timer = setTimeout(() => { console.error("Privacy browser watchdog");process.exit(2); }, 120000);
    const errors = [];page.on("pageerror", error => errors.push(error.message));
    try {
      await page.addInitScript(({ palette, language, mode }) => { localStorage.setItem("ccdx.dashboard.palette", palette);localStorage.setItem("ccdx.dashboard.theme", mode);localStorage.setItem("ccdx.dashboard.language", language); }, { palette, language, mode });
      await page.goto(`http://127.0.0.1:${server.address().port}/#system`);
      await page.waitForFunction(() => !document.getElementById("privacy-enabled").disabled);
      assert.equal(await page.locator("#privacy-enabled").isChecked(), false);assert.equal(downloads, 0);assert.equal(calls, 0);
      assert.equal(await page.locator("#privacy-status").isVisible(), false, "normal off is already expressed by the switch");
      assert.equal(await page.locator("#privacy-cache-size").isVisible(), false, "cache size stays hidden when not downloaded and empty");
      assert.equal(await page.locator("#privacy-clear-cache").isVisible(), false, "clear cache button stays hidden when not downloaded and empty");
      await page.locator("#privacy-enabled").click();assert.equal(await page.locator("#privacy-dialog").isVisible(), true);assert.equal(downloads, 0);
      const dialogStrict = page.locator("#privacy-dialog-mode-strict"), dialogBalanced = page.locator("#privacy-dialog-mode-balanced");
      assert.equal(await dialogStrict.isChecked(), true);
      await dialogStrict.focus();
      await dialogStrict.press("ArrowLeft");
      assert.equal(await dialogBalanced.isChecked(), true);
      await dialogBalanced.press("ArrowRight");
      assert.equal(await dialogStrict.isChecked(), true);
      assert.equal(downloads, 0);
      await page.locator("#privacy-dialog-cancel").click();assert.equal(downloads, 0);
      await page.locator("#privacy-enabled").click();await page.locator("#privacy-dialog-confirm").click();
      await page.waitForFunction(() => document.getElementById("privacy-enabled").checked);assert.equal(downloads, 1);
      await page.waitForFunction(() => /keys and passwords|密钥与密码/i.test(document.getElementById("privacy-status").textContent));
      assert.equal(await page.locator("#privacy-status").isVisible(), true, "protection scope remains visible");
      assert.equal(await page.locator("[data-i18n=privacy_scope]").isVisible(), true);
      assert.equal(await page.locator("[data-i18n=privacy_personal_hint]").isVisible(), true);
      const strict = page.locator("#privacy-mode-strict"), balanced = page.locator("#privacy-mode-balanced");
      assert.equal(await strict.isChecked(), true);
      const strictBox = await strict.boundingBox(), balancedBox = await balanced.boundingBox();
      assert.ok(strictBox && balancedBox && strictBox.x > balancedBox.x && Math.abs(strictBox.y - balancedBox.y) < 1,
        "the settings segments are side by side at the current viewport");
      await strict.focus();
      await strict.press("ArrowLeft");
      assert.equal(await page.locator("#privacy-mode-confirm").isVisible(), true);
      assert.equal(await strict.isChecked(), true);
      assert.equal(privacy.snapshot().mode, "strict");
      await page.locator("#privacy-mode-confirm-cancel").click();
      assert.equal(await strict.isChecked(), true);
      assert.equal(await page.locator("#privacy-mode-confirm").isVisible(), false);
      await strict.press("ArrowLeft");
      await page.locator("#privacy-mode-confirm-apply").click();
      await page.waitForFunction(() => document.getElementById("privacy-mode-balanced").checked);
      assert.equal(privacy.snapshot().mode, "balanced");
      await balanced.focus();
      await balanced.press("ArrowRight");
      await page.waitForFunction(() => document.getElementById("privacy-mode-strict").checked && !document.getElementById("privacy-mode-strict").disabled);
      assert.equal(privacy.snapshot().mode, "strict");
      await page.locator(".privacy-preview summary").click();await page.locator("#privacy-text").fill("api_key=local-only-demo");await page.locator("#privacy-preview").click();
      await page.waitForFunction(() => !document.getElementById("privacy-result").hidden);
      assert.match(await page.locator("#privacy-result").textContent(), /\{\{CCDX_/);assert.doesNotMatch(await page.locator("#privacy-result").textContent(), /local-only-demo/);
      await page.waitForFunction(() => {
        const size = document.getElementById("privacy-cache-size");
        const button = document.getElementById("privacy-clear-cache");
        return size && !size.hidden && !/\b0 B\b/.test(size.textContent) && button && !button.hidden && !button.disabled;
      });
      assert.match(await page.locator("#privacy-cache-size").textContent(), /Cache:|缓存：/);
      await page.locator("#privacy-clear-cache").click();
      await page.waitForFunction(() => {
        const size = document.getElementById("privacy-cache-size");
        const button = document.getElementById("privacy-clear-cache");
        return size && /\b0 B\b/.test(size.textContent) && button && button.disabled;
      });
      assert.equal(await page.locator("#privacy-enabled").isChecked(), true, "clear cache must keep local masking enabled");
      assert.equal(await page.locator("#privacy-remove").isVisible(), true, "clear cache must not remove the model");
      invalid = true;await assert.rejects(privacy.prepare({ input: "synthetic check recovery" }, { protocol: "responses" }), { code: "ccdx_privacy_engine_invalid" });
      await page.waitForFunction(() => /invalid|无效/.test(document.getElementById("privacy-error").textContent));
      invalid = false;await privacy.prepare({ input: "synthetic check recovery" }, { protocol: "responses" });
      await page.waitForFunction(() => document.getElementById("privacy-error").textContent === "");
      let stale = true, reads = 0;
      page.on("request", request => { if (request.method() === "GET" && request.url().endsWith("/_ccdx/ui/privacy")) reads++; });
      await page.route("**/_ccdx/ui/privacy", async route => {
        if (stale && route.request().method() === "POST" && route.request().postDataJSON().action === "personal") {
          stale = false;await privacy.action({ action: "personal", personal: true, revision: privacy.snapshot().revision });
        }
        await route.continue();
      });
      await page.locator("#privacy-personal").click();
      await page.waitForFunction(() => document.getElementById("privacy-personal").checked && !document.getElementById("privacy-personal").disabled);
      await page.waitForTimeout(100);assert.ok(reads > 0, "a stale action must reload authoritative state after pending ends");await page.unroute("**/_ccdx/ui/privacy");
      await page.locator("#privacy-images").click();
      await page.waitForFunction(() => document.getElementById("privacy-images").checked && !document.getElementById("privacy-ocr-controls").hidden);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "OCR controls must not overflow at narrow viewports");
      await page.locator("#privacy-images").click();
      await page.waitForFunction(() => !document.getElementById("privacy-images").checked && document.getElementById("privacy-ocr-controls").hidden);
      await page.locator("#terminal-color-theme").selectOption("orange");
      await page.waitForTimeout(700);assert.equal(await page.locator("#preferences-error").textContent(), "");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);assert.deepEqual(errors, []);
      await page.locator("#privacy-enabled").click();await page.waitForFunction(() => !document.getElementById("privacy-enabled").checked && !document.getElementById("privacy-enabled").disabled);
      await page.locator("#privacy-remove").click();await page.waitForFunction(() => document.getElementById("privacy-remove").hidden && document.getElementById("privacy-cache-size").hidden && document.getElementById("privacy-clear-cache").hidden);
      report.push({ engine: name, palette, language, mode, width, downloads, local_checks: calls, status: "passed" });console.log(JSON.stringify(report.at(-1)));
    } finally { clearTimeout(timer);await browser.close();handler.cleanup();privacy.close();await new Promise(resolve => server.close(resolve));fs.rmSync(home, { recursive: true, force: true }); }
  }
}
console.log(JSON.stringify({ cases: report.length, provider_calls: 0 }));

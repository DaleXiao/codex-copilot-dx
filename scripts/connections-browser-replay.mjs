import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { publicCopilotModelCatalog } from "../src/live-models.mjs";
import { createProviderRuntime } from "../src/provider-runtime.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createServiceControl } from "../src/service-control.mjs";
import { accessSettingsPath } from "../src/access-settings.mjs";
import { m365Paths } from "../src/m365-settings.mjs";
import { createApplicationControl } from "../src/application-control.mjs";

const options = new Map();for (let i = 2; i < process.argv.length; i += 2) options.set(process.argv[i], process.argv[i + 1]);
const module = await import(options.get("--playwright")), { chromium, webkit } = module.default || module;
process.env.CCDX_DISABLE_USAGE = "1";globalThis.fetch = async () => { throw new Error("Live provider calls are forbidden"); };
const report = [];let discoveries = 0;
for (const [engine, type] of [["chromium", chromium], ["webkit", webkit]].filter(([name]) => !options.get("--engines") || options.get("--engines").split(",").includes(name))) {
  const browser = await type.launch({ headless: true, ...(options.get("--executable") ? { executablePath: options.get("--executable") } : {}) });
  try {
    for (const palette of (options.get("--palettes") || "green,klein,pink,mono").split(",")) for (const mode of (options.get("--modes") || "light,dark").split(",")) {
      const width = mode === "light" ? 360 : 1280, language = palette === "klein" ? "en" : "zh";
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-connections-browser-")), env = {}, values = new Map();
      fs.mkdirSync(path.join(root, ".codex"));fs.writeFileSync(path.join(root, ".codex/config.toml"), '[features]\nmemories=true\n[memories]\nextract_model="response-replay"\n');
      let runtime, handler, serviceControl, pausedSettings = null, pausedConnectionWrite = null, timeOffset = 0, failDiscovery = palette === "pink" && mode === "light";const githubRegistry = { models: { data: [] } };
      const server = http.createServer(async (req, res) => {
        const paused = pausedSettings;if (paused && req.method === "GET" && req.url === "/_ccdx/ui/settings") { paused.seen();await paused.wait; }
        const writing = pausedConnectionWrite;if (writing && req.method === "POST" && req.url === "/_ccdx/ui/connections") { writing.seen();await writing.wait; }
        return handler(req, res);
      });
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      const context = await browser.newContext({ viewport: { width, height: 1000 } });
      // Binding edits are explicit; periodic refresh behavior has its own replay.
      await context.addInitScript(({ palette, mode, language }) => { localStorage.setItem("ccdx.dashboard.palette", palette);localStorage.setItem("ccdx.dashboard.theme", mode);localStorage.setItem("ccdx.dashboard.language", language);localStorage.setItem("ccdx.dashboard.autoRefresh", "off"); }, { palette, mode, language });
      const page = await context.newPage(), errors = [];page.on("pageerror", error => errors.push(error.message));page.on("response", response => { if (/\.(?:js|css)$/.test(new URL(response.url()).pathname) && response.status() >= 400) errors.push(`Asset ${response.status()}: ${response.url()}`); });page.setDefaultTimeout(10000);
      const sampleName = 'API <img src=x onerror="alert(1)">';
      console.log("Connections case:", JSON.stringify({ engine, palette, mode, language, width }));
      const watchdog = setTimeout(() => { console.error("Connection browser case exceeded 120 seconds");process.exit(124); }, 120000);watchdog.unref();
      try {
        runtime = createProviderRuntime({ home: root, env, now: () => Date.now() + timeOffset, corePort: server.address().port, githubClient: { runtimeStatus: () => ({ token_cached: false }) }, githubRegistry,
          inspectAppContract: async () => ({ status: "verified", app_version: "5.0.0", fingerprint: "browser-contract", fields: { models: true, context: true, output: false, discovery: true }, profiles: [{ model: "claude-opus-4-7", efforts: ["low", "medium", "high", "xhigh", "max"] }] }),
          secretStore: { get: async id => values.get(id), set: async (id, key) => { values.set(id, key); }, remove: async id => { values.delete(id); }, close() {} },
          inspectDesktop: async () => false, configureClaude: input => ({ [input.client === "claude_app" ? "app" : "code"]: "configured",
            ...(input.client === "claude_app" ? { app_credential: "encrypted_unverified" } : {}) }), restoreClaude: () => ({ preserved: 0 }),
          createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, fetch: async (_url, init) => {
            assert.equal(init.method, "GET");discoveries++;if (failDiscovery) return Response.json({ error: "synthetic unavailable" }, { status: 503 });return Response.json({ data: ["claude-replay", "response-replay", ...Array.from({ length: 6 }, (_, i) => "unselected-" + i)].map(id => ({ id, publisher: "Example Maker", vendor: "example", owned_by: "gateway", ...(id === "claude-replay" ? { type: "model", max_input_tokens: 128000, max_tokens: 16000, capabilities: { thinking: { supported: true }, effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true } } } } : {}) })) });
          } }) }) });
        await runtime.refreshClientCapabilities();
        const appStates = { codex: "running", claude_app: "stopped", antigravity: "running" }, appRevisions = { codex: "first", claude_app: "first", antigravity: "first" }, appCalls = [];
        const appStarts = { codex: "2026-01-01T00:00:00.000Z", claude_app: "2026-01-01T00:00:00.000Z", antigravity: "2026-01-01T00:00:00.000Z" }, appGenerations = { codex: 0, claude_app: 0, antigravity: 0 };
        const appPaths = { codex: "/Applications/Codex.app", claude_app: "/Applications/Claude.app", antigravity: "/Applications/Gemini.app" };
        serviceControl = createServiceControl({ home: root, env, providerRuntime: runtime,
          applicationControlFactory: values => createApplicationControl({ ...values, platform: "darwin",
            inspect: async () => ({ apps: Object.fromEntries(Object.keys(appStates).map((id, index) => [id, { status: appStates[id], app: appPaths[id], target: appPaths[id], pid: 100 + index + 10 * appGenerations[id], started: appStarts[id] }])), processes: [] }),
            configuration: id => ({ state: "configured", revision: appRevisions[id] }), connections: async () => [],
            inspectGemini:async({app})=>({status:appStates.antigravity,app,pids:[]}),
            control: async (app, action) => { const id = Object.keys(appPaths).find(id => appPaths[id] === app.app);appCalls.push([id, action]);if (action === "quit") appStates[id] = "stopped";return "sent"; },
            exec: async (command, args) => { const id = Object.keys(appPaths).find(id => args.includes(appPaths[id]));appCalls.push([id, "open"]);if(id){appStates[id]="running";appGenerations[id]++;appStarts[id]=new Date().toISOString()}return {stdout:""}; },
            openCodexApp: async () => { appCalls.push(["codex", "open"]);appStates.codex = "running";return { status: "opened" }; }, wait: async () => {},
          }) });
        let billingReads = 0;
        handler = createAdapterHandler({ env, antigravityOptions:{inspect:async()=>({status:"stopped",version:"synthetic",pids:[],app:"/Applications/Gemini.app"})}, providerRuntime: runtime, dashboardOptions: { home: root, env, serviceControl,
          authStatusFn: () => ({ profiles: { codex: { configured: false, valid: false } } }),
          copilotBillingFn: async () => {
            billingReads++;
            return { status: "available", used: 386, allowance: billingReads === 1 ? 1000 : null,
              percent_used: billingReads === 1 ? 38.6 : null, reset_at: "2027-01-01T00:00:00.000Z" };
          },
          liveModelsFn: async () => ({ models: publicCopilotModelCatalog(githubRegistry.models), advertised: githubRegistry.models.data.length, upstreamHost: "synthetic" }),
          updateStatusFn: async () => ({ source: "release_status", status: "unavailable", current: { version: "synthetic" } }) } });
        await page.goto(base + "/#models");await page.locator("#connection-source-list .connection-row").waitFor();assert.equal(await page.locator("html").getAttribute("data-palette"), palette);
        assert.equal(await page.locator("#model-provider-github svg.source-icon").count(), 1);
        assert.equal(billingReads, 0, "Opening model sources does not query Copilot billing");
        await page.locator("#model-provider-github").click();
        assert.equal(await page.locator("#source-models-tab").innerText(), language === "zh" ? "模型目录" : "Model catalog");
        await page.locator("#source-models-tab").focus();
        await page.keyboard.press("ArrowRight");
        await page.locator("#copilot-billing-meter").waitFor({ state: "visible" });
        assert.equal(await page.locator("#source-billing-tab").innerText(), language === "zh" ? "账单" : "Billing");
        assert.equal(await page.locator("#copilot-billing-meter").evaluate(node => node.value), 38.6);
        assert.match(await page.locator("#copilot-billing-used").innerText(), /386/);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Billing fits on the page");
        await page.locator("#refresh-copilot-billing").click();
        await page.locator("#copilot-billing-used").waitFor({ state: "visible" });
        assert.equal(await page.locator("#copilot-billing-meter").isVisible(), false, "Usage without a known allowance has no progress bar");
        await page.locator("#model-provider-m365").click();
        assert.equal(await page.locator("#source-billing-tab").isVisible(), false);
        await page.locator("#source-models-tab").focus();
        await page.keyboard.press("ArrowRight");
        assert.equal(await page.locator("#source-connection-tab").getAttribute("aria-selected"), "true");
        await page.locator("#model-provider-github").click();
        await page.locator("#source-access-tab").click();
        const githubClaudeAccess = page.locator('#source-allowed-apps input[value="claude_app"]');
        await githubClaudeAccess.waitFor();
        assert.equal(await githubClaudeAccess.isChecked(), false);
        assert.equal(await page.locator('#source-allowed-apps input[value="claude_code"]').count(), 0);
        await githubClaudeAccess.check();
        await page.locator("#source-access-save").click();
        await page.waitForFunction(() => document.getElementById("source-access-save").disabled && !document.getElementById("source-access-save").hasAttribute("aria-busy"));
        assert.equal(runtime.connections().clients.find(client => client.id === "claude_app").allowed.includes("github"), true);
        await githubClaudeAccess.uncheck();
        await page.locator("#source-access-save").click();
        await page.waitForFunction(() => document.getElementById("source-access-save").disabled && !document.getElementById("source-access-save").hasAttribute("aria-busy"));
        assert.equal(runtime.connections().clients.find(client => client.id === "claude_app").allowed.includes("github"), false);
        const beforeImport = JSON.stringify(runtime.connections());
        await page.locator("#connection-import-file").setInputFiles({ name: "provider.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ name: "Imported relay", settingsConfig: { env: { ANTHROPIC_BASE_URL: "https://relay.example.test", ANTHROPIC_AUTH_TOKEN: "fixture-private-key" } } })) });
        await page.locator("#connection-import-preview").waitFor({ state: "visible" });
        assert.equal(JSON.stringify(runtime.connections()), beforeImport, "Import preview writes nothing");
        assert.doesNotMatch(await page.locator("#connection-import-preview").innerText(), /fixture-private-key/);
        if (options.get("--output")) { fs.mkdirSync(options.get("--output"), { recursive: true });await page.locator("#connection-import-preview").screenshot({ path: path.join(options.get("--output"), `${engine}-${palette}-${mode}-import-preview.png`) }); }
        await page.locator('#connection-import-preview [data-i18n="import_review"]').click();
        assert.equal(await page.locator("#connection-base").inputValue(), "https://relay.example.test");
        assert.equal(await page.locator('[name="messages_url"]').inputValue(), "https://relay.example.test/v1/messages");
        assert.equal(await page.locator("#connection-key").inputValue(), "");
        await page.locator("#connection-cancel").click();
        await page.locator("#connection-add").focus();await page.keyboard.press("Enter");assert.equal(await page.locator("#connection-name").evaluate(node => node === document.activeElement), true, "Add API focuses its first field");
        await page.locator("#connection-name").fill(sampleName);await page.locator("#connection-base").fill("https://api.example.test/v1");await page.locator("#connection-base").blur();
        await page.locator("#connection-key").fill("synthetic-key-no-network");
        const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "No horizontal page overflow");
        await fits();await page.locator('#connection-api-form button[type="submit"]').click();
        await page.waitForFunction(() => !document.getElementById("connection-discover").disabled && !document.getElementById("connection-discover").hasAttribute("aria-busy"));
        assert.equal(await page.locator("#connection-editor").isVisible(), true, "First save stays in model setup");
        assert.equal(await page.locator("#connection-name").inputValue(), sampleName);
        assert.equal(await page.locator("#connection-key").inputValue(), "");
        if (failDiscovery) {
          assert.match(await page.locator("#connection-note").innerText(), /503/);
          failDiscovery = false;timeOffset = 61000;await page.locator("#connection-discover").click();
        }
        await page.waitForFunction(() => document.getElementById("connection-models").children.length === 8 && !document.getElementById("connection-discover").hasAttribute("aria-busy"));
        assert.equal(await page.locator('#connection-api-form input[name="protocol"]:checked').count(), 2);
        await page.locator("#connection-cancel").click();await page.locator("#connection-editor").waitFor({ state: "hidden" });
        const id = runtime.connections().providers.find(p => !p.builtin).id;
        await page.locator(`#model-provider-${id}`).click();
        await page.locator("#source-access-tab").click();
        await page.locator("#source-app-access").waitFor({state:"visible"});
        for (const app of ["codex", "claude_app", "claude_code"]) await page.locator(`#source-allowed-apps input[value="${app}"]`).check();
        assert(runtime.connections().clients.every(c=>!c.allowed.includes(id)),"API authorization stays a draft until saved");
        await page.locator("#source-access-save").click();await page.waitForFunction(()=>document.getElementById("source-access-save").disabled&&!document.getElementById("source-access-save").hasAttribute("aria-busy"));
        const codexBeforeGrant = fs.readFileSync(path.join(root, ".codex/config.toml"), "utf8");
        await page.locator("#model-provider-m365").click();await page.locator("#source-app-access").waitFor({ state: "visible" });
        assert.equal(await page.locator("#source-allowed-apps input:checked").count(), 0);
        await page.locator('#source-allowed-apps input[value="claude_app"]').check();
        await page.locator('#source-allowed-apps input[value="claude_code"]').check();
        await page.route("**/_ccdx/ui/connections", async route => {
          if (route.request().method() === "POST" && JSON.parse(route.request().postData()).operation === "source_access") return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "ccdx_connections_conflict" }) });
          return route.continue();
        });
        await page.locator("#source-access-save").click();await page.waitForFunction(() => !document.getElementById("source-access-save").disabled&&!document.getElementById("source-access-save").hasAttribute("aria-busy"));
        assert.equal(await page.locator("#source-allowed-apps input:checked").count(), 2, "Failed saves keep the app choices");
        await page.unroute("**/_ccdx/ui/connections");await page.locator("#source-access-save").click();
        await page.waitForFunction(() => document.getElementById("source-access-save").disabled && !document.getElementById("source-access-save").hasAttribute("aria-busy"));
        assert.deepEqual(runtime.connections().clients.filter(c => c.allowed.includes("m365")).map(c => c.id).sort(), ["claude_app", "claude_code"]);
        if (options.get("--output")) { fs.mkdirSync(options.get("--output"), { recursive: true });await page.locator("#source-app-access").screenshot({ path: path.join(options.get("--output"), `${engine}-${palette}-${mode}-source-access.png`) }); }
        for (const app of ["claude_app", "claude_code"]) await page.locator(`#source-allowed-apps input[value="${app}"]`).uncheck();
        await page.locator("#source-access-save").click();await page.waitForFunction(() => document.getElementById("source-access-save").disabled && !document.getElementById("source-access-save").hasAttribute("aria-busy"));
        assert(runtime.connections().clients.every(c => !c.allowed.includes("m365")));
        assert.equal(fs.readFileSync(path.join(root, ".codex/config.toml"), "utf8"), codexBeforeGrant);
        await page.locator(`#model-provider-${id}`).click();
        assert.equal(runtime.connections().providers.find(p => p.id === id).models.length, 0);
        await page.locator('[data-route="claude"]').click();await page.locator("#connection-bindings").waitFor();
        assert.match(await page.locator("#connection-bindings").innerText(), /暂无|No models/);
        await page.locator('[data-route="models"]').click();
        await page.locator("#source-connection-tab").click();
        await page.locator('#source-api-connection [data-i18n="api_manage"]').click();
        await page.locator("#connection-discover").click();
        await page.waitForFunction(() => document.querySelectorAll("#connection-models > tr:not(.connection-detail-row)").length === 8);
        assert.equal(await page.locator("#connection-manual-model").getAttribute("open"), null, "Manual IDs remain an optional collapsed entry");
        const unconfigured = page.locator("#connection-models > tr:not(.connection-detail-row)").filter({ hasText: "unselected-0" });
        await unconfigured.locator('input[name="selected-model"]').check();await page.locator('#connection-api-form button[type="submit"]').click();
        assert.equal(runtime.connections().providers.find(p => p.id === id).models.length, 0, "A selected model without APIs cannot overwrite saved data");
        assert.match(await page.locator("#connection-note").innerText(), /unselected-0/);await unconfigured.locator('input[name="selected-model"]').uncheck();
        await page.locator("#connection-models > tr:not(.connection-detail-row)").filter({ hasText: "claude-replay" }).locator('input[name="selected-model"]').check();
        for (const [model, protocol] of [["claude-replay", "messages"], ["claude-replay", "responses"], ["response-replay", "responses"]]) {
          await page.locator("#connection-models > tr:not(.connection-detail-row)").filter({ hasText: model }).locator(`input[value="${protocol}"]`).check();
        }
        assert.equal(await page.locator('#connection-models input[name="selected-model"]:checked').count(), 2, "Checking an API selects its model");
        assert.equal(await page.locator("#connection-model-id").inputValue(), "", "Catalog selection does not require typing an ID");
        const modelRow = page.locator("#connection-models > tr:not(.connection-detail-row)").filter({ hasText: "claude-replay" });
        const protocolLines = await modelRow.locator(".connection-model-protocols").evaluate(group =>
          new Set([...group.children].map(label => Math.round(label.getBoundingClientRect().top))).size);
        assert.equal(protocolLines, width > 745 ? 1 : 2, "Interfaces share a row when the model editor has room");
        assert.equal(await page.locator(".connection-model-table-wrap").evaluate(node => node.scrollWidth <= node.clientWidth + 1), true,
          "The model catalog fits without horizontal scrolling");
        await modelRow.locator("button").first().scrollIntoViewIfNeeded();
        const modelColumnsBefore = await modelRow.locator("td").evaluateAll(cells => cells.map(cell => ({ x: cell.getBoundingClientRect().x, width: cell.getBoundingClientRect().width })));
        const beforeDetails = await page.evaluate(() => ({ x: scrollX, table: document.getElementById("connection-models").closest(".table-wrap").scrollLeft }));
        await modelRow.locator("button").first().click();
        assert.equal(await modelRow.locator("xpath=following-sibling::tr[1]").getAttribute("class"), "connection-detail-row");
        assert.equal(await page.locator("#connection-model-detail").evaluate(el => el.closest("td").colSpan), 6);
        assert.deepEqual(await page.evaluate(() => ({ x: scrollX, table: document.getElementById("connection-models").closest(".table-wrap").scrollLeft })), beforeDetails, "Opening details must not move either horizontal scroll position");
        assert.equal(await modelRow.locator("button").first().getAttribute("aria-expanded"), "true");
        assert.deepEqual(await modelRow.locator("td").evaluateAll(cells => cells.map(cell => ({ x: cell.getBoundingClientRect().x, width: cell.getBoundingClientRect().width }))), modelColumnsBefore, "Capability expansion must not redistribute model columns");
        assert.match(await page.locator('#connection-model-detail > table').innerText(), /128K/);
        assert.match(await page.locator('#connection-model-detail .model-identity').innerText(), /Example Maker/);
        await page.locator('#connection-model-detail > select').selectOption("responses");
        assert.doesNotMatch(await page.locator('#connection-model-detail > table').innerText(), /128K|low \/ medium/);
        await page.locator('#connection-model-detail > select').selectOption("messages");
        if (options.get("--output")) await page.locator('#connection-model-detail').screenshot({ path: path.join(options.get("--output"), `${engine}-${palette}-${mode}-capabilities.png`) });
        assert.equal(await page.locator('#connection-model-detail > details').getAttribute('open'), null);
        await page.locator('#connection-model-detail > details > summary').click();await page.locator('#connection-model-detail select[data-capability="tools"]').selectOption("false");
        await page.locator('#connection-model-detail > details > button').click();

        const manualModel = "manual-" + "long-catalog-identifier-".repeat(4) + "fixture";
        await page.locator("#connection-manual-model > summary").click();
        await page.locator("#connection-model-id").fill(manualModel);
        await page.locator("#connection-model-add").click();
        const manualRow = page.locator("#connection-models > tr").filter({ hasText: manualModel });
        await manualRow.waitFor({ state: "visible" });
        assert.equal(await page.locator(".connection-model-table-wrap").evaluate(node => node.scrollWidth <= node.clientWidth + 1), true,
          "A long manually entered model ID fits the catalog");
        await manualRow.locator("button").last().click();
        assert.equal(await manualRow.count(), 0);

        assert.equal(await page.locator('#connection-models tr').first().locator('input[value="chat"]').isDisabled(), true);
        if (options.get("--output")) { fs.mkdirSync(options.get("--output"), { recursive: true });await page.locator("#connection-editor").screenshot({ path: path.join(options.get("--output"), `${engine}-${palette}-${mode}-model-selection.png`) }); }
        await page.locator('#connection-api-form button[type="submit"]').click();
        try { await page.locator("#connection-editor").waitFor({ state: "hidden" }); }
        catch (error) { console.error("Model save message:", await page.locator("#connection-note").innerText());throw error; }
        assert.deepEqual(runtime.connections().providers.find(p => p.id === id).models.map(m => m.id), ["claude-replay", "response-replay"]);

        assert.equal(fs.readFileSync(accessSettingsPath({ home: root, env }), "utf8").includes("synthetic-key-no-network"), false);
        assert.equal(await page.locator("#connection-key").inputValue(), "");assert.equal(await page.locator("#connection-source-list img").count(), 0);
        for (const [route, model, idClient] of [["claude", "claude-replay", "claude_app"], ["codex", "response-replay", "codex"]]) {
          await page.locator(`[data-route="${route}"]`).click();
          await page.locator("#connection-bindings tr").filter({ hasText: model }).locator('input[name="binding-model"]').check();
          assert.equal(await page.locator('#connection-bindings input[name="binding-model"]:checked').evaluate(node => node === document.activeElement), true, "Model selection retains keyboard focus");
          const savedBinding = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/connections") && response.request().method() === "POST");
          await page.locator('#connection-client-form button[type="submit"]').click();assert.equal((await savedBinding).status(), 200);
          assert.equal(runtime.connections().clients.find(c => c.id === idClient).deployments[0].model, model);
          const beforePreview = fs.readFileSync(accessSettingsPath({ home: root, env }), "utf8");
          await page.locator("#connection-sync-preview").click();await page.locator("#connection-sync-result").waitFor({ state: "visible" });assert.match(await page.locator("#connection-sync-result").innerText(), new RegExp(model));await page.locator('#connection-client-form button[type="submit"]:enabled').waitFor();await fits();
          if (idClient === "claude_app") assert.match(await page.locator("#connection-sync-result").innerText(), language === "zh" ? /密钥保持加密/ : /Key kept encrypted/);
          assert.equal(fs.readFileSync(accessSettingsPath({ home: root, env }), "utf8"), beforePreview, "Sync preview never writes configuration");
          if (options.get("--output")) await page.screenshot({ path: path.join(options.get("--output"), `${engine}-${palette}-${mode}-${route}-bindings.png`), fullPage: true });
        }
        await page.locator('[data-route="codex"]').click();
        await page.waitForFunction(() => document.getElementById("connection-memory-name").textContent === "response-replay");
        for (const [enabled, expected] of [[true, language === "zh" ? "由 Codex 选择" : "Chosen by Codex"],
          [false, language === "zh" ? "记忆生成已关闭" : "Memory generation is off"], [null, language === "zh" ? "未检测到" : "Not detected"]]) {
          await page.evaluate(enabled => globalThis.ccdxConnections.updateMemory({ clients: [{ id: "codex", memory_model: { model: null, basis: "unknown", enabled } }] }), enabled);
          assert.equal(await page.locator("#connection-memory-name").innerText(), expected);
          assert.equal(await page.locator("#connection-memory-state").isVisible(), false, "An unknown model must not claim a selected-model state");
          assert.equal(await page.locator("#connection-memory-warning").isVisible(), false, "Model closure is not inferred without model evidence");
          assert.equal((await page.locator("#connection-memory-basis").innerText()).length > 0, enabled === true);
        }
        await page.evaluate(() => globalThis.ccdxConnections.updateMemory({ clients: [{ id: "codex", memory_model: { model: "response-replay", basis: "configured", enabled: true } }] }));
        const memoryBox = page.locator('#connection-bindings tr').filter({ hasText: "response-replay" }).locator('input[name="binding-model"]');
        await memoryBox.click();await page.locator('#connection-memory-confirm').waitFor({ state: "visible" });
        assert.match(await page.locator('#connection-memory-confirm').innerText(), language === "zh" ? /可能无法生成新记忆/ : /may prevent new memory/);
        await page.locator('#connection-memory-keep').click();assert.equal(await memoryBox.isChecked(), true);
        await memoryBox.click();await page.locator('#connection-memory-close').click();assert.equal(await memoryBox.isChecked(), false);
        assert.match(await page.locator('#connection-memory-state').innerText(), language === "zh" ? /待保存/ : /after saving/);
        await page.locator('#connection-client-form button[type="submit"]').click();
        await page.waitForFunction(() => document.getElementById("connection-memory-state").textContent.includes(document.documentElement.lang.startsWith("zh") ? "未选入" : "Not selected"));
        assert.equal(await page.locator('#connection-memory-warning').isVisible(), true);
        await memoryBox.check();await page.locator('#connection-client-form button[type="submit"]').click();
        await page.waitForFunction(() => document.getElementById("connection-memory-warning").hidden);
        await page.locator('[data-route="claude"]').click();
        await page.locator("#claude-model-management #connection-bindings tr").filter({ hasText: "claude-replay" }).locator('input[name="binding-model"]').uncheck();
        await page.locator('[data-claude-client="claude_code"]').click();
        await page.locator('#connection-bindings input[name="binding-model"]').first().check();
        await page.locator('[data-claude-client="claude_app"]').click();assert.equal(await page.locator('#connection-bindings input:checked').count(), 0, "App draft survives a Code edit");
        await page.evaluate(() => globalThis.ccdxConnections.load());assert.equal(await page.locator('#connection-bindings input:checked').count(), 0, "Refresh preserves the active draft");
        await page.locator('[data-route="codex"]').click();await page.locator('#codex-model-management #connection-bindings').waitFor();await page.locator('[data-route="claude"]').click();await page.locator('#claude-model-management #connection-bindings').waitFor();assert.equal(await page.locator('#connection-bindings input:checked').count(), 0, "Navigation preserves the draft");
        await page.locator('#connection-client-cancel').click();assert.equal(await page.locator('#connection-bindings input:checked').count(), 1);
        await page.locator('[data-claude-client="claude_code"]').click();assert.equal(await page.locator('#connection-bindings input:checked').count(), 1, "Discard affects only the active client");
        await page.locator('#connection-client-cancel').click();await page.locator('[data-claude-client="claude_app"]').click();
        if (palette === "mono" && mode === "dark") {
          await runtime.refreshClientCapabilities();await page.evaluate(() => globalThis.ccdxConnections.load());
          const row = page.locator('#connection-bindings tr').filter({ hasText: 'claude-replay' });
          assert.equal(await row.locator('select[data-effort-binding]').count(), 0, 'An exact native menu keeps its existing presentation');
          const api = runtime.connections().providers.find(provider => provider.id === id);
          const config = Object.fromEntries(['name', 'base_url', 'endpoints', 'auth_header', 'models', 'key_env'].filter(key => api[key] !== undefined).map(key => [key, structuredClone(api[key])]));
          config.models.find(model => model.id === 'claude-replay').capabilities = { reasoning: true, reasoning_efforts: ['low', 'high', 'xhigh'], reasoning_format: 'messages' };
          await runtime.manageConnections({ operation: 'save_api', id, config, allowed: ['codex', 'claude_app', 'claude_code'] });
          await page.evaluate(() => globalThis.ccdxConnections.load());
          const select = row.locator('select[data-effort-binding]');await select.waitFor();
          assert.deepEqual(await select.locator('option').evaluateAll(options => options.map(option => option.value)), ['', 'low', 'high', 'xhigh']);
          const app = () => runtime.connections().clients.find(client => client.id === 'claude_app');
          const publicId = app().model_plan.models[0].public_id;
          await select.selectOption('xhigh');assert.equal(app().deployments[0].reasoning_effort, undefined, 'Defaults are drafts before Save');
          await page.evaluate(() => globalThis.ccdxConnections.load());assert.equal(await select.inputValue(), 'xhigh');
          await page.locator('[data-claude-client="claude_code"]').click();assert.equal(await page.locator('select[data-effort-binding]').count(), 0);
          await page.locator('[data-claude-client="claude_app"]').click();assert.equal(await select.inputValue(), 'xhigh');
          await page.locator('#connection-client-cancel').click();assert.equal(await select.inputValue(), '');
          await select.selectOption('xhigh');await page.locator('#connection-client-form button[type=submit]').click();
          await page.waitForFunction(() => document.getElementById('connection-client-cancel').disabled);
          assert.equal(app().deployments[0].reasoning_effort, 'xhigh');assert.equal(app().model_plan.models[0].public_id, publicId);
          config.models.find(model => model.id === 'claude-replay').capabilities.reasoning_efforts = ['low', 'high'];
          await runtime.manageConnections({ operation: 'save_api', id, config, allowed: ['codex', 'claude_app', 'claude_code'] });
          await page.evaluate(() => globalThis.ccdxConnections.load());assert.equal(await select.inputValue(), 'xhigh');
          assert.equal(await select.locator('option[value=xhigh]').isDisabled(), true);
          await page.setViewportSize({ width: 320, height: 900 });await fits();await page.setViewportSize({ width, height: 1000 });
          await select.selectOption('');await page.locator('#connection-client-form button[type=submit]').click();await page.waitForFunction(() => document.getElementById('connection-client-cancel').disabled);
          assert.equal(app().deployments[0].reasoning_effort, undefined);
          delete config.models.find(model => model.id === 'claude-replay').capabilities;
          await runtime.manageConnections({ operation: 'save_api', id, config, allowed: ['codex', 'claude_app', 'claude_code'] });
          await page.evaluate(() => globalThis.ccdxConnections.load());assert.equal(await row.locator('select[data-effort-binding]').count(), 0);
        }
        githubRegistry.models = { data: ["gpt-retained", "gpt-temporarily-missing"].map(id => ({ id, supported_endpoints: ["/responses"] })) };
        const codexClient = runtime.connections().clients.find(c => c.id === "codex");
        await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: codexClient.allowed,
          deployments: githubRegistry.models.data.map(model => ({ source: "github", model: model.id })) });
        githubRegistry.models = { data: [githubRegistry.models.data[0]] };
        await page.waitForLoadState("networkidle");await page.goto(base + "/?binding-replay=missing#codex");await page.locator("#connection-bindings tr").filter({ hasText: "gpt-retained" }).locator('input[name="binding-model"]:checked').waitFor();
        const beforeMissing = fs.readFileSync(accessSettingsPath({ home: root, env }), "utf8");
        const failedSave = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/connections") && response.request().method() === "POST");
        await page.locator('#connection-client-form button[type="submit"]').click();assert.equal((await failedSave).status(), 400);
        assert.equal(fs.readFileSync(accessSettingsPath({ home: root, env }), "utf8"), beforeMissing, "A missing catalog entry cannot silently remove a saved selection");
        assert.equal(runtime.connections().clients.find(c => c.id === "codex").deployments.length, 2);
        const missingRow = page.locator("#connection-bindings tr").filter({ hasText: "gpt-temporarily-missing" });
        assert.match(await missingRow.innerText(), language === "zh" ? /来源目录暂未提供/ : /Missing from source catalog/);
        assert.equal(await missingRow.locator('[data-i18n="visibility_model_missing"]').count(), 1);
        await missingRow.locator('input[name="binding-model"]').click();
        const correctedSave = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/connections") && response.request().method() === "POST");
        await page.locator('#connection-client-form button[type="submit"]').click();assert.equal((await correctedSave).status(), 200);
        assert.deepEqual(runtime.connections().clients.find(c => c.id === "codex").deployments, [{ source: "github", model: "gpt-retained" }]);
        await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: codexClient.allowed, deployments: [{ source: id, model: "response-replay" }] });
        githubRegistry.models = { data: [] };
        await page.waitForLoadState("networkidle");await page.goto(base + "/?binding-replay=restored#models");await page.locator(`#connection-source-list .connection-row[data-source="${id}"]`).waitFor();
        await page.locator(`#connection-source-list .connection-row[data-source="${id}"]`).locator('[data-i18n="api_disable_source"]').click();
        await page.locator("#connection-memory-confirm").waitFor({ state: "visible" });
        assert.equal(runtime.connections().providers.find(p => p.id === id).enabled, true, "Source stays on before confirmation");
        await page.locator("#connection-memory-close").click();
        await page.locator("#connection-disable-editor").waitFor({ state: "visible" });await fits();
        await page.locator('#connection-disable-form button[type="submit"]').click();await page.locator("#connection-disable-editor").waitFor({ state: "hidden" });
        assert.equal(runtime.selection().codex, null);assert.equal(runtime.dashboardProviders().some(p => p.id === id), false);
        assert.equal(await page.locator("#connection-sources #connection-disabled-sources").count(), 1);
        assert.equal(await page.locator("#connection-clients #connection-disabled-source-list").count(), 0);
        await page.locator(`#connection-disabled-source-list #model-provider-${id}`).waitFor();
        await page.locator('#connection-source-list [data-i18n="api_restore"]').click();
        await page.locator(`#model-providers #model-provider-${id}`).waitFor();
        assert.equal(await page.locator(`#connection-disabled-source-list #model-provider-${id}`).count(), 0);
        assert.equal(await page.locator("#connection-disabled-sources").isHidden(), !runtime.connections().providers.some(p => !p.enabled));
        assert.equal(runtime.selection().codex, null);assert.equal(values.size, 1);
        await page.locator('[data-route="claude"]').click();
        await page.locator("#connection-client-list .connection-row").filter({ hasText: "Claude App" }).locator('input[role="switch"]').click();
        await page.locator("#connection-client-editor").waitFor({ state: "hidden" });
        assert.equal(runtime.connections().clients.find(c => c.id === "claude_app").enabled, false);await fits();
        assert.equal(await page.locator("#connection-clients #connection-disabled-clients").count(), 1);
        await page.locator("#connection-disabled-clients > summary").click();
        assert.equal(await page.locator("#connection-disabled-client-list .connection-row").count(), 1);
        await page.locator("#connection-disabled-client-list .connection-row").filter({ hasText: "Claude App" }).locator("button").click();
        await page.locator("#connection-client-list .connection-row").filter({ hasText: "Claude App" }).waitFor();
        assert.equal(runtime.connections().clients.find(c => c.id === "claude_app").source, null);
        await page.locator("#connection-disabled-clients").waitFor({ state: "hidden" });
        const disabledClients = page.locator("#connection-disabled-clients");
        const disabledRows = disabledClients.locator(".connection-row");
        const switchFor = name => page.locator("#connection-client-list").getByRole("switch", { name, exact: true });
        await page.locator('[data-claude-client="claude_code"]').click();
        await switchFor("Claude Code").uncheck();
        await disabledClients.waitFor();
        assert.equal(runtime.connections().clients.find(c => c.id === "claude_code").enabled, false);
        await page.locator('[data-route="codex"]').click();
        await switchFor("Codex App").waitFor();
        assert.equal(await disabledClients.isHidden(), true, "Codex does not list disabled Claude clients");
        assert.equal(await disabledRows.count(), 0);
        await page.locator('[data-route="claude"]').click();
        await page.locator('[data-claude-client="claude_app"]').click();
        await switchFor("Claude App").waitFor();
        assert.equal(await disabledClients.isHidden(), true, "Claude App does not list disabled Claude Code");
        await page.locator('[data-claude-client="claude_code"]').click();
        await disabledClients.waitFor();
        assert.deepEqual(await disabledRows.locator("span").allTextContents(), ["Claude Code"]);
        if (!await disabledClients.evaluate(details => details.open)) await disabledClients.locator("summary").click();
        await disabledRows.locator("button").click();
        await disabledClients.waitFor({ state: "hidden" });
        assert.equal(await switchFor("Claude Code").isChecked(), true);
        if (options.get("--output")) { fs.mkdirSync(options.get("--output"), { recursive: true });await page.screenshot({ path: path.join(options.get("--output"), `${engine}-${palette}-${mode}.png`), fullPage: true }); }
        await page.locator('[data-route="models"]').click();await page.locator("#model-provider-github").click();
        await page.waitForFunction(()=>globalThis.ccdxAntigravity?.state&&!globalThis.ccdxAntigravity.pending);
        githubRegistry.models.data=[{id:"gemini-4-carbon",model_picker_enabled:true,supported_endpoints:["/chat/completions"],capabilities:{supports:{reasoning_effort:["low","medium","high"]}}}];
        await page.locator('#source-models-tab').click();await page.locator('#refresh-models').click();await page.waitForFunction(()=>document.getElementById('live-models-body').textContent.includes('Antigravity'));
        assert.match(await page.locator('#live-models-body').innerText(),/Codex App.*Antigravity/s);
        await page.locator('#source-access-tab').click();
        const grant=page.locator('#source-allowed-apps input[value="antigravity"]');await grant.check();
        assert.equal(await page.evaluate(()=>globalThis.ccdxAntigravity.state.enabled),false,"GitHub authorization is a draft");
        await page.locator("#model-provider-m365").click();await page.locator("#model-provider-github").click();assert.equal(await grant.isChecked(),true,"Source drafts survive tab navigation");
        await page.locator("#source-access-cancel").click();assert.equal(await grant.isChecked(),false);
        await grant.check();await page.locator("#source-access-save").click();
        await page.waitForFunction(()=>globalThis.ccdxAntigravity.state.enabled&&document.getElementById("source-access-save").disabled&&!document.getElementById("source-access-save").hasAttribute("aria-busy"));
        assert.match(await page.locator('#source-access-note').innerText(),/Antigravity/);assert.doesNotMatch(await page.locator('#source-access-note').innerText(),/Claude/);
        await page.locator('#connection-source-list [data-i18n="api_disable_source"]').click();
        await page.locator('#connection-disable-editor').waitFor({state:'visible'});assert.match(await page.locator('#connection-replacements').innerText(),/Antigravity/);
        await page.locator('#connection-disable-cancel').click();
        if(options.get("--output")){await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:path.join(options.get("--output"),`${engine}-${palette}-${mode}-sources.png`),fullPage:true});}
        await grant.uncheck();await page.locator("#source-access-save").click();await page.waitForFunction(()=>!globalThis.ccdxAntigravity.state.enabled&&document.getElementById("source-access-save").disabled&&!document.getElementById("source-access-save").hasAttribute("aria-busy"));
        if (palette === "mono" && mode === "dark") {
          console.log("Application launch and source limits case");
          const beforeDiscovery = JSON.stringify(runtime.connections()), foreignKey = "fixture-foreign-secret";
          fs.mkdirSync(path.join(root, ".config/magpie"), { recursive: true });fs.writeFileSync(path.join(root, ".config/magpie/providers.json"), JSON.stringify({ providers: [{ name: "Discovered Magpie", chat: "https://imported.test/v1", key: foreignKey }] }));
          const { DatabaseSync } = await import("node:sqlite");fs.mkdirSync(path.join(root, ".cc-switch"));
          const db = new DatabaseSync(path.join(root, ".cc-switch/cc-switch.db"));
          db.exec("CREATE TABLE providers(id TEXT,app_type TEXT,name TEXT,settings_config TEXT,meta TEXT)");
          db.prepare("INSERT INTO providers VALUES(?,?,?,?,?)").run("example", "claude", "Discovered CC Switch", JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://imported.test", ANTHROPIC_AUTH_TOKEN: foreignKey } }), "{}");db.close();
          for (const [tool, name, protocol] of [["cc-switch", "Discovered CC Switch", "messages"], ["magpie", "Discovered Magpie", "chat"]]) {
            await page.locator("#connection-import").click();await page.locator(`[data-import-tool="${tool}"]`).click();
            await page.waitForFunction(name => document.getElementById("connection-import-preview").textContent.includes(name), name);
            assert.equal(JSON.stringify(runtime.connections()), beforeDiscovery);assert.doesNotMatch(await page.locator("#connection-import-preview").innerText(), new RegExp(foreignKey));
            await page.locator("#connection-import-preview .connection-row button").click();await page.locator("#connection-editor").waitFor();
            assert.equal(await page.locator("#connection-name").inputValue(), name);assert.equal(await page.locator("#connection-key").inputValue(), "");
            assert.equal(await page.locator(`[name="protocol"][value="${protocol}"]`).isChecked(), true);await page.locator("#connection-cancel").click();
            assert.equal(await page.locator("#connection-import").evaluate(node => node === document.activeElement), true);await fits();
          }
          const m365 = m365Paths({ home: root });
          fs.mkdirSync(m365.directory, { recursive: true });
          fs.writeFileSync(m365.catalog, "{}");
          await runtime.manageConnections({ operation: "provider", id: "m365", enabled: false });
          await page.evaluate(() => globalThis.ccdxConnections.load());
          await page.locator("#connection-disabled-source-list #model-provider-m365").click();
          await page.locator("#source-connection-tab").click();
          const removeProfile = page.locator('#connection-source-list [data-i18n="source_remove_m365"]');
          await removeProfile.click();
          await page.locator('#action-confirm-cancel').click();
          assert.ok(fs.existsSync(m365.catalog));
          await removeProfile.click();
          await page.locator('#action-confirm-apply').click();
          await removeProfile.waitFor({ state: "detached" });
          assert.equal(fs.existsSync(m365.catalog), false);
          assert.equal(await page.locator("#connection-disabled-source-list #model-provider-m365").count(), 1);
          await page.locator("#model-provider-github").click();
          await page.locator("#source-access-tab").click();
          let resumeSave,sawSave;const saving=new Promise(resolve=>{resumeSave=resolve}),saveSeen=new Promise(resolve=>{sawSave=resolve});pausedConnectionWrite={seen:sawSave,wait:saving,resume:resumeSave};
          await page.locator("#source-concurrency > summary").click();await page.locator("#source-limit-maximum").fill("2");await page.locator("#source-limit-maximum").press("Enter");await saveSeen;
          assert.equal(await page.locator("#source-limit-save").getAttribute("aria-busy"),"true");assert.equal(await page.locator("#source-limit-save").isDisabled(),true);pausedConnectionWrite=null;resumeSave();
          await page.waitForFunction(() => document.getElementById("source-limit-save").disabled && !document.getElementById("source-limit-save").hasAttribute("aria-busy"));
          assert.equal(runtime.connections().providers.find(source => source.id === "github").concurrency.maximum, 2);
          await page.locator("#source-limit-maximum").fill("");await page.locator("#source-limit-save").click();
          await page.waitForFunction(() => document.getElementById("source-limit-save").disabled && !document.getElementById("source-limit-save").hasAttribute("aria-busy"));
          assert.equal(runtime.connections().providers.find(source => source.id === "github").concurrency.maximum, null);
          let releaseRead, sawRead;const readGate = new Promise(resolve => { releaseRead = resolve; }), readSeen = new Promise(resolve => { sawRead = resolve; });
          pausedSettings = { seen: sawRead, wait: readGate, resume: releaseRead };
          await page.locator('[data-route="codex"]').click();await readSeen;
          assert.equal(await page.locator("#application-open").isDisabled(), true, "Settings checks keep launch actions unavailable until they settle");
          pausedSettings = null;releaseRead();await page.waitForFunction(() => document.getElementById("application-open-label").textContent === "切换到应用");
          await page.locator("#application-open").click();await page.waitForFunction(() => !document.getElementById("application-open").disabled);
          assert.deepEqual(appCalls, [["codex", "focus"]]);
          assert.equal(await page.locator("#codex-auto-launch").isChecked(), false);await page.locator("#codex-auto-launch").check();
          await page.waitForFunction(() => !document.getElementById("codex-auto-launch").disabled);
          assert.equal(serviceControl.snapshot().saved.codex_auto_launch, true);assert.equal(appCalls.length, 1, "Saving auto-open never opens an App now");
          await page.locator("#codex-auto-launch").uncheck();await page.waitForFunction(() => !document.getElementById("codex-auto-launch").disabled);
          await page.locator('[data-route="claude"]').click();await page.locator('[data-claude-client="claude_app"]').click();
          await page.waitForFunction(() => document.getElementById("application-open-label").textContent === "打开应用");
          await page.locator("#application-open").click();await page.waitForFunction(() => document.getElementById("application-state").textContent === "应用已打开，等待它发出首个请求。");
          assert.equal(appCalls.filter(([id, action]) => id === "claude_app" && action === "open").length, 1);
          await page.locator('[data-claude-client="claude_code"]').click();assert.equal(await page.locator("#application-launch").isVisible(), false);
          const inspected = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/gemini") && response.request().method() === "GET");
          await page.locator('[data-route="gemini"]').click();await inspected;await page.waitForFunction(() => document.getElementById("application-open-label").textContent === "切换到应用");
          appRevisions.antigravity = "updated";await page.locator("#refresh").click();
          await page.waitForFunction(() => document.getElementById("application-open-label").textContent === "重新打开");
          const before = appCalls.length;await page.locator("#application-open").click();await page.locator("#application-reopen-confirm").waitFor();
          const heading = await page.locator(".intro").boundingBox(), confirmation = await page.locator("#application-reopen-confirm").boundingBox();
          assert.ok(confirmation.y >= heading.y + heading.height - 1, "Reopen confirmation stays below the application header");
          await page.locator("#application-reopen-cancel").click();assert.equal(appCalls.length, before);
          await page.locator("#application-open").click();await page.locator("#application-reopen-apply").click();
          await page.waitForFunction(() => document.getElementById("application-state").textContent === "应用已打开，等待它发出首个请求。");
          assert.deepEqual(appCalls.slice(before), [["antigravity", "quit"], ["antigravity", "open"]]);
          appStates.antigravity="stopped";await page.locator("#refresh").click();await page.waitForFunction(()=>document.getElementById("application-open-label").textContent==="打开应用"&&!document.getElementById("application-open").disabled);
          assert.equal(await page.locator("#gemini-open").isVisible(),false,"The application header is the only visible launch control");
          const open=appCalls.length;await page.locator("#application-open").click();await page.waitForFunction(()=>document.getElementById("application-state").textContent==="应用已打开，等待它发出首个请求。");
          assert.deepEqual(appCalls.slice(open),[["antigravity","open"]]);
          await page.setViewportSize({width:320,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
        }
        assert.deepEqual(errors, []);report.push({ engine, palette, mode, language, width, saved: true, assigned: true, disabled: true, restored: true });
      } catch (error) { console.error("Browser details:", errors, await page.locator("#connection-client-note").textContent(), await page.locator("#application-launch").innerText(), serviceControl.snapshot().applications);throw error; } finally { pausedSettings?.resume();pausedConnectionWrite?.resume();await context.close();handler?.dispose?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime?.close();fs.rmSync(root, { recursive: true, force: true });clearTimeout(watchdog); }
    }
  } finally { await browser.close(); }
}
assert.equal(discoveries, report.length + report.filter(row => row.palette === "pink" && row.mode === "light").length,
  "Successful setup reuses one catalog read; failed setup adds one explicit retry after cooldown");
console.log(JSON.stringify({ cases: report.length, results: report, live_provider_calls: 0, catalog_requests: discoveries, automatic_catalog_requests: report.length, explicit_retry_requests: report.filter(row => row.palette === "pink" && row.mode === "light").length, inference_requests: 0 }));

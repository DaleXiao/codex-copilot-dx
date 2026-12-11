import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext, runInNewContext } from "node:vm";
import test from "node:test";

const languageScript = readFileSync(new URL("../src/dashboard/language.js", import.meta.url), "utf8");
const themeScript = readFileSync(new URL("../src/dashboard/theme.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../src/dashboard/index.html", import.meta.url), "utf8");

function node(textContent = "", attributes = {}) {
  return { textContent, attributes: { ...attributes }, dataset: {}, children: [],
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name] ?? null; },
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); },
    addEventListener(name, fn) { this[name] = fn; } };
}

function load({ saved = new Map(), blocked = false, theme = false } = {}) {
  const nodes = new Map([["language-toggle", node("中文")], ["theme-toggle", node()], ["favicon", node()], ["web-font", node()], ["heading", node("USAGE", { "data-i18n": "" })]]);
  const root = { dataset: {} };
  const ready = [];
  const document = { documentElement: root, getElementById: (id) => nodes.get(id),
    querySelectorAll: () => [...nodes.values()].filter((item) => Object.keys(item.attributes).some((key) => key.startsWith("data-i18n"))),
    addEventListener(name, fn) { if (name === "DOMContentLoaded") ready.push(fn); } };
  const context = createContext({ document, localStorage: {
    getItem(key) { if (blocked) throw new Error("blocked"); return saved.get(key); },
    setItem(key, value) { if (blocked) throw new Error("blocked"); saved.set(key, value); },
  }, encodeURIComponent });
  runInContext(languageScript, context);
  if (theme) runInContext(themeScript, context);
  ready.forEach((fn) => fn());
  return { nodes, root, context, saved, language: context.ccdxLanguage, toggle: () => nodes.get("language-toggle").click() };
}

test("language defaults to English, restores Chinese and persists only its own preference", () => {
  const saved = new Map([["ccdx.dashboard.theme", "light"]]);
  const page = load({ saved });
  assert.equal(page.root.lang, "en");
  assert.equal(page.nodes.get("heading").textContent, "MODEL USAGE");
  assert.equal(page.nodes.get("language-toggle").textContent, "中文");
  page.toggle();
  assert.equal(page.root.lang, "zh-CN");
  assert.equal(page.nodes.get("heading").textContent, "模型用量");
  assert.equal(page.nodes.get("language-toggle").textContent, "EN");
  assert.equal(saved.get("ccdx.dashboard.language"), "zh");
  assert.equal(saved.get("ccdx.dashboard.theme"), "light");
  assert.equal(load({ saved }).root.lang, "zh-CN");
  page.toggle();
  assert.equal(page.nodes.get("heading").textContent, "MODEL USAGE");
  assert.equal(load({ saved }).root.lang, "en");
  assert.equal(load({ saved: new Map([["ccdx.dashboard.language", "unexpected"]]) }).root.lang, "en");
});

test("language remains usable when storage is blocked", () => {
  const page = load({ blocked: true });
  page.toggle();
  assert.equal(page.nodes.get("heading").textContent, "模型用量");
  page.toggle();
  assert.equal(page.nodes.get("heading").textContent, "MODEL USAGE");
});

test("dynamic templates translate in place, preserve literal data and do not evaluate markup or placeholders", () => {
  const page = load();
  const target = node();
  page.nodes.set("dynamic", target);
  const account = "@user_1<script>{count}</script>";
  page.language.set(target, "GitHub / {account} / SAVED", { account });
  target.open = true;
  target.value = "unchanged";
  page.toggle();
  assert.equal(target.textContent, `GitHub / ${account} / 已保存`);
  assert.equal(target.open, true);
  assert.equal(target.value, "unchanged");
  page.language.set(target, "{count} succeeded", { count: "1,234" });
  assert.equal(target.textContent, "成功：1,234次");
  page.toggle();
  assert.equal(target.textContent, "1,234 succeeded");
  page.language.set(target, "{date} / {description}", { date: "2026-10-02", description: { key: "no retained history" } }, "title");
  page.toggle();
  assert.equal(target.getAttribute("title"), "2026-10-02 / 没有记录");
  const rawError = "Unknown upstream event {input} {constructor}";
  page.language.set(target, rawError);
  assert.equal(target.textContent, rawError);
  page.toggle();
  assert.equal(target.textContent, rawError);
});

test("language and theme labels stay independent and switching language does not regenerate the favicon", () => {
  const page = load({ theme: true });
  const button = page.nodes.get("theme-toggle");
  const favicon = page.nodes.get("favicon");
  const original = favicon.href;
  page.toggle();
  assert.equal(button.getAttribute("aria-label"), "浅色模式");
  assert.equal(favicon.href, original);
  button.click();
  assert.equal(button.getAttribute("aria-label"), "深色模式");
  assert.equal(page.root.dataset.theme, "light");
  const light = favicon.href;
  page.toggle();
  assert.equal(button.getAttribute("aria-label"), "Dark mode");
  assert.equal(favicon.href, light);
});

test("all annotated static English prose has a Chinese translation and the switch follows the theme button", () => {
  const page = load({ saved: new Map([["ccdx.dashboard.language", "zh"]]) });
  const keys = [...html.matchAll(/\bdata-i18n(?:-title|-label)?="([^"]+)"/g)].map(match => match[1]);
  assert.ok(keys.length > 60);
  for (const key of keys) assert.notEqual(page.language.format(key), key, `Untranslated: ${key}`);
  assert.match(html, /id="theme-toggle"[\s\S]*?<\/button><button id="language-toggle"/);
  assert.match(html, /src="\/theme\.js"><\/script>/);
  assert.match(html, /src="\/language-boot\.js" defer/);
  assert.doesNotMatch(languageScript, /fetch\(|setTimeout\(|setInterval\(|MutationObserver|innerHTML/);
});

test("appearance controls are readable in English before the language script runs", () => {
  const appearance = html.slice(html.indexOf('<h2 id="web-appearance-title"'), html.indexOf('<div class="setting-row terminal-animation-toggle">'));
  const language = load().language;
  const labels = [...appearance.matchAll(/<(?:h2|label|option)\b[^>]*data-i18n="([^"]+)"[^>]*>([^<]+)</g)];
  assert.equal(labels.length, 20);
  for (const [, key, fallback] of labels) {
    assert.equal(fallback.replaceAll("&amp;", "&").toLowerCase(), language.format(key).toLowerCase(), key);
  }
});

test("WebUI font is independent of theme and palette and survives a reload", () => {
  const saved = new Map([["ccdx.dashboard.theme", "light"], ["ccdx.dashboard.palette", "paper"]]);
  const page = load({ saved, theme:true });
  const font = page.nodes.get("web-font");
  assert.equal(font.value, "geist");
  assert.equal(load({ saved: new Map([["ccdx.dashboard.font", "inter"]]), theme:true }).root.dataset.webFont, "inter");
  font.value="system";font.change({target:font});
  assert.equal(page.root.dataset.webFont, "system");
  assert.equal(load({ saved, theme:true }).root.dataset.webFont, "system");
  assert.equal(saved.get("ccdx.dashboard.theme"), "light");
  assert.equal(saved.get("ccdx.dashboard.palette"), "paper");
  font.value="mono";font.change({target:font});
  assert.equal(saved.get("ccdx.dashboard.font"), "mono");
  const blocked=load({ blocked:true, theme:true });
  const selector=blocked.nodes.get("web-font");selector.value="system";selector.change({target:selector});
  assert.equal(blocked.root.dataset.webFont, "system");
});

test("bilingual copy preserves every placeholder and necessary information", () => {
  const dictionary = runInNewContext(`(${/const translations = (\{[\s\S]*?\n  \});/.exec(languageScript)[1]})`);
  const placeholders = (text) => [...new Set(text.match(/\{\w+\}/g) || [])].sort();
  assert.ok(Object.keys(dictionary).length >= 180);
  for (const [key, pair] of Object.entries(dictionary)) {
    assert.equal(pair.length, 2, key);
    for (const value of pair) {
      assert.equal(typeof value, "string", key);
      assert.ok(value.length, key);
      assert.deepEqual(placeholders(value), placeholders(pair[0]), `Changed values: ${key}`);
    }

  }
});

test("Chinese functional names remain translated and preserve their meaning", () => {
  const page = load();
  const names = ["RECENT REQUEST CONTEXT", "ADAPTER", "KNOWN MODELS", "REQUESTS", "MODEL OUTCOMES", "LOCAL HISTORY", "ACTIVE LIMIT", "IMAGE GENERATION", "OPTIONAL", "UPSTREAM GPT MODELS", "USAGE", "USAGE ANALYTICS", "RECENT RESPONSE FAILURES", "TERMINAL ANIMATION", "Save selection", "All history", "Copy diagnostic", "WIRE MiB", "INPUT TOKENS", "MODEL WINDOW", "INPUT / WINDOW", "CACHE READ", "CACHE HIT", "DAILY TOKENS", "REQUEST ACTIVITY · 365 DAYS", "Comet", "Twin", "Shuttle", "Chase", "Mirror", "Pulse", "Stack", "Relay", "Split"];
  assert.equal(page.language.format("CACHE HIT"), "REUSE RATE");
  assert.equal(page.language.format("LOCAL HISTORY"), "LOCAL HISTORY");
  assert.equal(page.language.format("message"), "Error details");
  page.toggle();
  for (const key of names) {
    const size = [...page.language.format(key)].length;
    assert.ok(size >= 2, key);
  }
  assert.equal(page.language.format("CACHE HIT"), "复用比例");
  assert.equal(page.language.format("LOCAL HISTORY"), "对话暂存");
  assert.match(page.language.format("HTTP 2xx != model completed."), /HTTP 状态与模型结果分别记录/);
  assert.equal(page.language.format("NOT INITIALIZED"), "未确认");
  for (const literal of ["constructor", "toString", "__proto__", "gpt-6.1-sol", "upstream_response", "response.failed"]) {
    assert.equal(page.language.format(literal), literal);
  }
  const reuseHint = page.language.format("Cache hit = recorded cached / input tokens. ~ = incomplete history. — = unavailable or invalid counts.");
  assert.match(reuseHint, /Token/);
  assert.match(reuseHint, /输入和缓存读取均有效/);
  assert.match(reuseHint, /~.*覆盖不完整/);
  assert.match(reuseHint, /—.*未知/);
  assert.equal(page.language.format("The model catalog is temporarily unavailable."), "模型目录暂时不可用。");
  assert.equal(page.language.format("The model source returned no valid models."), "模型来源未返回有效模型列表。");
});

test("data-i18n-field localizes data-field attribute and updates across language toggles", () => {
  const page = load();
  const cell = node();
  page.nodes.set("field-cell", cell);
  page.language.set(cell, "time", {}, "data-field");
  assert.equal(cell.getAttribute("data-i18n-field"), "time");
  assert.equal(cell.getAttribute("data-field"), page.language.format("time"));
  const english = cell.getAttribute("data-field");
  page.toggle();
  assert.equal(cell.getAttribute("data-field"), page.language.format("time"));
  assert.notEqual(cell.getAttribute("data-field"), english);
  page.toggle();
  assert.equal(cell.getAttribute("data-field"), english);
});

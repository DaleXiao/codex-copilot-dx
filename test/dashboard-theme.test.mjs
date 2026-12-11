import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const script = readFileSync(new URL("../src/dashboard/theme.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../src/dashboard/index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/dashboard/ui.css", import.meta.url), "utf8");

function loadTheme(storage) {
  const listeners = new Map();
  const root = { dataset: {} };
  const favicon = { href: "data:," };
  const button = {
    title: "",
    setAttribute(name, value) { this[name] = value; },
    addEventListener(name, callback) { this[name] = callback; },
  };
  const select = { value:"", addEventListener(name, fn) { this[name]=fn; } };
  const note = { textContent:"" };
  const document = {
    documentElement: root,
    addEventListener(name, callback) { listeners.set(name, callback); },
    getElementById(id) { return id === "favicon" ? favicon : id === "web-color-theme" ? select : id === "web-appearance-note" ? note : button; },
  };
  runInNewContext(script, { document, localStorage: storage, encodeURIComponent });
  listeners.get("DOMContentLoaded")();
  return { root, button, favicon, select, note };
}

test("dashboard defaults to the existing dark theme and switches without a server call", () => {
  const saved = new Map();
  const storage = {
    getItem(key) { return saved.get(key) || null; },
    setItem(key, value) { saved.set(key, value); },
  };
  const { root, button, favicon } = loadTheme(storage);
  assert.equal(root.dataset.theme, "dark");
  assert.equal(button["aria-label"], "Switch to light mode");
  assert.match(favicon.href, /^data:image\/svg\+xml,/);
  const darkIcon = decodeURIComponent(favicon.href);
  assert.match(darkIcon, /viewBox="0 0 64 64"/);
  assert.equal((darkIcon.match(/<ellipse /g) || []).length, 3);
  assert.match(darkIcon, /transform="rotate\(60 32 32\)"/);
  assert.match(darkIcon, /transform="rotate\(120 32 32\)"/);
  assert.match(darkIcon, /<circle cx="32" cy="32" r="4.5" fill="#a6f5a8"/);
  assert.match(darkIcon, /stroke="#a6f5a8"/);
  assert.doesNotMatch(darkIcon, /<rect|#0b110d/);
  button.click();
  assert.equal(root.dataset.theme, "light");
  assert.equal(button["aria-label"], "Switch to dark mode");
  assert.match(decodeURIComponent(favicon.href), /stroke="#176b3a"/);
  assert.equal(saved.get("ccdx.dashboard.theme"), "light");
  button.click();
  assert.equal(root.dataset.theme, "dark");
  assert.match(decodeURIComponent(favicon.href), /stroke="#a6f5a8"/);
  assert.equal(saved.get("ccdx.dashboard.theme"), "dark");
});

test("dashboard restores light mode before the stylesheet loads and tolerates unavailable storage", () => {
  const persisted = loadTheme({ getItem: () => "light", setItem() {} });
  assert.equal(persisted.root.dataset.theme, "light");
  assert.equal(persisted.button["aria-label"], "Switch to dark mode");
  assert.match(decodeURIComponent(persisted.favicon.href), /stroke="#176b3a"/);
  const blocked = loadTheme({ getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } });
  assert.equal(blocked.root.dataset.theme, "dark");
  blocked.button.click();
  assert.equal(blocked.root.dataset.theme, "light");
});

test("grid paper is saved as an independent WebUI palette in either mode", () => {
  const saved = new Map([["ccdx.dashboard.theme", "light"]]);
  const { root, select, button, favicon } = loadTheme({
    getItem: key => saved.get(key),
    setItem: (key, value) => saved.set(key, value),
  });
  select.value = "paper";
  select.change({ target: select });
  assert.equal(saved.get("ccdx.dashboard.palette"), "paper");
  assert.equal(root.dataset.palette, "paper");
  assert.equal(root.dataset.theme, "light");
  assert.match(decodeURIComponent(favicon.href), /stroke="#4c493e"/);
  button.click();
  assert.equal(root.dataset.theme, "dark");
  assert.equal(root.dataset.palette, "paper");
  assert.match(decodeURIComponent(favicon.href), /stroke="#e4ceb0"/);
});

test("dashboard uses inline SVG sun in dark mode and moon in light mode", () => {
  assert.match(html, /<link id="favicon" rel="icon" type="image\/svg\+xml" href="data:,">[\s\S]*<script src="\/theme\.js"><\/script>/);
  assert.match(html, /<script src="\/theme\.js"><\/script>[\s\S]*<link rel="stylesheet"/);
  assert.match(html, /class="icon-sun"[^>]*aria-hidden="true"/);
  assert.match(html, /class="icon-moon"[^>]*fill="currentColor"[^>]*aria-hidden="true"/);
  assert.match(css, /\.icon-button \{[^}]*border: 0; background: transparent; \}/);
  assert.match(css, /\.icon-button:hover \{ background: transparent; color: var\(--accent\); \}/);
  assert.match(css, /\.icon-moon, :root\[data-theme="light"\] \.icon-sun \{ display: none; \}/);
  assert.match(css, /:root\[data-theme="light"\] \.icon-moon \{ display: block; \}/);
});

test("persistent sidebar brand uses the favicon geometry and inherits both theme colors", () => {
  const heading = html.match(/<h1>([\s\S]*?)<\/h1>/)?.[1];
  const brand = html.match(/<a class="sidebar-brand"[^>]*>([\s\S]*?)<\/a>/)?.[1];
  assert.ok(heading);
  assert.doesNotMatch(heading, /\$/);
  assert.match(brand, /class="status-icon"[^>]*viewBox="0 0 64 64"[^>]*aria-hidden="true"[^>]*focusable="false"/);
  const { favicon } = loadTheme({ getItem: () => null, setItem() {} });
  const geometry = source => source.match(/<ellipse [^>]*\/>|<circle [^>]*\/>/g)?.map(tag => tag.replace(/fill="[^"]*"/, 'fill="currentColor"'));
  assert.deepEqual(geometry(brand), geometry(decodeURIComponent(favicon.href)));
  assert.match(brand, /stroke="currentColor" stroke-width="3" stroke-linecap="round"/);
  assert.match(css, /\.status-icon \{[^}]*width: 44px; height: 44px;[^}]*color: var\(--accent\);/);
  assert.equal(heading, '<span id="page-title" data-i18n="overview">Overview</span>');
  assert.equal(html.match(/id="status-icon"/g).length, 1);
});

test("palette restores before paint, remains independent of mode and reports failed browser storage", () => {
  const saved=new Map([["ccdx.dashboard.palette","klein"],["ccdx.dashboard.theme","light"]]);
  const f=loadTheme({getItem:key=>saved.get(key),setItem:(key,value)=>saved.set(key,value)});
  assert.equal(f.root.dataset.palette,"klein");assert.equal(f.root.dataset.theme,"light");
  assert.match(decodeURIComponent(f.favicon.href),/#002fa7/);
  f.button.click();assert.equal(f.root.dataset.palette,"klein");assert.match(decodeURIComponent(f.favicon.href),/#789aff/);
  f.select.value="green";f.select.change({target:f.select});
  assert.equal(f.root.dataset.theme,"dark");assert.equal(saved.get("ccdx.dashboard.palette"),"green");
  const blocked=loadTheme({getItem:()=>null,setItem(){throw Error("denied");}});
  blocked.select.value="klein";blocked.select.change({target:blocked.select});
  assert.equal(blocked.root.dataset.palette,"klein");assert.equal(blocked.note.textContent,"theme_color_tab_only");
});

test("pink restores before paint, changes mode independently and persists without service access", () => {
  const saved = new Map([["ccdx.dashboard.palette", "pink"], ["ccdx.dashboard.theme", "light"]]);
  const f = loadTheme({ getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) });
  assert.equal(f.root.dataset.palette, "pink");assert.match(decodeURIComponent(f.favicon.href), /#a83e68/);
  f.button.click();assert.equal(f.root.dataset.palette, "pink");assert.match(decodeURIComponent(f.favicon.href), /#f3a8c8/);
  f.select.value = "green";f.select.change({ target: f.select });
  assert.equal(saved.get("ccdx.dashboard.palette"), "green");assert.equal(f.root.dataset.theme, "dark");
});


test("pure white survives reload and mode changes without changing terminal selection", () => {
  const saved = new Map([["ccdx.dashboard.palette", "mono"], ["ccdx.dashboard.theme", "light"]]);
  const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const f = loadTheme(storage);
  assert.equal(f.root.dataset.palette, "mono");assert.equal(f.select.value, "mono");
  assert.match(decodeURIComponent(f.favicon.href), /stroke="#000000"/);
  f.button.click();assert.equal(f.root.dataset.theme, "dark");
  assert.equal(saved.get("ccdx.dashboard.palette"), "mono");
  assert.match(decodeURIComponent(f.favicon.href), /stroke="#ffffff"/);
  const restored = loadTheme(storage);
  assert.equal(restored.root.dataset.palette, "mono");assert.equal(restored.root.dataset.theme, "dark");
  assert.equal(saved.has("terminal_color_theme"), false);
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { dashboardLanguage } from "../test-support/dashboard-language.mjs";

const script = readFileSync(new URL("../src/dashboard/tool-activity.js", import.meta.url), "utf8");
const videoScript = readFileSync(new URL("../src/dashboard/tool-activity-video.js", import.meta.url), "utf8");

test("robot keeps its poster and does not start a late media load after motion stops", async () => {
  const requests = [], painted = [], poster = { width: 1120, height: 880 };
  let download, plays = 0, pauses = 0, lost = false;
  const video = { readyState: 0, addEventListener() {}, play() { plays++;return Promise.resolve(); }, pause() { pauses++; } };
  const gl = { getProgramParameter: () => true, isContextLost: () => lost };
  for (const method of ["createProgram", "createShader", "shaderSource", "compileShader", "attachShader", "deleteShader", "linkProgram", "useProgram",
    "bindBuffer", "createBuffer", "bufferData", "getAttribLocation", "enableVertexAttribArray", "vertexAttribPointer", "bindTexture", "createTexture",
    "texParameteri", "viewport", "texImage2D", "texSubImage2D", "drawArrays"]) gl[method] = () => {};
  const surface = { getContext: () => gl };
  class BlobURL extends URL { static createObjectURL() { return "blob:fixture"; } }
  const context = {
    document: { currentScript: { src: "http://127.0.0.1/tool-activity-robot.js?v=fixture" }, createElement: tag => tag === "video" ? video : surface },
    URL: BlobURL, createImageBitmap: async () => poster,
    fetch(url) {
      requests.push(url.href);
      const response = { ok: true, blob: async () => ({}) };
      return url.pathname.endsWith(".mp4") ? new Promise(resolve => { download = () => resolve(response); }) : Promise.resolve(response);
    },
  };
  runInNewContext(videoScript, context);
  const draw = context.ccdxToolRobot({ setTransform() {}, drawImage(frame) { painted.push(frame); } }, () => {});
  await new Promise(resolve => setImmediate(resolve));
  const paint = time => draw("robot", { time, width: 576, height: 360, dpr: 2 });
  paint(0);
  assert.equal(painted.at(-1), poster);
  assert.deepEqual(requests, ["http://127.0.0.1/tool-activity-robot.webp?v=fixture"]);
  draw.setPlaying(true);
  draw.setPlaying(false);
  download();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plays, 0);
  assert.equal(pauses, 1);
  assert.equal(video.src, undefined);
  draw.setPlaying(true);
  Object.assign(video, { readyState: 2, videoWidth: 1680, videoHeight: 880 });
  assert.equal(plays, 1);
  paint(1);
  assert.equal(painted.at(-1), surface);
  lost = true;
  paint(1);
  assert.equal(painted.at(-1), poster);
  draw.setPlaying(false);
  paint(0);
  assert.equal(painted.at(-1), poster);
  assert.equal(requests.length, 2);
});

test("robot retries transient mp4 fetch failure and recovers compositing after WebGL context restore", async () => {
  const requests = [], painted = [], poster = { width: 1120, height: 880 };
  let mp4Attempts = 0, plays = 0, pauses = 0, lost = false, readyCalls = 0, setups = 0;
  const listeners = new Map();
  const video = { readyState: 2, videoWidth: 1680, videoHeight: 880, addEventListener() {}, play() { plays++;return Promise.resolve(); }, pause() { pauses++; } };
  const gl = {
    getProgramParameter: () => true, isContextLost: () => lost,
    linkProgram() { setups++; },
  };
  for (const method of ["createProgram", "createShader", "shaderSource", "compileShader", "attachShader", "deleteShader", "useProgram",
    "bindBuffer", "createBuffer", "bufferData", "getAttribLocation", "enableVertexAttribArray", "vertexAttribPointer", "bindTexture", "createTexture",
    "texParameteri", "viewport", "texImage2D", "texSubImage2D", "drawArrays"]) gl[method] = () => {};
  const surface = { getContext: () => gl, addEventListener(type, fn) { listeners.set(type, fn); } };
  class BlobURL extends URL { static createObjectURL() { return "blob:fixture"; } }
  const context = {
    document: { currentScript: { src: "http://127.0.0.1/tool-activity-robot.js?v=fixture" }, createElement: tag => tag === "video" ? video : surface },
    URL: BlobURL, createImageBitmap: async () => poster,
    fetch(url) {
      requests.push(url.href);
      if (url.pathname.endsWith(".mp4")) {
        mp4Attempts++;
        if (mp4Attempts === 1) return Promise.reject(new Error("transient network error"));
      }
      return Promise.resolve({ ok: true, blob: async () => ({}) });
    },
  };
  runInNewContext(videoScript, context);
  const draw = context.ccdxToolRobot({ setTransform() {}, drawImage(frame) { painted.push(frame); } }, () => { readyCalls++; });
  await new Promise(setImmediate);
  const paint = time => draw("robot", { time, width: 576, height: 360, dpr: 2 });

  // First play attempt hits transient mp4 failure; loading resets so a subsequent retry succeeds.
  draw.setPlaying(true);
  await new Promise(setImmediate);
  assert.equal(mp4Attempts, 1);
  assert.equal(plays, 0);
  draw.setPlaying(false);
  draw.setPlaying(true);
  await new Promise(setImmediate);
  assert.equal(mp4Attempts, 2);
  assert.equal(plays, 1);
  paint(1);
  assert.equal(painted.at(-1), surface);

  // WebGL context lost prevents default, pauses video, falls back to poster; context restored rebuilds GL state and resumes.
  let prevented = false;
  lost = true;
  listeners.get("webglcontextlost")({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  paint(2);
  assert.equal(painted.at(-1), poster);
  const setupsBefore = setups, playsBefore = plays, readyBefore = readyCalls;
  lost = false;
  listeners.get("webglcontextrestored")();
  assert.equal(setups, setupsBefore + 1);
  assert.equal(plays, playsBefore + 1);
  assert.equal(readyCalls, readyBefore + 1);
  paint(3);
  assert.equal(painted.at(-1), surface);
});

function fixture(saved, { deferLoad = false } = {}) {
  const elements = new Map(), frames = new Map(), timers = new Map(), listeners = new Map();
  const downloads = [];
  let now = 0, sequence = 0, draws = 0, intersection;
  const node = () => ({ dataset: {}, hidden: false, children: [], value: "", listeners: new Map(),
    closest() { return null; }, replaceChildren() { this.children = []; }, append(...items) { this.children.push(...items); },
    setAttribute(key, value) { this[key] = value; }, addEventListener(key, fn) { this.listeners.set(key, fn); } });
  const el = id => { if (!elements.has(id)) elements.set(id, node());return elements.get(id); };
  const ctx = { setTransform() {}, clearRect() { draws++; }, beginPath() {}, arc() {}, stroke() {}, fill() {}, closePath() {}, strokeRect() {}, fillRect() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {} };
  const canvas = el("tool-canvas");canvas.getContext = () => ctx;canvas.parentElement = node();canvas.getBoundingClientRect = () => ({ width: 250, height: 190 });
  const document = { visibilityState: "visible", documentElement: node(), currentScript: { src: "http://127.0.0.1/dashboard.js?v=fixture" },
    head: { append(script) { downloads.push(script);if (!deferLoad) script.listeners.get("load")(); } }, getElementById: el, createElement: node, addEventListener: (key, fn) => listeners.set(key, fn) };
  const motion = { matches: false, addEventListener: (key, fn) => listeners.set("motion", fn) };
  const context = { document, URL, localStorage: { getItem: () => saved, setItem: (_key, value) => { saved = value; } },
    performance: { now: () => now }, devicePixelRatio: 2, matchMedia: () => motion,
    getComputedStyle: () => ({ getPropertyValue: () => "#111111" }), addEventListener: (key, fn) => listeners.set(key, fn),
    requestAnimationFrame(fn) { frames.set(++sequence, fn);return sequence; }, cancelAnimationFrame: id => frames.delete(id),
    setTimeout(fn, ms) { timers.set(++sequence, { fn, at: now + ms });return sequence; }, clearTimeout: id => timers.delete(id),
    ResizeObserver: class { observe() {} }, MutationObserver: class { observe() {} },
    IntersectionObserver: class { constructor(fn) { intersection = fn; } observe() {} },
    ccdxToolMachines: () => () => {}, ccdxToolArm: () => () => {}, ccdxToolVinyl: () => () => {}, ccdxToolWarehouse: () => () => {}, ccdxToolDelivery: () => () => {}, ccdxToolLoader: () => () => {}, ccdxToolRobot: () => () => {}, ccdxToolPitStop: () => () => {}, ccdxToolSiegeTank: () => () => {},
    ccdxLanguage: { format: (key, values = {}) => key === "model_action_label" ? dashboardLanguage.format(key, values) : `${key}:${values.count ?? ""}`, set: (target, key, values) => { target.textContent = context.ccdxLanguage.format(key, values); } } };
  runInNewContext(script, context);
  return { api: context.ccdxToolActivity, el, motion, document, frames, listeners, downloads, get draws() { return draws; }, get saved() { return saved; },
    style(value) { el("tool-style").value = value;el("tool-style").listeners.get("change")(); },
    intersect(value) { intersection([{ isIntersecting: value }]); },
    advance(ms) { now += ms;for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id);timer.fn(); }for (const [id, fn] of [...frames]) { frames.delete(id);fn(now); } } };
}
const request = (patch = {}) => ({ purpose: "conversation", application: "codex_app", provider: "github", model: "test-model", phase: "body", terminal_outcome: null, first_output_ms: null, ...patch });
const data = (requests = [], items = []) => ({ stream_performance: { active_requests: requests, tool_activity: { items } } });
const tool = state => ({ id: "tool-one", application: "claude_app", provider: "api_work", model: "tool-model", name: "read_file", state, expires_in_ms: 15000 });

test("motion defaults and removed preferences migrate while valid choices remain", () => {
  for (const saved of [undefined, "orbit", "weave", "busy", "speed", "halo", "grid", "rotary", "invalid"]) assert.equal(fixture(saved).el("tool-style").value, "clock");
  for (const saved of ["production", "clock", "assembly", "sorter", "gantry", "vinyl", "arm", "warehouse", "delivery", "loader", "robot", "pit-stop", "siege-tank", "random", "off"]) assert.equal(fixture(saved).el("tool-style").value, saved);
  const f = fixture();f.api.update(data([], [tool("waiting")]), { live: true });
  for (const style of ["production", "clock", "assembly", "sorter", "gantry", "vinyl", "arm", "warehouse", "delivery", "loader", "robot", "pit-stop", "siege-tank"]) {
    f.style(style);const before = f.draws;f.advance(50);assert.ok(f.draws > before);assert.equal(f.saved, style);
    assert.equal(f.el("tool-state").textContent, "tool_waiting:1");
  }
  f.style("off");assert.equal(f.frames.size, 0);assert.equal(f.el("tool-state").textContent, "tool_waiting:1");
});
test("random visits each style during a long round and off collapses while keeping calls accessible", () => {
  const f = fixture("random");
  f.api.update(data([request()]), { live: true });
  const dwell = { arm: 7200, assembly: 2800, clock: 1800, delivery: 9600, gantry: 2800, loader: 8100, "pit-stop": 11000,
    production: 2800, robot: 1800, "siege-tank": 6500, sorter: 4400, vinyl: 22160, warehouse: 13200 };
  const stage = f.el("tool-stage");
  const visited = new Set();
  for (let index = 0; index < Object.keys(dwell).length - 1; index++) {
    const style = stage.dataset.style;
    visited.add(style);
    f.advance(dwell[style] - 1);
    assert.equal(stage.dataset.style, style);
    f.advance(1);
    assert.notEqual(stage.dataset.style, style);
  }
  const finalStyle = stage.dataset.style;
  visited.add(finalStyle);
  f.advance(dwell[finalStyle] + 1);
  assert.equal(stage.dataset.style, finalStyle);
  assert.deepEqual([...visited].sort(), Object.keys(dwell));
  f.api.update(data(), { live: true });
  assert.equal(f.frames.size, 0);
  f.api.update(data([request()]), { live: true });
  f.motion.matches = true;f.listeners.get("motion")();
  const still = f.el("tool-stage").dataset.style;
  f.advance(3600);
  assert.equal(f.el("tool-stage").dataset.style, still);
  f.style("off");
  assert.equal(f.el("tool-activity-content").hidden, true);
  assert.equal(f.el("tool-disclosure")["aria-expanded"], "false");
  f.el("tool-disclosure").listeners.get("click")();
  assert.equal(f.el("tool-activity-content").hidden, false);
  assert.equal(f.frames.size, 0);
  assert.equal(f.el("tool-state").textContent, "tool_processing:1");
  assert.equal(fixture("off").el("tool-activity-content").hidden, true);
});
test("dedicated renderers load only on selection and a late load cannot animate a disabled style", () => {
  for (const style of ["arm", "delivery", "loader", "robot", "pit-stop", "siege-tank", "vinyl"]) {
    const f = fixture("production", { deferLoad: true });
    f.api.update(data([request()]), { live: true });
    assert.deepEqual(f.downloads.map(item => item.src), ["http://127.0.0.1/tool-activity-machines.js?v=fixture"]);
    f.style(style);
    assert.equal(f.downloads[1].src, `http://127.0.0.1/tool-activity-${style}.js?v=fixture`);
    f.style("off");
    for (const script of f.downloads) script.listeners.get("load")();
    assert.equal(f.frames.size, 0);
    f.style(style);
    assert.equal(f.downloads.length, 2);
    assert.ok(f.frames.size);
    assert.equal(f.saved, style);
  }
});
test("agent activity follows real request phases and stops on terminal, diagnostic or disconnected evidence", () => {
  const f = fixture();f.api.update(data([request()]), { live: true });assert.equal(f.el("tool-state").textContent, "tool_processing:1");assert.ok(f.frames.size);
  f.api.update(data([request({ first_output_ms: 100, phase: "upstream_stream" })]), { live: true });assert.equal(f.el("tool-state").textContent, "tool_responding:1");
  for (const row of [request({ terminal_outcome: "cancelled" }), request({ purpose: "diagnostic" }), request({ phase: "unrecognized" })]) {
    f.api.update(data([row]), { live: true });assert.equal(f.frames.size, 0);assert.equal(f.el("tool-state").textContent, "tool_idle:0");
  }
  f.api.update(data([request()]));f.advance(6000);assert.equal(f.frames.size, 0);assert.equal(f.el("tool-state").textContent, "flow_status_unknown:0");
  f.api.update(data([request()], [tool("returned")]), { live: true });f.api.unavailable();assert.equal(f.frames.size, 0);
});
test("pending calls take precedence and actual returned results hand back to an active request", () => {
  const f = fixture();f.api.update(data([request({ first_output_ms: 100 })], [tool("waiting")]), { live: true });
  assert.equal(f.el("tool-state").textContent, "tool_waiting:1");assert.match(f.el("tool-context").textContent, /tool-model/);
  f.api.update(data([request({ first_output_ms: 100 })], [tool("returned")]), { live: true });
  assert.equal(f.el("tool-state").textContent, "tool_responding:1");assert.match(f.el("tool-context").textContent, /test-model/);
  for (const state of ["returned", "failed", "cancelled", "unknown"]) {
    f.api.update(data([], [tool(state)]), { live: true });assert.equal(f.frames.size, 0);assert.equal(f.el("tool-cursor").hidden, true);
  }
});
test("hidden, offscreen and reduced motion pause every style without changing its state text", () => {
  const f = fixture();f.api.update(data([request()]), { live: true });
  for (const style of ["production", "clock", "assembly", "sorter", "gantry", "vinyl", "arm", "warehouse", "delivery", "loader", "robot", "pit-stop", "siege-tank"]) {
    f.style(style);f.motion.matches = true;f.listeners.get("motion")();assert.equal(f.frames.size, 0);
    f.motion.matches = false;f.listeners.get("motion")();assert.ok(f.frames.size);
    f.intersect(false);assert.equal(f.frames.size, 0);f.intersect(true);assert.ok(f.frames.size);
    f.document.visibilityState = "hidden";f.listeners.get("visibilitychange")();assert.equal(f.frames.size, 0);
    f.document.visibilityState = "visible";f.listeners.get("visibilitychange")();assert.ok(f.frames.size);
    assert.equal(f.el("tool-state").textContent, "tool_processing:1");
  }
});

test("video compositor skips redundant texSubImage2D on unchanged video frame time and retries failed poster", async () => {
  const requests = [], painted = [], poster = { width: 1120, height: 880 };
  let posterAttempts = 0, uploads = 0, draws = 0, revoked = [];
  const listeners = new Map();
  const video = { readyState: 2, videoWidth: 1680, videoHeight: 880, currentTime: 1.25, addEventListener() {}, play() { return Promise.resolve(); }, pause() {} };
  const gl = {
    getProgramParameter: () => true, isContextLost: () => false,
    texSubImage2D() { uploads++; }, drawArrays() { draws++; },
  };
  for (const method of ["createProgram", "createShader", "shaderSource", "compileShader", "attachShader", "deleteShader", "linkProgram", "useProgram",
    "bindBuffer", "createBuffer", "bufferData", "getAttribLocation", "enableVertexAttribArray", "vertexAttribPointer", "bindTexture", "createTexture",
    "texParameteri", "viewport", "texImage2D"]) gl[method] = () => {};
  const surface = { getContext: () => gl };
  class BlobURL extends URL {
    static createObjectURL() { return "blob:fixture-video"; }
    static revokeObjectURL(url) { revoked.push(url); }
  }
  const context = {
    document: { currentScript: { src: "http://127.0.0.1/tool-activity-robot.js?v=fixture" }, createElement: tag => tag === "video" ? video : surface },
    URL: BlobURL, createImageBitmap: async () => poster,
    addEventListener(type, fn) { listeners.set(type, fn); },
    fetch(url) {
      requests.push(url.href);
      if (url.pathname.endsWith(".webp") && ++posterAttempts === 1) return Promise.reject(new Error("transient poster error"));
      return Promise.resolve({ ok: true, blob: async () => ({}) });
    },
  };
  runInNewContext(videoScript, context);
  const draw = context.ccdxToolRobot({ setTransform() {}, drawImage(frame) { painted.push(frame); } }, () => {});
  await new Promise(setImmediate);
  assert.equal(posterAttempts, 1);
  draw.setPlaying(true);
  await new Promise(setImmediate);
  assert.equal(posterAttempts, 2);
  draw("robot", { time: 1, width: 576, height: 360, dpr: 2 });
  draw("robot", { time: 1.03, width: 576, height: 360, dpr: 2 });
  assert.equal(uploads, 1);
  assert.equal(draws, 1);
  video.currentTime = 1.5;
  draw("robot", { time: 1.25, width: 576, height: 360, dpr: 2 });
  assert.equal(uploads, 2);
  assert.equal(draws, 2);
  listeners.get("pagehide")();
  assert.deepEqual(revoked, ["blob:fixture-video"]);
  assert.equal(video.src, "");
});

test("renderer script load failure clears pending slot so reselecting retries", () => {
  const f = fixture("production", { deferLoad: true });
  f.api.update(data([request()]), { live: true });
  f.style("arm");
  assert.equal(f.downloads.length, 2);
  f.downloads[1].listeners.get("error")();
  f.style("production");
  f.style("arm");
  assert.equal(f.downloads.length, 3);
  assert.equal(f.downloads[2].src, "http://127.0.0.1/tool-activity-arm.js?v=fixture");
});

test("procedural activity renderers share ccdxToolGfx and draw every style without errors", () => {
  const noop = () => {};
  const makeCanvas = () => {
    const canvas = { width: 320, height: 220 };
    const ctx = {
      canvas,
      setTransform: noop, clearRect: noop, save: noop, restore: noop, translate: noop, scale: noop, transform: noop, rotate: noop,
      beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop, arc: noop, ellipse: noop, quadraticCurveTo: noop, bezierCurveTo: noop,
      fill: noop, stroke: noop, fillRect: noop, strokeRect: noop, drawImage: noop, fillText: noop, setLineDash: noop, clip: noop, rect: noop,
      createRadialGradient: () => ({ addColorStop: noop }),
      createLinearGradient: () => ({ addColorStop: noop }), createConicGradient: () => ({ addColorStop: noop }),
      getImageData: () => ({ data: new Uint8ClampedArray([100, 120, 140, 255]) }),
      createImageData: (w,h) => ({ data: new Uint8ClampedArray(w*h*4) }), putImageData: noop,
    };
    canvas.getContext = kind => kind === "2d" ? ctx : null;
    return canvas;
  };
  class Path2D { arc = noop; moveTo = noop; lineTo = noop; closePath = noop; rect = noop; ellipse = noop; addPath = noop; quadraticCurveTo = noop; bezierCurveTo = noop; }
  let createdCanvases = 0;
  const sandbox = {
    document: { getElementById: () => null, createElement: () => { createdCanvases++;return makeCanvas(); } },
    Path2D, URL, performance: { now: () => 0 },
  };
  sandbox.globalThis = sandbox;
  runInNewContext(script, sandbox);
  assert.equal(createdCanvases, 0);
  for (const [file, fn, styles] of [
    ["../src/dashboard/tool-activity-machines.js", "ccdxToolMachines", ["production", "clock", "assembly", "sorter", "gantry"]],
    ["../src/dashboard/tool-activity-arm.js", "ccdxToolArm", ["arm"]],
    ["../src/dashboard/tool-activity-warehouse.js", "ccdxToolWarehouse", ["warehouse"]],
    ["../src/dashboard/tool-activity-delivery.js", "ccdxToolDelivery", ["delivery"]],
    ["../src/dashboard/tool-activity-loader.js", "ccdxToolLoader", ["loader"]],
    ["../src/dashboard/tool-activity-vinyl.js", "ccdxToolVinyl", ["vinyl"]],
    ["../src/dashboard/tool-activity-siege-tank.js", "ccdxToolSiegeTank", ["siege-tank"]],
  ]) {
    runInNewContext(readFileSync(new URL(file, import.meta.url), "utf8"), sandbox);
    const draw = sandbox[fn](makeCanvas().getContext("2d"));
    for (const style of styles) draw(style, { time: 1.5, width: 320, height: 220, dpr: 1, ink: "#224466", surface: "#ffffff" });
    if (fn === "ccdxToolSiegeTank") draw("siege-tank", { time: 3.74, width: 320, height: 220, dpr: 1.5, ink: "#dddddd", surface: "#222222" });
  }
  assert.ok(sandbox.ccdxToolGfx);
});

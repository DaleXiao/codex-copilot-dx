import assert from "node:assert/strict";
import { comparePerformancePairs } from "./privacy-performance-analysis.mjs";

export async function checkToolActivity({ page, codex, metrics, performanceCheck = false, advanceToolClock }) {
  await page.evaluate(() => {
    window.__toolFrames = [];window.__toolFrameCount = 0;
    const original = window.requestAnimationFrame;
    window.requestAnimationFrame = callback => original.call(window, time => {
      const start = performance.now();try { return callback(time); } finally {
        window.__toolFrameCount++;window.__toolFrames.push(performance.now() - start);
        if (window.__toolFrames.length > 2000) window.__toolFrames.shift();
      }
    });
  });
  const baselineStyles = ["clock", "production", "assembly", "sorter", "gantry", "arm", "warehouse"];
  const styles = ["clock", "vinyl", ...baselineStyles.slice(1), "delivery", "loader", "robot", "pit-stop", "siege-tank"];
  const tankScriptRequested = () => performance.getEntriesByType("resource")
    .some(entry => new URL(entry.name).pathname === "/tool-activity-siege-tank.js");
  assert.equal(await page.evaluate(tankScriptRequested), false, "The tank renderer is lazy-loaded");
  assert.equal(await page.evaluate(() => typeof globalThis.ccdxToolArm), "undefined");
  assert.equal(await page.locator("#tool-style").inputValue(), "clock");
  assert.equal(await page.evaluate(() => typeof globalThis.ccdxToolVinyl), "undefined", "The turntable renderer is lazy-loaded");
  assert.deepEqual(await page.locator("#tool-style option").evaluateAll(options => options.map(option => option.value)), [...styles, "random", "off"]);
  const tracker = codex.begin("responses", { requestId: "tool-browser", application: "codex_app" });
  const complete = metrics.begin("responses");tracker.setProvider("github");tracker.setModel("tool-model");tracker.observeSession("d".repeat(64));
  tracker.upstreamStarted();tracker.firstOutput();tracker.observeToolOutput({ output: ["read_file", "search_files", "run_command"].map((name, i) => ({ type: "function_call", call_id: `tool-${i}`, name })) }, "responses");
  await page.locator("#tool-activity").scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelectorAll(".tool-entry").length === 3);
  tracker.terminal("completed");tracker.finish({ statusCode: 200 });complete({ statusCode: 200 });
  await page.waitForFunction(() => document.querySelector("#tool-state").textContent === "Waiting for tool results");
  const before = await page.evaluate(() => window.__toolFrameCount);await page.waitForTimeout(120);
  assert.ok(await page.evaluate(() => window.__toolFrameCount) > before, "Waiting activity animates without new model events");
  const subscriptionRequests = await page.evaluate(() => performance.getEntriesByType("resource").filter(row => row.name.includes("/_ccdx/activity")).length);
  for (const style of baselineStyles) {
    await page.selectOption("#tool-style", style);
    if (style === "warehouse") {
      await page.waitForFunction(() => typeof globalThis.ccdxToolWarehouse === "function");
    }
    if (style === "arm") {
      await page.waitForFunction(() => {
        const canvas = document.getElementById("tool-canvas");
        return typeof globalThis.ccdxToolArm === "function" &&
          canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.some((alpha, index) => index % 4 === 3 && alpha > 0);
      });
      assert.ok(await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 400;canvas.height = 275;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        const draw = globalThis.ccdxToolArm(context);
        const sample = time => {
          context.setTransform(1,0,0,1,0,0);
          context.clearRect(0,0,400,275);
          draw("arm", { time, width:400, height:275, dpr:1, ink:"#4c493e", surface:"#fbf5e6" });
          return context.getImageData(0,0,400,275).data;
        };
        for (const time of [4.2, 4.65, 5.2, 6.4, 13.8, 14.45]) {
          const before = sample(time), after = sample(time + .001);
          let changed = 0, visible = 0;
          for (let at = 0; at < before.length; at += 4) {
            if (before[at + 3] > 240) visible++;
            if (Math.abs(before[at] - after[at]) + Math.abs(before[at+1] - after[at+1]) +
              Math.abs(before[at+2] - after[at+2]) + Math.abs(before[at+3] - after[at+3]) > 54) changed++;
          }
          if (visible < 4000 || changed > 1600) return false;
        }
        return true;
      }), "The arm remains visible and continuous at nearby frames in both directions");
    }
    assert.equal(await page.locator("#tool-state").textContent(), "Waiting for tool results");
    assert.equal(await page.locator("#tool-stage").getAttribute("data-style"), style);
  }
  const performanceReceipt = {};
  if (performanceCheck) {
    const pairs = [], benchmarkStarted = Date.now();
    for (let pair = 0; pair < 20; pair++) {
      const result = {};
      for (const style of pair % 2 ? ["production", "off"] : ["off", "production"]) {
        await page.selectOption("#tool-style", style);
        const start = await page.evaluate(() => ({ sum: window.__toolFrames.reduce((a, b) => a + b, 0), length: window.__toolFrames.length }));
        await page.waitForTimeout(200);
        result[style] = await page.evaluate(start => ({ cpu_ms: window.__toolFrames.reduce((a, b) => a + b, 0) - start.sum, frames: window.__toolFrames.length - start.length }), start);
      }
      pairs.push(result);
    }
    const samples = await page.evaluate(() => window.__toolFrames.slice().sort((a, b) => a - b));
    const p95 = samples[Math.floor(samples.length * .95)] || 0;
    assert.ok(p95 <= 2, `Fixed-host animation callback p95 exceeded 2ms: ${p95}`);
    assert.ok(pairs.every(pair => pair.off.frames === 0), "Disabled style schedules no continuing animation frames");
    const comparison = comparePerformancePairs(pairs.map(pair => ({ before_ms: 200 + pair.off.cpu_ms, after_ms: 200 + pair.production.cpu_ms })), { tolerance: .025, absoluteToleranceMs: 5 });
    assert.equal(comparison.decision, "pass", "Paired callback overhead must stay within 5ms per 200ms window");
    Object.assign(performanceReceipt, { paired_samples: pairs, comparison, callback_p95_ms: p95, frame_budget_ms: 2 });
    console.log(JSON.stringify({tool_performance:performanceReceipt,elapsed_ms:Date.now()-benchmarkStarted,backend_states:codex.snapshot().tool_activity.items.map(row=>({state:row.state,expires_in_ms:row.expires_in_ms})),connection:await page.locator("#connection").textContent()}));
    assert.ok(pairs.every(pair=>pair.production.frames>0), "Visible active style must actually animate throughout the performance sample");
  }
  // Keep the existing paired performance workload ahead of the new modes.
  await page.selectOption("#tool-style", "vinyl");
  await page.waitForFunction(() => typeof globalThis.ccdxToolVinyl === "function" &&
    document.getElementById("tool-stage").dataset.style === "vinyl");
  assert.equal(await page.locator("#tool-state").textContent(), "Waiting for tool results");
  const vinylFrames = await page.evaluate(() => {
    const canvas = document.createElement("canvas");canvas.width = 450;canvas.height = 260;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const draw = globalThis.ccdxToolVinyl(context);
    function frame(time, ink, surface) {
      draw("vinyl", { time, width: canvas.width, height: canvas.height, dpr: 1, ink, surface });
      return context.getImageData(0, 0, canvas.width, canvas.height).data;
    }
    function changes(a, b) {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs(a[i]-b[i]) + Math.abs(a[i+1]-b[i+1]) + Math.abs(a[i+2]-b[i+2]) > 48) count++;
      }
      return count;
    }
    const light = ["#176b3a", "#ffffff"], dark = ["#a6f5a8", "#111a13"];
    const first = frame(0, ...light), track = frame(6, ...light), parked = frame(22.15, ...light);
    const mono = frame(6, "#dddddd", "#222222");
    return {
      followsGroove: changes(track, frame(12, ...light)) > 200,
      parksBeforeRestart: changes(first, parked) === 0 && changes(parked, frame(22.17, ...light)) === 0,
      changesTheme: changes(track, frame(6, ...dark)) > 10000,
      monochrome: mono.every((value, i) => i % 4 !== 0 || value === mono[i+1] && value === mono[i+2]),
    };
  });
  assert.deepEqual(vinylFrames, { followsGroove: true, parksBeforeRestart: true, changesTheme: true, monochrome: true });
  assert.equal(await page.evaluate(() => typeof globalThis.ccdxToolDelivery), "undefined", "The delivery renderer is lazy-loaded");
  await page.selectOption("#tool-style", "delivery");
  await page.waitForFunction(() => typeof globalThis.ccdxToolDelivery === "function" &&
    document.getElementById("tool-stage").dataset.style === "delivery");
  const deliveryFrames = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 450;canvas.height = 260;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const draw = globalThis.ccdxToolDelivery(context);
    const frame = (time, reducedMotion = false, ink = "#176b3a", surface = "#ffffff") => {
      draw("delivery", { time, reducedMotion, width: canvas.width, height: canvas.height, dpr: 1, ink, surface });
      return context.getImageData(0, 0, canvas.width, canvas.height).data;
    };
    const changes = (before, after) => before.some((value, index) => value !== after[index]);
    const start = frame(0), bend = frame(1.3);
    const mono = frame(1.3, false, "#dddddd", "#222222");
    const still = frame(0, true);
    return {
      moves: changes(start, bend),
      sameLoopFrame: !changes(start, frame(9.6)),
      sameReducedFrame: !changes(still, frame(5, true)),
      monochrome: mono.every((value, i) => i % 4 !== 0 || value === mono[i+1] && value === mono[i+2]),
    };
  });
  assert.deepEqual(deliveryFrames, { moves: true, sameLoopFrame: true, sameReducedFrame: true, monochrome: true });
  await page.selectOption("#tool-style", "loader");
  await page.waitForFunction(() => typeof globalThis.ccdxToolLoader === "function" &&
    document.getElementById("tool-stage").dataset.style === "loader");
  assert.equal(await page.locator("#tool-state").textContent(), "Waiting for tool results");
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource")
    .some(entry => /\/tool-activity-(?:robot|pit-stop)\.(?:webp|mp4)$/.test(new URL(entry.name).pathname))), false);
  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      if (this instanceof HTMLVideoElement && this.src.startsWith("blob:")) window.__activityVideo = this;
      return play.apply(this, args);
    };
  });
  await page.selectOption("#tool-style", "robot");
  await page.waitForFunction(() => {
    const canvas = document.getElementById("tool-canvas");
    return typeof globalThis.ccdxToolRobot === "function" &&
      canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.some((alpha, index) => index % 4 === 3 && alpha > 0);
  });
  assert.equal(await page.locator("#tool-stage").getAttribute("data-style"), "robot");
  if (await page.evaluate(() => Boolean(document.createElement("video").canPlayType('video/mp4; codecs="avc1.640028"')
    && document.createElement("canvas").getContext("webgl")))) {
    await page.waitForFunction(() => window.__activityVideo?.currentTime > 0.12);
    assert.equal(await page.evaluate(() => window.__activityVideo.videoWidth), 1680);
    await page.waitForFunction(() => {
      const canvas = document.getElementById("tool-canvas"), context = canvas.getContext("2d");
      const scale = Math.min(canvas.width / 1600, canvas.height / 1000);
      const x = (canvas.width - 1600 * scale) / 2, y = (canvas.height - 1000 * scale) / 2;
      const alpha = (u, v) => context.getImageData(Math.floor(x + u * scale), Math.floor(y + v * scale), 1, 1).data[3];
      return alpha(235, 110) <= 8 && alpha(800, 540) >= 240;
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => document.getElementById("tool-activity").dataset.paused === "true" && window.__activityVideo.paused,
      undefined, { polling: 50 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.waitForFunction(() => !window.__activityVideo.paused, undefined, { polling: 50 });
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.selectOption("#tool-style", "pit-stop");
  const hasRedCar = () => {
    const canvas = document.getElementById("tool-canvas");
    const { width, height } = canvas;
    const data = canvas.getContext("2d").getImageData(0, 0, width, height).data;
    let red = 0;
    for (let index = 0; index < data.length; index += 4) {
      if (data[index] > 140 && data[index] > data[index + 1] * 1.65 && data[index] > data[index + 2] * 1.55 && data[index + 3] > 225) red++;
    }
    return red > width * height * .004 && data[3] === 0;
  };
  await page.waitForFunction(hasRedCar);
  assert.equal(await page.locator("#tool-activity").getAttribute("data-paused"), "true");
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource")
    .some(entry => new URL(entry.name).pathname === "/tool-activity-pit-stop.mp4")), false);
  const appearance = await page.evaluate(() => globalThis.ccdxDashboardTheme.snapshot());
  for (const palette of ["green", "klein", "pink", "mono", "paper"]) {
    for (const theme of ["light", "dark"]) {
      await page.evaluate(values => globalThis.ccdxDashboardTheme.preview(values), { palette, theme });
      assert.equal(await page.evaluate(hasRedCar), true, `Red F1 body and transparency in ${palette} ${theme}`);
    }
  }
  await page.evaluate(values => globalThis.ccdxDashboardTheme.preview(values), appearance);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  if (await page.evaluate(() => Boolean(document.createElement("video").canPlayType('video/mp4; codecs="avc1.640028"')
    && document.createElement("canvas").getContext("webgl")))) {
    await page.waitForFunction(() => window.__activityVideo?.videoWidth === 1920
      && window.__activityVideo.videoHeight === 640 && window.__activityVideo.currentTime > .2);
    await page.waitForFunction(hasRedCar);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => window.__activityVideo.paused && document.getElementById("tool-activity").dataset.paused === "true",
      undefined, { polling: 50 });
    await page.waitForFunction(hasRedCar);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.waitForFunction(() => !window.__activityVideo.paused, undefined, { polling: 50 });
  }
  await page.selectOption("#tool-style", "siege-tank");
  await page.waitForFunction(() => typeof globalThis.ccdxToolSiegeTank === "function");
  assert.equal(await page.evaluate(tankScriptRequested), true);
  assert.equal(await page.locator("#tool-state").textContent(), "Waiting for tool results");
  const tankFrames = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 360;canvas.height = 174;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const fillStyle = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, "fillStyle");
    let invalidFillStyles = 0;
    Object.defineProperty(context, "fillStyle", {
      get() { return fillStyle.get.call(this); },
      set(value) {
        if (typeof value === "string" && !CSS.supports("color", value)) invalidFillStyles++;
        fillStyle.set.call(this, value);
      },
    });
    const draw = globalThis.ccdxToolSiegeTank(context);
    const sample = (time, surface, reducedMotion = false, ink = "#93b7ca") => {
      context.clearRect(0, 0, canvas.width, canvas.height);
      draw("siege-tank", { time, width:canvas.width, height:canvas.height, dpr:1, ink, surface, reducedMotion });
      return context.getImageData(0, 0, canvas.width, canvas.height).data;
    };
    const moving = sample(.4, "#111a13");
    const retracted = sample(2.82, "#111a13");
    const deployed = sample(3.42, "#111a13");
    const fired = sample(3.70, "#111a13");
    const light = sample(3.42, "#ffffff");
    const mono = sample(3.42, "#222222", false, "#dddddd");
    const monoLight = sample(0, "#f7f7f7", false, "#494949");
    const still = sample(3.70, "#111a13", true);
    const count = (pixels, test) => {
      let total = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i+3] > 240 && test(pixels[i], pixels[i+1], pixels[i+2])) total++;
      }
      return total;
    };
    const blue = (r,g,b) => b > 75 && b > r + 15 && b > g + 5;
    const warm = (r,g,b) => r > 195 && r > b + 24 && g > b + 10;
    const changed = (a,b) => a.some((value, index) => value !== b[index]);
    return {
      steelBlueArmor: count(deployed, blue) > 400 && count(light, blue) > 400,
      deployedBraces: changed(moving, retracted),
      telescoping: changed(retracted, deployed) && !changed(deployed, sample(3.58, "#111a13")),
      firingFrame: count(fired, warm) > count(deployed, warm),
      reducedMotion: !changed(still, deployed) && !changed(still, sample(.4, "#111a13", true)),
      themedPlatform: changed(deployed, light),
      monochrome: count(mono, (r,g,b) => r!==g || r!==b) === 0
        && count(monoLight, (r,g,b) => r!==g || r!==b) === 0,
      invalidFillStyles,
    };
  });
  assert.deepEqual(tankFrames, {
    steelBlueArmor: true, deployedBraces: true, telescoping: true, firingFrame: true, reducedMotion: true, themedPlatform: true,
    monochrome: true, invalidFillStyles: 0,
  });
  await page.locator("#tool-style").evaluate(select => {
    // Use the short clock scene for the browser switch check. The unit test
    // exercises the full dwell time for each style, including vinyl.
    const random = Math.random;
    try {
      Math.random = () => .99999;
      select.value = "random";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    } finally { Math.random = random; }
  });
  assert.equal(await page.locator("#tool-stage").getAttribute("data-style"), "clock");
  await page.waitForFunction(() => document.querySelector("#tool-stage").dataset.style === "vinyl");
  assert.equal(await page.locator("#tool-style").inputValue(), "random");
  await page.selectOption("#tool-style", "off");
  assert.equal(await page.locator("#tool-disclosure").getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("#tool-activity-content").isVisible(), false);
  await page.locator("#tool-disclosure").click();
  assert.equal(await page.locator("#tool-state").isVisible(), true);
  assert.equal(await page.locator("#tool-canvas").isVisible(), false);
  await page.selectOption("#tool-style", "assembly");
  await page.emulateMedia({ reducedMotion: "reduce" });await page.waitForTimeout(80);
  const reduced = await page.evaluate(() => window.__toolFrameCount);await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__toolFrameCount), reduced);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator("#language-toggle").click();
  await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
  assert.equal(await page.locator("#tool-state").textContent(), "等待工具返回");
  assert.deepEqual(await page.locator(".tool-name").allTextContents(), ["运行命令", "搜索文件", "读取文件"]);
  const next = codex.begin("responses", { requestId: "tool-results", application: "codex_app" });next.observeSession("d".repeat(64));
  next.observeToolInput({ input: [0, 1, 2].map(i => ({ type: "function_call_output", call_id: `tool-${i}`, output: "not retained" })) }, "responses");next.terminal("completed");next.finish({ statusCode: 200 });
  await page.waitForFunction(() => document.querySelector("#tool-state").textContent === "工具结果已返回");
  assert.equal(await page.locator("#tool-cursor").isVisible(), false);
  const stopped = await page.evaluate(() => window.__toolFrameCount);await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => window.__toolFrameCount), stopped, "Completed tools stop drawing as soon as they complete");
  const expiring = codex.begin("responses", { requestId: "tool-expiring", application: "codex_app" });
  expiring.setProvider("github");expiring.setModel("tool-model");expiring.observeSession("e".repeat(64));
  expiring.observeToolOutput({ type: "function_call", call_id: "expiring-call", name: "read_file" }, "responses");expiring.terminal("completed");expiring.finish({ statusCode: 200 });
  await page.waitForFunction(() => document.querySelector('#tool-state').textContent === '等待工具返回');
  advanceToolClock(89900);
  await page.waitForFunction(() => document.querySelector('#tool-state').textContent === '状态待更新');
  const stale = await page.evaluate(() => window.__toolFrameCount);await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__toolFrameCount), stale, 'Expired evidence does not remain animated');
  await page.setViewportSize({ width: 320, height: 900 });
  assert.ok(await page.locator("#tool-activity").evaluate(el => el.scrollWidth <= el.clientWidth));
  for (const style of styles) {
    await page.selectOption("#tool-style", style);
    assert.ok(await page.locator("#tool-activity").evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await page.setViewportSize({ width: 1280, height: 1000 });
  const agent = codex.begin("responses", { requestId: "agent-browser", application: "codex_app" });agent.setProvider("github");agent.setModel("agent-model");
  await page.waitForFunction(() => document.querySelector('#tool-state').textContent === '正在处理请求');
  agent.upstreamStarted();agent.firstOutput();
  await page.waitForFunction(() => document.querySelector('#tool-state').textContent === '正在生成回复');
  for (const style of styles) {
    await page.selectOption("#tool-style", style);const before = await page.evaluate(() => window.__toolFrameCount);await page.waitForTimeout(100);
    assert.ok(await page.evaluate(() => window.__toolFrameCount) > before);
  }
  await page.selectOption("#tool-style", "off");
  assert.equal(await page.locator("#tool-state").isVisible(), false);
  await page.locator("#tool-disclosure").click();
  assert.equal(await page.locator("#tool-state").isVisible(), true);
  const disabled = await page.evaluate(() => window.__toolFrameCount);await page.waitForTimeout(100);assert.equal(await page.evaluate(() => window.__toolFrameCount), disabled);
  agent.terminal("cancelled");agent.finish({ aborted: true });await page.waitForFunction(() => document.querySelector('#tool-state').textContent === '状态待更新');
  for (const style of styles) {
    await page.selectOption("#tool-style", style);const before = await page.evaluate(() => window.__toolFrameCount);await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.__toolFrameCount), before, 'Terminal requests leave no continuing animation');
  }
  await page.locator("#language-toggle").click();await page.selectOption("#tool-style", "sorter");
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource").filter(row => row.name.includes("/_ccdx/activity")).length), subscriptionRequests, "Styles reuse the existing activity subscription");
  return { styles: styles.length, agent_phases: true, parallel_tools: 3, genuine_results: true, stopped: true, reduced_motion: true, small_screen: true, ...performanceReceipt };
}

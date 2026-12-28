import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  autoReviewModelPreference,
  autoReviewPreference,
  decodedBodyLimitPreference,
  readUserSettings,
  savedAutoReviewModel,
  savedTerminalAnimationTheme,
  responseHistoryLimitPreference,
  terminalAnimationPreference,
  userSettingsPath,
  writeAutoReviewModel,
  writeDecodedBodyLimitMib,
  writeTerminalAnimationTheme,
  writeResponseHistoryLimitMib,
} from "../src/user-settings.mjs";

test("user settings: review model and bound effort save together and resolve with one file read", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-review-effort-"));
  const options = { env: {}, home };
  const filePath = userSettingsPath(options);
  try {
    writeTerminalAnimationTheme("twin", options);
    writeAutoReviewModel("", { ...options, reasoningEffort: "high" });
    assert.deepEqual(readUserSettings(options), {
      terminal_animation: "twin", auto_review_reasoning: { model: "gpt-6.1-sol", effort: "high" },
    });
    const originalRead = fs.openSync;
    let reads = 0;
    fs.openSync = function (target, ...args) { if (target === filePath) reads += 1; return originalRead.call(this, target, ...args); };
    try {
      assert.deepEqual(autoReviewPreference(options), { model: "gpt-6.1-sol", source: "default", reasoningEffort: "high" });
      assert.equal(reads, 1);
    } finally { fs.openSync = originalRead; }
    assert.deepEqual(autoReviewPreference({ env: { CCDX_AUTO_REVIEW_MODEL: "gpt-5.5" }, home }), {
      model: "gpt-5.5", source: "environment", reasoningEffort: undefined,
    });
    writeAutoReviewModel("gpt-5.5", options);
    assert.equal(readUserSettings(options).auto_review_reasoning, undefined);
    writeAutoReviewModel("gpt-5.5", { ...options, reasoningEffort: "none" });
    assert.equal(autoReviewPreference(options).reasoningEffort, "none");
    writeAutoReviewModel("gpt-5.5", { ...options, reasoningEffort: null });
    assert.equal(autoReviewPreference(options).reasoningEffort, null);
    assert.equal(readUserSettings(options).terminal_animation, "twin");
    if (process.platform !== "win32") assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("user settings: malformed review effort does not suppress valid preferences or permit writes", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-review-invalid-"));
  const options = { env: {}, home };
  const filePath = userSettingsPath(options);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    for (const value of [null, "high", [], { model: "", effort: "low" }, { model: "gpt-6.1-sol", effort: "future" }]) {
      const original = JSON.stringify({ auto_review_model: "gpt-5.5", terminal_animation: "twin", auto_review_reasoning: value });
      fs.writeFileSync(filePath, original);
      assert.deepEqual(readUserSettings(options), { auto_review_model: "gpt-5.5", terminal_animation: "twin" });
      assert.throws(() => writeAutoReviewModel("", { ...options, reasoningEffort: "low" }), /auto_review_reasoning/);
      assert.equal(fs.readFileSync(filePath, "utf8"), original);
    }
    assert.throws(() => writeAutoReviewModel("gpt-5.5", { ...options, reasoningEffort: "future" }), /reasoning effort is invalid/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("user settings: honors XDG_CONFIG_HOME and stores model changes atomically", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "xdg") };
  const filePath = userSettingsPath({ env, home });

  assert.equal(filePath, path.join(home, "xdg", "codex-copilot-dx", "config.json"));
  assert.equal(writeAutoReviewModel("gpt-5.6-terra", { env, home }).changed, true);
  assert.equal(savedAutoReviewModel({ env, home }), "gpt-5.6-terra");
  if (process.platform !== "win32") assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  assert.equal(writeAutoReviewModel("gpt-5.6-terra", { env, home }).changed, false);
  assert.equal(writeAutoReviewModel("", { env, home }).changed, true);
  assert.equal(savedAutoReviewModel({ env, home }), "");
});

test("user settings: stores a bounded history-cache limit with environment precedence", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-cache-"));
  try {
    assert.deepEqual(responseHistoryLimitPreference({ env: {}, home }), {
      bytes: 64 * 1024 * 1024, mib: 64, source: "default",
    });
    assert.equal(writeResponseHistoryLimitMib(128, { env: {}, home }).changed, true);
    assert.deepEqual(responseHistoryLimitPreference({ env: {}, home }), {
      bytes: 128 * 1024 * 1024, mib: 128, source: "settings",
    });
    assert.deepEqual(responseHistoryLimitPreference({ env: { CCDX_RESPONSE_HISTORY_MAX_BYTES: "33554432" }, home }), {
      bytes: 32 * 1024 * 1024, source: "environment",
    });
    assert.throws(() => writeResponseHistoryLimitMib(8, { env: {}, home }), /16 to 1024 MiB/);
    assert.throws(() => writeResponseHistoryLimitMib(2048, { env: {}, home }), /16 to 1024 MiB/);
    assert.equal(readUserSettings({ env: {}, home }).response_history_max_mib, 128);
    assert.equal(writeResponseHistoryLimitMib(null, { env: {}, home }).changed, true);
    assert.deepEqual(readUserSettings({ env: {}, home }), {});
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("user settings: decoded-body limit is bounded, atomic, and preserves other preferences", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-body-"));
  const env = {};
  try {
    writeAutoReviewModel("gpt-5.6-sol", { env, home });
    assert.deepEqual(decodedBodyLimitPreference({ env, home }), {
      bytes: 128 * 1024 * 1024, mib: 128, source: "default",
    });
    assert.equal(writeDecodedBodyLimitMib(256, { env, home }).changed, true);
    assert.equal(writeDecodedBodyLimitMib(256, { env, home }).changed, false);
    if (process.platform !== "win32") assert.equal(fs.statSync(userSettingsPath({ env, home })).mode & 0o777, 0o600);
    assert.deepEqual(decodedBodyLimitPreference({ env, home }), {
      bytes: 256 * 1024 * 1024, mib: 256, source: "settings",
    });
    assert.deepEqual(decodedBodyLimitPreference({ env: { CCDX_MAX_DECODED_BODY_BYTES: "201326592" }, home }), {
      bytes: 192 * 1024 * 1024, source: "environment",
    });
    for (const value of [64, 513, 1.5]) {
      assert.throws(() => writeDecodedBodyLimitMib(value, { env, home }), /128 to 512 MiB/);
    }
    assert.equal(writeDecodedBodyLimitMib(null, { env, home }).changed, true);
    assert.deepEqual(readUserSettings({ env, home }), { auto_review_model: "gpt-5.6-sol" });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("user settings: invalid decoded-body preference is ignored at runtime and blocks writes", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-body-invalid-"));
  const env = {};
  const filePath = userSettingsPath({ env, home });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ decoded_body_limit_mib: 1024, auto_review_model: "gpt-5.6-sol" }));
  try {
    assert.deepEqual(readUserSettings({ env, home }), { auto_review_model: "gpt-5.6-sol" });
    assert.equal(decodedBodyLimitPreference({ env, home }).source, "default");
    assert.throws(() => writeDecodedBodyLimitMib(256, { env, home }), /decoded_body_limit_mib/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("user settings: malformed cache limits do not suppress unrelated runtime preferences", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-cache-invalid-"));
  const filePath = userSettingsPath({ env: {}, home });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({
    response_history_max_mib: 8,
    auto_review_model: "gpt-5.6-sol",
    terminal_animation: "twin",
  }));
  try {
    assert.deepEqual(readUserSettings({ env: {}, home }), {
      auto_review_model: "gpt-5.6-sol", terminal_animation: "twin",
    });
    assert.equal(responseHistoryLimitPreference({ env: {}, home }).source, "default");
    assert.throws(() => readUserSettings({ env: {}, home, strict: true }), /response_history_max_mib/);
    assert.throws(() => writeResponseHistoryLimitMib(128, { env: {}, home }), /Invalid ccdx settings/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("user settings: environment override wins over saved model and default", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-precedence-"));
  writeAutoReviewModel("gpt-5.6-luna", { env: {}, home });

  assert.deepEqual(autoReviewModelPreference({ env: {}, home }), {
    model: "gpt-5.6-luna",
    source: "settings",
  });
  assert.deepEqual(autoReviewModelPreference({ env: { CCDX_AUTO_REVIEW_MODEL: " gpt-5.6-sol " }, home }), {
    model: "gpt-5.6-sol",
    source: "environment",
  });
  assert.deepEqual(autoReviewModelPreference({ env: {}, home: path.join(home, "missing") }), {
    model: "gpt-6.1-sol",
    source: "default",
  });
});

test("user settings: runtime ignores malformed files while writes fail safely", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-invalid-"));
  const filePath = userSettingsPath({ env: {}, home });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "{broken");

  assert.deepEqual(readUserSettings({ env: {}, home }), {});
  assert.deepEqual(autoReviewModelPreference({ env: {}, home }), {
    model: "gpt-6.1-sol",
    source: "default",
  });
  assert.throws(
    () => writeAutoReviewModel("gpt-5.6-sol", { env: {}, home }),
    /Invalid ccdx settings/,
  );
  assert.throws(
    () => writeTerminalAnimationTheme("twin", { env: {}, home }),
    /Invalid ccdx settings/,
  );
  assert.equal(fs.readFileSync(filePath, "utf8"), "{broken");
});

test("user settings: upgrading the default preserves an existing GPT-5.5 selection", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-legacy-review-"));
  const options = { env: {}, home };
  const filePath = userSettingsPath(options);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const original = JSON.stringify({ auto_review_model: "gpt-5.5", untouched: 42 });
  fs.writeFileSync(filePath, original);
  try {
    assert.deepEqual(autoReviewModelPreference(options), { model: "gpt-5.5", source: "settings" });
    assert.equal(fs.readFileSync(filePath, "utf8"), original);
    assert.deepEqual(autoReviewModelPreference({ env: { CCDX_AUTO_REVIEW_MODEL: "gpt-6.1-sol" }, home }), {
      model: "gpt-6.1-sol", source: "environment",
    });
    assert.equal(fs.readFileSync(filePath, "utf8"), original);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("user settings: stores animation choices, preserves other keys, and clears the default", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-animation-"));
  const env = {};
  const filePath = userSettingsPath({ env, home });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify({
    auto_review_model: "gpt-5.6-sol",
    future_setting: { enabled: true },
  }, null, 2)}\n`, { mode: 0o600 });

  assert.deepEqual(terminalAnimationPreference({ env, home }), {
    theme: "comet",
    source: "default",
  });
  assert.equal(writeTerminalAnimationTheme("twin", { env, home }).changed, true);
  assert.equal(savedTerminalAnimationTheme({ env, home }), "twin");
  assert.deepEqual(terminalAnimationPreference({ env, home }), {
    theme: "twin",
    source: "settings",
  });
  assert.deepEqual(readUserSettings({ env, home }), {
    auto_review_model: "gpt-5.6-sol",
    future_setting: { enabled: true },
    terminal_animation: "twin",
  });
  if (process.platform !== "win32") assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);

  assert.equal(writeTerminalAnimationTheme("comet", { env, home }).changed, true);
  assert.equal(savedTerminalAnimationTheme({ env, home }), "");
  assert.deepEqual(readUserSettings({ env, home }), {
    auto_review_model: "gpt-5.6-sol",
    future_setting: { enabled: true },
  });
  assert.equal(writeTerminalAnimationTheme("comet", { env, home }).changed, false);
});

test("user settings: invalid animation settings preserve valid runtime settings and block all writes", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-animation-invalid-"));
  const env = {};
  const filePath = userSettingsPath({ env, home });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const invalid = `${JSON.stringify({
    auto_review_model: "gpt-5.6-luna",
    terminal_animation: "braille-comet",
    untouched: true,
  }, null, 2)}\n`;
  fs.writeFileSync(filePath, invalid);

  assert.deepEqual(readUserSettings({ env, home }), {
    auto_review_model: "gpt-5.6-luna",
    untouched: true,
  });
  assert.deepEqual(autoReviewModelPreference({ env, home }), {
    model: "gpt-5.6-luna",
    source: "settings",
  });
  assert.deepEqual(terminalAnimationPreference({ env, home }), {
    theme: "comet",
    source: "default",
  });
  assert.throws(
    () => readUserSettings({ env, home, strict: true }),
    /terminal_animation must be one of: comet, twin, shuttle, chase, mirror, pulse, stack, relay, split/,
  );
  assert.throws(
    () => writeTerminalAnimationTheme("pulse", { env, home }),
    /Invalid ccdx settings/,
  );
  assert.throws(
    () => writeAutoReviewModel("gpt-5.6-sol", { env, home }),
    /Invalid ccdx settings/,
  );
  assert.throws(
    () => writeTerminalAnimationTheme("unknown", { env, home }),
    /Terminal animation must be one of/,
  );
  assert.equal(fs.readFileSync(filePath, "utf8"), invalid);
});

test("user settings: retired Braille falls back without blocking settings reads or writes", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-retired-animation-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { env: {}, home };
  const filePath = userSettingsPath(options);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const original = JSON.stringify({ terminal_animation: "braille", auto_review_model: "gpt-5.6-sol", untouched: 42 });
  fs.writeFileSync(filePath, original);

  assert.deepEqual(terminalAnimationPreference(options), { theme: "comet", source: "default" });
  assert.equal(savedTerminalAnimationTheme(options), "");
  assert.equal(savedAutoReviewModel(options), "gpt-5.6-sol");
  assert.deepEqual(readUserSettings({ ...options, strict: true }), JSON.parse(original));
  assert.equal(fs.readFileSync(filePath, "utf8"), original);
  assert.throws(() => writeTerminalAnimationTheme("braille", options), /Terminal animation must be one of/);
  assert.equal(fs.readFileSync(filePath, "utf8"), original);

  assert.equal(writeAutoReviewModel("gpt-5.6-luna", options).changed, true);
  assert.deepEqual(readUserSettings(options), { terminal_animation: "braille", auto_review_model: "gpt-5.6-luna", untouched: 42 });
  assert.equal(writeTerminalAnimationTheme("comet", options).changed, true);
  assert.deepEqual(readUserSettings(options), { auto_review_model: "gpt-5.6-luna", untouched: 42 });
});

test("terminal color is independent, preserves other keys and refuses damaged settings", async t => {
  const { writeTerminalColorTheme, terminalColorPreference, serviceSettingsSnapshot, userSettingsPath } = await import("../src/user-settings.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-color-settings-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {} }, file = userSettingsPath(options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ terminal_animation: "twin", image_enabled: false, custom: "keep" }));
  writeTerminalColorTheme("klein", options);
  assert.equal(terminalColorPreference(options), "klein");
  assert.equal(serviceSettingsSnapshot(options).theme, "twin");
  assert.equal(readUserSettings(options).image_enabled, false);
  assert.equal(readUserSettings(options).custom, "keep");
  for (const theme of ["mono", "orange"]) {
    writeTerminalColorTheme(theme, options);assert.equal(terminalColorPreference(options), theme);
    assert.equal(serviceSettingsSnapshot(options).theme, "twin");assert.equal(readUserSettings(options).custom, "keep");
  }
  assert.throws(() => writeTerminalColorTheme("unknown", options));
  writeTerminalColorTheme("green", options);
  assert.equal(terminalColorPreference(options), "green");
  assert.equal(Object.hasOwn(readUserSettings(options), "terminal_color_theme"), false);
  for (const damaged of ['{"terminal_color_theme":"invalid","image_enabled":false}', '{broken']) {
    fs.writeFileSync(file, damaged);
    assert.throws(() => writeTerminalColorTheme("klein", options));
    assert.equal(fs.readFileSync(file, "utf8"), damaged);
  }
});

test("user settings: Copilot outbound body limit validates bounds, preserves unrelated keys and honors env override", async t => {
  const { upstreamBodyLimitPreference, writeUpstreamBodyLimitMib, writeAutoReviewModel } = await import("../src/user-settings.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-upstream-limit-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {};
  const MIB = 1024 * 1024;
  writeAutoReviewModel("gpt-5.6-sol", { env, home });
  assert.deepEqual(upstreamBodyLimitPreference({ env, home }), {
    bytes: 30 * MIB, mib: 30, source: "default",
  });
  assert.equal(writeUpstreamBodyLimitMib(48, { env, home }), true);
  if (process.platform !== "win32") assert.equal(fs.statSync(userSettingsPath({ env, home })).mode & 0o777, 0o600);
  assert.deepEqual(upstreamBodyLimitPreference({ env, home }), {
    bytes: 48 * MIB, mib: 48, source: "settings",
  });
  assert.equal(writeUpstreamBodyLimitMib(8, { env, home }), true);
  assert.equal(upstreamBodyLimitPreference({ env, home }).mib, 8);
  assert.equal(writeUpstreamBodyLimitMib(64, { env, home }), true);
  assert.equal(upstreamBodyLimitPreference({ env, home }).mib, 64);
  assert.deepEqual(upstreamBodyLimitPreference({ env: { CCDX_MAX_UPSTREAM_BODY_BYTES: String(50 * MIB) }, home }), {
    bytes: 50 * MIB, source: "environment",
  });
  for (const invalid of [7, 65, 12.5, "30", 0, -1]) {
    assert.throws(() => writeUpstreamBodyLimitMib(invalid, { env, home }), /8 to 64 MiB/);
  }
  assert.equal(writeUpstreamBodyLimitMib(null, { env, home }), true);
  assert.equal(writeUpstreamBodyLimitMib(null, { env, home }), false);
  assert.deepEqual(readUserSettings({ env, home }), { auto_review_model: "gpt-5.6-sol" });

  fs.writeFileSync(userSettingsPath({ env, home }), JSON.stringify({ upstream_body_limit_mib: 999, auto_review_model: "gpt-5.6-sol" }));
  assert.deepEqual(readUserSettings({ env, home }), { auto_review_model: "gpt-5.6-sol" });
  assert.equal(upstreamBodyLimitPreference({ env, home }).source, "default");
  assert.throws(() => readUserSettings({ env, home, strict: true }), /upstream_body_limit_mib/);
  assert.throws(() => writeUpstreamBodyLimitMib(40, { env, home }), /upstream_body_limit_mib/);
});

test("user settings: Codex compressed body limit validates bounds, preserves unrelated keys and honors env override", async t => {
  const { codexRawBodyLimitPreference, writeCodexRawBodyLimitMib, writeAutoReviewModel } = await import("../src/user-settings.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-codex-raw-limit-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {};
  const MIB = 1024 * 1024;
  writeAutoReviewModel("gpt-5.6-sol", { env, home });
  assert.deepEqual(codexRawBodyLimitPreference({ env, home }), {
    bytes: 64 * MIB, mib: 64, source: "default",
  });
  assert.equal(writeCodexRawBodyLimitMib(128, { env, home }), true);
  if (process.platform !== "win32") assert.equal(fs.statSync(userSettingsPath({ env, home })).mode & 0o777, 0o600);
  assert.deepEqual(codexRawBodyLimitPreference({ env, home }), {
    bytes: 128 * MIB, mib: 128, source: "settings",
  });
  assert.equal(writeCodexRawBodyLimitMib(64, { env, home }), true);
  assert.equal(codexRawBodyLimitPreference({ env, home }).mib, 64);
  assert.equal(writeCodexRawBodyLimitMib(256, { env, home }), true);
  assert.equal(codexRawBodyLimitPreference({ env, home }).mib, 256);
  assert.deepEqual(codexRawBodyLimitPreference({ env: { CCDX_MAX_BODY_BYTES: String(96 * MIB) }, home }), {
    bytes: 96 * MIB, source: "environment",
  });
  for (const invalid of [63, 257, 128.5, "128", 0, -1]) {
    assert.throws(() => writeCodexRawBodyLimitMib(invalid, { env, home }), /64 to 256 MiB/);
  }
  assert.equal(writeCodexRawBodyLimitMib(null, { env, home }), true);
  assert.equal(writeCodexRawBodyLimitMib(null, { env, home }), false);
  assert.deepEqual(readUserSettings({ env, home }), { auto_review_model: "gpt-5.6-sol" });

  fs.writeFileSync(userSettingsPath({ env, home }), JSON.stringify({ codex_raw_body_limit_mib: 999, auto_review_model: "gpt-5.6-sol" }));
  assert.deepEqual(readUserSettings({ env, home }), { auto_review_model: "gpt-5.6-sol" });
  assert.equal(codexRawBodyLimitPreference({ env, home }).source, "default");
  assert.throws(() => readUserSettings({ env, home, strict: true }), /codex_raw_body_limit_mib/);
  assert.throws(() => writeCodexRawBodyLimitMib(128, { env, home }), /codex_raw_body_limit_mib/);
});

test("user settings: leading UTF-8 BOM parses cleanly and BOM-prefixed malformed JSON fails safely", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-settings-bom-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { env: {}, home };
  const filePath = userSettingsPath(options);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const valid = Buffer.concat([bom, Buffer.from(JSON.stringify({
    auto_review_model: "gpt-5.6-sol",
    terminal_animation: "twin",
    untouched: "keep",
  }), "utf8")]);
  fs.writeFileSync(filePath, valid);

  assert.deepEqual(readUserSettings(options), {
    auto_review_model: "gpt-5.6-sol",
    terminal_animation: "twin",
    untouched: "keep",
  });
  assert.deepEqual(readUserSettings({ ...options, strict: true }), {
    auto_review_model: "gpt-5.6-sol",
    terminal_animation: "twin",
    untouched: "keep",
  });
  assert.deepEqual(autoReviewModelPreference(options), { model: "gpt-5.6-sol", source: "settings" });
  assert.deepEqual(terminalAnimationPreference(options), { theme: "twin", source: "settings" });
  assert.equal(writeAutoReviewModel("gpt-5.6-luna", options).changed, true);
  assert.deepEqual(readUserSettings(options), {
    auto_review_model: "gpt-5.6-luna",
    terminal_animation: "twin",
    untouched: "keep",
  });

  const malformed = Buffer.concat([bom, Buffer.from("{broken", "utf8")]);
  fs.writeFileSync(filePath, malformed);
  assert.deepEqual(readUserSettings(options), {});
  assert.throws(() => readUserSettings({ ...options, strict: true }), /Invalid ccdx settings/);
  assert.throws(() => writeAutoReviewModel("gpt-5.6-sol", options), /Invalid ccdx settings/);
  assert.deepEqual(fs.readFileSync(filePath), malformed);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import {
  findAll,
  findId,
  hostCall,
  hostReply,
  loadPanelHtml as panelHtml,
  mountDynamic,
  publish,
  publishJsx,
  settle,
} from "../test-support/ccui-harness.mjs";

test("CCUI retains unsaved valueless input and textarea drafts across <64-key layout replacement, save, share, and remount", async () => {
  const noteInput = { id: "note", type: "input", key: "note", label: "Note" };
  const bioArea = { id: "bio", type: "textarea", key: "bio", label: "Bio" };
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Drafts", ui: [noteInput, bioArea] });
  assert.deepEqual(panel.state, {});
  const projection = panels.projection();
  const html = await panelHtml();

  const harness = await mountDynamic(html, panel);
  try {
    const first = hostCall(harness, "read_updates");
    hostReply(harness, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    // User types into valueless input and textarea; debounce (250ms) has not fired yet.
    const root = harness.elements.get("ui-root");
    const noteField = findId(root, "ccui-ui-note");
    const bioField = findId(root, "ccui-ui-bio");
    noteField.value = "follow up";
    noteField.dispatch("input");
    bioField.value = "multi-line draft";
    bioField.dispatch("input");
    assert.deepEqual([...harness.api.getDirty()], ["note", "bio"]);
    assert.equal(hostCall(harness, "save_state"), undefined);

    // Model replaces the layout with a <64-key layout removing both controls before debounce fires.
    publish(projection, panel.job, { ui: [{ id: "done", type: "heading", text: "Summary" }] });
    harness.advanceTimers(300);
    await settle();
    const update = hostCall(harness, "read_updates");
    hostReply(harness, update, panels.read(panel.job, update.params.arguments.since));
    await settle();

    // Draft keys remain allowed on the frontend and are included in share text immediately.
    assert.deepEqual([...harness.api.getAllowed()].sort(), ["bio", "note"]);
    assert.equal(harness.api.getState().note, "follow up");
    assert.equal(harness.api.getState().bio, "multi-line draft");
    const shareBeforeSave = harness.api.uiShareText();
    assert.match(shareBeforeSave, /note=follow up/);
    assert.match(shareBeforeSave, /bio=multi-line draft/);

    // Debounce fires save_state -> backend promotes retired keys and persists the drafts.
    harness.advanceTimers(250);
    await settle();
    const save = hostCall(harness, "save_state");
    assert.ok(save, "save_state should be sent for retained local drafts");
    assert.deepEqual({ ...save.params.arguments.state }, { note: "follow up", bio: "multi-line draft" });
    hostReply(harness, save, panels.saveState(panel.job, save.params.arguments.state));
    await settle();

    assert.deepEqual([...harness.api.getDirty()], []);
    assert.deepEqual(panels.read(panel.job, 0).state, { note: "follow up", bio: "multi-line draft" });
    const shareAfterSave = harness.api.uiShareText();
    assert.match(shareAfterSave, /note=follow up/);
    assert.match(shareAfterSave, /bio=multi-line draft/);
  } finally { harness.cleanup(); }

  // Drafts persist across a full panel remount (since: 0).
  const remount = await mountDynamic(html, panel);
  try {
    const read = hostCall(remount, "read_updates");
    hostReply(remount, read, panels.read(panel.job, read.params.arguments.since));
    await settle();
    assert.deepEqual({ ...remount.api.getState() }, { note: "follow up", bio: "multi-line draft" });
    assert.deepEqual([...remount.api.getAllowed()].sort(), ["bio", "note"]);
    const shareAfterRemount = remount.api.uiShareText();
    assert.match(shareAfterRemount, /note=follow up/);
    assert.match(shareAfterRemount, /bio=multi-line draft/);
  } finally { remount.cleanup(); }
});

test("CCUI preserves the 64-key layout budget invariant when a full 64-key layout replaces a local-only draft", async () => {
  const input = { id: "temporary", type: "input", key: "temporary", label: "Temporary" };
  const refs = Array.from({ length: 64 }, (_, index) => ({ id: `ref${index}`, type: "metric", label: `Ref ${index}`, value: { ref: `k${index}` } }));
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Full budget", ui: [input] });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), panel);
  try {
    const first = hostCall(harness, "read_updates");
    hostReply(harness, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    harness.api.uiSetState("temporary", "local");
    publish(projection, panel.job, { ui: refs });
    assert.equal(panels.read(panel.job, 0).ignored, undefined);
    assert.equal(panels.read(panel.job, 0).ui.length, 64);

    harness.advanceTimers(300);
    await settle();
    const update = hostCall(harness, "read_updates");
    hostReply(harness, update, panels.read(panel.job, update.params.arguments.since));
    await settle();

    // Frontend must not exceed 64 allowed keys or attempt to save the displaced retired draft.
    assert.equal(harness.api.getAllowed().length, 64);
    assert.equal(harness.api.getAllowed().includes("temporary"), false);
    harness.advanceTimers(250);
    await settle();
    assert.equal(hostCall(harness, "save_state"), undefined);

    // Backend must reject saving the retired key while all 64 budget slots are occupied.
    assert.throws(() => panels.saveState(panel.job, { temporary: "local" }), /not declared/i);
  } finally { harness.cleanup(); }
});

test("CCUI enforces spare slot limits partially and rejects never-declared keys even below 64 keys", async () => {
  const draft1 = { id: "draft1", type: "input", key: "draft1", label: "Draft 1" };
  const draft2 = { id: "draft2", type: "textarea", key: "draft2", label: "Draft 2" };
  const refs63 = Array.from({ length: 63 }, (_, index) => ({ id: `m${index}`, type: "metric", label: `M${index}`, value: { ref: `k${index}` } }));
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Partial budget", ui: [draft1, draft2] });
  const projection = panels.projection();

  // Never-declared key is rejected even when stateKeys.size < 64.
  assert.throws(() => panels.saveState(panel.job, { unknown: "nope" }), /not declared/i);

  const harness = await mountDynamic(await panelHtml(), panel);
  try {
    const first = hostCall(harness, "read_updates");
    hostReply(harness, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    harness.api.uiSetState("draft1", "first");
    harness.api.uiSetState("draft2", "second");
    // Undeclared local edit must not sneak into allowed keys on layout replacement.
    harness.api.uiSetState("unknown", "sneaky");

    publish(projection, panel.job, { ui: refs63 });
    harness.advanceTimers(300);
    await settle();
    const update = hostCall(harness, "read_updates");
    hostReply(harness, update, panels.read(panel.job, update.params.arguments.since));
    await settle();

    // Only 1 spare slot remains out of 64: draft1 fits, draft2 and unknown do not.
    assert.equal(harness.api.getAllowed().length, 64);
    assert.equal(harness.api.getAllowed().includes("draft1"), true);
    assert.equal(harness.api.getAllowed().includes("draft2"), false);
    assert.equal(harness.api.getAllowed().includes("unknown"), false);

    // Backend rejects an atomic batch that would exceed 64 keys without mutating stateKeys/retiredKeys.
    assert.throws(() => panels.saveState(panel.job, { draft1: "first", draft2: "second" }), /not declared/i);
    assert.throws(() => panels.saveState(panel.job, { draft1: "first", unknown: "sneaky" }), /not declared/i);
    assert.deepEqual(panels.read(panel.job, 0).state, {});

    // Frontend debounce saves only the key that fits in the 64-key budget.
    harness.advanceTimers(250);
    await settle();
    const save = hostCall(harness, "save_state");
    assert.ok(save);
    assert.deepEqual({ ...save.params.arguments.state }, { draft1: "first" });
    hostReply(harness, save, panels.saveState(panel.job, save.params.arguments.state));
    await settle();
    assert.deepEqual(panels.read(panel.job, 0).state, { draft1: "first" });

    // Now all 64 slots are occupied, so draft2 is rejected.
    assert.throws(() => panels.saveState(panel.job, { draft2: "second" }), /not declared/i);
  } finally { harness.cleanup(); }
});

test("CCUI does not leak retiredKeys on atomically rejected updates and caps retiredKeys at 64", () => {
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Atomic retired",
    ui: [{ id: "keep", type: "input", key: "keep", label: "Keep" }],
  });
  const projection = panels.projection();

  // Atomically rejected update: raw.ui introduces `leaked` and retires `keep`, then raw.patch fails.
  publish(projection, panel.job, {
    ui: [{ id: "leaked", type: "input", key: "leaked", label: "Leaked" }],
    patch: { id: "missing", set: { label: "Nope" } },
  });
  assert.equal(panels.read(panel.job, 0).ignored, 1);
  assert.throws(() => panels.saveState(panel.job, { leaked: "x" }), /not declared/i);

  // Even after replacing the layout with a heading, `leaked` must never appear in retiredKeys.
  publish(projection, panel.job, { ui: [{ id: "h", type: "heading", text: "Replaced" }] });
  assert.throws(() => panels.saveState(panel.job, { leaked: "x" }), /not declared/i);
  assert.throws(() => panels.saveState(panel.job, { unknown: "x" }), /not declared/i);
  // Meanwhile, legitimately retired `keep` CAN be saved.
  assert.deepEqual(panels.saveState(panel.job, { keep: "saved" }), { status: "live", revision: 2 });
  assert.deepEqual(panels.read(panel.job, 0).state, { keep: "saved" });

  // Verify retiredKeys eviction cap at 64 across sequential valueless layouts.
  const panel2 = panels.open({ title: "Retired cap", ui: [{ id: "old", type: "input", key: "old", label: "Old" }] });
  const proj2 = panels.projection();
  const batch = Array.from({ length: 64 }, (_, i) => ({ id: `r${i}`, type: "input", key: `r${i}`, label: `R${i}` }));
  publish(proj2, panel2.job, { ui: batch }); // retires `old`
  publish(proj2, panel2.job, { ui: [{ id: "done", type: "heading", text: "Done" }] }); // retires r0..r63 -> evicts `old`
  assert.throws(() => panels.saveState(panel2.job, { old: "evicted" }), /not declared/i);
  assert.deepEqual(panels.saveState(panel2.job, { r63: "recent" }), { status: "live", revision: 3 });
  assert.deepEqual(panels.read(panel2.job, 0).state, { r63: "recent" });
});

test("CCUI JSX program replacement retains unsaved dirty draft within 64-key budget and respects full budget", async () => {
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Program draft", jsx: `<Stack><Input label="Memo" valueKey="memo" /></Stack>` });
  const projection = panels.projection();
  const html = await panelHtml();
  const harness = await mountDynamic(html, panel);
  try {
    const first = hostCall(harness, "read_updates");
    hostReply(harness, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    harness.api.uiSetState("memo", "keep me");
    assert.deepEqual([...harness.api.getDirty()], ["memo"]);

    // Replace JSX program with a 0-key layout before debounce fires.
    publishJsx(projection, panel.job, `<Stack><Heading>Done</Heading></Stack>`);
    harness.advanceTimers(300);
    await settle();
    const update = hostCall(harness, "read_updates");
    hostReply(harness, update, panels.read(panel.job, update.params.arguments.since));
    await settle();

    assert.equal(harness.api.getAllowed().includes("memo"), true);
    assert.match(harness.api.uiShareText(), /memo=keep me/);

    harness.advanceTimers(250);
    await settle();
    const save = hostCall(harness, "save_state");
    assert.ok(save);
    assert.deepEqual({ ...save.params.arguments.state }, { memo: "keep me" });
    hostReply(harness, save, panels.saveState(panel.job, save.params.arguments.state));
    await settle();
    assert.deepEqual(panels.read(panel.job, 0).state, { memo: "keep me" });
  } finally { harness.cleanup(); }

  // When a replacement JSX program occupies all 64 keys, a local-only dirty draft does NOT exceed 64 keys.
  const fullPanel = panels.open({ title: "Program full budget", jsx: `<Stack><Input label="Temp" valueKey="temp" /></Stack>` });
  const fullProj = panels.projection();
  const fullHarness = await mountDynamic(html, fullPanel);
  try {
    const first = hostCall(fullHarness, "read_updates");
    hostReply(fullHarness, first, panels.read(fullPanel.job, first.params.arguments.since));
    await settle();

    fullHarness.api.uiSetState("temp", "local");
    const inputs64 = Array.from({ length: 64 }, (_, i) => `<Input label="K${i}" valueKey="k${i}" />`).join("");
    publishJsx(fullProj, fullPanel.job, `<Stack>${inputs64}</Stack>`);
    assert.equal(panels.read(fullPanel.job, 0).ignored, undefined);

    fullHarness.advanceTimers(300);
    await settle();
    const update = hostCall(fullHarness, "read_updates");
    hostReply(fullHarness, update, panels.read(fullPanel.job, update.params.arguments.since));
    await settle();

    assert.equal(fullHarness.api.getAllowed().length, 64);
    assert.equal(fullHarness.api.getAllowed().includes("temp"), false);
    fullHarness.advanceTimers(250);
    await settle();
    assert.equal(hostCall(fullHarness, "save_state"), undefined);
  } finally { fullHarness.cleanup(); }
});

test("CCUI evicts tentative retained JSX draft when authoritative backend state fills the 64th key before save debounce", async () => {
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Authoritative priority", jsx: `<Stack><Input label="Memo" valueKey="memo" /></Stack>` });
  const projection = panels.projection();
  const html = await panelHtml();
  const harness = await mountDynamic(html, panel);
  try {
    const first = hostCall(harness, "read_updates");
    hostReply(harness, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    // User writes an unsaved draft in the JSX memo input before debounce fires.
    const root = harness.elements.get("ui-root");
    const memoField = findAll(root, node => node.tagName === "INPUT")[0];
    assert.ok(memoField, "JSX memo input should be rendered");
    memoField.value = "unsaved note";
    memoField.dispatch("input");
    assert.deepEqual([...harness.api.getDirty()], ["memo"]);
    assert.equal(hostCall(harness, "save_state"), undefined);

    // Replace with a 63-key JSX layout (without memo) that reads dynamic key `fresh` via non-literal useValue.
    const inputs63 = Array.from({ length: 63 }, (_, i) => `<Input label="K${i}" valueKey="k${i}" />`).join("");
    const jsx63 = `const dynKey = "fr" + "esh"; const [fresh] = useValue(dynKey); return <Stack><Metric label="Fresh" value={fresh ?? "pending"} />${inputs63}</Stack>;`;
    publishJsx(projection, panel.job, jsx63);
    harness.advanceTimers(300);
    await settle();
    const layoutRead = hostCall(harness, "read_updates");
    hostReply(harness, layoutRead, panels.read(panel.job, layoutRead.params.arguments.since));
    await settle();

    // Frontend tentatively retains `memo` as the 64th allowed key while backend still has 63 keys.
    assert.equal(harness.api.getRevision(), 1);
    assert.equal(harness.api.getAllowed().length, 64);
    assert.equal(harness.api.getAllowed().includes("memo"), true);
    assert.deepEqual([...harness.api.getDirty()], ["memo"]);
    assert.deepEqual([...harness.api.getRetained()], ["memo"]);
    assert.ok(findAll(root, node => node.textContent === "pending").length >= 1);

    // Before the 250ms debounce fires, authoritative `{ state: { fresh: 42 } }` arrives from backend.
    publish(projection, panel.job, { state: { fresh: 42 } });
    assert.equal(panels.read(panel.job, 0).ignored, undefined);
    assert.deepEqual(panels.read(panel.job, 0).state, { fresh: 42 });

    harness.advanceTimers(300);
    await settle();
    const stateRead = hostCall(harness, "read_updates");
    assert.equal(stateRead.params.arguments.since, 1);
    hostReply(harness, stateRead, panels.read(panel.job, stateRead.params.arguments.since));
    await settle();

    // Frontend evicts tentative `memo`, accepts & renders `fresh: 42`, and advances read revision cleanly.
    assert.equal(harness.api.getState().fresh, 42);
    assert.ok(findAll(root, node => node.textContent === "42").length >= 1, "rendered DOM should display fresh: 42");
    assert.equal(harness.api.getRevision(), 2);
    assert.equal(harness.api.getAllowed().length, 64);
    assert.equal(harness.api.getAllowed().includes("fresh"), true);
    assert.equal(harness.api.getAllowed().includes("memo"), false);
    assert.deepEqual([...harness.api.getDirty()], []);
    assert.deepEqual([...harness.api.getRetained()], []);

    // Next read_updates poll uses the advanced cursor (since: 2).
    harness.advanceTimers(300);
    await settle();
    const nextRead = hostCall(harness, "read_updates");
    assert.equal(nextRead.params.arguments.since, 2);

    // When the 250ms save debounce fires, no doomed save_state({ memo }) is sent and no error notice appears.
    harness.advanceTimers(250);
    await settle();
    assert.equal(hostCall(harness, "save_state"), undefined);
    const notice = harness.elements.get("ui-notice");
    assert.equal(notice.hidden, true);
    assert.equal(notice.textContent, "");
  } finally { harness.cleanup(); }

  // v1 JSON UI: 63-key layout retains `memo` as 64th key, then authoritative metric `fresh: 42` arrives before debounce.
  const v1Panels = createCcuiPanels();
  const v1Panel = v1Panels.open({ title: "V1 authoritative priority", ui: [{ id: "memo", type: "input", key: "memo", label: "Memo" }] });
  const v1Proj = v1Panels.projection();
  const v1Harness = await mountDynamic(html, v1Panel);
  try {
    const first = hostCall(v1Harness, "read_updates");
    hostReply(v1Harness, first, v1Panels.read(v1Panel.job, first.params.arguments.since));
    await settle();

    v1Harness.api.uiSetState("memo", "v1 unsaved");
    const refs63 = Array.from({ length: 63 }, (_, i) => ({ id: `m${i}`, type: "metric", label: `M${i}`, value: { ref: `k${i}` } }));
    publish(v1Proj, v1Panel.job, { ui: refs63 });
    v1Harness.advanceTimers(300);
    await settle();
    const layoutRead = hostCall(v1Harness, "read_updates");
    hostReply(v1Harness, layoutRead, v1Panels.read(v1Panel.job, layoutRead.params.arguments.since));
    await settle();

    assert.equal(v1Harness.api.getAllowed().length, 64);
    assert.deepEqual([...v1Harness.api.getRetained()], ["memo"]);

    publish(v1Proj, v1Panel.job, { key: "fresh", label: "Fresh", value: 42 });
    assert.equal(v1Panels.read(v1Panel.job, 0).ignored, undefined);
    assert.deepEqual(v1Panels.read(v1Panel.job, 0).state, { fresh: 42 });

    v1Harness.advanceTimers(300);
    await settle();
    const metricRead = hostCall(v1Harness, "read_updates");
    hostReply(v1Harness, metricRead, v1Panels.read(v1Panel.job, metricRead.params.arguments.since));
    await settle();

    assert.equal(v1Harness.api.getState().fresh, 42);
    assert.equal(v1Harness.api.getRevision(), 2);
    assert.equal(v1Harness.api.getAllowed().length, 64);
    assert.equal(v1Harness.api.getAllowed().includes("fresh"), true);
    assert.equal(v1Harness.api.getAllowed().includes("memo"), false);
    assert.deepEqual([...v1Harness.api.getDirty()], []);
    assert.deepEqual([...v1Harness.api.getRetained()], []);

    v1Harness.advanceTimers(250);
    await settle();
    assert.equal(hostCall(v1Harness, "save_state"), undefined);
    assert.equal(v1Harness.elements.get("ui-notice").hidden, true);
  } finally { v1Harness.cleanup(); }
});

test("CCUI partially evicts retained drafts on 62+2->62+1+1 arrival and atomically rejects over-64 authoritative state without evicting drafts", async () => {
  const html = await panelHtml();

  // Case 1: 2 retained drafts in a 62-key layout + 1 new authoritative key (`fresh: 42`) -> keeps 1 draft + accepts `fresh: 42`.
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Two drafts partial eviction",
    jsx: `<Stack><Input label="D1" valueKey="draft1" /><Input label="D2" valueKey="draft2" /></Stack>`,
  });
  const projection = panels.projection();
  const harness = await mountDynamic(html, panel);
  try {
    const first = hostCall(harness, "read_updates");
    hostReply(harness, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    harness.api.uiSetState("draft1", "first");
    harness.api.uiSetState("draft2", "second");
    assert.deepEqual([...harness.api.getDirty()], ["draft1", "draft2"]);

    const inputs62 = Array.from({ length: 62 }, (_, i) => `<Input label="K${i}" valueKey="k${i}" />`).join("");
    const jsx62 = `const dynKey = "fr" + "esh"; const [fresh] = useValue(dynKey); return <Stack><Metric label="Fresh" value={fresh ?? "pending"} />${inputs62}</Stack>;`;
    publishJsx(projection, panel.job, jsx62);
    harness.advanceTimers(300);
    await settle();
    const layoutRead = hostCall(harness, "read_updates");
    hostReply(harness, layoutRead, panels.read(panel.job, layoutRead.params.arguments.since));
    await settle();

    assert.equal(harness.api.getAllowed().length, 64);
    assert.deepEqual([...harness.api.getRetained()], ["draft1", "draft2"]);

    // Authoritative `{ state: { fresh: 42 } }` arrives before 250ms debounce.
    publish(projection, panel.job, { state: { fresh: 42 } });
    harness.advanceTimers(300);
    await settle();
    const stateRead = hostCall(harness, "read_updates");
    hostReply(harness, stateRead, panels.read(panel.job, stateRead.params.arguments.since));
    await settle();

    const root = harness.elements.get("ui-root");
    assert.equal(harness.api.getState().fresh, 42);
    assert.ok(findAll(root, node => node.textContent === "42").length >= 1);
    assert.equal(harness.api.getRevision(), 2);
    assert.equal(harness.api.getAllowed().length, 64);
    assert.equal(harness.api.getAllowed().includes("fresh"), true);
    const remainingDrafts = ["draft1", "draft2"].filter(k => harness.api.getAllowed().includes(k));
    assert.equal(remainingDrafts.length, 1, "exactly 1 retained draft should remain alongside fresh and 62 layout keys");
    assert.deepEqual([...harness.api.getDirty()], remainingDrafts);
    assert.deepEqual([...harness.api.getRetained()], remainingDrafts);

    // Debounce saves only the surviving draft cleanly (62 + fresh + 1 draft = 64 keys on backend).
    harness.advanceTimers(250);
    await settle();
    const save = hostCall(harness, "save_state");
    assert.ok(save, "surviving draft should be saved");
    const [kept] = remainingDrafts;
    assert.deepEqual({ ...save.params.arguments.state }, { [kept]: kept === "draft1" ? "first" : "second" });
    hostReply(harness, save, panels.saveState(panel.job, save.params.arguments.state));
    await settle();
    assert.deepEqual([...harness.api.getDirty()], []);
    assert.deepEqual(panels.read(panel.job, 0).state, { fresh: 42, [kept]: kept === "draft1" ? "first" : "second" });
    assert.equal(harness.elements.get("ui-notice").hidden, true);
  } finally { harness.cleanup(); }

  // Case 2: Atomic rejection when incoming authoritative state itself exceeds 64 keys (63 + 2 = 65) without evicting tentative drafts.
  const panels2 = createCcuiPanels();
  const panel2 = panels2.open({ title: "Atomic over-budget reject", jsx: `<Stack><Input label="Memo" valueKey="memo" /></Stack>` });
  const proj2 = panels2.projection();
  const harness2 = await mountDynamic(html, panel2);
  try {
    const first = hostCall(harness2, "read_updates");
    hostReply(harness2, first, panels2.read(panel2.job, first.params.arguments.since));
    await settle();

    harness2.api.uiSetState("memo", "keep intact");
    const inputs63 = Array.from({ length: 63 }, (_, i) => `<Input label="K${i}" valueKey="k${i}" />`).join("");
    publishJsx(proj2, panel2.job, `<Stack>${inputs63}</Stack>`);
    harness2.advanceTimers(300);
    await settle();
    const layoutRead = hostCall(harness2, "read_updates");
    hostReply(harness2, layoutRead, panels2.read(panel2.job, layoutRead.params.arguments.since));
    await settle();

    assert.equal(harness2.api.getRevision(), 1);
    assert.equal(harness2.api.getAllowed().length, 64);
    assert.deepEqual([...harness2.api.getRetained()], ["memo"]);

    // Incoming state has 2 new keys on top of 63 layout keys (63 + 2 = 65 > 64 even after evicting memo).
    harness2.advanceTimers(300);
    await settle();
    const overRead = hostCall(harness2, "read_updates");
    hostReply(harness2, overRead, { patches: [], status: "live", revision: 2, state: { fresh1: 1, fresh2: 2 } });
    await settle();

    assert.equal(harness2.api.getState().fresh1, undefined);
    assert.equal(harness2.api.getState().fresh2, undefined);
    assert.equal(harness2.api.getRevision(), 1);
    assert.equal(harness2.api.getAllowed().length, 64);
    assert.equal(harness2.api.getAllowed().includes("memo"), true);
    assert.equal(harness2.api.getAllowed().includes("fresh1"), false);
    assert.equal(harness2.api.getAllowed().includes("fresh2"), false);
    assert.deepEqual([...harness2.api.getDirty()], ["memo"]);
    assert.deepEqual([...harness2.api.getRetained()], ["memo"]);

    // Incoming state overlapping the retained draft plus 1 extra key (63 + memo + fresh = 65) also rejects atomically.
    assert.equal(harness2.api.uiMergeState({ memo: "server", fresh: 42 }, true), false);
    assert.equal(harness2.api.getAllowed().length, 64);
    assert.equal(harness2.api.getAllowed().includes("memo"), true);
    assert.equal(harness2.api.getAllowed().includes("fresh"), false);
    assert.deepEqual([...harness2.api.getDirty()], ["memo"]);
    assert.deepEqual([...harness2.api.getRetained()], ["memo"]);

    // Because `memo` was NOT evicted, the 250ms debounce still persists `memo` cleanly to the 63-key backend.
    harness2.advanceTimers(250);
    await settle();
    const save = hostCall(harness2, "save_state");
    assert.ok(save);
    assert.deepEqual({ ...save.params.arguments.state }, { memo: "keep intact" });
    hostReply(harness2, save, panels2.saveState(panel2.job, save.params.arguments.state));
    await settle();
    assert.deepEqual(panels2.read(panel2.job, 0).state, { memo: "keep intact" });
    assert.equal(harness2.elements.get("ui-notice").hidden, true);
  } finally { harness2.cleanup(); }
});

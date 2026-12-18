import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  acquireResponseHistorySnapshot,
  clearResponseHistoryForTests,
  configureResponseHistoryForTests,
  exportResponseHistory,
  flushResponseHistoryCompressionForTests,
  importResponseHistory,
  materializeResponseHistory,
  rememberResponseHistoryNode,
  responseHistoryStats,
  runResponseHistoryCompressionBatchForTests,
} from "../src/response-history.mjs";
import { prepareResponsesRequest } from "../src/responses-request.mjs";

afterEach(() => clearResponseHistoryForTests());

function rememberNode(id, { parentId = null, inputItems = [], outputItems = [] } = {}) {
  return rememberResponseHistoryNode({ id, parentId, inputItems, outputItems });
}

test("response history snapshot materializes a stable chain and route metadata", () => {
  rememberResponseHistoryNode({
    id: "resp_root",
    parentId: null,
    inputItems: ["root-input"],
    outputItems: ["root-output"],
    hasOpaque: true,
    routeAffinity: { model: "model-a" },
  });
  rememberNode("resp_child", {
    parentId: "resp_root",
    inputItems: ["child-input"],
    outputItems: ["child-output"],
  });

  const snapshot = acquireResponseHistorySnapshot("resp_child");
  const routeMetadata = [];
  assert.equal(snapshot.responseId, "resp_child");
  assert.equal(snapshot.rootId, "resp_root");
  assert.ok(snapshot.bytes > 0);
  assert.deepEqual(snapshot.materialize({ routeMetadata }), [
    "root-input",
    "root-output",
    "child-input",
    "child-output",
  ]);
  assert.deepEqual(routeMetadata, [
    { affinity: { model: "model-a" }, hasOpaque: true },
    { affinity: null, hasOpaque: false },
  ]);
  snapshot.release();
  snapshot.release();
});

test("large history strings retain exact JSON byte accounting", () => {
  const imageUrl = `data:image/png;base64,${"A".repeat(1024 * 1024)}`;
  const inputItems = [
    { type: "input_image", image_url: imageUrl },
    { type: "input_text", text: "é".repeat(1024) },
    { type: "input_text", text: `${"x".repeat(1024)}😀` },
    { type: "input_text", text: `${"x".repeat(1024)}"` },
  ];
  assert.equal(rememberResponseHistoryNode({
    id: "resp_image", inputItems, outputItems: [], takeOwnership: true,
  }), true);
  assert.equal(responseHistoryStats().bytes, Buffer.byteLength(JSON.stringify([inputItems, []])));
});

test("opaque state preserves every UTF-16 code unit and exact JSON accounting through history replay", () => {
  const values = ["AA==", "AA", "_-8", "\u0000\r\n\"\\", "\ud800", "\udfff", "😀", "é", ""].map((value, index) => (
    `${index}:${value}:${"x".repeat(1025)}`
  ));
  const inputItems = values.map((value) => ({ type: "reasoning", id: value, encrypted_content: value, summary: [] }));
  const outputItems = [{ type: "compaction", encrypted_content: values.join("|") }];
  rememberResponseHistoryNode({ id: "resp_unicode", inputItems, outputItems, hasOpaque: true });
  assert.equal(responseHistoryStats().bytes, Buffer.byteLength(JSON.stringify([inputItems, outputItems])));
  const snapshot = acquireResponseHistorySnapshot("resp_unicode");
  try {
    const replay = prepareResponsesRequest({ model: "gpt-6-astra", previous_response_id: "resp_unicode", input: [] }, { historySnapshot: snapshot });
    assert.deepEqual(replay.body.input, [...inputItems, ...outputItems]);
    const decoded = JSON.parse(JSON.stringify(replay.body.input));
    assert.deepEqual(decoded, [...inputItems, ...outputItems]);
    decoded[0].encrypted_content = "changed-copy";
    assert.equal(snapshot.materialize()[0].encrypted_content, values[0]);
  } finally { snapshot.release(); }
});

test("repeated opaque-history eviction releases payload memory after warm-up", () => {
  const moduleUrl = new URL("../src/response-history.mjs", import.meta.url).href;
  const result = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { rememberResponseHistoryNode, acquireResponseHistorySnapshot, clearResponseHistoryForTests,
      configureResponseHistoryForTests, responseHistoryStats } from ${JSON.stringify(moduleUrl)};
    configureResponseHistoryForTests({ maxBytes: 256 * 1024, maxEntries: 8 });
    function batch(offset) {
      for (let index = 0; index < 128; index += 1) {
        const id = "resp_" + (offset + index);
        const opaque = (String(offset + index) + ":x").repeat(4096) + "\\ud800";
        assert.equal(rememberResponseHistoryNode({ id, inputItems: [], outputItems: [
          { type: "reasoning", encrypted_content: opaque, summary: [] }
        ], hasOpaque: true }), true);
        const snapshot = acquireResponseHistorySnapshot(id);
        assert.equal(snapshot.materialize()[0].encrypted_content, opaque);
        snapshot.release();
        assert.ok(responseHistoryStats().bytes <= 256 * 1024);
        assert.ok(responseHistoryStats().entries <= 8);
      }
    }
    function memory() { global.gc(); global.gc(); return process.memoryUsage().heapUsed; }
    batch(0); clearResponseHistoryForTests(); const baseline = memory();
    configureResponseHistoryForTests({ maxBytes: 256 * 1024, maxEntries: 8 });
    for (let round = 0; round < 6; round += 1) batch((round + 1) * 128);
    const retained = memory(); clearResponseHistoryForTests(); const cleared = memory();
    assert.ok(retained - baseline < 8 * 1024 * 1024, "bounded history retained excess heap");
    assert.ok(cleared - baseline < 4 * 1024 * 1024, "evicted history was not released");
    console.log(JSON.stringify({ retained_delta_bytes: retained - baseline, cleared_delta_bytes: cleared - baseline }));
  `], { encoding: "utf8", timeout: 20_000 });
  const memory = JSON.parse(result);
  assert.ok(Number.isFinite(memory.retained_delta_bytes));
});

test("all response history snapshot leases must release before a root is evictable", () => {
  configureResponseHistoryForTests({ maxBytes: 1_000_000, maxEntries: 1 });
  assert.equal(rememberNode("resp_root"), true);
  const first = acquireResponseHistorySnapshot("resp_root");
  const second = acquireResponseHistorySnapshot("resp_root");

  assert.equal(rememberNode("resp_blocked_a"), false);
  first.release();
  assert.equal(rememberNode("resp_blocked_b"), false);
  assert.deepEqual(materializeResponseHistory("resp_root"), []);

  second.release();
  assert.equal(rememberNode("resp_replacement"), true);
  assert.throws(
    () => materializeResponseHistory("resp_root"),
    /was evicted after reaching the local history limit/,
  );
  assert.deepEqual(materializeResponseHistory("resp_replacement"), []);
});

test("history pressure diagnostics distinguish evicted entries from failed lookups", () => {
  configureResponseHistoryForTests({ maxBytes: 1_000_000, maxEntries: 1 });
  assert.equal(rememberNode("resp_old", { inputItems: ["old"] }), true);
  assert.equal(rememberNode("resp_new", { inputItems: ["new"] }), true);
  const beforeLookup = responseHistoryStats();
  assert.equal(beforeLookup.tree_count, 1);
  assert.equal(beforeLookup.largest_tree_bytes, beforeLookup.bytes);
  assert.equal(beforeLookup.evicted_entries_total, 1);
  assert.equal(beforeLookup.lookup_misses, 0);
  assert.throws(() => materializeResponseHistory("resp_old"), /was evicted/);
  const afterLookup = responseHistoryStats();
  assert.equal(afterLookup.lookup_misses, 1);
  assert.equal(afterLookup.evicted_lookup_misses, 1);
  assert.equal(afterLookup.evicted, 1);
});

test("pinned parent keeps maxEntries hard and rejects only the new child", () => {
  configureResponseHistoryForTests({ maxBytes: 1_000_000, maxEntries: 1 });
  assert.equal(rememberNode("resp_root"), true);
  const snapshot = acquireResponseHistorySnapshot("resp_root");

  assert.equal(rememberNode("resp_child", { parentId: "resp_root" }), false);
  assert.equal(responseHistoryStats().entries, 1);
  assert.deepEqual(snapshot.materialize(), []);
  assert.throws(
    () => materializeResponseHistory("resp_child"),
    /was evicted after reaching the local history limit/,
  );
  snapshot.release();
});

test("pinned parent keeps maxBytes hard and rejects only the new child", () => {
  configureResponseHistoryForTests({ maxBytes: 15, maxEntries: 100 });
  assert.equal(rememberNode("resp_root"), true);
  assert.equal(responseHistoryStats().bytes, Buffer.byteLength(JSON.stringify([[], []])));
  const snapshot = acquireResponseHistorySnapshot("resp_root");

  assert.equal(rememberNode("resp_child", {
    parentId: "resp_root",
    inputItems: ["x"],
  }), false);
  assert.equal(responseHistoryStats().bytes, Buffer.byteLength(JSON.stringify([[], []])));
  assert.deepEqual(snapshot.materialize(), []);
  snapshot.release();
});

test("pinned root evicts only unrelated trees while committing a child", () => {
  configureResponseHistoryForTests({ maxBytes: 1_000_000, maxEntries: 2 });
  assert.equal(rememberNode("resp_root", { inputItems: ["root"] }), true);
  const snapshot = acquireResponseHistorySnapshot("resp_root");
  assert.equal(rememberNode("resp_other_a"), true);
  assert.equal(rememberNode("resp_other_b"), true);
  assert.equal(rememberNode("resp_child", {
    parentId: "resp_root",
    inputItems: ["child"],
  }), true);

  assert.equal(responseHistoryStats().entries, 2);
  assert.deepEqual(materializeResponseHistory("resp_child"), ["root", "child"]);
  assert.throws(
    () => materializeResponseHistory("resp_other_b"),
    /was evicted after reaching the local history limit/,
  );
  snapshot.release();
});

test("remember refuses a child whose parent disappeared", () => {
  configureResponseHistoryForTests({ maxBytes: 1_000_000, maxEntries: 1 });
  assert.equal(rememberNode("resp_root"), true);
  assert.equal(rememberNode("resp_replacement"), true);

  assert.equal(rememberNode("resp_child", { parentId: "resp_root" }), false);
  assert.equal(responseHistoryStats().entries, 1);
  assert.throws(
    () => materializeResponseHistory("resp_child"),
    /was evicted after reaching the local history limit/,
  );
  assert.deepEqual(materializeResponseHistory("resp_replacement"), []);
});

test("abort releases a response history snapshot lease", () => {
  configureResponseHistoryForTests({ maxBytes: 1_000_000, maxEntries: 1 });
  assert.equal(rememberNode("resp_root"), true);
  const abort = new AbortController();
  const snapshot = acquireResponseHistorySnapshot("resp_root", { signal: abort.signal });

  abort.abort();
  assert.equal(rememberNode("resp_replacement"), true);
  assert.throws(() => snapshot.materialize(), /released/);
  assert.throws(
    () => materializeResponseHistory("resp_root"),
    /was evicted after reaching the local history limit/,
  );
  snapshot.release();
});

test("prepareResponsesRequest consumes only the matching history snapshot", () => {
  assert.equal(rememberNode("resp_root", {
    inputItems: ["root-input"],
    outputItems: ["root-output"],
  }), true);
  const snapshot = acquireResponseHistorySnapshot("resp_root");

  const prepared = prepareResponsesRequest({
    model: "gpt-5.5",
    previous_response_id: "resp_root",
    input: "current",
  }, { historySnapshot: snapshot });
  assert.equal(prepared.historyRootId, "resp_root");
  assert.deepEqual(prepared.body.input.slice(0, 2), ["root-input", "root-output"]);
  assert.throws(
    () => prepareResponsesRequest({
      model: "gpt-5.5",
      previous_response_id: "different",
      input: "current",
    }, { historySnapshot: snapshot }),
    /does not match previous_response_id/,
  );
  snapshot.release();
});

test("alternating active sessions stay hot and compress only after idle cooldown with lossless rehydration", async () => {
  let fakeNow = 10_000;
  configureResponseHistoryForTests({
    hotMaxTrees: 4,
    hotMaxBytes: 16 * 1024 * 1024,
    coldIdleMs: 30_000,
    overflowIdleMs: 1_000,
    now: () => fakeNow,
  });

  const coldText = `function analyze(x) { return x.map(v => v.id); }\n`.repeat(120) + "\ud800\udfff😀";
  const hotText = `const summary = "active conversation turn";\n`.repeat(120);
  const coldInput = [{ type: "message", role: "user", content: [{ type: "input_text", text: coldText }] }];
  const coldOutput = [{ type: "reasoning", id: "rs_cold", encrypted_content: "opaque:\ud800", summary: [] }];
  const hotInput = [{ type: "message", role: "user", content: [{ type: "input_text", text: hotText }] }];

  assert.equal(rememberResponseHistoryNode({
    id: "resp_session_a",
    parentId: null,
    inputItems: coldInput,
    outputItems: coldOutput,
    hasOpaque: true,
    routeAffinity: { model: "gpt-6-astra" },
  }), true);
  assert.equal(rememberResponseHistoryNode({
    id: "resp_session_b",
    parentId: null,
    inputItems: hotInput,
    outputItems: [],
  }), true);

  // Rapidly alternating two sessions within the hot set must never compress synchronously or thrash.
  for (let turn = 0; turn < 10; turn += 1) {
    fakeNow += 500;
    assert.deepEqual(materializeResponseHistory("resp_session_a"), [...coldInput, ...coldOutput]);
    assert.deepEqual(materializeResponseHistory("resp_session_b"), hotInput);
    const step = await runResponseHistoryCompressionBatchForTests({ scheduleNext: false });
    assert.equal(step.processed, 0);
  }
  const activeStats = responseHistoryStats();
  assert.equal(activeStats.entries, 2);
  assert.equal(activeStats.compressed_entries, 0);
  assert.equal(activeStats.hot_trees, 2);
  assert.equal(activeStats.stored_bytes, activeStats.bytes);

  // Let session A go genuinely idle while keeping session B active.
  fakeNow += 20_000;
  assert.deepEqual(materializeResponseHistory("resp_session_b"), hotInput);
  fakeNow += 11_000;
  const cooledA = await flushResponseHistoryCompressionForTests();
  assert.equal(cooledA.compressed, 1);
  const afterColdA = responseHistoryStats();
  assert.equal(afterColdA.compressed_entries, 1);
  assert.equal(afterColdA.hot_trees, 1);
  assert.ok(afterColdA.stored_bytes < afterColdA.bytes * 0.65);

  // Rehydrating cold session A restores lone surrogates, route metadata, and mutation isolation.
  const routeMetadata = [];
  const restored = materializeResponseHistory("resp_session_a", { routeMetadata });
  assert.deepEqual(restored, [...coldInput, ...coldOutput]);
  assert.deepEqual(routeMetadata, [{ affinity: { model: "gpt-6-astra" }, hasOpaque: true }]);
  restored[0].content[0].text = "mutated";
  assert.equal(materializeResponseHistory("resp_session_a")[0].content[0].text, coldText);
  assert.equal(responseHistoryStats().compressed_entries, 0);
  assert.equal(responseHistoryStats().hot_trees, 2);

  // Once both sessions sit idle past coldIdleMs, both cool down.
  fakeNow += 31_000;
  const cooledBoth = await flushResponseHistoryCompressionForTests();
  assert.equal(cooledBoth.compressed, 2);
  const afterBoth = responseHistoryStats();
  assert.equal(afterBoth.compressed_entries, 2);
  assert.equal(afterBoth.hot_trees, 0);
  assert.equal(afterBoth.hot_bytes, 0);
  assert.ok(afterBoth.stored_bytes < afterBoth.bytes * 0.25);
});

test("hot-set capacity bounds overflow oldest trees in bounded async batches without stalling active reads", async () => {
  let fakeNow = 1_000;
  const chunkText = `const record = { kind: "tool_output", status: "ok" };\n`.repeat(160);
  const payload = [{ type: "message", role: "user", content: [{ type: "input_text", text: chunkText }] }];

  configureResponseHistoryForTests({
    hotMaxTrees: 2,
    hotMaxBytes: 16 * 1024 * 1024,
    coldIdleMs: 30_000,
    overflowIdleMs: 1_000,
    batchMaxEntries: 2,
    batchMaxBytes: 1024 * 1024,
    now: () => fakeNow,
  });

  // Build 3 trees (tree 1 has 5 nodes); tree 1 overflows hotMaxTrees = 2.
  let prev = null;
  for (let i = 0; i < 5; i += 1) {
    const id = `t1_${i}`;
    assert.equal(rememberResponseHistoryNode({ id, parentId: prev, inputItems: payload, outputItems: [] }), true);
    prev = id;
  }
  fakeNow += 100;
  assert.equal(rememberResponseHistoryNode({ id: "t2_0", inputItems: payload, outputItems: [] }), true);
  fakeNow += 100;
  assert.equal(rememberResponseHistoryNode({ id: "t3_0", inputItems: payload, outputItems: [] }), true);

  // Synchronous writes never compress inline; overflow also respects overflowIdleMs grace.
  assert.equal(responseHistoryStats().compressed_entries, 0);
  const beforeGrace = await runResponseHistoryCompressionBatchForTests({ scheduleNext: false });
  assert.equal(beforeGrace.processed, 0);

  // Past overflowIdleMs, bounded batching compresses at most batchMaxEntries (2) per batch.
  fakeNow += 1_000;
  const batch1 = await runResponseHistoryCompressionBatchForTests({ scheduleNext: false });
  assert.equal(batch1.processed, 2);
  assert.equal(batch1.compressed, 2);
  assert.equal(batch1.hasMore, true);
  assert.equal(responseHistoryStats().compressed_entries, 2);

  // Re-touching t1 mid-cooling promotes it back to MRU and stops further compression on t1.
  fakeNow += 100;
  assert.equal(materializeResponseHistory("t1_4").length, 5);
  assert.equal(responseHistoryStats().compressed_entries, 0);
  // Now t2 is oldest (beyond hotMaxTrees = 2) and past overflowIdleMs; t1 and t3 remain hot.
  fakeNow += 1_100;
  const flushAfterPromote = await flushResponseHistoryCompressionForTests();
  assert.equal(flushAfterPromote.compressed, 1);
  assert.equal(responseHistoryStats().hot_trees, 2);
  assert.equal(responseHistoryStats().compressed_entries, 1);

  // Hot-bytes overflow finishes compressing an entire multi-node overflowing tree without stopping halfway.
  clearResponseHistoryForTests();
  fakeNow = 5_000;
  const nodeBytes = Buffer.byteLength(JSON.stringify([payload, []]));
  configureResponseHistoryForTests({
    hotMaxTrees: 4,
    hotMaxBytes: Math.floor(nodeBytes * 5.5),
    coldIdleMs: 30_000,
    overflowIdleMs: 500,
    batchMaxEntries: 2,
    batchMaxBytes: 1024 * 1024,
    now: () => fakeNow,
  });
  let p1 = null;
  let p2 = null;
  for (let i = 0; i < 4; i += 1) {
    assert.equal(rememberResponseHistoryNode({ id: `hb1_${i}`, parentId: p1, inputItems: payload, outputItems: [] }), true);
    p1 = `hb1_${i}`;
  }
  fakeNow += 100;
  for (let i = 0; i < 4; i += 1) {
    assert.equal(rememberResponseHistoryNode({ id: `hb2_${i}`, parentId: p2, inputItems: payload, outputItems: [] }), true);
    p2 = `hb2_${i}`;
  }
  fakeNow += 600;
  const flushed = await flushResponseHistoryCompressionForTests();
  assert.equal(flushed.batches, 2);
  assert.equal(flushed.compressed, 4);
  assert.equal(responseHistoryStats().compressed_entries, 4);
  assert.equal(responseHistoryStats().hot_trees, 1);

  // Even a single active tree larger than hotMaxBytes stays hot until coldIdleMs so it never thrashes.
  clearResponseHistoryForTests();
  fakeNow = 10_000;
  configureResponseHistoryForTests({
    hotMaxTrees: 4,
    hotMaxBytes: Math.floor(nodeBytes * 0.5),
    coldIdleMs: 30_000,
    overflowIdleMs: 500,
    now: () => fakeNow,
  });
  assert.equal(rememberResponseHistoryNode({ id: "single_large", inputItems: payload, outputItems: [] }), true);
  fakeNow += 5_000;
  assert.equal((await runResponseHistoryCompressionBatchForTests({ scheduleNext: false })).processed, 0);
  assert.equal(responseHistoryStats().compressed_entries, 0);
  fakeNow += 26_000;
  assert.equal((await flushResponseHistoryCompressionForTests()).compressed, 1);
  assert.equal(responseHistoryStats().compressed_entries, 1);
});

test("snapshot leases, abort release, incompressible nodes, and process handoff remain fully compatible", async () => {
  let fakeNow = 20_000;
  configureResponseHistoryForTests({
    hotMaxTrees: 2,
    coldIdleMs: 5_000,
    overflowIdleMs: 500,
    now: () => fakeNow,
  });

  const compressible = [{ type: "message", role: "user", content: "repeat-segment-".repeat(200) }];
  const incompressible = [{ type: "input_image", image_url: randomBytes(4096).toString("base64") }];

  assert.equal(rememberResponseHistoryNode({ id: "resp_pinned", inputItems: compressible, outputItems: [], hasOpaque: true, routeAffinity: { model: "m-pin" } }), true);
  assert.equal(rememberResponseHistoryNode({ id: "resp_idle", inputItems: compressible, outputItems: [] }), true);
  assert.equal(rememberResponseHistoryNode({ id: "resp_incomp", inputItems: incompressible, outputItems: [] }), true);

  const abort = new AbortController();
  const leaseA = acquireResponseHistorySnapshot("resp_pinned");
  const leaseB = acquireResponseHistorySnapshot("resp_pinned", { signal: abort.signal });
  assert.throws(() => exportResponseHistory(), /busy/);

  // Past coldIdleMs, pinned tree stays uncompressed while unpinned idle trees compress (or skip incompressible).
  fakeNow += 10_000;
  await flushResponseHistoryCompressionForTests();
  assert.equal(responseHistoryStats().compressed_entries, 1);
  assert.equal(responseHistoryStats().hot_trees, 1);

  // Releasing only one of two leases still keeps the tree pinned and uncompressed.
  leaseA.release();
  await flushResponseHistoryCompressionForTests();
  assert.equal(responseHistoryStats().compressed_entries, 1);

  // Aborting the second lease unpins without synchronous compression, then background flush compresses it.
  abort.abort();
  assert.equal(responseHistoryStats().compressed_entries, 1);
  await flushResponseHistoryCompressionForTests();
  assert.equal(responseHistoryStats().compressed_entries, 2);
  assert.equal(responseHistoryStats().hot_trees, 0);

  // Acquiring a snapshot on a compressed tree reports exact logical bytes and rehydrates cleanly.
  const coldSnap = acquireResponseHistorySnapshot("resp_pinned");
  assert.equal(coldSnap.bytes, Buffer.byteLength(JSON.stringify([compressible, [], { routeAffinity: { model: "m-pin" }, hasOpaque: true }])));
  const routeMetadata = [];
  assert.deepEqual(coldSnap.materialize({ routeMetadata }), compressible);
  assert.deepEqual(routeMetadata, [{ affinity: { model: "m-pin" }, hasOpaque: true }]);
  assert.deepEqual(coldSnap.materialize(), compressible);
  coldSnap.release();

  // Process handoff exports compressed + hot + incompressible trees in unchanged version 1 wire format.
  const beforeExport = responseHistoryStats();
  assert.equal(beforeExport.compressed_entries, 1);
  const handoff = structuredClone(exportResponseHistory());
  assert.equal(handoff.version, 1);
  assert.equal(responseHistoryStats().compressed_entries, 1);

  clearResponseHistoryForTests();
  fakeNow = 50_000;
  configureResponseHistoryForTests({ coldIdleMs: 5_000, overflowIdleMs: 500, now: () => fakeNow });
  importResponseHistory(handoff);
  // Import never blocks synchronously on compression; imported trees stay immediately hot for resumed sessions.
  assert.equal(responseHistoryStats().entries, 3);
  assert.equal(responseHistoryStats().compressed_entries, 0);
  assert.deepEqual(materializeResponseHistory("resp_idle"), compressible);
  assert.deepEqual(materializeResponseHistory("resp_incomp"), incompressible);
  fakeNow += 6_000;
  await flushResponseHistoryCompressionForTests();
  assert.equal(responseHistoryStats().compressed_entries, 2);
  assert.deepEqual(materializeResponseHistory("resp_pinned"), compressible);
});

test("background idle sweep timer compresses cold trees asynchronously without blocking callers", async () => {
  const payload = [{ type: "message", role: "user", content: "idle-background-sweep-".repeat(200) }];
  configureResponseHistoryForTests({
    coldIdleMs: 25,
    overflowIdleMs: 10,
    batchMaxEntries: 2,
    batchIntervalMs: 10,
  });
  assert.equal(rememberResponseHistoryNode({ id: "bg_a", inputItems: payload, outputItems: [] }), true);
  assert.equal(rememberResponseHistoryNode({ id: "bg_b", inputItems: payload, outputItems: [] }), true);
  assert.equal(responseHistoryStats().compressed_entries, 0);

  const deadline = Date.now() + 2_000;
  while (responseHistoryStats().compressed_entries < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const stats = responseHistoryStats();
  assert.equal(stats.compressed_entries, 2);
  assert.equal(stats.hot_trees, 0);
  assert.ok(stats.stored_bytes < stats.bytes * 0.25);
  assert.deepEqual(materializeResponseHistory("bg_a"), payload);
});

test("a large single entry does not add an unbounded serialization to an idle batch", async () => {
  let now = 1_000;
  configureResponseHistoryForTests({ coldIdleMs: 30_000, now: () => now });
  const large = [{ type: "function_call_output", call_id: "large", output: "x".repeat(3 * 1024 * 1024) }];
  const normal = [{ type: "function_call_output", call_id: "normal", output: "y".repeat(600 * 1024) }];
  rememberResponseHistoryNode({ id: "large", inputItems: [], outputItems: large });
  rememberResponseHistoryNode({ id: "normal", inputItems: [], outputItems: normal });
  now += 40_000;
  const result = await flushResponseHistoryCompressionForTests();
  assert.equal(result.compressed, 1);
  assert.equal(responseHistoryStats().compressed_entries, 1);
  assert.deepEqual(materializeResponseHistory("large"), large);
  assert.deepEqual(materializeResponseHistory("normal"), normal);
});

test("clearing history invalidates an in-flight compression without opening a second lane", async () => {
  let now = 1_000;
  configureResponseHistoryForTests({ coldIdleMs: 30_000, now: () => now });
  const old = [{ type: "function_call_output", call_id: "old", output: "old ".repeat(10_000) }];
  const fresh = [{ type: "function_call_output", call_id: "fresh", output: "fresh ".repeat(10_000) }];
  rememberResponseHistoryNode({ id: "old", inputItems: [], outputItems: old });
  now += 40_000;
  const beforeClear = runResponseHistoryCompressionBatchForTests({ scheduleNext: false });
  clearResponseHistoryForTests();
  configureResponseHistoryForTests({ coldIdleMs: 30_000, now: () => now });
  rememberResponseHistoryNode({ id: "fresh", inputItems: [], outputItems: fresh });
  now += 40_000;
  const afterClear = runResponseHistoryCompressionBatchForTests({ scheduleNext: false });
  assert.equal(afterClear, beforeClear, "the discarded worker still owns the lane until its callback");
  await afterClear;
  assert.equal(responseHistoryStats().compressed_entries, 0);
  await flushResponseHistoryCompressionForTests();
  assert.equal(responseHistoryStats().compressed_entries, 1);
  assert.deepEqual(materializeResponseHistory("fresh"), fresh);
});

test("multi-item entries above 2 MiB compress in bounded event-loop slices and rehydrate losslessly", async () => {
  let now = 1_000;
  configureResponseHistoryForTests({ coldIdleMs: 30_000, now: () => now });
  const itemText = `const record = { kind: "tool_output", status: "ok", detail: "repeatable payload" };\n`.repeat(600);
  // ~4.5 MiB total across 90 normal-sized items (~50 KiB each), plus lone surrogate & route metadata.
  const inputItems = Array.from({ length: 90 }, (_, index) => ({
    type: "message",
    role: index % 2 === 0 ? "user" : "assistant",
    content: [{ type: "input_text", text: `turn-${index}:${itemText}${index === 0 ? "\ud800😀" : ""}` }],
  }));
  const outputItems = [{ type: "reasoning", id: "rs_big", encrypted_content: "opaque:\udfff", summary: [] }];
  assert.equal(rememberResponseHistoryNode({
    id: "resp_multi_large",
    inputItems,
    outputItems,
    hasOpaque: true,
    routeAffinity: { model: "gpt-6-astra" },
  }), true);
  const before = responseHistoryStats();
  assert.ok(before.bytes > 3 * 1024 * 1024, `expected >3 MiB multi-item entry, got ${before.bytes}`);
  assert.equal(before.hot_trees, 1);

  now += 40_000;
  const result = await flushResponseHistoryCompressionForTests();
  assert.equal(result.compressed, 1);
  const after = responseHistoryStats();
  assert.equal(after.compressed_entries, 1);
  assert.equal(after.hot_trees, 0);
  assert.ok(after.stored_bytes < after.bytes * 0.25, `expected strong compression: ${after.stored_bytes} / ${after.bytes}`);

  const routeMetadata = [];
  const restored = materializeResponseHistory("resp_multi_large", { routeMetadata });
  assert.deepEqual(restored, [...inputItems, ...outputItems]);
  assert.deepEqual(routeMetadata, [{ affinity: { model: "gpt-6-astra" }, hasOpaque: true }]);

  // Export -> import preserves multi-item large entry compressibility.
  const handoff = structuredClone(exportResponseHistory());
  clearResponseHistoryForTests();
  now = 100_000;
  configureResponseHistoryForTests({ coldIdleMs: 30_000, now: () => now });
  importResponseHistory(handoff);
  now += 40_000;
  const recompressed = await flushResponseHistoryCompressionForTests();
  assert.equal(recompressed.compressed, 1);
  assert.equal(responseHistoryStats().compressed_entries, 1);
});

test("clearing history mid-chunked serialization cancels cleanly without opening a second lane", async () => {
  let now = 1_000;
  configureResponseHistoryForTests({ coldIdleMs: 30_000, now: () => now });
  const chunk = "compressible-segment-".repeat(2500);
  const inputItems = Array.from({ length: 70 }, (_, i) => ({ type: "message", role: "user", content: `${i}:${chunk}` }));
  assert.equal(rememberResponseHistoryNode({ id: "resp_chunk_cancel", inputItems, outputItems: [] }), true);
  now += 40_000;
  const inFlight = runResponseHistoryCompressionBatchForTests({ scheduleNext: false });
  clearResponseHistoryForTests();
  configureResponseHistoryForTests({ coldIdleMs: 30_000, now: () => now });
  const fresh = [{ type: "message", role: "user", content: "fresh-".repeat(400) }];
  assert.equal(rememberResponseHistoryNode({ id: "resp_after_cancel", inputItems: fresh, outputItems: [] }), true);
  now += 40_000;
  const sameLane = runResponseHistoryCompressionBatchForTests({ scheduleNext: false });
  assert.equal(sameLane, inFlight);
  await inFlight;
  assert.equal(responseHistoryStats().compressed_entries, 0);
  await flushResponseHistoryCompressionForTests();
  assert.equal(responseHistoryStats().compressed_entries, 1);
  assert.deepEqual(materializeResponseHistory("resp_after_cancel"), fresh);
});

test("multi-item entries above 2 MiB measure bytes and maxItemBytes in one pass with exact accounting", async () => {
  let now = 1_000;
  configureResponseHistoryForTests({ coldIdleMs: 30_000, now: () => now });
  const payload = `{"tool":"search","status":"ok","snippet":"repeatable-content"}\n`.repeat(800);
  let getterReads = 0;
  const inputItems = Array.from({ length: 70 }, (_, index) => {
    const part = { type: "input_text" };
    Object.defineProperty(part, "text", {
      enumerable: true,
      get() {
        getterReads += 1;
        return `turn-${index}:${payload}`;
      },
    });
    return { type: "message", role: index % 2 === 0 ? "user" : "assistant", content: [part] };
  });
  const outputItems = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }];
  const routeAffinity = { model: "gpt-6-astra" };
  assert.equal(rememberResponseHistoryNode({
    id: "resp_single_pass",
    inputItems,
    outputItems,
    hasOpaque: true,
    routeAffinity,
    takeOwnership: true,
  }), true);
  // Every item must be traversed exactly once on foreground append (no secondary maxItemBytes walk).
  assert.equal(getterReads, 70);
  const before = responseHistoryStats();
  assert.ok(before.bytes > 3 * 1024 * 1024);
  const plainInput = Array.from({ length: 70 }, (_, index) => ({
    type: "message",
    role: index % 2 === 0 ? "user" : "assistant",
    content: [{ type: "input_text", text: `turn-${index}:${payload}` }],
  }));
  const expectedBytes = Buffer.byteLength(JSON.stringify([plainInput, outputItems, { routeAffinity, hasOpaque: true }]), "utf8");
  assert.equal(before.bytes, expectedBytes);

  now += 40_000;
  const result = await flushResponseHistoryCompressionForTests();
  assert.equal(result.compressed, 1);
  assert.deepEqual(materializeResponseHistory("resp_single_pass"), [...plainInput, ...outputItems]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { runWithRequestContext } from '../src/request-context.mjs';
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
} from '../src/response-history.mjs';

test('private handoff preserves opaque history, parent links and source namespaces without changing IDs', () => {
 clearResponseHistoryForTests();
 const context = { historyNamespace: 'source-a' };
 runWithRequestContext(context, () => {
  rememberResponseHistoryNode({ id:'resp-one',inputItems:[{role:'user',content:'synthetic'}],outputItems:[{type:'reasoning',encrypted_content:'synthetic-opaque'}],hasOpaque:true,routeAffinity:{origin:'github',profile:'source-a'} });
  rememberResponseHistoryNode({ id:'resp-two',parentId:'resp-one',inputItems:[{role:'user',content:'next'}],outputItems:[] });
 });
 const expected=runWithRequestContext(context,()=>materializeResponseHistory('resp-two'));
 const state=structuredClone(exportResponseHistory());clearResponseHistoryForTests();importResponseHistory(state);
 assert.deepEqual(runWithRequestContext(context,()=>materializeResponseHistory('resp-two')),expected);
 assert.throws(()=>runWithRequestContext({historyNamespace:'source-b'},()=>materializeResponseHistory('resp-two')),/not available/);
 clearResponseHistoryForTests();
});
test('malformed or cyclic state is refused before any history is published', () => {
 clearResponseHistoryForTests();
 rememberResponseHistoryNode({id:'resp-a',inputItems:[],outputItems:[]});const state=structuredClone(exportResponseHistory());clearResponseHistoryForTests();
 state.entries[0][1].parentId='resp-a';assert.throws(()=>importResponseHistory(state),/Cyclic/);assert.equal(responseHistoryStats().entries,0);
});
test('private handoff round-trips compressed cold trees, LRU order and rejects busy pinned leases', async () => {
 clearResponseHistoryForTests();
 let fakeNow = 1_000;
 configureResponseHistoryForTests({ hotMaxTrees: 2, coldIdleMs: 5_000, overflowIdleMs: 500, now: () => fakeNow });
 const context = { historyNamespace: 'source-a' };
 const payloadA = [{ type: 'message', role: 'user', content: 'cold-handoff-alpha-'.repeat(160) + '\ud800' }];
 const payloadB = [{ type: 'message', role: 'user', content: 'hot-handoff-beta-'.repeat(160) }];
 runWithRequestContext(context, () => {
  rememberResponseHistoryNode({ id: 'resp-alpha', inputItems: payloadA, outputItems: [], hasOpaque: true, routeAffinity: { origin: 'github', profile: 'source-a' } });
  fakeNow += 6_000;
  rememberResponseHistoryNode({ id: 'resp-beta', inputItems: payloadB, outputItems: [] });
 });
 await flushResponseHistoryCompressionForTests();
 assert.equal(responseHistoryStats().compressed_entries, 1);

 const lease = runWithRequestContext(context, () => acquireResponseHistorySnapshot('resp-alpha'));
 assert.throws(() => exportResponseHistory(), /busy/);
 lease.release();

 const state = structuredClone(exportResponseHistory());
 assert.equal(state.version, 1);
 assert.deepEqual(state.roots, ['\0source-a\0resp-alpha', '\0source-a\0resp-beta']);

 clearResponseHistoryForTests();
 importResponseHistory(state);
 assert.equal(responseHistoryStats().entries, 2);
 assert.equal(responseHistoryStats().compressed_entries, 0);
 assert.deepEqual(runWithRequestContext(context, () => materializeResponseHistory('resp-alpha')), payloadA);
 assert.deepEqual(runWithRequestContext(context, () => materializeResponseHistory('resp-beta')), payloadB);
 clearResponseHistoryForTests();
});

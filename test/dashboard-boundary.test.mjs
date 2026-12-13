import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runInNewContext, Script } from 'node:vm';
import { invokeAdapter } from '../test-support/adapter.mjs';
import {
  clearDashboardAssetCache,
  configureDashboardAssetCache,
  dashboardAssetCacheStats,
  serveDashboard,
} from '../src/dashboard.mjs';
import { DASHBOARD_ASSETS } from '../src/dashboard-assets.mjs';

function fixture(){
 class Node{constructor(){this.children=[];this.events={};}setAttribute(){}append(...nodes){this.children.push(...nodes);}remove(){this.removed=true;}addEventListener(name,fn){this.events[name]=fn;}}
 const root=new Node(),context={document:{getElementById:()=>root,createElement:()=>new Node()},ccdxLanguage:{set(node,key){node.textContent=key;}}};
 runInNewContext(fs.readFileSync(new URL('../src/dashboard/view-boundary.js',import.meta.url),'utf8'),context);
 return {root,create:context.ccdxViewBoundary.create};
}
test('optional initialization failure stays local and retry replays the latest bounded view state',()=>{
 const f=fixture();let broken=true,applied;
 const a=f.create('usage',()=>{if(broken)throw Error('synthetic');return {draw(value){applied=value;},get data(){return applied;}};},['draw']);
 a.draw('old');a.draw('latest');assert.equal(f.root.children.length,1);
 const b=f.create('settings',()=>({draw:()=>42}),['draw']);assert.equal(b.draw(),42);
 broken=false;f.root.children[0].children[1].events.click();assert.equal(applied,'latest');assert.equal(a.data,'latest');
});
test('an asynchronous drawing rejection is contained and cleanup still runs',async()=>{
 const f=fixture();let stopped=0;
 const a=f.create('usage',()=>({draw:async()=>{throw Error('synthetic');},stopMotion:()=>{stopped++;}}),['draw','stopMotion']);
 await a.draw();a.stopMotion();assert.equal(stopped,1);assert.equal(f.root.children.length,1);
});
test('dashboard resource validators distinguish HTML, content changes and mismatched versions',async()=>{
 const headers={host:'127.0.0.1:2026'};
 const first=await invokeAdapter({}, {method:'GET',url:'/flow.js',headers});assert.equal(first.status,200);assert.match(first.headers.etag||first.headers.ETag,/^"[a-f0-9]{64}"$/);
 const etag=first.headers.etag||first.headers.ETag;
 const same=await invokeAdapter({}, {method:'GET',url:'/flow.js',headers:{...headers,'if-none-match':etag}});assert.equal(same.status,304);assert.equal(same.text,'');
 const changed=await invokeAdapter({}, {method:'GET',url:'/flow.js',headers:{...headers,'if-none-match':'"other"'}});assert.equal(changed.status,200);
 const wrong=await invokeAdapter({}, {method:'GET',url:'/flow.js?v=0.0.0',headers});assert.equal(wrong.status,409);assert.equal(wrong.headers['Cache-Control'],'no-store');
 const html=await invokeAdapter({}, {method:'GET',url:'/',headers});assert.equal(html.headers['Cache-Control'],'no-store');assert.match(html.text,/language-boot\.js\?v=\d+\.\d+\.\d+/);
 for(const match of html.text.matchAll(/src="(\/[a-z-]+\.js(?:\?[^\"]*)?)"/g)){
  const asset=await invokeAdapter({}, {method:'GET',url:match[1],headers});assert.equal(asset.status,200,match[1]);
  assert.match(asset.headers['Content-Type'],/javascript/);
 }
});
test('deferred language and dashboard entries deliver shared dependencies in order',async()=>{
 const headers={host:'127.0.0.1:2026'},html=await invokeAdapter({}, {method:'GET',url:'/',headers});
 const deferred=[...html.text.matchAll(/<script src="([^"]+)" defer>/g)].map(match=>match[1]);
 assert.deepEqual(deferred.map(url=>url.split('?')[0]),['/language-boot.js']);
 const version=new URL(deferred[0],'http://localhost').search;
 const entryUrl='/dashboard.js'+version;
 const entry=await invokeAdapter({}, {method:'GET',url:entryUrl,headers});assert.equal(entry.status,200);
 const provider=entry.text.indexOf('globalThis.ccdxViewBoundary ='),consumer=entry.text.indexOf('globalThis.ccdxViewBoundary.create(');
 assert.ok(provider>=0&&consumer>provider);assert.ok(entry.text.includes('globalThis.ccdxRefresh ='));
 assert.doesNotThrow(()=>new Script(entry.text));
 const compact=await invokeAdapter({}, {method:'GET',url:'/language-en.js'+version,headers});
 const bilingual=await invokeAdapter({}, {method:'GET',url:'/language.js'+version,headers});
 assert.ok(Buffer.byteLength(compact.text)<Buffer.byteLength(bilingual.text)-25000);assert.doesNotThrow(()=>new Script(compact.text));
 assert.ok(!entry.text.includes('globalThis.ccdxDashboardUsage ='));
 const cached=await invokeAdapter({}, {method:'GET',url:entryUrl,headers:{...headers,'if-none-match':entry.headers.ETag||entry.headers.etag}});
 assert.equal(cached.status,304);assert.equal(cached.text,'');
});

test('dashboard text asset cache evicts idle buffers and reloads seamlessly with matching ETag', async () => {
  const prevIdleMs = dashboardAssetCacheStats().idleMs;
  clearDashboardAssetCache();
  configureDashboardAssetCache({ idleMs: 40 });
  const runRequest = async (url, extraHeaders = {}) => {
    let status = 0, headers = {}, body = Buffer.alloc(0);
    const req = { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:2026', ...extraHeaders } };
    const res = {
      writeHead(code, hdrs) { status = code; headers = hdrs; },
      end(chunk) { if (chunk) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); },
    };
    await serveDashboard(req, res, url.split('?')[0]);
    return { status, headers, body };
  };
  try {
    const first = await runRequest('/flow.js');
    assert.equal(first.status, 200);
    assert.ok(first.body.length > 0);
    assert.equal(dashboardAssetCacheStats().entries, 1);

    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(dashboardAssetCacheStats().entries, 0, 'idle cache timer must release buffered text assets');

    const reloaded = await runRequest('/flow.js', { 'if-none-match': first.headers.ETag });
    assert.equal(reloaded.status, 304);
    assert.equal(reloaded.headers.ETag, first.headers.ETag);
    assert.equal(dashboardAssetCacheStats().entries, 1);
  } finally {
    clearDashboardAssetCache();
    configureDashboardAssetCache({ idleMs: prevIdleMs });
  }
});

test('view-boundary prefetch deduplicates versioned route assets, skips loaded scripts, and retries after errors', async () => {
  const fetched = [];
  let arrayBuffersRead = 0;
  let failOnce = true;
  class Node {
    constructor() { this.children = []; this.events = {}; }
    setAttribute() {}
    append(...nodes) { this.children.push(...nodes); }
    remove() { this.removed = true; }
    addEventListener(name, fn) { this.events[name] = fn; }
  }
  const head = new Node();
  const context = {
    URL,
    document: {
      currentScript: { src: 'http://127.0.0.1:2026/dashboard.js?v=1.6.17' },
      head,
      getElementById: () => new Node(),
      createElement: () => new Node(),
    },
    ccdxLanguage: { set(node, key) { node.textContent = key; } },
    async fetch(url, init) {
      fetched.push({ url, init });
      if (url.includes('/usage.js') && failOnce) {
        failOnce = false;
        throw new Error('transient');
      }
      return {
        ok: true,
        async arrayBuffer() { arrayBuffersRead += 1; return new ArrayBuffer(0); },
      };
    },
  };
  runInNewContext(fs.readFileSync(new URL('../src/dashboard/view-boundary.js', import.meta.url), 'utf8'), context);

  context.ccdxViewBoundary.prefetch(['context', 'usage', 'context']);
  await new Promise(setImmediate);
  assert.deepEqual(fetched.map(item => item.url), [
    'http://127.0.0.1:2026/context.js?v=1.6.17',
    'http://127.0.0.1:2026/usage.js?v=1.6.17',
  ]);
  assert.equal(fetched[0].init.credentials, 'same-origin');
  assert.equal(fetched[0].init.priority, 'low');
  assert.equal(arrayBuffersRead, 1, 'only successful prefetch commits response body');

  context.ccdxViewBoundary.prefetch(['context', 'usage']);
  await new Promise(setImmediate);
  assert.deepEqual(fetched.map(item => item.url), [
    'http://127.0.0.1:2026/context.js?v=1.6.17',
    'http://127.0.0.1:2026/usage.js?v=1.6.17',
    'http://127.0.0.1:2026/usage.js?v=1.6.17',
  ]);
  assert.equal(arrayBuffersRead, 2);

  const loadPending = context.ccdxViewBoundary.load('flow');
  head.children[0].events.load();
  await loadPending;
  const before = fetched.length;
  context.ccdxViewBoundary.prefetch(['flow']);
  await new Promise(setImmediate);
  assert.equal(fetched.length, before);

  // Every route script referenced by ui.js hover/focus prefetch must exist in DASHBOARD_ASSETS.
  const uiSource = fs.readFileSync(new URL('../src/dashboard/ui.js', import.meta.url), 'utf8');
  const routeMapMatch = uiSource.match(/const sidebarRouteAssets = \{([\s\S]*?)\};/);
  assert.ok(routeMapMatch, 'expected sidebarRouteAssets map in ui.js');
  const assetNames = [...routeMapMatch[1].matchAll(/"([a-z-]+)"/g)].map(m => m[1]);
  assert.ok(assetNames.length >= 10);
  for (const name of assetNames) {
    assert.ok(DASHBOARD_ASSETS.has(`/${name}.js`), `prefetched asset /${name}.js must exist in DASHBOARD_ASSETS`);
  }
});

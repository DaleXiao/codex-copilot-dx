import test from "node:test";
import assert from "node:assert/strict";
import { createApiCatalogRefresh } from "../src/api-catalog-refresh.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { admittedSource, createSourceAdmission } from "../src/source-admission.mjs";

const deferred = () => { let resolve;const promise = new Promise(done => { resolve = done; });return { promise, resolve }; };

test("a failed catalog probe does not cool the same source's subsequent production request", async () => {
  const methods = [], scheduler = createSourceAdmission();
  const source = admittedSource(createApiProvider({
    config: { id: "api_probe", name: "Fixture", base_url: "https://fixture.test/v1",
      endpoints: { responses: "https://fixture.test/v1/responses" }, models: [{ id: "m", protocols: ["responses"] }], secret_ref: "a".repeat(32) },
    env: {}, secrets: { get: async () => "synthetic-key" },
    networkFactory: async () => ({ close() {}, async fetch(_url, init) {
      methods.push(init.method);
      return init.method === "GET" ? Response.json({ error: { code: "insufficient_quota" } }, { status: 429, headers: { "Retry-After": "120" } })
        : Response.json({ id: "fixture", output: [] });
    } }),
  }), scheduler);
  try {
    await assert.rejects(source.discover(), { code: "ccdx_api_catalog_http_429" });
    const reply = await source.client.responses({ model: "m", input: "fixture" });
    assert.equal(reply.status, 200);
    await reply.json();
    assert.deepEqual(methods, ["GET", "POST"]);
    assert.ok(scheduler.snapshot().every(row => !row.retry_after_ms && !row.model_limits?.length));
  } finally { source.close();scheduler.close(); }
});
test("catalog reads join, cancel obsolete generations and publish only current results", async () => {
  let selected = { enabled: true, version: "one", models: [] }, releases = 0;
  const pending = [], commits = [], states = [];
  const refresh = createApiCatalogRefresh({ config: () => selected, revision: item => item.version,
    source: () => ({ discover({ signal }) { const read = deferred();pending.push({ ...read, signal });return read.promise; } }),
    track: () => () => { releases++; }, commit: async (_id, models, _version, _at, active) => { assert.ok(active());commits.push(models); }, onState: (_id, state) => states.push(state) });
  const first = refresh.refresh("api"), joined = refresh.refresh("api");
  assert.equal(pending.length, 1);
  selected = { ...selected, version: "two" };refresh.invalidate();assert.equal(pending[0].signal.aborted, true);
  const old = Promise.allSettled([first, joined]);const second = refresh.refresh("api");
  pending[0].resolve([{ id: "old" }]);pending[1].resolve([{ id: "current" }]);
  assert.ok((await old).every(result => result.status === "rejected"));await second;
  assert.deepEqual(commits, [[{ id: "current" }]]);assert.equal(releases, 2);assert.equal(states.at(-1).state, "ready");
  await refresh.close();
});

test("explicit cancellation preserves last-good results and does not record a failed read", async () => {
  const read = deferred(), states = [];let release = 0, commits = 0;
  const refresh = createApiCatalogRefresh({ config: () => ({ enabled: true, models: [] }), revision: () => "same",
    source: () => ({ discover: () => read.promise }), track: () => () => { release++; }, commit: async () => { commits++; }, onState: (_id, state) => states.push(state) });
  const job = refresh.refresh("api");refresh.cancel("api");const settled = assert.rejects(job, { code: "ccdx_connections_conflict" });
  read.resolve([{ id: "cancelled" }]);await settled;assert.equal(commits, 0);assert.equal(release, 1);assert.equal(states.at(-1).state, "cancelled");await refresh.close();
});

test('background catalog failures back off without blocking explicit recovery or publishing empty models', async () => {
 let now=1000, calls=0, published=0, fail=true;
 const refresh=createApiCatalogRefresh({now:()=>now,config:()=>({enabled:true,models:[]}),revision:()=> 'one',
  source:()=>({discover:async()=>{calls++;if(fail)throw Object.assign(Error('synthetic'),{code:'ccdx_api_catalog_http_503',statusCode:503});return [{id:'recovered'}];}}),
  track:()=>()=>{},commit:async()=>{published++;},onState:()=>{}});
 await assert.rejects(refresh.refresh('api'));now+=60001;
 await assert.rejects(refresh.refresh('api'));assert.equal(calls,2);now+=60001;
 await assert.rejects(refresh.refresh('api'));assert.equal(calls,2,'background retry waits five minutes after its second failure');
 fail=false;await refresh.refresh('api',true);assert.equal(calls,3);assert.equal(published,1);
 await refresh.close();
});

test('catalog Retry-After is honored even on explicit refresh; source revisions invalidate it',async()=>{
 let now=1,calls=0,version='one';
 const refresh=createApiCatalogRefresh({now:()=>now,config:()=>({enabled:true,models:[]}),revision:()=>version,
  source:()=>({discover:async()=>{calls++;throw Object.assign(Error('limited'),{code:'ccdx_api_catalog_http_429',retryAfterMs:300000});}}),track:()=>()=>{},commit:async()=>{},onState:()=>{}});
 await assert.rejects(refresh.refresh('api'));now+=60001;await assert.rejects(refresh.refresh('api',true));assert.equal(calls,1);
 version='two';refresh.invalidate();await assert.rejects(refresh.refresh('api',true));assert.equal(calls,2);await refresh.close();
});

test("discover releases source admission and preserves catalog HTTP error when non-OK body cancel rejects", async () => {
  const scheduler = createSourceAdmission({ initialLimit: 1, maxQueued: 0 });
  let cancelled = 0;
  const source = admittedSource(createApiProvider({
    config: { id: "api_cancel_err", name: "Fixture", base_url: "https://fixture.test/v1",
      endpoints: { responses: "https://fixture.test/v1/responses" }, models: [{ id: "m", protocols: ["responses"] }], secret_ref: "a".repeat(32) },
    env: {}, secrets: { get: async () => "synthetic-key" },
    networkFactory: async () => ({ close() {}, async fetch() {
      const body = new ReadableStream({
        pull() {},
        cancel() { cancelled++; return Promise.reject(new Error("stream cancel boom")); },
      });
      return new Response(body, { status: 429, headers: { "Retry-After": "90" } });
    } }),
  }), scheduler);
  try {
    await assert.rejects(source.discover(), error =>
      error.code === "ccdx_api_catalog_http_429" && error.retryAfterMs === 90000);
    assert.equal(cancelled, 1);
    assert.ok(scheduler.snapshot().every(row => row.in_flight === 0));
  } finally { source.close(); scheduler.close(); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiProvider } from '../src/providers/api.mjs';
import { proxyCopilotResponses } from '../src/responses-proxy.mjs';
import { createAdapterHandler } from '../src/adapter.mjs';
import { createRequestAdmission } from '../src/request-admission.mjs';
import { invokeAdapterRequest } from '../test-support/adapter.mjs';
import { Readable } from 'node:stream';
import { createUpstreamErrorCapture } from '../src/upstream-error-capture.mjs';
import { runWithRequestContext } from '../src/request-context.mjs';

test('only Kimi coding Responses groups complete parallel image results around its resize notice', async () => {
  const call = id => ({ type: 'function_call', name: 'view_image', call_id: id, arguments: '{}' });
  const output = id => ({ type: 'function_call_output', call_id: id, output: 'fixture-' + id });
  const notice = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<image_resize_notice>fixture</image_resize_notice>' }] };
  const followup = { type: 'message', role: 'user', content: 'next' };
  const input = [call('a'), call('b'), output('a'), notice, output('b'), followup];
  for (const [base, expected] of [
    ['https://api.kimi.com/coding/v1', [call('a'), call('b'), output('a'), output('b'), notice, followup]],
    ['https://example.test/v1', input],
  ]) {
    let wire;
    const provider = createApiProvider({
      config: { id: 'api_kimi', name: 'Fixture', base_url: base, endpoints: { responses: base + '/responses' },
        secret_ref: 'a'.repeat(32), auth_header: 'bearer', models: [{ id: 'fixture', protocols: ['responses'] }] },
      env: {}, secrets: { get: async () => 'synthetic-key' }, networkFactory: async () => ({
        close() {}, async fetch(_url, init) {
          wire = JSON.parse(init.body).input;
          return wire[3]?.role === 'developer' && base.includes('api.kimi.com')
            ? Response.json({ error: { message: 'tool_call_ids did not have response messages' } }, { status: 400 })
            : Response.json({ id: 'fixture', output: [] });
        },
      }),
    });
    try {
      const request = { model: 'fixture', input: structuredClone(input) };
      assert.equal((await provider.client.responses(request)).status, 200);
      assert.deepEqual(wire, expected);
      assert.deepEqual(request.input, input);
      const split = [call('a'), call('b'), output('a'), notice, followup, output('b')];
      await provider.client.responses({ model: 'fixture', input: split });
      assert.deepEqual(wire, split);
    } finally { provider.close(); }
  }
});

test('Messages input-limit failures retain native recovery semantics without exposing vendor prose', async () => {
  let message;const provider=createApiProvider({env:{},secrets:{get:async()=> 'synthetic-key'},config:{id:'api_context',name:'Context',base_url:'https://example.test/v1',endpoints:{messages:'https://example.test/v1/messages'},auth_header:'bearer',secret_ref:'a'.repeat(32),models:[{id:'m',protocols:['messages']}]},
    networkFactory:async()=>({close(){},fetch:async()=>Response.json({error:{type:'invalid_request_error',message}},{status:400})})});
  try {
    for (const [vendor,code,marker] of [['Range of input length should be [1, 1048576]','input_length_invalid','Range of input length should be [1, 1048576].'],
      ['Input tokens exceed context window; content: fixture-private','context_length_exceeded','prompt is too long']]) {
      message=vendor;const response=await provider.client.messages({model:'m',messages:[{role:'user',content:'synthetic'}],max_tokens:32}),body=await response.json();
      assert.equal(response.status,400);assert.equal(body.error.type,'invalid_request_error');assert.equal(body.error.upstream_code,code);
      assert.ok(body.error.message.includes(marker));assert.doesNotMatch(JSON.stringify(body),/fixture-private/);
      assert.equal(body.error.code,'ccdx_api_http_400');
    }
    message='Invalid field; content: fixture-private';const body=await(await provider.client.messages({model:'m',messages:[],max_tokens:32})).json();
    assert.equal(body.error.type,'api_error');assert.doesNotMatch(body.error.message,/prompt is too long|fixture-private/);
  } finally {await provider.close();}
});

test('one-shot diagnostics stay on the original provider path and redact credentials before retention', async () => {
  const capture = createUpstreamErrorCapture(), observed = [], key = 'fixture-private-literal';
  const provider = createApiProvider({ config: { id: 'api_capture', name: 'Capture', base_url: 'https://example.test/v1',
    endpoints: { messages: 'https://example.test/v1/messages' }, secret_ref: 'a'.repeat(32), auth_header: 'bearer', models: [{ id: 'kimi', protocols: ['messages'] }] },
    env: {}, errorCapture: capture, secrets: { get: async () => key }, networkFactory: async () => ({ close() {}, fetch: async () =>
      Response.json({ error: { type: 'invalid_request_error', message: 'Unexpected message field; key=' + key + '; content: private request echo' } }, { status: 400 }) }) });
  const request = id => runWithRequestContext({ requestId: id, onHttpError: e => observed.push(e) }, () => provider.client.messages({ model: 'kimi', max_tokens: 32, messages: [] }));
  try {
    await request('before');assert.deepEqual(observed, []);
    capture.arm('api_capture', 'kimi');const response = await request('chosen');
    assert.equal(response.status, 400);assert.equal(capture.snapshot().state, 'captured');
    assert.equal(capture.snapshot().request_id, 'chosen');assert.equal(observed.length, 1);
    assert.doesNotMatch(JSON.stringify(observed) + JSON.stringify(capture.snapshot()), /fixture-private-literal|private request echo/);
    assert.doesNotMatch(await response.text(), /Unexpected message field|fixture-private-literal|private request echo/);
    await request('after');assert.equal(observed.length, 1);
  } finally { provider.close(); }
});

test('Responses errors retain safe JSON and backoff in streaming and JSON requests', async () => {
  for (const stream of [false, true]) for (const status of [401, 403, 429, 500, 503]) {
    let calls = 0, cancelled = 0;
    const provider = createApiProvider({ config: { id: 'api_errors', name: 'Errors', enabled: true, base_url: 'https://example.test/v1',
      endpoints: { responses: 'https://example.test/v1/responses' }, secret_ref: 'a'.repeat(64), auth_header: 'bearer', models: [{ id: 'test', protocols: ['responses'] }] },
      env: {}, platform: 'linux', secrets: { get: async () => 'synthetic-private-key' }, networkFactory: async () => ({ close() {}, fetch: async () => {
        calls++;return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status, headers: { 'Retry-After': '12' } });
      } }) });
    const res = { headersSent: false, writeHead(code, headers) { this.status = code;this.headers = headers;this.headersSent = true; }, end(text) { this.text = text; } };
    try {
      await proxyCopilotResponses({ body: { model: 'test', input: 'synthetic', stream }, surface: 'responses' }, {}, res,
        provider.client.responses, { compatibility: provider.compatibility });
      assert.equal(res.status, status);assert.equal(JSON.parse(res.text).error.code, `ccdx_api_http_${status}`);
      assert.equal(res.headers['Retry-After'], '12');assert.equal(calls, 1);assert.equal(cancelled, 1);
      assert.doesNotMatch(res.text, /synthetic-private-key/);
    } finally { provider.close(); }
  }
});

test('sanitized upstream reason survives both Responses modes without exposing vendor text', async () => {
  for (const stream of [false, true]) {
    let calls = 0;
    const provider = createApiProvider({ config: { id: 'api_errors', name: 'Errors', enabled: true, base_url: 'https://example.test/v1',
      endpoints: { responses: 'https://example.test/v1/responses' }, secret_ref: 'a'.repeat(64), auth_header: 'bearer', models: [{ id: 'test', protocols: ['responses'] }] },
      env: {}, platform: 'linux', secrets: { get: async () => 'synthetic-private-key' }, networkFactory: async () => ({ close() {}, fetch: async () => {
        calls++;return Response.json({ error: { code: 'rate_limit_exceeded', message: 'synthetic-private-key and prompt' } }, { status: 429, headers: { 'Retry-After': '12' } });
      } }) });
    const res = { headersSent: false, writeHead(code, headers) { this.status = code;this.headers = headers;this.headersSent = true; }, end(text) { this.text = text; } };
    try {
      await proxyCopilotResponses({ body: { model: 'test', input: 'synthetic', stream }, surface: 'responses' }, {}, res,
        provider.client.responses, { compatibility: provider.compatibility });
      const error = JSON.parse(res.text).error;
      assert.equal(error.code, 'ccdx_api_http_429');assert.equal(error.upstream_code, 'rate_limit_exceeded');
      assert.equal(res.headers['Retry-After'], '12');assert.equal(calls, 1);assert.doesNotMatch(res.text, /synthetic-private-key|prompt/);
    } finally { provider.close(); }
  }
});

test('a slow API error releases the Responses admission before reading its body', async () => {
  let reading, released = 0;const started = new Promise(resolve => { reading = resolve; });
  const provider = createApiProvider({ config: { id: 'api_errors', name: 'Errors', enabled: true, base_url: 'https://example.test/v1',
    endpoints: { responses: 'https://example.test/v1/responses' }, secret_ref: 'a'.repeat(64), auth_header: 'bearer', models: [{ id: 'test', protocols: ['responses'] }] },
    env: {}, platform: 'linux', secrets: { get: async () => 'synthetic-key' }, networkFactory: async () => ({ close() {}, fetch: async () =>
      new Response(new ReadableStream({ pull() { reading();return new Promise(() => {}); }, cancel() {} }), { status: 429 }) }) });
  const res = { headersSent: false, writeHead(code) { this.status = code;this.headersSent = true; }, end(text) { this.text = text; } };
  try {
    const pending = proxyCopilotResponses({ body: { model: 'test', input: 'synthetic', stream: false }, surface: 'responses' }, {}, res,
      provider.client.responses, { compatibility: provider.compatibility, releaseRequest: () => { released++; } });
    await started;await new Promise(setImmediate);assert.equal(released, 1);await pending;assert.equal(res.status, 429);
  } finally { provider.close(); }
});

test('a successful conversation is admitted while another API error body is delayed', { timeout: 5000 }, async t => {
  let reading;const started = new Promise(resolve => { reading = resolve; });
  const provider = createApiProvider({ config: { id: 'api_errors', name: 'Errors', enabled: true, base_url: 'https://example.test/v1',
    endpoints: { responses: 'https://example.test/v1/responses' }, secret_ref: 'a'.repeat(64), auth_header: 'bearer', models: [{ id: 'test', protocols: ['responses'] }] },
    env: {}, platform: 'linux', secrets: { get: async () => 'synthetic-key' }, networkFactory: async () => ({ close() {}, fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (JSON.stringify(body.input).includes('failure')) return new Response(new ReadableStream({ pull() { reading();return new Promise(() => {}); }, cancel() {} }), { status: 429 });
      return Response.json({ id: 'resp_fixture', object: 'response', status: 'completed', model: 'test', output: [] });
    } }) });
  const admission = createRequestAdmission({ maxBytes: 512, maxQueued: 4 });
  const handler = createAdapterHandler({ provider, codexClient: provider.client, modelRegistry: provider.registry, acquireRequest: admission,
    privacy: { wrap: fn => fn, restoreResponse: (_res, value) => value, snapshot: () => ({}), close() {} } });
  t.after(() => { handler.cleanup?.();provider.close(); });
  const call = input => {
    const bytes = Buffer.from(JSON.stringify({ model: 'test', input, stream: false })), req = Readable.from([bytes]);
    req.headers = { host: '127.0.0.1:2026', 'content-type': 'application/json', 'content-length': String(bytes.length) };
    req.method = 'POST';req.url = '/v1/responses';req.socket = { remoteAddress: '127.0.0.1' };
    return invokeAdapterRequest({}, req, handler);
  };
  const failure = call('failure' + 'x'.repeat(350));await started;await new Promise(setImmediate);
  assert.equal(admission.stats().activeBytes, 0);
  const success = await call('success' + 'x'.repeat(350));assert.equal(success.status, 200);
  assert.equal((await failure).status, 429);assert.equal(admission.stats().queued, 0);
});

test('Custom API responsesCompact strips Copilot-only compaction_trigger and stream, and 400 unsupported classifies as compaction_unavailable', async t => {
  const { classifyUpstreamError } = await import('../src/safe-upstream-error.mjs');
  const sent = [];
  const provider = createApiProvider({
    config: { id: 'api_compact', name: 'OpenAI', base_url: 'https://api.test', endpoints: { responses: 'https://api.test/v1/responses' }, models: [{ id: 'gpt-5', protocols: ['responses'] }] },
    secrets: { get: async () => 'k' }, env: {},
    networkFactory: async () => ({ healthy: () => true, close() {}, retire: async () => {}, async fetch(url, init) {
      sent.push({ url, body: JSON.parse(init.body) });
      return Response.json({ id: 'resp_cmp', object: 'response.compaction', output: [{ type: 'compaction', encrypted_content: 'opaque' }] });
    } }),
  });
  t.after(() => provider.close());
  const resp = await provider.client.responsesCompact({
    model: 'gpt-5', stream: false,
    input: [{ type: 'message', role: 'user', content: 'hi' }, { type: 'compaction_trigger' }],
  });
  assert.equal(resp.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://api.test/v1/responses/compact');
  assert.equal(Object.hasOwn(sent[0].body, 'stream'), false);
  assert.deepEqual(sent[0].body.input, [{ type: 'message', role: 'user', content: 'hi' }]);

  assert.equal(classifyUpstreamError({ error: { message: 'Invalid URL (POST /v1/responses/compact)' } }, 400)?.code, 'compaction_unavailable');
  assert.equal(classifyUpstreamError({ error: { message: 'Compaction is not supported for this model' } }, 400)?.code, 'compaction_unavailable');
});

test('content policy refusals classify cleanly and propagate non-retryable X-Should-Retry: false', async t => {
  const { classifyUpstreamError } = await import('../src/safe-upstream-error.mjs');
  for (const [status, message] of [
    [400, 'Output blocked by content filtering policy'],
    [400, 'This request violates our Usage Policy and cannot be fulfilled.'],
    [403, 'The response was filtered due to Azure content management policy.'],
    [422, 'Prompt rejected by safety policy safeguards.'],
  ]) {
    assert.equal(classifyUpstreamError({ error: { message } }, status)?.code, 'content_policy_violation');
  }
  assert.equal(classifyUpstreamError({ error: { message: 'Invalid parameter: temperature must be between 0 and 1' } }, 400), null);

  let nextResponse;
  const provider = createApiProvider({
    config: {
      id: 'api_policy', name: 'Policy', base_url: 'https://example.test/v1',
      endpoints: { messages: 'https://example.test/v1/messages' },
      auth_header: 'bearer', secret_ref: 'a'.repeat(32),
      models: [{ id: 'm', protocols: ['messages'] }],
    },
    env: {}, secrets: { get: async () => 'synthetic-key' },
    networkFactory: async () => ({ close() {}, fetch: async () => nextResponse() }),
  });
  t.after(() => provider.close());

  nextResponse = () => Response.json(
    { error: { type: 'invalid_request_error', message: 'Output blocked by content filtering policy; echo: private-text' } },
    { status: 400 },
  );
  const policyRes = await provider.client.messages({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 });
  const policyBody = await policyRes.json();
  assert.equal(policyRes.status, 400);
  assert.equal(policyRes.headers.get('x-should-retry'), 'false');
  assert.equal(policyBody.error.type, 'invalid_request_error');
  assert.equal(policyBody.error.upstream_code, 'content_policy_violation');
  assert.doesNotMatch(JSON.stringify(policyBody), /private-text/);

  nextResponse = () => Response.json(
    { error: { message: 'Upstream rejected request' } },
    { status: 500, headers: { 'x-should-retry': 'false' } },
  );
  const noRetryRes = await provider.client.messages({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 });
  assert.equal(noRetryRes.status, 500);
  assert.equal(noRetryRes.headers.get('x-should-retry'), 'false');

  nextResponse = () => Response.json(
    { error: { message: 'Transient error' } },
    { status: 500, headers: { 'x-should-retry': 'true' } },
  );
  const retryTrueRes = await provider.client.messages({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 });
  assert.equal(retryTrueRes.headers.get('x-should-retry'), null);
});

test('Custom API preserves content_policy_violation and X-Should-Retry: false for structured content_filter/policy_violation/safety codes', async t => {
  let nextResponse;
  const provider = createApiProvider({
    config: {
      id: 'api_structured_policy', name: 'Structured Policy', base_url: 'https://example.test/v1',
      endpoints: { responses: 'https://example.test/v1/responses', messages: 'https://example.test/v1/messages' },
      auth_header: 'bearer', secret_ref: 'a'.repeat(32),
      models: [{ id: 'm', protocols: ['responses', 'messages'] }],
    },
    env: {}, secrets: { get: async () => 'synthetic-key' },
    networkFactory: async () => ({ close() {}, fetch: async () => nextResponse() }),
  });
  t.after(() => provider.close());

  const cases = [
    [400, { error: { code: 'content_filter', type: 'invalid_request_error', param: 'input', message: 'Input validation failed; private-echo' } }],
    [422, { error: { code: 'content_filter', type: 'invalid_request_error', param: 'input', message: 'Input validation failed; private-echo' } }],
    [400, { error: { code: 'invalid_request_error', type: 'content_filter', param: 'input', message: 'Input validation failed; private-echo' } }],
    [400, { error: { code: 'policy_violation', type: 'invalid_request_error', param: 'input', message: 'Input validation failed; private-echo' } }],
    [422, { error: { code: 'invalid_request_error', type: 'policy_violation', param: 'input', message: 'Input validation failed; private-echo' } }],
    [400, { error: { code: 'safety', type: 'invalid_request_error', param: 'input', message: 'Input validation failed; private-echo' } }],
    [422, { error: { code: 'invalid_request_error', type: 'safety', param: 'input', message: 'Input validation failed; private-echo' } }],
  ];

  for (const [status, upstreamBody] of cases) {
    const label = `${status} ${JSON.stringify(upstreamBody)}`;
    nextResponse = () => Response.json(upstreamBody, { status });
    const compactRes = await provider.client.responsesCompact({ model: 'm', input: [{ type: 'message', role: 'user', content: 'hi' }] });
    const compactText = await compactRes.text();
    const compactJson = JSON.parse(compactText);
    assert.equal(compactRes.status, status, label);
    assert.equal(compactRes.headers.get('x-should-retry'), 'false', label);
    assert.equal(compactJson.error.code, `ccdx_api_http_${status}`, label);
    assert.equal(compactJson.error.upstream_code, 'content_policy_violation', label);
    assert.doesNotMatch(compactText, /private-echo/, label);

    nextResponse = () => Response.json(upstreamBody, { status });
    const msgRes = await provider.client.messages({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 });
    const msgText = await msgRes.text();
    const msgJson = JSON.parse(msgText);
    assert.equal(msgRes.status, status, label);
    assert.equal(msgRes.headers.get('x-should-retry'), 'false', label);
    assert.equal(msgJson.error.type, 'invalid_request_error', label);
    assert.equal(msgJson.error.upstream_code, 'content_policy_violation', label);
    assert.doesNotMatch(msgText, /private-echo/, label);
  }
});

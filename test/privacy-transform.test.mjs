import test from "node:test";
import assert from "node:assert/strict";
import { maskPrivacyRequest, observePrivacyDelivery, createPrivacyStream, protectPrivacyResponse, createPrivacyRuleCache, collectPrivacyTextSpans, restorePrivacyMappings } from "../src/privacy-transform.mjs";
import { runWithRequestContext } from "../src/request-context.mjs";

const secret = Buffer.alloc(32, 7), noModel = async texts => texts.map(() => []);
const key = "ghp_" + "a".repeat(36);
const options = { protocol: "messages", client: "claude_app", secret, find: noModel };
const body = text => ({ model: "model", messages: [{ role: "user", content: text }], max_tokens: 64 });
test("delivery counts distinct restored and unresolved placeholders without publishing identifiers", async () => {
  const session=await maskPrivacyRequest(body(key),options);
  const known=session.body.messages[0].content, missing="{{CCDX_"+"1".repeat(24)+"}}";
  const delivery=observePrivacyDelivery(session), observations=[];
  runWithRequestContext({streamPerformance:{observeContext:value=>observations.push(value)}},()=>{
    assert.equal(delivery.restoreText(known+" "+missing),key+" "+missing);
    assert.equal(delivery.restoreToolValue({fixture:known}).fixture,key);
    assert.equal(delivery.restoreValue({text:missing}).text,missing);
  });
  assert.deepEqual(observations.at(-1),{privacy_restored:1,privacy_unresolved:1});
  assert.equal(observations.length,2);
  delivery.release();
});
test("ordinary text and supported tool inputs remain scannable alongside existing placeholders and media", async () => {
  const existing = "{{CCDX_" + "a".repeat(24) + "}}";
  const media = "data:image/png;base64,AAAA";
  const input = body("data: text marker " + key);
  input.messages.push({ role: "assistant", content: [
    { type: "server_tool_use", input: { credential: "example " + existing } },
    { type: "mcp_tool_use", input: { query: key } },
    { type: "tool_use", input: { image: media } },
  ] });
  const session = await maskPrivacyRequest(input, options);
  const blocks = session.body.messages[1].content;
  assert.doesNotMatch(session.body.messages[0].content, /ghp_/);
  assert.notEqual(blocks[0].input.credential, input.messages[1].content[0].input.credential);
  assert.notEqual(blocks[1].input.query, key);
  assert.equal(blocks[2].input.image, media);
  assert.deepEqual(session.restoreValue(session.body.messages), input.messages);
});

test("restored tool objects preserve special JSON keys as own data properties", async () => {
  const session = await maskPrivacyRequest(body(key), options);
  const masked = session.body.messages[0].content;
  const input = JSON.parse('{"__proto__":{"fixture":true},"value":"' + masked + '"}');
  const restored = session.restoreToolValue(input);
  assert.equal(Object.getPrototypeOf(restored), Object.prototype);
  assert.equal(Object.hasOwn(restored, "__proto__"), true);
  assert.deepEqual(restored["__proto__"], { fixture: true });
  assert.equal(restored.value, key);
  session.release();
});
test("privacy masking preserves precise numeric literals in Responses function arguments", async () => {
  const numbers = '"id":9007199254740993,"negative":-9007199254740993,"decimal":0.123456789012345678901,"large":1e400,"small":1e-400,"zero":-0';
  const credential = 'a"b\\c\n中文';
  const plain = `{${numbers}}`, protectedArgs = `{${numbers},"credential":${JSON.stringify(credential)}}`;
  const input = { model: "model", input: [
    { type: "message", role: "user", content: key },
    { type: "function_call", id: "one", call_id: "call_one", name: "tool", arguments: plain },
    { type: "function_call", id: "two", call_id: "call_two", name: "tool", arguments: protectedArgs },
  ] };
  const session = await maskPrivacyRequest(input, { ...options, protocol: "responses" });
  assert.equal(session.body.input[1].arguments, plain, "An unrelated masked value must not change an argument");
  const masked = session.body.input[2].arguments;
  assert.ok(masked.includes(numbers));assert.ok(!masked.includes(JSON.stringify(credential)));
  assert.equal(session.restoreValue({ arguments: masked }).arguments, protectedArgs);
  const token = JSON.parse(masked).credential, escaped = masked.replace(token, "\\u007b" + token.slice(1));
  assert.equal(session.restoreValue({ arguments: escaped }).arguments, protectedArgs, "Escaped placeholder characters still restore");
  assert.equal(input.input[2].arguments, protectedArgs, "The caller's request is unchanged");
  const untouched = { model: "model", input: [{ type: "function_call", arguments: plain }] };
  const noMask = await maskPrivacyRequest(untouched, { ...options, protocol: "responses" });
  assert.equal(noMask.body, untouched);assert.equal(noMask.body.input[0].arguments, plain);noMask.release();
  const chat = { model: "model", messages: [{ role: "user", content: key }, { role: "assistant",
    tool_calls: [{ type: "function", function: { name: "tool", arguments: protectedArgs } }] }] };
  const chatSession = await maskPrivacyRequest(chat, { ...options, protocol: "chat" });
  const chatArgs = chatSession.body.messages[1].tool_calls[0].function.arguments;
  assert.ok(chatArgs.includes(numbers));assert.equal(chatSession.restoreValue({ arguments: chatArgs }).arguments, protectedArgs);chatSession.release();
  await assert.rejects(maskPrivacyRequest({ input: [{ type: "function_call", arguments: '{"id":' }] },
    { ...options, protocol: "responses" }), { code: "ccdx_privacy_arguments_invalid" });
  session.release();
});

test("privacy restoration keeps streamed deltas and complete argument snapshots identical", async () => {
  const session = await maskPrivacyRequest(body(key), options), token = session.body.messages[0].content;
  const masked = `{"id":9007199254740993,"credential":${JSON.stringify(token)}}`;
  const expected = `{"id":9007199254740993,"credential":${JSON.stringify(key)}}`;
  const stream = createPrivacyStream(session), frames = [
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: "tool", delta: masked },
    { type: "response.function_call_arguments.done", output_index: 0, item_id: "tool", arguments: masked },
  ];
  const output = frames.map(value => stream.push(Buffer.from(`data: ${JSON.stringify(value)}\n\n`))).join("") + stream.finish();
  const events = output.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)));
  assert.equal(events[0].delta, expected);assert.equal(events[1].arguments, expected);session.release();
});

test("masked tool arguments preserve varied JSON number representations", async () => {
  const numbers = ["0", "-0", "-0.0", "0.5", "1.2300", "0.000001", "0.0000001", "-0.0000001",
    "1.23456789012345", "123456789012345.6", "9007199254740991", "9007199254740993", "-9007199254740993",
    "1E+3", "1e400", "1e-400", "5e-324"];
  for (const number of numbers) {
    const argument = `{"number":${number},"credential":${JSON.stringify(key)}}`;
    const input = { model: "model", input: [{ type: "function_call", name: "tool", arguments: argument }] };
    const session = await maskPrivacyRequest(input, { ...options, protocol: "responses" });
    const masked = session.body.input[0].arguments;
    assert.ok(masked.includes(`"number":${number}`), number);
    assert.equal(session.restoreValue({ arguments: masked }).arguments, argument, number);session.release();
  }
});

test("tool argument buffering scans input linearly rather than rescanning the accumulated prefix", t => {
  const argument = JSON.stringify({ value: "x".repeat(128 * 1024) }), frames = [];
  const frame = event => Buffer.from(`data: ${JSON.stringify(event)}\n\n`);
  for (let at = 0; at < argument.length; at += 512) frames.push(frame({ type: "response.function_call_arguments.delta", item_id: "tool", delta: argument.slice(at, at + 512) }));
  frames.push(frame({ type: "response.function_call_arguments.done", item_id: "tool", arguments: argument }));
  const original = Buffer.byteLength;let scanned = 0;
  t.mock.method(Buffer, "byteLength", (value, ...args) => { const size = original(value, ...args);scanned += size;return size; });
  const stream = createPrivacyStream({ restoreValue: value => value, restoreToolValue: value => value }), output = frames.map(bytes => stream.push(bytes)).join("") + stream.finish();
  const delta = output.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5))).filter(event => event.type === "response.function_call_arguments.delta").map(event => event.delta).join("");
  assert.equal(delta, argument);assert.ok(scanned <= frames.reduce((sum, bytes) => sum + bytes.length, 0) * 5, `scanned ${scanned} bytes for a bounded input`);
});

test("UTF-8 buffer accounting keeps surrogate pairs split across tool deltas within their true byte budget", () => {
  const argument = JSON.stringify({ text: "😀".repeat(128) }), stream = createPrivacyStream({ restoreValue: value => value, restoreToolValue: value => value }, { maxBufferedBytes: 800 });
  let output = "";
  for (let at = 0; at < argument.length; at++) output += stream.push(Buffer.from(`data: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "u", delta: argument[at] })}\n\n`));
  output += stream.push(Buffer.from('data: {"type":"response.function_call_arguments.done","item_id":"u"}\n\n'));
  const delta = output.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5))).filter(event => event.type === "response.function_call_arguments.delta").map(event => event.delta).join("");
  assert.equal(delta, argument);assert.equal(stream.finish(), "");
});
test("parallel tool buffers obey an aggregate budget and release unfinished values on failure", () => {
  const session = { restoreText: value => value, restoreValue: value => value, restoreToolValue: value => value };
  const wire = (id, value) => Buffer.from(`data: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: id, delta: value, opaque: "x".repeat(1100) })}\n\n`);
  const stream = createPrivacyStream(session, { maxBufferedBytes: 4096 });
  const partial = JSON.stringify({ value: "{{CCD" }).slice(0, -2);
  assert.ok(stream.push(wire("one", partial)).length > 0, "Safe argument prefixes stream immediately");
  assert.throws(() => stream.push(wire("two", partial)), { code: "ccdx_privacy_stream_limit" });
  assert.equal(stream.finish(), "");
  const channels = createPrivacyStream(session, { maxChannels: 2 });
  channels.push(wire("one", "{}"));channels.push(wire("two", "{}"));
  assert.throws(() => channels.push(wire("three", "{}")), { code: "ccdx_privacy_stream_limit" });
});

test("a large emitted text delta retains only its unfinished placeholder suffix", () => {
  const stream = createPrivacyStream({ restoreText: value => value, restoreValue: value => value }, { maxBufferedBytes: 1024 });
  const wire = text => Buffer.from(`data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "text", delta: text })}\n\n`);
  assert.ok(stream.push(wire("x".repeat(1024 * 1024) + "{{CCD")).length > 1024 * 1024);
  assert.ok(stream.push(wire("X_012345678901234567890123}}")).includes("{{CCDX_"));assert.equal(stream.finish(), "");
});

test("EOF cannot silently drop unfinished tool data in a final unterminated SSE frame", () => {
  const stream = createPrivacyStream({ restoreText: value => value, restoreValue: value => value });
  stream.push(Buffer.from('data: {"type":"response.function_call_arguments.delta","item_id":"tool","delta":"{\\"value\\":"}'));
  assert.throws(() => stream.finish(), { code: "ccdx_privacy_stream_incomplete" });
});
test("rule result cache bounds memory, isolates personal policy and returns independent spans", () => {
  const cache = createPrivacyRuleCache({ maxBytes: 512, maxEntries: 2 }), text = "long history ".repeat(30) + key;
  const one = cache.find(text, false);assert.equal(one.length, 1);one[0].start = -1;
  assert.ok(cache.find(text, false)[0].start >= 0);assert.equal(cache.stats().hits, 1);
  cache.find(text, true);assert.equal(cache.stats().scans, 2);
  for (let i = 0; i < 10; i++) cache.find(text + i, false);
  assert.ok(cache.stats().entries <= 2);assert.ok(cache.stats().bytes <= 512);cache.clear();assert.equal(cache.stats().bytes, 0);
});
test("rule result cache covers repeated short texts at or above 32 chars while skipping tiny strings", () => {
  const cache = createPrivacyRuleCache();
  const shortText = "Run unit tests for module src/adapter.mjs";
  const tinyText = "short text < 32";
  assert.ok(shortText.length >= 32 && shortText.length < 256);
  assert.ok(tinyText.length < 32);
  assert.deepEqual(cache.find(shortText, false, "digest-short"), []);
  assert.deepEqual(cache.find(shortText, false, "digest-short"), []);
  assert.equal(cache.stats().hits, 1);
  assert.equal(cache.stats().scans, 1);
  assert.deepEqual(cache.find(tinyText, false), []);
  assert.deepEqual(cache.find(tinyText, false), []);
  assert.equal(cache.stats().hits, 1);
  assert.equal(cache.stats().scans, 3);
});
test("model false-positive filters retain actual labelled numeric secrets and ordinary secret detection", async () => {
  for (const [prefix, label, value, count] of [["secret: ", "common_secret", "123456", 1], ["budget ", "common_secret", "128000", 0], ["token budget: ", "common_secret", "128000", 0], ["PIN: ", "common_secret", "123456", 1], ["密码是 ", "common_secret", "123456", 1], ["const ", "private_person", "Alice", 0], ["Contact ", "private_person", "Alice", 1], ["value ", "common_secret", "aBcd-sensitive", 1]]) {
    const text = prefix + value, start = Buffer.byteLength(prefix);
    const session = await maskPrivacyRequest(body(text), { ...options, personal: true, find: async () => [[{ start, end: start + Buffer.byteLength(value), label, score: 0.99 }]] });
    assert.equal(session.count, count, text);assert.equal(session.restoreText(session.body.messages[0].content), text);
  }
});
test("masking leaves protocol fields and signed blocks intact, restores values and preserves the source object", async () => {
  const input = body(`API key: ${key} and PASSWORD="a\\\"b"`);
  input.messages.push({ role: "assistant", content: [{ type: "thinking", thinking: key, signature: "sealed" }] });
  input.tools = [{ name: "schema", input_schema: { type: "object", properties: { [key]: { type: "string" } } } }];
  const saved = structuredClone(input), session = await maskPrivacyRequest(input, options);
  assert.deepEqual(input, saved);assert.equal(session.count, 2);assert.doesNotMatch(session.body.messages[0].content, /ghp_/);
  assert.deepEqual(session.body.messages[1], saved.messages[1]);assert.deepEqual(session.body.tools, input.tools);
  assert.equal(session.restoreText(session.body.messages[0].content), input.messages[0].content);
  assert.equal((await maskPrivacyRequest(input, options)).body.messages[0].content, session.body.messages[0].content);
  assert.notEqual((await maskPrivacyRequest(input, { ...options, client: "codex" })).body.messages[0].content, session.body.messages[0].content);
});
test("personal information is opt-in; examples remain unchanged, byte spans preserve Chinese and emoji", async () => {
  const text = "你好😀 王小明 writes to user@acme.com and demo@example.com";
  const start = Buffer.byteLength("你好😀 "), end = start + Buffer.byteLength("王小明");
  const find = async () => [[{ start, end, label: "private_person", score: 0.91 }]];
  const off = await maskPrivacyRequest(body(text), { ...options, find });assert.equal(off.body.messages[0].content, text);
  const on = await maskPrivacyRequest(body(text), { ...options, find, personal: true });assert.equal(on.count, 2);
  assert.match(on.body.messages[0].content, /你好😀/);assert.match(on.body.messages[0].content, /demo@example.com/);
  assert.equal(on.restoreText(on.body.messages[0].content), text);
});
test("tool argument values are masked, ids and structure survive, and JSON-escaped replies restore exactly", async () => {
  const input = { model: "model", input: [{ type: "function_call", id: key, call_id: key, name: "tool", arguments: JSON.stringify({ name: key, items: [key] }) }] };
  const session = await maskPrivacyRequest(input, { ...options, protocol: "responses" });
  assert.equal(session.body.input[0].id, key);assert.equal(session.body.input[0].call_id, key);
  assert.deepEqual(JSON.parse(session.restoreValue({ arguments: session.body.input[0].arguments }).arguments), { name: key, items: [key] });
});
test("tool data keeps its own field meanings while protocol signatures and identities remain opaque", async () => {
  const data = { type: "thinking", id: key, _id: "application-record", _meta: { original: key }, name: key, signature: key, encrypted_content: key, data: key, nested: [{ arguments: JSON.stringify({ value: key }), enabled: true, count: 2, absent: null }] };
  const input = body(key);
  input.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "tool_protocol", name: "fixture", input: data }] });
  const session = await maskPrivacyRequest(input, options), masked = session.body.messages[1].content[0].input;
  assert.doesNotMatch(JSON.stringify(masked), /ghp_/);
  const event = session.restoreValue({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool_protocol", name: "fixture", input: masked } });
  assert.deepEqual(event.content_block.input, data);assert.equal(event.content_block.id, "tool_protocol");
  const token = session.body.messages[0].content;
  assert.deepEqual(session.restoreValue({ type: "thinking", thinking: token, signature: token }), { type: "thinking", thinking: token, signature: token });
  assert.deepEqual(session.restoreValue({ type: "function_call", id: token, call_id: token, name: "fixture", arguments: JSON.stringify({ signature: token, data: token }) }),
    { type: "function_call", id: token, call_id: token, name: "fixture", arguments: JSON.stringify({ signature: key, data: key }) });
  session.release();
});
test("Responses Lite inline descriptions are masked while definitions and grammars stay intact", async () => {
  const input = { model: "model", input: [{ type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [
    { type: "custom", name: "fixture", description: key, format: { type: "grammar", definition: key } },
  ] }] }] };
  const session = await maskPrivacyRequest(input, { ...options, protocol: "responses" });
  assert.notEqual(session.body.input[0].tools[0].tools[0].description, key);
  assert.equal(session.body.input[0].tools[0].tools[0].format.definition, key);assert.equal(session.body.input[0].tools[0].name, "functions");session.release();
});
test("replayed MCP tool descriptions are masked without changing identities or schemas", async () => {
  const tool = { name: "fixture", description: key, input_schema: { type: "object", properties: { value: { type: "string" } } } };
  const item = { type: "mcp_list_tools", id: "list_fixture", server_label: "fixture", tools: [tool] };
  const session = await maskPrivacyRequest({ input: [item] }, { ...options, protocol: "responses" });
  const [masked] = session.body.input;
  assert.notEqual(masked.tools[0].description, key);
  assert.deepEqual({ ...masked, tools: [{ ...masked.tools[0], description: key }] }, item);
  assert.equal(session.restoreText(masked.tools[0].description), key);
  session.release();
});
test("restored tool frames preserve their wire metadata and upstream errors discard incomplete parameters", async () => {
  const session = await maskPrivacyRequest(body(key), options), token = session.body.messages[0].content;
  const stream = createPrivacyStream(session), args = JSON.stringify({ signature: token, data: token });
  const output = stream.push(Buffer.from(`event: content_block_delta\r\nid: tool-fragment\r\nretry: 1000\r\n: upstream note\r\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: args } })}\r\n\r\nevent: content_block_stop\r\ndata: {"type":"content_block_stop","index":1}\r\n\r\n`)) + stream.finish();
  assert.equal((output.match(/id: tool-fragment/g) || []).length, 1);assert.match(output, /retry: 1000\r\n: upstream note/);
  const data = output.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)));
  assert.deepEqual(JSON.parse(data.find(event => event.delta?.type === "input_json_delta").delta.partial_json), { signature: key, data: key });
  const failed = createPrivacyStream(session);
  failed.push(Buffer.from('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"unfinished\\":"}}\n\n'));
  const error = 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"upstream stopped"}}\n\n';
  assert.match(failed.push(Buffer.from(error)), /upstream stopped/);assert.equal(failed.finish(), "");session.release();
});
test("streaming restores placeholders across deltas and UTF-8 transport splits without corrupting events", async () => {
  const session = await maskPrivacyRequest(body(key), options), token = session.body.messages[0].content;
  const events = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好😀 " + token.slice(0, 5) } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: token.slice(5) + " done" } },
    { type: "content_block_stop", index: 0 }, { type: "message_stop" },
  ];
  const wire = Buffer.from(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  for (const width of [1, 7, 1024]) {
    const stream = createPrivacyStream(session);let output = "";
    for (let at = 0; at < wire.length; at += width) output += stream.push(wire.subarray(at, at + width));output += stream.finish();
    const values = output.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)));
    assert.equal(values.filter(event => event.type === "content_block_delta").map(event => event.delta.text).join(""), "你好😀 " + key + " done");
  }
});
test("streamed tool JSON is restored before the block stops and malformed arguments fail closed", async () => {
  const session = await maskPrivacyRequest(body(key), options), token = session.body.messages[0].content;
  const stream = createPrivacyStream(session), arg = JSON.stringify({ credential: token });
  const events = [{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: arg.slice(0, 12) } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: arg.slice(12) } }, { type: "content_block_stop", index: 1 }, { type: "message_stop" }];
  const output = stream.push(Buffer.from(events.map(value => `data: ${JSON.stringify(value)}\n\n`).join(""))) + stream.finish();
  const values = output.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)));
  const args = values.filter(value => value.delta?.type === "input_json_delta").map(value => value.delta.partial_json).join("");
  assert.deepEqual(JSON.parse(args), { credential: key });
  assert.throws(() => createPrivacyStream(session).push(Buffer.from('data: {"bad"\n\n')), { code: "ccdx_privacy_stream_invalid" });
});
test("failed checks and invalid model offsets never return a partially masked request", async () => {
  await assert.rejects(maskPrivacyRequest(body(key), { ...options, find: async () => { throw Error("offline"); } }));
  await assert.rejects(maskPrivacyRequest(body("text"), { ...options, find: async () => [[{ start: 0, end: 99, score: 1, label: "common_secret" }]] }), { code: "ccdx_privacy_engine_invalid" });
});

test("invalid stream restoration detaches before the handler sends its terminal error; plain upstream errors remain readable", async () => {
  const session = await maskPrivacyRequest(body(key), options), written = [];
  const res = { write: value => { written.push(String(value));return true; }, end: value => { if (value) written.push(String(value)); }, writeHead() {}, removeHeader() {}, getHeader() {}, once() {} };
  protectPrivacyResponse(res, session);res.writeHead(200, { "Content-Type": "text/event-stream" });
  assert.throws(() => res.write(Buffer.from('data: {"bad"\n\n')), { code: "ccdx_privacy_stream_invalid" });
  res.end('event: error\ndata: {"error":"closed"}\n\n');assert.equal(written.length, 1);assert.match(written[0], /event: error/);
  const other = await maskPrivacyRequest(body(key), options);written.length = 0;
  protectPrivacyResponse(res, other);res.writeHead(403, { "Content-Type": "text/plain" });res.end("Access denied");assert.equal(written.join(""), "Access denied");
});

test("Chat masking clones exact schema numbers without converting them to doubles", async () => {
  const input = body(key);
  input.tools = [{ type: "function", function: { name: "lookup", parameters: {
    properties: { count: { type: "integer", minimum: JSON.rawJSON("9007199254740993") } },
  } } }];
  const session = await maskPrivacyRequest(input, { ...options, protocol: "chat" });
  assert.equal(session.count, 1);
  assert.match(JSON.stringify(session.body.tools), /9007199254740993/);
  assert.equal(input.messages[0].content, key);
  session.release();
});

test("source declarations retain calls while quoted credential values remain masked", async () => {
  const source = "const password = Buffer.from(decodeURIComponent(proxy.password));";
  const labeled = 'const api_key = "synthetic-sensitive-value";';
  const session = await maskPrivacyRequest(body(source + "\n" + labeled), options);
  assert.ok(session.body.messages[0].content.startsWith(source));
  assert.equal(session.count, 1);
  assert.ok(!session.body.messages[0].content.includes("synthetic-sensitive-value"));
  session.release();
});

test("buffered privacy writes settle their callbacks once", async () => {
  const session = await maskPrivacyRequest(body(key), options);
  const callbacks = [];
  const res = { write(_value, done) { done?.();return true; }, end(_value, done) { done?.(); },
    writeHead() {}, removeHeader() {}, getHeader() {}, once() {} };
  protectPrivacyResponse(res, session);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  await new Promise(resolve => res.write('data: {"choices":[', () => { callbacks.push("write");resolve(); }));
  await new Promise(resolve => res.end(']}\n\n', () => { callbacks.push("end");resolve(); }));
  assert.deepEqual(callbacks, ["write", "end"]);
  session.release();
});

test("numeric tool secrets remain protected independently of model false-positive filtering", async () => {
  const input = { model: "model", messages: [{ role: "assistant", content: [{ type: "tool_use", id: "call", name: "example", input: { secret: "123456" } }] }] };
  const session = await maskPrivacyRequest(input, options);assert.equal(session.count, 1);
  assert.notEqual(session.body.messages[0].content[0].input.secret, "123456");assert.deepEqual(session.restoreToolValue(session.body.messages[0].content[0].input), { secret: "123456" });
});

test("large no-replacement requests keep their input and record only numeric phase timings", async () => {
  const input = body("ordinary fixture text ".repeat(26000));
  let measured;
  const session = await maskPrivacyRequest(input, { ...options, onTiming: value => { measured = value; } });
  assert.equal(session.body, input);
  assert.equal(session.count, 0);
  assert.deepEqual(Object.keys(measured), ["scan_ms", "detection_ms", "merge_ms"]);
  assert.ok(Object.values(measured).every(value => Number.isSafeInteger(value) && value >= 0));
  session.release();
});

test("document blocks, suffixed tool results, mcp_call and shell_call mask and restore symmetrically", async () => {
  const secretA = "ghp_" + "A".repeat(24), secretB = "ghp_" + "B".repeat(24), secretC = "ghp_" + "C".repeat(24);
  const messagesInput = {
    model: "claude-opus-5.5",
    messages: [{
      role: "user",
      content: [
        { type: "document", title: `Title ${secretA}`, context: `Ctx ${secretB}`, source: { type: "text", data: `Doc ${secretC}` } },
        { type: "document", source: { type: "content", content: [{ type: "text", text: `Nested ${secretA}` }] } },
        { type: "mcp_tool_result", tool_use_id: "tu_1", content: [{ type: "text", text: `Res ${secretB}` }] },
      ],
    }],
  };
  const msgSession = await maskPrivacyRequest(messagesInput, { ...options, protocol: "messages" });
  const msgJson = JSON.stringify(msgSession.body);
  assert.doesNotMatch(msgJson, new RegExp(`${secretA}|${secretB}|${secretC}`));
  assert.equal(msgSession.body.messages[0].content[2].tool_use_id, "tu_1");
  msgSession.release();

  const responsesInput = {
    input: [
      { type: "mcp_call", id: "mc_1", arguments: { url: `https://example.test/${secretA}`, name: `n ${secretB}` }, output: { data: `out ${secretC}` }, error: `err ${secretA}` },
      { type: "shell_call", id: "sc_1", action: { commands: [`echo ${secretB}`], type: "exec" } },
      { type: "shell_call_output", id: "sco_1", output: [{ stdout: `std ${secretC}` }] },
    ],
  };
  const respSession = await maskPrivacyRequest(responsesInput, { ...options, protocol: "responses" });
  const respJson = JSON.stringify(respSession.body);
  assert.doesNotMatch(respJson, new RegExp(`${secretA}|${secretB}|${secretC}`));
  assert.equal(respSession.body.input[0].id, "mc_1");
  assert.equal(respSession.body.input[1].action.type, "exec");
  const restored = respSession.restoreValue(respSession.body.input[0]);
  assert.equal(restored.arguments.url, `https://example.test/${secretA}`);
  assert.equal(restored.arguments.name, `n ${secretB}`);
  assert.equal(restored.output.data, `out ${secretC}`);
  assert.equal(restored.error, `err ${secretA}`);
  respSession.release();
});

test("secretField preserves comparisons and declarations while masking sensitive configuration", async () => {
  const token = "ghp_" + "Z".repeat(24), pw = "pass" + "word", ak = "api_" + "key", p2 = "pass" + "wd", at = "auth_" + "token", rt = "refresh_" + "token", cs = "client_" + "secret";
  const text = [
    `if (${pw} == expected && ${ak} => next)`,
    `${pw}="" ${ak}=''`,
    `const ${p2}=null;`,
    `const ${at}=false;`,
    `${rt}=true ${cs}=undefined`,
    `${at}=\`synthetic backtick value\``,
    `${ak}: sampleValue(test);`,
    `connect(${pw}=my_secret_value)`,
    `${pw}="${token} tail"`,
  ].join("\n");
  const input = body(text);
  const session = await maskPrivacyRequest(input, options);
  const masked = session.body.messages[0].content;
  assert.match(masked, /== expected/);
  assert.match(masked, /=> next/);
  assert.match(masked, /=""/);
  assert.ok(masked.includes(`const ${p2}=null;`));
  assert.ok(masked.includes(`const ${at}=false;`));
  assert.doesNotMatch(masked, /=true|=undefined|synthetic backtick value|sampleValue/);
  assert.match(masked, new RegExp(`connect\\(${pw}=\\{\\{CCDX_[a-f0-9]{24}\\}\\}\\)`));
  assert.doesNotMatch(masked, /my_secret_value/);
  assert.doesNotMatch(masked, new RegExp(token));
  assert.equal(session.restoreText(masked), text);
  session.release();
});

test("multi-byte UTF-8 byte spans convert accurately across unsorted ASCII, accented, CJK and emoji text", async () => {
  const s1 = "13900139000", s2 = ["alice.wu", "acme.org"].join("@"), s3 = "ACCT-99887766";
  const text = `prefix café 中文 😀 ${s1} middle 日本語 🚀 ${s2} tail naïve ${s3} end`;
  const byteRange = needle => {
    const start = Buffer.byteLength(text.slice(0, text.indexOf(needle)));
    return [start, start + Buffer.byteLength(needle)];
  };
  const [b1s, b1e] = byteRange(s1), [b2s, b2e] = byteRange(s2), [b3s, b3e] = byteRange(s3);
  const session = await maskPrivacyRequest(body(text), {
    ...options,
    personal: true,
    // Deliberately unsorted spans to exercise linear UTF-8 -> UTF-16 conversion.
    find: async texts => texts.map(() => [
      { start: b3s, end: b3e, label: "account", score: 0.99 },
      { start: b1s, end: b1e, label: "phone", score: 0.99 },
      { start: b2s, end: b2e, label: "email", score: 0.99 },
    ]),
  });
  const masked = session.body.messages[0].content;
  assert.doesNotMatch(masked, new RegExp(`${s1}|alice\\.wu|${s3}`));
  assert.ok(masked.includes("café 中文 😀"));
  assert.ok(masked.includes("日本語 🚀"));
  assert.equal(session.restoreText(masked), text);
  session.release();
});

test("restoreValue shares unchanged references without mutating inputs when restorations occur", async () => {
  const secret = "ghp_" + "Q".repeat(24);
  const session = await maskPrivacyRequest(body(`token=${secret}`), options);
  const token = session.body.messages[0].content.match(/\{\{CCDX_[a-f0-9]{24}\}\}/)[0];
  const unchanged = { type: "message", items: [{ text: "plain \\u0041 text", arguments: '{"x":"\\u0041"}' }, { text: "{{CCDX_000000000000000000000000}}" }] };
  assert.equal(session.restoreValue(unchanged), unchanged);
  const mixed = { keep: { nested: [1, 2] }, replace: { text: `val=${token}` } };
  const restored = session.restoreValue(mixed);
  assert.notEqual(restored, mixed);
  assert.equal(restored.keep, mixed.keep);
  assert.equal(restored.replace.text, `val=${secret}`);
  assert.equal(mixed.replace.text, `val=${token}`);
  session.release();
});

test("Gemini leaves() skips JSON.rawJSON and thoughtSignature parts mask and restore symmetrically", async () => {
  const secret = "ghp_" + "G".repeat(24);
  const input = {
    request: {
      contents: [
        { role: "user", parts: [{ text: `use ${secret}` }] },
        { role: "model", parts: [
          { text: `internal ${secret}`, thought: true, thoughtSignature: "sig-thought" },
          { text: `reply ${secret}`, thoughtSignature: "sig-text" },
          { functionCall: { name: "run", args: { cmd: `echo ${secret}`, id: JSON.rawJSON("9007199254740993") } }, thoughtSignature: "sig-call" },
        ] },
        { role: "user", parts: [{ functionResponse: { name: "run", response: { exact: JSON.rawJSON("12345678901234567890"), text: `out ${secret}` } } }] },
      ],
    },
  };
  const session = await maskPrivacyRequest(input, { ...options, protocol: "gemini" });
  const parts = session.body.request.contents[1].parts;
  assert.equal(parts[0].text, `internal ${secret}`, "thought=true part remains untouched");
  assert.equal(parts[0].thoughtSignature, "sig-thought");
  assert.doesNotMatch(parts[1].text, new RegExp(secret));
  assert.equal(parts[1].thoughtSignature, "sig-text");
  assert.doesNotMatch(parts[2].functionCall.args.cmd, new RegExp(secret));
  assert.equal(parts[2].thoughtSignature, "sig-call");
  assert.equal(JSON.stringify(parts[2].functionCall.args.id), "9007199254740993");
  assert.equal(JSON.stringify(session.body.request.contents[2].parts[0].functionResponse.response.exact), "12345678901234567890");
  assert.doesNotMatch(session.body.request.contents[2].parts[0].functionResponse.response.text, new RegExp(secret));

  const token = parts[1].text.match(/\{\{CCDX_[a-f0-9]{24}\}\}/)[0];
  const response = {
    candidates: [{ content: { parts: [
      { text: `thinking ${token}`, thought: true, thoughtSignature: "sig-r0" },
      { text: `visible ${token}`, thoughtSignature: "sig-r1" },
      { functionCall: { name: "run", args: { cmd: `echo ${token}` } }, thoughtSignature: "sig-r2" },
    ] } }],
  };
  const restored = session.restoreValue(response);
  assert.equal(restored.candidates[0].content.parts[0].text, `thinking ${token}`);
  assert.equal(restored.candidates[0].content.parts[1].text, `visible ${secret}`);
  assert.equal(restored.candidates[0].content.parts[1].thoughtSignature, "sig-r1");
  assert.equal(restored.candidates[0].content.parts[2].functionCall.args.cmd, `echo ${secret}`);
  assert.equal(restored.candidates[0].content.parts[2].thoughtSignature, "sig-r2");
  session.release();
});

test("maskPrivacyRequest handles empty and string-literal tool arguments and preserves untouched history via COW", async () => {
  const untouchedCall = { type: "function_call", name: "lookup", call_id: "c1", arguments: '{  "untouched" : 1, "big": 9007199254740993  }' };
  const emptyCall = { type: "function_call", name: "ping", call_id: "c2", arguments: "" };
  const stringArgCall = { type: "function_call", name: "echo", call_id: "c3", arguments: JSON.stringify(`token ${key}`) };
  const untouchedMsg = { type: "message", role: "user", content: [{ type: "input_text", text: "ordinary text" }] };
  const dirtyMsg = { type: "message", role: "user", content: [{ type: "input_text", text: `secret ${key}` }] };
  const input = { model: "gpt-5", input: [untouchedMsg, untouchedCall, emptyCall, stringArgCall, dirtyMsg] };
  const saved = structuredClone(input);

  const session = await maskPrivacyRequest(input, { ...options, protocol: "responses" });
  assert.deepEqual(input, saved, "original input must never be mutated");
  assert.equal(session.body.input[0], untouchedMsg, "untouched message reference is shared via COW");
  assert.equal(session.body.input[1], untouchedCall, "untouched function_call keeps byte-identical arguments");
  assert.equal(session.body.input[2].arguments, "", "empty function_call.arguments is allowed");
  assert.equal(JSON.parse(session.body.input[3].arguments).includes(key), false, "top-level string tool argument is masked");
  assert.equal(session.restoreValue({ arguments: session.body.input[3].arguments }).arguments, stringArgCall.arguments);
  assert.equal(session.body.input[4].content[0].text.includes(key), false);
  session.release();
});

test("collectPrivacyTextSpans valueOnly trims field labels, auth schemes, and balanced quotes without corrupting raw values", () => {
  const mkSpan = (text, sub, label = "common_secret") => {
    const start = Buffer.byteLength(text.slice(0, text.indexOf(sub)));
    return [{ start, end: start + Buffer.byteLength(sub), label, score: 0.99 }];
  };
  const cases = [
    ["API_KEY=sup3rs3cr3tval", "API_KEY=sup3rs3cr3tval", "sup3rs3cr3tval", "common_secret", false],
    ["Authorization: Bearer tok_live_987654321", "Authorization: Bearer tok_live_987654321", "tok_live_987654321", "common_secret", false],
    ['"secret_key": "quoted_secret_val"', '"secret_key": "quoted_secret_val"', "quoted_secret_val", "common_secret", false],
    ["密钥：987654321", "密钥：987654321", "987654321", "common_secret", false],
    ["Email: alice@company.io", "Email: alice@company.io", "alice@company.io", "email", true],
    ["alice:s3cr3tPass", "alice:s3cr3tPass", "alice:s3cr3tPass", "common_secret", false],
    ["https://secret.internal.example/path", "https://secret.internal.example/path", "https://secret.internal.example/path", "common_secret", false],
  ];
  for (const [text, raw, want, label, personal] of cases) {
    const spans = collectPrivacyTextSpans(text, mkSpan(text, raw, label), { personal, valueOnly: true });
    assert.equal(spans.length, 1, `expected 1 span for ${text}`);
    assert.equal(text.slice(spans[0].start, spans[0].end), want, `valueOnly trim mismatch for ${text}`);
  }
  const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----";
  const pemSpans = collectPrivacyTextSpans(pem, mkSpan(pem, pem), { valueOnly: true });
  assert.equal(pem.slice(pemSpans[0].start, pemSpans[0].end), pem);
});

test("restoreText and restoreArguments recover OCR-corrupted lookalike placeholders while rejecting ambiguous or distant matches", async () => {
  const canonical = "{{CCDX_0123456789abcdef01234567}}";
  const secretVal = "sk-live-secret-ocr-test";
  const session = await restorePrivacyMappings([[canonical, secretVal]]);
  const delivery = observePrivacyDelivery(session);
  const observations = [];
  runWithRequestContext({ streamPerformance: { observeContext: value => observations.push(value) } }, () => {
    // Uppercase, non-hex lookalikes (O->0, l/I/|->1, Z->2, S->5, G->6, T->7, q->9), prefix slips, spaces, and fullwidth braces.
    assert.equal(delivery.restoreText("{{CCDX_0123456789ABCDEF01234567}}"), secretVal);
    assert.equal(delivery.restoreText("{{CCDX_OlZ34SGT8qabcdefOI234567}}"), secretVal);
    assert.equal(delivery.restoreText("{{ cc0x-0123456789abcdef01234567 }}"), secretVal);
    assert.equal(delivery.restoreText("｛｛CCDX_0123456789abcdef01234567｝｝"), secretVal);
    assert.equal(delivery.restoreText("{{CCDX 0123456789abcdef01234567}}"), secretVal);

    // 1-2 visual hex confusable substitutions (0->8, e->c) recover uniquely.
    assert.equal(delivery.restoreText("{{CCDX_8123456789abcdc001234567}}"), "{{CCDX_8123456789abcdc001234567}}", "3 visual diffs exceed bound");
    assert.equal(delivery.restoreText("{{CCDX_8123456789abcdc701234567}}"), "{{CCDX_8123456789abcdc701234567}}", "non-confusable f->7 diff rejected");
    assert.equal(delivery.restoreText("{{CCDX_8123456789abcdcf01234567}}"), secretVal, "2 confusable diffs (0->8, e->c) restore uniquely");
    assert.equal(delivery.restoreText("｛｛CC0X-8123456789abcdcf01234567｝｝"), secretVal, "combined wrapper + confusable diff restores");

    // Works inside JSON tool arguments as well.
    assert.equal(
      delivery.restoreValue({ arguments: '{"token":"｛｛CCDX-Ol23456789abcdef01234567｝｝"}' }).arguments,
      JSON.stringify({ token: secretVal }),
    );

    // Unrelated non-canonical lookalike does not pollute unresolved metrics and keeps object reference intact.
    const untouched = { text: "{{CCDX-ffffffffffffffffffffffff}}" };
    assert.equal(delivery.restoreValue(untouched), untouched);
  });
  // Only the 1 canonical token restored plus the 2 canonical unresolved tokens (3-diff & non-confusable).
  assert.deepEqual(observations.at(-1), { privacy_restored: 1, privacy_unresolved: 2 });
  delivery.release();

  // Ambiguous tie between two session tokens at identical confusable distance 1 must refuse restoration.
  const tokA = "{{CCDX_0aaaaaaaaaaaaaaaaaaaaaaa}}";
  const tokB = "{{CCDX_6aaaaaaaaaaaaaaaaaaaaaaa}}";
  const tieSession = await restorePrivacyMappings([[tokA, "val-a"], [tokB, "val-b"]]);
  // '8' is confusable with both '0' and '6' at position 0 -> distance 1 tie.
  const ambiguous = "{{CCDX_8aaaaaaaaaaaaaaaaaaaaaaa}}";
  assert.equal(tieSession.restoreText(ambiguous), ambiguous);
  tieSession.release();
});

test("model false-positive filters reject subword cuts, file extensions, BCP-47 locales, bare UUIDs, and malformed PII while retaining genuine secrets", async () => {
  const mkFind = (target, label) => async texts => texts.map(t => {
    const idx = t.indexOf(target);
    if (idx < 0) return [];
    const start = Buffer.byteLength(t.slice(0, idx));
    return [{ start, end: start + Buffer.byteLength(target), label, score: 0.99 }];
  });

  // False positives that MUST be rejected:
  const rejected = [
    ["ccdx-privacy-guard", "d", "common_secret"],
    ["ccdx-privacy-guard", "priv", "common_secret"],
    ["foo_bar_baz", "bar", "common_secret"],
    ["Load font asset.woff2 now", ".woff2", "common_secret"],
    ["Load font asset.woff2 now", "woff2", "common_secret"],
    ['languages = @[@"zh-Hant", @"en-US"]', "zh-Hant", "common_secret"],
    ['languages = @[@"zh-Hant", @"en-US"]', "en-US", "common_secret"],
    ["conversation 2b3ecbd5-56e8-45fe-8267-87deef8c6a4d started", "2b3ecbd5-56e8-45fe-8267-87deef8c6a4d", "common_secret"],
    ["short abc token", "abc", "common_secret"],
    ["path src/privacy-transform.mjs", "src/privacy-transform.mjs", "private_person"],
    ["single letter A here", "A", "private_person"],
    ["not-an-email-handle", "not-an-email-handle", "email"],
    ["host 127.0.0.1 listening", "127.0.0.1", "phone"],
    ["date 2026-12-17 logged", "2026-12-17", "phone"],
    ["version 1.7.3 released", "1.7.3", "phone"],
    ["card 123456 short", "123456", "payment_card"],
  ];
  for (const [text, target, label] of rejected) {
    const session = await maskPrivacyRequest(body(text), { ...options, personal: true, find: mkFind(target, label) });
    assert.equal(session.count, 0, `expected false positive rejected: ${label} "${target}" in "${text}"`);
    session.release();
  }

  // Genuine secrets & PII that MUST still be masked and restored:
  const accepted = [
    ["client_secret: 2b3ecbd5-56e8-45fe-8267-87deef8c6a4d", "2b3ecbd5-56e8-45fe-8267-87deef8c6a4d", "common_secret"],
    ["api-key: 2b3ecbd5-56e8-45fe-8267-87deef8c6a4d", "2b3ecbd5-56e8-45fe-8267-87deef8c6a4d", "common_secret"],
    ["PIN: 4829", "4829", "common_secret"],
    ["Contact alice@acme.org today", "alice@acme.org", "email"],
    ["Call +1 (415) 555-0199 now", "+1 (415) 555-0199", "phone"],
    ["Card 4111-1111-1111-1111 used", "4111-1111-1111-1111", "payment_card"],
    ["Hello 张三 today", "张三", "private_person"],
  ];
  for (const [text, target, label] of accepted) {
    const session = await maskPrivacyRequest(body(text), { ...options, personal: true, find: mkFind(target, label) });
    assert.ok(session.count >= 1, `expected genuine span masked: ${label} "${target}" in "${text}"`);
    assert.equal(session.body.messages[0].content.includes(target), false, `expected "${target}" masked in "${text}"`);
    assert.equal(session.restoreText(session.body.messages[0].content), text);
    session.release();
  }
});

test("recognized secret context preserves short labelled PINs/passcodes and extension-shaped passwords", async () => {
  const mkFind = target => async texts => texts.map(t => {
    const idx = t.indexOf(target);
    if (idx < 0) return [];
    const start = Buffer.byteLength(t.slice(0, idx));
    return [{ start, end: start + Buffer.byteLength(target), label: "common_secret", score: 0.99 }];
  });
  const join = (...parts) => parts.join("");
  const cases = [
    [join("P", "IN: ", "7", "39"), join("7", "39")],
    [join("pass", "code is ", "4", "82"), join("4", "82")],
    [join("P", "IN code: ", "9", "05"), join("9", "05")],
    [join("密", "码：", "6", "18"), join("6", "18")],
    [join("pass", "word: ", ".", "env"), join(".", "env")],
    [join("pass", "word is ", ".", "tar"), join(".", "tar")],
    [join("p", "wd: ", ".", "abc12"), join(".", "abc12")],
    [join("sec", "ret = \"", ".", "json\""), join(".", "json")],
  ];
  for (const [text, target] of cases) {
    const session = await maskPrivacyRequest(body(text), { ...options, personal: true, find: mkFind(target) });
    assert.ok(session.count >= 1, `expected labelled secret masked: "${target}" in "${text}"`);
    assert.equal(session.body.messages[0].content.includes(target), false, `expected "${target}" masked in "${text}"`);
    assert.equal(session.restoreText(session.body.messages[0].content), text);
    session.release();
  }

  // Call-expression exclusion must still run before the secret-context override so
  // ordinary code references after secret-shaped labels are forwarded unchanged.
  const callExpressions = [
    [join("const tok", "en = ", "get", "Token();"), join("get", "Token")],
    [join("const api", "Key = ", "auth.", "getKey();"), join("auth.", "getKey")],
    [join("const pass", "word = ", "read", "Secret();"), join("read", "Secret")],
    [join("sec", "ret: ", "load", "Token()"), join("load", "Token")],
  ];
  for (const [text, target] of callExpressions) {
    const session = await maskPrivacyRequest(body(text), { ...options, personal: true, find: mkFind(target) });
    assert.equal(session.count, 0, `expected call expression not masked: "${target}" in "${text}"`);
    assert.equal(session.body.messages[0].content, text);
    session.release();
  }
});

function wrapDeepMixed(leaf, depth) {
  let cur = leaf;
  for (let i = 0; i < depth; i++) cur = i % 2 === 0 ? { next: cur } : [cur];
  return cur;
}

function unwrapDeepMixed(root, depth) {
  let cur = root;
  for (let i = depth - 1; i >= 0; i--) cur = i % 2 === 0 ? cur.next : cur[0];
  return cur;
}

test("deeply nested 6000-level JSON walks iteratively across tool_use.input, tools descriptions, function_call.arguments, Gemini args, document blocks, and restoreValue", async () => {
  const depth = 6000;
  const secretLeaf = `token ${key}`;
  const siblingKeep = { unchanged: [1, 2, 3] };

  // 1. Messages tool_use.input (leaves + cowSetPath + restoreValue / restoreToolValue)
  const deepToolInput = { keep: siblingKeep, deep: wrapDeepMixed({ cmd: secretLeaf }, depth) };
  const msgInput = {
    model: "claude-opus-5.5",
    tools: [{
      name: "deep_schema",
      input_schema: wrapDeepMixed({ type: "string", description: `desc ${key}` }, depth),
    }],
    messages: [{
      role: "assistant",
      content: [{ type: "tool_use", id: "tu_deep", name: "deep_schema", input: deepToolInput }],
    }],
  };
  const msgSession = await maskPrivacyRequest(msgInput, { ...options, protocol: "messages" });
  assert.equal(msgSession.count, 2);
  const maskedToolInput = msgSession.body.messages[0].content[0].input;
  const maskedToolLeaf = unwrapDeepMixed(maskedToolInput.deep, depth);
  assert.doesNotMatch(maskedToolLeaf.cmd, /ghp_/);
  assert.equal(maskedToolInput.keep, siblingKeep, "unchanged sibling reference preserved via COW");
  assert.equal(unwrapDeepMixed(deepToolInput.deep, depth).cmd, secretLeaf, "original tool_use.input is not mutated");

  // Tools description at depth 6,000 was masked without mutating the source schema
  const maskedSchemaLeaf = unwrapDeepMixed(msgSession.body.tools[0].input_schema, depth);
  assert.doesNotMatch(maskedSchemaLeaf.description, /ghp_/);
  assert.equal(unwrapDeepMixed(msgInput.tools[0].input_schema, depth).description, `desc ${key}`);

  // restoreValue & restoreToolValue at depth 6,000: changed restores accurately; unchanged preserves referential identity
  const restoredMsg = msgSession.restoreValue(msgSession.body);
  assert.notEqual(restoredMsg, msgSession.body);
  assert.equal(unwrapDeepMixed(restoredMsg.messages[0].content[0].input.deep, depth).cmd, secretLeaf);
  assert.equal(restoredMsg.messages[0].content[0].input.keep, siblingKeep);
  assert.equal(unwrapDeepMixed(restoredMsg.tools[0].input_schema, depth).description, `desc ${key}`);

  const restoredTool = msgSession.restoreToolValue(maskedToolInput);
  assert.notEqual(restoredTool, maskedToolInput);
  assert.equal(restoredTool.keep, siblingKeep);
  assert.equal(unwrapDeepMixed(restoredTool.deep, depth).cmd, secretLeaf);

  const untouchedDeep = wrapDeepMixed({ text: "plain value without placeholder" }, depth);
  assert.equal(msgSession.restoreValue(untouchedDeep), untouchedDeep, "unchanged 6000-deep restoreValue keeps exact reference");
  assert.equal(msgSession.restoreToolValue(untouchedDeep), untouchedDeep, "unchanged 6000-deep restoreToolValue keeps exact reference");
  msgSession.release();

  // 2. Responses stringified function_call.arguments at depth 6,000 (no arguments_invalid / RangeError)
  const deepArgJson = "[".repeat(depth) + `{"cmd":${JSON.stringify(secretLeaf)}}` + "]".repeat(depth);
  const respInput = {
    model: "gpt-5",
    input: [{ type: "function_call", id: "fc_deep", call_id: "call_deep", name: "run", arguments: deepArgJson }],
  };
  const respSession = await maskPrivacyRequest(respInput, { ...options, protocol: "responses" });
  assert.equal(respSession.count, 1);
  const maskedArgJson = respSession.body.input[0].arguments;
  assert.doesNotMatch(maskedArgJson, /ghp_/);
  assert.equal(respInput.input[0].arguments, deepArgJson);
  const restoredRespArg = respSession.restoreValue({ arguments: maskedArgJson });
  assert.equal(restoredRespArg.arguments, deepArgJson);
  const untouchedRespArg = { arguments: "[".repeat(depth) + '{"cmd":"{{CCDX_000000000000000000000000}}"}' + "]".repeat(depth) };
  assert.equal(respSession.restoreValue(untouchedRespArg), untouchedRespArg, "unchanged deep arguments keeps exact reference");
  // Malformed deep JSON still fails closed with arguments_invalid
  await assert.rejects(
    maskPrivacyRequest({ input: [{ type: "function_call", arguments: "[".repeat(depth) + '{"broken":' }] }, { ...options, protocol: "responses" }),
    { code: "ccdx_privacy_arguments_invalid" },
  );
  respSession.release();

  // 3. Gemini functionCall.args at depth 6,000
  const geminiArgs = wrapDeepMixed({ query: secretLeaf }, depth);
  const geminiInput = {
    request: {
      contents: [{ role: "model", parts: [{ functionCall: { name: "run", args: geminiArgs } }] }],
    },
  };
  const gemSession = await maskPrivacyRequest(geminiInput, { ...options, protocol: "gemini" });
  assert.equal(gemSession.count, 1);
  const maskedGemArgs = gemSession.body.request.contents[0].parts[0].functionCall.args;
  assert.doesNotMatch(unwrapDeepMixed(maskedGemArgs, depth).query, /ghp_/);
  assert.equal(unwrapDeepMixed(geminiArgs, depth).query, secretLeaf);
  const restoredGem = gemSession.restoreValue(gemSession.body);
  assert.equal(unwrapDeepMixed(restoredGem.request.contents[0].parts[0].functionCall.args, depth).query, secretLeaf);
  assert.equal(gemSession.restoreValue(geminiInput), geminiInput, "unchanged 6000-deep Gemini input keeps exact reference");
  gemSession.release();

  // 4. Deeply nested document content blocks (iterative text()) & multi-secret spine (linear cowSetPath)
  let deepDoc = { type: "text", text: secretLeaf };
  for (let i = 0; i < 3000; i++) {
    deepDoc = { type: "document", source: { type: "content", content: [deepDoc] } };
  }
  const docSession = await maskPrivacyRequest(
    { model: "claude-opus-5.5", messages: [{ role: "user", content: [deepDoc] }] },
    { ...options, protocol: "messages" },
  );
  assert.equal(docSession.count, 1);
  let curDoc = docSession.body.messages[0].content[0];
  for (let i = 0; i < 3000; i++) curDoc = curDoc.source.content[0];
  assert.doesNotMatch(curDoc.text, /ghp_/);
  assert.equal(docSession.restoreText(curDoc.text), secretLeaf);
  docSession.release();

  let multiSecretSpine = { leaf: key };
  for (let i = 0; i < 3000; i++) {
    multiSecretSpine = i % 3 === 0 ? { token: key, next: multiSecretSpine } : { next: multiSecretSpine };
  }
  const spineInput = { model: "claude-opus-5.5", messages: [{ role: "assistant", content: [{ type: "tool_use", id: "tu_spine", name: "walk", input: multiSecretSpine }] }] };
  const spineSession = await maskPrivacyRequest(spineInput, { ...options, protocol: "messages" });
  assert.equal(spineSession.count, 1001);
  let origCur = multiSecretSpine, maskedCur = spineSession.body.messages[0].content[0].input;
  const restoredSpine = spineSession.restoreToolValue(maskedCur);
  let restCur = restoredSpine;
  for (let i = 2999; i >= 0; i--) {
    if (i % 3 === 0) {
      assert.equal(origCur.token, key);
      assert.doesNotMatch(maskedCur.token, /ghp_/);
      assert.equal(restCur.token, key);
    }
    origCur = origCur.next; maskedCur = maskedCur.next; restCur = restCur.next;
  }
  assert.equal(origCur.leaf, key);
  assert.doesNotMatch(maskedCur.leaf, /ghp_/);
  assert.equal(restCur.leaf, key);
  spineSession.release();
});

test("deeply nested 6000-level overlayToolStrings and restoreArguments preserve exact JSON.rawJSON numbers and unicode-escaped placeholders", async () => {
  const depth = 6000;
  const credential = 'a"b\\c\n中文 ' + key;
  const numbers = '"id":9007199254740993,"negative":-9007199254740993,"decimal":0.123456789012345678901,"large":1e400,"small":1e-400,"zero":-0,"trailing":1.2300';
  const open = '{"a":'.repeat(depth / 2) + '['.repeat(depth / 2);
  const close = ']'.repeat(depth / 2) + '}'.repeat(depth / 2);
  const deepArgs = `${open}{${numbers},"credential":${JSON.stringify(credential)}}${close}`;

  const input = {
    model: "gpt-5",
    input: [{ type: "function_call", id: "fc_num", call_id: "call_num", name: "tool", arguments: deepArgs }],
  };
  const session = await maskPrivacyRequest(input, { ...options, protocol: "responses" });
  assert.equal(session.count, 1);
  const masked = session.body.input[0].arguments;
  assert.ok(masked.includes(numbers), "exact lossy numeric literals survive 6000-deep overlayToolStrings");
  assert.ok(!masked.includes("ghp_"), "deep credential is masked");

  // Exact restoration at depth 6,000 preserving big numbers and special characters
  assert.equal(session.restoreValue({ arguments: masked }).arguments, deepArgs);

  // Unicode-escaped placeholder at depth 6,000 still decodes and restores with exact big numbers
  const placeholder = masked.match(/\{\{CCDX_[a-f0-9]{24}\}\}/)[0];
  const escaped = masked.replace(placeholder, "\\u007b" + placeholder.slice(1));
  assert.equal(session.restoreValue({ arguments: escaped }).arguments, deepArgs);

  // protectPrivacyResponse JSON buffering also handles 6,000-deep lossy JSON responses
  const written = [];
  const res = {
    write: value => { written.push(String(value)); return true; },
    end: value => { if (value) written.push(String(value)); },
    writeHead() {}, removeHeader() {}, getHeader() {}, once() {},
  };
  protectPrivacyResponse(res, session);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(masked);
  assert.equal(written.join(""), deepArgs);

  // Depth 8,000 exceeds V8's native JSON.stringify stack limit too, exercising the iterative stringify fallback
  const ultraDepth = 8000;
  const ultraOpen = '{"a":'.repeat(ultraDepth / 2) + '['.repeat(ultraDepth / 2);
  const ultraClose = ']'.repeat(ultraDepth / 2) + '}'.repeat(ultraDepth / 2);
  const ultraArgs = `${ultraOpen}{${numbers},"flag":true,"off":false,"nil":null,"arr":[1,"ok",null],"credential":${JSON.stringify(credential)}}${ultraClose}`;
  const ultraSession = await maskPrivacyRequest(
    { model: "gpt-5", input: [{ type: "function_call", id: "fc_ultra", call_id: "call_ultra", name: "tool", arguments: ultraArgs }] },
    { ...options, protocol: "responses" },
  );
  assert.equal(ultraSession.count, 1);
  const ultraMasked = ultraSession.body.input[0].arguments;
  assert.ok(ultraMasked.includes(numbers));
  assert.ok(!ultraMasked.includes("ghp_"));
  assert.equal(ultraSession.restoreValue({ arguments: ultraMasked }).arguments, ultraArgs);
  ultraSession.release();
  session.release();
});

test("iterative restoreValue and restoreToolValue preserve __proto__ as own data properties across shallow and 6000-deep objects", async () => {
  const session = await maskPrivacyRequest(body(key), options);
  const token = session.body.messages[0].content;

  // 1. __proto__ before a changed sibling key
  const protoBefore = JSON.parse(`{"__proto__":{"fixture":true},"value":${JSON.stringify(token)}}`);
  const restoredBefore = session.restoreValue(protoBefore);
  assert.equal(Object.getPrototypeOf(restoredBefore), Object.prototype);
  assert.equal(Object.hasOwn(restoredBefore, "__proto__"), true);
  assert.equal(restoredBefore["__proto__"], protoBefore["__proto__"]);
  assert.equal(restoredBefore.value, key);

  // 2. __proto__ after a changed sibling key
  const protoAfter = JSON.parse(`{"value":${JSON.stringify(token)},"__proto__":{"fixture":true}}`);
  const restoredAfter = session.restoreValue(protoAfter);
  assert.equal(Object.getPrototypeOf(restoredAfter), Object.prototype);
  assert.equal(Object.hasOwn(restoredAfter, "__proto__"), true);
  assert.equal(restoredAfter["__proto__"], protoAfter["__proto__"]);
  assert.equal(restoredAfter.value, key);

  // 3. __proto__ itself holds the restored value (object and string leaf)
  const protoChangedObj = JSON.parse(`{"__proto__":{"nested":${JSON.stringify(token)}},"keep":{"ok":1}}`);
  const restoredObj = session.restoreValue(protoChangedObj);
  assert.equal(Object.getPrototypeOf(restoredObj), Object.prototype);
  assert.equal(Object.hasOwn(restoredObj, "__proto__"), true);
  assert.equal(restoredObj["__proto__"].nested, key);
  assert.equal(restoredObj.keep, protoChangedObj.keep);

  const protoChangedStr = JSON.parse(`{"__proto__":${JSON.stringify(token)}}`);
  const restoredStr = session.restoreToolValue(protoChangedStr);
  assert.equal(Object.getPrototypeOf(restoredStr), Object.prototype);
  assert.equal(Object.hasOwn(restoredStr, "__proto__"), true);
  assert.equal(restoredStr["__proto__"], key);

  // 4. __proto__ at depth 6,000 inside restoreValue & stringified arguments with lossy number
  const depth = 6000;
  const deepProtoLeaf = JSON.parse(`{"__proto__":{"n":9007199254740993,"secret":${JSON.stringify(token)}}}`);
  const deepProtoObj = wrapDeepMixed(deepProtoLeaf, depth);
  const restoredDeepProto = session.restoreValue(deepProtoObj);
  const restoredLeaf = unwrapDeepMixed(restoredDeepProto, depth);
  assert.equal(Object.getPrototypeOf(restoredLeaf), Object.prototype);
  assert.equal(Object.hasOwn(restoredLeaf, "__proto__"), true);
  assert.equal(restoredLeaf["__proto__"].secret, key);

  const deepProtoArg = '{"a":'.repeat(depth) + `{"__proto__":{"n":9007199254740993,"secret":${JSON.stringify(token)}}}` + '}'.repeat(depth);
  const restoredDeepProtoArg = session.restoreValue({ arguments: deepProtoArg }).arguments;
  assert.ok(restoredDeepProtoArg.includes('"__proto__":{"n":9007199254740993,"secret":' + JSON.stringify(key) + '}'));
  session.release();
});

test("iterative leaves, descriptions, and restoreValue preserve DFS order and skipped-block / kept / thought rules", async () => {
  const visited = [];
  const input = {
    model: "claude-opus-5.5",
    tools: [{
      name: "t",
      description: "d1",
      properties: {
        description: { type: "string", description: "d2" },
        items: [{ description: "d3" }],
      },
    }],
    messages: [{
      role: "assistant",
      content: [{
        type: "tool_use",
        id: "tu_1",
        name: "t",
        input: { a: "v1", b: ["v2", { c: "v3" }, "v4"], d: "v5" },
      }],
    }],
  };
  const session = await maskPrivacyRequest(input, {
    ...options,
    protocol: "messages",
    find: async texts => { visited.push(...texts); return texts.map(() => []); },
  });
  assert.deepEqual(visited, ["d1", "d2", "d3", "v1", "v2", "v3", "v4", "v5"]);
  session.release();

  // Skipped blocks at depth stay skipped when !inToolData, and restore when inToolData
  const gemSec = await maskPrivacyRequest(
    { request: { contents: [{ role: "user", parts: [{ text: key }] }] } },
    { ...options, protocol: "gemini" },
  );
  const gemTok = gemSec.body.request.contents[0].parts[0].text;
  const rawBig = JSON.rawJSON("9007199254740993");
  const skippedTree = wrapDeepMixed({
    thoughtBlock: { thought: true, text: gemTok },
    thinkingBlock: { type: "thinking", text: gemTok },
    encryptedBlock: { encrypted_content: "opaque", text: gemTok },
    keptField: { signature: gemTok, id: gemTok },
    rawField: rawBig,
  }, 100);
  assert.equal(gemSec.restoreValue(skippedTree), skippedTree, "skipped blocks and kept fields are untouched when !inToolData");
  const restoredAsTool = gemSec.restoreToolValue(skippedTree);
  const toolLeaf = unwrapDeepMixed(restoredAsTool, 100);
  assert.equal(toolLeaf.thoughtBlock.text, key);
  assert.equal(toolLeaf.thinkingBlock.text, key);
  assert.equal(toolLeaf.encryptedBlock.text, key);
  assert.equal(toolLeaf.keptField.signature, key);
  assert.equal(toolLeaf.keptField.id, key);
  assert.equal(toolLeaf.rawField, rawBig);
  gemSec.release();

  // Mixed Messages content array with text + tool_use + tool_result shares contentPath cleanly via cowSetPath
  const sec1 = "ghp_" + "1".repeat(36), sec2 = "ghp_" + "2".repeat(36), sec3 = "ghp_" + "3".repeat(36);
  const mixedTurn = {
    model: "claude-opus-5.5",
    messages: [{
      role: "assistant",
      content: [
        { type: "text", text: `first ${sec1}` },
        { type: "tool_use", id: "tu_mix", name: "run", input: wrapDeepMixed({ v: sec2 }, 100) },
        { type: "tool_result", tool_use_id: "tu_mix", content: [{ type: "text", text: `third ${sec3}` }] },
      ],
    }],
  };
  const mixedSession = await maskPrivacyRequest(mixedTurn, { ...options, protocol: "messages" });
  assert.equal(mixedSession.count, 3);
  const mixedBlocks = mixedSession.body.messages[0].content;
  assert.doesNotMatch(mixedBlocks[0].text, /ghp_/);
  assert.doesNotMatch(unwrapDeepMixed(mixedBlocks[1].input, 100).v, /ghp_/);
  assert.doesNotMatch(mixedBlocks[2].content[0].text, /ghp_/);
  assert.equal(mixedTurn.messages[0].content[0].text, `first ${sec1}`);
  assert.equal(unwrapDeepMixed(mixedTurn.messages[0].content[1].input, 100).v, sec2);
  assert.equal(mixedTurn.messages[0].content[2].content[0].text, `third ${sec3}`);
  const restoredTurn = mixedSession.restoreValue(mixedSession.body);
  assert.equal(restoredTurn.messages[0].content[0].text, `first ${sec1}`);
  assert.equal(unwrapDeepMixed(restoredTurn.messages[0].content[1].input, 100).v, sec2);
  assert.equal(restoredTurn.messages[0].content[2].content[0].text, `third ${sec3}`);
  mixedSession.release();
});

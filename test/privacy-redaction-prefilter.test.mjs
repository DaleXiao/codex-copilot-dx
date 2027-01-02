import test from "node:test";
import assert from "node:assert/strict";
import {
  collectPrivacyTextSpans,
  createPrivacyRuleCache,
  maskPrivacyRequest,
} from "../src/privacy-transform.mjs";

const secret = Buffer.alloc(32, 9);
const noModel = async texts => texts.map(() => []);
const baseOptions = { protocol: "messages", client: "claude_app", secret, find: noModel };
const wrapBody = text => ({ model: "model", messages: [{ role: "user", content: text }], max_tokens: 64 });
const B64_LINE_1 = "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MhgHcTz6sE2I2y89";
const B64_LINE_2 = "ijKlMnOpQrStUvWxYz0123456789+/aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567";
const OVPN_HEX_1 = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const OVPN_HEX_2 = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

function spanValues(text, { personal = false, rules } = {}) {
  return collectPrivacyTextSpans(text, [], { personal, ...(rules ? { rules } : {}) })
    .map(s => text.slice(s.start, s.end));
}

test("complete PEM, OpenVPN, and RFC 4716 SSH private keys are masked and restored symmetrically", async () => {
  const stdPem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    B64_LINE_1,
    B64_LINE_2,
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const ovpnStatic = [
    "-----BEGIN OpenVPN Static key V1-----",
    OVPN_HEX_1,
    OVPN_HEX_2,
    "-----END OpenVPN Static key V1-----",
  ].join("\n");
  const ovpnTlsCrypt = [
    "-----BEGIN OpenVPN tls-crypt-v2 client key-----",
    B64_LINE_1,
    B64_LINE_2,
    "-----END OpenVPN tls-crypt-v2 client key-----",
  ].join("\n");
  const rfc4716Ssh = [
    "---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----",
    'Comment: "deploy key"',
    B64_LINE_1,
    B64_LINE_2,
    "---- END SSH2 ENCRYPTED PRIVATE KEY ----",
  ].join("\n");

  for (const keyBlock of [stdPem, ovpnStatic, ovpnTlsCrypt, rfc4716Ssh]) {
    const text = `prefix\n${keyBlock}\nsuffix`;
    assert.deepEqual(spanValues(text), [keyBlock]);
    const session = await maskPrivacyRequest(wrapBody(text), baseOptions);
    assert.equal(session.count, 1);
    assert.equal(session.body.messages[0].content.includes(B64_LINE_1), false);
    assert.equal(session.body.messages[0].content.includes(OVPN_HEX_1), false);
    assert.equal(session.restoreText(session.body.messages[0].content), text);
    session.release();
  }
});

test("truncated PEM private keys cut before END or after BEGIN are masked across multiline, comments, and JSON strings", async () => {
  // 1. Cut before END with encrypted PEM headers + blank line + mid-line tail
  const cutBeforeEnd = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "Proc-Type: 4,ENCRYPTED",
    "DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF",
    "",
    B64_LINE_1,
    B64_LINE_2,
    "ab3D9fGh2JkLmN0pQrStUvWxY",
  ].join("\n");
  const text1 = `log start\n${cutBeforeEnd}\nreturn result;`;
  assert.deepEqual(spanValues(text1), [cutBeforeEnd]);

  // 2. Cut before END inside comments (# , // , | ) and concatenated quoted code lines
  const hashCommented = [
    `# -----BEGIN PRIVATE KEY-----`,
    `# ${B64_LINE_1}`,
    `# ${B64_LINE_2}`,
    `# normal comment after key`,
  ].join("\n");
  const hashSpans = spanValues(hashCommented);
  assert.equal(hashSpans.length, 1);
  assert.equal(hashSpans[0].startsWith("-----BEGIN PRIVATE KEY-----"), true);
  assert.equal(hashSpans[0].endsWith(B64_LINE_2), true);
  assert.equal(hashSpans[0].includes("normal comment"), false);

  const slashCommented = [
    `// -----BEGIN EC PRIVATE KEY-----`,
    `// ${B64_LINE_1}`,
    `// ${B64_LINE_2}`,
    `const ok = true;`,
  ].join("\n");
  const slashSpans = spanValues(slashCommented);
  assert.equal(slashSpans.length, 1);
  assert.equal(slashSpans[0].includes(B64_LINE_2), true);
  assert.equal(slashSpans[0].includes("const ok"), false);

  const pipeQuoted = [
    `| -----BEGIN PRIVATE KEY-----`,
    `| ${B64_LINE_1}`,
    `normal text`,
  ].join("\n");
  assert.equal(spanValues(pipeQuoted).length, 1);
  assert.equal(spanValues(pipeQuoted)[0].includes("normal text"), false);

  const concatQuoted = [
    'const k =',
    '  "-----BEGIN PRIVATE KEY-----\\n" +',
    `  "${B64_LINE_1}\\n" +`,
    `  "${B64_LINE_2}\\n";`,
  ].join("\n");
  const concatSpans = spanValues(concatQuoted);
  assert.equal(concatSpans.length, 1);
  assert.equal(concatSpans[0].startsWith("-----BEGIN PRIVATE KEY-----"), true);
  assert.equal(concatSpans[0].endsWith(B64_LINE_2), true);

  // 3. Cut before END inside single-line raw JSON string literal with escaped \n
  const jsonCutBefore = `{"key":"-----BEGIN PRIVATE KEY-----\\n${B64_LINE_1}\\n${B64_LINE_2}"}`;
  const sessionJsonBefore = await maskPrivacyRequest(wrapBody(jsonCutBefore), baseOptions);
  const maskedJsonBefore = sessionJsonBefore.body.messages[0].content;
  assert.doesNotThrow(() => JSON.parse(maskedJsonBefore), "masked raw JSON string stays valid JSON");
  assert.equal(maskedJsonBefore.includes(B64_LINE_1), false);
  assert.equal(sessionJsonBefore.restoreText(maskedJsonBefore), jsonCutBefore);
  sessionJsonBefore.release();

  // 4. Cut after BEGIN (multiline with short == tail before END)
  const cutAfterBody = `${B64_LINE_1}\n${B64_LINE_2}\nabc123XY==\n-----END RSA PRIVATE KEY-----`;
  const text4 = `unrelated prose line\n${cutAfterBody}\nfollowing line`;
  assert.deepEqual(spanValues(text4), [cutAfterBody]);

  // 5. Cut after BEGIN inside single-line raw JSON string literal
  const jsonCutAfter = `{"tail":"prefix\\n${B64_LINE_1}\\nabc123==\\n-----END PRIVATE KEY-----"}`;
  const sessionJsonAfter = await maskPrivacyRequest(wrapBody(jsonCutAfter), baseOptions);
  const maskedJsonAfter = sessionJsonAfter.body.messages[0].content;
  assert.doesNotThrow(() => JSON.parse(maskedJsonAfter), "masked tail JSON string stays valid JSON");
  assert.equal(maskedJsonAfter.includes(B64_LINE_1), false);
  assert.equal(maskedJsonAfter.includes("prefix"), true);
  assert.equal(sessionJsonAfter.restoreText(maskedJsonAfter), jsonCutAfter);
  sessionJsonAfter.release();

  // 6. Truncated OpenVPN Static key V1 (cut before END and cut after BEGIN)
  const ovpnTruncBefore = `-----BEGIN OpenVPN Static key V1-----\n${OVPN_HEX_1}\n${OVPN_HEX_2}\nnext=1`;
  assert.deepEqual(spanValues(ovpnTruncBefore), [`-----BEGIN OpenVPN Static key V1-----\n${OVPN_HEX_1}\n${OVPN_HEX_2}`]);
  const ovpnTruncAfter = `header\n${OVPN_HEX_1}\n${OVPN_HEX_2}\n-----END OpenVPN Static key V1-----`;
  assert.deepEqual(spanValues(ovpnTruncAfter), [`${OVPN_HEX_1}\n${OVPN_HEX_2}\n-----END OpenVPN Static key V1-----`]);

  // 7. Truncated BEGIN followed later by a complete BEGIN..END key does not swallow normal code in between
  const mixedPem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    B64_LINE_1,
    "",
    "const safeCodeBetweenKeys = computeValue(42);",
    "",
    "-----BEGIN RSA PRIVATE KEY-----",
    B64_LINE_2,
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const mixedSpans = spanValues(mixedPem);
  assert.equal(mixedSpans.length, 2);
  assert.equal(mixedSpans.some(s => s.includes("safeCodeBetweenKeys")), false);
});

test("bare PEM markers without key material and non-private PEM blocks are not false-positived, and adversarial markers scan linearly", () => {
  const safeDocs = [
    "PEM keys begin with -----BEGIN PRIVATE KEY----- in PKCS#8 format.",
    'const header = "-----BEGIN PRIVATE KEY-----";\nconst next = "not base64 data";',
    "The footer is -----END PRIVATE KEY----- at the end of a file.",
    "-----BEGIN RSA PRIVATE KEY-----\nshortLineOnly\n",
    "shortLineOnly\n-----END RSA PRIVATE KEY-----",
    `-----BEGIN CERTIFICATE-----\n${B64_LINE_1}\n-----END CERTIFICATE-----`,
    `-----BEGIN PUBLIC KEY-----\n${B64_LINE_1}\n-----END PUBLIC KEY-----`,
    "---- BEGIN SSH2 PUBLIC KEY ----\nComment: pub\n" + B64_LINE_1 + "\n---- END SSH2 PUBLIC KEY ----",
  ];
  for (const text of safeDocs) {
    assert.deepEqual(spanValues(text), [], `unexpected false positive on: ${text}`);
  }

  // Adversarial O(N) check: 2,000 bare markers must complete rapidly without catastrophic backtracking
  const adversarial = "-----BEGIN PRIVATE KEY-----\n".repeat(1000) + "-----END PRIVATE KEY-----\n".repeat(1000);
  const t0 = performance.now();
  const spans = collectPrivacyTextSpans(adversarial, []);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 250, `expected linear PEM scan < 250ms, got ${elapsedMs.toFixed(1)}ms`);
  assert.ok(Array.isArray(spans));
});

test("code-form Authorization Bearer/Basic tokens, URL userinfo credentials, and pwd fields are masked with context preserved", async () => {
  const jwt = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join(".");
  const bearerTok = ["tok", "live", "9876543210abcdef"].join("_");
  const hex40 = "4e990f79a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const basicCred = Buffer.from(["alice", "s3cr3tPass99"].join(":")).toString("base64");
  const basicNoColon = "YWJjMTIzZGVmNDU2Nzg5";

  const authCases = [
    [`Authorization: "Bearer ${bearerTok}"`, bearerTok],
    [`Authorization: Bearer ${jwt}`, jwt],
    [`req.Header.Set("Authorization", "Bearer ${bearerTok}")`, bearerTok],
    [`Authorization: Bearer ${hex40}`, hex40],
    [`Authorization: Basic ${basicCred}`, basicCred],
    [`req.Header.Set("Authorization", "Basic ${basicCred}")`, basicCred],
    [`Proxy-Authorization: "Basic ${basicCred}"`, basicCred],
    [`Basic ${basicCred}`, basicCred],
    [`Authorization: Basic ${basicNoColon}`, basicNoColon],
  ];
  for (const [text, expectedSecret] of authCases) {
    assert.deepEqual(spanValues(text), [expectedSecret], `expected auth token masked in: ${text}`);
    const session = await maskPrivacyRequest(wrapBody(text), baseOptions);
    assert.equal(session.count, 1);
    assert.equal(session.body.messages[0].content.includes(expectedSecret), false);
    assert.equal(session.restoreText(session.body.messages[0].content), text);
    session.release();
  }

  // URL embedded credentials: mask ONLY the secret part, keep scheme/user/host intact (even when personal=true)
  const urlCases = [
    [`https://user:${"s3cr3t"}@host/v1`, "s3cr3t", "https://user:", "@host/v1"],
    [`postgres://dbuser:${"prod_pw_9876"}@db.internal.org:5432/app`, "prod_pw_9876", "postgres://dbuser:", "@db.internal.org:5432/app"],
    [`redis://:${"r3dis_auth_99"}@10.0.0.5:6379/0`, "r3dis_auth_99", "redis://:", "@10.0.0.5:6379/0"],
    [`mongodb+srv://admin:${"p@ssw0rd1"}@cluster0.internal.net/db`, "p@ssw0rd1", "mongodb+srv://admin:", "@cluster0.internal.net/db"],
    [`postgres://admin:${"ipv6_s3cr3t"}@[::1]:5432/db`, "ipv6_s3cr3t", "postgres://admin:", "@[::1]:5432/db"],
  ];
  for (const [url, expectedSecret, wantPrefix, wantSuffix] of urlCases) {
    assert.deepEqual(spanValues(url, { personal: false }), [expectedSecret], `URL secret mismatch (personal=false): ${url}`);
    assert.deepEqual(spanValues(url, { personal: true }), [expectedSecret], `URL secret mismatch (personal=true): ${url}`);
    const session = await maskPrivacyRequest(wrapBody(url), { ...baseOptions, personal: true });
    const masked = session.body.messages[0].content;
    assert.equal(masked.startsWith(wantPrefix), true, `URL prefix lost: ${masked}`);
    assert.equal(masked.endsWith(wantSuffix), true, `URL host/path lost: ${masked}`);
    assert.equal(masked.includes(expectedSecret), false);
    assert.equal(session.restoreText(masked), url);
    session.release();
  }

  // pwd in secretField & 40-char hex assigned to a secret field
  const pwdSecret = ["mySecret", "Value123"].join("");
  const pwdCases = [
    [`pwd=${pwdSecret}`, pwdSecret],
    [`Server=db.internal;Uid=sa;Pwd=${pwdSecret};`, pwdSecret],
    [`{"pwd": "${pwdSecret}"}`, pwdSecret],
    [`PWD='${pwdSecret}'`, pwdSecret],
    [`secret_key="${hex40}"`, hex40],
  ];
  for (const [text, expectedSecret] of pwdCases) {
    assert.deepEqual(spanValues(text), [expectedSecret], `expected pwd masked in: ${text}`);
  }
});

test("negative false-positive discipline: UUIDs, git SHAs, placeholders, source calls, cursor tokens, pwd paths, and clean 32 KiB code stay untouched", async () => {
  const existingToken = "{{CCDX_" + "a".repeat(24) + "}}";
  const negCases = [
    // UUIDs & git SHAs (bare, not in secret field or Bearer)
    "request_id: 550e8400-e29b-41d4-a716-446655440000",
    "commit 4e990f79a1b2c3d4e5f60718293a4b5c6d7e8f90",
    "md5 0123456789abcdef0123456789abcdef",
    // Source call expressions & existing CCDX placeholders
    "const password = getPassword();",
    "const pwd = process.cwd();",
    "const pwd = null;",
    "const config = { pwd: getPwd(), flag: true };",
    `const password = ${existingToken};`,
    `password="${existingToken}"`,
    // Cursor token
    'next_page_token: "Cg0I1234567890abcdef=="',
    // URL placeholders & non-credential URLs
    "https://user:password@example.com",
    "https://user:pass@host/api",
    "https://username:password@db.example.com:5432/app",
    "https://user:<password>@host/api",
    "https://user:xxx@host/api",
    "https://user:${DB_PASS}@host/api",
    `https://user:${existingToken}@host/api`,
    "https://user:$DB_PASS@host/api",
    "ssh://git@github.com/org/repo.git",
    "https://alice@example.com/repo",
    "https://example.com/@alice:bob",
    "https://example.com/items?q=a:secret99@example.com",
    // Bearer / Basic non-secrets & prose
    "Authorization: Bearer 550e8400-e29b-41d4-a716-446655440000",
    "Authorization: Bearer tok_abc...xyz123456",
    "Authorization: Bearer your_access_token_here",
    "Authorization: Bearer YOUR_API_TOKEN",
    "Authorization: Bearer <token>",
    "Authorization: Bearer ${token}",
    `Authorization: Bearer ${existingToken}`,
    "Authorization: Bearer short123",
    "Use Bearer authentication or Bearer Internationalization here",
    "Bearer src/privacy-transform.mjs",
    'Header.Set("Authorization", "Bearer " + token)',
    "Basic authentication and Basic configuration are supported",
    // pwd working directories, trivial 1-3 char values, placeholders, variables
    "PWD=/Users/dev/project",
    '{"pwd": "/private/tmp/work"}',
    'pwd="./src"',
    'pwd="../repo"',
    'pwd="~/code"',
    'pwd="C:\\\\Users\\\\dev"',
    "pwd=cwd",
    "pwd=dir",
    "pwd=123",
    'pwd="."',
    "pwd=null pwd=false pwd=true pwd=undefined",
    "pwd=${DB_PWD}",
    "pwd=$DB_PWD",
    "pwd=process.env.DB_PWD",
    "pwd=config.pwd",
    "pwd=<password>",
    "pwd=xxxx",
    "pwd=placeholder",
    `pwd=${existingToken}`,
  ];
  for (const text of negCases) {
    assert.deepEqual(spanValues(text, { personal: true }), [], `unexpected false positive on: ${text}`);
  }

  // Cursor token remains exempt even with a model common_secret span
  const cursorText = 'next_page_token: "Cg0I1234567890abcdef=="';
  const cursorStart = cursorText.indexOf("Cg0I");
  assert.deepEqual(
    collectPrivacyTextSpans(cursorText, [
      { start: cursorStart, end: cursorStart + "Cg0I1234567890abcdef==".length, label: "common_secret", score: 0.99 },
    ]),
    [],
  );

  // Clean 32 KiB TypeScript and JSON payloads produce zero spans
  const tsChunk = [
    "export async function runBatch(items, opts = {}) {",
    '  const requestId = "550e8400-e29b-41d4-a716-446655440000";',
    '  const sha = "4e990f79a1b2c3d4e5f60718293a4b5c6d7e8f90";',
    "  const pwd = process.cwd();",
    '  return items.map(item => ({ id: item.id, sha, requestId, pwd, url: "https://api.example.com/v1/items" }));',
    "}\n",
  ].join("\n");
  const cleanTs32k = tsChunk.repeat(Math.ceil(32768 / tsChunk.length)).slice(0, 32768);
  assert.deepEqual(spanValues(cleanTs32k, { personal: true }), []);

  const jsonItem = '{"id":"550e8400-e29b-41d4-a716-446655440000","commit":"4e990f79a1b2c3d4e5f60718293a4b5c6d7e8f90","ok":true,"count":42},';
  const cleanJson32k = "[" + jsonItem.repeat(Math.ceil(32768 / jsonItem.length)).slice(0, 32768) + "]";
  assert.deepEqual(spanValues(cleanJson32k, { personal: true }), []);
});

test("createPrivacyRuleCache returns identical frozen arrays on cache hits without breaking overlapping span merging", async () => {
  const cache = createPrivacyRuleCache();
  const cleanText = "clean repeated prompt text above 32 chars without any secrets";
  cache.find(cleanText, false, "digest-clean");
  const cleanHit1 = cache.find(cleanText, false, "digest-clean");
  const cleanHit2 = cache.find(cleanText, false, "digest-clean");
  assert.equal(cleanHit1, cleanHit2, "empty cache hits reuse the exact frozen array");
  assert.equal(Object.isFrozen(cleanHit1), true);
  assert.throws(() => { cleanHit1.push({ start: 0, end: 1, kind: "secret" }); }, TypeError);

  // Overlapping rule spans: secretField + tokenSecretPattern + authSchemePattern on the same text
  const ghTok = "ghp_" + "A".repeat(36);
  const overlapText = `prefix text password="${ghTok} tail" and Authorization: "Bearer ${ghTok}"`;
  cache.find(overlapText, false, "digest-overlap");
  const hit1 = cache.find(overlapText, false, "digest-overlap");
  const hit2 = cache.find(overlapText, false, "digest-overlap");
  assert.equal(hit1, hit2, "non-empty cache hits return identical frozen reference");
  assert.equal(Object.isFrozen(hit1), true);
  assert.ok(hit1.length >= 2, "underlying rule spans contain overlapping detections");
  for (const s of hit1) assert.equal(Object.isFrozen(s), true);
  assert.throws(() => { hit1[0].start = 999; }, TypeError);
  assert.throws(() => { hit1.push({ start: 0, end: 1, kind: "secret" }); }, TypeError);

  // collectPrivacyTextSpans merges frozen cache-hit spans cleanly with modelSpans and forceSecret
  const cachedRules = (t, p) => cache.find(t, p, t === overlapText ? "digest-overlap" : undefined);
  const merged = collectPrivacyTextSpans(overlapText, [
    { start: overlapText.indexOf(ghTok), end: overlapText.indexOf(ghTok) + ghTok.length + 5, label: "common_secret", score: 0.99 },
  ], { rules: cachedRules });
  assert.deepEqual(merged.map(s => overlapText.slice(s.start, s.end)), [`${ghTok} tail`, ghTok]);

  const forced = collectPrivacyTextSpans(overlapText, [], { rules: cachedRules, forceSecret: true });
  assert.deepEqual(forced, [{ start: 0, end: overlapText.length, kind: "secret" }]);

  // End-to-end maskPrivacyRequest with cached rules on repeated requests
  const req = wrapBody(overlapText);
  const s1 = await maskPrivacyRequest(req, { ...baseOptions, rules: cachedRules });
  const s2 = await maskPrivacyRequest(req, { ...baseOptions, rules: cachedRules });
  assert.equal(s1.body.messages[0].content, s2.body.messages[0].content);
  assert.equal(s1.body.messages[0].content.includes(ghTok), false);
  assert.equal(s1.restoreText(s1.body.messages[0].content), overlapText);
  assert.ok(cache.stats().hits >= 5);
  s1.release();
  s2.release();
});

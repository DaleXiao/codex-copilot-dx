import test from "node:test";
import assert from "node:assert/strict";
import {
  collectPrivacyTextSpans,
  isCursorTokenField,
  isStrictClaudeCodeBillingHeader,
  maskPrivacyRequest,
} from "../src/privacy-transform.mjs";

const SECRET = Buffer.from("ccdx-privacy-test-secret-0123456789abcdef");


test("signed Anthropic assistant turns preserve thinking/redacted_thinking while scanning fresh unmapped secrets in sibling text and tool_use.input", async () => {
  const seenTexts = [];
  const freshEmail = "fresh.unmapped@acme-corp.org";
  const freshToken = "ghp_" + "Z".repeat(36);
  const body = {
    model: "claude-opus-4-6",
    messages: [
      { role: "user", content: "Proceed with the plan" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "opaque signed thought", signature: "sig_sealed_turn_1" },
          { type: "redacted_thinking", data: "opaque_redacted_payload_1" },
          { type: "text", text: `Contact ${freshEmail} using ${freshToken} and fresh_ner_secret_xyz` },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Write",
            input: {
              path: "/tmp/out.txt",
              content: `owner=${freshEmail} token=${freshToken} ref=fresh_ner_secret_xyz`,
            },
          },
        ],
      },
    ],
  };

  const session = await maskPrivacyRequest(body, {
    protocol: "messages",
    personal: true,
    secret: SECRET,
    find: async (texts) => {
      seenTexts.push(...texts);
      return texts.map((t) => {
        const idx = t.indexOf("fresh_ner_secret_xyz");
        return idx >= 0
          ? [{ start: Buffer.byteLength(t.slice(0, idx)), end: Buffer.byteLength(t.slice(0, idx + "fresh_ner_secret_xyz".length)), label: "common_secret", score: 0.99 }]
          : [];
      });
    },
  });

  // Signed thinking and redacted_thinking blocks remain untouched and are not sent to NER.
  assert.deepEqual(session.body.messages[1].content[0], body.messages[1].content[0]);
  assert.deepEqual(session.body.messages[1].content[1], body.messages[1].content[1]);
  assert.equal(seenTexts.some((t) => t.includes("opaque signed thought")), false);
  assert.equal(seenTexts.some((t) => t.includes("opaque_redacted_payload_1")), false);

  // Ordinary sibling text and tool_use.input ARE scanned and fresh unmapped sensitive values are masked.
  assert.equal(seenTexts.some((t) => t.includes(freshEmail)), true);
  assert.equal(session.body.messages[1].content[2].text.includes(freshEmail), false);
  assert.equal(session.body.messages[1].content[2].text.includes(freshToken), false);
  assert.equal(session.body.messages[1].content[2].text.includes("fresh_ner_secret_xyz"), false);
  assert.equal(session.body.messages[1].content[3].input.content.includes(freshEmail), false);
  assert.equal(session.body.messages[1].content[3].input.content.includes(freshToken), false);
  assert.equal(session.body.messages[1].content[3].input.content.includes("fresh_ner_secret_xyz"), false);
  assert.equal(session.restoreText(session.body.messages[1].content[2].text), body.messages[1].content[2].text);
  assert.equal(session.restoreText(session.body.messages[1].content[3].input.content), body.messages[1].content[3].input.content);
});

test("signed Gemini model turns preserve thought parts and signatures while scanning fresh unmapped secrets in sibling text and functionCall.args", async () => {
  const seenTexts = [];
  const freshTokenA = "ghp_" + "A".repeat(36);
  const freshTokenB = "ghp_" + "B".repeat(36);
  const body = {
    request: {
      contents: [
        { role: "user", parts: [{ text: "hello" }] },
        {
          role: "model",
          parts: [
            { text: "internal thought", thought: true, thoughtSignature: "gemini_sig_thought" },
            { text: `Visible reply carrying ${freshTokenA} and fresh_ner_gemini_xyz`, thoughtSignature: "gemini_sig_text" },
            { functionCall: { name: "Write", args: { body: `args carrying ${freshTokenB} and fresh_ner_gemini_xyz` } }, thoughtSignature: "gemini_sig_call" },
          ],
        },
      ],
    },
  };

  const session = await maskPrivacyRequest(body, {
    protocol: "gemini",
    secret: SECRET,
    find: async (texts) => {
      seenTexts.push(...texts);
      return texts.map((t) => {
        const idx = t.indexOf("fresh_ner_gemini_xyz");
        return idx >= 0
          ? [{ start: Buffer.byteLength(t.slice(0, idx)), end: Buffer.byteLength(t.slice(0, idx + "fresh_ner_gemini_xyz".length)), label: "common_secret", score: 0.99 }]
          : [];
      });
    },
  });

  const modelParts = session.body.request.contents[1].parts;
  // thought=true part and all thoughtSignature metadata remain untouched.
  assert.deepEqual(modelParts[0], body.request.contents[1].parts[0]);
  assert.equal(seenTexts.some((t) => t.includes("internal thought")), false);
  assert.equal(modelParts[1].thoughtSignature, "gemini_sig_text");
  assert.equal(modelParts[2].thoughtSignature, "gemini_sig_call");

  // Fresh unmapped sensitive values in sibling text and functionCall.args ARE scanned and masked.
  assert.equal(seenTexts.some((t) => t.includes(freshTokenA)), true);
  assert.equal(seenTexts.some((t) => t.includes(freshTokenB)), true);
  assert.equal(modelParts[1].text.includes(freshTokenA), false);
  assert.equal(modelParts[1].text.includes("fresh_ner_gemini_xyz"), false);
  assert.equal(modelParts[2].functionCall.args.body.includes(freshTokenB), false);
  assert.equal(modelParts[2].functionCall.args.body.includes("fresh_ner_gemini_xyz"), false);
  assert.equal(session.restoreText(modelParts[1].text), body.request.contents[1].parts[1].text);
  assert.equal(session.restoreText(modelParts[2].functionCall.args.body), body.request.contents[1].parts[2].functionCall.args.body);
});

test("cursor token fields and prefixes are not masked as SECRET while credential tokens stay masked", async () => {
  for (const okCursor of [
    "continuationToken",
    "continuation_token",
    "nextPageToken",
    "NextContinuationToken",
    "page_token",
    "cursor_token",
    "syncToken",
    "resumeToken",
    "nextToken",
    "prevPageToken",
    "previous_page_token",
  ]) {
    assert.equal(isCursorTokenField(okCursor), true, `expected cursor token: ${okCursor}`);
  }

  for (const credToken of [
    "token",
    "access_token",
    "refresh_token",
    "page_access_token",
    "session_resume_token",
    "auth_next_token",
    "csrf_token",
    "oauth_continuation_token",
    "api_page_token",
    "secret_cursor_token",
    "password_reset_token",
    "id_token",
  ]) {
    assert.equal(isCursorTokenField(credToken), false, `expected credential token: ${credToken}`);
  }

  // Inline NER common_secret spans after cursor token labels are rejected.
  const cursorText = "nextPageToken: Cg0I1234567890abcdef== and continuation_token=eyJwYWdlIjoyfQ==";
  const start1 = cursorText.indexOf("Cg0I");
  const end1 = start1 + "Cg0I1234567890abcdef==".length;
  const start2 = cursorText.indexOf("eyJ");
  const end2 = cursorText.length;
  const spans = collectPrivacyTextSpans(cursorText, [
    { start: start1, end: end1, label: "common_secret", score: 0.99 },
    { start: start2, end: end2, label: "common_secret", score: 0.99 },
  ]);
  assert.deepEqual(spans, []);

  // Credential token prefixes MUST still keep NER common_secret spans AND ruleSpans.
  const credText = "session_resume_token: Cg0I1234567890abcdef== and page_access_token=eyJzZWNyZXQiOjF9";
  const c1 = credText.indexOf("Cg0I");
  const c1End = c1 + "Cg0I1234567890abcdef==".length;
  const c2 = credText.indexOf("eyJ");
  const credSpans = collectPrivacyTextSpans(credText, [
    { start: c1, end: c1End, label: "common_secret", score: 0.99 },
    { start: c2, end: credText.length, label: "common_secret", score: 0.99 },
  ]);
  assert.equal(credSpans.length, 2);

  // Real token secrets smuggled under a cursor token name MUST still be masked by ruleSpans.
  const smuggled = "nextPageToken: sk-proj-abcdef1234567890xyz";
  const smuggledSpans = collectPrivacyTextSpans(smuggled, []);
  assert.equal(smuggledSpans.length, 1);

  // Tool-arg cursor fields reject whole-value NER common_secret false positives while still catching real tokens.
  const req = {
    input: [
      {
        type: "function_call",
        call_id: "c1",
        name: "list_items",
        arguments: JSON.stringify({
          nextPageToken: "Cg0IopaqueCursorToken9876",
          page_access_token: "Cg0IrealCredentialToken123",
          resumeToken: "ghp_12345678901234567890123456",
        }),
      },
    ],
  };
  const session = await maskPrivacyRequest(req, {
    protocol: "responses",
    secret: SECRET,
    find: async (texts) => texts.map((t) => [{ start: 0, end: Buffer.byteLength(t), label: "common_secret", score: 0.99 }]),
  });
  const parsedArgs = JSON.parse(session.body.input[0].arguments);
  assert.equal(parsedArgs.nextPageToken, "Cg0IopaqueCursorToken9876");
  assert.notEqual(parsedArgs.page_access_token, "Cg0IrealCredentialToken123");
  assert.notEqual(parsedArgs.resumeToken, "ghp_12345678901234567890123456");
});

test("cursor-named fields in Responses shell-action env maps redact credentials while tool-arg continuation tokens stay intact", async () => {
  const synthGithub = "ghp_" + "D".repeat(36);
  const synthApiKey = "sk-ant-" + "E".repeat(24);
  const synthNerSecret = "opaque_env_secret_" + "F".repeat(12);
  const opaqueCursor = "Cg0IopaqueContinuationCursor9876";
  const body = {
    input: [
      {
        type: "shell_call",
        call_id: "sh_1",
        action: {
          commands: ["env"],
          env: {
            continuation_token: synthGithub,
            continuationToken: synthApiKey,
            nextPageToken: synthNerSecret,
          },
        },
      },
      {
        type: "local_shell_call",
        call_id: "sh_2",
        action: {
          type: "exec",
          command: ["env"],
          env: {
            continuation_token: synthApiKey,
          },
        },
      },
      {
        type: "function_call",
        call_id: "fn_1",
        name: "list_pages",
        arguments: JSON.stringify({
          continuationToken: opaqueCursor,
          continuation_token: opaqueCursor,
        }),
      },
    ],
  };

  const session = await maskPrivacyRequest(body, {
    protocol: "responses",
    secret: SECRET,
    find: async (texts) =>
      texts.map((t) =>
        t === synthNerSecret || t === opaqueCursor
          ? [{ start: 0, end: Buffer.byteLength(t), label: "common_secret", score: 0.99 }]
          : [],
      ),
  });

  const env1 = session.body.input[0].action.env;
  const env2 = session.body.input[1].action.env;
  assert.notEqual(env1.continuation_token, synthGithub);
  assert.notEqual(env1.continuationToken, synthApiKey);
  assert.notEqual(env1.nextPageToken, synthNerSecret);
  assert.notEqual(env2.continuation_token, synthApiKey);
  assert.equal(env1.continuation_token.includes(synthGithub), false);
  assert.equal(env1.continuationToken.includes(synthApiKey), false);
  assert.equal(env2.continuation_token.includes(synthApiKey), false);

  // Tool arguments still avoid whole-value NER false positives on opaque continuation cursors.
  const fnArgs = JSON.parse(session.body.input[2].arguments);
  assert.equal(fnArgs.continuationToken, opaqueCursor);
  assert.equal(fnArgs.continuation_token, opaqueCursor);

  // Masked credentials inside shell-action env maps restore symmetrically.
  const restored = session.restoreValue(session.body);
  assert.equal(restored.input[0].action.env.continuation_token, synthGithub);
  assert.equal(restored.input[0].action.env.continuationToken, synthApiKey);
  assert.equal(restored.input[0].action.env.nextPageToken, synthNerSecret);
  assert.equal(restored.input[1].action.env.continuation_token, synthApiKey);
});

test("natural prose mentioning next/previous token never exempts NER common_secret spans while structured cursor fields stay intact", async () => {
  const proseCases = [
    "To authenticate, use the next token: opaque_private_value",
    "Please send next token: opaque_private_value",
    "Use the previous token = opaque_private_value",
    "Share the page token: opaque_private_value",
    "Pass nextPageToken opaque_private_value without a delimiter",
  ];
  for (const text of proseCases) {
    const start = text.indexOf("opaque_private_value");
    const end = start + "opaque_private_value".length;
    const spans = collectPrivacyTextSpans(text, [
      { start, end, label: "common_secret", score: 0.99 },
    ]);
    assert.equal(spans.length, 1, `expected secret span to remain masked in prose: ${text}`);
    assert.equal(text.slice(spans[0].start, spans[0].end), "opaque_private_value");
  }

  // Adjacent separated credential qualifiers before a cursor-shaped label MUST retain redaction spans.
  const qualifiedCredentialCases = [
    "auth page_token: opaque_private_value",
    "secret next_page_token = opaque_private_value",
    "session.resume_token: opaque_private_value",
    "oauth/continuation_token = opaque_private_value",
    "api_key cursor_token: opaque_private_value",
    "api user next_page_token: opaque_private_value",
    '"auth next_page_token": "opaque_private_value"',
  ];
  for (const text of qualifiedCredentialCases) {
    const start = text.indexOf("opaque_private_value");
    const end = start + "opaque_private_value".length;
    const spans = collectPrivacyTextSpans(text, [
      { start, end, label: "common_secret", score: 0.99 },
    ]);
    assert.equal(spans.length, 1, `expected credential-qualified cursor label to remain masked: ${text}`);
    assert.equal(text.slice(spans[0].start, spans[0].end), "opaque_private_value");
  }

  // Structured cursor fields (JSON, query, header/key-value) remain exempt from NER false positives.
  const structuredCases = [
    '{"nextPageToken": "Cg0I1234567890abcdef=="}',
    "next_page_token: Cg0I1234567890abcdef==",
    "response.next_page_token: Cg0I1234567890abcdef==",
    "https://api.example.com/auth/items?next_page_token=Cg0I1234567890abcdef==",
    "continuation_token=Cg0I1234567890abcdef==",
    "next-token: Cg0I1234567890abcdef==",
  ];
  for (const text of structuredCases) {
    const start = text.indexOf("Cg0I1234567890abcdef==");
    const end = start + "Cg0I1234567890abcdef==".length;
    const spans = collectPrivacyTextSpans(text, [
      { start, end, label: "common_secret", score: 0.99 },
    ]);
    assert.deepEqual(spans, [], `expected structured cursor token to stay unmasked: ${text}`);
  }

  // A preceding sibling JSON credential field stays masked while the adjacent nextPageToken stays unmasked.
  const siblingJson = '{"access_token": "real_access_value_99", "nextPageToken": "Cg0I1234567890abcdef=="}';
  const sibStart = siblingJson.indexOf("Cg0I1234567890abcdef==");
  const sibSpans = collectPrivacyTextSpans(siblingJson, [
    { start: sibStart, end: sibStart + "Cg0I1234567890abcdef==".length, label: "common_secret", score: 0.99 },
  ]);
  assert.deepEqual(sibSpans.map((s) => siblingJson.slice(s.start, s.end)), ["real_access_value_99"]);
});

test("strict Claude Code billing header system block is skipped while spoofed or malformed ones are scanned", async () => {
  const validHeader = "x-anthropic-billing-header: cc_version=2.1.112.9ad; cc_entrypoint=cli; cch=a1b2c; cc_prompt_index=42; cc_turn_index=3; cc_turn_origin=human; cc_gateway=1;";
  assert.equal(isStrictClaudeCodeBillingHeader(validHeader), true);

  // Spoofed/malformed headers MUST fail strict validation and be scanned normally.
  for (const invalidHeader of [
    // 9+ digit counter (SSN / payment card length; litellm #60947 + #60836)
    "x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_prompt_index=123456789;",
    // Extra unknown field smuggling a secret
    "x-anthropic-billing-header: cc_version=2.1.112; cc_entrypoint=cli; secret=sk-proj-12345678901234567890;",
    // Duplicate key
    "x-anthropic-billing-header: cc_version=2.1.112; cc_entrypoint=cli; cc_entrypoint=sdk-cli;",
    // Multiline payload hiding a secret
    "x-anthropic-billing-header: cc_version=2.1.112; cc_entrypoint=cli;\npassword=hidden_secret",
    // Missing required cc_entrypoint
    "x-anthropic-billing-header: cc_version=2.1.112; cch=a1b2c;",
    // Unknown entrypoint
    "x-anthropic-billing-header: cc_version=2.1.112; cc_entrypoint=custom_evil;",
  ]) {
    assert.equal(isStrictClaudeCodeBillingHeader(invalidHeader), false, `expected invalid: ${invalidHeader}`);
  }

  // Valid system[0] billing header is untouched and skipped from find(), while system[1] is scanned normally.
  const seen = [];
  const validBody = {
    model: "claude-sonnet-4-6",
    system: [
      { type: "text", text: validHeader },
      { type: "text", text: "System prompt with password=sys_secret_value" },
    ],
    messages: [{ role: "user", content: "hi" }],
  };
  const validSession = await maskPrivacyRequest(validBody, {
    protocol: "messages",
    secret: SECRET,
    find: async (texts) => {
      seen.push(...texts);
      return texts.map(() => []);
    },
  });
  assert.equal(seen.includes(validHeader), false);
  assert.equal(validSession.body.system[0].text, validHeader);
  assert.equal(validSession.body.system[1].text.includes("sys_secret_value"), false);

  // Spoofed system[0] billing header IS scanned and its secret IS masked.
  const spoofedBody = {
    model: "claude-sonnet-4-6",
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.112; cc_entrypoint=cli; api_key=sk-proj-secret1234567890;" },
    ],
    messages: [{ role: "user", content: "hi" }],
  };
  const spoofedSession = await maskPrivacyRequest(spoofedBody, {
    protocol: "messages",
    secret: SECRET,
    find: async (texts) => texts.map(() => []),
  });
  assert.equal(spoofedSession.body.system[0].text.includes("sk-proj-secret1234567890"), false);
});

test("Claude Code 2.1.357 /compact billing header fields bypass privacy scanning while rejecting 9+ digit counters and off-shape IDs", async () => {
  const compactHeader = [
    "x-anthropic-billing-header: cc_version=2.1.357.9ad",
    "cc_entrypoint=cli",
    "cch=a1b2c",
    "cc_prompt_index=12345678",
    "cc_turn_index=4",
    "cc_prev_prompt_index=1234567",
    "cc_prev_turn_index=3",
    "cc_expect_cached=10485760",
    "cc_prev_req=req_01AbCdEfGhIjKlMnOpQrStUv",
    "cc_prev_msg=msg_01ZyXwVuTsRqPoNmLkJiHgFe",
    "cc_project=claude_proj_01AbCdEfGhIjKlMnOpQrStUv",
    "cc_gateway=env;",
  ].join("; ");
  assert.equal(isStrictClaudeCodeBillingHeader(compactHeader), true);
  assert.equal(
    isStrictClaudeCodeBillingHeader(
      "x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_prev_req=req_vrtx_01AbCdEfGhIjKlMnOpQrStUv; cc_prev_msg=msg_bdrk_01AbCdEfGhIjKlMnOpQrStUv;",
    ),
    true,
  );

  const syntheticCredential = "ghp_" + "a".repeat(36);
  for (const invalidHeader of [
    "x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_expect_cached=123456789;",
    "x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_prev_prompt_index=4111111111111111;",
    "x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_prev_turn_index=\u0661\u0662\u0663;",
    "x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_expect_cached=tokens;",
    `x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_prev_msg=${syntheticCredential};`,
    "x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_prev_req=req_short;",
    "x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_project=custom_tag;",
  ]) {
    assert.equal(isStrictClaudeCodeBillingHeader(invalidHeader), false, `expected invalid: ${invalidHeader}`);
  }

  const seen = [];
  const validSession = await maskPrivacyRequest({
    model: "claude-sonnet-4-6",
    system: [
      { type: "text", text: compactHeader },
      { type: "text", text: `System prompt with ${syntheticCredential}` },
    ],
    messages: [{ role: "user", content: "hi" }],
  }, {
    protocol: "messages",
    secret: SECRET,
    find: async (texts) => {
      seen.push(...texts);
      return texts.map(() => []);
    },
  });
  assert.equal(seen.includes(compactHeader), false);
  assert.equal(validSession.body.system[0].text, compactHeader);
  assert.equal(validSession.body.system[1].text.includes(syntheticCredential), false);
  validSession.release();

  const smuggledSession = await maskPrivacyRequest({
    model: "claude-sonnet-4-6",
    system: [
      { type: "text", text: `x-anthropic-billing-header: cc_version=2.1.357; cc_entrypoint=cli; cc_prev_msg=${syntheticCredential};` },
    ],
    messages: [{ role: "user", content: "hi" }],
  }, {
    protocol: "messages",
    secret: SECRET,
    find: async (texts) => texts.map(() => []),
  });
  assert.equal(smuggledSession.body.system[0].text.includes(syntheticCredential), false);
  smuggledSession.release();
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  collectPrivacyTextSpans,
  isCursorTokenField,
  isStrictClaudeCodeBillingHeader,
  maskPrivacyRequest,
} from "../src/privacy-transform.mjs";

const SECRET = Buffer.from("ccdx-privacy-test-secret-0123456789abcdef");

test("signed Anthropic assistant turns preserve text and tool_use.input without minting new spans while re-masking known values", async () => {
  const seenTexts = [];
  const existingEmail = "alice.internal@corp.local";
  const body = {
    model: "claude-opus-4-6",
    messages: [
      { role: "user", content: `Please write a file referencing ${existingEmail}` },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan", signature: "sig_sealed_turn_1" },
          { type: "text", text: `Writing to bob.signed@corp.local and ${existingEmail}` },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Write",
            input: {
              path: "/tmp/out.txt",
              content: `contact ${existingEmail} or password=signed_only_literal`,
            },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "password=unmasked_result_secret" },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_2",
            name: "Write",
            input: { content: "password=unsigned_turn_secret" },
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
      return texts.map(() => []);
    },
  });

  // Signed assistant text and tool_use.input were NOT sent to NER find().
  assert.equal(seenTexts.some((t) => t.includes("bob.signed@corp.local")), false);
  assert.equal(seenTexts.some((t) => t.includes("signed_only_literal")), false);

  // Known secret/email from user message IS re-masked to the exact same placeholder in the signed turn.
  const userMasked = session.body.messages[0].content;
  const placeholderMatch = userMasked.match(/\{\{CCDX_[a-f0-9]{24}\}\}/);
  assert.ok(placeholderMatch);
  const emailPlaceholder = placeholderMatch[0];

  assert.equal(
    session.body.messages[1].content[1].text,
    `Writing to bob.signed@corp.local and ${emailPlaceholder}`,
  );
  assert.equal(
    session.body.messages[1].content[2].input.content,
    `contact ${emailPlaceholder} or password=signed_only_literal`,
  );

  // User tool_result and unsigned assistant tool_use.input are still masked normally.
  assert.equal(session.body.messages[2].content[0].content.includes("unmasked_result_secret"), false);
  assert.equal(session.body.messages[3].content[0].input.content.includes("unsigned_turn_secret"), false);
});

test("signed Gemini model turns preserve text and pure functionCall.args while re-masking seedMappings and masking unsigned/mixed parts", async () => {
  const seenTexts = [];
  const seededPlaceholder = "{{CCDX_111111111111111111111111}}";
  const seededSecret = "seeded-api-value-99";
  const body = {
    request: {
      contents: [
        { role: "user", parts: [{ text: "hello" }] },
        {
          role: "model",
          parts: [
            { text: "internal thought", thought: true, thoughtSignature: "gemini_sig_abc" },
            { text: `Answer with ${seededSecret} and password=only_in_signed_gemini` },
            { functionCall: { name: "Write", args: { body: `using ${seededSecret} and password=in_signed_call` } } },
            // A part with more than functionCall/thoughtSignature must still be masked.
            { text: "extra", functionCall: { name: "Run", args: { cmd: "password=in_mixed_part" } } },
          ],
        },
        {
          role: "user",
          parts: [{ functionResponse: { name: "Write", response: { out: "password=in_tool_response" } } }],
        },
      ],
    },
  };

  const session = await maskPrivacyRequest(body, {
    protocol: "gemini",
    secret: SECRET,
    seedMappings: new Map([[seededPlaceholder, seededSecret]]),
    find: async (texts) => {
      seenTexts.push(...texts);
      return texts.map(() => []);
    },
  });

  assert.equal(seenTexts.some((t) => t.includes("only_in_signed_gemini")), false);
  assert.equal(seenTexts.some((t) => t.includes("in_signed_call")), false);

  const modelParts = session.body.request.contents[1].parts;
  assert.equal(modelParts[1].text, `Answer with ${seededPlaceholder} and password=only_in_signed_gemini`);
  assert.equal(modelParts[2].functionCall.args.body, `using ${seededPlaceholder} and password=in_signed_call`);
  assert.equal(modelParts[3].functionCall.args.cmd.includes("in_mixed_part"), false);
  assert.equal(session.body.request.contents[2].parts[0].functionResponse.response.out.includes("in_tool_response"), false);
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

  // Protocol-level continuationToken / continuation_token stay untouched via kept set;
  // tool-arg cursor fields reject whole-value NER common_secret false positives while still catching real tokens.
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

test("strict Claude Code billing header system block is skipped while spoofed or malformed ones are scanned", async () => {
  const validHeader = "x-anthropic-billing-header: cc_version=2.1.112.9ad; cc_entrypoint=cli; cch=a1b2c; cc_prompt_index=42; cc_turn_index=3; cc_turn_origin=human; cc_gateway=1;";
  assert.equal(isStrictClaudeCodeBillingHeader(validHeader), true);

  // Spoofed/malformed headers MUST fail strict validation and be scanned normally.
  for (const invalidHeader of [
    // 7+ digit counter (litellm #60112 / b06824c)
    "x-anthropic-billing-header: cc_version=2.1.112; cc_entrypoint=cli; cc_prompt_index=1234567;",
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

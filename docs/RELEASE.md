# CCDX 1.5.12

- Antigravity keeps the last confirmed model and reasoning level in an existing conversation. If Gemini asks to change models, WebUI shows both choices and lets you approve the switch.
- In standalone gateway mode, an automatic retry before response headers can reconnect to the original request. Translated Copilot streams send empty SSE frames during quiet periods after headers.
- Antigravity keeps Google and CCDX models that have valid picker identifiers when the catalog fills. A renewed Copilot credential can resume a conversation after CCDX verifies the same GitHub account.
- Codex can use configured Chat Completions models, including non-streaming function calls. WebUI distinguishes supported hosts such as T3 Code and Claude Code from the Codex engine in request details.
- Usage supports inclusive date ranges and reports cached and reasoning tokens consistently. The Antigravity page reads its application configuration once on entry.

Unverified: the affected signed-in Gemini App history and real credential renewal with signed tool history.

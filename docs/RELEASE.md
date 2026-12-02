# CCDX 1.5.14

- Antigravity can reattach to a live request after a late reconnect or App reopen. When recovering a long conversation, it can reuse verified results from earlier tool calls, including when Antigravity splits those calls across messages.
- Copilot generation honors existing proxy rules. Antigravity retries a connection failure automatically when transport evidence proves the request stayed local.
- Codex handles more Copilot Gemini stream formats and reports an error when the stream ends without usable output.
- The WebUI gives active request statuses separate lines and opens problem details across the full table. Request records show recent first-output latency by app and source, and counts of restored and unresolved privacy placeholders.

Unverified: the affected Macs' original Antigravity conversations and image delivery from custom Gemini tools.

# CCDX 1.5.19

- Older Antigravity Copilot conversations can continue from their confirmed text when earlier tool records are unavailable. Recovery preserves the entire new user message and blocks automatic retries of interrupted recovery turns.
- The Gemini App, standalone Antigravity with Google sign-in, and standalone gateway mode can reuse verified tool receipts in the same conversation even when the App omits historical tool IDs. Equivalent replays are blocked before dispatch.
- Automatic checkpoints preserve verified tool results for the next ordinary continuation. Copilot stream errors are reported as upstream failures.

Unverified: automatic compaction initiated by the standalone App in gateway mode.

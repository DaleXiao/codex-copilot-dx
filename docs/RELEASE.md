# CCDX 1.6.4

- On Windows, a long Antigravity privacy check can return a retryable response after 45 seconds. The active local check can finish for the retry, and CCDX waits for masking before sending the request.
- CCDX masks and restores sensitive values in more tool results, documents, and Antigravity streaming responses.
- Windows networking keeps worker startup and request deadlines separate and handles cancelled requests more reliably.
- The standalone GenAI gateway recognizes a new message after an interrupted legacy recovery when it can verify the older history. Automatic replays still cannot dispatch the same turn.
- Switch between available Copilot models within the same Antigravity conversation. Verified tool history carries forward, and reasoning data stays with the model that produced it.
- Tool-enabled Neon gateway streams using the default can wait up to five minutes between progress events. Text-only Neon recovery keeps tool definitions while disabling tool calls.
- Provider changes take effect without waiting for stale connection state. Nightly updates recover from more interrupted installations.

Unverified: desktop retry behavior on the original Windows privacy workload, the Google sign-in to gateway continuation, and the remote Neon conversation.

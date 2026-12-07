# CCDX 1.6.4

- On Windows, a long Antigravity privacy check can return a retryable response after 45 seconds. The active local check can finish for the retry, and CCDX waits for masking before sending the request.
- The standalone GenAI gateway recognizes a new message after an interrupted legacy recovery when it can verify the older history. Automatic replays still cannot dispatch the same turn.
- Tool-enabled Neon gateway streams using the default can wait up to five minutes between progress events. Text-only Neon recovery keeps tool definitions while disabling tool calls.

Unverified: desktop retry behavior on the original Windows privacy workload, the Google sign-in to gateway continuation, and the remote Neon conversation.

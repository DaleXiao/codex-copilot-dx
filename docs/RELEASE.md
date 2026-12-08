# CCDX 1.6.6

- Antigravity reports when a gateway request times out before delivering a reply and links the failed request to its recovery. Retrying the same turn does not send another request to Copilot.
- Chat gateway requests validate tool history directly. The dashboard distinguishes the two gateway modes and shows local masking timings in request diagnostics.
- Short Gemini 4 background requests can use low reasoning effort where supported, leaving more of the output budget for the reply.
- Nightly cleanup checks process start times before removing obsolete runtime snapshots whose process IDs have been reused.
- On Windows, queued Antigravity privacy checks can continue briefly after a retryable timeout so the retry can reuse completed work.
- Start CCDX with `CCDX_ANTIGRAVITY_GEMINI4_REASONING_REUSE=1` to try carrying encrypted tool reasoning across Gemini 4 models within the same Copilot conversation.

Unverified: the original Windows Antigravity conversation, long multi-batch retries on Windows, and Gemini 4 cross-model reasoning reuse and small-output requests against live Copilot.

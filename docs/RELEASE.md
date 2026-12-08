# CCDX 1.6.6

- Antigravity reports when a gateway request times out before delivering a reply and links the failed request to its recovery. Retrying the same turn does not send another request to Copilot.
- Chat gateway requests validate tool history directly. The dashboard distinguishes the two gateway modes and shows local masking timings in request diagnostics.
- Short Gemini 4 background requests can use low reasoning effort where supported, leaving more of the output budget for the reply.
- Nightly cleanup checks process start times before removing obsolete runtime snapshots whose process IDs have been reused.

Unverified: the original Windows Antigravity conversation and Gemini 4 small-output requests against live Copilot.

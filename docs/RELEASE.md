# CCDX 1.6.2

- Antigravity can reconnect to the original reply after a longer delay. Failed delivery is linked to the original request, and terminal recovery responses signal that an identical retry cannot help.
- Antigravity restores split private text in Chat streams, keeps tool receipts associated with their original turns, and handles larger tool batches.
- Codex Responses releases the previous stream before retrying and retains private compression state for later turns.
- The WebUI activity stream can reconnect after a service listener moves during an update or rollback. Request diagnostics distinguish privacy queue time from time waiting for the detector.

Unverified: the original Windows Antigravity incident and remote Neon conversation.

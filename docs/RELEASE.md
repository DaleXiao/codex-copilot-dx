# CCDX 1.7.4

- Turn on **Automatically generate interactive controls** on the WebUI Codex page to encourage interactive answers in Codex Desktop conversations that support Visualize. The setting is off by default and changes apply to subsequent requests.
- Reclaim space for Antigravity conversations under storage pressure while retaining pending tool continuations.
- Reduce background service overhead and let `ccdx doctor --fix` reclaim older runtime snapshots after checking whether they are in use.
- Reduce false positives in local privacy masking and restore escaped placeholders in streaming tool arguments.

Unverified: live Windows desktop behavior, model sources other than GitHub Copilot, and live Antigravity continuation under storage pressure.

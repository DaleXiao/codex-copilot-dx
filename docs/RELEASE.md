# CCDX 1.7.4

- Turn on **Automatically generate interactive controls** on the WebUI Codex page to encourage interactive answers in Codex Desktop conversations that support Visualize. The setting is off by default and changes apply to subsequent requests.
- Reclaim space for Antigravity conversations under storage pressure while retaining pending tool continuations.
- Reduce background service overhead and let `ccdx doctor --fix` reclaim older runtime snapshots after checking whether they are in use.
- Reduce false positives in local privacy masking and restore escaped placeholders in streaming tool arguments.
- Speed up local privacy checks on Apple Silicon. macOS uses the built-in Vision OCR engine, and Windows continues to offer optional PP-OCR.
- See current-month GitHub Copilot AI Credits and available quota in Model sources.
- Fix Windows PowerShell startup for Prediction, Antigravity, and credential checks when the environment comes from PowerShell 7 or Windows is installed on another drive.

Unverified: live Windows desktop behavior, model sources other than GitHub Copilot, and live Antigravity continuation under storage pressure.

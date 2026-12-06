# CCDX 1.6.0

- Antigravity keeps parent and child conversations separate and retains verified tool receipts across recovery. Requests shows stream failures even when the response opened with HTTP 200.
- The standalone Antigravity App can open a CCDX Chat Completions gateway using the selected Copilot models. Compaction carries the confirmed conversation into the next turn and preserves verified tool receipts.
- Privacy checks accept supported generation settings and preserve exact numbers in tool data. Public page reads verify the connection destination and no longer load an external runtime with Copilot credentials.
- Configuration changes serialize with client sync. Nightly updates count Antigravity activity. Proxy connections are reused when their route stays the same.

Unverified: a complete Lite 1.7 tool round trip against live Copilot, the original remote Neon failure, and the full native App upgrade and automatic compaction matrix.

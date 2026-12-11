# CCDX 1.6.16

- Reduce local redaction startup work on Apple silicon by deferring Core ML warmup until it is needed.
- Reuse recent rule-based redaction results for short text.
- Reuse verified Antigravity history digests across turns and record preparation timings for troubleshooting.
- Allow `ccdx doctor --fix` to reclaim unused pages in older Antigravity continuation databases after CCDX is stopped.

Unverified: native Windows hardware.

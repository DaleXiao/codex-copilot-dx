# CCDX 1.6.7

- Local masking backs off after repeated native worker failures. A stalled job can be cancelled without restarting a worker that can acknowledge the cancellation.
- Shorter pending privacy checks run ahead of larger ones. Background work retained for retries has a separate budget.
- Local masking still defaults to Strict. Select Balanced in Settings to apply rule-based masking when the detector times out or is temporarily unavailable. Recent Requests shows which checks used that fallback.

Unverified: masking latency and recovery in the original Windows Antigravity long conversation.

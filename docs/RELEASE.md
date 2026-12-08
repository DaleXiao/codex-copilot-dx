# CCDX 1.6.7

- Local masking backs off after repeated native worker failures. A stalled job can be cancelled without restarting a worker that can acknowledge the cancellation.
- Shorter pending privacy checks run ahead of larger ones. Background work retained for retries has a separate budget.
- Local masking still defaults to Strict. Select Balanced in Settings to apply rule-based masking when the detector times out or is temporarily unavailable. Recent Requests shows which checks used that fallback.
- Local masking uses faster native inference kernels on supported Windows and Apple silicon systems.
- Masking and gateway streaming handle fragmented replies with less processing overhead.
- Antigravity manual recovery moves to `ccdx app antigravity recover`. The interrupted-conversation panel has been removed.

Unverified: masking latency and recovery in the original Windows Antigravity long conversation, and Windows AVX-VNNI and AVX-512 VNNI paths on matching physical hardware.

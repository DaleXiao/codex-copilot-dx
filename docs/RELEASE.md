# CCDX 1.6.5

- Set how long Antigravity waits between progress events on a Copilot stream. The default is 300 seconds. Saved overrides take effect on subsequent requests.
- CCDX defers service updates while the Antigravity gateway is active. It also handles more Carbon tool schemas and can keep tools available when verified recovery shows no tool was issued.
- Antigravity request history distinguishes local tool delivery from Copilot generation. The dashboard gives active tool calls time to finish before suggesting recovery.
- Terminal notices clear when the underlying operation recovers. Continuation storage counts model aliases and linked accounts against its size limit.
- On Windows, start CCDX with `CCDX_ANTIGRAVITY_PRIVACY_PIECES=1` to try reusing completed sections of long Antigravity Copilot privacy checks after the conversation is shortened.

Unverified: the original Windows Antigravity conversation and the benefit of reuse after a real desktop retry.

# CCDX 1.6.5

- Set how long Antigravity waits between progress events on a Copilot stream. The default is four minutes, and tool-enabled Neon gateway streams keep their five-minute default. An explicit timeout takes effect on subsequent requests.
- On Windows, start CCDX with `CCDX_ANTIGRAVITY_PRIVACY_PIECES=1` to try reusing completed sections of long Antigravity Copilot privacy checks after the conversation is shortened.

Unverified: the original Windows Antigravity conversation and the benefit of reuse after a real desktop retry.

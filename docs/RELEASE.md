# CCDX 1.6.3

- Antigravity gateway requests leave the active list after the response closes, including replies delivered over a replacement connection.
- Interrupted conversation errors can link to the original request. A replay that requires a new message or manual recovery tells the App to stop retrying it.

Unverified: the original Windows desktop flow, the Google sign-in to gateway continuation, and the remote Neon conversation.

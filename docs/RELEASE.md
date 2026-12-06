# CCDX 1.6.0a

The **Robot typing** activity style uses a 1600 × 1000, 30 fps render. Articulated fingers depress the matching keys and the screen shows each character after the press. Select it in **Requests → Tool and agent activity**. Hidden panels and finished requests pause playback. Reduced-motion settings use a still frame.

This special edition is a GitHub prerelease. Its installed version is `1.6.0-a`. The regular GitHub and npm update channels keep their stable releases.

To try it, download `install.sh` on macOS or `install.ps1` on Windows from this release and run it with your usual shell and policy. The installer verifies the package and uses a bundled platform package where available. Restart the CCDX service to load the new version. To return to the stable GitHub release, use `ccdx update github` and restart the service.

Unverified: playback on browsers outside the Chromium and WebKit test matrix.

# Phase 5: Minimal browser shell

## Shell window (`app/shell.ts`, `app/shell.html`, `app/shell-ui.ts`, `app/preload-shell.ts`)

- Visible window with:
  - a URL field (with recent URLs) and Go, Reload, Enter VR, Exit VR, and an Auto Enter VR toggle;
  - badges for the headset session state and whether the page is in VR;
  - a pipeline latency slider (0–3 periods, live via `setPipelineLatency`);
  - a stats line once a second;
  - the page preview;
  - the log (every line except the 10 Hz head pose, last 2000 lines).
- Closing the shell quits Tidepool.
- URLs: `host:port/...` as typed becomes `http://`; other schemes pass through; anything else is a file path relative to the cwd.
- The last URL and up to 20 recent ones are kept in `~/Library/Application Support/tidepool/tidepool-state.json`. With no `--url`, Tidepool opens the last URL.

## Stats

- `getStats()` now includes a per-second snapshot (refresh rate, paints/s, stale frames, held back, untagged, too old, frame age, surface age, page eye size, controllers). It's written at the end of each `reportStats` window.

## Preview and input

- **Sizing.** Outside VR the content window is 1280x800, so pages lay out like a normal browser window and their own UI is usable. At session start the page resizes it to the render size (`beginSwapchain` forces a resize); at session end, or on navigating away, it goes back to 1280x800.
- **Preview.** The addon keeps the newest pushed IOSurface (`surfacePreview`) and downsamples it (nearest pixel) on the CPU, up to 960 wide. Main encodes it to JPEG (`nativeImage`) and sends it at most 15/s, or 4/s in VR, only when there's a new paint and the shell is visible.
- **Input.** Mouse, wheel and keys on the preview map to page CSS pixels and go to `webContents.sendInputEvent`:
  - mouse moves carry button-down modifiers, so drags work;
  - wheel deltas are negated for Chromium;
  - keys are mapped to accelerator names, plus `char` events for printable keys;
  - `mouseDown` focuses the page's webContents.
- **Headset outside VR.** `setPageXrActive(false)` shows the test scene in the headset instead of a 2D page split across the eyes.
- **Exit VR** calls `window[Symbol.for("tidepool.exitXR")]` in the page, which ends IWER's active session. **Enter VR** reruns the Enter VR click (5 attempts); navigations and manual clicks cancel older retry loops.

## Dev mode

`--no-xr` skips OpenXR and uses a stand-in 2476x2594 90 Hz session, so the shell, page, preview and input can be worked on without the headset.

## Smoke test (no headset)

`--no-xr` with `--remote-debugging-port`, driving the shell over CDP:

- **Navigation:** the URL field navigates.
- **Preview:** arrives at 960x600.
- **Click:** a click on the preview reaches `test-pages/input-test.html` at the expected page coordinates (108,70).
- **Keys and typing:** keydown and text input arrive ("hi").
- **Scrolling:** the wheel scrolls the page.
- **Enter/Exit VR on pose-cube:** the session starts, the window goes 1280x800 to 4952x2594, paints follow, and Exit VR ends the session and returns to 1280x800. The badges and buttons follow.

## `scripts/run.sh` (`npm run run -- --url=...`)

- Checks the WiVRn manifest and starts WiVRn.app if `wivrn-server` isn't running.
- Checks the Quest's adb state, runs `adb reverse tcp:9757`, and starts the WiVRn client on the headset.
- Checks the build, then runs Electron with the given arguments.
- Deviation from the plan: no `adb reverse` for the dev server port. Pages load in Electron on the Mac, so only WiVRn's stream crosses the cable.

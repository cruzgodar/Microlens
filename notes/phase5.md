# Phase 5: Browser window

## Browser window (revised after Checkpoint 5.1)

The first shell (URL bar, stats, log, and a CPU-downscaled JPEG preview at up to 15/s) was laggy and blurry. The user asked for a normal browser where the page's own Enter VR button starts VR. A visible Chromium window can't hand its frames to OpenXR: shared textures exist only for offscreen windows, and Chromium's OpenXR backend only exists on Windows and Android. So the page stays in the hidden offscreen window, and the browser window shows its paints natively.

- **Page view (`native/src/page_view.mm`).** A layer-hosting NSView added over the browser window's content view, covering the page area under the toolbar.
  - Its `hitTest:` returns nil, so mouse events reach the toolbar's web view underneath.
  - Each page paint (`widgetType` frame, outside VR) is copied on the GPU into one of 3 IOSurfaces of its own. When the copy completes, it becomes the layer's contents, so Chromium can reuse its texture right away.
  - The layer is pinned top-left at surface pixels / backing scale, in unflipped coordinates.
  - It's hidden while the page is in VR; the area then shows "In VR" and an Exit VR button.
- **Retina.** Outside VR the hidden window is the page area in device pixels (2560x1600 for 1280x800 points), with the page zoomed by the display's scale factor (`zoomFactor`, set again on each navigation since zoom is per origin). The page lays out at the same CSS size and gets `devicePixelRatio` 2.
  - In VR the window takes the render size as before. The canvas is sized in device pixels and stretched over the whole window, so the zoom doesn't change the render: still 1:1 at 4952x2594 in the `--no-xr` test.
  - The toolbar has its own partition, so the page's zoom never applies to it (file:// pages share an origin with it).
- **Input.** The toolbar page catches mouse, wheel and key events over the page area and forwards them to `sendInputEvent`, with positions and wheel deltas scaled from points to the hidden window's pixels.
  - Pointer capture keeps drags going outside the area.
  - The page's `cursor-changed` sets the area's CSS cursor.
  - Edit menu commands (undo, redo, cut, copy, paste, select all) go to the page while its area has focus, else to the URL bar.
- **Dropdowns.** `<select>` popups are separate widgets in offscreen rendering, painted with no position. A user-origin style switches selects to the customizable select (`appearance: base-select`), whose picker is drawn inside the page. Any popup paint that still arrives is logged once.
- **Links** that would open a new window load in place.
- **Toolbar:** back, forward, reload, URL field (with recent URLs), and the headset session state. The menu adds ⌘L, ⌘R, ⌘[ / ⌘], ⌘E (Exit VR) and the page's developer tools (⌥⌘I).
- **Removed:** the JPEG preview (`surfacePreview`), the stats line and log in the window (both still go to the terminal and the log file), the latency slider (`--pipeline-latency` remains), and the Enter VR / Auto Enter VR controls.
- **Auto Enter VR** is now off by default; `--auto-enter` turns it on.
- **Unchanged:** the URL rules (`host:port/...` becomes http) and the last and recent URLs in `tidepool-state.json`. Closing the window quits.

## Dev mode

`--no-xr` skips OpenXR and uses a stand-in 2476x2594 90 Hz session, so the browser and page can be worked on without the headset.

## Smoke test (no headset)

`--no-xr` with `--remote-debugging-port`, sending real input events (`Input.dispatchMouseEvent` / `dispatchKeyEvent`) to the toolbar page:

- **Retina:** the page viewport is 1280x800 CSS px at devicePixelRatio 2, painted at 2560x1600.
- **Click:** the click reaches `test-pages/input-test.html`'s button at the expected CSS coordinates (109,61).
- **Typing:** typed text arrives ("hi").
- **Dropdown:** the select uses `base-select`, opens in the page, and choosing the third option fires `change`. No popup paints.
- **Scrolling:** the wheel scrolls the page by 300.
- **Enter/Exit VR on pose-cube:** the URL field navigates and a real click on the page's Enter VR button starts the session. The window goes 2560x1600 to 4952x2594 with paints following, and the area shows "In VR". Exit VR ends the session and the page shows again.
- Not checked here: how the native layer looks on screen (this session can't take screenshots).

## `scripts/run.sh` (`npm run run -- --url=...`)

- Checks the WiVRn manifest and starts WiVRn.app if `wivrn-server` isn't running.
- Checks the Quest's adb state, runs `adb reverse tcp:9757`, and starts the WiVRn client on the headset.
- Checks the build, then runs Electron with the given arguments.
- Deviation from the plan: no `adb reverse` for the dev server port. Pages load in Electron on the Mac, so only WiVRn's stream crosses the cable.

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
- **Unchanged:** the URL rules (`host:port/...` becomes http) and the last and recent URLs in `microlens-state.json`. Closing the window quits.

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

## Checkpoint 5.1 feedback, round 2 (2026-12-02)

User: much better, but scrolling doesn't look like 120 fps, Exit VR does nothing, and don't blank the page while in VR; put Exit VR to the right of the URL bar.

- **Exit VR** was inside the page area. Pressing it set pointer capture on the page area, so the click landed there instead of on the button. Exit VR is now a toolbar button right of the URL field, shown only in VR. A real click ends the session (`--no-xr` test on pose-cube).
- **In VR** the browser window keeps showing the last page frame from before VR; input to the page pauses until the session ends. Afterwards, paints at the VR size are skipped until one at the browsing size arrives.
- **False VR warning:** "canvas shown at 0,0 3096x1622, not full window" appeared because the 3243 px height at zoom 2 is a 1621.5 CSS px viewport, and innerHeight rounds down. The check now allows 1 CSS px.

### Frame rate (measured with `--no-xr`, 90 Hz, CDP-driven)

- **App Nap.** With the app in the background, the hidden page drops from 90 to 60 fps about 15 s after launch with no input at all. `powerSaveBlocker.start("prevent-app-suspension")` fixes it. This also matters in VR, when Microlens's window is usually in the background.
- **Wheel scrolling pins the page at 60 fps.**
  - A single wheel event (Electron's `sendInputEvent`, or CDP on the page) leaves the page at 60 fps for good; mouse moves and clicks don't.
  - Setting the frame rate to another value and back restores it. It's now done 100 ms after the last wheel event.
  - During the scroll itself, frames stay near 60 (paints about 60/s with 113 wheel events/s). This holds even with the frame rate re-applied after every event, with `--disable-frame-rate-limit` (JavaScript-driven scrolling then runs at thousands of fps), and with any of these disabled: `WaitForLateScrollEvents`, `VSyncAlignedPresentationForScrolling`, `UseDisplayRefreshRateForTimer`, `HighFramerateRequestFromClient`, `ThrottleMainFrameTo60Hz`.
  - It looks like a 60 Hz clock inside Chromium's offscreen scroll path, not something Microlens controls. Unresolved.
- Mandelbulb, scrolling at 120 Hz in the user's run: 30–60 paints/s. Some of that is the page's own cost at devicePixelRatio 2 (4x the pixels of the old 1x layout).

## Checkpoint 5.1 feedback, round 3 (2026-12-03)

User: Exit VR works and the page stays visible, but nothing can be interacted with in VR, and keys don't get through.

- **Keys** now go to the page in VR too: they carry no position, so the page's layout doesn't matter. Tested with `--no-xr` on pose-cube: after entering VR with a real click, a key typed in the window reaches the page's `keydown`.
- **Mouse input in VR is still blocked.**
  - In VR the page is laid out at the render size, with the canvas covering the whole window. The browser window shows a frozen frame from before VR, so a click there doesn't line up with anything on the live page.
  - The clean fix moves the canvas to a separate offscreen output window. Then the page could keep its browsing layout and stay live in the browser window.
  - Tried: the page opens a same-site `window.open` child and moves the canvas into it. Blocked by Electron bug electron/electron#55565 (open): an offscreen `window.open` child is never sized (`innerWidth`/`innerHeight` 0) and never paints. PR #49998 only rebinds the paint callback. Building the child with `createWindow` in the open handler gives a window that isn't offscreen. Reverted.
  - Other options:
    - Show the page's own layout in some frames by hiding the canvas. This costs headset frames.
    - Size the VR window to the browsing aspect ratio and zoom to match, so the page lays out the same as in the browser. Clicks would then line up with the frozen frame, but the window still wouldn't update.
    - Patch Electron, or wait for #55565 to be fixed.

## `scripts/run.sh` (`npm run run -- --url=...`)

- Checks the WiVRn manifest and starts WiVRn.app if `wivrn-server` isn't running.
- Checks the Quest's adb state, runs `adb reverse tcp:9757`, and starts the WiVRn client on the headset.
- Checks the build, then runs Electron with the given arguments.
- Deviation from the plan: no `adb reverse` for the dev server port. Pages load in Electron on the Mac, so only WiVRn's stream crosses the cable.

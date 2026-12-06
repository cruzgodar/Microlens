# Phase 6 notes: performance

All numbers: Quest 3 on WiVRn at **120 Hz** (3096x3243 recommended per eye), headset connected but not worn
(`--debug-fake-views`), `--auto-enter`, mean over the steady seconds of a 25–40 s run. "Stale" = headset frames
that showed the same page image as the frame before. "Frame age" = headset frames between sending a pose and
showing the image rendered from it.

## Starting point (before Phase 6)

Paints already arrive at the full 120/s, yet 22–32 frames/s are stale. Each paint arrives about one period after its
pose (8 ms, give or take 2–3 ms), so it lands right around the moment the OpenXR thread picks up the newest image:
some frames find two new paints (one is skipped), the next none (stale). A repeated frame is invisible when turning
(WiVRn reprojects rotation) and a small jump when moving (it doesn't reproject translation): the "occasional small
jitters" from Checkpoint 3.4.

## 1. Frame pacing (new, default `--frame-pacing=auto`)

- New timing log line each second: pose-to-paint delay (avg, max, how many over one period) and the pacing state.
- **Waiting for the expected paint** (OpenXR thread blocks up to a few ms for it) works when the phase is
  favorable, but fights WiVRn's frame pacing otherwise: a longer frame makes WiVRn wake Microlens earlier, so the paint
  is even later relative to the pose (xrWaitFrame fell from 6 to 1.7 ms, pose to paint grew to 13 ms, 90 missed/s).
- **Restarting Chromium's frame clock** with `setFrameRate` at a chosen phase doesn't help: pose to paint never goes
  below about one period, because Chromium paints the frame after the one it renders in. Reverted.
- **What works: a fixed frame age.** The paint ring is now selected by frame id tag: each headset frame shows the
  paint whose pose was sent exactly N frames earlier (newer paints wait in the ring for the next frames).
  - Auto: start at N = 2. Switch to N = 1 (with a wait of up to `--paint-wait-ms`, default 3, capped at 0.4 periods)
    after 3 s in which every paint arrived within a period + 1.5 ms. Back to 2 when more than 2% of frames miss.
  - `--frame-pacing=1|2` fixes N; `--frame-pacing=newest` is the old behavior.
- Fixed N = 1 is unsafe: on mandelbulb it fell into the feedback loop above (60 paints/s, 92 missed/s).
- Cost: frame age 2 means 16.7 ms from pose to display at 120 Hz, against 10–12.5 ms on average before (age
  1.2–1.5), i.e. about 4–7 ms more, in exchange for no repeated frames. Every frame is still submitted with the pose
  it was rendered from.

## 2. Resolution scale

- `--resolution-scale` now goes above 1 (supersampling): the swapchains are created that much larger (up to the
  runtime's 2x maximum) and the page renders into them, submitted as the imageRect.
- **Chromium caps a WebGL drawing buffer at about 33.5 Mpx** (2^25) and scales a larger canvas, which scrambles the
  frame id tag: frames can't be matched to poses and the headset shows nothing. At 120 Hz on Quest 3 that's above
  ~1.27 (1.3 → 8050x4216 canvas, 7959x4168 drawing buffer). The page glue now logs a warning when this happens.
- Mandelbulb: 0.5 and 1.0 at 120 paints/s; 1.2 (3716x3892 per eye) at 120 paints/s; 1.25 drops to 60 paints/s (the
  page's own limit).

## 3. Chromium flags (mandelbulb, auto pacing)

| | pose to paint avg / max | frame age | stale/s | notes |
|---|---|---|---|---|
| none | 7.9 / 11.0 ms | 2.00 | 0.0 | |
| `--disable-gpu-vsync` | 12.6 / 14.6 ms | 2.00 | 0.1 | worse |
| `--enable-gpu-rasterization` | 8.7 / 10.3 ms | 2.00 | 0.0 | no change |
| `--disable-frame-rate-limit` | 7.5–7.9 / 9.0–9.4 ms | 1.00 | 0.0–0.1 | breaks 2D pages |

`--disable-frame-rate-limit` tightens paint timing enough for auto pacing to hold one frame back (pose-cube: age
1.24, one fallback to 2 in 27 s). But an animated 2D page (heavy-shader, `--no-xr`) drops from 90 to 0.3–0.5
paints/s, so applets wouldn't animate in the browser window. It's process-wide, set at launch; not a default.
Passing it on the command line still works for VR-only sessions.

## 4. Pipeline latency

- `--pipeline-latency=auto`: each second, the latency moves halfway to the mean frame age, so views are predicted for
  the time their frame is actually shown. With auto pacing at age 2 it settles at 2.00 within a few seconds.
- Default stays 0 (the user's preference at Checkpoint 3.3, when frame age was 1–2).

## Summary (120 Hz)

| | pose-cube stale/s | pose-cube age | mandelbulb stale/s | mandelbulb age |
|---|---|---|---|---|
| before (`--frame-pacing=newest`) | 23.2 | 1.22 | 22.5–32.2 | 1.39–1.52 |
| auto pacing (new default) | 0.1 | 1.97 | 0.0 | 2.00 |
| auto + `--disable-frame-rate-limit` | 1.3 | 1.24 | 0.0–0.1 | 1.00 |

## Seen during testing

- One run (08:19, default settings) stalled after Enter VR: the page painted once at the VR size and then stopped (0.1
  paints/s). Not reproduced in ~15 other runs; cause unknown.
- 08:39: the headset dropped off USB (session went to SYNCHRONIZED, `adb devices` empty). When Microlens quit, the
  WiVRn dashboard crashed the known way (`QProcess::readAllStandardOutput`, see phase3.md).

## Checkpoint 6.1 feedback (2026-12-03): "still substantial side-to-side jitter"

- The user's runs (logs/run-20261203-1126*, 1127*, mandelbulb, headset worn): the page paints only **~60/s** (47–61)
  at 120 Hz, so 60–74 frames/s repeat whatever the pacing. With `--debug-fake-views` (headset not worn, fixed pose
  looking down -Z) the same page paints 120/s, so the difference is the real view (and possibly WiVRn's encoder
  running while worn). A steady 60.0 looks like a GPU-bound page snapping to every other vsync.
- With `--pipeline-latency=auto` the latency climbed to ~4 periods (mean frame age 3–4), predicting ~33 ms ahead.
- Added `--refresh-rate=N` (XR_FB_display_refresh_rate, which WiVRn offers: 72, 80, 90, 120 Hz). The content frame rate
  follows the display period on its own. In bench runs with the headset not worn the request succeeds but the rate
  stays 120 Hz; untested while worn. Rate change events are logged.
- New log warning after 3 s of the page painting below 90% of the display rate.
- The first three runs of the session (11:25) never entered VR.

## Round 2 (2026-12-03): "neither removed the jitter; worst far from the fractal, where frames should be free"

- Still exactly 60 paints/s at `--resolution-scale=0.7`, so not the GPU. `--refresh-rate=90` did switch the headset
  (90 → 72 → 120 Hz events) but it went back to 120 on its own.
- Cause: **any forwarded input event** (mouse move or click before Enter VR), not just the wheel, leaves the
  offscreen page painting at 60 fps until the frame rate is set again. My bench runs never sent input, so they
  painted 120. Reproduced by sending 30 mouse events before auto Enter VR: 60 paints/s, 60 stale frames/s.
- Fix: the existing setFrameRate(n - 1), setFrameRate(n) reset now runs 100 ms after any input event and when the
  page's XR session starts or ends. Same repro: 120 paints/s, 0 stale.

## Round 3 (2026-12-03): "definitely smoother, but the jitter is still present"

- Log (run-20261203-114925): 120 paints/s, 0 stale, frame age 2.00 in steady seconds; stretches of age 3–4 with
  slower paints (likely near the fractal). So the delivery pipeline is clean most of the time.
- Mandelbulb's dynamic world scale (raymarchApplet.js, worldScale = distance / 1.25 m, pivoting about the head) is not an
  amplifier: 1 mm of head error rescales the scene by 1 mm / 1.25 m, which moves a surface at 1.25 m by ~1 mm.
- New log line `head prediction:` each second: the sent left-eye pose against the pose WiVRn reports for the same
  display time once it has passed (error avg/max, its frame-to-frame change, actual head movement per frame,
  orientation error). Needs the headset worn (synthetic views are skipped). WiVRn predicts ~90 ms ahead, so
  prediction noise in position, which its reprojection doesn't correct, is the main remaining suspect.

## Round 4 (2026-12-03): "all three jitter equally" (test scene, pose-cube, mandelbulb)

- The native test scene jitters too, so the cause is downstream of Microlens. **WiVRn's server log**
  (~/Library/Logs/WiVRn/wivrn-server.log) shows it: VideoToolbox HEVC 10-bit, 2 streams of 2176x2304, encode p50 ~12 ms
  per frame even for pose-cube (1.3 Mbit/s), so it encodes only **74–77 frames/s** of the 120 Microlens submits.
  Its headset stats agree: "repeated 458, skipped 23" per 10 s (~46 repeated frames/s). The headset reprojects
  repeats for rotation only, so moving side to side jitters in every app.
- Head prediction (new log line) while moving ~6 mm/frame: position error avg 5–7 mm (mostly lag), changing by avg
  ~0.6 mm, max ~2.4 mm frame to frame; small next to a repeated frame's 6 mm.
- `--refresh-rate` is reset by the headset when it reconnects (e.g. put on: WiVRn logged "Session paused" then
  "Headset connected" and the rate went 90 → 72 → 120). Now Microlens checks once a second and asks again while the
  rate differs. At 72 Hz the frame budget (13.9 ms) covers the ~12 ms encode.
- WiVRn also logs "request refresh rate: 0Hz" every 10 s while no app is running; not from Microlens.

## Round 5 (2026-12-03): `--refresh-rate=72` "makes the jitter worse"

- Run run-20261203-120022: the headset did switch to 72 Hz (after bouncing to 120 when put on), but WiVRn still
  encoded only **63 fps** (stream 0 encode p50 12.4 ms; stream 1 p95 18 ms at ~99 Mbit/s) and repeated 132 frames
  per 10 s, skipped 44, showed 27 late. Microlens's page also painted only ~60/s at 72 Hz (11–14 stale frames/s,
  pose to paint ~14 ms, about one period). Fewer repeats than at 120 Hz, but each is a longer, bigger jump (~9 mm
  at 72 Hz vs ~6 mm at 120), on top of the lower frame rate.
- **The encoder slowdown began with the user's WiVRn settings change on 2026-12-02 ~19:45** (phase4.md "120 Hz":
  120 Hz, bitrate raised, foveation at its 30% minimum). WiVRn picks the stream size when the headset connects:
  - before (09:20, 19:27, 19:36): 1280x1344 per eye, 24.7 Mbit/s, at 90 Hz: encode p50 2.8 ms, 90.0 fps encoded,
    "repeated 0" (0–1 per 10 s);
  - since 19:50: 2176x2304 per eye, 98.8 Mbit/s: encode p50 6–12 ms, p95 14–18 ms, 63–77 fps encoded, ~46
    repeated frames/s at 120 Hz.
- So the fix is on WiVRn's side: a smaller stream (more foveation) and a lower bitrate, at 90 or 120 Hz. No WiVRn
  config.json exists (~/.config/wivrn); the settings are the dashboard's and the headset app's.

## Round 6 (2026-12-03): WiVRn render resolution 150% → 100%: no jitter, but pixelated

- At 100% WiVRn recommends 2064x2162 per eye (about the panel's pixel count) and streams 1472x1536 per eye; encode
  p50 3.3 ms instead of 12. Pixelated because the lens warp stretches the center over more panel pixels than it
  renders, the image is resampled several times on the way, and the raymarched page has no antialiasing.
- Microlens `--resolution-scale=1.5` with WiVRn at 100%: "perfectly sharp with no jitter". WiVRn sizes its stream
  when the headset connects, so supersampling in the page doesn't raise its encode cost. **Now the default.**
- The swapchain scale is now capped so the page's side-by-side canvas stays under Chromium's 2^25 px WebGL limit
  (at WiVRn's 150%, 3096x3243 per eye, 1.5 becomes 1.29), logged when lowered; the page gets the capped value.

## Round 6: page stuck at 60 paints/s in VR

- run-20261203-134259 (120 Hz) and the 72 Hz runs: exactly 60 paints/s for the whole session, half the frames
  repeated at 120 Hz. In each, mouse input arrived in the second after Enter VR (31–99 events/s), then stopped; the
  restore 100 ms after the last input didn't help. In the good runs input came only before Enter VR.
- Not reproduced in bench runs (72 Hz, headset not worn, window inactive): mouse moves after Enter VR, fast moves
  from the moment the session starts, a focused click, a mouseDown without mouseUp. All recover to 72.
- Fix: in VR, a page painting 60 ± 2.5/s at a frame rate over 66 with no input that second gets its frame rate set
  again (every 3 s, up to 5 times per session), logged. The reset now sets the second value 20 ms after the first.
  Tested by disabling the after-input restore: stuck at 59/s, reset after 2 s, then 72/s.
- The paint log line now lists input by type (mouseMove, mouseDown, keyDown, ...) to pin down the trigger.

## Round 6 check (run-20261203-140040, 120 Hz, scale 1.5, WiVRn 100%): "doing 120, no jitter"

- 120 paints/s most of the time; WiVRn encoded 120.0 fps with 0–3 repeated frames per 10 s.
- One stretch (14:01:02–14:01:36, no input) dropped to 60–90 paints/s with pose to paint 20–28 ms and paint gaps up
  to 40 ms: the mandelbulb GPU-bound up close at 3096x3243 per eye, not the input cap (steady 60, ~11 ms, gaps ~20
  ms). WiVRn repeated 34 frames in that 10 s. The stuck-at-60 reset fired twice there to no effect; it now also
  requires paint gaps under 25 ms.
- Input arrived only before Enter VR this time (mouseMove, mouseDown, mouseUp, mouseEnter), so the stuck case
  didn't come up.

## Prototype: a separate headset window, so the page stays interactive in VR (2026-12-03)

Idea: the page opens a same-origin `about:blank` popup (same renderer process, so scriptable), made offscreen with a
shared texture at the headset size. Each XR frame is copied from the page's WebGL canvas into a canvas in the popup,
and the addon takes the popup's paints, leaving the page window at the browsing size.

Standalone test (Electron 45.5, 6192x3243 WebGL2 canvas, `preserveDrawingBuffer: false`):
- **The copy works and is cheap:** `drawImage(glCanvas)` into the popup's 2D canvas right after drawing, 0.07 ms per
  frame at 120 frames/s.
- **But the popup never paints.** Electron decides offscreen rendering when it creates a WebContents, and a
  `window.open` child's WebContents is created by Chromium before Electron sees it:
  - `overrideBrowserWindowOptions` with `webPreferences.offscreen`: `isOffscreen()` is true but the popup's
    viewport stays 0x0 and no paint events arrive (shared texture or bitmap, `show` true or false, after
    `startPainting`, `invalidate`, `setContentSize`).
  - Inheriting the opener's preferences, or `createWindow` with our own `BrowserWindow` around the given
    `webContents`: not offscreen at all (viewport 6192x3243, no paint events).
- Other routes out of the renderer don't fit either: `sharedTexture` only imports native textures as read-only
  VideoFrames; reading pixels back is ~80 MB per frame (~10 GB/s at 120 Hz) before the copy to the main process;
  windows created by main are separate processes that can't share a canvas; one window paints one viewport, so the
  page's layout can't sit beside the headset image without the page laying out at the combined size.
- So this needs Electron to create window.open children with an offscreen view (a patched Electron build).

## Phase 6 signed off (2026-12-03)

Defaults at sign-off: frame pacing auto, pipeline latency 0, resolution scale 1.5 (with WiVRn's render resolution
at 100%), refresh rate left to the headset.

# Microlens.app (2026-12-03)

- `scripts/package.sh` (`npm run package`) builds `out/Microlens-darwin-arm64/Microlens.app` with
  @electron/packager 20.3.0: arm64, bundle id `local.microlens`, ad-hoc signed (this Mac only; no Developer ID or
  notarization, which Plan.md leaves out). Default Electron icon.
- Contents: dist bundles, app/shell.html, test-pages, and the addon with its OpenXR loader, unpacked beside the
  asar (the addon now finds the loader by `@loader_path`; the build copies it next to the addon). No node_modules:
  esbuild bundles every dependency. 254 MB, almost all Electron.
- What run.sh did before Microlens starts (WiVRn running, adb reverse, start the headset's WiVRn client) is now in
  the app (app/headset.ts), so the double-clicked app does it too; adb is also looked for in /opt/homebrew/bin,
  /usr/local/bin and the Android SDK, since Finder gives apps a minimal PATH. None of it is fatal (WiVRn can use
  Wi-Fi). run.sh now only checks the build and starts Electron.
- The packaged app logs to ~/Library/Logs/microlens/; runs from the source tree still log to logs/.
- Tested by launching the app's binary with a Finder-like environment (`env -i`, minimal PATH): adb found, addon
  loaded, pose-cube entered VR at 120 paints/s, clean quit.

# Left eye mirror (2026-12-04)

- While the page is in VR, the browser window's page area shows the left eye: each VR-sized paint's left half
  (without the bottom row, which holds the frame id tag) is copied on the GPU into the page view's own surfaces and
  fitted, centered on black. Up to 60 fps, skipping a paint while the previous copy is still on the GPU. Mouse
  input still doesn't go to the page in VR. Before, the area kept the last frame from before Enter VR.
- Tested without the headset (not connected that day): a standalone script fed the page view a 6192x3243
  side-by-side paint; the layer showed a 3096x3242 surface holding only the left half, at 477x500 centered in an
  800x500 area; browse mode unchanged. Not yet checked in a real VR session (paint rate cost of the extra copy).

# One-eye glitch: paints copied into Microlens's own surfaces (2026-12-04)

- Report: very rarely, a single jarring frame in one eye (once in a session, on the menger sponge). Nothing showed
  in that run's log.
- Likely cause: Microlens kept Chromium's IOSurfaces after releasing their textures, but Chromium may draw a later
  frame into a released surface. If that happened between the left and right eye copies (or while a stale surface
  was being reused for a slow frame), one eye would get a different frame.
- Fix: each paint is blitted on the GPU into one of up to 8 owned surfaces, and Electron's texture is held until the
  copy completes (`submitSurface` returns an id; `onSurfaceCopied` gives it back through a thread-safe function, and
  the texture is released then). The ring, the headset and the browser window's page view all use the copy.
- Cost: wrapping an IOSurface in a Metal texture is ~1.1 ms at 6192x3243, so the textures are cached (Chromium
  paints into a few surfaces in turn; a Metal texture retains its IOSurface but leaves the use count alone, checked
  with a small test). JS-thread cost 0.15 ms per paint (was 0.01 ms with no copy; a blocking copy was 3.3 ms); the
  copy completes ~1 ms after the paint; 120 paints/s with at most 3 textures held.
- The per-second log now has a `paint copies` line, with a warning if a paint ever had to use Electron's surface
  directly (no free copy).

# Headset session only while the page is in VR; the cube scene is gone (2026-12-04)

- The OpenXR instance lives as long as the app; a session is created when the page enters VR and destroyed when it
  leaves (one per page VR session). Without one the headset stays in WiVRn's lobby (with its passthrough).
- The eye size comes from the view configuration at startup, so the page loads at once; the refresh rate starts at
  --refresh-rate or 90 Hz and is corrected by a "refresh" event once a session reports its display period.
- A session the runtime ends (quit from the headset, session loss) no longer quits Microlens: the page is asked to
  exit VR. Only losing the instance quits.
- Until the page's first tagged frame (or 2 s for a page that can't be tagged), no layer is submitted, so the 2D
  page at its browsing size never reaches the headset.
- test_scene.mm/.h, the depth textures and the floor tracking (used only by the cube) are removed. The shell shows
  "headset standby" between sessions.
- Tested (headset connected but not worn, so with --debug-fake-views for the page to render): startup without a
  session; Enter VR created one (first page frame 90 ms later, 120 fps, frames matched to their poses); exit
  destroyed it; Enter VR again created a new one; quit ended it and destroyed the instance cleanly.
- First real use: Enter VR did nothing. When the headset woke, WiVRn's control connection dropped and its server
  exited ("No OpenXR client connected, exiting") although Microlens's instance was connected: WiVRn only counts
  apps with a session. The server restarted and the headset reconnected to it, but Microlens's instance still
  pointed at the old server, so every xrCreateSession failed with XR_ERROR_RUNTIME_FAILURE (and the dashboard
  crashed three times along the way, the known crash from notes/phase3.md).
- So the instance is now per VR session too: one at startup only for the eye size, then each Enter VR connects
  (instance, system, session; ~35 ms), retrying every 0.5 s for up to 20 s while WiVRn's server restarts or the
  headset reconnects, and Exit VR disconnects. If the server isn't running at Enter VR (the dashboard crashed),
  the app starts WiVRn again. Losing the instance mid-session also only takes the page out of VR now.
- The old "start Microlens before putting the headset on" workaround no longer applies: between VR sessions
  WiVRn's server will exit on headset wakes regardless, and Microlens reconnects to the new one.
- Not yet checked: the lobby's passthrough between sessions; the retry path against a real server restart.

# Bad poses under GPU load; mirror crop (2026-12-04)

- Report: in a long menger sponge session, near the fractal (GPU very stressed), turning the head gave many frames
  at a pose wildly different from the head's; also several brief flickers in one eye (or both).
- Log: the page painted ~15/s, and with 2 frames in flight its paints arrived ~125 ms (18-25 frames at 120 Hz)
  after their poses. Only the last 16 sent poses were kept, so every older paint (713 of them, in 24 seconds) was
  submitted with the current pose instead of its own: the image swung with the head.
- Fix: 512 poses are kept (~4 s at 120 Hz), and a tagged paint whose pose is gone anyway is no longer shown with
  another pose.
- Reproduced with `pose-cube.html?load=5000` (new: a full-screen background shader looping N times per pixel) and
  --debug-fake-views: 12.7 paints/s, frame age mean 23 max 31 frames, none too old after the fix.
- Latency under load: pose to paint 160 ms at 2 frames in flight; --max-frames-in-flight=1 halves it (81 ms) but
  paints 15% fewer frames (10.8/s). Default left at 2.
- Flickers: nothing in Microlens's log (no black frames, no copy fallbacks; a few dropped frames under load). WiVRn's
  log for the heavy stretches shows the headset decoding slowly (p95 up to 37 ms, bitrate up to 145 Mbit/s) and
  repeating or skipping hundreds of frames per 10 s (once 1085 repeated, 921 skipped). Each eye is its own video
  stream, so a frame skipped in one stream and not the other would show in one eye only. The mis-posed frames
  above may also have looked like flickers.
- The left eye mirror now fills the window (center crop) instead of fitting.

## Safari-style toolbar, and starting without the headset

- **No headset at startup.** WiVRn refuses `xrCreateInstance` with `XR_ERROR_RUNTIME_UNAVAILABLE` while the headset isn't connected, and Microlens used to quit on that. Now the OpenXR thread keeps running: it emits `headset` (`connected` / `unavailable`), and while unavailable it looks for the headset every 2 s, quietly. A failed attempt costs little and WiVRn doesn't log it; a successful one shows in WiVRn's log as a client, so it isn't repeated once connected. The page opens at the last eye size seen (saved in `microlens-state.json`). Entering VR, or clicking the status capsule, while the headset is unavailable runs `prepareHeadset()` again, which starts WiVRn's server and, over USB, the headset's client. The window now opens before WiVRn is started. `MICROLENS_DEBUG_HEADSET_AFTER=N` fakes a headset that connects N s after launch.
- **The toolbar vanished in VR.** The page layer never clipped. Since macOS 14, `NSView.clipsToBounds` defaults to off, and it resets the hosted layer's `masksToBounds`. Once the VR mirror filled the area (center-cropped), it spilled over the toolbar. Fixed with `clipsToBounds = YES`.
- **Toolbar.** `titleBarStyle: "hidden"` puts the traffic lights in the 52 pt toolbar; the shell's web view is transparent over the window's background. Native `NSGlassEffectView`s (macOS 26) sit behind each capsule, with frames sent from the shell (`setGlass`). Layer order, bottom to top: window background, page layer, glass, then `ViewsCompositorSuperview` (where Chromium actually draws) and `WebContentsViewCocoa` (which takes the events). Both native layers must go under the compositor view, not just under the web contents view. With the page layer under the web view, HTML popups such as the URL suggestions draw over the page.
- **URL field.** Suggestions are a custom list drawn over the page; the `<datalist>` and its arrow are gone. The first match is selected, and Enter goes to it. After a deletion nothing is selected, so Enter goes to what's typed. ↑/↓ move the selection. URLs that fail to load are dropped from the recent list. Unfocused, the field shows only the site, centered.
- **Seeing the window.** `MICROLENS_CAPTURE=path.png` writes the window as on screen every 2 s (an app may capture its own window without the Screen Recording permission, via `CGWindowListCreateImage` found with dlsym). It also writes the toolbar's web content as `path-web.png`. The window capture lacks Chromium's content, which is drawn out of process (`CALayerHost`), so composite the two images to see the whole window.

# Matching Safari's toolbar; shortcuts, inline completion, swipes (2026-12-04)

- **Measured against a Safari screenshot** (same window size and scale). Safari's toolbar is opaque `#181818` in dark mode, not a material. The glass over it then matches Safari's exactly (capsule fill 43 on 24, the same rims), so `vibrancy` is gone and the window's `backgroundColor` follows the theme (`#f7f7f7` in light mode is a guess). Back/forward: a 73 × 36 pt capsule, two 36 pt buttons, a 1 × 20 pt hairline at 25% white, white chevrons 14 pt tall with a 1.6 stroke, and 28 pt hover circles. The URL capsule is 36 pt glass holding a 30 pt glass field inset 3 pt, up to 460 pt wide. Glass on glass comes out lighter than Safari's field, so the field is shaded 14% black.
- **⌘R, ⌘L, ⌘W, ⌘Q were swallowed** while the page area had focus. Chromium sends key equivalents to the renderer first and passes them to the menu only if unhandled, and the page area's keydown handler called `preventDefault` on everything. Menu shortcuts (⌘ with a menu key, or ⌘⌥) are now left alone; other ⌘ keys still go to the page. CDP-dispatched keys never reach the menu (no `NSEvent`), so this can only be tested by hand.
- **URL field.** A click into the field selects all of it. Focusing slides the site from the center to where it sits in the full URL (a `text-indent` transition, measured with a canvas), and back on blur. The blue ring is an `outline` that closes in from 6 px outside. The selected suggestion's completion shows after the caret, selected, when it starts with what's typed.
- **Two-finger swipes** (`native/src/swipe.mm`). A local scroll-event monitor watches trackpad gestures over the page layer. If one starts out clearly horizontal toward an edge the page is scrolled to, and there's history that way, it hands the gesture to `-[NSEvent trackSwipeEventWithOptions:…]` (as WebKit does), which supplies the thresholds, momentum and spring. Navigation happens when the fingers lift past the threshold (`NSEventPhaseEnded`). The page's preload reports whether the scrollers under the mouse, and the document, are at their left and right edges (`microlens:pinned`). The shell shows an arrow that follows the gesture. Synthetic scroll events posted from a script never reach the window, so swipes are untested here.

# Test harness (2026-12-04)

`scripts/test/microlens.sh start|run|stop` drives a dev instance without any macOS permissions (see the script's header for examples). `start` runs Microlens with `MICROLENS_TEST=1` (which installs `globalThis.microlensTest`, from `app/test-hook.ts`), Node's inspector on 127.0.0.1:9229, and the DevTools protocol on 127.0.0.1:9333. The window opens without taking focus. `run '<js>' …` evaluates each snippet in the main process with `t` = the test API.

- **Input is native.** Posting system events (`CGEventPost`) needs the Accessibility permission and is silently dropped without it. An app may hand events to itself, though. `testSendEvent` (`native/src/test_input.mm`) makes `NSEvent`s and dispatches them as AppKit does: key equivalents go to the window, then the menu, then a plain key down; mouse events go to the window; scrolls go through `NSApp` so local monitors see them, and are queued with `postEvent:` when gesture tracking needs them. So ⌘ shortcuts reach the menu and swipes reach `trackSwipeEvent`, unlike CDP's `Input.dispatch*`, which skips AppKit.
- **Scroll events need a window.** `+[NSEvent eventWithCGEvent:]` gives a scroll no window unless the CGEvent's window field (51) is set. Its `locationInWindow` then comes from a separate window location, set with the private `CGEventSetWindowLocation` (looked up with dlsym). NSEvent's scroll deltas are the reverse of DOM wheel deltas; `t.scroll` takes DOM-style deltas.
- **Swipes are measured in AppKit's own units**, not scroll pixels: 1200 px of synthetic scroll reached 0.06 of a swipe, 6000 px 0.30, which committed. `t.swipe` uses 8000. A swipe also needs main-thread time between its events: a snapshot taken mid-gesture stalls it, and it's cancelled.
- **`t.snapshot()`** composites the window capture (native layers, without the shadow) with `capturePage` of the toolbar. The web view is opaque in the window's background color, so pixels matching that color show the native layers. `capturePage` returns one representation, labeled 1x but at full pixel size.
- `t.focus()` activates the app and takes focus from the user, so it's only for bugs that need a key window, and only with their OK. `MICROLENS_TEST_DEBUG=1` logs each injected event (with its window and location) to `out/test/console.txt`.

# Page and glass hidden; favicon, ⌘←/⌘→ (2026-12-04)

- **Nothing showed but a flat toolbar.** Swapping `vibrancy` for a `backgroundColor` made Electron draw the shell's web view opaque, hiding the native page layer and the glass under it. Electron draws the web view transparent only with vibrancy, so vibrancy is back, and the addon covers it with a solid view in Safari's toolbar color (`setBackdrop`), under the page and the glass. `t.snapshot` had hidden this: it treated pixels in the window's color as see-through. It now composites by the web capture's alpha, as the window server does.
- **Favicon.** `page-favicon-updated` gives the icon's URL. The shell shows it before the centered site (the field's left padding grows by its width plus a gap, so the pair stays centered), and hides it while focused or when it fails to load. The shell's CSP allows remote images.
- **Focus slide.** The text now starts the slide where its left edge was. The focused text drops `https://` (and a bare host's slash) as Chrome does, so the site doesn't jump; Enter on that unchanged text goes to the exact URL. Typed bare domains now resolve to https (localhost and IP addresses stay http).
- **⌘← / ⌘→** go back and forward, as ⌘[ / ⌘] do (through the menu). On the page, main first asks whether a text field has focus; if so, it moves the caret to the start or end of the line itself, since the hidden page ignores a synthetic ⌘←.
- **Packaging** skipped `*.png` only in some folders, so screenshots in the project root went into the app (12 MB). `MICROLENS_PACKAGE_OUT=dir` packages elsewhere while the app in `out/` is running.
- `scripts/test/screencast.mjs` records the toolbar's frames (Chromium's screencast) for animations, which snapshots are too slow to catch.

# Interactive glass, headset status, VR only with the headset ready (2026-12-05)

- **Interactive glass.** `NSGlassEffectView.effectIsInteractive` (macOS 27) glows when pressed and stretches when dragged, but a gesture recognizer inside the glass drives it, and the glass never gets mouse events: it sits under the shell's web view. Calling that recognizer's `mouseDown:` etc. does nothing. The glass also has a private `_flexInteractionDirectGestureState` (pressed, location in the glass, drag translation), and setting it drives the same effect. A local mouse monitor (`glassMouse` in `page_view.mm`) sets it for the interactive capsule the mouse went down in: back/forward, Connect Headset, Exit VR. The harness calls `glassMouse` itself, since monitors don't see events sent to the window. The HTML content (icons, labels) doesn't move with the stretch.
- **Headset status from WiVRn itself.** WiVRn.app runs its own D-Bus bus (`$TMPDIR/wivrn/dbus-<pid>`, for its dashboard). Its server exposes `io.github.wivrn.Server.HeadsetConnected`. `app/wivrn-status.ts` is a minimal D-Bus client (EXTERNAL auth, Hello, Properties.Get) that main asks each second. Unlike the OpenXR probe, asking doesn't make Microlens a WiVRn client, so it can keep asking while connected and notices disconnects. When WiVRn isn't running (no bus, no server on it, or a dead socket), the answer is "not connected". While not connected, `adb devices` (every 2 s) tells whether a Quest is plugged in. The toolbar shows "Headset Ready" (green, plain text), "Connect Headset" (orange, glass button: starts WiVRn and the headset's client, then waits 8 s for the headset; if it doesn't come, a popover says to put the headset on first), or "No Headset Present" (red, plain text). The OpenXR probe stays only to get the eye size; main pokes it when WiVRn reports the headset.
- **VR only with the headset ready.** The page's `requestSession` wrapper asks main (sync `microlens:can-enter-vr`) before an immersive session. If the headset isn't ready, it rejects with `NotAllowedError`, and the toolbar's popover says to attach (no headset) or connect it first. `--no-xr` still allows VR.
- **Layout.** The status and Exit VR capsules sit 8 px from the window's top and right. Exit VR's glass is tinted system red.
- **Favicon after reload.** Chromium doesn't report an unchanged icon again, so the icon is now kept across navigations within a site. With none reported by the time the page loads, main looks for `link[rel~=icon]`, then `/favicon.ico`.
- Harness: `t.fakeHeadset("ready" | "present" | "absent" | null)` overrides what WiVRn and adb say, for testing the status and the VR gate without the headset.

# Native glass buttons, worn detection, the VR gate, rubber-banding (2026-12-05)

- **Glass buttons are native now.** `_flexInteractionDirectGestureState` can't stretch the glass in a direction: only its pop size changes. So the interactive capsules (back/forward, Connect Headset, Exit VR) are real `NSGlassEffectView`s in a layer (`TPButtonLayer`) *above* the shell's web view. AppKit's own recognizer then gets the mouse, and the stretch, glow and direction are AppKit's. Each glass's content view (`TPGlassContent`) shows the shell's HTML for that capsule, drawn to a canvas (`drawCapsule` in `shell-ui.ts`: backgrounds, hover circles, inline SVGs, text) and sent as a PNG. The flex effect scales the content holder, so the icons stretch with the glass. The content view reports enter/move/exit/down/drag/up to the shell (`glassEvents`), which sets hover and pressed classes, redraws, and clicks on an up over the same button. Hover lightens Connect Headset and Exit VR with the private `set_interactionState:`. Tooltips come from `addToolTipRect`. The HTML capsules stay in place at `opacity: 0`: `visibility: hidden` drops them from Electron's no-drag regions, and the frame view then takes the clicks for window dragging.
- **Headset worn.** Over adb, `dumpsys vrpowermanager` gives `State: HEADSET_MOUNTED` when worn (`HEADSET_UNMOUNTED` or `STANDBY` when not). If the headset is plugged in but not worn, the status reads "Headset Not Worn" (orange, no button). A failed Connect Headset shows a modal sheet: "Cannot connect to headset. Make sure it is plugged in and worn, then try again."
- **The page never sees a failed VR attempt.** Before, a failed `requestSession` resized the hidden content window to the eye size, the site's alert showed on that window (making it visible, huge, and blank: "No content under offscreen node"). Now `requestSession` first awaits main's `prepareVr()` (`microlens:prepare-vr`). This connects the headset if needed, then starts the headset session and waits until it's running. Only then does the page's request go through. If any of that fails, the page's promise stays pending, and Microlens shows the reason (a popover, or the sheet above). A session started this way stops after 5 s if the page never starts its own.
- **Page dialogs.** `alert`/`confirm`/`prompt` showed on the hidden content window. They're now overridden in the page's main world to a sync IPC. Main answers with a sheet on the browser window ("<host> says"), and sets `returnValue` once it's dismissed, so main isn't blocked while it waits.
- **Toolbar.** The URL bar is a single 36 pt capsule (the field, without the outer capsule). The unfocused field shows the arrow cursor. The light-mode toolbar is pure white. A page's `theme-color` (`did-change-theme-color`) colors the toolbar, with the glass in dark or light appearance by its luminance (dark under 0.6).
- **Swipe arrow.** Gray at 50% opacity, solid once past AppKit's commit point (0.3). On lift it fades out if the navigation happens, or slides back if it doesn't. Both are 0.16–0.18 s ease-out.
- **Rubber-banding** (`native/src/rubberband.mm`), after WebKit's `ScrollingEffectsController`, with AppKit's elastic functions (`_NSElasticDeltaForReboundDelta`, `_NSElasticDeltaForTimeDelta`, looked up with dlsym; the fallbacks are fitted to them). The page's preload reports all four edges every frame, plus the page's background color, which fills the gap. Scrolling past an edge accumulates force and moves the page layer by the elastic delta (the root layer's `sublayerTransform`; the layer is geometry-flipped). Lifting starts the spring. A fling that reaches an edge starts it with the fling's speed, and the rest of the momentum is ignored. Fingers down catch the spring where it is. Trackpads only, one axis at a time; sideways only where the page scrolls sideways and no swipe would navigate.
- Harness: injected drags and moves carry deltas (built as CGEvents), since AppKit's glass reads them. Injected moves call the glass content's enter/move/exit directly (tracking areas come from the window server). Keys go to an attached sheet. `t.fakeHeadset` takes `"notWorn"`. `t.snapshot` doesn't work in the packaged app (it writes inside the asar).

# Rubber-band tuning, page wheel handlers, URL field, alerts (2026-12-05)

- **Rubber-banding** stretches 1.5× AppKit's curve, which is linear (1 point per 20 scrolled). Past the edge shows the page's theme color if it has one, else its background. A spring whose display link stopped firing (the window hidden meanwhile) is dropped on the next scroll, so it can't keep swallowing scrolls.
- **Page wheel handlers come first.** The rubber band took scrolls at the document's edges before the page saw them, so a canvas that zooms on the wheel (Wilson's, as in the vector field applet) never got them. The page's main world now wraps `addEventListener`/`removeEventListener` to track wheel listeners that may cancel the scroll. As in Chromium, listeners on the window, document and body are passive unless they say `passive: false`, and listeners elsewhere aren't unless they say `passive: true`. On each mouse move it reports whether anything under the mouse has one (`wheelHandled` in the pinned message). Main then turns off swipes and rubber-banding there. Main logs each change.
- **URL field.** The focus ring fades in and out in place. Unfocused, `#url-display` draws the site and its icon, centered, over the field's text, which is hidden. The display holds the whole URL as three spans: scheme, site, path. Focusing slides the icon and display to the left as the scheme and path fade in, then hands over to the field's text. The two are pixel-identical in that position, so there's no jump. Blurring does the reverse. Focused, the field shows the full URL, scheme included, with the icon before it.
- **Alerts instead of popovers.** The popover is gone. A blocked Enter VR shows a warning sheet ("No headset is attached." or "The headset isn't being worn.", or "Cannot connect to headset." if connecting fails). Once it's dismissed, the page's `requestSession` rejects with `NotAllowedError`. Nothing about the page has changed by then, so there's no resizing and no hidden window.
- **Swipe arrow.** Black with a white arrow. On a committed swipe it grows to 125% as it fades.
- Harness: the window counts as hidden, so `element.focus()` fires no focus event, CSS transitions jump straight to their end, and harness mouse moves don't reach the page. Dispatch `focus`/`mousemove` events in the page instead. The `{ page: [x, y] }` target didn't land where expected; window points (`{ x, y }`) do.

# Wheel latching, overscroll color, bounce, narrow toolbar (2026-12-05)

- **Wheel latching.** Forwarded wheel events carry no gesture phases, so Chromium can't latch them, and a canvas under the mouse took over a scroll in progress. The page's main world now latches each sequence itself. A sequence is wheel events less than 150 ms apart, and the page counts as moving if anything scrolled in the last 150 ms. Wheel listeners below the body are wrapped at registration, and they run only for a sequence that started over them while the page was still. Listeners on the window, document, root and body always run, since pages that scroll themselves use those. What main hears (`wheelHandled`) follows the latch: a scroll already going on keeps rubber-banding and swiping, and a canvas the mouse passes over doesn't turn them off. `onwheel` properties aren't wrapped.
- **Overscroll color.** Each paint reset the page layer's background to white, so the color set for rubber-banding never showed. Now the color is kept and each paint reuses it.
- **Bounce.** A fling into an edge starts the spring at 70% of its speed. The stretch while dragging is unchanged (1.5× AppKit's).
- **URL field.** On blur, the scheme and path vanish at once, then the site slides back. They still fade in on focus.
- **Narrow toolbar.** When the toolbar overflows (the URL field is already down to 200 pt), the headset status breaks onto two lines at the space nearest the middle. The glass rasterizer draws a broken text node line by line (one client rect per line). The window's minimum width is now 500, the toolbar's narrowest with the status on two lines.
- Harness: with the display asleep or locked, `CGWindowListCreateImage` returns nothing (`t.snapshot` fails), and CSS transitions in the hidden window stay at time 0. To see what a glass button draws, wrap the addon's `setGlass` from a snippet and save the PNG it's sent.

# Spring-back, scrolling out of a stretch, rubber-band scroll bars, inactive URL field (2026-12-05)

- **Spring-back.** Letting go after dragging past an edge runs AppKit's spring at 70% speed. A fling's bounce runs at full speed, at the fling's own speed (the 0.7 bounce from before is undone).
- **Scrolling out of a stretch** gives way one to one, as Safari does, instead of through the force curve. Unwinding a 60 pt stretch used to take about 800 pt of scrolling, so a new scroll during the spring seemed not to work. Now it unwinds at once and the page scrolls on.
- **Scroll bars while rubber-banding.** The page's overlay scroll bar is part of its picture, so it moved with the stretch. While the page is stretched, main hides it with user-origin CSS (`html { scrollbar-width: none !important }`, inserted with `insertCSS` and removed afterwards; not in the page's DOM, and it beats the page's own `!important`). The addon draws a native bar in its place, in a click-through view over the page view (`g_scrollers`), so the stretch doesn't move it. It matches Chromium's thumb as measured from a capture: 3.5 pt thick, 1.25 pt from the edge, on a track inset 1 pt at each end, white at 50% on dark pages and black at 50% otherwise. It shrinks by the stretch, pinned to that end, and fades out over 0.25 s as the stretch ends. The page reports its scroll metrics in the pinned message. Pages with classic (always shown) scroll bars keep theirs, since hiding them would change the layout. The rubber band reports stretch starts and ends through `rubberbandEvents`.
- **URL field.** The selection shows as soon as the field is focused, not after the slide. Typing during a slide skips to its end. If the window goes inactive while the field is focused (`document.hasFocus()` false in the blur), the field stays open and turns gray (ring and selection), and coming back leaves it as it was, typing included.
- **Headset status.** As plain text it's part of the toolbar's drag region; only the Connect Headset button isn't.

# Native scroll bars, URL search, history steps, flicks at the edge (2026-12-05)

- **Scroll bars are native everywhere.** The page's root scroll bar is always hidden (the preload inserts `html { scrollbar-width: none !important }` as user CSS), and the addon draws AppKit's overlay bar in `g_scrollers`: a 7 pt knob 3 pt from the edge, on a track inset 2 pt; hovering the 16 pt strip widens it to 11 pt on a track. The 3.5 pt measured before was Chromium's bar at the page's zoom, half the real width. It shows while scrolling (fading 1 s after), stretching or hovered. Main handles the mouse over it (`app/scroller.ts`) before the page sees it: hover, dragging the knob (`scrollTo` in the page), and clicking the track pages by 7/8 of a view. Pages that scroll an inner element keep that element's own bars.
- **URL field as a search field.** Placeholder "Search or enter URL". `fieldTarget` (`app/url.ts`) decides: a scheme stays as is, localhost and IP addresses get http, host.tld gets https, anything else is a DuckDuckGo search. While focused, the icon shows what Enter will do: a magnifying glass for a search, else the target site's remembered favicon (favicons are saved per origin) or a globe. Autofill only completes a suggestion that starts with what was typed.
- **Icons.** The reload button is SF Symbols' `arrow.clockwise`, as in Safari, shown only while the field is hovered. Symbols are drawn natively (`symbolImage`) to PNGs used as CSS masks, so they take the toolbar's color. The field highlights on hover like the glass buttons (plain glass made interactive, with `highlight` in its glass rect).
- **Focus animation.** The selection fades in with the slide, drawn on the sliding display's spans (the field's own selection is transparent until the handoff), so it moves with the text instead of snapping in at the left.
- **Back and forward** step through `navigationHistory.goToIndex` by one, so entries made by `pushState` without a user gesture aren't skipped (Chromium's `goBack` skips them). I couldn't reproduce popstate being missed: a pushState then Back fired popstate without a reload.
- **Flicks at the edge.** A flick lifted while stretched used to spring back from rest, so it looked cut short. Now the gesture's speed (smoothed over its last events) is kept, and if momentum begins within 100 ms heading into the stretch, the spring restarts with that speed, carrying on a little before coming back, as Safari does.
- Harness: `caffeinate -u -t N` wakes the display long enough for `t.snapshot`. Mouse events for the page area can be dispatched on the shell's `#page` element, which forwards them to main.

# Renamed to Microlens (2026-12-05)

- The project, app, bundle (`com.cruzgodar.microlens`), addon (`microlens_xr`), IPC channels, environment variables (`MICROLENS_*`) and harness (`scripts/test/microlens.sh`) are now Microlens. Older notes were updated to the new name.
- **Icon.** `resources/Microlens.icon` (Icon Composer). The packager compiles it with actool into `Assets.car` (`CFBundleIconName`, macOS 26's layered icon); `scripts/package.sh` also compiles an `.icns` from it for `CFBundleIconFile`. Needs Xcode 26 or later.
- **Profile.** userData moved from `~/Library/Application Support/tidepool` to `…/microlens`. On the first run, `app/migrate.ts` copies the old profile (cookies, storage, saved state, without caches) and renames `tidepool-state.json`.

# 1.0 release setup (2026-12-06)

- Version 1.0.0, MIT license (`LICENSE`), `README.md` (how it works, WiVRn setup). `LSMinimumSystemVersion` is 26.0 (`resources/Info.plist`, merged in by the packager), since the toolbar's glass needs macOS 26.
- **Signing.** `scripts/package.sh` hands the app to `scripts/sign.mjs`, which signs inside out with `@electron/osx-sign`, the hardened runtime and `resources/entitlements.plist`: V8's JIT (`allow-jit`, `allow-unsigned-executable-memory`), and `disable-library-validation`, because the OpenXR loader loads WiVRn's runtime library, which isn't signed by us. It uses the keychain's Developer ID Application identity (or `MICROLENS_SIGN_IDENTITY`, a name or SHA-1), then notarizes with `@electron/notarize` and the notarytool keychain profile `microlens`, staples, and checks with `spctl`. Without a Developer ID it signs ad hoc. Tested by signing with an Apple Development identity: the addon and pages load under the hardened runtime.
- The package step also writes `out/Microlens-<version>-arm64.zip` (with `ditto`), and puts `LICENSE` and `ThirdPartyNotices.txt` (IWER, gl-matrix, webxr-layers-polyfill, the OpenXR loader) in the app's Resources.

# Code review fixes (2026-12-06)

- **No WiVRn.** Without a usable OpenXR runtime, an alert says WiVRn isn't installed (or couldn't be loaded) and offers its download page before quitting, instead of quitting silently.
- **Headset session.** The check that stops the headset session when the page doesn't start its own 5 s later is tied to that session, so it can't stop a later one.
- **Crashes.** A crashed page renderer leaves VR (main's state included) and reloads, at most once every 10 s.
- **WiVRn status.** Callers share one D-Bus connection attempt, and its authentication gives up after 1 s.
- **Scroll bars.** Only a press on a bar's track keeps its release from the page, so a drag from the page that ends over the bar still gets its mouseup. "Show scroll bars: Always" (`NSScrollerStyleLegacy`) shows the native bars wide all the time, and they update when the setting changes.
- **URL field.** Typing in the middle of the text doesn't preselect a suggestion, which Enter would have gone to unseen.
- **Wheel listeners.** The latching wrapper handles `once` and `signal` itself: a skipped event doesn't use up a `once`, and a listener removed by its signal can be added again.
- **adb** targets the Quest by serial (`adb devices -l`: a Quest model or product, or the only device), so another Android device plugged in doesn't get the commands.
- **Performance.** While browsing, the page view shows the paint's own copy directly (kept in use while on screen) instead of copying it again. The VR mirror's pool only reuses surfaces that aren't in use (on screen or being composited) and keeps its textures. The OpenXR thread keeps its source textures instead of wrapping each frame. Page console output is limited to 50 lines a second and 2000 characters a line, and only the newest 30 run logs are kept. The page reports scroll state and wheel handling on mouse moves only when the element under the mouse changes (and the pinned message only if it changed), instead of every move.

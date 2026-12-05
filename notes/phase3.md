# Phase 3 notes: WebXR in the page via IWER

## IWER version

`iwer@2.9.2` (npm latest, published 2026-12-01). It was published two hours after 2.9.1 and the GitHub repo has no
matching commit, so I diffed the two tarballs: they differ only in the version string. Same publisher, no install
scripts, dependencies `gl-matrix` and `webxr-layers-polyfill`.

## What IWER's source says (3.1 step 3)

### Emulation mode (what the plan assumed)

- `new XRDevice(metaQuest3, { ipd, fovy, stereoEnabled, headsetPosition, headsetQuaternion })`, then
  `installRuntime()`. Headset pose is `device.position` / `device.quaternion`; IPD and vertical FOV are
  `device.ipd` (default 0.063) / `device.fovy` (default π/2).
- Views: the viewer space comes from position + quaternion; each eye is offset ±ipd/2 along x. Projection is
  `mat4.perspective(fovy, aspect)`: **symmetric**, as the plan expected.
- `XRWebGLLayer.framebuffer` is `null` (the canvas's default framebuffer). `getViewport` splits the canvas into
  left/right halves when stereo is on.
- When the base layer is set, IWER moves the page's canvas into a fixed, full-window container (z-index 999) and
  sets `canvas.width/height` to the window size; it restores both when the session ends.
- XR frames run on IWER's own loop off window `requestAnimationFrame`. No devtools UI unless `installDevUI` is
  called.
- `requestSession` does not check user activation.

### Host mode (new, not in the plan)

IWER 2.9 has a **host mode** (`iwer/host` entry point, `XRDeviceOptions.host: XRHostBackend`) described as being for
"a program that embeds a JavaScript engine next to a native XR runtime (for example an OpenXR app on Android)":

- The host decides when frames happen: `device.runHostFrame(frame)` runs the page's XR callbacks synchronously,
  then the layer's end-of-frame work, and returns. `frame` carries `predictedDisplayTime` (page clock),
  `shouldRender`, and per view the pose plus **OpenXR `XrFovf` angles** (11 numbers per view), the LOCAL pose in
  the base space, `baseIsStage`, the frame rate, and `colorTexture` (a host-chosen texture name).
- Projections are built from the four FOV angles (`hostPerspective`), so the asymmetric per-eye FOV and the
  per-eye pose pass through unchanged. **The plan's Phase 3.2 monkeypatch is not needed.**
- `XRWebGLLayer` in host mode: `beginSwapchain({ arraySize: 1, scale })` asks the host for a side-by-side image
  size, and IWER creates its own framebuffer whose color attachment is `backend.wrapTexture(colorTexture)`.
  Viewports are the left/right halves of that image.
- No DOM changes, no emulated pose, no frame loop of its own. Events: `dispatchHostEvent({ type:
  "visibilitychange" | "frameratechange" | "referencespacereset" | "end" })`.
- Controllers: `XRHostInput` with packed button/axis/pose state (relevant to Phase 4).

## Choice for 3.1/3.2

- **A. Host mode (recommended).** The preload implements `XRHostBackend`. `wrapTexture` returns a side-by-side
  texture we create in the page's GL context. After each `runHostFrame` we draw that texture into the page's canvas,
  which we make full-window (as emulation mode does), so Chromium paints it. Each OpenXR pose message drives exactly
  one page XR frame with that frame's exact views, which also makes the 3.3 frame-id tagging simpler. Costs one
  extra full-frame GPU copy inside the page's context per frame, plus ~100 lines of glue.
- **B. Emulation mode (the plan).** The page renders straight into its canvas; IWER's rAF loop drives frames; we
  overwrite position/quaternion before each frame and monkeypatch `XRView.projectionMatrix` / `XRView.transform`
  for the asymmetric per-eye FOV and pose. Pose/frame matching relies on timing.

**Decision (user): host mode (A).**

## Phase 3.1 implementation

- `app/xr-page.ts` is bundled (esbuild IIFE, `dist/xr-page.txt`) into the preload as text; the preload
  (`app/preload-xr.ts`, sandboxed, context-isolated) exposes `window.__microlens` with `contextBridge` and runs the
  bundle with `webFrame.executeJavaScript`. Logged order: it runs at `readyState` "loading" with 0 page scripts in
  the DOM, i.e. before page scripts. (`executeInMainWorld` would need `eval` of the bundle, which a page CSP can
  block.)
- Device: `metaQuest3` config limited to `inline` + `immersive-vr`, host backend, `installRuntime({ forceInstall:
  true })`. IWER also sets the Quest Browser user agent.
- **Output without a copy**: `XRWebGLLayer.prototype.framebuffer` is patched to return `null`, so the page draws
  into its canvas's default framebuffer. On the first frame with a base layer the canvas is moved to the end of
  `<body>`, made `position: fixed` over the whole window and sized to the swapchain (4952 × 2594); it is restored
  when the session ends. Viewports still come from IWER's host layer (left/right halves). IWER's own framebuffer
  gets a 1×1 placeholder texture from `wrapTexture` and goes unused. (Blitting into the canvas instead would fail
  for `antialias: true` canvases: WebGL2 can't blit into a multisampled default framebuffer.)
- `beginSwapchain` answers 4952 × 2594, `arraySize` 1, 90 Hz, no stage (for now). With a LOCAL base, IWER puts
  `local-floor` at its assumed 1.6 m eye height.
- Temporary driver: window rAF calls `runHostFrame` with a fixed pose (eyes at ±0.032 m, ±45° FOV).
- `requestSession` is wrapped to log and report start/end to main (`microlens:xr-state`). Main clicks the page's
  Enter VR control via `executeJavaScript(..., true)` (retrying for 15 s; `--no-auto-enter` disables).
- Messages are typed in `app/protocol.ts` (version 1); main logs each IPC channel's first message.
- Supported: WebGL2 and WebGL1 canvases (`HTMLCanvasElement`); not yet: `OffscreenCanvas`, WebXR Layers.

My run on `test-pages/pose-cube.html`: session started, 90 XR frames/s, 90 paints/s, no GL errors; CPU probe of
the composited surface found the cube's yellow face (242, 217, 77) at the center of both eyes.

## Phase 3.2: live poses

- Addon: every OpenXR frame (`shouldRender`), `xrLocateViews` at `predictedDisplayTime + pipelineLatency ×
  predictedDisplayPeriod` in STAGE (LOCAL if no stage), plus LOCAL's pose in STAGE. Emitted as a `FrameMessage`
  JSON string (`app/protocol.ts`): `id`, `aheadMs`, `stage`, 2 × 11 view numbers (pose + `XrFovf`), `local`.
  `aheadMs` uses `XR_KHR_convert_timespec_time` (now enabled) to put the target time on the page's
  `performance.now()` clock.
- Transport: TSFN → Electron main → `MessageChannelMain` port (requested by the preload at every page load) →
  preload → `window.__microlens.onFrame` in the main world. Each message runs one `device.runHostFrame` with
  `baseIsStage = true`, so `local-floor` sits on the real floor (STAGE is 1.6 m below LOCAL here).
- `pipelineLatency` defaults to 2 periods (`--pipeline-latency=N`; `addon.setPipelineLatency`). The shell slider
  comes in Phase 5.
- Measured (synthetic views): 90 page XR frames/s, 0 OpenXR frames missed, page frame callbacks ~0.2 ms, views
  arrive **~57 ms ahead** of their display time: WiVRn's predicted display time is already ~35 ms out (its encode
  + stream + decode), plus 2 × 11.1 ms.
- `--debug-fake-views`: while the headset's views are invalid (asleep), send a synthetic head 1.6 m up in STAGE,
  ±45° FOV, 63 mm IPD, so the pipeline can be tested without wearing the headset.
- Still pending for 3.3: our projection layer is submitted with the pose located at the current frame's display
  time, not the pose the page rendered with.

## Checkpoint 3.2 result and diagnosis

User: tracking "technically works" (world-locked, right scale and depth when still), but shaking the head
jittered badly; latency 3 unusable, 1 bad. Logs ruled out delivery (steady 90 paints/s, 0–10 stale/s, surface
age ~10 ms). Cause: frames were submitted with the current frame's freshly predicted pose instead of the pose
they were rendered with; the mismatch grows with `pipelineLatency` and varies frame to frame.

## Phase 3.3: each frame submitted with its rendered pose

- After each `runHostFrame` the page glue stamps the frame id into the 8 bottom-left pixels of the left eye with
  scissored clears on the canvas's default framebuffer (red = byte, green = 255 − byte, blue = 0x5A; GL state
  saved and restored, dither off while stamping).
- The addon keeps the last 16 sent poses (views + base space). For the surface it submits, it reads the tag
  (CPU, `IOSurfaceLock` read-only, 8 pixels), finds that frame's pose and submits the projection layer with those
  views in that space (STAGE). No match or no tag: current LOCAL views, counted and logged once.
- Frames with a matched pose are submitted even while the headset's current views are invalid, so
  `--debug-fake-views` now exercises the whole path.
- Measured: every page frame matched once the session runs; **frame age 1–2 frames** (mean 1.0–1.9, drifting with
  paint/frame phase); the only untagged frames are pre-session page content.
- **Default `pipelineLatency` changed from 2 to 1**: a page frame is submitted one OpenXR frame after its views
  were sent, so predicting one period ahead matches the frame it's shown in.

## Checkpoint 3.3 (passed)

User: much better; rotation stable; occasional stutters when moving the head side to side (translation), none
when rotating. Latencies 0/1/2 felt similar, 0 best. Log: frame age mean 1.00 max 1 in steady seconds.

- **Stutter cause**: in short stretches the paint/OpenXR phase drifts and 16–24 frames/s reuse the previous
  surface (frame age 1–2). WiVRn's headset reprojection corrects orientation but not position, so a repeated frame
  is invisible when rotating and a small jump when translating. Fix belongs to Phase 6 timing (e.g. the OpenXR
  thread waiting a few ms for the expected paint).
- **Default `pipelineLatency` is now 0** (user preference).

## WiVRn-macOS dashboard crash on headset wake (external)

About half the time, putting the headset on crashed WiVRn.app (6 crash reports on 2026-12-01). Every one:
`EXC_BAD_ACCESS` at 0x8 in `QProcess::readAllStandardOutput()` called from
`wivrn_server::on_server_ready_read_standard_output()` in wivrn-dashboard 26.9.5. Server log each time: `user
presence changed to true`, ~0.2 s later `Network exception: Error on control socket, Session paused`, then `No
OpenXR client connected, exiting`. So: the headset's USB (adb reverse) control connection drops as it wakes; if no
OpenXR app is connected the server exits; the dashboard then reads stdout from the exited server's QProcess and
crashes. With Microlens running, the same drop only pauses the session and it reconnects (21:16). Related to the
fork's own TODO about USB control-socket drops. Workaround: start Microlens before putting the headset on.

**Deferred (user, 2026-12-01)**: revisit the WiVRn crash after the main phases (through Phase 6) are done.

## Phase 3.4: auto Enter VR on the user's site

The user's applets (WILSON framework) render "Enter VR" as `div.WILSON_button-text`, not a `<button>`, so the
first auto-click selector missed it. It now falls back to any visible leaf element whose whole text is "Enter VR"
and clicks it (the event bubbles to the handler). When nothing is found it logs XR-looking elements on the page.
My run on `mandelbulb` (fake views): session started on the first attempt; WebGL2, 1000×1000 canvas taken over to
4952×2594, antialias off, depth off; 90 XR frames/s, page frame callbacks ~0.8 ms.

## Checkpoint 3.4, first run: mandelbulb jitter and lag

User: works, but 1–2 big jitters per second when moving and what feels like 0.25–0.5 s of latency when turning.

- Our log: `pose match: 0 ... untagged 90` every second: **no frame's tag was readable**, so every frame fell back
  to the current pose (the 3.2 failure mode). Cause: WILSON sets `gl.drawingBufferColorSpace = "display-p3"`
  (`scripts/wilson.js` ~3007), and Chromium converts the canvas to sRGB when compositing, which changes the tag's
  exact byte values (pose-cube is sRGB and tagged fine).
- Fix: the tag is now 40 pixels, one bit each, black or white (both survive P3 → sRGB unchanged): low 32 bits of
  the frame id plus an 8-bit checksum; the reader requires every pixel clearly black or white and the checksum to
  match. The addon matches the 32-bit id against the last 16 frames. Base layer log now includes
  `drawingBufferColorSpace`; an unreadable tag deep into a run logs the raw pixels about once a second.
- WiVRn headset stats for that run: 26–38 late/skipped frames per 10 s for the first ~20 s, then ~0 (pose-cube:
  0). Encode 2.6 ms, present>decoded ~7.5 ms p50.
- WILSON renders both eyes synchronously inside its XR frame callback with that frame's views (no progressive or
  tiled rendering in XR), so it adds no frame latency of its own.
- Diagnostic added: GL draw calls inside vs outside XR callbacks, and canvas size, in the page's per-second line.

## Checkpoint 3.4, second run: still untagged, real cause found

User: as bad or worse; `untagged 91`, tag pixels all (24,24,24). Reproduced offline with `--debug-fake-views`.

- The stamp *was* in the canvas (`gl.readPixels` showed the black/white bits) and the canvas was laid out full
  window, but the composited frame showed the page background (#181818) at the corner, and hit tests at the left
  corners returned page elements. Cause: the site's CSS gives applet canvases rounded corners (`border-radius`,
  e.g. `.medium-canvas canvas { border-top-left-radius: ... }`), which clipped the corner where the tag lives. (The
  P3 color space fix was still needed: WILSON's canvases are display-p3.)
- Fix: the taken-over canvas gets an injected stylesheet, keyed by a `data-microlens-xr` attribute, with
  `!important` rules for position/size/transform/clipping including `border-radius: 0`, `clip-path`, `mask`,
  `box-shadow`, `outline`, plus a per-frame check that puts back the canvas size, parent and attribute if the page
  changes them (logged up to 5 times).
- The per-second page log now warns when the canvas isn't full window, when the bottom-left corner isn't the
  canvas, or when the page draws outside its XR callbacks. (The earlier "3600 draws outside" was our own tag clears.)
- Result offline: mandelbulb and pose-cube both 90/90 frames matched to their rendered pose, untagged 0, frame age
  1–2.

## Checkpoint 3.4: mandelbulb passes

User (2026-12-02): "Only the occasional small jitters remain, and the latency feels great now." Log over 34 s:
90.0 paints/s (min 88.9), 88.4 page XR frames/s, frame age mean 1.2, no warnings, ~10 stale surface reuses/s (the
remaining small jitter; Phase 6 timing). Mandelbulb is the heavy applet from Checkpoint 2.3.

## Phase 3 complete (2026-12-02)

User confirmed a simple applet also enters VR and looks correct (no log of that run found; mandelbulb's 09:30 run
was the newest). Exit criteria met: one simple and one heavy applet (mandelbulb) work in VR.

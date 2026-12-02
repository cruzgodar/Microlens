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

# Phase 4: Controllers

## 4.1 OpenXR actions (`native/src/input.mm`)

- One action set `microlens` with subaction paths `/user/hand/left` and `/user/hand/right`.
- Actions: grip and aim poses, trigger (float) and trigger touch, squeeze (float), thumbstick (vector2), thumbstick click and touch, A/X and B/Y (lower/upper button) click and touch, thumbrest touch, left menu, and a vibration output.
- Suggested bindings for `/interaction_profiles/oculus/touch_controller` only. The right system button is reserved by the runtime, so it isn't bound.
- Action sets are attached right after the reference spaces are created, before the session begins and before the first `xrSyncActions`.
- `XR_TYPE_EVENT_DATA_INTERACTION_PROFILE_CHANGED` logs the bound profile for each hand.

## 4.2 Per frame

- `xrSyncActions` runs after `xrBeginFrame` every frame. A hand counts as active when its grip pose action is active and the session is focused (`xrSyncActions` returns `XR_SUCCESS`).
- Grip and aim are located in the same base space (STAGE) and at the same time (`pdt + latency * period`) as the page's views. They go into `FrameMessage.hands`: 29 numbers per hand, laid out in `Hand` in `app/protocol.ts`.
- Trigger and squeeze count as pressed from 0.5 down to 0.4 (hysteresis), so select and squeeze events don't flicker. Pressed always implies touched.
- Logs:
  - press and release edges per hand, e.g. `input: right a-button pressed`;
  - active and inactive changes;
  - an `input:` line once a second with active and tracked counts per hand.

## 4.3 Page (IWER host input)

- `device.enableHostInput({ onHaptic })` uses IWER's Touch v3 config (from the metaQuest3 device). Its gamepad slots are trigger, squeeze, (touchpad), thumbstick, X/A, Y/B, thumbrest, plus menu at 7 on the left.
- Before each `runHostFrame`, each hand's `XRHostInputState` gets its mode (Controller or None), grip and target-ray poses and validity, button values, pressed and touched flags, and axes.
- IWER's gamepad doesn't flip the y axis, so the page negates OpenXR's thumbstick y. WebXR's convention is up = -1.
- The page logs `inputsourceschange` (with profiles and gamepad shape) and every select and squeeze start, end and event.

## 4.4 Haptics

- IWER calls `onHaptic(handedness, intensity, durationMs)`. This goes from the bridge's `haptic()` over the `microlens:haptic` IPC channel to `addon.applyHaptic()`, into a queue (capped at 32), and the OpenXR thread calls `xrApplyHapticFeedback` at the next frame.

## Test page

`test-pages/pose-cube.html` now draws:

- a ray from each aim pose, yellow while selecting;
- a box at each grip, green while squeezing.

`select` toggles the cube's size and sends an 80 ms haptic pulse. Thumbsticks push the cube, and A/X resets it.

Protocol version is now 2.

## Checkpoint 4.1 result (2026-12-02)

Passed: both controllers track and every button maps correctly.

Found during the mandelbulb test (log `run-20261202-192907.txt`): zooming in close causes huge lag spikes. During a spike:

- OpenXR stays at 90 fps.
- The page still runs about 90 XR frames a second, but paints fall to 12–40 a second.
- The page's frame callbacks go from under 1 ms to about 11 ms, which looks like WebGL calls blocking on a full GPU queue.
- Frame age climbs past the 16-frame pose ring (over 180 ms), so the stale frames go out with the current pose.

The raymarcher gets heavier near the surface. With no backpressure, poses keep queueing faster than the GPU can draw them, so latency builds up instead of the frame rate dropping. Candidate fix: limit how many frames can be in flight (do not send a new pose while the page is more than about 2 frames behind its last painted tag, with a timeout for pages that are not rendering or not tagged). That way a GPU-bound page renders fewer frames, each with a fresh pose, and WiVRn reprojection fills the gaps. Lower render resolution (Phase 6.1) cuts the GPU cost itself.

## Backpressure fix (pulled forward from Phase 6)

- The addon keeps the ids of frames sent to the page that haven't been painted yet. A frame counts as painted once a tag with that id or a newer one is read back.
- While `--max-frames-in-flight` (default 3) are outstanding, new poses are held back.
- The cap of 3 leaves room for the normal 2-frame pipeline.
- Backpressure only applies while tagged frames keep arriving (a tag was read in the last 500 ms), so pages that aren't rendering, or can't be tagged, still get every pose.
- The per-second `page:` line now reports frames held back and the most frames in flight; 0 turns the cap off.

## Image quality and black frames (2026-12-02)

User report: brief fully black frames every few seconds, and WILSON's foveation is much more visible than on PC.

**Projection.** IWER's `hostPerspective` is the standard off-axis matrix. WILSON puts its fovea at `(-P[8], -P[9])`, the eye's forward axis (left eye: NDC about +0.24, +0.19 for FOV L -54°, R 40°, U 44°, D -55°), so its placement is correct. The 2476x2594 image covers the FOV with pixels about 3% non-square, but it's submitted with the same FOV, so no stretching reaches the headset.

**Resolution.** The page renders the full recommended 2476x2594 per eye (WILSON `framebufferScale: 1`), blitted 1:1. WiVRn's server log shows the bottleneck downstream:

- each eye is encoded at **1280x1344** (HEVC 10-bit, about 25 Mbit/s per eye, 50 Mbit/s total);
- a WiVRn foveation pass runs before encoding.

The periphery is therefore downsampled about 2x and compressed on top of WILSON's own foveation. No `~/.config/wivrn/config.json` exists, so these are defaults. The dashboard has Bitrate and Scale settings.

**Refresh rate bug.** WiVRn reports a placeholder 16 ms period (62.5 Hz) until the headset is worn. Session info used the first frame's period, so Chromium painted at most 62 fps all session. The addon now emits `refresh` when the period stays more than 2% off for 45 frames. Main then calls `setFrameRate`, and the page takes `FrameMessage.hz` as IWER's frame rate (swapchain rates list now empty).

**Black frames: diagnostics plus one fix.**

- Addon: logs short runs (up to 10 frames) of all-black page surfaces (5x5 samples per eye) between normal frames.
- Page: counts XR frames with no GL calls and frames that cleared but drew nothing.
- Fix: a frame with no GL calls is no longer stamped. With `preserveDrawingBuffer: false`, the stamp alone presented a cleared (black) canvas; unstamped, the previous frame stays on screen.

## 120 Hz (2026-12-02)

The user's WiVRn settings are now 120 Hz, bitrate raised, foveation at its 30% minimum. Run `run-20261202-195033.txt` and the WiVRn server log show:

- **OpenXR:** 120.0 fps, 8.333 ms period; Chromium frame rate 120. Recommended size rose to 3096x3243 per eye.
- **Stream:** each eye encoded at 2176x2304 (Quest 3 panel is 2064x2208), HEVC 10-bit, about 99 Mbit/s per eye. That's effectively full panel resolution, so the stream is at max scale for these settings.
- **WiVRn encoder:** only about 72 fps all session, even while the page painted 120/s (encode p50 6 ms, p95 14 ms per eye; some 10 s windows show p50 12 ms, as if the two eyes were encoded one after the other). This is WiVRn's limit at 120 Hz with this stream size, not ours.
- **Page:** light views reached 120 paints/s. Zoomed into the mandelbulb it was GPU-bound at about 31 fps at 6192x3243, with frame age 12 periods: 3 in flight, each about 4 periods.

Changes:

- **Resolution scale.**
  - The page's `framebufferScaleFactor` is honored, including mid-session: `XRWebGLLayer` is wrapped to resize IWER's shared swapchain description before each new layer copies it, so WILSON's "VR Quality" slider works.
  - `--resolution-scale=N` multiplies it (clamped to 0.1..1). The window follows over a `microlens:resize` IPC message.
  - The addon copies each half at its real size and submits that as the projection view's `imageRect`, so the compositor scales it up with no extra resample.
- **Backpressure.** Tags are also read when a paint arrives (`surfacePush`), so a frame painted since the last acquire counts already. The default cap is now 2 (one rendering, one queued), which cuts GPU-bound latency from 3 frames to 2.

Decision (user, 2026-12-02): keep resolution scale at 100% by default. 0.7 was noticeably softer, and the user prefers sharpness over frame rate on heavy applets.

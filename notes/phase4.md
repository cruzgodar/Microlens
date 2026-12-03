# Phase 4: Controllers

## 4.1 OpenXR actions (`native/src/input.mm`)

- One action set `tidepool` with subaction paths `/user/hand/left` and `/user/hand/right`.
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

- IWER calls `onHaptic(handedness, intensity, durationMs)`. This goes from the bridge's `haptic()` over the `tidepool:haptic` IPC channel to `addon.applyHaptic()`, into a queue (capped at 32), and the OpenXR thread calls `xrApplyHapticFeedback` at the next frame.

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

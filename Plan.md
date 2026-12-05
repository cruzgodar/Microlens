# Tethered WebXR Browser for macOS → Quest 3: Agent Build Plan

Nov 30, 2026 · @Cruz

## Goal and instructions for the agent

Build a barebones macOS app that loads an existing WebXR page, renders it entirely on the Mac's GPU, and shows it head-tracked in a Meta Quest 3 connected over USB. The page's WebXR code must run unmodified (WebGL path first).

**In scope**

- Apple Silicon Mac, macOS 14.2 or later, one Meta Quest 3, USB-C cable.
- `immersive-vr` sessions with `XRWebGLLayer`, `local` / `local-floor` reference spaces, head pose, two Touch controllers.
- A minimal shell: URL field, Enter VR button, log panel.

**Out of scope for the proof of concept**

- AR, hand tracking, layers API, depth sensing, anchors, hit test.
- Multiple tabs, history, bookmarks, extensions, code signing, notarization.
- Wireless streaming (wired only), other headsets.

**How to work**

1. Work strictly in phase order. Do not start a phase until the previous phase's final checkpoint is signed off by the user.
2. Every **CHECKPOINT** below is a hard stop. Commit, then message the user with: what you built, the exact commands to run, what they should see, and the specific question to answer. Wait for their reply before continuing.
3. If a checkpoint fails, do not push forward. Gather logs, propose at most two hypotheses with a quick test for each, and ask the user to run them.
4. Prefer the smallest working thing. No abstractions beyond what the current phase needs.
5. Log liberally: every OpenXR call result, every frame-timing stat once per second, every IPC message type on first occurrence. Logs go to the terminal and to `logs/run-<timestamp>.txt`.
6. Any time an external project (WiVRn-macOS, IWER, Electron API) behaves differently than this plan assumes, stop and report it rather than working around it silently. The plan was written against Nov 2026 information that may be stale.
7. Code style for JS/TS: tabs, double-quoted strings, opening braces on their own line, a blank line between an `if` block and its `else`. Keep comments short.

**Check-in message template**

```markdown
### Checkpoint X.Y: <name>
Built: <one or two lines>
Run:
  <commands>
Expected: <what you should see / hear / measure>
Please report: <yes/no question + any numbers to read off>
If it fails, send: <which log file or screenshot>
```

## Architecture

The page runs in a hidden Electron window, so Chromium renders it on the Mac's GPU. A JS WebXR runtime (IWER) stands in for the missing native WebXR backend, a native addon hands each frame to an OpenXR runtime, and the Quest only decodes and shows video.

&#91;embedded content: frame path and pose path · 4 Mac components, 1 headset\]

Solid arrows carry frames, zero-copy as an IOSurface until WiVRn encodes them; the dashed path returns headset and controller poses to the page every frame.

**Per-frame sequence**

1. The addon's OpenXR thread calls `xrWaitFrame`, `xrBeginFrame`, `xrLocateViews` and `xrSyncActions`.
2. It posts `{frameId, views, controllers}` to the page through Electron main.
3. The preload applies the pose to IWER; the page's XR frame callback renders both eyes side by side into its canvas and tags the frame with `frameId`.
4. Chromium composites and emits a `paint` event carrying the shared IOSurface.
5. The addon reads the tag, copies each half into that eye's swapchain image, and calls `xrEndFrame` with the pose that frame was rendered from.
6. WiVRn encodes, streams over USB, and the Quest reprojects to the current head pose before display.

## Prerequisites and repo layout

**Hardware and accounts (user provides)**

- Apple Silicon Mac, macOS 14.2+, Xcode command line tools.
- Meta Quest 3 in developer mode, USB debugging authorized for this Mac, a USB-C data cable (USB 3 preferred).
- A test WebXR applet that already works in the Quest Browser, served locally (any port; examples use 5173).

**Tooling the agent installs or verifies**

| Tool | Purpose | Check |
| --- | --- | --- |
| Node 22 LTS + npm | Electron app, addon build | `node -v` |
| Electron (latest stable) | Chromium shell with offscreen shared textures | `npx electron --version` |
| node-addon-api + node-gyp (or cmake-js) | Objective-C++ native addon | builds a hello-world addon |
| Khronos OpenXR-SDK (loader + headers, latest 1.1.x) | OpenXR client | `XR_KHR_metal_enable` present in headers |
| CMake 3.28+ | OpenXR loader build | `cmake --version` |
| Android platform-tools | `adb` for USB link | `adb devices` lists the Quest |
| WiVRn for macOS (orchardxr/wivrn-macos, latest release) | OpenXR runtime + streamer on the Mac | server app launches |
| WiVRn client on the Quest (version matching the server) | Headset receiver | app opens on the Quest |
| IWER (`iwer` npm package, latest) | WebXR implementation in JS | imports in a preload |

**Repo layout**

```
microlens/
  package.json
  app/
    main.ts              Electron main: windows, IPC, addon owner
    preload-xr.ts        Injected into the content page: IWER + bridge
    shell/               URL bar + log panel (plain HTML)
  native/
    binding.gyp
    src/
      addon.mm           N-API surface
      xr_session.mm      OpenXR instance, session, swapchains, frame thread
      surface_blit.mm    IOSurface -> MTLTexture -> swapchain copy
      input.mm           Actions and controller state
  third_party/
    OpenXR-SDK/          git submodule, built by script
  scripts/
    build-openxr.sh
    run.sh               starts adb reverse, checks runtime, launches app
  test-pages/
    stereo-colors.html   left half red, right half blue, frame counter
    pose-cube.html       minimal WebGL WebXR cube scene
  logs/
```

**Conventions**

- TypeScript for app code, compiled with esbuild. Objective-C++ (`.mm`) with ARC for native code.
- One OpenXR thread owned by the addon; the Node main thread never blocks on OpenXR.
- All cross-process messages are typed and versioned in `app/protocol.ts`.

## Phase 0: Validate the runtime (no project code)

Goal: prove that WiVRn-macOS can show a native OpenXR app in the Quest over USB, with head tracking and, ideally, controllers. Everything else depends on this. Expected effort: half a day to a day.

**Steps**

1. Read the current WiVRn-macOS README and release notes. Write a short summary for the user: supported macOS versions, wired-connection instructions, known limitations (especially the "no input forwarding" note), and how apps discover the runtime (`XR_RUNTIME_JSON` or active-runtime manifest).
2. Confirm `adb devices` shows the Quest as `device` (not `unauthorized`).
3. Install the WiVRn client on the Quest and the matching server on the Mac, following the project's own instructions.
4. Set up the wired link. Expected form: `adb reverse tcp:9757 tcp:9757`, then in the Quest client connect to `localhost`. Verify the port and procedure against the project docs; if the macOS fork lacks wired support, stop and report.
5. Find a test OpenXR app that uses Metal. Use whatever sample WiVRn-macOS ships or recommends. If none exists, build Khronos `hello_xr` with its Metal backend if available, otherwise skip to Phase 1 and use the Phase 1.3 clear-color test as the runtime test.

> **CHECKPOINT 0.1: Link up.** Ask the user to put on the headset, launch the WiVRn client, and confirm it reports a connection to the Mac over USB. Ask: does the client show "connected" (or equivalent) within 10 s?

> **CHECKPOINT 0.2: Head-tracked image.** Ask the user to run the sample app. Ask: (a) is a stereo, head-tracked scene visible? (b) does turning the head feel locked to the world (no swimming)? (c) rough feel of latency: fine / noticeable / bad.

> **CHECKPOINT 0.3: Controllers.** Ask: do controller models or poses appear and track in the sample? If no, record that Phase 4 will need Plan B's input path and tell the user.

**Exit criteria**: 0.1 and 0.2 pass. If 0.2 fails after two debugging rounds, switch to Plan B and tell the user.

## Phase 1: Native OpenXR addon

Goal: a Node addon, loaded by a bare Electron main process, that drives a full OpenXR frame loop on its own thread and draws solid colors per eye. Expected effort: 2 to 4 days.

**1.1 Build the loader**

1. Add OpenXR-SDK as a submodule. `scripts/build-openxr.sh` builds the loader as a dylib for arm64 with CMake.
2. Confirm the build exposes `XR_KHR_metal_enable` (`xrGetMetalGraphicsRequirementsKHR`, `XrGraphicsBindingMetalKHR`, `XrSwapchainImageMetalKHR`). If the loader does not build on macOS, check whether WiVRn-macOS ships its own loader and use that.
3. Build a hello-world N-API addon in `native/` and load it from Electron main to prove the toolchain (Electron headers, arm64, ARC).

> **CHECKPOINT 1.1: Toolchain.** Tell the user the commands; they run `npm run build && npm start` and see `addon ok, loader version X` in the terminal. Ask: did it print?

**1.2 Instance and session**

1. `xrCreateInstance` with `XR_KHR_metal_enable` (plus `XR_EXT_debug_utils` if offered). Log runtime name and version.
2. `xrGetSystem` for `XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY`. Log system name, recommended view size, max swapchain size.
3. Call `xrGetMetalGraphicsRequirementsKHR`, take the required `MTLDevice` (on Apple Silicon there is one GPU, but always use the one the runtime names), create a command queue, and create the session with `XrGraphicsBindingMetalKHR`.
4. Enumerate view configurations; use `PRIMARY_STEREO`. Enumerate swapchain formats; prefer `MTLPixelFormatBGRA8Unorm_sRGB`, and log the full list.
5. Create one swapchain per eye at the recommended size and enumerate images as `XrSwapchainImageMetalKHR`.
6. Create a `LOCAL` reference space (and try `STAGE` as well; log whether it succeeds).

**1.3 Frame thread**

1. Spawn a `std::thread` that polls events (`xrPollEvent`) and handles state changes: begin the session on `READY`, end on `STOPPING`, exit on `EXITING` / `LOSS_PENDING`.
2. Loop: `xrWaitFrame` → `xrBeginFrame` → `xrLocateViews` (predicted display time, LOCAL space) → acquire/wait swapchain images → clear left eye red, right eye blue via a Metal render pass → release → `xrEndFrame` with one projection layer whose views carry the located poses and FOVs.
3. Expose to JS: `start()`, `stop()`, `getStats()` (fps, frames submitted, dropped, last error) and an event callback via `Napi::ThreadSafeFunction` for state changes.
4. Log frame stats once per second.

> **CHECKPOINT 1.2: First pixels.** User runs the app with WiVRn connected and puts on the headset. Ask: (a) left eye solid red, right eye solid blue? (b) terminal shows a steady rate near 72, 90 or 120 fps (report the number)? (c) does removing and re-donning the headset or quitting the app shut down cleanly with no hang?

**1.4 Pose sanity**

1. Replace the solid clear with a simple Metal-rendered test: a grid floor and a cube 1 m in front of the starting pose, rendered with the located view poses and FOVs (asymmetric projection built from `XrFovf`).
2. Send the latest head pose to JS through the thread-safe function at about 10 Hz and print it.

> **CHECKPOINT 1.3: World-locked.** Ask: (a) does the cube stay fixed in space as the user walks and turns? (b) is the scale right (cube looks about 20 cm, 1 m away)? (c) do the printed positions change in the expected axes when stepping forward (−Z) and up (+Y)?

**Exit criteria**: 1.2 and 1.3 pass.

## Phase 2: Electron frames into the swapchain

Goal: whatever an offscreen Electron window draws reaches the headset with zero CPU copies, left half to the left eye, right half to the right. Expected effort: 2 to 3 days.

**2.1 Offscreen window with shared textures**

1. Create the content window with `show: false` and `webPreferences: { offscreen: { useSharedTexture: true }, backgroundThrottling: false, contextIsolation: true, preload: preload-xr.js }`. Check the current Electron docs for the exact option shape; it has moved between versions.
2. Size it to `2 × eyeWidth` by `eyeHeight` from Phase 1 and set `deviceScaleFactor` / zoom so CSS pixels equal device pixels. If Electron caps the window size, fall back to 70% of the recommended per-eye size and log it.
3. `webContents.setFrameRate()` to the headset refresh rate from Phase 1.
4. In the `paint` handler, read `texture.textureInfo` (pixel format, coded size, `frameCount`, and the macOS shared texture handle, which wraps an `IOSurfaceRef`). Pass the handle to the addon, then call `texture.release()` immediately after the addon has retained the IOSurface. Never hold Electron's texture object across ticks; only a few can exist at once.

> **CHECKPOINT 2.1: Paint events.** Load `test-pages/stereo-colors.html` (animated frame counter). Terminal prints paint events per second, coded size and pixel format. Ask the user to report those three values.

**2.2 IOSurface to swapchain**

1. In `surface_blit.mm`: `IOSurfaceLookupFromMachPort` or direct pointer, depending on how Electron exposes the handle (inspect and document it). `CFRetain` it, wrap with `newTextureWithDescriptor:iosurface:plane:` on the runtime's `MTLDevice`.
2. Keep a small ring (3 slots) of the latest retained surfaces. The OpenXR thread takes the newest one at frame time; older ones are released.
3. Copy left/right halves into the two swapchain images. If formats are blit-compatible use a blit encoder; otherwise (likely: BGRA8Unorm source vs `_sRGB` target) use a fullscreen-triangle render pass that samples the source and writes raw values, so the page's already-sRGB-encoded bytes are not encoded twice.
4. If no new surface has arrived since the last frame, resubmit the last one (with its original pose; see Phase 3).

> **CHECKPOINT 2.2: Stereo colors in headset.** Ask: (a) left eye red with counter, right eye blue with counter? (b) counter advancing smoothly? (c) colors look the same as in a desktop browser (not washed out or too dark, which would mean sRGB double-encoding)?

**2.3 Throughput test**

1. Add a heavy test page: a full-window WebGL fragment shader with a tunable loop count.
2. Log per second: paint events, frames submitted, frames that reused a stale surface, average age of the surface at submit (ms).

> **CHECKPOINT 2.3: Real load.** User loads one of their own heavy applets in non-XR mode (just drawing to its canvas) and reports the four stats plus Activity Monitor GPU %. Agree with the user on a target before moving on (for example, ≥ 72 paints/s at 80% resolution).

**Exit criteria**: 2.2 passes; 2.3 numbers recorded and accepted by the user.

## Phase 3: WebXR in the page via IWER

Goal: an unmodified WebXR page enters `immersive-vr`, renders with real headset poses, and each frame is submitted with the exact pose it was rendered from. Expected effort: 3 to 5 days.

**3.1 Install IWER in the page's main world**

1. Bundle IWER with esbuild into a single script. IWER must patch `navigator.xr` in the page's main world, not the isolated preload world: inject it with `webFrame.executeJavaScript` (or `contextBridge.executeInMainWorld` if available) before any page script runs.
2. Create the device from IWER's Quest 3 profile and call `installRuntime()`. Enable stereo rendering. Hide or disable IWER's devtools UI if it auto-injects one.
3. Verify against the current IWER source: how to set headset position/orientation, IPD, FOV, and how `XRWebGLLayer` assigns viewports. Write a one-paragraph note for the user on what you found.
4. `requestSession` needs user activation. The shell's Enter VR button calls `webContents.executeJavaScript(..., true)` (user-gesture flag) to click the page's own enter button, or the user clicks into the offscreen page via forwarded input (`sendInputEvent`).

> **CHECKPOINT 3.1: Session starts.** Load `test-pages/pose-cube.html`. Ask: does the log show `isSessionSupported(immersive-vr) = true`, `requestSession` resolving, and the page's XR frame loop running? The headset should show the page's side-by-side output (poses not yet live).

**3.2 Live poses**

1. Give the preload a `MessagePort` connected to Electron main (`MessageChannelMain`). On every OpenXR frame the addon posts `{ frameId, displayTime, headPose, views: [{ pose, fov }, { pose, fov }] }` through main to the page.
2. Before each XR frame callback, apply the newest message to IWER: head position and orientation, and per-eye projection from the real asymmetric `XrFovf`. IWER uses symmetric FOV plus IPD by default; patch it (fork or monkeypatch `XRView.projectionMatrix` and `XRView.transform`) so it passes the runtime's per-eye matrices through unchanged. Keep the patch small and documented.
3. Predict ahead: request views at `predictedDisplayTime + pipelineLatency`, where `pipelineLatency` starts at 2 frame periods and is a tunable constant shown in the shell.

> **CHECKPOINT 3.2: Tracking feels right.** Ask: (a) does the cube stay world-locked? (b) does it look the right size and distance with correct stereo depth (not cross-eyed, no double image)? (c) any swimming when shaking the head? Report the current `pipelineLatency`.

**3.3 Match each frame to its pose**

1. After each XR frame callback, the preload sets an 8 × 1 pixel strip in the bottom-left corner of the left eye to encode `frameId` (one byte per pixel in the red channel, simplest via a tiny fixed-position DOM element or 2D canvas that is composited in the same frame).
2. In the addon, for each new IOSurface, blit those 8 pixels into a small shared `MTLBuffer` and read back the `frameId`. Look up the pose that frame was rendered with (keep the last 16 pose messages).
3. Submit `xrEndFrame` with that original pose and FOV in each projection view. The runtime's reprojection then corrects for the age of the frame.
4. Log per second: mean and max of (submit frame index − rendered frameId). Fall back to the newest pose and log a warning if a tag is unreadable.

> **CHECKPOINT 3.3: Reprojection.** Ask: compared with 3.2, does fast head rotation now look stable, with only edge artifacts? Report the logged frame-age numbers.

**3.4 First real applet**

1. Load one of the user's simpler WebGL applets, unchanged, from their local dev server.

> **CHECKPOINT 3.4: Real content.** Ask: does it enter VR and look correct? List anything visually wrong (scale, stereo, color, clipping, UI). Then repeat with one heavy applet that crashes the Quest Browser and report frame rate and stability.

**Exit criteria**: 3.4 passes for at least one simple and one heavy applet.

## Phases 4 to 6: Input, shell, performance

**Phase 4: Controllers (1 to 2 days)**

1. In `input.mm`, create an action set with pose actions (grip, aim) for each hand, boolean/float actions for trigger, squeeze, A/B/X/Y, menu, thumbstick click, and a vector2 for thumbsticks. Suggest bindings for `/interaction_profiles/oculus/touch_controller`. Attach before the first `xrSyncActions`.
2. Each frame: `xrSyncActions`, locate grip and aim spaces at the same time used for the head, and include controller state in the pose message.
3. In the preload, feed IWER's controller objects: grip/aim transforms, button values, thumbstick axes, connected flags. Confirm `inputsourceschange`, `selectstart` / `select` / `selectend` and `squeeze*` events fire.
4. Optional: haptics by intercepting IWER's `hapticActuators.pulse` and sending `xrApplyHapticFeedback` back to the addon.

> **CHECKPOINT 4.1: Controllers.** Ask: (a) do controller rays or models track both hands? (b) does trigger select work in an applet? (c) do thumbsticks and buttons map correctly (list any swapped)? If Phase 0.3 showed no input from the runtime, skip this phase and use Plan B's input path.

**Phase 5: Minimal browser shell (1 day)**

1. A visible shell window: URL field, Go, Enter VR, Exit VR, a live stats line (fps, stale frames, frame age, `pipelineLatency` slider) and a scrolling log.
2. A small 2D preview of the offscreen page in the shell (downscaled; it can use the bitmap path at low fps) so the user can click the page's own UI. Forward mouse and keyboard to the offscreen `webContents` with `sendInputEvent`.
3. `scripts/run.sh` sets up `adb reverse` for WiVRn and for the user's dev server port, checks the runtime manifest, then launches.

> **CHECKPOINT 5.1: Daily use.** User opens three applets by URL without touching code. Ask: anything missing to make this usable day to day?

**Phase 6: Performance (as needed)**

1. **Resolution scale.** Add a per-session scale factor (0.5 to 1.2); the window and IWER framebuffer resize together.
2. **Chromium flags.** Experiment with `--disable-gpu-vsync`, `--disable-frame-rate-limit` and `--enable-gpu-rasterization`, measuring paint rate and frame age. Report before/after numbers.
3. **Timing.** Measure pose-arrival to paint-event delay; adjust `pipelineLatency` automatically from the running mean.

> **CHECKPOINT 6.1: Performance report.** Present a before/after table to the user and ask which settings to keep as defaults.

## Plan B: Self-built streaming to a Quest Browser thin client

Use Plan B if WiVRn-macOS fails Phase 0, has no controller input, or proves too unstable. Phases 2, 3.1, 3.2 and 5 carry over unchanged. Only the transport and headset side change: the OpenXR addon is replaced by an encoder, and a lightweight WebXR page in the Quest Browser replaces the WiVRn client. The headset does only video decoding and two textured quads, far lighter than the applets themselves. Expected extra effort: 1 to 2 weeks.

**B.1 Transport over USB**

1. A WebSocket server in Electron main (binary frames). `adb reverse tcp:8787 tcp:8787` so the Quest Browser reaches it as `localhost` (also a secure context, so WebXR is allowed).
2. Messages: headset → Mac `pose` (per XR frame: frameId, time, viewer pose, per-eye view + projection matrices, input state); Mac → headset `video` (frameId, the pose used, encoded chunk, key flag).

> **CHECKPOINT B.1: Round trip.** A ping test page in the Quest Browser shows round-trip time over USB. Ask the user to report median and p95 ms.

**B.2 Encoder**

1. In the addon, a `VTCompressionSession` for HEVC (fall back to H.264) at the side-by-side size with real-time, low-latency rate control, no B-frames, keyframe every 2 s plus on request, bitrate initially 100 Mbps (tunable).
2. Feed it the IOSurface from Phase 2 directly (wrap as `CVPixelBuffer` with `CVPixelBufferCreateWithIOSurface`) and stamp the frameId as the presentation timestamp.
3. Log encode time per frame and output bitrate.

**B.3 Thin client (in the Quest Browser)**

1. A single HTML page: enter `immersive-vr`, send `pose` every XR frame, decode with WebCodecs `VideoDecoder` (hardware, `optimizeForLatency: true`).
2. Upload each decoded `VideoFrame` to a WebGL texture and draw per eye. Use rotation-only reprojection: render the frame on a large quad, or a sphere segment, oriented by the pose it was rendered with, viewed from the current pose. Close every `VideoFrame` promptly.
3. Request a keyframe on decoder error or after a gap.

> **CHECKPOINT B.2: Video in headset.** Ask: (a) stable stereo image? (b) does fast head rotation keep the image stable (reprojection working)? (c) any visible compression artifacts at the current bitrate? Report decoder queue depth and fps from the client's overlay.

**B.4 Pose source switch**

1. In the Electron preload, swap the pose source from the addon to the WebSocket `pose` messages (same message shape as Phase 3.2), and forward controller state into IWER.

> **CHECKPOINT B.3: Real applet over Plan B.** Same questions as 3.4 and 4.1.

## Risks, debugging and references

**Known risks**

| Risk | Effect | Mitigation |
| --- | --- | --- |
| WiVRn-macOS is new, single-maintainer, "barely tested" for native apps | Phase 0 or 1 blocked | Pin a working release; Plan B |
| Runtime lacks controller input forwarding | No controllers via OpenXR | Plan B input path (Quest Browser WebXR inputs) |
| Electron caps offscreen window size | Lower resolution | Resolution scale; report the cap |
| Chromium compositor paces paints, not the headset | 1 to 3 frames extra latency | Pose prediction + per-frame pose tagging + runtime reprojection |
| IWER assumes symmetric FOV | Wrong stereo depth | Pass runtime matrices through (Phase 3.2 patch) |
| sRGB double-encoding | Washed-out image | Raw-copy render pass (Phase 2.2) |
| Electron shared-texture API shape changes between versions | Build breaks | Pin the Electron version once Phase 2 works |

**Debugging guide for the agent**

- Black headset: check session state transitions in the log, swapchain format, that `xrEndFrame` gets a layer, and that `xrWaitFrame` is not called from two threads.
- Image but not tracked: confirm the poses in the layer views are the located ones, in the same space used for `xrLocateViews`.
- Wrong eye or mirrored: check the half-offset in the blit and whether the IOSurface origin is top-left.
- Stutter: compare paint rate vs runtime frame rate; count stale-surface reuses; check `backgroundThrottling`.
- Page never enters XR: confirm IWER ran in the main world before page scripts and that `requestSession` had a user gesture.
- Always attach the newest `logs/run-*.txt` when reporting a failure to the user.

**References**

- [Electron offscreen rendering](https://www.electronjs.org/docs/latest/tutorial/offscreen-rendering) and [OffscreenSharedTexture](https://www.electronjs.org/docs/latest/api/structures/offscreen-shared-texture)
- [WiVRn for macOS (orchardxr)](https://github.com/orchardxr/wivrn-macos)
- [Immersive Web Emulation Runtime (IWER)](https://github.com/meta-quest/immersive-web-emulation-runtime)
- [Khronos OpenXR-SDK](https://github.com/KhronosGroup/OpenXR-SDK) and the [OpenXR specification](https://registry.khronos.org/OpenXR/specs/1.1/html/xrspec.html) (`XR_KHR_metal_enable`)
- [Chromium device/vr README](https://chromium.googlesource.com/chromium/src/+/HEAD/device/vr/) (why stock Chromium on macOS has no WebXR backend)
- [Meta: Quest Browser remote debugging](https://developers.meta.com/vr/documentation/web/browser-remote-debugging/) (adb reverse, chrome://inspect)
- Apple: `VTCompressionSession`, `CVPixelBufferCreateWithIOSurface`, `MTLDevice newTextureWithDescriptor:iosurface:plane:`

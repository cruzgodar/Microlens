# Phase 1 notes: native OpenXR addon

Completed 2026-12-01. Checkpoints 1.1, 1.2 and 1.3 passed.

## Versions

- Node 22.23.5 (`.node-version`), Electron 45.5.0 (Chromium 156, Node 24.22 inside), node-gyp 13.1.0,
  node-addon-api 8.9.2, esbuild 0.28.2, TypeScript 7.0.2.
- OpenXR-SDK 1.1.65 submodule; loader built by `scripts/build-openxr.sh` as an arm64 dylib (`@rpath`).

## Findings that differ from the plan

- **Active runtime discovery**: WiVRn links `~/.config/openxr/1/active_runtime.json` (the Linux XDG path), but the
  Khronos loader on macOS only reads `/usr/local/share/openxr/1/active_runtime.json`. `app/main.ts` defaults
  `XR_RUNTIME_JSON` to WiVRn's manifest when unset.
- **Terminal temp dir**: a Terminal.app instance launched from Shortcuts gave its shells
  `.../T/com.apple.shortcuts.mac-helper/` from `confstr(_CS_DARWIN_USER_TEMP_DIR)`, so WiVRn's runtime looked for its
  socket in the wrong place. Relaunching Terminal.app fixed it. The app logs the temp dir, whether the socket exists,
  and a hint when it doesn't.
- **Electron headers** pin `MACOSX_DEPLOYMENT_TARGET` 13.0 in `config.gypi` `target_conditions`; `binding.gyp`
  overrides it with its own `target_conditions` (14.2).
- **npm audit**: one high-severity `tar` 7.x advisory via node-gyp (build-time header extraction only); the fix is
  `tar` 8, outside node-gyp 13.1.0's range. Left as is.

## Runtime facts (WiVRn 26.9 on Quest 3)

- System "Meta Quest 3 on WiVRn", PRIMARY_STEREO, recommended 2476 × 2594 per eye (max 4952 × 5188), 3 swapchain
  images, `BGRA8Unorm_sRGB` chosen. LOCAL and STAGE spaces both succeed; STAGE origin is 1.6 m below LOCAL.
- 90 fps steady, 0 dropped; `xrWaitFrame` blocks ~11 ms with trivial rendering.
- Removing the headset: FOCUSED → VISIBLE → SYNCHRONIZED; re-donning returns to FOCUSED. While the headset is
  asleep, view poses are invalid, so frames go out without a layer (logged as "without image").
- Metal: commit the command buffer, then release the swapchain image without waiting (same as hello_xr).
- Quit (Cmd-Q / Ctrl-C): `xrRequestExitSession` → STOPPING → `xrEndSession` → EXITING → teardown in ~25 ms.

## Checkpoint 1.3 run

70 s in the headset: cube world-locked, scale right, axes as expected. Head position ranged x −0.31…0.59,
y −0.69…0.19, z −0.31…0.43 m.

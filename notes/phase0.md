# Phase 0 notes: WiVRn-macOS runtime validation

Researched 2026-12-01 against orchardxr/wivrn-macos v26.9.5 (released 2026-10-31).

## WiVRn-macOS summary

- **Versions**: server is WiVRn 26.9 (protocol hash `fc26e619b7ab80f8`). The headset client must be **26.9**.
  Upstream WiVRn's latest is 26.11 (2026-11-28), so a Meta Store install will likely be too new. We sideload
  `WiVRn-release.apk` from WiVRn/WiVRn v26.9 instead (package `org.meumeu.wivrn.github`).
- **macOS**: Apple Silicon, macOS 14.2+ (developed on macOS 27; this Mac runs 27.2.1).
- **Install**: `WiVRn-26.9.5.zip` → `/Applications/WiVRn.app`, ad-hoc signed, quarantine removed with `xattr`.
  The app starts the server and a private D-Bus; logs are in `~/Library/Logs/WiVRn/`.
- **Runtime discovery**: once a headset connects, the server sets itself as the active OpenXR runtime. Per app:
  `XR_RUNTIME_JSON=/Applications/WiVRn.app/Contents/Resources/openxr/1/openxr_wivrn.json`. Apps must run in the
  same login session as the server (Mach bootstrap IPC), not over ssh.
- **Wired**: the README describes Wi-Fi + Bonjour only. Upstream's wired procedure applies (TCP 9757):
  `adb reverse tcp:9757 tcp:9757`, then
  `adb shell am start -a android.intent.action.VIEW -d "wivrn+tcp://localhost" org.meumeu.wivrn.github`.
  The fork's TODO records USB use with a Quest 3S, plus one open bug: the first session sometimes drops at
  `FOCUSED` (control socket reset while sending the app list); a retry worked.
- **Limitations**: no headset microphone, no `wivrnctl`, dashboard USB/APK pages untested, HEVC/H.264 only,
  native macOS OpenXR apps "barely tested", not notarized.
- **"No input forwarding"**: per `docs/wivrn.md`, this is the `uinput` stub (forwarding headset keyboard/mouse into
  the host OS), not OpenXR controller input. Controller poses go through the Monado driver and may still work.
  Checkpoint 0.3 confirms this.

## Test app

- WiVRn-macOS builds `tests/metal-xr/xr_metal` but doesn't ship it in the release, and it only draws head-locked
  colors (no world-locked scene, no controllers). The fork's own docs test with Khronos `hello_xr`.
- So we use `hello_xr` from OpenXR-SDK-Source `release-1.1.65`, built in `build/phase0/` with `-g Metal`. It draws
  world-locked cubes in several reference spaces plus a cube on each controller.
- Xcode 27 doesn't install the Metal shader toolchain by default, and CMake's `FindMetalTools` then disables Metal.
  hello_xr compiles its shaders at runtime (`newLibrary` from source), so we pass `/usr/bin/true` for
  `MetalTools_METAL_EXECUTABLE` / `MetalTools_METALLIB_EXECUTABLE`. Phase 1 won't need offline Metal shaders either.

## Observed (Checkpoint 0.1 and hello_xr preflight)

- Wired link works with the sideloaded 26.9 client over `adb reverse`; headset pose latency 0.8 to 1.6 ms.
- Runtime `WiVRn v26.9`, system "Meta Quest 3 on WiVRn", PRIMARY_STEREO only, FOV mutable.
- Recommended view size **2476 × 2594 per eye** (Phase 2 side-by-side window: 4952 × 2594). Max swapchain 16384².
- Metal swapchain formats (MTLPixelFormat): 110 115 71 81 70 80; includes `BGRA8Unorm_sRGB` (81). No depth formats.
- The server reports Touch Plus controller interaction profiles at session start.
- hello_xr reached `FOCUSED` and exited cleanly (exit 0) on Enter.
- Quest USB debugging prompt: the "allow access to files" notification is unrelated; the debugging dialog appeared
  only after resetting developer mode / rebooting with the cable in. The adb key was regenerated (old one in
  `~/.android/backup-2026-12-01/`).

## Checkpoint 0.2 (passed)

- hello_xr (Metal) in the headset: stereo, world-locked, latency felt fine.
- Server stats over USB: 90.0 fps per eye stream, HEVC encode p50 2.7 ms, network p50 0.7 ms, present>decoded
  p50 ~8 ms / p95 ~10 ms, render>display ~17.7 ms, 0 late frames, 0 IDR.

## Checkpoint 0.3 (passed)

- Controller grip poses track both hands; trigger input reaches the app. So the README's "no input forwarding" does
  not affect OpenXR controllers, and Phase 4 can use the runtime's input (no Plan B needed for input).
- The runtime binds `/interaction_profiles/oculus/touch_controller` (squeeze, menu, grip pose, haptic) and reports
  Touch Plus devices. When the controllers go idle it switches to `XR_EXT_hand_interaction` and the Touch bindings
  become "bound to nothing" until they wake; Phase 4 must handle `inputsourceschange` both ways.

## Runtime discovery gotcha

Monado's IPC socket lives in `confstr(_CS_DARWIN_USER_TEMP_DIR)` + `wivrn/comp_ipc` (fork patch
`monado/0010-u-file-runtime-dir-on-osx`), not `$TMPDIR`. In one Claude desktop Terminal panel tab that call returned
`.../T/com.apple.shortcuts.mac-helper/`, so the client failed with `XR_ERROR_RUNTIME_UNAVAILABLE` even with
`TMPDIR` overridden. A fresh tab returned the normal `.../T/` and worked. Root cause not yet found; recheck before
Phase 1, since the Electron app discovers the runtime the same way.

## Rebuild

```sh
cd build/phase0/OpenXR-SDK-Source
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 -DBUILD_TESTS=ON \
	-DMetalTools_METAL_EXECUTABLE=/usr/bin/true -DMetalTools_METALLIB_EXECUTABLE=/usr/bin/true
cmake --build build --target hello_xr -j 10
```

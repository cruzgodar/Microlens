# Microlens

A Mac web browser that shows WebXR sites on a Meta Quest 3, streamed from the Mac over USB.

## How it works

Microlens is an Electron browser with a native macOS toolbar. Pages render on the Mac's GPU in a hidden Chromium window. Chromium has no WebXR backend on macOS, so Microlens injects [IWER](https://github.com/meta-quest/immersive-web-emulation-runtime) into each page as its WebXR runtime. When a site enters VR, a native addon starts an OpenXR session with [WiVRn](https://github.com/orchardxr/wivrn-macos). Each frame, the addon sends the headset and controller poses to the page. The page draws both eyes into its canvas. The addon then copies Chromium's painted IOSurface straight into the OpenXR swapchain, with no CPU round trip. WiVRn encodes the frames and streams them to the Quest, which only decodes the video and reprojects it to the current head pose. Outside VR, Microlens is an ordinary browser, and the toolbar shows whether the headset is ready.

## Requirements

- An Apple Silicon Mac running macOS 26 or later
- A Meta Quest 3 with a USB-C data cable
- [WiVRn for macOS](https://github.com/orchardxr/wivrn-macos), and the WiVRn app of the same version on the headset
- Optional: adb, for connecting over USB without touching the headset (`brew install android-platform-tools`)

## Setting up WiVRn

1. **On the Mac:** download the latest release of [WiVRn for macOS](https://github.com/orchardxr/wivrn-macos/releases). Move `WiVRn.app` to `/Applications`, where Microlens looks for it, and open it once. Microlens starts it from then on.
2. **On the Quest:** put the headset in developer mode (in the Meta Horizon phone app, under Devices → Headset settings → Developer mode). Then plug it into the Mac, and allow USB debugging when the headset asks.
3. **Install the matching client.** The WiVRn app on the headset must be exactly the same version as the WiVRn server in WiVRn for macOS (shown in its About window). The Meta Store version is often newer, so sideload the matching `WiVRn-release.apk` from [WiVRn's releases](https://github.com/WiVRn/WiVRn/releases):
   ```bash
   adb install WiVRn-release.apk
   ```
4. **Connect.** Open Microlens and put the headset on. Over USB with adb installed, Microlens connects on its own. It forwards WiVRn's port (`adb reverse tcp:9757 tcp:9757`) and opens the WiVRn app on the headset. The toolbar then shows **Headset Ready**. If it shows **Connect Headset** instead, click it. Without adb, open the WiVRn app on the headset yourself and pick your Mac. That connects over Wi-Fi.
5. **Enter VR.** Open a WebXR site and press its Enter VR button.

## Building from source

Needs Node 22 (see `.node-version`), Xcode 26 or later, and CMake.

```bash
git submodule update --init
npm install
npm run build
npm run run
```

`npm run package` builds `out/Microlens-darwin-arm64/Microlens.app` and a zip of it. If the keychain has a Developer ID Application certificate and a notarytool profile named `microlens`, the app is also signed and notarized. See [scripts/sign.mjs](scripts/sign.mjs).

## License

MIT. See [LICENSE](LICENSE). The app bundles third-party software under its own licenses, listed in `ThirdPartyNotices.txt` in its Resources folder.

# Microlens

<a href="https://github.com/cruzgodar/Microlens/releases/latest/download/Microlens.zip"><img src="https://raw.githubusercontent.com/cruzgodar/Microlens/refs/heads/main/resources/Download.png" width="200" alt="Download for macOS"/></a>

Microlens is a small, free app for viewing WebXR content on a Mac with a headset connected over USB. It runs a minimal web browser that vends itself as WebXR-capable, and entering VR on a site automatically connects to the headset and begins the session.

Limitations of Electron mean that the webpage unfortunately cannot be interacted with during a VR session (this is usually not a problem, but if there are settings on the page, it means another person can't change them while you're in VR). Instead, during a session, the headset view is shown in place of the webpage.

AI disclosure: while I've put a lot of care into the design and performance of Microlens, it is entirely vibecoded (outside of this readme and the icon). Consider yourself forewarned!

## Requirements

- An Apple Silicon Mac on macOS 26 or later
- [WiVRn](https://github.com/orchardxr/wivrn-macos), and the WiVRn app of the same version on the headset
- A headset compatible with WiVRn, connected over USB. I've tested Microlens with the Meta Quest 3 only, but in theory it should be compatible with other headsets.
- `adb`, for connecting over USB.

## Setup

1. Download [WiVRn for macOS](https://github.com/orchardxr/wivrn-macos/releases), put it in `/Applications`, and open it once. Microlens will start it automatically after that.
2. Download `adb` by running `brew install android-platform-tools`.
3. Set your headset to allow USB debugging. You will likely need to put your headset into developer mode.
   - On the Quest 3, install the the Meta Horizon phone app, go to Devices → Headset settings → Developer mode, plug the headset into the Mac, and allow USB debugging when the headset asks. (You can delete the phone app after that!)
4. Install the matching WiVRn client on the headset, which must be *exactly* the same version as the WiVRn app on macOS. This is most easily accomplished by sideloading the matching `WiVRn-release.apk` from [WiVRn's releases](https://github.com/WiVRn/WiVRn/releases).
   - On the Quest 3, run `adb install WiVRn-release.apk` with the headset plugged in.
5. Open Microlens. WiVRn will launch automatically, and if the headset is correctly connected over USB, the status in the top-right will show "Headset Not Worn". Put on the headset, and the status should change to a button to connect to it.
6. Either click that button, or just navigate to a WebXR site (e.g. [this one](https://cruzgodar.com/applets/kaleidoscopic-ifs-fractals)) and enter VR in it. That will connect to the headset automatically.

## How it works

Microlens uses Electron for its browser, which is based on Chromium. However, Chromium has no WebXR support on macOS, so Microlens injects the [Immersive Web Emulation Runtime](https://github.com/meta-quest/immersive-web-emulation-runtime) into each page. When a site enters VR, it starts an OpenXR session with [WiVRn](https://github.com/orchardxr/wivrn-macos). Microlens sends the headset and controller poses to the page, which renders with its WebXR code, and then that rendered content is copied directly into the OpenXR pipeline. WiVRn encodes the frames and streams them to the headset, which decodes the video and reprojects it to the current head pose.

## License

MIT. See [LICENSE](LICENSE). The app bundles third-party software under its own licenses, listed in `ThirdPartyNotices.txt` in its Resources folder.

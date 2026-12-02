# Phase 2 notes: Electron frames into the swapchain

## Electron 45.5.0 offscreen shared-texture API (as found)

- `webPreferences.offscreen` is an object: `{ useSharedTexture, sharedTexturePixelFormat ("argb" default |
  "rgbaf16" | "nv12"), deviceScaleFactor }`. All three are marked experimental.
- `paint` listener: `(details: Event<{ texture?: OffscreenSharedTexture }>, dirtyRect, image)`.
- `texture.textureInfo`: `widgetType`, `pixelFormat` ("bgra" here), `codedSize`, `colorSpace`, `visibleRect`,
  `contentRect`, `timestamp` (µs since capture start), `metadata` (`frameCount`, `captureUpdateRect`,
  `sourceSize`, ...), and `handle`.
- **Differs from the plan**: the handle is `textureInfo.handle.ioSurface`, a `Buffer` holding the raw
  `IOSurfaceRef` pointer (8 bytes), valid only in the main process. There is no `sharedTextureHandle` field and
  no Mach port, so no `IOSurfaceLookupFromMachPort`; the addon (same process) reads the pointer directly.
  `frameCount` is in `metadata`, not on `textureInfo`.
- `setFrameRate` is limited to 1–240 only when `useSharedTexture` is false.

## Checkpoint 2.1 measurements (my run)

- Window 4952 × 2594 (2 × 2476 × 2594) with `enableLargerThanScreen: true`: **not capped**; page viewport
  4952 × 2594 CSS px at `devicePixelRatio` 1.
- 90.0 paints/s with `setFrameRate(90)`, `frameCount` contiguous, every paint full-frame dirty (test page
  redraws everything each frame).
- Surface: `BGRA` IOSurface, 4952 × 2594, 19840 bytes/row (padded from 19808), single plane, color space
  bt709 primaries / sRGB transfer / full range. So the bytes are already sRGB-encoded: Phase 2.2 must copy raw
  values into the `BGRA8Unorm_sRGB` swapchain, not re-encode.

## Phase 2.2: IOSurface to swapchain

- The paint handler calls `addon.submitSurface(handle, frameCount)`, which `CFRetain`s the IOSurface (and bumps its
  use count) into a 3-slot ring, then releases Electron's texture immediately, as the plan says.
- The OpenXR thread takes the newest surface each frame (older ones released), wraps it with
  `newTextureWithDescriptor:iosurface:plane:` using the **swapchain's** format (`BGRA8Unorm_sRGB`, same bytes as
  the surface's `BGRA`), and blit-copies each half into that eye's image. Matching formats mean the blit copies
  raw values, so no render pass is needed. Swapchains now also have `TRANSFER_DST` usage.
- No new surface since the last frame: the previous one is copied again (counted as stale). Until the first paint
  arrives, the pose test scene is shown.
- Copy self-test on the stereo-colors page (frame 10+): red (255,0,0), blue (0,0,255) and mid-gray
  (128,128,128) arrive unchanged; double sRGB encoding would have read ~188 for the gray.
- Open risk: Electron's texture is released right after retaining the surface. If Chromium reuses that IOSurface
  for a later frame before the copy runs, the headset would show tearing. Watch for it at Checkpoint 2.2.

## Checkpoint 2.2 run (user, headset on)

Colors, counters and the gray strip looked right, no tearing. Log: ~90 paints/s received, every headset frame had a
page surface, 0–18 stale reuses per second (paint/frame phase drift, not missing paints), surface age at submit
avg ~9–10 ms.

## Phase 2.3: throughput

`test-pages/heavy-shader.html?loops=N`: full-window WebGL2 fragment shader, N iterations per pixel, logs its rAF
rate. `--url=` now accepts file paths with a query. My runs at 4952 × 2594 (headset asleep, so no submit stats):

| loops | page rAF | paints received |
| --- | --- | --- |
| 100 | 90.0 | 90 |
| 400 | 38.5 | 38.6 |
| 1000 | 14.8 | 14.9 |
| 2000 | 7.4 | 7.3 |

Paints track rAF exactly: the Electron → addon path adds no loss; the page's GPU cost at 12.8 Mpx per frame is
the limit. Per-pixel cost scales linearly, so resolution scale (Phase 6) is the main lever for heavy applets.

## Checkpoint 2.3 (passed): user's heavy applet

`mandelbulb` applet from the user's dev server (port 5500), non-XR mode, full 4952 × 2594, headset on. Over 63 s:
paints avg 89.6/s (min 64.7, during load), stale reuses avg 2.8/s, surface age at submit avg 6.5 ms. Activity
Monitor GPU ~35%. A typical line: 90.3 paints/s, 91 frames with a page surface, 4 stale, age 5.3 ms.

**Agreed target: 90 paints/s at 100% resolution.** Met with headroom on this applet.

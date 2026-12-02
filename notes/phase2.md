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

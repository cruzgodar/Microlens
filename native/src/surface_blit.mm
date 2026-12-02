// IOSurfaces from Electron's offscreen shared textures. Phase 2.1: inspection only; the copy into the swapchain
// comes in Phase 2.2.
#include "surface_blit.h"

SurfaceInfo inspectSurface(IOSurfaceRef surface)
{
	SurfaceInfo info;
	info.id = IOSurfaceGetID(surface);
	info.width = IOSurfaceGetWidth(surface);
	info.height = IOSurfaceGetHeight(surface);
	info.bytesPerRow = IOSurfaceGetBytesPerRow(surface);
	info.planes = IOSurfaceGetPlaneCount(surface);
	info.inUse = IOSurfaceIsInUse(surface);

	OSType f = IOSurfaceGetPixelFormat(surface);
	char fourcc[5] = { (char)(f >> 24), (char)(f >> 16), (char)(f >> 8), (char)f, 0 };
	info.pixelFormat = fourcc;
	return info;
}

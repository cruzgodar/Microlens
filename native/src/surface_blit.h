// IOSurfaces from Electron's offscreen shared textures. Phase 2.1: inspection only.
#pragma once

#include <IOSurface/IOSurfaceRef.h>

#include <string>

struct SurfaceInfo
{
	uint32_t id = 0;
	size_t width = 0;
	size_t height = 0;
	size_t bytesPerRow = 0;
	size_t planes = 0;
	std::string pixelFormat; // fourcc, e.g. "BGRA"
	bool inUse = false;
};

SurfaceInfo inspectSurface(IOSurfaceRef surface);

// IOSurfaces from Electron's offscreen shared textures and the copy into the per-eye swapchain images.
#import <Metal/Metal.h>

#include "surface_blit.h"

#include <algorithm>
#include <deque>
#include <mutex>

namespace
{
	const size_t ringSize = 3;

	std::mutex g_ringMutex;
	std::deque<SurfaceFrame> g_ring; // guarded by g_ringMutex
	uint64_t g_pushCount = 0;        // guarded by g_ringMutex
	uint64_t g_lastPushTag = 0;      // guarded by g_ringMutex
	bool g_lastPushTagged = false;   // guarded by g_ringMutex
	SurfaceFrame g_current;          // OpenXR thread only
	IOSurfaceRef g_newest = nullptr; // guarded by g_ringMutex; retained, for the shell's preview

	void retain(IOSurfaceRef s)
	{
		CFRetain(s);
		IOSurfaceIncrementUseCount(s);
	}

	void release(IOSurfaceRef s)
	{
		IOSurfaceDecrementUseCount(s);
		CFRelease(s);
	}
}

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

void surfacePush(IOSurfaceRef surface, uint64_t frameCount)
{
	retain(surface);
	uint64_t tag = 0;
	bool tagged = surfaceReadTag(surface, tag);
	IOSurfaceRef dropped = nullptr;
	IOSurfaceRef previousNewest = nullptr;
	{
		std::lock_guard<std::mutex> lock(g_ringMutex);
		g_pushCount++;
		g_lastPushTag = tag;
		g_lastPushTagged = tagged;
		g_ring.push_back({ surface, g_pushCount, frameCount, std::chrono::steady_clock::now() });
		if (g_ring.size() > ringSize)
		{
			dropped = g_ring.front().surface;
			g_ring.pop_front();
		}

		retain(surface);
		previousNewest = g_newest;
		g_newest = surface;
	}

	if (previousNewest)
	{
		release(previousNewest);
	}

	if (dropped)
	{
		release(dropped);
	}
}

bool surfacePreview(size_t maxWidth, uint64_t lastPush, SurfacePreview& out)
{
	IOSurfaceRef surface = nullptr;
	uint64_t push = 0;
	{
		std::lock_guard<std::mutex> lock(g_ringMutex);
		if (!g_newest || g_pushCount == lastPush)
		{
			return false;
		}

		surface = g_newest;
		push = g_pushCount;
		retain(surface);
	}

	bool ok = IOSurfaceGetPixelFormat(surface) == 'BGRA' && IOSurfaceLock(surface, kIOSurfaceLockReadOnly, nullptr) == kIOReturnSuccess;
	if (ok)
	{
		size_t sw = IOSurfaceGetWidth(surface);
		size_t sh = IOSurfaceGetHeight(surface);
		size_t stride = IOSurfaceGetBytesPerRow(surface);
		const uint8_t* base = static_cast<const uint8_t*>(IOSurfaceGetBaseAddress(surface));
		size_t w = std::max<size_t>(1, std::min(maxWidth, sw));
		size_t h = std::max<size_t>(1, sh * w / std::max<size_t>(1, sw));
		out.width = w;
		out.height = h;
		out.sourceWidth = sw;
		out.sourceHeight = sh;
		out.push = push;
		out.pixels.resize(w * h * 4);
		for (size_t y = 0; y < h; y++)
		{
			const uint8_t* row = base + (y * sh / h) * stride;
			uint32_t* dst = reinterpret_cast<uint32_t*>(out.pixels.data() + y * w * 4);
			for (size_t x = 0; x < w; x++)
			{
				dst[x] = *reinterpret_cast<const uint32_t*>(row + (x * sw / w) * 4);
			}
		}

		IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr);
	}

	release(surface);
	return ok;
}

bool surfaceAcquire(SurfaceFrame& out, bool& fresh)
{
	std::deque<SurfaceFrame> taken;
	{
		std::lock_guard<std::mutex> lock(g_ringMutex);
		taken.swap(g_ring);
	}

	fresh = !taken.empty();
	if (fresh)
	{
		if (g_current.surface)
		{
			release(g_current.surface);
		}

		g_current = taken.back();
		taken.pop_back();
		for (SurfaceFrame& f : taken)
		{
			release(f.surface);
		}
	}

	out = g_current;
	return g_current.surface != nullptr;
}

bool surfaceLatestTag(uint64_t& tag)
{
	std::lock_guard<std::mutex> lock(g_ringMutex);
	tag = g_lastPushTag;
	return g_lastPushTagged;
}

uint64_t surfacePushCount()
{
	std::lock_guard<std::mutex> lock(g_ringMutex);
	return g_pushCount;
}

void surfaceReset()
{
	std::deque<SurfaceFrame> taken;
	IOSurfaceRef newest = nullptr;
	{
		std::lock_guard<std::mutex> lock(g_ringMutex);
		taken.swap(g_ring);
		std::swap(newest, g_newest);
	}

	if (newest)
	{
		release(newest);
	}

	for (SurfaceFrame& f : taken)
	{
		release(f.surface);
	}

	if (g_current.surface)
	{
		release(g_current.surface);
		g_current = SurfaceFrame {};
	}
}

std::string surfaceBlit(id<MTLDevice> device, id<MTLCommandBuffer> cb, IOSurfaceRef surface, id<MTLTexture> left,
	id<MTLTexture> right, MTLSize& copied)
{
	if (IOSurfaceGetPixelFormat(surface) != 'BGRA')
	{
		return "surface is not BGRA";
	}

	if (left.pixelFormat != MTLPixelFormatBGRA8Unorm_sRGB && left.pixelFormat != MTLPixelFormatBGRA8Unorm)
	{
		return "swapchain format is not BGRA8 (needs a render-pass copy instead of a blit)";
	}

	NSUInteger width = IOSurfaceGetWidth(surface);
	NSUInteger height = IOSurfaceGetHeight(surface);
	MTLTextureDescriptor* d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:left.pixelFormat
																			  width:width
																			 height:height
																		  mipmapped:NO];
	d.usage = MTLTextureUsageShaderRead;
	d.storageMode = MTLStorageModeShared;
	id<MTLTexture> src = [device newTextureWithDescriptor:d iosurface:surface plane:0];
	if (!src)
	{
		return "newTextureWithDescriptor:iosurface: failed";
	}

	id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
	id<MTLTexture> eyes[2] = { left, right };
	NSUInteger half = width / 2;
	copied = MTLSizeMake(std::min((NSUInteger)left.width, half), std::min((NSUInteger)left.height, height), 1);
	for (NSUInteger i = 0; i < 2; i++)
	{
		NSUInteger x = i * half;
		NSUInteger w = std::min((NSUInteger)eyes[i].width, half);
		NSUInteger h = std::min((NSUInteger)eyes[i].height, height);
		[blit copyFromTexture:src
				  sourceSlice:0
				  sourceLevel:0
				 sourceOrigin:MTLOriginMake(x, 0, 0)
				   sourceSize:MTLSizeMake(w, h, 1)
					toTexture:eyes[i]
			 destinationSlice:0
			 destinationLevel:0
			destinationOrigin:MTLOriginMake(0, 0, 0)];
	}

	[blit endEncoding];
	return "";
}

std::string surfaceCopySelfTest(IOSurfaceRef surface)
{
	id<MTLDevice> device = MTLCreateSystemDefaultDevice();
	id<MTLCommandQueue> queue = [device newCommandQueue];
	NSUInteger eyeWidth = IOSurfaceGetWidth(surface) / 2;
	NSUInteger eyeHeight = IOSurfaceGetHeight(surface);
	MTLTextureDescriptor* d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm_sRGB
																			  width:eyeWidth
																			 height:eyeHeight
																		  mipmapped:NO];
	d.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
	d.storageMode = MTLStorageModeShared;
	id<MTLTexture> eyes[2] = { [device newTextureWithDescriptor:d], [device newTextureWithDescriptor:d] };

	id<MTLCommandBuffer> cb = [queue commandBuffer];
	MTLSize copied;
	std::string error = surfaceBlit(device, cb, surface, eyes[0], eyes[1], copied);
	if (!error.empty())
	{
		return "FAILED: " + error;
	}

	[cb commit];
	[cb waitUntilCompleted];

	// Upper area of each half (red / blue) and the gray strip at the bottom.
	struct Probe
	{
		int eye;
		NSUInteger x;
		NSUInteger y;
		int r;
		int g;
		int b;
		const char* name;
	};
	const Probe probes[4] = {
		{ 0, eyeWidth * 3 / 4, 150, 255, 0, 0, "left red" },
		{ 1, eyeWidth * 3 / 4, 150, 0, 0, 255, "right blue" },
		{ 0, eyeWidth / 2, eyeHeight - 30, 128, 128, 128, "left gray" },
		{ 1, eyeWidth / 2, eyeHeight - 30, 128, 128, 128, "right gray" },
	};

	std::string result;
	bool allOk = true;
	for (const Probe& p : probes)
	{
		uint8_t px[4] = {};
		[eyes[p.eye] getBytes:px bytesPerRow:eyeWidth * 4 fromRegion:MTLRegionMake2D(p.x, p.y, 1, 1) mipmapLevel:0];
		int r = px[2];
		int g = px[1];
		int b = px[0];
		bool ok = std::abs(r - p.r) <= 3 && std::abs(g - p.g) <= 3 && std::abs(b - p.b) <= 3;
		allOk &= ok;
		char buf[96];
		snprintf(buf, sizeof(buf), "%s%s (%d,%d,%d)%s", result.empty() ? "" : ", ", p.name, r, g, b, ok ? "" : " MISMATCH");
		result += buf;
	}

	return std::string(allOk ? "ok: " : "FAILED: ") + result;
}

std::vector<std::array<int, 3>> surfaceProbe(IOSurfaceRef surface, const std::vector<std::array<int, 2>>& points)
{
	std::vector<std::array<int, 3>> out;
	if (IOSurfaceLock(surface, kIOSurfaceLockReadOnly, nullptr) != kIOReturnSuccess)
	{
		return out;
	}

	const uint8_t* base = static_cast<const uint8_t*>(IOSurfaceGetBaseAddress(surface));
	size_t stride = IOSurfaceGetBytesPerRow(surface);
	int w = (int)IOSurfaceGetWidth(surface);
	int h = (int)IOSurfaceGetHeight(surface);
	for (const std::array<int, 2>& p : points)
	{
		int x = std::clamp(p[0], 0, w - 1);
		int y = std::clamp(p[1], 0, h - 1);
		const uint8_t* px = base + (size_t)y * stride + (size_t)x * 4;
		out.push_back({ px[2], px[1], px[0] });
	}

	IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr);
	return out;
}

namespace
{
	const int tagBits = 40;
}

bool surfaceLooksBlack(IOSurfaceRef surface)
{
	if (IOSurfaceLock(surface, kIOSurfaceLockReadOnly, nullptr) != kIOReturnSuccess)
	{
		return false;
	}

	const uint8_t* base = static_cast<const uint8_t*>(IOSurfaceGetBaseAddress(surface));
	size_t stride = IOSurfaceGetBytesPerRow(surface);
	size_t w = IOSurfaceGetWidth(surface);
	size_t h = IOSurfaceGetHeight(surface);
	bool black = true;
	for (int eye = 0; eye < 2 && black; eye++)
	{
		for (int i = 1; i <= 5 && black; i++)
		{
			for (int j = 1; j <= 5 && black; j++)
			{
				size_t x = (size_t)eye * (w / 2) + (w / 2) * (size_t)i / 6;
				size_t y = h * (size_t)j / 6;
				const uint8_t* px = base + y * stride + x * 4;
				black = px[0] <= 2 && px[1] <= 2 && px[2] <= 2;
			}
		}
	}

	IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr);
	return black;
}

std::string surfaceDescribeTag(IOSurfaceRef surface)
{
	if (IOSurfaceLock(surface, kIOSurfaceLockReadOnly, nullptr) != kIOReturnSuccess)
	{
		return "lock failed";
	}

	const uint8_t* row = static_cast<const uint8_t*>(IOSurfaceGetBaseAddress(surface))
		+ (IOSurfaceGetHeight(surface) - 1) * IOSurfaceGetBytesPerRow(surface);
	std::string out;
	for (int i = 0; i < 12; i++)
	{
		const uint8_t* px = row + i * 4;
		char buf[32];
		snprintf(buf, sizeof(buf), "%s(%d,%d,%d)", i == 0 ? "" : " ", px[2], px[1], px[0]);
		out += buf;
	}

	IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr);
	return out + " ...";
}

bool surfaceReadTag(IOSurfaceRef surface, uint64_t& id)
{
	if (IOSurfaceGetWidth(surface) < (size_t)tagBits || IOSurfaceLock(surface, kIOSurfaceLockReadOnly, nullptr) != kIOReturnSuccess)
	{
		return false;
	}

	const uint8_t* row = static_cast<const uint8_t*>(IOSurfaceGetBaseAddress(surface))
		+ (IOSurfaceGetHeight(surface) - 1) * IOSurfaceGetBytesPerRow(surface);
	bool ok = true;
	uint64_t bits = 0;
	for (int i = 0; i < tagBits && ok; i++)
	{
		const uint8_t* px = row + i * 4; // BGRA
		bool black = px[0] < 48 && px[1] < 48 && px[2] < 48;
		bool white = px[0] > 207 && px[1] > 207 && px[2] > 207;
		ok = black || white;
		bits |= (uint64_t)(white ? 1 : 0) << i;
	}

	IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr);
	if (!ok)
	{
		return false;
	}

	uint32_t low = (uint32_t)(bits & 0xffffffffu);
	uint8_t checksum = (uint8_t)((low & 255) ^ ((low >> 8) & 255) ^ ((low >> 16) & 255) ^ ((low >> 24) & 255) ^ 0xa5);
	if ((uint8_t)(bits >> 32) != checksum)
	{
		return false;
	}

	id = low;
	return true;
}

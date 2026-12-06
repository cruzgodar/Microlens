// IOSurfaces from Electron's offscreen shared textures and the copy into the per-eye swapchain images.
#import <Metal/Metal.h>

#include "surface_blit.h"

#include <algorithm>
#include <atomic>
#include <functional>
#include <condition_variable>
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
	std::vector<SurfaceArrival> g_arrivals; // guarded by g_ringMutex; tagged pushes not yet taken
	std::condition_variable g_pushed;
	SurfaceFrame g_current;          // OpenXR thread only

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

	// Electron's surface is only ours until the paint handler releases its texture; Chromium may then draw a later
	// frame into it. So each paint is copied into one of these first (JS thread only), and the ring holds the copies.
	// A copy is reused once nothing holds it: not in the ring, not the current frame, not being shown (all keep its
	// use count up), least recently filled first.
	const size_t maxOwn = 8;
	struct OwnSurface
	{
		IOSurfaceRef surface = nullptr;
		uint64_t filled = 0;
		id<MTLTexture> texture = nil;
	};
	std::vector<OwnSurface> g_own;

	// Wrapping an IOSurface in a texture costs ~0.5 ms at VR sizes, and Chromium paints into a few surfaces in turn, so
	// their textures are kept (a texture retains its surface but leaves the use count alone).
	const size_t maxPaintTextures = 6;
	struct PaintTexture
	{
		IOSurfaceRef surface = nullptr;
		id<MTLTexture> texture = nil;
		uint64_t used = 0;
	};
	std::vector<PaintTexture> g_paintTextures;
	uint64_t g_paintUses = 0;
	uint64_t g_fills = 0;
	id<MTLDevice> g_copyDevice = nil;
	id<MTLCommandQueue> g_copyQueue = nil;
	std::atomic<uint64_t> g_copyCount { 0 };
	std::atomic<uint64_t> g_copyFallbacks { 0 };
	std::atomic<uint64_t> g_copyMicros { 0 };
	std::atomic<uint64_t> g_copyMaxMicros { 0 };

	id<MTLTexture> wrapBGRA(IOSurfaceRef surface, MTLTextureUsage usage)
	{
		MTLTextureDescriptor* d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
			width:IOSurfaceGetWidth(surface) height:IOSurfaceGetHeight(surface) mipmapped:NO];
		d.usage = usage;
		d.storageMode = MTLStorageModeShared;
		return [g_copyDevice newTextureWithDescriptor:d iosurface:surface plane:0];
	}

	id<MTLTexture> paintTexture(IOSurfaceRef surface)
	{
		size_t w = IOSurfaceGetWidth(surface);
		size_t h = IOSurfaceGetHeight(surface);
		PaintTexture* oldest = nullptr;
		for (size_t i = g_paintTextures.size(); i-- > 0;)
		{
			PaintTexture& p = g_paintTextures[i];
			if (p.surface == surface)
			{
				p.used = ++g_paintUses;
				return p.texture;
			}

			// Another size: the window was resized, so it won't paint there again.
			if (IOSurfaceGetWidth(p.surface) != w || IOSurfaceGetHeight(p.surface) != h)
			{
				g_paintTextures.erase(g_paintTextures.begin() + i);
			}
		}

		for (PaintTexture& p : g_paintTextures)
		{
			if (!oldest || p.used < oldest->used)
			{
				oldest = &p;
			}
		}

		id<MTLTexture> texture = wrapBGRA(surface, MTLTextureUsageShaderRead);
		if (!texture)
		{
			return nil;
		}

		if (g_paintTextures.size() >= maxPaintTextures && oldest)
		{
			*oldest = { surface, texture, ++g_paintUses };
		}

		else
		{
			g_paintTextures.push_back({ surface, texture, ++g_paintUses });
		}

		return texture;
	}

	IOSurfaceRef ownSurfaceLike(IOSurfaceRef like, __strong id<MTLTexture>& texture)
	{
		size_t w = IOSurfaceGetWidth(like);
		size_t h = IOSurfaceGetHeight(like);

		// Drop free copies of another size (the window was resized).
		for (size_t i = g_own.size(); i-- > 0;)
		{
			IOSurfaceRef s = g_own[i].surface;
			if ((IOSurfaceGetWidth(s) != w || IOSurfaceGetHeight(s) != h) && !IOSurfaceIsInUse(s))
			{
				CFRelease(s);
				g_own.erase(g_own.begin() + i);
			}
		}

		OwnSurface* best = nullptr;
		for (OwnSurface& o : g_own)
		{
			if (IOSurfaceGetWidth(o.surface) == w && IOSurfaceGetHeight(o.surface) == h && !IOSurfaceIsInUse(o.surface)
				&& (!best || o.filled < best->filled))
			{
				best = &o;
			}
		}

		if (!best && g_own.size() < maxOwn)
		{
			NSDictionary* props = @{
				(id)kIOSurfaceWidth: @(w),
				(id)kIOSurfaceHeight: @(h),
				(id)kIOSurfaceBytesPerElement: @4,
				(id)kIOSurfacePixelFormat: @((uint32_t)'BGRA'),
			};
			IOSurfaceRef s = IOSurfaceCreate((__bridge CFDictionaryRef)props);
			if (!s)
			{
				return nullptr;
			}

			CFTypeRef colorSpace = IOSurfaceCopyValue(like, kIOSurfaceColorSpace);
			if (colorSpace)
			{
				IOSurfaceSetValue(s, kIOSurfaceColorSpace, colorSpace);
				CFRelease(colorSpace);
			}

			id<MTLTexture> ownTexture = wrapBGRA(s, MTLTextureUsageShaderWrite);
			if (!ownTexture)
			{
				CFRelease(s);
				return nullptr;
			}

			g_own.push_back({ s, 0, ownTexture });
			best = &g_own.back();
		}

		if (!best)
		{
			return nullptr;
		}

		best->filled = ++g_fills;
		texture = best->texture;
		return best->surface;
	}

	void recordCopy(std::chrono::steady_clock::time_point start)
	{
		uint64_t micros = (uint64_t)std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now() - start).count();
		g_copyCount++;
		g_copyMicros += micros;
		uint64_t max = g_copyMaxMicros.load();
		while (micros > max && !g_copyMaxMicros.compare_exchange_weak(max, micros))
		{
		}
	}

	// Queues a surface (already retained by the caller) as the newest paint.
	void pushRetained(IOSurfaceRef surface, uint64_t frameCount, bool tagged, uint64_t tag)
	{
		IOSurfaceRef dropped = nullptr;
		{
			std::lock_guard<std::mutex> lock(g_ringMutex);
			g_pushCount++;
			g_lastPushTag = tag;
			g_lastPushTagged = tagged;
			auto now = std::chrono::steady_clock::now();
			g_ring.push_back({ surface, g_pushCount, frameCount, now, tagged, tag });
			if (g_ring.size() > ringSize)
			{
				dropped = g_ring.front().surface;
				g_ring.pop_front();
			}

			if (tagged && g_arrivals.size() < 256)
			{
				g_arrivals.push_back({ tag, now });
			}
		}

		g_pushed.notify_all();
		if (dropped)
		{
			release(dropped);
		}
	}
}

void surfaceCopyStats(uint64_t& count, uint64_t& fallbacks, double& avgMs, double& maxMs)
{
	count = g_copyCount.exchange(0);
	fallbacks = g_copyFallbacks.exchange(0);
	uint64_t micros = g_copyMicros.exchange(0);
	avgMs = count > 0 ? micros / 1000.0 / count : 0.0;
	maxMs = g_copyMaxMicros.exchange(0) / 1000.0;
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

bool surfacePush(IOSurfaceRef paint, uint64_t frameCount, std::function<void(IOSurfaceRef)> copied)
{
	uint64_t tag = 0;
	bool tagged = surfaceReadTag(paint, tag);
	IOSurfaceRef own = nullptr;
	id<MTLTexture> src = nil;
	id<MTLTexture> dst = nil;
	if (IOSurfaceGetPixelFormat(paint) == 'BGRA')
	{
		if (!g_copyQueue)
		{
			g_copyDevice = MTLCreateSystemDefaultDevice();
			g_copyQueue = [g_copyDevice newCommandQueue];
		}

		own = ownSurfaceLike(paint, dst);
	}

	if (own)
	{
		src = paintTexture(paint);
	}

	if (!src || !dst)
	{
		// No copy: queue Electron's surface itself, and let the caller release it now (it may change later).
		g_copyFallbacks++;
		retain(paint);
		pushRetained(paint, frameCount, tagged, tag);
		return false;
	}

	// The copy stays in use (so it isn't refilled) from here until the ring lets go of it.
	retain(own);
	auto start = std::chrono::steady_clock::now();
	id<MTLCommandBuffer> cb = [g_copyQueue commandBuffer];
	id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
	[blit copyFromTexture:src toTexture:dst];
	[blit endEncoding];
	[cb addCompletedHandler:^(id<MTLCommandBuffer>)
	{
		recordCopy(start);
		if (copied)
		{
			copied(own);
		}

		pushRetained(own, frameCount, tagged, tag);
	}];
	[cb commit];
	return true;
}

bool surfaceAcquire(SurfaceFrame& out, bool& fresh, const uint32_t* maxTag)
{
	std::deque<SurfaceFrame> taken;
	{
		std::lock_guard<std::mutex> lock(g_ringMutex);
		bool allTagged = std::all_of(g_ring.begin(), g_ring.end(), [](const SurfaceFrame& f) { return f.tagged; });
		if (maxTag && allTagged)
		{
			// Take everything up to the newest surface at or before maxTag (tags compared by signed difference).
			size_t count = 0;
			for (size_t i = 0; i < g_ring.size(); i++)
			{
				if ((int32_t)((uint32_t)g_ring[i].tag - *maxTag) <= 0)
				{
					count = i + 1;
				}
			}

			taken.assign(g_ring.begin(), g_ring.begin() + count);
			g_ring.erase(g_ring.begin(), g_ring.begin() + count);
		}

		else
		{
			taken.swap(g_ring);
		}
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

void surfaceTakeArrivals(std::vector<SurfaceArrival>& out)
{
	out.clear();
	std::lock_guard<std::mutex> lock(g_ringMutex);
	out.swap(g_arrivals);
}

bool surfaceWaitForTag(uint32_t tag, std::chrono::steady_clock::time_point deadline)
{
	std::unique_lock<std::mutex> lock(g_ringMutex);
	// Tags are the low 32 bits of increasing ids, so compare by signed difference.
	return g_pushed.wait_until(lock, deadline, [&] { return g_lastPushTagged && (int32_t)((uint32_t)g_lastPushTag - tag) >= 0; });
}

uint64_t surfacePushCount()
{
	std::lock_guard<std::mutex> lock(g_ringMutex);
	return g_pushCount;
}

void surfaceReset()
{
	std::deque<SurfaceFrame> taken;
	{
		std::lock_guard<std::mutex> lock(g_ringMutex);
		taken.swap(g_ring);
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

namespace
{
	// The OpenXR thread's textures of the copies it reads, kept as the paint thread's are (wrapping one costs ~0.5 ms).
	struct BlitTexture
	{
		IOSurfaceRef surface = nullptr;
		id<MTLDevice> device = nil;
		MTLPixelFormat format = MTLPixelFormatInvalid;
		id<MTLTexture> texture = nil;
		uint64_t used = 0;
	};
	std::mutex g_blitTexturesMutex;
	std::vector<BlitTexture> g_blitTextures; // guarded by g_blitTexturesMutex
	uint64_t g_blitUses = 0;                 // guarded by g_blitTexturesMutex

	id<MTLTexture> blitTexture(id<MTLDevice> device, IOSurfaceRef surface, MTLPixelFormat format)
	{
		std::lock_guard<std::mutex> lock(g_blitTexturesMutex);
		size_t width = IOSurfaceGetWidth(surface);
		size_t height = IOSurfaceGetHeight(surface);
		for (size_t i = g_blitTextures.size(); i-- > 0;)
		{
			BlitTexture& t = g_blitTextures[i];
			if (t.surface == surface && t.device == device && t.format == format)
			{
				t.used = ++g_blitUses;
				return t.texture;
			}

			// Another size: the page was resized, so its copies of that size are gone.
			if (t.texture.width != width || t.texture.height != height)
			{
				g_blitTextures.erase(g_blitTextures.begin() + i);
			}
		}

		MTLTextureDescriptor* d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:format width:width height:height mipmapped:NO];
		d.usage = MTLTextureUsageShaderRead;
		d.storageMode = MTLStorageModeShared;
		id<MTLTexture> texture = [device newTextureWithDescriptor:d iosurface:surface plane:0];
		if (!texture)
		{
			return nil;
		}

		if (g_blitTextures.size() >= maxOwn + 2)
		{
			auto oldest = std::min_element(g_blitTextures.begin(), g_blitTextures.end(), [](const BlitTexture& a, const BlitTexture& b) { return a.used < b.used; });
			*oldest = { surface, device, format, texture, ++g_blitUses };
		}

		else
		{
			g_blitTextures.push_back({ surface, device, format, texture, ++g_blitUses });
		}

		return texture;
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
	id<MTLTexture> src = blitTexture(device, surface, left.pixelFormat);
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
	// Keeps the surface in use until the GPU has read it, so it isn't refilled meanwhile.
	retain(surface);
	[cb addCompletedHandler:^(id<MTLCommandBuffer>)
	{
		release(surface);
	}];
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

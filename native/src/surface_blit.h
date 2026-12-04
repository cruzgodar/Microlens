// IOSurfaces from Electron's offscreen shared textures: a small ring of the latest ones, and the copy of each half
// into that eye's swapchain image.
#pragma once

#import <Metal/Metal.h>
#include <IOSurface/IOSurfaceRef.h>

#include <chrono>
#include <cstdint>
#include <functional>
#include <array>
#include <string>
#include <vector>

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

struct SurfaceFrame
{
	IOSurfaceRef surface = nullptr; // valid until the next surfaceAcquire / surfaceReset on the same thread
	uint64_t seq = 0;               // 1, 2, 3... in arrival order
	uint64_t frameCount = 0;        // Electron's metadata.frameCount
	std::chrono::steady_clock::time_point arrived;
	bool tagged = false;            // tag: the page frame id stamped into it (low 32 bits)
	uint64_t tag = 0;
};

// JS thread, from the paint handler. Starts a GPU copy of the paint into a surface of our own; once it's done (on a
// Metal thread) calls copied with the copy, then queues it (at most 3, dropping the oldest). Electron's texture must
// stay unreleased until then. Returns false if no copy was possible: Electron's surface itself was queued, copied isn't
// called, and the texture can be released now.
bool surfacePush(IOSurfaceRef surface, uint64_t frameCount, std::function<void(IOSurfaceRef copy)> copied);

// Since the last call: paints copied, paints queued without a copy (no free surface), and the copy time.
void surfaceCopyStats(uint64_t& count, uint64_t& fallbacks, double& avgMs, double& maxMs);

// OpenXR thread. The newest pushed surface (fresh = true), or the last one again if nothing new arrived
// (fresh = false). Older ones are released. Returns false if no surface has arrived yet.
// With maxTag, the newest surface tagged maxTag or earlier instead; newer ones stay queued for later frames
// (untagged surfaces, such as a 2D page, are taken as without maxTag).
bool surfaceAcquire(SurfaceFrame& out, bool& fresh, const uint32_t* maxTag = nullptr);

// A tagged surface's arrival (tag = low 32 bits of the page frame id).
struct SurfaceArrival
{
	uint64_t tag = 0;
	std::chrono::steady_clock::time_point arrived;
};

// OpenXR thread: tagged surfaces pushed since the last call, oldest first.
void surfaceTakeArrivals(std::vector<SurfaceArrival>& out);
// OpenXR thread: waits until the newest pushed surface carries tag (low 32 bits) or a later one, or until deadline.
// Returns true if it does.
bool surfaceWaitForTag(uint32_t tag, std::chrono::steady_clock::time_point deadline);
// Total surfaces pushed so far.
uint64_t surfacePushCount();

// The frame id tag of the newest pushed surface (read when it arrived), for backpressure. False if it had none.
bool surfaceLatestTag(uint64_t& tag);

// Releases every retained surface.
void surfaceReset();

// Copies the left half of surface into left and the right half into right, at each image's top-left corner. The
// page may render below the swapchain size (resolution scale); copied gets the per-eye size copied, for imageRect.
// The surface is wrapped with the swapchain's pixel format (same bytes, BGRA vs BGRA_sRGB label) so the blit copies
// raw values and the page's sRGB-encoded bytes are not encoded twice. Returns an error or "".
std::string surfaceBlit(id<MTLDevice> device, id<MTLCommandBuffer> cb, IOSurfaceRef surface, id<MTLTexture> left,
	id<MTLTexture> right, MTLSize& copied);

// Diagnostic, blocking: copies surface into two offscreen eye textures and checks known pixels of
// test-pages/stereo-colors.html (red, blue, and the mid-gray strip that would read ~188 if sRGB-encoded twice).
std::string surfaceCopySelfTest(IOSurfaceRef surface);

// Diagnostic: reads BGRA pixels at (x, y) on the CPU (locks the surface read-only). Returns r, g, b per point.
std::vector<std::array<int, 3>> surfaceProbe(IOSurfaceRef surface, const std::vector<std::array<int, 2>>& points);

// Reads the frame id the page stamped into the 40 bottom-left pixels: one bit per pixel (black 0, white 1), bits
// 0-31 the low 32 bits of the id, bits 32-39 a checksum. Returns false unless every pixel is clearly black or white
// and the checksum matches. The id is the low 32 bits only.
bool surfaceReadTag(IOSurfaceRef surface, uint64_t& id);

// Diagnostic: true if a 5x5 grid of samples in each half (away from the tag row) is all black.
bool surfaceLooksBlack(IOSurfaceRef surface);

// Diagnostic: the first bottom-left pixels as "(r,g,b) ..." for logging an unreadable tag.
std::string surfaceDescribeTag(IOSurfaceRef surface);

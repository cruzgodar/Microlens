// Phase 1.4 pose test: a grid floor with axis markers and a 20 cm cube 1 m in front of the LOCAL origin.
#pragma once

#import <Metal/Metal.h>
#include <openxr/openxr.h>

#include <string>

struct TestScene
{
	id<MTLRenderPipelineState> trianglePipeline = nil;
	id<MTLRenderPipelineState> linePipeline = nil;
	id<MTLDepthStencilState> depthState = nil;
	id<MTLBuffer> cube = nil;
	id<MTLBuffer> grid = nil;
	NSUInteger cubeVertices = 0;
	NSUInteger gridVertices = 0;
};

// Compiles the shaders at runtime (Xcode 27 has no offline Metal toolchain by default). Returns an error or "".
std::string testSceneInit(TestScene& scene, id<MTLDevice> device, MTLPixelFormat colorFormat);

// Renders offscreen from the LOCAL origin looking forward and turned 90 degrees left, and checks the center pixel:
// the cube's yellow front face, then background. Returns a one-line result for the log.
std::string testSceneSelfTest(TestScene& scene, id<MTLDevice> device, id<MTLCommandQueue> queue, MTLPixelFormat colorFormat);

// Draws one eye. floorY is the floor's height in LOCAL space (negative: the floor is below the start pose).
void testSceneDraw(TestScene& scene, id<MTLCommandBuffer> cb, id<MTLTexture> color, id<MTLTexture> depth,
	const XrView& view, float floorY);

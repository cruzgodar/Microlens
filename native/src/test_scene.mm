// Phase 1.4 pose test scene. World units are meters in LOCAL space: +X right, +Y up, -Z forward.
#import <Metal/Metal.h>
#include <simd/simd.h>

#include "test_scene.h"

#include <cmath>
#include <vector>

namespace
{
	struct Vertex
	{
		float pos[3];
		float color[3];
	};

	NSString* const shaderSource = @R"(
#include <metal_stdlib>
using namespace metal;

struct Vertex
{
	packed_float3 pos;
	packed_float3 color;
};

struct Out
{
	float4 pos [[position]];
	float3 color;
};

vertex Out vs(uint id [[vertex_id]], const device Vertex* verts [[buffer(0)]], constant float4x4& mvp [[buffer(1)]])
{
	Out o;
	o.pos = mvp * float4(float3(verts[id].pos), 1.0);
	o.color = float3(verts[id].color);
	return o;
}

fragment float4 fs(Out in [[stage_in]])
{
	return float4(in.color, 1.0);
}
)";

	const float nearZ = 0.05f;
	const float farZ = 100.0f;

	void addLine(std::vector<Vertex>& v, simd_float3 a, simd_float3 b, simd_float3 c)
	{
		v.push_back({ { a.x, a.y, a.z }, { c.x, c.y, c.z } });
		v.push_back({ { b.x, b.y, b.z }, { c.x, c.y, c.z } });
	}

	// Grid at y = 0 (shifted to the floor at draw time): 10 m square, 0.5 m spacing, plus axis markers at the
	// origin: +X red, -Z (forward) blue, +Y green.
	std::vector<Vertex> gridVertices()
	{
		std::vector<Vertex> v;
		simd_float3 gray = simd_make_float3(0.35f, 0.35f, 0.4f);
		for (int i = -10; i <= 10; i++)
		{
			float t = i * 0.5f;
			addLine(v, simd_make_float3(t, 0, -5), simd_make_float3(t, 0, 5), gray);
			addLine(v, simd_make_float3(-5, 0, t), simd_make_float3(5, 0, t), gray);
		}

		float lift = 0.005f;
		addLine(v, simd_make_float3(0, lift, 0), simd_make_float3(1, lift, 0), simd_make_float3(1, 0.1f, 0.1f));
		addLine(v, simd_make_float3(0, lift, 0), simd_make_float3(0, lift, -1), simd_make_float3(0.2f, 0.4f, 1));
		addLine(v, simd_make_float3(0, 0, 0), simd_make_float3(0, 0.5f, 0), simd_make_float3(0.2f, 1, 0.2f));
		return v;
	}

	// 20 cm cube centered 1 m in front of the LOCAL origin, a different color per face.
	std::vector<Vertex> cubeVertices()
	{
		const simd_float3 center = { 0, 0, -1 };
		const float h = 0.1f;
		const simd_float3 faces[6][4] = {
			{ { h, -h, -h }, { h, h, -h }, { h, h, h }, { h, -h, h } },     // +X
			{ { -h, -h, h }, { -h, h, h }, { -h, h, -h }, { -h, -h, -h } }, // -X
			{ { -h, h, -h }, { -h, h, h }, { h, h, h }, { h, h, -h } },     // +Y
			{ { -h, -h, h }, { -h, -h, -h }, { h, -h, -h }, { h, -h, h } }, // -Y
			{ { -h, -h, h }, { h, -h, h }, { h, h, h }, { -h, h, h } },     // +Z (faces the viewer)
			{ { h, -h, -h }, { -h, -h, -h }, { -h, h, -h }, { h, h, -h } }, // -Z
		};
		const simd_float3 colors[6] = {
			{ 0.9f, 0.2f, 0.2f }, { 0.5f, 0.1f, 0.1f }, { 0.2f, 0.9f, 0.2f },
			{ 0.1f, 0.5f, 0.1f }, { 0.95f, 0.85f, 0.3f }, { 0.2f, 0.3f, 0.9f },
		};

		std::vector<Vertex> v;
		for (int f = 0; f < 6; f++)
		{
			const int order[6] = { 0, 1, 2, 0, 2, 3 };
			for (int i : order)
			{
				simd_float3 p = center + faces[f][i];
				v.push_back({ { p.x, p.y, p.z }, { colors[f].x, colors[f].y, colors[f].z } });
			}
		}

		return v;
	}

	// Asymmetric perspective projection from an XrFovf for Metal clip space (depth 0..1), right-handed view.
	simd_float4x4 projection(const XrFovf& fov)
	{
		float l = tanf(fov.angleLeft);
		float r = tanf(fov.angleRight);
		float u = tanf(fov.angleUp);
		float d = tanf(fov.angleDown);
		float w = r - l;
		float h = u - d;
		return simd_matrix_from_rows(
			simd_make_float4(2 / w, 0, (r + l) / w, 0),
			simd_make_float4(0, 2 / h, (u + d) / h, 0),
			simd_make_float4(0, 0, -farZ / (farZ - nearZ), -farZ * nearZ / (farZ - nearZ)),
			simd_make_float4(0, 0, -1, 0));
	}

	simd_float4x4 viewMatrix(const XrPosef& pose)
	{
		simd_quatf q = simd_quaternion(pose.orientation.x, pose.orientation.y, pose.orientation.z, pose.orientation.w);
		simd_float4x4 m = simd_matrix4x4(q);
		m.columns[3] = simd_make_float4(pose.position.x, pose.position.y, pose.position.z, 1);
		return simd_inverse(m);
	}

	simd_float4x4 translation(float x, float y, float z)
	{
		simd_float4x4 m = matrix_identity_float4x4;
		m.columns[3] = simd_make_float4(x, y, z, 1);
		return m;
	}
}

std::string testSceneInit(TestScene& scene, id<MTLDevice> device, MTLPixelFormat colorFormat)
{
	NSError* error = nil;
	id<MTLLibrary> library = [device newLibraryWithSource:shaderSource options:nil error:&error];
	if (!library)
	{
		return std::string("shader compile failed: ") + error.localizedDescription.UTF8String;
	}

	MTLRenderPipelineDescriptor* pd = [MTLRenderPipelineDescriptor new];
	pd.vertexFunction = [library newFunctionWithName:@"vs"];
	pd.fragmentFunction = [library newFunctionWithName:@"fs"];
	pd.colorAttachments[0].pixelFormat = colorFormat;
	pd.depthAttachmentPixelFormat = MTLPixelFormatDepth32Float;
	pd.inputPrimitiveTopology = MTLPrimitiveTopologyClassTriangle;
	scene.trianglePipeline = [device newRenderPipelineStateWithDescriptor:pd error:&error];
	pd.inputPrimitiveTopology = MTLPrimitiveTopologyClassLine;
	scene.linePipeline = [device newRenderPipelineStateWithDescriptor:pd error:&error];
	if (!scene.trianglePipeline || !scene.linePipeline)
	{
		return std::string("pipeline failed: ") + error.localizedDescription.UTF8String;
	}

	MTLDepthStencilDescriptor* dd = [MTLDepthStencilDescriptor new];
	dd.depthCompareFunction = MTLCompareFunctionLess;
	dd.depthWriteEnabled = YES;
	scene.depthState = [device newDepthStencilStateWithDescriptor:dd];

	std::vector<Vertex> cube = cubeVertices();
	std::vector<Vertex> grid = gridVertices();
	scene.cube = [device newBufferWithBytes:cube.data() length:cube.size() * sizeof(Vertex) options:MTLResourceStorageModeShared];
	scene.grid = [device newBufferWithBytes:grid.data() length:grid.size() * sizeof(Vertex) options:MTLResourceStorageModeShared];
	scene.cubeVertices = cube.size();
	scene.gridVertices = grid.size();
	return "";
}

void testSceneDraw(TestScene& scene, id<MTLCommandBuffer> cb, id<MTLTexture> color, id<MTLTexture> depth,
	const XrView& view, float floorY)
{
	MTLRenderPassDescriptor* rp = [MTLRenderPassDescriptor renderPassDescriptor];
	rp.colorAttachments[0].texture = color;
	rp.colorAttachments[0].loadAction = MTLLoadActionClear;
	rp.colorAttachments[0].storeAction = MTLStoreActionStore;
	rp.colorAttachments[0].clearColor = MTLClearColorMake(0.02, 0.02, 0.04, 1);
	rp.depthAttachment.texture = depth;
	rp.depthAttachment.loadAction = MTLLoadActionClear;
	rp.depthAttachment.storeAction = MTLStoreActionDontCare;
	rp.depthAttachment.clearDepth = 1.0;

	simd_float4x4 viewProj = simd_mul(projection(view.fov), viewMatrix(view.pose));
	simd_float4x4 gridMvp = simd_mul(viewProj, translation(0, floorY, 0));

	id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
	[enc setDepthStencilState:scene.depthState];
	[enc setCullMode:MTLCullModeNone];

	[enc setRenderPipelineState:scene.linePipeline];
	[enc setVertexBuffer:scene.grid offset:0 atIndex:0];
	[enc setVertexBytes:&gridMvp length:sizeof(gridMvp) atIndex:1];
	[enc drawPrimitives:MTLPrimitiveTypeLine vertexStart:0 vertexCount:scene.gridVertices];

	[enc setRenderPipelineState:scene.trianglePipeline];
	[enc setVertexBuffer:scene.cube offset:0 atIndex:0];
	[enc setVertexBytes:&viewProj length:sizeof(viewProj) atIndex:1];
	[enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:scene.cubeVertices];

	[enc endEncoding];
}

std::string testSceneSelfTest(TestScene& scene, id<MTLDevice> device, id<MTLCommandQueue> queue, MTLPixelFormat colorFormat)
{
	const NSUInteger size = 64;
	MTLTextureDescriptor* cd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:colorFormat width:size height:size mipmapped:NO];
	cd.usage = MTLTextureUsageRenderTarget;
	cd.storageMode = MTLStorageModeShared;
	MTLTextureDescriptor* dd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatDepth32Float width:size height:size mipmapped:NO];
	dd.usage = MTLTextureUsageRenderTarget;
	dd.storageMode = MTLStorageModePrivate;
	id<MTLTexture> depth = [device newTextureWithDescriptor:dd];

	// Symmetric 90 degree FOV; the second view is yawed 90 degrees left (looking along -X).
	XrView views[2] = { { XR_TYPE_VIEW }, { XR_TYPE_VIEW } };
	for (XrView& v : views)
	{
		v.fov = { -0.785398f, 0.785398f, 0.785398f, -0.785398f };
		v.pose.orientation.w = 1;
	}

	views[1].pose.orientation = { 0, 0.7071068f, 0, 0.7071068f };

	std::string result;
	for (int i = 0; i < 2; i++)
	{
		id<MTLTexture> color = [device newTextureWithDescriptor:cd];
		id<MTLCommandBuffer> cb = [queue commandBuffer];
		testSceneDraw(scene, cb, color, depth, views[i], -1.6f);
		[cb commit];
		[cb waitUntilCompleted];

		uint8_t px[4] = {};
		[color getBytes:px bytesPerRow:size * 4 fromRegion:MTLRegionMake2D(size / 2, size / 2, 1, 1) mipmapLevel:0];
		bool bgra = colorFormat == MTLPixelFormatBGRA8Unorm || colorFormat == MTLPixelFormatBGRA8Unorm_sRGB;
		int r = bgra ? px[2] : px[0];
		int g = px[1];
		int b = bgra ? px[0] : px[2];
		bool yellow = r > 200 && g > 180 && b < 160;
		bool background = r < 40 && g < 40 && b < 60;
		bool pass = i == 0 ? yellow : background;
		char buf[160];
		snprintf(buf, sizeof(buf), "%s%s center (%d,%d,%d) %s", i == 0 ? "" : "; ", i == 0 ? "forward" : "turned left", r, g, b,
			pass ? "ok" : (i == 0 ? "EXPECTED yellow cube face" : "EXPECTED background"));
		result += buf;
	}

	return result;
}

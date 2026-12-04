// The browser window's page area (see page_view.h).
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>

#include "page_view.h"

#include <algorithm>


// A view that only displays: hit testing returns nil, so clicks and scrolls reach the shell's web view below it.
@interface TPPageView : NSView
@end

@implementation TPPageView

- (NSView*)hitTest:(NSPoint)point
{
	return nil;
}

- (BOOL)isFlipped
{
	return YES;
}

@end

namespace
{
	const int poolSize = 3;

	TPPageView* g_view = nil;
	CALayer* g_content = nil;
	id<MTLDevice> g_device = nil;
	id<MTLCommandQueue> g_queue = nil;
	IOSurfaceRef g_pool[poolSize] = {};
	size_t g_poolWidth = 0;
	size_t g_poolHeight = 0;
	int g_next = 0;
	uint64_t g_shown = 0; // copies started; a finished copy is only shown if no newer one was started
	CFTimeInterval g_lastEye = 0;

	void releasePool()
	{
		for (IOSurfaceRef& s : g_pool)
		{
			if (s)
			{
				CFRelease(s);
				s = nullptr;
			}
		}

		g_poolWidth = 0;
		g_poolHeight = 0;
	}

	bool makePool(IOSurfaceRef like, size_t w, size_t h)
	{
		releasePool();
		NSDictionary* props = @{
			(id)kIOSurfaceWidth: @(w),
			(id)kIOSurfaceHeight: @(h),
			(id)kIOSurfaceBytesPerElement: @4,
			(id)kIOSurfacePixelFormat: @((uint32_t)'BGRA'),
		};
		CFTypeRef colorSpace = IOSurfaceCopyValue(like, kIOSurfaceColorSpace);
		for (IOSurfaceRef& s : g_pool)
		{
			s = IOSurfaceCreate((__bridge CFDictionaryRef)props);
			if (!s)
			{
				releasePool();
				if (colorSpace)
				{
					CFRelease(colorSpace);
				}

				return false;
			}

			if (colorSpace)
			{
				IOSurfaceSetValue(s, kIOSurfaceColorSpace, colorSpace);
			}
		}

		if (colorSpace)
		{
			CFRelease(colorSpace);
		}

		g_poolWidth = w;
		g_poolHeight = h;
		return true;
	}

	id<MTLTexture> wrap(IOSurfaceRef surface, MTLTextureUsage usage)
	{
		MTLTextureDescriptor* d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
			width:IOSurfaceGetWidth(surface) height:IOSurfaceGetHeight(surface) mipmapped:NO];
		d.usage = usage;
		d.storageMode = MTLStorageModeShared;
		return [g_device newTextureWithDescriptor:d iosurface:surface plane:0];
	}
}

namespace pageview
{
	std::string attach(void* nsView)
	{
		NSView* parent = (__bridge NSView*)nsView;
		if (![parent isKindOfClass:[NSView class]])
		{
			return "the window handle is not an NSView";
		}

		g_device = MTLCreateSystemDefaultDevice();
		g_queue = [g_device newCommandQueue];
		if (!g_queue)
		{
			return "no Metal device";
		}

		CALayer* root = [CALayer layer];
		root.masksToBounds = YES;
		root.backgroundColor = CGColorGetConstantColor(kCGColorWhite);

		// Unflipped coordinates (origin bottom-left), where contents are drawn upright. The content layer is pinned to
		// the top-left corner as the root resizes.
		g_content = [CALayer layer];
		g_content.anchorPoint = CGPointZero;
		g_content.contentsGravity = kCAGravityResize;
		g_content.autoresizingMask = kCALayerMaxXMargin | kCALayerMinYMargin;
		g_content.actions = @{ @"contents": [NSNull null], @"bounds": [NSNull null], @"position": [NSNull null] };
		[root addSublayer:g_content];

		g_view = [[TPPageView alloc] initWithFrame:NSZeroRect];
		g_view.layer = root; // layer-hosting: set before wantsLayer
		g_view.wantsLayer = YES;
		g_view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
		[parent addSubview:g_view positioned:NSWindowAbove relativeTo:nil];
		return "";
	}

	void setFrame(double x, double y, double width, double height)
	{
		if (!g_view)
		{
			return;
		}

		NSView* parent = g_view.superview;
		double top = parent.isFlipped ? y : parent.bounds.size.height - y - height;
		g_view.frame = NSMakeRect(x, top, width, height);
	}

	void show(IOSurfaceRef surface, bool leftEye)
	{
		if (!g_view || g_view.hidden)
		{
			return;
		}

		// The left eye mirror: the left half without the bottom row (the frame id tag), at up to 60 fps.
		CFTimeInterval now = CACurrentMediaTime();
		if (leftEye && now - g_lastEye < 0.015)
		{
			return;
		}

		size_t w = IOSurfaceGetWidth(surface);
		size_t h = IOSurfaceGetHeight(surface);
		if (leftEye)
		{
			g_lastEye = now;
			w /= 2;
			h = h > 1 ? h - 1 : h;
		}

		if (w != g_poolWidth || h != g_poolHeight)
		{
			if (!makePool(surface, w, h))
			{
				return;
			}
		}

		IOSurfaceRef target = g_pool[g_next];
		g_next = (g_next + 1) % poolSize;

		id<MTLTexture> src = wrap(surface, MTLTextureUsageShaderRead);
		id<MTLTexture> dst = wrap(target, MTLTextureUsageShaderWrite);
		if (!src || !dst)
		{
			return;
		}

		id<MTLCommandBuffer> cb = [g_queue commandBuffer];
		id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
		[blit copyFromTexture:src sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0, 0, 0) sourceSize:MTLSizeMake(w, h, 1)
			toTexture:dst destinationSlice:0 destinationLevel:0 destinationOrigin:MTLOriginMake(0, 0, 0)];
		[blit endEncoding];

		uint64_t copy = ++g_shown;
		CFRetain(target);
		CGFloat s = scale();
		CGSize size = CGSizeMake(w / s, h / s);
		[cb addCompletedHandler:^(id<MTLCommandBuffer>)
		{
			dispatch_async(dispatch_get_main_queue(), ^
			{
				if (copy == g_shown && g_content)
				{
					[CATransaction begin];
					[CATransaction setDisableActions:YES];
					CGSize area = g_content.superlayer.bounds.size;
					if (leftEye)
					{
						// Filling the area, centered (the root clips the overflow).
						CGFloat fit = std::max(area.width / std::max<CGFloat>(1, w), area.height / std::max<CGFloat>(1, h));
						CGSize shown = CGSizeMake(w * fit, h * fit);
						g_content.frame = CGRectMake((area.width - shown.width) / 2, (area.height - shown.height) / 2, shown.width, shown.height);
						g_content.superlayer.backgroundColor = CGColorGetConstantColor(kCGColorBlack);
					}

					else
					{
						// At its pixel size, pinned to the top-left corner.
						g_content.frame = CGRectMake(0, area.height - size.height, size.width, size.height);
						g_content.superlayer.backgroundColor = CGColorGetConstantColor(kCGColorWhite);
					}

					g_content.contents = (__bridge id)target;
					[CATransaction commit];
				}

				CFRelease(target);
			});
		}];
		// Keep the source in use until it's read, so it isn't refilled meanwhile.
		CFRetain(surface);
		IOSurfaceIncrementUseCount(surface);
		[cb addCompletedHandler:^(id<MTLCommandBuffer>)
		{
			IOSurfaceDecrementUseCount(surface);
			CFRelease(surface);
		}];
		[cb commit];
	}

	void setHidden(bool hidden)
	{
		if (g_view)
		{
			g_view.hidden = hidden;
			if (hidden)
			{
				g_content.contents = nil;
				releasePool();
			}
		}
	}

	double scale()
	{
		return g_view && g_view.window ? g_view.window.backingScaleFactor : 1;
	}

	void detach()
	{
		[g_view removeFromSuperview];
		g_view = nil;
		g_content = nil;
		releasePool();
	}
}

// The browser window's page area (see page_view.h).
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>

#include "page_view.h"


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

	bool makePool(IOSurfaceRef like)
	{
		releasePool();
		size_t w = IOSurfaceGetWidth(like);
		size_t h = IOSurfaceGetHeight(like);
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

	void show(IOSurfaceRef surface)
	{
		if (!g_view || g_view.hidden)
		{
			return;
		}

		if (IOSurfaceGetWidth(surface) != g_poolWidth || IOSurfaceGetHeight(surface) != g_poolHeight)
		{
			if (!makePool(surface))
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
		[blit copyFromTexture:src toTexture:dst];
		[blit endEncoding];

		uint64_t copy = ++g_shown;
		CFRetain(target);
		CGFloat s = scale();
		CGSize size = CGSizeMake(IOSurfaceGetWidth(surface) / s, IOSurfaceGetHeight(surface) / s);
		[cb addCompletedHandler:^(id<MTLCommandBuffer>)
		{
			dispatch_async(dispatch_get_main_queue(), ^
			{
				if (copy == g_shown && g_content)
				{
					[CATransaction begin];
					[CATransaction setDisableActions:YES];
					CGFloat top = g_content.superlayer.bounds.size.height;
					g_content.frame = CGRectMake(0, top - size.height, size.width, size.height);
					g_content.contents = (__bridge id)target;
					[CATransaction commit];
				}

				CFRelease(target);
			});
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

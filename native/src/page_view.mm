// The browser window's page area (see page_view.h).
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>

#include "page_view.h"

#include <algorithm>
#include <dlfcn.h>
#include <objc/message.h>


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
	TPPageView* g_glassLayer = nil; // holds the toolbar's glass capsules, between the page and the web view
	TPPageView* g_backdrop = nil;   // the window's solid color, under the page
	NSMutableArray<NSView*>* g_glass = nil;
	std::string g_placement;
	std::vector<bool> g_glassInteractive;
	NSView* g_pressedGlass = nil; // the interactive glass the mouse went down in
	NSPoint g_pressPoint;
	id g_mouseMonitor = nil;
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

	bool hasWebContents(NSView* view)
	{
		if ([NSStringFromClass([view class]) hasPrefix:@"RenderWidgetHostViewCocoa"])
		{
			return true;
		}

		for (NSView* child in view.subviews)
		{
			if (hasWebContents(child))
			{
				return true;
			}
		}

		return false;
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
		// The VR mirror overflows the area (it fills it, centered); without this it covers the toolbar. Views don't
		// clip by default since macOS 14, which also resets the layer's masksToBounds.
		g_view.clipsToBounds = YES;

		g_glassLayer = [[TPPageView alloc] initWithFrame:parent.bounds];
		g_glassLayer.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
		g_glass = [NSMutableArray array];

		// Under the shell's web view (transparent where the page and the glass show through), so the toolbar's own
		// popups draw over the page. Over everything if the web view can't be found.
		// Chromium draws in the compositor's view, under the web contents view (which takes the events).
		NSView* web = nil;
		for (NSView* child in parent.subviews)
		{
			if (!web && (hasWebContents(child) || [NSStringFromClass([child class]) containsString:@"CompositorSuperview"]))
			{
				web = child;
			}
		}

		NSMutableArray<NSString*>* names = [NSMutableArray array];
		for (NSView* child in parent.subviews)
		{
			[names addObject:NSStringFromClass([child class])];
		}

		// Electron draws the web view transparent only with vibrancy, so the window's color is a view of its own over the
		// vibrancy view, under the page and the glass.
		g_backdrop = [[TPPageView alloc] initWithFrame:parent.bounds];
		g_backdrop.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
		g_backdrop.wantsLayer = YES;
		g_backdrop.layer.backgroundColor = CGColorGetConstantColor(kCGColorBlack);

		if (web)
		{
			[parent addSubview:g_view positioned:NSWindowBelow relativeTo:web];
			[parent addSubview:g_glassLayer positioned:NSWindowBelow relativeTo:web];
			[parent addSubview:g_backdrop positioned:NSWindowBelow relativeTo:g_view];
		}

		else
		{
			[parent addSubview:g_view positioned:NSWindowAbove relativeTo:nil];
		}

		if (!g_mouseMonitor)
		{
			g_mouseMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp handler:^NSEvent*(NSEvent* event)
			{
				glassMouse((__bridge void*)event);
				return event;
			}];
		}

		g_placement = std::string(web ? "under the web view (" : "over the window, no web view found (") + [[names componentsJoinedByString:@", "] UTF8String] + ")";

		return "";
	}

	void setBackdrop(double red, double green, double blue)
	{
		if (g_backdrop)
		{
			CGColorRef color = CGColorCreateSRGB(red, green, blue, 1);
			g_backdrop.layer.backgroundColor = color;
			CGColorRelease(color);
		}
	}

	std::string placement()
	{
		return g_placement;
	}

	bool setGlass(const std::vector<Glass>& rects)
	{
		if (@available(macOS 26.0, *))
		{
			if (!g_glassLayer || !g_glassLayer.superview)
			{
				return false;
			}

			while (g_glass.count > rects.size())
			{
				[g_glass.lastObject removeFromSuperview];
				[g_glass removeLastObject];
			}

			while (g_glass.count < rects.size())
			{
				NSGlassEffectView* glass = [[NSGlassEffectView alloc] initWithFrame:NSZeroRect];
				[g_glassLayer addSubview:glass];
				[g_glass addObject:glass];
			}

			for (size_t i = 0; i < rects.size(); i++)
			{
				const Glass& r = rects[i];
				NSGlassEffectView* glass = (NSGlassEffectView*)g_glass[i];
				glass.frame = NSMakeRect(r.x, r.y, r.width, r.height);
				glass.cornerRadius = r.radius;
				glass.tintColor = r.tint == "red" ? [NSColor systemRedColor] : r.tint == "accent" ? [NSColor controlAccentColor] : nil;
				if (@available(macOS 27.0, *))
				{
					glass.effectIsInteractive = r.interactive;
				}
			}

			g_glassInteractive.clear();
			for (const Glass& r : rects)
			{
				g_glassInteractive.push_back(r.interactive);
			}

			return true;
		}

		return false;
	}

	// The state AppKit's own gesture recognizer gives an interactive glass view while it's pressed (private, macOS 27):
	// pressed, where in the glass, and how far it's been dragged. The glass glows while pressed and stretches when dragged.
	struct FlexGestureState
	{
		bool active;
		CGPoint location;
		CGSize translation;
		uint64_t reserved;
	};

	void setFlexState(NSView* glass, const FlexGestureState& state)
	{
		SEL selector = sel_getUid("set_flexInteractionDirectGestureState:");
		if ([glass respondsToSelector:selector])
		{
			((void (*)(id, SEL, FlexGestureState))objc_msgSend)(glass, selector, state);
		}
	}

	void glassMouse(void* nsEvent)
	{
		NSEvent* event = (__bridge NSEvent*)nsEvent;
		if (!g_glassLayer || event.window != g_glassLayer.window)
		{
			return;
		}

		NSEventType type = event.type;
		if (type == NSEventTypeLeftMouseDown)
		{
			g_pressedGlass = nil;
			NSPoint point = [g_glassLayer convertPoint:event.locationInWindow fromView:nil];
			for (NSUInteger i = 0; i < g_glass.count && i < g_glassInteractive.size(); i++)
			{
				if (g_glassInteractive[i] && NSPointInRect(point, g_glass[i].frame))
				{
					g_pressedGlass = g_glass[i];
				}
			}
		}

		if (!g_pressedGlass)
		{
			return;
		}

		NSPoint location = [g_pressedGlass convertPoint:event.locationInWindow fromView:nil];
		if (type == NSEventTypeLeftMouseDown)
		{
			g_pressPoint = location;
		}

		bool active = type != NSEventTypeLeftMouseUp;
		setFlexState(g_pressedGlass, { active, location, CGSizeMake(location.x - g_pressPoint.x, location.y - g_pressPoint.y), 0 });

		if (type == NSEventTypeLeftMouseUp)
		{
			g_pressedGlass = nil;
		}
	}

	std::string capture(const std::string& path)
	{
		// Debug only: an app may capture its own windows without the Screen Recording permission. The call is gone
		// from the SDK, but not from CoreGraphics.
		using CreateImage = CGImageRef (*)(CGRect, uint32_t, uint32_t, uint32_t);
		CreateImage create = (CreateImage)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
		if (!g_view || !g_view.window || !create)
		{
			return "unavailable";
		}

		// Without the shadow, so it lines up with webContents.capturePage.
		CGImageRef image = create(CGRectNull, 8 /* kCGWindowListOptionIncludingWindow */, (uint32_t)g_view.window.windowNumber, 1 /* kCGWindowImageBoundsIgnoreFraming */);
		if (!image)
		{
			return "no image";
		}

		NSBitmapImageRep* rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
		CGImageRelease(image);
		NSData* png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
		return [png writeToFile:[NSString stringWithUTF8String:path.c_str()] atomically:YES] ? "" : "write failed";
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

	void* nativeView()
	{
		return (__bridge void*)g_view;
	}

	void detach()
	{
		[g_view removeFromSuperview];
		[g_glassLayer removeFromSuperview];
		[g_backdrop removeFromSuperview];
		g_view = nil;
		g_backdrop = nil;
		g_glassLayer = nil;
		g_glass = nil;
		g_content = nil;
		releasePool();
	}
}

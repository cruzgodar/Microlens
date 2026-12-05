// The browser window's page area (see page_view.h).
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <ImageIO/ImageIO.h>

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

// Holds the interactive glass buttons over the shell's web view: only the buttons themselves take events.
@interface TPButtonLayer : NSView
@end

@implementation TPButtonLayer

- (NSView*)hitTest:(NSPoint)point
{
	NSView* hit = [super hitTest:point];
	return hit == self ? nil : hit;
}

- (BOOL)isFlipped
{
	return YES;
}

@end

// The content of an interactive glass button: the shell's drawing of its icons or label (so they move as the glass
// stretches), and its mouse events, which go to the shell to act on.
@interface TPGlassContent : NSView
@property (nonatomic) NSInteger index;
@property (nonatomic) BOOL glow;
@property (nonatomic, copy) NSString* imageData;
@property (nonatomic, strong) NSTrackingArea* tracking;
@end

static std::function<void(int, const std::string&, double, double)> g_glassHandler;

@implementation TPGlassContent

- (BOOL)isFlipped
{
	return YES;
}

- (BOOL)acceptsFirstMouse:(NSEvent*)event
{
	return YES;
}

- (BOOL)mouseDownCanMoveWindow
{
	return NO;
}

- (void)updateTrackingAreas
{
	if (self.tracking)
	{
		[self removeTrackingArea:self.tracking];
	}

	self.tracking = [[NSTrackingArea alloc] initWithRect:NSZeroRect
		options:NSTrackingMouseEnteredAndExited | NSTrackingMouseMoved | NSTrackingActiveAlways | NSTrackingInVisibleRect
		owner:self userInfo:nil];
	[self addTrackingArea:self.tracking];
	[super updateTrackingAreas];
}

- (void)report:(NSString*)type event:(NSEvent*)event
{
	NSView* content = self.window.contentView;
	if (!g_glassHandler || !content)
	{
		return;
	}

	NSPoint p = [content convertPoint:event.locationInWindow fromView:nil];
	double y = content.isFlipped ? p.y : NSHeight(content.bounds) - p.y;
	g_glassHandler((int)self.index, type.UTF8String, p.x, y);
}

// The glass's hover highlight (private; macOS 27): 1 lightens it.
- (void)setHighlighted:(BOOL)highlighted
{
	NSView* glass = self.superview;
	while (glass && ![glass isKindOfClass:NSClassFromString(@"NSGlassEffectView")])
	{
		glass = glass.superview;
	}

	SEL selector = sel_getUid("set_interactionState:");
	if (glass && [glass respondsToSelector:selector])
	{
		((void (*)(id, SEL, long))objc_msgSend)(glass, selector, highlighted ? 1 : 0);
	}
}

- (void)mouseEntered:(NSEvent*)event
{
	[[NSCursor arrowCursor] set];
	if (self.glow)
	{
		[self setHighlighted:YES];
	}

	[self report:@"enter" event:event];
}

- (void)mouseMoved:(NSEvent*)event
{
	[self report:@"move" event:event];
}

- (void)mouseExited:(NSEvent*)event
{
	[self setHighlighted:NO];
	[self report:@"exit" event:event];
}

- (void)mouseDown:(NSEvent*)event
{
	[self report:@"down" event:event];
}

- (void)mouseDragged:(NSEvent*)event
{
	[self report:@"drag" event:event];
}

- (void)mouseUp:(NSEvent*)event
{
	[self report:@"up" event:event];
}

@end

namespace
{
	const int poolSize = 3;

	TPPageView* g_view = nil;
	TPPageView* g_glassLayer = nil; // holds the toolbar's glass capsules, between the page and the web view
	TPButtonLayer* g_buttonLayer = nil; // holds the interactive glass (buttons), over the web view
	TPPageView* g_backdrop = nil;   // the window's solid color, under the page
	CGColorRef g_overscrollColor = nullptr; // past the page's edges while rubber-banding (white if unset)

	// Scroll bars while rubber-banding, over the page (in a view of their own, so they stay put as the page moves).
	TPPageView* g_scrollers = nil;
	CALayer* g_thumbX = nil;
	CALayer* g_thumbY = nil;
	struct ScrollMetrics
	{
		double x = 0, y = 0, contentWidth = 0, contentHeight = 0, viewWidth = 0, viewHeight = 0;
		bool dark = false;
	} g_metrics;
	double g_overX = 0;
	double g_overY = 0;

	CALayer* makeThumb()
	{
		CALayer* thumb = [CALayer layer];
		thumb.opacity = 0;
		thumb.actions = @{ @"bounds": [NSNull null], @"position": [NSNull null], @"backgroundColor": [NSNull null] };
		return thumb;
	}

	// Chromium's overlay scroll bar, as measured: a 3.5 pt bar, 1.25 pt from the edge, on a track inset 1 pt at each
	// end. Stretching past an edge shrinks the bar by as much, pinned to that end. Shown only while stretched along
	// its axis; they fade out as the stretch ends.
	void layoutThumbs()
	{
		if (!g_scrollers)
		{
			return;
		}

		const double thickness = 3.5;
		const double margin = 1.25;
		const double inset = 1;
		const double minLength = 18;
		NSSize size = g_scrollers.bounds.size;
		CGColorRef color = CGColorCreateSRGB(g_metrics.dark ? 1 : 0, g_metrics.dark ? 1 : 0, g_metrics.dark ? 1 : 0, 0.5);

		// One axis: the bar's start and length along its track, given the scroll, sizes and stretch.
		auto place = [&](double scroll, double content, double view, double track, double over, double& at, double& length)
		{
			length = std::max(minLength, track * view / content);
			double range = content - view;
			at = inset + std::clamp(range > 0 ? scroll / range : 0, 0.0, 1.0) * (track - length);
			if (over > 0)
			{
				length = std::max(thickness * 2, length - over);
				at = inset;
			}

			else if (over < 0)
			{
				length = std::max(thickness * 2, length + over);
				at = inset + track - length;
			}
		};

		[CATransaction begin];
		[CATransaction setDisableActions:YES];
		double at = 0;
		double length = 0;
		bool showY = g_overY != 0 && g_metrics.contentHeight > g_metrics.viewHeight + 1;
		bool showX = g_overX != 0 && g_metrics.contentWidth > g_metrics.viewWidth + 1;
		if (showY)
		{
			place(g_metrics.y, g_metrics.contentHeight, g_metrics.viewHeight, size.height - 2 * inset, g_overY, at, length);
			g_thumbY.frame = CGRectMake(size.width - margin - thickness, at, thickness, length);
		}

		if (showX)
		{
			place(g_metrics.x, g_metrics.contentWidth, g_metrics.viewWidth, size.width - 2 * inset, g_overX, at, length);
			g_thumbX.frame = CGRectMake(at, size.height - margin - thickness, length, thickness);
		}

		for (CALayer* thumb in @[g_thumbX, g_thumbY])
		{
			thumb.backgroundColor = color;
			thumb.cornerRadius = thickness / 2;
		}

		if (showY)
		{
			g_thumbY.opacity = 1;
		}

		if (showX)
		{
			g_thumbX.opacity = 1;
		}

		[CATransaction commit];
		CGColorRelease(color);

		// The rest fade out.
		[CATransaction begin];
		[CATransaction setAnimationDuration:0.25];
		if (!showY)
		{
			g_thumbY.opacity = 0;
		}

		if (!showX)
		{
			g_thumbX.opacity = 0;
		}

		[CATransaction commit];
	}
	NSMutableArray<NSView*>* g_glass = nil;   // plain glass, under the web view
	NSMutableArray<NSView*>* g_buttons = nil; // interactive glass, over it
	std::string g_placement;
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

		g_scrollers = [[TPPageView alloc] initWithFrame:NSZeroRect];
		g_scrollers.wantsLayer = YES;
		g_thumbX = makeThumb();
		g_thumbY = makeThumb();
		[g_scrollers.layer addSublayer:g_thumbX];
		[g_scrollers.layer addSublayer:g_thumbY];

		g_glassLayer = [[TPPageView alloc] initWithFrame:parent.bounds];
		g_glassLayer.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
		g_glass = [NSMutableArray array];
		g_buttons = [NSMutableArray array];
		g_buttonLayer = [[TPButtonLayer alloc] initWithFrame:parent.bounds];
		g_buttonLayer.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;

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
			[parent addSubview:g_scrollers positioned:NSWindowAbove relativeTo:g_view];
			[parent addSubview:g_glassLayer positioned:NSWindowBelow relativeTo:web];
			[parent addSubview:g_backdrop positioned:NSWindowBelow relativeTo:g_view];
			// Glass buttons take their own events: AppKit's gesture recognizer inside the glass only sees events for
			// views it's hit-tested to.
			[parent addSubview:g_buttonLayer positioned:NSWindowAbove relativeTo:nil];
		}

		else
		{
			[parent addSubview:g_view positioned:NSWindowAbove relativeTo:nil];
			[parent addSubview:g_scrollers positioned:NSWindowAbove relativeTo:g_view];
		}

		g_placement = std::string(web ? "under the web view (" : "over the window, no web view found (") + [[names componentsJoinedByString:@", "] UTF8String] + ")";

		return "";
	}

	void setBackdrop(double red, double green, double blue, const std::string& appearance)
	{
		if (g_backdrop)
		{
			CGColorRef color = CGColorCreateSRGB(red, green, blue, 1);
			g_backdrop.layer.backgroundColor = color;
			CGColorRelease(color);
		}

		NSAppearance* look = appearance == "dark" ? [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua] : appearance == "light" ? [NSAppearance appearanceNamed:NSAppearanceNameAqua] : nil;
		g_glassLayer.appearance = look;
		g_buttonLayer.appearance = look;
	}

	std::string placement()
	{
		return g_placement;
	}

	// Grows or shrinks a pool of glass views in a container to count.
	void sizePool(NSMutableArray<NSView*>* pool, NSView* container, size_t count, bool buttons)
	{
		if (@available(macOS 26.0, *))
		{
			while (pool.count > count)
			{
				[pool.lastObject removeFromSuperview];
				[pool removeLastObject];
			}

			while (pool.count < count)
			{
				NSGlassEffectView* glass = [[NSGlassEffectView alloc] initWithFrame:NSZeroRect];
				if (buttons)
				{
					TPGlassContent* content = [[TPGlassContent alloc] initWithFrame:NSZeroRect];
					content.wantsLayer = YES;
					content.layer.contentsGravity = kCAGravityResize;
					content.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
					glass.contentView = content;
				}

				[container addSubview:glass];
				[pool addObject:glass];
			}
		}
	}

	CGImageRef decodeImage(NSString* base64)
	{
		NSData* data = [[NSData alloc] initWithBase64EncodedString:base64 options:NSDataBase64DecodingIgnoreUnknownCharacters];
		if (!data)
		{
			return nullptr;
		}

		CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, nullptr);
		if (!source)
		{
			return nullptr;
		}

		CGImageRef image = CGImageSourceCreateImageAtIndex(source, 0, nullptr);
		CFRelease(source);
		return image;
	}

	bool setGlass(const std::vector<Glass>& rects)
	{
		if (@available(macOS 26.0, *))
		{
			if (!g_glassLayer || !g_glassLayer.superview)
			{
				return false;
			}

			size_t buttonCount = std::count_if(rects.begin(), rects.end(), [](const Glass& r) { return r.interactive; });
			sizePool(g_glass, g_glassLayer, rects.size() - buttonCount, false);
			sizePool(g_buttons, g_buttonLayer, buttonCount, true);

			size_t plain = 0;
			size_t button = 0;
			for (size_t i = 0; i < rects.size(); i++)
			{
				const Glass& r = rects[i];
				NSGlassEffectView* glass = (NSGlassEffectView*)(r.interactive ? g_buttons[button++] : g_glass[plain++]);
				glass.frame = NSMakeRect(r.x, r.y, r.width, r.height);
				glass.cornerRadius = r.radius;
				glass.tintColor = r.tint == "red" ? [NSColor systemRedColor] : r.tint == "accent" ? [NSColor controlAccentColor] : nil;
				if (@available(macOS 27.0, *))
				{
					glass.effectIsInteractive = r.interactive;
				}

				if (!r.interactive)
				{
					continue;
				}

				TPGlassContent* content = (TPGlassContent*)glass.contentView;
				content.frame = glass.bounds;
				content.index = (NSInteger)i;
				content.glow = r.glow;
				NSString* image = [NSString stringWithUTF8String:r.image.c_str()];
				if (![image isEqualToString:content.imageData ?: @""])
				{
					content.imageData = image;
					CGImageRef decoded = image.length ? decodeImage(image) : nullptr;
					content.layer.contents = (__bridge id)decoded;
					if (decoded)
					{
						CGImageRelease(decoded);
					}
				}

				content.layer.contentsScale = glass.window.backingScaleFactor ?: 2;
				[content removeAllToolTips];
				for (const Glass::Tip& tip : r.tips)
				{
					[content addToolTipRect:NSMakeRect(tip.x, tip.y, tip.width, tip.height) owner:[NSString stringWithUTF8String:tip.text.c_str()] userData:nullptr];
				}
			}

			return true;
		}

		return false;
	}

	void setGlassHandler(std::function<void(int, const std::string&, double, double)> handler)
	{
		g_glassHandler = std::move(handler);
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

	void setOverscroll(double x, double y)
	{
		if (!g_view)
		{
			return;
		}

		[CATransaction begin];
		[CATransaction setDisableActions:YES];
		// In the root layer's geometry, which AppKit flips to match the view (y down).
		g_view.layer.sublayerTransform = x == 0 && y == 0 ? CATransform3DIdentity : CATransform3DMakeTranslation(x, g_view.layer.geometryFlipped ? y : -y, 0);
		[CATransaction commit];
		g_overX = x;
		g_overY = y;
		layoutThumbs();
	}

	void setScrollMetrics(double x, double y, double contentWidth, double contentHeight, double viewWidth, double viewHeight, bool dark)
	{
		g_metrics = { x, y, contentWidth, contentHeight, viewWidth, viewHeight, dark };
	}

	void setOverscrollColor(double red, double green, double blue)
	{
		if (!g_view)
		{
			return;
		}

		CGColorRelease(g_overscrollColor);
		g_overscrollColor = CGColorCreateSRGB(red, green, blue, 1);
		[CATransaction begin];
		[CATransaction setDisableActions:YES];
		g_view.layer.backgroundColor = g_overscrollColor;
		[CATransaction commit];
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
		g_scrollers.frame = g_view.frame;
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
						g_content.superlayer.backgroundColor = g_overscrollColor ?: CGColorGetConstantColor(kCGColorWhite);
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
			g_scrollers.hidden = hidden;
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
		[g_scrollers removeFromSuperview];
		g_scrollers = nil;
		g_thumbX = nil;
		g_thumbY = nil;
		[g_glassLayer removeFromSuperview];
		[g_buttonLayer removeFromSuperview];
		g_buttonLayer = nil;
		g_buttons = nil;
		[g_backdrop removeFromSuperview];
		g_view = nil;
		g_backdrop = nil;
		g_glassLayer = nil;
		g_glass = nil;
		g_content = nil;
		releasePool();
	}
}

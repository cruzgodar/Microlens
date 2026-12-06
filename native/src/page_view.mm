// The browser window's page area (see page_view.h).
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <ImageIO/ImageIO.h>

#include "page_view.h"

#include <algorithm>
#include <vector>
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

	// The page's scroll bars, drawn here in place of its own (hidden): over the page in a view of their own, so they
	// stay put as the page stretches, and shrink instead.
	TPPageView* g_scrollers = nil;
	CALayer* g_thumbX = nil;
	CALayer* g_thumbY = nil;
	CALayer* g_trackX = nil;
	CALayer* g_trackY = nil;
	struct ScrollMetrics
	{
		double x = 0, y = 0, contentWidth = 0, contentHeight = 0, viewWidth = 0, viewHeight = 0;
		bool dark = false;
	} g_metrics;
	double g_overX = 0;
	double g_overY = 0;
	// Which bar the mouse is over (0 none, 1 vertical, 2 horizontal), and when each last scrolled.
	int g_scrollerHover = 0;
	double g_activeX = -10;
	double g_activeY = -10;
	int g_fadeGeneration = 0;

	CALayer* makeScrollerLayer()
	{
		CALayer* layer = [CALayer layer];
		layer.opacity = 0;
		layer.actions = @{ @"bounds": [NSNull null], @"position": [NSNull null], @"backgroundColor": [NSNull null], @"borderColor": [NSNull null] };
		return layer;
	}

	void layoutThumbs();

	// Fades the bars out once they've been still for a second.
	void scheduleFade()
	{
		int generation = ++g_fadeGeneration;
		dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.05 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^
		{
			if (generation == g_fadeGeneration)
			{
				layoutThumbs();
			}
		});
	}

	// AppKit's overlay scroll bar: a 7 pt knob 3 pt from the edge, on a track inset 2 pt at each end; 11 pt on a
	// track while the mouse is over it. Shown while scrolling (fading a second after), stretching or hovered.
	// Stretching past an edge shrinks the knob by as much, pinned to that end.
	void layoutThumbs()
	{
		if (!g_scrollers)
		{
			return;
		}

		const double zone = 16;
		const double inset = 2;
		const double minLength = 20;
		NSSize size = g_scrollers.bounds.size;
		double now = CACurrentMediaTime();
		bool scrollsY = g_metrics.contentHeight > g_metrics.viewHeight + 1;
		bool scrollsX = g_metrics.contentWidth > g_metrics.viewWidth + 1;
		// "Show scroll bars: Always" (General settings, or a mouse without a trackpad): shown wide all the time.
		bool always = NSScroller.preferredScrollerStyle == NSScrollerStyleLegacy;
		bool showY = scrollsY && (always || g_overY != 0 || g_scrollerHover == 1 || now - g_activeY < 1);
		bool showX = scrollsX && (always || g_overX != 0 || g_scrollerHover == 2 || now - g_activeX < 1);
		double gray = g_metrics.dark ? 1 : 0;
		CGColorRef knob = CGColorCreateSRGB(gray, gray, gray, 0.5);
		CGColorRef track = CGColorCreateSRGB(g_metrics.dark ? 0.12 : 0.98, g_metrics.dark ? 0.12 : 0.98, g_metrics.dark ? 0.12 : 0.98, 0.8);
		CGColorRef edge = CGColorCreateSRGB(gray, gray, gray, 0.1);

		// One axis: the knob's start and length along its track, given the scroll, sizes and stretch.
		auto place = [&](double scroll, double content, double view, double length, double over, double& at, double& knobLength)
		{
			double trackLength = length - 2 * inset;
			knobLength = std::max(minLength, trackLength * view / content);
			double range = content - view;
			at = inset + std::clamp(range > 0 ? scroll / range : 0, 0.0, 1.0) * (trackLength - knobLength);
			if (over > 0)
			{
				knobLength = std::max(8.0, knobLength - over);
				at = inset;
			}

			else if (over < 0)
			{
				knobLength = std::max(8.0, knobLength + over);
				at = inset + trackLength - knobLength;
			}
		};

		[CATransaction begin];
		[CATransaction setDisableActions:YES];
		double at = 0;
		double knobLength = 0;
		if (showY)
		{
			bool wide = always || g_scrollerHover == 1;
			double thickness = wide ? 11 : 7;
			double margin = wide ? 2.5 : 3;
			place(g_metrics.y, g_metrics.contentHeight, g_metrics.viewHeight, size.height, g_overY, at, knobLength);
			g_thumbY.frame = CGRectMake(size.width - margin - thickness, at, thickness, knobLength);
			g_thumbY.cornerRadius = thickness / 2;
			g_trackY.frame = CGRectMake(size.width - zone, 0, zone, size.height);
			g_trackY.opacity = wide ? 1 : 0;
		}

		if (showX)
		{
			bool wide = always || g_scrollerHover == 2;
			double thickness = wide ? 11 : 7;
			double margin = wide ? 2.5 : 3;
			place(g_metrics.x, g_metrics.contentWidth, g_metrics.viewWidth, size.width - (showY ? zone : 0), g_overX, at, knobLength);
			g_thumbX.frame = CGRectMake(at, size.height - margin - thickness, knobLength, thickness);
			g_thumbX.cornerRadius = thickness / 2;
			g_trackX.frame = CGRectMake(0, size.height - zone, size.width, zone);
			g_trackX.opacity = wide ? 1 : 0;
		}

		for (CALayer* layer in @[g_thumbX, g_thumbY])
		{
			layer.backgroundColor = knob;
		}

		for (CALayer* layer in @[g_trackX, g_trackY])
		{
			layer.backgroundColor = track;
			layer.borderColor = edge;
			layer.borderWidth = 0.5;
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
		CGColorRelease(knob);
		CGColorRelease(track);
		CGColorRelease(edge);

		// The rest fade out.
		[CATransaction begin];
		[CATransaction setAnimationDuration:0.3];
		if (!showY)
		{
			g_thumbY.opacity = 0;
			g_trackY.opacity = 0;
		}

		if (!showX)
		{
			g_thumbX.opacity = 0;
			g_trackX.opacity = 0;
		}

		[CATransaction commit];
		if (showY || showX)
		{
			scheduleFade();
		}
	}
	NSMutableArray<NSView*>* g_glass = nil;   // plain glass, under the web view
	NSMutableArray<NSView*>* g_buttons = nil; // interactive glass, over it
	std::string g_placement;
	CALayer* g_content = nil;
	id<MTLDevice> g_device = nil;
	id<MTLCommandQueue> g_queue = nil;
	// The left eye mirror's copies, and their textures.
	IOSurfaceRef g_pool[poolSize] = {};
	id<MTLTexture> g_poolTextures[poolSize] = {};
	size_t g_poolWidth = 0;
	size_t g_poolHeight = 0;
	int g_next = 0;
	uint64_t g_shown = 0; // copies started; a finished copy is only shown if no newer one was started
	CFTimeInterval g_lastEye = 0;
	// The surface on screen, kept in use (so it isn't refilled) until another replaces it.
	IOSurfaceRef g_displayed = nullptr;
	// Textures of the paints' copies the mirror reads (a few, reused in turn; see surface_blit.mm).
	struct SourceTexture
	{
		IOSurfaceRef surface = nullptr;
		id<MTLTexture> texture = nil;
		uint64_t used = 0;
	};
	std::vector<SourceTexture> g_sources;
	uint64_t g_sourceUses = 0;

	void setDisplayed(IOSurfaceRef surface)
	{
		if (surface == g_displayed)
		{
			return;
		}

		if (surface)
		{
			CFRetain(surface);
			IOSurfaceIncrementUseCount(surface);
		}

		if (g_displayed)
		{
			IOSurfaceDecrementUseCount(g_displayed);
			CFRelease(g_displayed);
		}

		g_displayed = surface;
	}

	void releasePool()
	{
		for (int i = 0; i < poolSize; i++)
		{
			if (g_pool[i])
			{
				CFRelease(g_pool[i]);
				g_pool[i] = nullptr;
			}

			g_poolTextures[i] = nil;
		}

		g_sources.clear();
		g_poolWidth = 0;
		g_poolHeight = 0;
	}

	id<MTLTexture> wrap(IOSurfaceRef surface, MTLTextureUsage usage);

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

		for (int i = 0; i < poolSize; i++)
		{
			g_poolTextures[i] = wrap(g_pool[i], MTLTextureUsageShaderWrite);
			if (!g_poolTextures[i])
			{
				releasePool();
				return false;
			}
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

	id<MTLTexture> sourceTexture(IOSurfaceRef surface)
	{
		SourceTexture* oldest = nullptr;
		for (size_t i = g_sources.size(); i-- > 0;)
		{
			SourceTexture& t = g_sources[i];
			if (t.surface == surface)
			{
				t.used = ++g_sourceUses;
				return t.texture;
			}

			// Another size: the page was resized, so it won't paint there again.
			if (IOSurfaceGetWidth(t.surface) != IOSurfaceGetWidth(surface) || IOSurfaceGetHeight(t.surface) != IOSurfaceGetHeight(surface))
			{
				g_sources.erase(g_sources.begin() + i);
			}
		}

		for (SourceTexture& t : g_sources)
		{
			if (!oldest || t.used < oldest->used)
			{
				oldest = &t;
			}
		}

		id<MTLTexture> texture = wrap(surface, MTLTextureUsageShaderRead);
		if (!texture)
		{
			return nil;
		}

		if (g_sources.size() >= 8 && oldest)
		{
			*oldest = { surface, texture, ++g_sourceUses };
		}

		else
		{
			g_sources.push_back({ surface, texture, ++g_sourceUses });
		}

		return texture;
	}

	// Puts a surface on screen: the left eye filling the area, or the page at its pixel size.
	void present(IOSurfaceRef surface, bool leftEye, size_t w, size_t h)
	{
		if (!g_content)
		{
			return;
		}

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
			CGFloat s = g_view && g_view.window ? g_view.window.backingScaleFactor : 1;
			CGSize size = CGSizeMake(w / s, h / s);
			g_content.frame = CGRectMake(0, area.height - size.height, size.width, size.height);
			g_content.superlayer.backgroundColor = g_overscrollColor ?: CGColorGetConstantColor(kCGColorWhite);
		}

		g_content.contents = (__bridge id)surface;
		[CATransaction commit];
		setDisplayed(surface);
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
		g_trackX = makeScrollerLayer();
		g_trackY = makeScrollerLayer();
		g_thumbX = makeScrollerLayer();
		g_thumbY = makeScrollerLayer();
		for (CALayer* layer in @[g_trackX, g_trackY, g_thumbX, g_thumbY])
		{
			[g_scrollers.layer addSublayer:layer];
		}

		static id styleObserver = nil;
		if (!styleObserver)
		{
			styleObserver = [NSNotificationCenter.defaultCenter addObserverForName:NSPreferredScrollerStyleDidChangeNotification
				object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification*)
			{
				layoutThumbs();
			}];
		}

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
					glass.effectIsInteractive = r.interactive || r.highlight >= 0;
				}

				if (!r.interactive)
				{
					SEL selector = sel_getUid("set_interactionState:");
					if (r.highlight >= 0 && [glass respondsToSelector:selector])
					{
						((void (*)(id, SEL, long))objc_msgSend)(glass, selector, r.highlight);
					}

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

	Symbol symbolImage(const std::string& name, double pointSize, double weight)
	{
		NSImage* image = [NSImage imageWithSystemSymbolName:[NSString stringWithUTF8String:name.c_str()] accessibilityDescription:nil];
		image = [image imageWithSymbolConfiguration:[NSImageSymbolConfiguration configurationWithPointSize:pointSize weight:weight]];
		if (!image)
		{
			return {};
		}

		NSSize size = image.size;
		const CGFloat scale = 2;
		NSBitmapImageRep* rep = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:nullptr pixelsWide:(NSInteger)std::ceil(size.width * scale) pixelsHigh:(NSInteger)std::ceil(size.height * scale) bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
		rep.size = size;
		[NSGraphicsContext saveGraphicsState];
		NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
		[image drawInRect:NSMakeRect(0, 0, size.width, size.height)];
		[NSGraphicsContext restoreGraphicsState];
		NSData* png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
		return { std::string("data:image/png;base64,") + [png base64EncodedStringWithOptions:0].UTF8String, size.width, size.height };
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
		// The bars linger a second after a stretch ends, as after a scroll.
		double now = CACurrentMediaTime();
		if (g_overX != 0 && x == 0)
		{
			g_activeX = now;
		}

		if (g_overY != 0 && y == 0)
		{
			g_activeY = now;
		}

		g_overX = x;
		g_overY = y;
		layoutThumbs();
	}

	void setScrollMetrics(double x, double y, double contentWidth, double contentHeight, double viewWidth, double viewHeight, bool dark)
	{
		// Scrolling shows the bar for that axis (a change of size alone doesn't).
		double now = CACurrentMediaTime();
		bool moved = false;
		if (std::fabs(x - g_metrics.x) >= 0.5)
		{
			g_activeX = now;
			moved = true;
		}

		if (std::fabs(y - g_metrics.y) >= 0.5)
		{
			g_activeY = now;
			moved = true;
		}

		bool changed = moved || dark != g_metrics.dark || contentWidth != g_metrics.contentWidth || contentHeight != g_metrics.contentHeight || viewWidth != g_metrics.viewWidth || viewHeight != g_metrics.viewHeight;
		g_metrics = { x, y, contentWidth, contentHeight, viewWidth, viewHeight, dark };
		if (changed)
		{
			layoutThumbs();
		}
	}

	void setScrollerHover(int axis)
	{
		if (axis == g_scrollerHover)
		{
			return;
		}

		double now = CACurrentMediaTime();
		if (g_scrollerHover == 1)
		{
			g_activeY = now;
		}

		else if (g_scrollerHover == 2)
		{
			g_activeX = now;
		}

		g_scrollerHover = axis;
		layoutThumbs();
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
		if (!leftEye)
		{
			// The paint's own copy (see surface_blit.mm) is shown as is: nothing refills it while it's on screen.
			g_shown++;
			present(surface, false, w, h);
			return;
		}

		g_lastEye = now;
		w /= 2;
		h = h > 1 ? h - 1 : h;
		if (w != g_poolWidth || h != g_poolHeight)
		{
			if (!makePool(surface, w, h))
			{
				return;
			}
		}

		// A copy not on screen (nor still being composited); none free skips this frame.
		int slot = -1;
		for (int i = 0; i < poolSize && slot < 0; i++)
		{
			int candidate = (g_next + i) % poolSize;
			if (!IOSurfaceIsInUse(g_pool[candidate]))
			{
				slot = candidate;
			}
		}

		if (slot < 0)
		{
			return;
		}

		g_next = (slot + 1) % poolSize;
		IOSurfaceRef target = g_pool[slot];
		id<MTLTexture> src = sourceTexture(surface);
		id<MTLTexture> dst = g_poolTextures[slot];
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
		// In use while it's being filled, too.
		CFRetain(target);
		IOSurfaceIncrementUseCount(target);
		[cb addCompletedHandler:^(id<MTLCommandBuffer>)
		{
			dispatch_async(dispatch_get_main_queue(), ^
			{
				if (copy == g_shown)
				{
					present(target, true, w, h);
				}

				IOSurfaceDecrementUseCount(target);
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
				setDisplayed(nullptr);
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
		g_trackX = nil;
		g_trackY = nil;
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
		setDisplayed(nullptr);
		releasePool();
	}
}

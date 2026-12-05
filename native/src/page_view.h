// The browser window's page area: a native layer over the shell window that shows the hidden page's latest paint.
// Main (Cocoa) thread only.
#pragma once

#include <IOSurface/IOSurfaceRef.h>

#include <functional>
#include <string>
#include <vector>

namespace pageview
{
	// Adds the page layer to the window whose content NSView* is nsView (BrowserWindow.getNativeWindowHandle), under
	// the shell's web view, which gets all mouse events. Returns an error or "".
	std::string attach(void* nsView);

	// The window's color, under the page and the toolbar (sRGB, 0 to 1), and the glass's appearance over it: "dark",
	// "light", or "" to follow the system.
	void setBackdrop(double red, double green, double blue, const std::string& appearance);

	// Where attach put the layer, for the log.
	std::string placement();

	// A liquid glass capsule in the toolbar, in points from the content view's top-left corner.
	struct Glass
	{
		double x;
		double y;
		double width;
		double height;
		double radius;
		std::string tint; // "" (none), "red" or "accent"
		// A glass button: over the shell's web view, glowing when pressed and stretching when dragged (macOS 27). It
		// shows image (a base64 PNG of the shell's drawing of its content) and sends its mouse events to the handler.
		bool interactive;
		bool glow;          // lightens while the mouse is over it
		std::string image;
		struct Tip
		{
			double x;
			double y;
			double width;
			double height;
			std::string text;
		};
		std::vector<Tip> tips; // tooltips, in points from the glass's top-left corner
		// Plain glass the shell lightens while the mouse is over it (the URL field): -1 if it doesn't, else 0 or 1.
		int highlight = -1;
	};

	// Shows these glass shapes, replacing the last ones. False if there's no glass (before macOS 26, or the page
	// layer couldn't go under the web view).
	bool setGlass(const std::vector<Glass>& rects);

	// Mouse events on glass buttons: (index in setGlass's list, "enter" | "move" | "exit" | "down" | "drag" | "up",
	// window points from the content view's top-left corner).
	void setGlassHandler(std::function<void(int, const std::string&, double, double)> handler);

	// Debug: writes a PNG of the window, as on screen. Returns an error or "".
	std::string capture(const std::string& path);

	// Where the page area is, in points from the content view's top-left corner.
	void setFrame(double x, double y, double width, double height);

	// Shows a painted surface (Microlens's own copy of a paint): copied on the GPU into the layer's own surfaces.
	// leftEye: the surface is the side-by-side VR image; show its left half, fitted to the area on black.
	void show(IOSurfaceRef surface, bool leftEye);

	void setHidden(bool hidden);

	// Moves the page's picture by this much (points; positive is down and right), for rubber-banding. The area it
	// uncovers shows the overscroll color.
	void setOverscroll(double x, double y);

	// The color past the page's edges while rubber-banding: its background (sRGB, 0 to 1).
	void setOverscrollColor(double red, double green, double blue);

	// The page's scroll position and size, and its viewport's (CSS pixels), for the scroll bars drawn over it in place
	// of its own (hidden): shown while it scrolls or stretches, and shrinking as it stretches. Light bars on a dark
	// page.
	void setScrollMetrics(double x, double y, double contentWidth, double contentHeight, double viewWidth, double viewHeight, bool dark);

	// Which scroll bar the mouse is over (0 none, 1 vertical, 2 horizontal): it widens on a track.
	void setScrollerHover(int axis);

	// An SF Symbol drawn in black on clear, as a PNG data URL at 2x, with its size in points ("" if there's no such
	// symbol). For the shell's icons (masks), so they're the system's own.
	struct Symbol
	{
		std::string dataUrl;
		double width = 0;
		double height = 0;
	};
	Symbol symbolImage(const std::string& name, double pointSize, double weight);

	// The window's backing scale factor (2 on Retina), or 1 before attach.
	double scale();

	// The page layer's NSView*, or null before attach.
	void* nativeView();

	void detach();
}

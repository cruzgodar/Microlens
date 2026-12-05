// The browser window's page area: a native layer over the shell window that shows the hidden page's latest paint.
// Main (Cocoa) thread only.
#pragma once

#include <IOSurface/IOSurfaceRef.h>

#include <string>
#include <vector>

namespace pageview
{
	// Adds the page layer to the window whose content NSView* is nsView (BrowserWindow.getNativeWindowHandle), under
	// the shell's web view, which gets all mouse events. Returns an error or "".
	std::string attach(void* nsView);

	// The window's color, under the page and the toolbar (sRGB, 0 to 1).
	void setBackdrop(double red, double green, double blue);

	// Where attach put the layer, for the log.
	std::string placement();

	// A liquid glass capsule behind the toolbar, in points from the content view's top-left corner.
	struct Glass
	{
		double x;
		double y;
		double width;
		double height;
		double radius;
		std::string tint; // "" (none), "red" or "accent"
		bool interactive; // glows when pressed and stretches when dragged, like a glass button (macOS 27)
	};

	// Shows these glass shapes, replacing the last ones. False if there's no glass (before macOS 26, or the page
	// layer couldn't go under the web view).
	bool setGlass(const std::vector<Glass>& rects);

	// A mouse event in the window (from the event monitor, or the test hook's own events, which skip monitors): passed
	// to the interactive glass under it, which is under the web view and so never gets events itself.
	void glassMouse(void* nsEvent);

	// Debug: writes a PNG of the window, as on screen. Returns an error or "".
	std::string capture(const std::string& path);

	// Where the page area is, in points from the content view's top-left corner.
	void setFrame(double x, double y, double width, double height);

	// Shows a painted surface (Tidepool's own copy of a paint): copied on the GPU into the layer's own surfaces.
	// leftEye: the surface is the side-by-side VR image; show its left half, fitted to the area on black.
	void show(IOSurfaceRef surface, bool leftEye);

	void setHidden(bool hidden);

	// The window's backing scale factor (2 on Retina), or 1 before attach.
	double scale();

	// The page layer's NSView*, or null before attach.
	void* nativeView();

	void detach();
}

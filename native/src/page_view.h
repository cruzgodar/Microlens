// The browser window's page area: a native layer over the shell window that shows the hidden page's latest paint.
// Main (Cocoa) thread only.
#pragma once

#include <IOSurface/IOSurfaceRef.h>

#include <string>

namespace pageview
{
	// Adds the page layer on top of the window whose content NSView* is nsView (BrowserWindow.getNativeWindowHandle).
	// Mouse events pass through it to the shell's web view. Returns an error or "".
	std::string attach(void* nsView);

	// Where the page area is, in points from the content view's top-left corner.
	void setFrame(double x, double y, double width, double height);

	// Shows a painted surface: copied on the GPU into the layer's own surfaces, so Chromium can reuse the original.
	// leftEye: the surface is the side-by-side VR image; show its left half, fitted to the area on black.
	void show(IOSurfaceRef surface, bool leftEye);

	void setHidden(bool hidden);

	// The window's backing scale factor (2 on Retina), or 1 before attach.
	double scale();

	void detach();
}

// Rubber-band scrolling over the page area, as Safari does it: scrolling past an edge the page is scrolled to pulls the
// page with growing resistance, and it springs back when let go (a fling into an edge bounces). The page itself never
// scrolls past its edge; the page layer is moved instead. Follows WebKit's ScrollingEffectsController, with AppKit's
// own elastic functions. Main (Cocoa) thread only.
#pragma once

#include <functional>

namespace rubberband
{
	// Which edges the page (every scroller under the mouse, and the document) is scrolled to: a scroll further that way
	// stretches. Horizontal edges only count where the page scrolls sideways and a swipe wouldn't go back or forward.
	void setEdges(bool left, bool right, bool top, bool bottom);

	// Off while the page isn't shown in the window (VR mirror, no page): any stretch goes away at once.
	void setEnabled(bool enabled);

	// A scroll event over the window that wasn't a swipe. True if it was taken (stretching, or springing back).
	bool handle(void* nsEvent);

	// Called with true as the page starts to stretch, and false once it's back in place.
	void setStretchHandler(std::function<void(bool)> handler);
}

// Two-finger swipes: once a trackpad scroll over the page area starts out horizontal, toward an edge the page is
// already scrolled to, AppKit tracks it as a swipe (its own thresholds, momentum and spring), as WebKit does for Safari.
#import <AppKit/AppKit.h>

#include "swipe.h"
#include "page_view.h"
#include "rubberband.h"

#include <cmath>

namespace
{
	id g_monitor = nil;
	swipe::Handler g_handler;
	bool g_canBack = false;
	bool g_canForward = false;
	bool g_tracking = false;

	// A gesture's scroll so far, while deciding whether it's a swipe.
	bool g_pending = false;
	double g_sumX = 0;
	double g_sumY = 0;

	void emit(const char* type, bool back, double progress)
	{
		if (g_handler)
		{
			g_handler(type, back, progress);
		}
	}

	void track(NSEvent* event, bool back)
	{
		g_tracking = true;
		__block bool ended = false;
		emit("begin", back, 0);
		// Back is a positive amount (the fingers move right), forward negative.
		[event trackSwipeEventWithOptions:NSEventSwipeTrackingLockDirection | NSEventSwipeTrackingClampGestureAmount
			dampenAmountThresholdMin:(back ? 0 : -1)
			max:(back ? 1 : 0)
			usingHandler:^(CGFloat amount, NSEventPhase phase, BOOL isComplete, BOOL* stop)
		{
			if (!ended && phase == NSEventPhaseCancelled)
			{
				ended = true;
				emit("cancel", back, std::fabs(amount));
			}

			else if (!ended && phase == NSEventPhaseEnded)
			{
				ended = true;
				emit("commit", back, std::fabs(amount));
			}

			else
			{
				emit("progress", back, std::fabs(amount));
			}

			if (isComplete)
			{
				g_tracking = false;
				emit("done", back, std::fabs(amount));
			}
		}];
	}

	// True if the event started a swipe (and so is consumed).
	bool consider(NSEvent* event)
	{
		NSView* view = (__bridge NSView*)pageview::nativeView();
		if (!view || view.hidden || event.window != view.window || g_tracking)
		{
			return false;
		}

		if (event.phase == NSEventPhaseBegan)
		{
			NSPoint point = [view convertPoint:event.locationInWindow fromView:nil];
			g_pending = NSPointInRect(point, view.bounds) && NSEvent.swipeTrackingFromScrollEventsEnabled && (g_canBack || g_canForward);
			g_sumX = 0;
			g_sumY = 0;
		}

		if (event.phase != NSEventPhaseBegan && event.phase != NSEventPhaseChanged)
		{
			g_pending = false;
			return false;
		}

		if (!g_pending)
		{
			return false;
		}

		g_sumX += event.scrollingDeltaX;
		g_sumY += event.scrollingDeltaY;
		if (std::fabs(g_sumX) + std::fabs(g_sumY) < 4)
		{
			return false;
		}

		// Decided: a swipe only if it's clearly horizontal.
		g_pending = false;
		if (std::fabs(g_sumX) <= std::fabs(g_sumY) * 1.5)
		{
			return false;
		}

		// Positive deltas scroll toward the page's left edge (as WebKit reads them).
		bool back = g_sumX > 0;
		if (back ? !g_canBack : !g_canForward)
		{
			return false;
		}

		track(event, back);
		return true;
	}
}

namespace swipe
{
	void start(Handler handler)
	{
		g_handler = std::move(handler);
		if (g_monitor)
		{
			return;
		}

		g_monitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel handler:^NSEvent*(NSEvent* event)
		{
			// Swipes first; a scroll that isn't one may rubber-band.
			return consider(event) || rubberband::handle((__bridge void*)event) ? nil : event;
		}];
	}

	void setEdges(bool back, bool forward)
	{
		g_canBack = back;
		g_canForward = forward;
	}

	void stop()
	{
		if (g_monitor)
		{
			[NSEvent removeMonitor:g_monitor];
			g_monitor = nil;
		}

		g_handler = nullptr;
	}
}

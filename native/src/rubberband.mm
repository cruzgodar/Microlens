// Rubber-band scrolling (see rubberband.h).
#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>

#include "rubberband.h"
#include "page_view.h"

#include <cmath>
#include <dlfcn.h>

namespace
{
	// AppKit's elastic scrolling functions, which WebKit uses for Safari (private, so looked up). The fallbacks match
	// them: a stiffness of 20 (WebKit's own), and AppKit's spring as measured (an amplitude of 0.31, decaying at 12.5/s).
	using ElasticForTime = CGFloat (*)(CGFloat initialPosition, CGFloat initialVelocity, CGFloat elapsed);
	using ElasticForRebound = CGFloat (*)(CGFloat delta);

	CGFloat elasticDeltaForReboundDelta(CGFloat delta)
	{
		static auto function = (ElasticForRebound)dlsym(RTLD_DEFAULT, "_NSElasticDeltaForReboundDelta");
		return function ? function(delta) : delta / 20;
	}

	CGFloat reboundDeltaForElasticDelta(CGFloat delta)
	{
		static auto function = (ElasticForRebound)dlsym(RTLD_DEFAULT, "_NSReboundDeltaForElasticDelta");
		return function ? function(delta) : delta * 20;
	}

	CGFloat elasticDeltaForTimeDelta(CGFloat position, CGFloat velocity, CGFloat elapsed)
	{
		static auto function = (ElasticForTime)dlsym(RTLD_DEFAULT, "_NSElasticDeltaForTimeDelta");
		if (function)
		{
			return function(position, velocity, elapsed);
		}

		return (position - 0.31 * velocity * elapsed) * std::exp(-12.5 * elapsed);
	}

	// How much further than AppKit's curve the page stretches for the same scroll (AppKit's is 1 point per 20).
	const double kSoftness = 1.5;
	// How fast the page springs back once let go after a stretch, against AppKit's spring (a fling's bounce keeps
	// AppKit's).
	const double kReturnRate = 0.7;

	bool g_enabled = false;
	bool g_left = false;
	bool g_right = false;
	bool g_top = false;
	bool g_bottom = false;

	// The gesture started over the page area.
	bool g_overPage = false;
	// The scroll past the edge so far, and the page's resulting displacement (points; positive is down or right).
	double g_forceX = 0;
	double g_forceY = 0;
	double g_stretchX = 0;
	double g_stretchY = 0;
	// Momentum: its velocity (points per second, from the last two events), and whether the rest is ignored (once
	// it's hit an edge and the spring has taken over).
	double g_lastMomentumTime = 0;
	double g_velocityX = 0;
	double g_velocityY = 0;
	bool g_ignoreMomentum = false;
	// The fingers' speed during the gesture (points per second, smoothed), and the lift that started the spring: a
	// flick that's lifted while stretched has momentum coming, which takes the spring over with that speed.
	double g_lastGestureTime = 0;
	double g_gestureVelocityX = 0;
	double g_gestureVelocityY = 0;
	double g_liftTime = 0;
	bool g_springFromLift = false;

	// The spring back.
	CADisplayLink* g_link = nil;
	id g_ticker = nil;
	double g_springStart = 0;
	double g_springX = 0;
	double g_springY = 0;
	double g_springVelocityX = 0;
	double g_springVelocityY = 0;
	double g_springRate = 1;

	void apply()
	{
		pageview::setOverscroll(g_stretchX, g_stretchY);
	}

	void stopSpring()
	{
		[g_link invalidate];
		g_link = nil;
	}

	void reset()
	{
		stopSpring();
		g_forceX = g_forceY = 0;
		g_stretchX = g_stretchY = 0;
		apply();
	}

	void startSpring(double velocityX, double velocityY);
}

@interface TPRubberbandTicker : NSObject
- (void)tick:(CADisplayLink*)link;
@end

@implementation TPRubberbandTicker

- (void)tick:(CADisplayLink*)link
{
	double elapsed = (CACurrentMediaTime() - g_springStart) * g_springRate;
	// Velocities go in negated, as WebKit passes them: AppKit's spring takes a velocity toward the edge as negative.
	g_stretchX = elasticDeltaForTimeDelta(g_springX, -g_springVelocityX, elapsed);
	g_stretchY = elasticDeltaForTimeDelta(g_springY, -g_springVelocityY, elapsed);
	if ((elapsed > 0.05 && std::fabs(g_stretchX) < 0.5 && std::fabs(g_stretchY) < 0.5) || elapsed > 3)
	{
		reset();
		return;
	}

	apply();
}

@end

namespace
{
	void startSpring(double velocityX, double velocityY)
	{
		// Like scrolling, rubber-banding prefers vertical.
		if (std::fabs(velocityY) >= std::fabs(velocityX))
		{
			velocityX = 0;
		}

		else
		{
			velocityY = 0;
		}

		if (g_stretchX == 0 && g_stretchY == 0 && velocityX == 0 && velocityY == 0)
		{
			return;
		}

		NSView* view = (__bridge NSView*)pageview::nativeView();
		if (!view)
		{
			reset();
			return;
		}

		stopSpring();
		g_springStart = CACurrentMediaTime();
		g_springX = g_stretchX;
		g_springY = g_stretchY;
		g_springVelocityX = velocityX;
		g_springVelocityY = velocityY;
		g_springRate = velocityX == 0 && velocityY == 0 ? kReturnRate : 1;
		g_ignoreMomentum = true;
		if (!g_ticker)
		{
			g_ticker = [TPRubberbandTicker new];
		}

		g_link = [view displayLinkWithTarget:g_ticker selector:@selector(tick:)];
		[g_link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
	}
}

namespace rubberband
{
	void setEdges(bool left, bool right, bool top, bool bottom)
	{
		g_left = left;
		g_right = right;
		g_top = top;
		g_bottom = bottom;
	}

	void setEnabled(bool enabled)
	{
		if (g_enabled && !enabled)
		{
			reset();
		}

		g_enabled = enabled;
	}

	bool handle(void* nsEvent)
	{
		NSEvent* event = (__bridge NSEvent*)nsEvent;
		NSView* view = (__bridge NSView*)pageview::nativeView();
		// Trackpads and Magic Mice only, as in Safari (a wheel scrolls in steps).
		if (!g_enabled || !view || view.hidden || event.window != view.window || !event.hasPreciseScrollingDeltas)
		{
			return false;
		}

		// A spring whose display link stopped (the window hidden meanwhile) is over.
		if (g_link && CACurrentMediaTime() - g_springStart > 5)
		{
			reset();
		}

		NSEventPhase phase = event.phase;
		NSEventPhase momentum = event.momentumPhase;
		if (phase == NSEventPhaseBegan || phase == NSEventPhaseMayBegin)
		{
			g_overPage = NSPointInRect([view convertPoint:event.locationInWindow fromView:nil], view.bounds);
			g_ignoreMomentum = false;
			g_lastMomentumTime = 0;
			g_lastGestureTime = 0;
			g_gestureVelocityX = 0;
			g_gestureVelocityY = 0;
			g_springFromLift = false;
			// Fingers down while it springs back catch it where it is.
			if (g_link)
			{
				stopSpring();
				g_forceX = reboundDeltaForElasticDelta(g_stretchX / kSoftness);
				g_forceY = reboundDeltaForElasticDelta(g_stretchY / kSoftness);
			}
		}

		if (!g_overPage)
		{
			return false;
		}

		if (phase == NSEventPhaseChanged)
		{
			if (g_lastGestureTime > 0 && event.timestamp > g_lastGestureTime)
			{
				double elapsed = event.timestamp - g_lastGestureTime;
				g_gestureVelocityX = 0.5 * g_gestureVelocityX + 0.5 * event.scrollingDeltaX / elapsed;
				g_gestureVelocityY = 0.5 * g_gestureVelocityY + 0.5 * event.scrollingDeltaY / elapsed;
			}

			g_lastGestureTime = event.timestamp;
		}

		// A flick lifted while stretched: its momentum, starting further into the stretch, bounces the page on from
		// where the spring has it, at the fingers' speed (as WebKit hands the spring the momentum's velocity).
		if (momentum == NSEventPhaseBegan && g_springFromLift && g_link && event.timestamp - g_liftTime < 0.1)
		{
			g_springFromLift = false;
			bool vertical = g_stretchY != 0;
			double velocity = vertical ? g_gestureVelocityY : g_gestureVelocityX;
			double stretch = vertical ? g_stretchY : g_stretchX;
			if (velocity * stretch > 0)
			{
				startSpring(vertical ? 0 : velocity, vertical ? velocity : 0);
			}

			return true;
		}

		if (momentum != NSEventPhaseNone)
		{
			if (momentum == NSEventPhaseBegan || momentum == NSEventPhaseChanged)
			{
				if (g_lastMomentumTime > 0 && event.timestamp > g_lastMomentumTime)
				{
					double elapsed = event.timestamp - g_lastMomentumTime;
					g_velocityX = event.scrollingDeltaX / elapsed;
					g_velocityY = event.scrollingDeltaY / elapsed;
				}

				g_lastMomentumTime = event.timestamp;
			}

			if (g_ignoreMomentum)
			{
				if (momentum == NSEventPhaseEnded || momentum == NSEventPhaseCancelled)
				{
					g_ignoreMomentum = false;
					g_lastMomentumTime = 0;
				}

				return true;
			}
		}

		double dx = event.scrollingDeltaX;
		double dy = event.scrollingDeltaY;
		// One axis at a time: the one already stretched, else the larger delta (vertical on a tie).
		bool vertical = g_stretchY != 0 || (g_stretchX == 0 && std::fabs(dy) >= std::fabs(dx));
		double delta = vertical ? dy : dx;
		double& force = vertical ? g_forceY : g_forceX;
		double& stretch = vertical ? g_stretchY : g_stretchX;
		// Positive deltas scroll toward the top (or left) edge.
		bool pinned = vertical ? (delta > 0 ? g_top : delta < 0 && g_bottom) : (delta > 0 ? g_left : delta < 0 && g_right);
		bool lifted = phase == NSEventPhaseEnded || phase == NSEventPhaseCancelled;

		if (g_link)
		{
			return true;
		}

		if (stretch == 0 && !pinned)
		{
			// The page scrolls. It's left the edge it scrolled away from, whatever it last reported.
			if (delta != 0)
			{
				(vertical ? (delta < 0 ? g_top : g_bottom) : (delta < 0 ? g_left : g_right)) = false;
			}

			return false;
		}

		if (stretch != 0 && delta * stretch < 0)
		{
			// Back toward the page: the stretch gives way one to one, as the page would scroll, and no further than
			// unstretched (the page scrolls with the next event).
			stretch = std::fabs(delta) >= std::fabs(stretch) ? 0 : stretch + delta;
			force = reboundDeltaForElasticDelta(stretch / kSoftness);
		}

		else
		{
			force += delta;
			stretch = force == 0 ? 0 : std::copysign(std::ceil(std::fabs(elasticDeltaForReboundDelta(force)) * kSoftness), force);
		}

		apply();

		// A fling that reaches the edge bounces: the spring takes over with the fling's speed.
		if (momentum == NSEventPhaseBegan || momentum == NSEventPhaseChanged)
		{
			startSpring(g_velocityX, g_velocityY);
		}

		else if (lifted && (g_stretchX != 0 || g_stretchY != 0))
		{
			startSpring(0, 0);
			g_springFromLift = true;
			g_liftTime = event.timestamp;
		}

		return true;
	}
}

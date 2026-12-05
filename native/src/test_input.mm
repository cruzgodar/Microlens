// In-app input events for tests (see test_input.h).
#import <AppKit/AppKit.h>

#include "test_input.h"
#include "page_view.h"

#include <dlfcn.h>

namespace
{
	NSEventModifierFlags flags(unsigned modifiers)
	{
		NSEventModifierFlags out = 0;
		if (modifiers & 1)
		{
			out |= NSEventModifierFlagShift;
		}

		if (modifiers & 2)
		{
			out |= NSEventModifierFlagControl;
		}

		if (modifiers & 4)
		{
			out |= NSEventModifierFlagOption;
		}

		if (modifiers & 8)
		{
			out |= NSEventModifierFlagCommand;
		}

		return out;
	}

	// NSEventPhase to the CGEvent field's values.
	int64_t scrollPhase(int phase)
	{
		switch (phase)
		{
			case 1: return 1;    // began
			case 4: return 2;    // changed
			case 8: return 4;    // ended
			case 16: return 8;   // cancelled
			case 32: return 128; // may begin
			default: return 0;
		}
	}

	int64_t momentumPhase(int phase)
	{
		switch (phase)
		{
			case 1: return 1; // begin
			case 4: return 2; // continue
			case 8: return 3; // end
			default: return 0;
		}
	}

	// Window points from the content view's top-left to the window's base coordinates.
	NSPoint windowPoint(NSWindow* window, double x, double y)
	{
		NSView* content = window.contentView;
		NSPoint local = content.isFlipped ? NSMakePoint(x, y) : NSMakePoint(x, NSHeight(content.bounds) - y);
		return [content convertPoint:local toView:nil];
	}

	NSEvent* scrollEvent(NSWindow* window, const testinput::Event& e)
	{
		CGEventRef cg = CGEventCreateScrollWheelEvent2(nullptr, kCGScrollEventUnitPixel, 2, (int32_t)e.dy, (int32_t)e.dx, 0);
		if (!cg)
		{
			return nil;
		}

		// Global display coordinates, from the top-left of the primary display.
		NSPoint screen = [window convertPointToScreen:windowPoint(window, e.x, e.y)];
		double primaryHeight = NSHeight(NSScreen.screens.firstObject.frame);
		CGEventSetLocation(cg, CGPointMake(screen.x, primaryHeight - screen.y));
		// Where in the window (from its top-left corner), which NSEvent reads as locationInWindow once the event has a
		// window. Private, so looked up.
		using SetWindowLocation = void (*)(CGEventRef, CGPoint);
		static auto setWindowLocation = (SetWindowLocation)dlsym(RTLD_DEFAULT, "CGEventSetWindowLocation");
		if (setWindowLocation)
		{
			NSPoint base = windowPoint(window, e.x, e.y);
			setWindowLocation(cg, CGPointMake(base.x, NSHeight(window.frame) - base.y));
		}
		CGEventSetFlags(cg, (CGEventFlags)flags(e.modifiers));
		CGEventSetIntegerValueField(cg, kCGScrollWheelEventIsContinuous, 1);
		CGEventSetIntegerValueField(cg, kCGScrollWheelEventPointDeltaAxis1, (int64_t)e.dy);
		CGEventSetIntegerValueField(cg, kCGScrollWheelEventPointDeltaAxis2, (int64_t)e.dx);
		CGEventSetDoubleValueField(cg, kCGScrollWheelEventFixedPtDeltaAxis1, e.dy);
		CGEventSetDoubleValueField(cg, kCGScrollWheelEventFixedPtDeltaAxis2, e.dx);
		CGEventSetIntegerValueField(cg, kCGScrollWheelEventScrollPhase, scrollPhase(e.phase));
		CGEventSetIntegerValueField(cg, kCGScrollWheelEventMomentumPhase, momentumPhase(e.momentumPhase));
		CGEventSetIntegerValueField(cg, kCGMouseEventWindowUnderMousePointer, window.windowNumber);
		CGEventSetIntegerValueField(cg, kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent, window.windowNumber);
		// The window the event is for (CGSEventRecord's window field, which NSEvent reads as windowNumber).
		CGEventSetIntegerValueField(cg, (CGEventField)51, window.windowNumber);
		NSEvent* event = [NSEvent eventWithCGEvent:cg];
		CFRelease(cg);
		return event;
	}

	NSEvent* mouseEvent(NSWindow* window, const testinput::Event& e)
	{
		NSEventType type;
		bool right = e.button == 1;
		if (e.type == "mouseDown")
		{
			type = right ? NSEventTypeRightMouseDown : NSEventTypeLeftMouseDown;
		}

		else if (e.type == "mouseUp")
		{
			type = right ? NSEventTypeRightMouseUp : NSEventTypeLeftMouseUp;
		}

		else if (e.type == "mouseDrag")
		{
			type = right ? NSEventTypeRightMouseDragged : NSEventTypeLeftMouseDragged;
		}

		else
		{
			type = NSEventTypeMouseMoved;
		}

		return [NSEvent mouseEventWithType:type
			location:windowPoint(window, e.x, e.y)
			modifierFlags:flags(e.modifiers)
			timestamp:NSProcessInfo.processInfo.systemUptime
			windowNumber:window.windowNumber
			context:nil
			eventNumber:0
			clickCount:type == NSEventTypeMouseMoved ? 0 : e.clickCount
			pressure:(e.type == "mouseDown" || e.type == "mouseDrag") ? 1 : 0];
	}

	NSEvent* keyEvent(NSWindow* window, const testinput::Event& e)
	{
		return [NSEvent keyEventWithType:e.type == "keyDown" ? NSEventTypeKeyDown : NSEventTypeKeyUp
			location:NSZeroPoint
			modifierFlags:flags(e.modifiers)
			timestamp:NSProcessInfo.processInfo.systemUptime
			windowNumber:window.windowNumber
			context:nil
			characters:[NSString stringWithUTF8String:e.characters.c_str()]
			charactersIgnoringModifiers:[NSString stringWithUTF8String:e.charactersIgnoringModifiers.c_str()]
			isARepeat:NO
			keyCode:(unsigned short)e.keyCode];
	}
}

namespace testinput
{
	std::string send(const Event& e)
	{
		NSView* view = (__bridge NSView*)pageview::nativeView();
		NSWindow* window = view.window;
		if (!window)
		{
			return "no browser window";
		}

		NSEvent* event = nil;
		if (e.type == "scroll")
		{
			event = scrollEvent(window, e);
		}

		else if (e.type == "keyDown" || e.type == "keyUp")
		{
			event = keyEvent(window, e);
		}

		else if (e.type == "mouseDown" || e.type == "mouseUp" || e.type == "mouseMove" || e.type == "mouseDrag")
		{
			event = mouseEvent(window, e);
		}

		else
		{
			return "unknown event type " + e.type;
		}

		if (!event)
		{
			return "couldn't make the " + e.type + " event";
		}

		if (getenv("TIDEPOOL_TEST_DEBUG"))
		{
			NSLog(@"testinput %s: window %ld (ours %ld) at %@, phase %ld, deltas %.1f %.1f", e.type.c_str(), (long)event.windowNumber, (long)window.windowNumber, NSStringFromPoint(event.locationInWindow), (long)(event.type == NSEventTypeScrollWheel ? event.phase : 0), event.type == NSEventTypeScrollWheel ? event.scrollingDeltaX : 0, event.type == NSEventTypeScrollWheel ? event.scrollingDeltaY : 0);
		}

		if (e.queue)
		{
			[NSApp postEvent:event atStart:NO];
			return "";
		}

		// Key equivalents go as AppKit sends them: the window's views first, then the menu, then a plain key down.
		// Dispatching to the window rather than through NSApp works while the app is in the background (no key window)
		// and doesn't activate it.
		if (event.type == NSEventTypeKeyDown && (event.modifierFlags & NSEventModifierFlagCommand))
		{
			if ([window performKeyEquivalent:event] || [NSApp.mainMenu performKeyEquivalent:event])
			{
				return "";
			}
		}

		if (event.type == NSEventTypeScrollWheel)
		{
			// Through NSApp so local event monitors (two-finger swipes) see it.
			[NSApp sendEvent:event];
		}

		else
		{
			// Monitors don't see events sent to the window, so the glass gets them as from its monitor.
			pageview::glassMouse((__bridge void*)event);
			[window sendEvent:event];
		}

		return "";
	}
}

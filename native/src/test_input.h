// Test hook: native input events made inside the app and handed to AppKit, so they take the same path as real input
// (menus, key equivalents, Chromium's event handling, scroll monitors) without any permission to post system events.
// Main (Cocoa) thread only; used by the MICROLENS_TEST harness (app/test-hook.ts).
#pragma once

#include <string>

namespace testinput
{
	struct Event
	{
		// keyDown, keyUp, mouseDown, mouseUp, mouseMove, mouseDrag, scroll
		std::string type;
		// Window points from the content view's top-left corner.
		double x = 0;
		double y = 0;
		int button = 0;      // 0 left, 1 right
		int clickCount = 1;
		// 1 shift, 2 control, 4 option, 8 command
		unsigned modifiers = 0;
		std::string characters;
		std::string charactersIgnoringModifiers;
		int keyCode = 0;     // macOS virtual key code (kVK_*)
		// Scroll pixels, as NSEvent.scrollingDeltaX/Y: positive dy scrolls up (the reverse of DOM wheel deltas).
		double dx = 0;
		double dy = 0;
		int phase = 0;         // NSEventPhase: 1 began, 2 stationary, 4 changed, 8 ended, 16 cancelled, 32 may begin
		int momentumPhase = 0; // NSEventPhase for momentum events
		// Post to the app's event queue (as real input arrives) instead of dispatching now. Gesture tracking
		// (two-finger swipes) needs queued scrolls.
		bool queue = false;
	};

	// Returns an error or "".
	std::string send(const Event& event);
}

// Two-finger swipes over the page area go back and forward, as in Safari. Main (Cocoa) thread only.
#pragma once

#include <functional>
#include <string>

namespace swipe
{
	// type: "begin", "progress", "commit" (the fingers lifted past the threshold: navigate), "cancel", or "done" (the
	// spring back or away finished). progress: 0 to 1, how far the swipe has gone toward navigating.
	using Handler = std::function<void(const std::string& type, bool back, double progress)>;

	// Watches the window's scroll events (after pageview::attach).
	void start(Handler handler);

	// Which ways a swipe may go now: there's history that way and the page is scrolled to that edge.
	void setEdges(bool back, bool forward);

	void stop();
}

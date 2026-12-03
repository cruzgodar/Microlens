// The addon's single OpenXR thread: instance, session, swapchains and the frame loop.
#pragma once

#include <cstdint>
#include <functional>
#include <string>

namespace xr
{
	// Called on the OpenXR thread. type is "log", "state", "session" (JSON: eyeWidth, eyeHeight,
	// refreshHz; once per session), "frame" (JSON view message for the page, every frame), "pose" (JSON, ~10 Hz)
	// or "exited" (always last).
	using EventFn = std::function<void(const std::string& type, const std::string& message)>;

	struct Stats
	{
		bool running = false;
		double fps = 0;
		uint64_t framesSubmitted = 0;
		uint64_t framesDropped = 0;
		std::string state = "none";
		std::string lastError;
	};

	// Starts the OpenXR thread. Returns false if it is already running. Never blocks on OpenXR.
	bool start(EventFn emit);

	// Asks the thread to end the session and exit; "exited" is emitted when it has. Never blocks.
	void stop();

	// Stops and joins the thread. Blocks; only for addon teardown.
	void shutdown();

	// Page views are located this many display periods past each frame's predicted display time.
	void setPipelineLatency(double frames);

	// Debug: while the real views are invalid (headset asleep), send synthetic page views instead of none.
	void setDebugFakeViews(bool enabled);

	// Page frames that may be sent but not yet painted before new poses are held back (0 = unlimited).
	void setMaxFramesInFlight(int frames);

	// Queues a vibration (hand 0 left, 1 right; amplitude 0..1) for the OpenXR thread's next frame. Any thread.
	void applyHaptic(int hand, float amplitude, double durationMs);

	Stats getStats();
}

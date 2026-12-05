// The addon's single OpenXR thread: instance, session, swapchains and the frame loop.
#pragma once

#include <cstdint>
#include <functional>
#include <string>

namespace xr
{
	// Called on the OpenXR thread. type is "log", "state", "session" (JSON: eyeWidth, eyeHeight, refreshHz,
	// maxRenderScale; once, the first time the headset is reached), "headset" ("connected" or "unavailable", when
	// that changes), "refresh" (JSON: refreshHz), "frame" (JSON view message for the page, every
	// frame of a headset session), "pose" (JSON, ~10 Hz), "ended" (the runtime ended or couldn't create the headset
	// session while the page was in VR) or "exited" (always last).
	using EventFn = std::function<void(const std::string& type, const std::string& message)>;

	struct Stats
	{
		bool running = false;
		double fps = 0;
		uint64_t framesSubmitted = 0;
		uint64_t framesDropped = 0;
		std::string state = "none";
		std::string lastError;
		// Per-second snapshot for the shell's stats line (last full second).
		double refreshHz = 0;
		double paintsPerSec = 0;
		uint64_t staleFrames = 0;   // frames that reused the previous page surface
		uint64_t heldBack = 0;      // poses held back by backpressure
		uint64_t untagged = 0;
		uint64_t tooOld = 0;
		double frameAgeMean = 0;    // OpenXR frames from pose to submit
		double surfaceAgeMs = 0;
		int pageEyeWidth = 0;
		int pageEyeHeight = 0;
		bool leftController = false;
		bool rightController = false;
	};

	// Starts the OpenXR thread. Returns false if it is already running. Never blocks on OpenXR.
	bool start(EventFn emit);

	// Asks the thread to end the session and exit; "exited" is emitted when it has. Never blocks.
	void stop();

	// Stops and joins the thread. Blocks; only for addon teardown.
	void shutdown();

	// Page views are located this many display periods past each frame's predicted display time. Negative: auto,
	// the running mean frame age (so views are predicted for when their frame is shown).
	void setPipelineLatency(double frames);

	// Debug: while the real views are invalid (headset asleep), send synthetic page views instead of none.
	void setDebugFakeViews(bool enabled);

	// Page frames that may be sent but not yet painted before new poses are held back (0 = unlimited).
	void setMaxFramesInFlight(int frames);

	// Frame pacing: 0 auto (show the page frame from 1 or 2 frames back, whichever arrives reliably), 1 or 2 fixed,
	// -1 the newest paint (no pacing).
	void setFramePacing(int pacing);

	// At target age 1, the longest time (ms) a frame waits for a late paint (capped at 0.4 display periods).
	void setPaintWait(double ms);

	// Headset refresh rate to request at the next start (the nearest one it offers; 0 = leave it).
	void setRefreshRate(double hz);

	// Swapchains are created at this times the recommended size (at least 1, at most the runtime's maximum), so the
	// page can render above 100%. Takes effect at the next start.
	void setSwapchainScale(double scale);

	// Whether the page has a WebXR session. Each time it gets one, a headset session is created, and it is ended
	// when the page's ends; without one the headset stays in WiVRn's lobby.
	void setPageXrActive(bool active);

	// Looks for the headset now, if it isn't connected (otherwise that's done every 2 s).
	void probeHeadset();

	// Queues a vibration (hand 0 left, 1 right; amplitude 0..1) for the OpenXR thread's next frame. Any thread.
	void applyHaptic(int hand, float amplitude, double durationMs);

	Stats getStats();
}

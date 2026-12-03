// Touch controller input through OpenXR actions: grip and aim poses, buttons, thumbsticks, haptics.
#pragma once

#include <openxr/openxr.h>

#include <functional>
#include <string>

namespace input
{
	// Gamepad slots, in the WebXR xr-standard order IWER's Touch config uses.
	enum Slot
	{
		Trigger = 0,
		Squeeze = 1,
		// 2: touchpad (none on Touch)
		Thumbstick = 3,
		ButtonLower = 4, // X (left), A (right)
		ButtonUpper = 5, // Y (left), B (right)
		Thumbrest = 6,
		Menu = 7, // left only
		SlotCount = 8,
	};

	struct Hand
	{
		bool active = false; // the runtime has a controller bound for this hand
		bool gripValid = false;
		bool aimValid = false;
		XrPosef grip { { 0, 0, 0, 1 }, { 0, 0, 0 } };
		XrPosef aim { { 0, 0, 0, 1 }, { 0, 0, 0 } };
		float values[SlotCount] = {};
		unsigned pressed = 0; // bit per slot
		unsigned touched = 0; // bit per slot; pressed implies touched
		float thumbX = 0;
		float thumbY = 0; // OpenXR convention: +1 is forward
	};

	using CheckFn = std::function<bool(XrResult, const char*, bool perFrame)>;
	using LogFn = std::function<void(const std::string&)>;

	class Input
	{
	public:
		// Creates the action set and spaces, suggests Touch bindings and attaches. Call once after xrCreateSession.
		bool init(XrInstance instance, XrSession session, CheckFn check, LogFn log);

		// xrSyncActions and button state. Once per frame, before locate.
		void sync();

		// Grip and aim poses in base at time (same time and space as the page's views).
		void locate(XrSpace base, XrTime time);

		// Logs the bound interaction profile per hand (on XR_TYPE_EVENT_DATA_INTERACTION_PROFILE_CHANGED).
		void logProfiles();

		// Vibrates one hand (0 left, 1 right). amplitude 0..1; frequency 0 = runtime default.
		void haptic(int hand, float amplitude, double durationMs, float frequencyHz);

		void destroy();

		Hand hands[2];

	private:
		XrInstance instance_ = XR_NULL_HANDLE;
		XrSession session_ = XR_NULL_HANDLE;
		CheckFn check_;
		LogFn log_;
		XrActionSet set_ = XR_NULL_HANDLE;
		XrPath handPaths_[2] = {};
		XrAction grip_ = XR_NULL_HANDLE;
		XrAction aim_ = XR_NULL_HANDLE;
		XrAction trigger_ = XR_NULL_HANDLE;
		XrAction triggerTouch_ = XR_NULL_HANDLE;
		XrAction squeeze_ = XR_NULL_HANDLE;
		XrAction stick_ = XR_NULL_HANDLE;
		XrAction stickClick_ = XR_NULL_HANDLE;
		XrAction stickTouch_ = XR_NULL_HANDLE;
		XrAction lower_ = XR_NULL_HANDLE;
		XrAction lowerTouch_ = XR_NULL_HANDLE;
		XrAction upper_ = XR_NULL_HANDLE;
		XrAction upperTouch_ = XR_NULL_HANDLE;
		XrAction thumbrest_ = XR_NULL_HANDLE;
		XrAction menu_ = XR_NULL_HANDLE;
		XrAction vibrate_ = XR_NULL_HANDLE;
		XrSpace gripSpaces_[2] = { XR_NULL_HANDLE, XR_NULL_HANDLE };
		XrSpace aimSpaces_[2] = { XR_NULL_HANDLE, XR_NULL_HANDLE };
		bool ready_ = false;

		XrAction makeAction(const char* name, const char* localized, XrActionType type);
		float getFloat(XrAction action, int hand, bool* active = nullptr);
		bool getBool(XrAction action, int hand);
	};
}

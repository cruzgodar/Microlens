// Touch controller input through OpenXR actions.
#include "input.h"

#include <cstdio>
#include <cstring>
#include <vector>

namespace input
{
	namespace
	{
		const char* handNames[2] = { "left", "right" };
		const char* slotNames[2][SlotCount] = {
			{ "trigger", "squeeze", "touchpad", "thumbstick", "x-button", "y-button", "thumbrest", "menu" },
			{ "trigger", "squeeze", "touchpad", "thumbstick", "a-button", "b-button", "thumbrest", "menu" },
		};

		// Analog press with hysteresis, so select/squeeze events don't flicker at the threshold.
		const float pressAt = 0.5f;
		const float releaseAt = 0.4f;
	}

	XrAction Input::makeAction(const char* name, const char* localized, XrActionType type)
	{
		XrActionCreateInfo ai { XR_TYPE_ACTION_CREATE_INFO };
		strncpy(ai.actionName, name, sizeof(ai.actionName) - 1);
		strncpy(ai.localizedActionName, localized, sizeof(ai.localizedActionName) - 1);
		ai.actionType = type;
		ai.countSubactionPaths = 2;
		ai.subactionPaths = handPaths_;
		XrAction action = XR_NULL_HANDLE;
		std::string what = std::string("xrCreateAction(") + name + ")";
		check_(xrCreateAction(set_, &ai, &action), what.c_str(), false);
		return action;
	}

	bool Input::init(XrInstance instance, XrSession session, CheckFn check, LogFn log)
	{
		instance_ = instance;
		session_ = session;
		check_ = std::move(check);
		log_ = std::move(log);

		XrActionSetCreateInfo si { XR_TYPE_ACTION_SET_CREATE_INFO };
		strcpy(si.actionSetName, "microlens");
		strcpy(si.localizedActionSetName, "Microlens");
		if (!check_(xrCreateActionSet(instance, &si, &set_), "xrCreateActionSet", false))
		{
			return false;
		}

		check_(xrStringToPath(instance, "/user/hand/left", &handPaths_[0]), "xrStringToPath(/user/hand/left)", false);
		check_(xrStringToPath(instance, "/user/hand/right", &handPaths_[1]), "xrStringToPath(/user/hand/right)", false);

		grip_ = makeAction("grip_pose", "Grip pose", XR_ACTION_TYPE_POSE_INPUT);
		aim_ = makeAction("aim_pose", "Aim pose", XR_ACTION_TYPE_POSE_INPUT);
		trigger_ = makeAction("trigger", "Trigger", XR_ACTION_TYPE_FLOAT_INPUT);
		triggerTouch_ = makeAction("trigger_touch", "Trigger touch", XR_ACTION_TYPE_BOOLEAN_INPUT);
		squeeze_ = makeAction("squeeze", "Squeeze", XR_ACTION_TYPE_FLOAT_INPUT);
		stick_ = makeAction("thumbstick", "Thumbstick", XR_ACTION_TYPE_VECTOR2F_INPUT);
		stickClick_ = makeAction("thumbstick_click", "Thumbstick click", XR_ACTION_TYPE_BOOLEAN_INPUT);
		stickTouch_ = makeAction("thumbstick_touch", "Thumbstick touch", XR_ACTION_TYPE_BOOLEAN_INPUT);
		lower_ = makeAction("button_lower", "A or X", XR_ACTION_TYPE_BOOLEAN_INPUT);
		lowerTouch_ = makeAction("button_lower_touch", "A or X touch", XR_ACTION_TYPE_BOOLEAN_INPUT);
		upper_ = makeAction("button_upper", "B or Y", XR_ACTION_TYPE_BOOLEAN_INPUT);
		upperTouch_ = makeAction("button_upper_touch", "B or Y touch", XR_ACTION_TYPE_BOOLEAN_INPUT);
		thumbrest_ = makeAction("thumbrest_touch", "Thumbrest touch", XR_ACTION_TYPE_BOOLEAN_INPUT);
		menu_ = makeAction("menu", "Menu", XR_ACTION_TYPE_BOOLEAN_INPUT);
		vibrate_ = makeAction("haptic", "Vibration", XR_ACTION_TYPE_VIBRATION_OUTPUT);

		struct Binding
		{
			XrAction action;
			const char* suffix;
		};
		const Binding perHand[] = {
			{ grip_, "input/grip/pose" },
			{ aim_, "input/aim/pose" },
			{ trigger_, "input/trigger/value" },
			{ triggerTouch_, "input/trigger/touch" },
			{ squeeze_, "input/squeeze/value" },
			{ stick_, "input/thumbstick" },
			{ stickClick_, "input/thumbstick/click" },
			{ stickTouch_, "input/thumbstick/touch" },
			{ thumbrest_, "input/thumbrest/touch" },
			{ vibrate_, "output/haptic" },
		};

		std::vector<std::string> paths;
		std::vector<XrAction> actions;
		for (int h = 0; h < 2; h++)
		{
			std::string prefix = std::string("/user/hand/") + handNames[h] + "/";
			for (const Binding& b : perHand)
			{
				paths.push_back(prefix + b.suffix);
				actions.push_back(b.action);
			}

			paths.push_back(prefix + (h == 0 ? "input/x/click" : "input/a/click"));
			actions.push_back(lower_);
			paths.push_back(prefix + (h == 0 ? "input/x/touch" : "input/a/touch"));
			actions.push_back(lowerTouch_);
			paths.push_back(prefix + (h == 0 ? "input/y/click" : "input/b/click"));
			actions.push_back(upper_);
			paths.push_back(prefix + (h == 0 ? "input/y/touch" : "input/b/touch"));
			actions.push_back(upperTouch_);
		}

		// The right hand's system button is reserved by the runtime.
		paths.push_back("/user/hand/left/input/menu/click");
		actions.push_back(menu_);

		std::vector<XrActionSuggestedBinding> bindings;
		for (size_t i = 0; i < paths.size(); i++)
		{
			XrPath path = XR_NULL_PATH;
			std::string what = "xrStringToPath(" + paths[i] + ")";
			if (check_(xrStringToPath(instance, paths[i].c_str(), &path), what.c_str(), false))
			{
				bindings.push_back({ actions[i], path });
			}
		}

		XrPath profile = XR_NULL_PATH;
		check_(xrStringToPath(instance, "/interaction_profiles/oculus/touch_controller", &profile), "xrStringToPath(touch_controller)", false);
		XrInteractionProfileSuggestedBinding sb { XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING };
		sb.interactionProfile = profile;
		sb.countSuggestedBindings = (uint32_t)bindings.size();
		sb.suggestedBindings = bindings.data();
		if (!check_(xrSuggestInteractionProfileBindings(instance, &sb), "xrSuggestInteractionProfileBindings(oculus/touch_controller)", false))
		{
			return false;
		}

		log_("input: suggested " + std::to_string(bindings.size()) + " bindings for /interaction_profiles/oculus/touch_controller");

		for (int h = 0; h < 2; h++)
		{
			XrActionSpaceCreateInfo ci { XR_TYPE_ACTION_SPACE_CREATE_INFO };
			ci.subactionPath = handPaths_[h];
			ci.poseInActionSpace.orientation.w = 1;
			ci.action = grip_;
			check_(xrCreateActionSpace(session, &ci, &gripSpaces_[h]), (std::string("xrCreateActionSpace(grip ") + handNames[h] + ")").c_str(), false);
			ci.action = aim_;
			check_(xrCreateActionSpace(session, &ci, &aimSpaces_[h]), (std::string("xrCreateActionSpace(aim ") + handNames[h] + ")").c_str(), false);
		}

		XrSessionActionSetsAttachInfo ai { XR_TYPE_SESSION_ACTION_SETS_ATTACH_INFO };
		ai.countActionSets = 1;
		ai.actionSets = &set_;
		ready_ = check_(xrAttachSessionActionSets(session, &ai), "xrAttachSessionActionSets", false);
		return ready_;
	}

	float Input::getFloat(XrAction action, int hand, bool* active)
	{
		XrActionStateGetInfo gi { XR_TYPE_ACTION_STATE_GET_INFO };
		gi.action = action;
		gi.subactionPath = handPaths_[hand];
		XrActionStateFloat st { XR_TYPE_ACTION_STATE_FLOAT };
		if (!check_(xrGetActionStateFloat(session_, &gi, &st), "xrGetActionStateFloat", true))
		{
			return 0;
		}

		if (active)
		{
			*active = st.isActive;
		}

		return st.isActive ? st.currentState : 0;
	}

	bool Input::getBool(XrAction action, int hand)
	{
		XrActionStateGetInfo gi { XR_TYPE_ACTION_STATE_GET_INFO };
		gi.action = action;
		gi.subactionPath = handPaths_[hand];
		XrActionStateBoolean st { XR_TYPE_ACTION_STATE_BOOLEAN };
		if (!check_(xrGetActionStateBoolean(session_, &gi, &st), "xrGetActionStateBoolean", true))
		{
			return false;
		}

		return st.isActive && st.currentState;
	}

	void Input::sync()
	{
		if (!ready_)
		{
			return;
		}

		XrActiveActionSet active { set_, XR_NULL_PATH };
		XrActionsSyncInfo si { XR_TYPE_ACTIONS_SYNC_INFO };
		si.countActiveActionSets = 1;
		si.activeActionSets = &active;
		XrResult r = xrSyncActions(session_, &si);
		check_(r, "xrSyncActions", true);
		bool focused = r == XR_SUCCESS;

		for (int h = 0; h < 2; h++)
		{
			Hand& hand = hands[h];
			unsigned wasPressed = hand.pressed;
			bool wasActive = hand.active;

			XrActionStateGetInfo gi { XR_TYPE_ACTION_STATE_GET_INFO };
			gi.action = grip_;
			gi.subactionPath = handPaths_[h];
			XrActionStatePose pose { XR_TYPE_ACTION_STATE_POSE };
			check_(xrGetActionStatePose(session_, &gi, &pose), "xrGetActionStatePose", true);
			hand.active = focused && pose.isActive;

			float trigger = getFloat(trigger_, h);
			float squeeze = getFloat(squeeze_, h);

			XrActionStateVector2f stick { XR_TYPE_ACTION_STATE_VECTOR2F };
			gi.action = stick_;
			check_(xrGetActionStateVector2f(session_, &gi, &stick), "xrGetActionStateVector2f", true);
			hand.thumbX = stick.isActive ? stick.currentState.x : 0;
			hand.thumbY = stick.isActive ? stick.currentState.y : 0;

			bool stickClick = getBool(stickClick_, h);
			bool lower = getBool(lower_, h);
			bool upper = getBool(upper_, h);
			bool menu = h == 0 && getBool(menu_, h);

			auto analogPressed = [&](Slot slot, float value)
			{
				bool was = (wasPressed >> slot) & 1;
				return was ? value >= releaseAt : value >= pressAt;
			};

			bool pressed[SlotCount] = {};
			bool touched[SlotCount] = {};
			pressed[Trigger] = analogPressed(Trigger, trigger);
			pressed[Squeeze] = analogPressed(Squeeze, squeeze);
			pressed[Thumbstick] = stickClick;
			pressed[ButtonLower] = lower;
			pressed[ButtonUpper] = upper;
			pressed[Menu] = menu;
			touched[Trigger] = getBool(triggerTouch_, h) || trigger > 0;
			touched[Squeeze] = squeeze > 0;
			touched[Thumbstick] = getBool(stickTouch_, h);
			touched[ButtonLower] = getBool(lowerTouch_, h);
			touched[ButtonUpper] = getBool(upperTouch_, h);
			touched[Thumbrest] = getBool(thumbrest_, h);

			hand.values[Trigger] = trigger;
			hand.values[Squeeze] = squeeze;
			hand.pressed = 0;
			hand.touched = 0;
			for (int i = 0; i < SlotCount; i++)
			{
				if (i != Trigger && i != Squeeze)
				{
					hand.values[i] = pressed[i] ? 1 : 0;
				}

				hand.pressed |= (pressed[i] ? 1u : 0u) << i;
				hand.touched |= (pressed[i] || touched[i] ? 1u : 0u) << i;
			}

			if (hand.active != wasActive)
			{
				log_(std::string("input: ") + handNames[h] + " controller " + (hand.active ? "active" : "inactive"));
			}

			unsigned changed = hand.pressed ^ wasPressed;
			for (int i = 0; i < SlotCount; i++)
			{
				if ((changed >> i) & 1)
				{
					bool down = (hand.pressed >> i) & 1;
					char buf[96];
					snprintf(buf, sizeof(buf), "input: %s %s %s", handNames[h], slotNames[h][i], down ? "pressed" : "released");
					log_(buf);
				}
			}
		}
	}

	void Input::locate(XrSpace base, XrTime time)
	{
		for (int h = 0; h < 2; h++)
		{
			Hand& hand = hands[h];
			hand.gripValid = false;
			hand.aimValid = false;
			if (!hand.active)
			{
				continue;
			}

			XrSpaceLocation loc { XR_TYPE_SPACE_LOCATION };
			const XrSpaceLocationFlags need = XR_SPACE_LOCATION_POSITION_VALID_BIT | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT;
			if (check_(xrLocateSpace(gripSpaces_[h], base, time, &loc), "xrLocateSpace(grip)", true) && (loc.locationFlags & need) == need)
			{
				hand.grip = loc.pose;
				hand.gripValid = true;
			}

			loc = { XR_TYPE_SPACE_LOCATION };
			if (check_(xrLocateSpace(aimSpaces_[h], base, time, &loc), "xrLocateSpace(aim)", true) && (loc.locationFlags & need) == need)
			{
				hand.aim = loc.pose;
				hand.aimValid = true;
			}
		}
	}

	void Input::logProfiles()
	{
		for (int h = 0; h < 2; h++)
		{
			XrInteractionProfileState st { XR_TYPE_INTERACTION_PROFILE_STATE };
			if (!check_(xrGetCurrentInteractionProfile(session_, handPaths_[h], &st), "xrGetCurrentInteractionProfile", false))
			{
				continue;
			}

			std::string name = "(none)";
			if (st.interactionProfile != XR_NULL_PATH)
			{
				char buf[XR_MAX_PATH_LENGTH];
				uint32_t len = 0;
				if (XR_SUCCEEDED(xrPathToString(instance_, st.interactionProfile, sizeof(buf), &len, buf)))
				{
					name = buf;
				}
			}

			log_(std::string("input: ") + handNames[h] + " hand interaction profile " + name);
		}
	}

	void Input::haptic(int hand, float amplitude, double durationMs, float frequencyHz)
	{
		if (!ready_ || hand < 0 || hand > 1)
		{
			return;
		}

		XrHapticActionInfo hi { XR_TYPE_HAPTIC_ACTION_INFO };
		hi.action = vibrate_;
		hi.subactionPath = handPaths_[hand];
		XrHapticVibration v { XR_TYPE_HAPTIC_VIBRATION };
		v.amplitude = amplitude < 0 ? 0 : amplitude > 1 ? 1 : amplitude;
		v.duration = durationMs > 0 ? (XrDuration)(durationMs * 1e6) : XR_MIN_HAPTIC_DURATION;
		v.frequency = frequencyHz > 0 ? frequencyHz : XR_FREQUENCY_UNSPECIFIED;
		check_(xrApplyHapticFeedback(session_, &hi, reinterpret_cast<XrHapticBaseHeader*>(&v)), "xrApplyHapticFeedback", true);
	}

	void Input::destroy()
	{
		for (int h = 0; h < 2; h++)
		{
			if (gripSpaces_[h] != XR_NULL_HANDLE)
			{
				xrDestroySpace(gripSpaces_[h]);
				gripSpaces_[h] = XR_NULL_HANDLE;
			}

			if (aimSpaces_[h] != XR_NULL_HANDLE)
			{
				xrDestroySpace(aimSpaces_[h]);
				aimSpaces_[h] = XR_NULL_HANDLE;
			}
		}

		if (set_ != XR_NULL_HANDLE)
		{
			check_(xrDestroyActionSet(set_), "xrDestroyActionSet", false);
			set_ = XR_NULL_HANDLE;
		}

		ready_ = false;
	}
}

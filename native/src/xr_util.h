// Small OpenXR helpers shared by the addon sources.
#pragma once

#include <openxr/openxr.h>
#include <openxr/openxr_reflection.h>

#include <string>

#define MICROLENS_ENUM_CASE(name, value) \
	case name: \
		return #name;

inline std::string resultString(XrResult r)
{
	switch (r)
	{
		XR_LIST_ENUM_XrResult(MICROLENS_ENUM_CASE)
		default:
			return "XrResult(" + std::to_string(r) + ")";
	}
}

inline std::string sessionStateString(XrSessionState s)
{
	switch (s)
	{
		XR_LIST_ENUM_XrSessionState(MICROLENS_ENUM_CASE)
		default:
			return "XrSessionState(" + std::to_string(s) + ")";
	}
}

inline std::string versionString(XrVersion v)
{
	return std::to_string(XR_VERSION_MAJOR(v)) + "." + std::to_string(XR_VERSION_MINOR(v)) + "."
		+ std::to_string(XR_VERSION_PATCH(v));
}

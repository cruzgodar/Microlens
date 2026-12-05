// OpenXR instance, session, swapchains and frame thread. The instance lives as long as the app; a session only while
// the page is in VR (otherwise the headset stays in WiVRn's lobby). Each frame copies the page frame (left/right
// halves) into the eyes.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <openxr/openxr.h>
#include <openxr/openxr_platform.h>

#include "input.h"
#include "surface_blit.h"
#include "xr_session.h"
#include "xr_util.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdarg>
#include <cstring>
#include <deque>
#include <mutex>
#include <set>
#include <thread>
#include <time.h>
#include <vector>

namespace
{
	using Clock = std::chrono::steady_clock;

	struct Eye
	{
		XrSwapchain swapchain = XR_NULL_HANDLE;
		int32_t width = 0;  // swapchain size: the recommended size times the swapchain scale
		int32_t height = 0;
		int32_t recommendedWidth = 0;
		int32_t recommendedHeight = 0;
		std::vector<id<MTLTexture>> images;
	};

	// The views sent to the page for one OpenXR frame, kept so the frame the page renders can be submitted with
	// exactly the pose it was rendered from.
	struct SentPose
	{
		uint64_t id = 0;
		XrSpace space = XR_NULL_HANDLE;
		XrView views[2] = { { XR_TYPE_VIEW }, { XR_TYPE_VIEW } };
		std::chrono::steady_clock::time_point sentAt;
		XrTime target = 0;    // the display time the views were predicted for (0 = synthetic views)
		bool checked = false; // prediction error measured
	};

	// A GPU-bound page at 15 paints/s with 2 frames in flight is ~20 frames (at 120 Hz) behind its poses, so keep
	// about 4 s of them.
	const size_t sentPoseCount = 512;

	struct Session
	{
		XrInstance instance = XR_NULL_HANDLE;
		XrDebugUtilsMessengerEXT messenger = XR_NULL_HANDLE;
		XrSystemId system = XR_NULL_SYSTEM_ID;
		XrSession session = XR_NULL_HANDLE;
		XrSpace localSpace = XR_NULL_HANDLE;
		XrSpace stageSpace = XR_NULL_HANDLE;
		XrSpace viewSpace = XR_NULL_HANDLE;
		id<MTLDevice> device = nil;
		id<MTLCommandQueue> queue = nil;
		Eye eyes[2];
		input::Input input;
		bool inputReady = false;
		double announcedHz = 0; // refresh rate last told to JS
		double swapchainScale = 1; // swapchain size over the recommended size, after the limits below
		int rateMismatch = 0;   // consecutive frames whose period disagrees with announcedHz
		bool lastFreshBlack = false;
		MTLSize pageEyeSize = MTLSizeMake(0, 0, 0); // per-eye size of the last page frame copied
		uint64_t blackRunStart = 0;
		int blackRunsLogged = 0;
		uint64_t frameId = 0;
		std::vector<SentPose> sentPoses = std::vector<SentPose>(sentPoseCount);
		// Backpressure: ids sent to the page that it hasn't painted yet (by the newest frame id tag read back).
		std::deque<uint64_t> inFlight;
		uint64_t lastPaintedId = 0;
		std::vector<SurfaceArrival> arrivals;
		int targetAge = 2;   // frame pacing: each frame shows the page frame rendered this many frames earlier
		int goodSeconds = 0; // consecutive seconds in which every paint arrived early enough for targetAge 1
		Clock::time_point lastTagAt {};
		PFN_xrConvertTimespecTimeToTimeKHR toXrTime = nullptr;
		bool haveRefreshRate = false;
		float requestedRate = 0;           // the rate --refresh-rate resolved to (0 = none)
		int rateRetries = 0;               // consecutive seconds the headset was at another rate
		PFN_xrGetDisplayRefreshRateFB getRate = nullptr;
		PFN_xrRequestDisplayRefreshRateFB requestRate = nullptr;
		uint64_t lastPredId = 0;
		XrVector3f lastPredErr {};
		XrVector3f lastActual {};
		int slowPageSeconds = 0; // consecutive seconds the page painted well below the display rate
		bool slowPageWarned = false;
		Clock::time_point lastPoseEmit {};
		XrSessionState state = XR_SESSION_STATE_UNKNOWN;
		bool sessionRunning = false;
		bool exitRequested = false;
		uint64_t servedGeneration = 0; // the page VR generation this session (or the last one) was created for
		Clock::time_point begunAt {};
		bool sawTag = false; // a page frame with a frame id tag arrived this session
	};

	// Per-second frame statistics, owned by the OpenXR thread.
	struct Counters
	{
		Clock::time_point windowStart = Clock::now();
		uint64_t windowFrames = 0;
		uint64_t windowDropped = 0;
		uint64_t windowNoLayer = 0;
		uint64_t windowPageFrames = 0; // frames that showed a page surface
		uint64_t windowStale = 0;      // ...of which reused the previous surface
		double windowAgeMs = 0;        // sum of surface age (paint arrival to submit) over page frames
		uint64_t pushCountAtStart = 0;
		uint64_t pageFramesSent = 0;    // view messages sent to the page
		uint64_t pageFramesInvalid = 0; // ...skipped because the views weren't valid
		uint64_t pageFramesHeld = 0;    // ...held back because the page was too many frames behind
		size_t inFlightMax = 0;
		uint64_t blackRuns = 0; // runs of up to 10 all-black page frames between non-black ones
		uint64_t tagMatched = 0;        // page frames submitted with the pose they were rendered from
		uint64_t tagAgeSum = 0;         // sum over matched frames of (submit frame id - rendered frame id)
		uint64_t tagAgeMax = 0;
		uint64_t tagUnreadable = 0;     // page frames whose id tag couldn't be read (submitted with the current pose)
		uint64_t tagUnmatched = 0;      // tag read but its pose is older than the last 16 frames
		uint64_t handActive[2] = {};    // page view messages with the controller active
		uint64_t handTracked[2] = {};   // ...and both grip and aim located
		double windowWaitMs = 0;
		XrTime lastDisplayTime = 0;
		uint64_t paintDelays = 0;       // tagged paints matched to the pose message they rendered
		double paintDelaySum = 0;       // ...sum of (paint arrival - pose sent), ms
		double paintDelayMax = 0;
		uint64_t paintDelayLate = 0;    // ...arriving more than one display period after their pose
		uint64_t paintLateForAge1 = 0;  // ...arriving too late for target age 1 (with half the wait to spare)
		uint64_t framesAtAge1 = 0;      // frames paced at target age 1
		uint64_t paintWaits = 0;        // ...that waited for their paint
		double paintWaitMs = 0;         // ...total time waited
		uint64_t paintMisses = 0;       // ...whose paint hadn't arrived by the end of the wait
		// Head prediction: sent views against the views located for the same time once it has passed.
		uint64_t predN = 0;
		double predErrSum = 0, predErrMax = 0;       // left eye position error, mm
		double predStepSum = 0, predStepMax = 0;     // ...change in that error from one frame to the next, mm
		double predRotSum = 0, predRotMax = 0;       // orientation error, degrees
		double headMoveSum = 0;                      // actual left eye movement per frame, mm
	};

	std::mutex g_mutex; // guards g_stats
	xr::Stats g_stats;
	xr::EventFn g_emit; // set before the thread starts, cleared by the thread as it exits
	std::thread g_thread;
	std::atomic<bool> g_running { false };
	std::atomic<bool> g_stopRequested { false };
	std::atomic<double> g_latencyFrames { 0.0 }; // page views are predicted this many display periods ahead
	std::atomic<bool> g_latencyAuto { false };   // ...set each second to the mean frame age (render to display)
	std::atomic<bool> g_fakeViews { false };     // debug: synthetic page views while the real ones are invalid
	std::atomic<bool> g_pageXr { false };       // the page has a WebXR session (else its surface is a 2D page)
	std::atomic<uint64_t> g_pageXrGeneration { 0 }; // bumped each time the page enters VR: one headset session each
	std::atomic<bool> g_probeNow { false };     // look for the headset now rather than at the next 2 s probe
	std::atomic<int> g_maxInFlight { 2 };        // page frames sent but not yet painted; 0 = unlimited
	std::atomic<double> g_paintWaitMs { 3.0 };   // longest wait for a late paint at target age 1 (capped at 0.4 periods)
	std::atomic<int> g_pacing { 0 };             // frame pacing: 0 auto, 1 or 2 fixed target age, -1 newest paint
	std::atomic<double> g_refreshRate { 0.0 };    // headset refresh rate to request (0 = leave it; set before start)
	std::atomic<double> g_swapchainScale { 1.0 }; // swapchains are this times the recommended size (set before start)
	// Backpressure applies only while tagged frames keep coming back, so pages that don't render or can't be
	// tagged still get every frame.
	const auto tagTimeout = std::chrono::milliseconds(500);
	std::set<std::string> g_loggedOnce; // OpenXR thread only

	struct HapticPulse
	{
		int hand;
		float amplitude;
		double durationMs;
	};
	std::mutex g_hapticMutex;
	std::vector<HapticPulse> g_haptics; // guarded by g_hapticMutex

	void emit(const std::string& type, const std::string& message)
	{
		if (g_emit)
		{
			g_emit(type, message);
		}
	}

	// Set while looking for the headset, whose failed attempts would otherwise log every 2 s.
	thread_local bool g_quiet = false;

	__attribute__((format(printf, 1, 2))) void logf(const char* fmt, ...)
	{
		if (g_quiet)
		{
			return;
		}

		char buf[1024];
		va_list args;
		va_start(args, fmt);
		vsnprintf(buf, sizeof(buf), fmt, args);
		va_end(args);
		emit("log", buf);
	}

	void setError(const std::string& error)
	{
		std::lock_guard<std::mutex> lock(g_mutex);
		g_stats.lastError = error;
	}

	// Logs every call's result. Per-frame calls log each distinct result once (lastError keeps the latest failure).
	bool check(XrResult r, const char* what, bool perFrame = false)
	{
		bool ok = XR_SUCCEEDED(r);
		bool firstOfKind = g_loggedOnce.insert(std::string(what) + "=" + resultString(r)).second;
		if (!perFrame || firstOfKind)
		{
			logf("%s: %s%s", what, resultString(r).c_str(), perFrame ? " (first occurrence)" : "");
		}

		if (!ok)
		{
			setError(std::string(what) + ": " + resultString(r));
		}

		return ok;
	}

	const char* pixelFormatName(int64_t f)
	{
		switch (f)
		{
			case MTLPixelFormatRGBA8Unorm: return "RGBA8Unorm";
			case MTLPixelFormatRGBA8Unorm_sRGB: return "RGBA8Unorm_sRGB";
			case MTLPixelFormatBGRA8Unorm: return "BGRA8Unorm";
			case MTLPixelFormatBGRA8Unorm_sRGB: return "BGRA8Unorm_sRGB";
			case MTLPixelFormatRGB10A2Unorm: return "RGB10A2Unorm";
			case MTLPixelFormatRGBA16Unorm: return "RGBA16Unorm";
			case MTLPixelFormatRGBA16Float: return "RGBA16Float";
			case MTLPixelFormatDepth32Float: return "Depth32Float";
			default: return "?";
		}
	}

	XRAPI_ATTR XrBool32 XRAPI_CALL debugCallback(XrDebugUtilsMessageSeverityFlagsEXT severity,
		XrDebugUtilsMessageTypeFlagsEXT, const XrDebugUtilsMessengerCallbackDataEXT* data, void*)
	{
		const char* level = (severity & XR_DEBUG_UTILS_MESSAGE_SEVERITY_ERROR_BIT_EXT) ? "error"
			: (severity & XR_DEBUG_UTILS_MESSAGE_SEVERITY_WARNING_BIT_EXT)             ? "warning"
																						: "info";
		logf("[runtime %s] %s: %s", level, data->functionName ? data->functionName : "", data->message);
		return XR_FALSE;
	}

	bool createInstance(Session& s)
	{
		uint32_t count = 0;
		if (!check(xrEnumerateInstanceExtensionProperties(nullptr, 0, &count, nullptr), "xrEnumerateInstanceExtensionProperties"))
		{
			return false;
		}

		std::vector<XrExtensionProperties> props(count, XrExtensionProperties { XR_TYPE_EXTENSION_PROPERTIES });
		xrEnumerateInstanceExtensionProperties(nullptr, count, &count, props.data());
		bool haveMetal = false;
		bool haveDebug = false;
		bool haveTimespec = false;
		bool haveRefresh = false;
		for (const XrExtensionProperties& p : props)
		{
			haveMetal |= strcmp(p.extensionName, XR_KHR_METAL_ENABLE_EXTENSION_NAME) == 0;
			haveDebug |= strcmp(p.extensionName, XR_EXT_DEBUG_UTILS_EXTENSION_NAME) == 0;
			haveTimespec |= strcmp(p.extensionName, XR_KHR_CONVERT_TIMESPEC_TIME_EXTENSION_NAME) == 0;
			haveRefresh |= strcmp(p.extensionName, XR_FB_DISPLAY_REFRESH_RATE_EXTENSION_NAME) == 0;
		}

		std::string extList;
		for (const XrExtensionProperties& p : props)
		{
			extList += extList.empty() ? "" : " ";
			extList += p.extensionName;
		}

		logf("runtime extensions: %s", extList.c_str());

		if (!haveMetal)
		{
			logf("runtime lacks %s", XR_KHR_METAL_ENABLE_EXTENSION_NAME);
			setError("no XR_KHR_metal_enable");
			return false;
		}

		std::vector<const char*> extensions = { XR_KHR_METAL_ENABLE_EXTENSION_NAME };
		if (haveDebug)
		{
			extensions.push_back(XR_EXT_DEBUG_UTILS_EXTENSION_NAME);
		}

		if (haveTimespec)
		{
			extensions.push_back(XR_KHR_CONVERT_TIMESPEC_TIME_EXTENSION_NAME);
		}

		if (haveRefresh)
		{
			extensions.push_back(XR_FB_DISPLAY_REFRESH_RATE_EXTENSION_NAME);
		}

		s.haveRefreshRate = haveRefresh;

		XrInstanceCreateInfo info { XR_TYPE_INSTANCE_CREATE_INFO };
		strncpy(info.applicationInfo.applicationName, "microlens", XR_MAX_APPLICATION_NAME_SIZE);
		strncpy(info.applicationInfo.engineName, "microlens", XR_MAX_ENGINE_NAME_SIZE);
		info.applicationInfo.applicationVersion = 1;
		info.applicationInfo.apiVersion = XR_API_VERSION_1_1;
		info.enabledExtensionCount = (uint32_t)extensions.size();
		info.enabledExtensionNames = extensions.data();

		XrResult r = xrCreateInstance(&info, &s.instance);
		if (r == XR_ERROR_API_VERSION_UNSUPPORTED)
		{
			logf("xrCreateInstance(1.1): %s, retrying with 1.0", resultString(r).c_str());
			info.applicationInfo.apiVersion = XR_API_VERSION_1_0;
			r = xrCreateInstance(&info, &s.instance);
		}

		if (!check(r, "xrCreateInstance"))
		{
			return false;
		}

		XrInstanceProperties ip { XR_TYPE_INSTANCE_PROPERTIES };
		if (check(xrGetInstanceProperties(s.instance, &ip), "xrGetInstanceProperties"))
		{
			logf("runtime %s %s, API %s, debug_utils %s", ip.runtimeName, versionString(ip.runtimeVersion).c_str(),
				versionString(info.applicationInfo.apiVersion).c_str(), haveDebug ? "on" : "unavailable");
		}

		if (haveTimespec)
		{
			check(xrGetInstanceProcAddr(s.instance, "xrConvertTimespecTimeToTimeKHR", (PFN_xrVoidFunction*)&s.toXrTime),
				"xrGetInstanceProcAddr(xrConvertTimespecTimeToTimeKHR)");
		}

		else
		{
			logf("runtime lacks %s; page frame times will be approximate", XR_KHR_CONVERT_TIMESPEC_TIME_EXTENSION_NAME);
		}

		if (haveDebug)
		{
			PFN_xrCreateDebugUtilsMessengerEXT create = nullptr;
			xrGetInstanceProcAddr(s.instance, "xrCreateDebugUtilsMessengerEXT", (PFN_xrVoidFunction*)&create);
			XrDebugUtilsMessengerCreateInfoEXT di { XR_TYPE_DEBUG_UTILS_MESSENGER_CREATE_INFO_EXT };
			di.messageSeverities = XR_DEBUG_UTILS_MESSAGE_SEVERITY_INFO_BIT_EXT | XR_DEBUG_UTILS_MESSAGE_SEVERITY_WARNING_BIT_EXT
				| XR_DEBUG_UTILS_MESSAGE_SEVERITY_ERROR_BIT_EXT;
			di.messageTypes = XR_DEBUG_UTILS_MESSAGE_TYPE_GENERAL_BIT_EXT | XR_DEBUG_UTILS_MESSAGE_TYPE_VALIDATION_BIT_EXT
				| XR_DEBUG_UTILS_MESSAGE_TYPE_PERFORMANCE_BIT_EXT | XR_DEBUG_UTILS_MESSAGE_TYPE_CONFORMANCE_BIT_EXT;
			di.userCallback = debugCallback;
			if (create)
			{
				check(create(s.instance, &di, &s.messenger), "xrCreateDebugUtilsMessengerEXT");
			}
		}

		return true;
	}

	bool createSystem(Session& s)
	{
		XrSystemGetInfo gi { XR_TYPE_SYSTEM_GET_INFO };
		gi.formFactor = XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY;
		XrResult r = xrGetSystem(s.instance, &gi, &s.system);
		if (r == XR_ERROR_FORM_FACTOR_UNAVAILABLE)
		{
			logf("xrGetSystem: %s (is the headset connected to WiVRn?)", resultString(r).c_str());
		}

		if (!check(r, "xrGetSystem"))
		{
			return false;
		}

		XrSystemProperties sp { XR_TYPE_SYSTEM_PROPERTIES };
		if (check(xrGetSystemProperties(s.instance, s.system, &sp), "xrGetSystemProperties"))
		{
			logf("system \"%s\", max swapchain %ux%u, max layers %u, tracking orientation %s position %s", sp.systemName,
				sp.graphicsProperties.maxSwapchainImageWidth, sp.graphicsProperties.maxSwapchainImageHeight,
				sp.graphicsProperties.maxLayerCount, sp.trackingProperties.orientationTracking ? "yes" : "no",
				sp.trackingProperties.positionTracking ? "yes" : "no");
		}

		uint32_t count = 0;
		check(xrEnumerateViewConfigurations(s.instance, s.system, 0, &count, nullptr), "xrEnumerateViewConfigurations");
		std::vector<XrViewConfigurationType> configs(count);
		xrEnumerateViewConfigurations(s.instance, s.system, count, &count, configs.data());
		bool stereo = false;
		for (XrViewConfigurationType c : configs)
		{
			stereo |= c == XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
		}

		logf("%u view configurations, PRIMARY_STEREO %s", count, stereo ? "available" : "MISSING");
		if (!stereo)
		{
			setError("no PRIMARY_STEREO");
			return false;
		}

		XrViewConfigurationView views[2] = { { XR_TYPE_VIEW_CONFIGURATION_VIEW }, { XR_TYPE_VIEW_CONFIGURATION_VIEW } };
		if (!check(xrEnumerateViewConfigurationViews(s.instance, s.system, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO, 2, &count, views),
				"xrEnumerateViewConfigurationViews"))
		{
			return false;
		}

		// Chromium scales a WebGL drawing buffer over about 2^25 px down, which scrambles the frame id tags, so the
		// page's side-by-side canvas (both eyes) must stay under it.
		double requested = g_swapchainScale.load();
		double area = 2.0 * views[0].recommendedImageRectWidth * views[0].recommendedImageRectHeight;
		double scale = std::max(1.0, std::min(requested, std::sqrt(0.99 * 33554432.0 / std::max(1.0, area))));
		if (scale < requested)
		{
			logf("resolution scale %.2f lowered to %.2f: the page canvas would exceed Chromium's WebGL size limit", requested, scale);
		}

		s.swapchainScale = scale;
		for (int i = 0; i < 2; i++)
		{
			Eye& eye = s.eyes[i];
			eye.recommendedWidth = (int32_t)views[i].recommendedImageRectWidth;
			eye.recommendedHeight = (int32_t)views[i].recommendedImageRectHeight;
			eye.width = std::min((int32_t)views[i].maxImageRectWidth, (int32_t)std::ceil(eye.recommendedWidth * scale));
			eye.height = std::min((int32_t)views[i].maxImageRectHeight, (int32_t)std::ceil(eye.recommendedHeight * scale));
			logf("view %d: recommended %ux%u, max %ux%u, samples %u; swapchain %dx%d (scale %.2f)", i, views[i].recommendedImageRectWidth,
				views[i].recommendedImageRectHeight, views[i].maxImageRectWidth, views[i].maxImageRectHeight,
				views[i].recommendedSwapchainSampleCount, eye.width, eye.height, scale);
		}

		return true;
	}

	// Logs the headset's refresh rates and requests --refresh-rate (the nearest one the headset offers).
	void requestRefreshRate(Session& s)
	{
		if (!s.haveRefreshRate)
		{
			logf("runtime lacks %s; refresh rate stays the headset's choice", XR_FB_DISPLAY_REFRESH_RATE_EXTENSION_NAME);
			return;
		}

		PFN_xrEnumerateDisplayRefreshRatesFB enumerate = nullptr;
		PFN_xrGetDisplayRefreshRateFB get = nullptr;
		PFN_xrRequestDisplayRefreshRateFB request = nullptr;
		xrGetInstanceProcAddr(s.instance, "xrEnumerateDisplayRefreshRatesFB", (PFN_xrVoidFunction*)&enumerate);
		xrGetInstanceProcAddr(s.instance, "xrGetDisplayRefreshRateFB", (PFN_xrVoidFunction*)&get);
		xrGetInstanceProcAddr(s.instance, "xrRequestDisplayRefreshRateFB", (PFN_xrVoidFunction*)&request);
		if (!enumerate || !get || !request)
		{
			return;
		}

		uint32_t count = 0;
		check(enumerate(s.session, 0, &count, nullptr), "xrEnumerateDisplayRefreshRatesFB");
		std::vector<float> rates(count);
		enumerate(s.session, count, &count, rates.data());
		float current = 0;
		get(s.session, &current);
		std::string list;
		for (float r : rates)
		{
			list += (list.empty() ? "" : ", ") + std::to_string((int)std::lround(r));
		}

		double wanted = g_refreshRate.load();
		logf("headset refresh rates %s Hz, now %.0f Hz%s", list.c_str(), current, wanted > 0 ? "" : " (--refresh-rate=N picks one)");
		if (wanted <= 0 || rates.empty())
		{
			return;
		}

		float best = rates[0];
		for (float r : rates)
		{
			best = std::fabs(r - wanted) < std::fabs(best - wanted) ? r : best;
		}

		if (check(request(s.session, best), "xrRequestDisplayRefreshRateFB"))
		{
			logf("requested %.0f Hz (--refresh-rate=%g)", best, wanted);
			s.requestedRate = best;
			s.getRate = get;
			s.requestRate = request;
		}
	}

	bool createSession(Session& s)
	{
		// Each session logs its own first occurrences, and starts without the last session's paints.
		g_loggedOnce.clear();
		surfaceReset();
		PFN_xrGetMetalGraphicsRequirementsKHR getReqs = nullptr;
		if (!check(xrGetInstanceProcAddr(s.instance, "xrGetMetalGraphicsRequirementsKHR", (PFN_xrVoidFunction*)&getReqs),
				"xrGetInstanceProcAddr(xrGetMetalGraphicsRequirementsKHR)"))
		{
			return false;
		}

		XrGraphicsRequirementsMetalKHR reqs { XR_TYPE_GRAPHICS_REQUIREMENTS_METAL_KHR };
		if (!check(getReqs(s.instance, s.system, &reqs), "xrGetMetalGraphicsRequirementsKHR"))
		{
			return false;
		}

		s.device = (__bridge id<MTLDevice>)reqs.metalDevice;
		if (!s.device)
		{
			logf("runtime named no MTLDevice");
			setError("no MTLDevice");
			return false;
		}

		s.queue = [s.device newCommandQueue];
		logf("Metal device from runtime: %s", s.device.name.UTF8String);

		XrGraphicsBindingMetalKHR binding { XR_TYPE_GRAPHICS_BINDING_METAL_KHR };
		binding.commandQueue = (__bridge void*)s.queue;
		XrSessionCreateInfo si { XR_TYPE_SESSION_CREATE_INFO };
		si.next = &binding;
		si.systemId = s.system;
		if (!check(xrCreateSession(s.instance, &si, &s.session), "xrCreateSession"))
		{
			return false;
		}

		uint32_t count = 0;
		check(xrEnumerateSwapchainFormats(s.session, 0, &count, nullptr), "xrEnumerateSwapchainFormats");
		std::vector<int64_t> formats(count);
		xrEnumerateSwapchainFormats(s.session, count, &count, formats.data());
		std::string list;
		int64_t format = count > 0 ? formats[0] : 0;
		for (int64_t f : formats)
		{
			list += std::to_string(f) + " " + pixelFormatName(f) + ", ";
			if (f == MTLPixelFormatBGRA8Unorm_sRGB)
			{
				format = f;
			}
		}

		logf("swapchain formats: %s chosen %lld %s", list.c_str(), (long long)format, pixelFormatName(format));

		for (int i = 0; i < 2; i++)
		{
			Eye& eye = s.eyes[i];
			XrSwapchainCreateInfo ci { XR_TYPE_SWAPCHAIN_CREATE_INFO };
			ci.usageFlags = XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT | XR_SWAPCHAIN_USAGE_SAMPLED_BIT | XR_SWAPCHAIN_USAGE_TRANSFER_DST_BIT;
			ci.format = format;
			ci.sampleCount = 1;
			ci.width = (uint32_t)eye.width;
			ci.height = (uint32_t)eye.height;
			ci.faceCount = 1;
			ci.arraySize = 1;
			ci.mipCount = 1;
			if (!check(xrCreateSwapchain(s.session, &ci, &eye.swapchain), "xrCreateSwapchain"))
			{
				return false;
			}

			uint32_t n = 0;
			check(xrEnumerateSwapchainImages(eye.swapchain, 0, &n, nullptr), "xrEnumerateSwapchainImages");
			std::vector<XrSwapchainImageMetalKHR> images(n, XrSwapchainImageMetalKHR { XR_TYPE_SWAPCHAIN_IMAGE_METAL_KHR });
			xrEnumerateSwapchainImages(eye.swapchain, n, &n, (XrSwapchainImageBaseHeader*)images.data());
			for (const XrSwapchainImageMetalKHR& img : images)
			{
				eye.images.push_back((__bridge id<MTLTexture>)img.texture);
			}

			logf("eye %d swapchain %dx%d, %u images", i, eye.width, eye.height, n);
		}

		XrReferenceSpaceCreateInfo rs { XR_TYPE_REFERENCE_SPACE_CREATE_INFO };
		rs.poseInReferenceSpace.orientation.w = 1;
		rs.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL;
		if (!check(xrCreateReferenceSpace(s.session, &rs, &s.localSpace), "xrCreateReferenceSpace(LOCAL)"))
		{
			return false;
		}

		rs.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_STAGE;
		check(xrCreateReferenceSpace(s.session, &rs, &s.stageSpace), "xrCreateReferenceSpace(STAGE)");
		rs.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_VIEW;
		check(xrCreateReferenceSpace(s.session, &rs, &s.viewSpace), "xrCreateReferenceSpace(VIEW)");

		s.inputReady = s.input.init(s.instance, s.session, [](XrResult r, const char* what, bool perFrame)
			{ return check(r, what, perFrame); }, [](const std::string& line) { emit("log", line); });
		if (!s.inputReady)
		{
			logf("input: controller actions unavailable; continuing without controllers");
		}

		return true;
	}

	void setState(const std::string& state)
	{
		std::lock_guard<std::mutex> lock(g_mutex);
		g_stats.state = state;
	}

	// Destroys the headset session (the headset goes back to WiVRn's lobby) and everything that belongs to it,
	// keeping what came from the instance and system.
	void destroySession(Session& s)
	{
		if (s.session == XR_NULL_HANDLE)
		{
			return;
		}

		s.input.destroy();
		for (Eye& eye : s.eyes)
		{
			eye.images.clear();
			if (eye.swapchain != XR_NULL_HANDLE)
			{
				check(xrDestroySwapchain(eye.swapchain), "xrDestroySwapchain");
			}
		}

		for (XrSpace space : { s.viewSpace, s.stageSpace, s.localSpace })
		{
			if (space != XR_NULL_HANDLE)
			{
				check(xrDestroySpace(space), "xrDestroySpace");
			}
		}

		check(xrDestroySession(s.session), "xrDestroySession");

		Session fresh;
		fresh.instance = s.instance;
		fresh.messenger = s.messenger;
		fresh.system = s.system;
		fresh.haveRefreshRate = s.haveRefreshRate;
		fresh.toXrTime = s.toXrTime;
		fresh.swapchainScale = s.swapchainScale;
		fresh.announcedHz = s.announcedHz;
		fresh.frameId = s.frameId; // frame ids keep counting, so no stale paint's tag matches a new pose
		fresh.servedGeneration = s.servedGeneration;
		for (int i = 0; i < 2; i++)
		{
			fresh.eyes[i].width = s.eyes[i].width;
			fresh.eyes[i].height = s.eyes[i].height;
			fresh.eyes[i].recommendedWidth = s.eyes[i].recommendedWidth;
			fresh.eyes[i].recommendedHeight = s.eyes[i].recommendedHeight;
		}

		s = fresh;
		logf("headset session destroyed; the headset shows WiVRn until the page enters VR again");
		setState("STANDBY");
		emit("state", "STANDBY");
	}

	// Returns false when the thread should exit.
	bool pollEvents(Session& s)
	{
		XrEventDataBuffer ev { XR_TYPE_EVENT_DATA_BUFFER };
		while (xrPollEvent(s.instance, &ev) == XR_SUCCESS)
		{
			if (ev.type == XR_TYPE_EVENT_DATA_DISPLAY_REFRESH_RATE_CHANGED_FB)
			{
				auto* e = reinterpret_cast<XrEventDataDisplayRefreshRateChangedFB*>(&ev);
				logf("headset refresh rate changed from %.0f to %.0f Hz", e->fromDisplayRefreshRate, e->toDisplayRefreshRate);

			}

			else if (ev.type == XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED)
			{
				auto* e = reinterpret_cast<XrEventDataSessionStateChanged*>(&ev);
				std::string name = sessionStateString(e->state);
				if (e->session != s.session)
				{
					logf("session state %s for a destroyed session (ignored)", name.c_str());
					ev = { XR_TYPE_EVENT_DATA_BUFFER };
					continue;
				}

				logf("session state %s -> %s", sessionStateString(s.state).c_str(), name.c_str());
				s.state = e->state;
				setState(name);
				emit("state", name);

				if (e->state == XR_SESSION_STATE_READY)
				{
					XrSessionBeginInfo bi { XR_TYPE_SESSION_BEGIN_INFO };
					bi.primaryViewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
					s.sessionRunning = check(xrBeginSession(s.session, &bi), "xrBeginSession");
					if (s.sessionRunning)
					{
						s.begunAt = Clock::now();
						requestRefreshRate(s);
					}
				}

				else if (e->state == XR_SESSION_STATE_STOPPING)
				{
					check(xrEndSession(s.session), "xrEndSession");
					s.sessionRunning = false;
				}

				// Ended by Microlens (the page left VR) or by the runtime (e.g. quit from the headset): either way the
				// app keeps running, and in the second case the page is asked to leave VR.
				else if (e->state == XR_SESSION_STATE_EXITING || e->state == XR_SESSION_STATE_LOSS_PENDING)
				{
					bool requested = s.exitRequested;
					if (s.sessionRunning)
					{
						check(xrEndSession(s.session), "xrEndSession");
					}

					destroySession(s);
					if (!requested)
					{
						emit("ended", name);
					}
				}
			}

			else if (ev.type == XR_TYPE_EVENT_DATA_INTERACTION_PROFILE_CHANGED)
			{
				logf("interaction profile changed");
				if (s.inputReady)
				{
					s.input.logProfiles();
				}
			}

			else if (ev.type == XR_TYPE_EVENT_DATA_INSTANCE_LOSS_PENDING)
			{
				logf("instance loss pending");
				return false;
			}

			else if (g_loggedOnce.insert("event:" + std::to_string(ev.type)).second)
			{
				logf("event type %d (first occurrence)", ev.type);
			}

			ev = { XR_TYPE_EVENT_DATA_BUFFER };
		}

		return true;
	}

	// Head pose (VIEW in LOCAL) to JS at about 10 Hz, as JSON: { t, p: [x, y, z], q: [x, y, z, w] }.
	void emitPose(Session& s, XrTime time)
	{
		Clock::time_point now = Clock::now();
		if (s.viewSpace == XR_NULL_HANDLE || now - s.lastPoseEmit < std::chrono::milliseconds(100))
		{
			return;
		}

		XrSpaceLocation loc { XR_TYPE_SPACE_LOCATION };
		if (!check(xrLocateSpace(s.viewSpace, s.localSpace, time, &loc), "xrLocateSpace(VIEW in LOCAL)", true))
		{
			return;
		}

		if (!(loc.locationFlags & XR_SPACE_LOCATION_ORIENTATION_VALID_BIT))
		{
			if (g_loggedOnce.insert("pose-invalid").second)
			{
				logf("head pose not valid yet (headset asleep or not worn?); no pose output until it is");
			}

			return;
		}

		s.lastPoseEmit = now;
		const XrPosef& p = loc.pose;
		char buf[256];
		snprintf(buf, sizeof(buf), "{\"t\":%lld,\"p\":[%.4f,%.4f,%.4f],\"q\":[%.5f,%.5f,%.5f,%.5f]}", (long long)time,
			p.position.x, p.position.y, p.position.z, p.orientation.x, p.orientation.y, p.orientation.z, p.orientation.w);
		emit("pose", buf);
	}

	XrTime xrNow(Session& s)
	{
		if (!s.toXrTime)
		{
			return 0;
		}

		timespec ts;
		clock_gettime(CLOCK_MONOTONIC, &ts);
		XrTime now = 0;
		return XR_SUCCEEDED(s.toXrTime(s.instance, &ts, &now)) ? now : 0;
	}

	// Per-frame view message for the page (IWER host frame), as JSON:
	// { id, aheadMs, stage, views: [px, py, pz, qx, qy, qz, qw, left, right, up, down] x 2, local: [p, q], hands }.
	// Views and controllers are located latency periods past this frame's display time, in STAGE (floor origin)
	// when available. hands: per hand [active, gripValid, aimValid, grip p q, aim p q, 8 button values, pressed
	// bits, touched bits, thumbstick x, y] (see HAND_STRIDE in protocol.ts).
	// A page frame with this tag (low 32 bits of a frame id) has been painted: everything sent up to it is done.
	void notePainted(Session& s, uint64_t tag)
	{
		uint64_t full = (s.frameId & ~0xffffffffull) | tag;
		if (full > s.frameId)
		{
			full -= 1ull << 32;
		}

		s.lastTagAt = Clock::now();
		s.lastPaintedId = std::max(s.lastPaintedId, full);
		while (!s.inFlight.empty() && s.inFlight.front() <= s.lastPaintedId)
		{
			s.inFlight.pop_front();
		}
	}

	double quatAngleDeg(const XrQuaternionf& a, const XrQuaternionf& b)
	{
		double d = std::fabs((double)a.x * b.x + (double)a.y * b.y + (double)a.z * b.z + (double)a.w * b.w);
		return 2.0 * std::acos(std::min(1.0, d)) * 180.0 / M_PI;
	}

	// For sent views whose display time has passed, locates the views for that time again (now tracked rather than
	// predicted) and records how far the prediction was off. Error that changes from frame to frame is jitter
	// in the page image that WiVRn's rotation-only reprojection can't remove from the position part.
	void measurePrediction(Session& s, Counters& c)
	{
		XrTime now = xrNow(s);
		if (now == 0)
		{
			return;
		}

		for (uint64_t id = s.frameId > sentPoseCount ? s.frameId - sentPoseCount + 1 : 1; id <= s.frameId; id++)
		{
			SentPose& p = s.sentPoses[id % sentPoseCount];
			if (p.id != id || p.checked || p.target == 0 || p.target > now - 5000000)
			{
				continue;
			}

			p.checked = true;
			XrViewLocateInfo li { XR_TYPE_VIEW_LOCATE_INFO };
			li.viewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
			li.displayTime = p.target;
			li.space = p.space;
			XrViewState vs { XR_TYPE_VIEW_STATE };
			XrView views[2] = { { XR_TYPE_VIEW }, { XR_TYPE_VIEW } };
			uint32_t n = 0;
			if (!check(xrLocateViews(s.session, &li, &vs, 2, &n, views), "xrLocateViews(prediction check)", true) || n != 2
				|| !(vs.viewStateFlags & XR_VIEW_STATE_POSITION_VALID_BIT))
			{
				continue;
			}

			const XrVector3f& a = p.views[0].pose.position;
			const XrVector3f& b = views[0].pose.position;
			XrVector3f err { a.x - b.x, a.y - b.y, a.z - b.z };
			double errMm = 1000.0 * std::sqrt(err.x * err.x + err.y * err.y + err.z * err.z);
			double rot = quatAngleDeg(p.views[0].pose.orientation, views[0].pose.orientation);
			c.predN++;
			c.predErrSum += errMm;
			c.predErrMax = std::max(c.predErrMax, errMm);
			c.predRotSum += rot;
			c.predRotMax = std::max(c.predRotMax, rot);
			if (s.lastPredId + 1 == id)
			{
				XrVector3f d { err.x - s.lastPredErr.x, err.y - s.lastPredErr.y, err.z - s.lastPredErr.z };
				double stepMm = 1000.0 * std::sqrt(d.x * d.x + d.y * d.y + d.z * d.z);
				c.predStepSum += stepMm;
				c.predStepMax = std::max(c.predStepMax, stepMm);
				XrVector3f m { b.x - s.lastActual.x, b.y - s.lastActual.y, b.z - s.lastActual.z };
				c.headMoveSum += 1000.0 * std::sqrt(m.x * m.x + m.y * m.y + m.z * m.z);
			}

			s.lastPredId = id;
			s.lastPredErr = err;
			s.lastActual = b;
		}
	}

	void emitFrame(Session& s, const XrFrameState& fs, Counters& c)
	{
		// The newest paint's tag was read when it arrived, so a frame painted since the last acquire counts already.
		uint64_t pushedTag = 0;
		if (surfaceLatestTag(pushedTag))
		{
			notePainted(s, pushedTag);
		}

		// A GPU-bound page can't paint every frame. Sending poses faster than it paints only queues GPU work, and
		// latency grows without bound (Checkpoint 4.1, mandelbulb). Hold them back so it renders fewer, fresh frames.
		int cap = g_maxInFlight.load();
		if (cap > 0 && Clock::now() - s.lastTagAt > tagTimeout)
		{
			s.inFlight.clear();
		}

		c.inFlightMax = std::max(c.inFlightMax, s.inFlight.size());
		if (cap > 0 && s.inFlight.size() >= (size_t)cap)
		{
			c.pageFramesHeld++;
			if (g_loggedOnce.insert("first-held-frame").second)
			{
				logf("page is %zu frames behind; holding back new poses until it paints (--max-frames-in-flight=%d)", s.inFlight.size(), cap);
			}

			return;
		}

		XrSpace base = s.stageSpace != XR_NULL_HANDLE ? s.stageSpace : s.localSpace;
		bool stage = base == s.stageSpace;
		XrTime target = fs.predictedDisplayTime + (XrTime)(g_latencyFrames.load() * (double)fs.predictedDisplayPeriod);

		XrViewLocateInfo li { XR_TYPE_VIEW_LOCATE_INFO };
		li.viewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
		li.displayTime = target;
		li.space = base;
		XrViewState vs { XR_TYPE_VIEW_STATE };
		XrView views[2] = { { XR_TYPE_VIEW }, { XR_TYPE_VIEW } };
		uint32_t n = 0;
		bool fakeViews = false;
		if (!check(xrLocateViews(s.session, &li, &vs, 2, &n, views), "xrLocateViews(page)", true) || n != 2
			|| !(vs.viewStateFlags & XR_VIEW_STATE_ORIENTATION_VALID_BIT))
		{
			c.pageFramesInvalid++;
			if (!g_fakeViews)
			{
				return;
			}

			fakeViews = true;

			// Debug: a head 1.6 m above the base origin (eye height in LOCAL is 0), looking down -Z, 63 mm IPD.
			for (int i = 0; i < 2; i++)
			{
				views[i].pose = { { 0, 0, 0, 1 }, { i == 0 ? -0.0315f : 0.0315f, stage ? 1.6f : 0.0f, 0 } };
				views[i].fov = { -0.785398f, 0.785398f, 0.785398f, -0.785398f };
			}

			if (g_loggedOnce.insert("fake-views").second)
			{
				logf("DEBUG: views invalid, sending synthetic page views (--debug-fake-views)");
			}
		}

		XrPosef local { { 0, 0, 0, 1 }, { 0, 0, 0 } };
		if (stage)
		{
			XrSpaceLocation loc { XR_TYPE_SPACE_LOCATION };
			if (check(xrLocateSpace(s.localSpace, s.stageSpace, target, &loc), "xrLocateSpace(LOCAL in STAGE)", true)
				&& (loc.locationFlags & XR_SPACE_LOCATION_POSITION_VALID_BIT))
			{
				local = loc.pose;
			}
		}

		XrTime now = xrNow(s);
		double aheadMs = now != 0 ? (double)(target - now) / 1e6 : (g_latencyFrames.load() + 1) * (double)fs.predictedDisplayPeriod / 1e6;

		if (s.inputReady)
		{
			s.input.locate(base, target);
		}

		char buf[2048];
		int len = snprintf(buf, sizeof(buf), "{\"id\":%llu,\"aheadMs\":%.3f,\"hz\":%.3f,\"stage\":%s,\"views\":[", (unsigned long long)s.frameId,
			aheadMs, s.announcedHz, stage ? "true" : "false");
		for (int i = 0; i < 2; i++)
		{
			const XrPosef& p = views[i].pose;
			const XrFovf& f = views[i].fov;
			len += snprintf(buf + len, sizeof(buf) - len, "%s%.5f,%.5f,%.5f,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f,%.6f", i == 0 ? "" : ",",
				p.position.x, p.position.y, p.position.z, p.orientation.x, p.orientation.y, p.orientation.z, p.orientation.w,
				f.angleLeft, f.angleRight, f.angleUp, f.angleDown);
		}

		len += snprintf(buf + len, sizeof(buf) - len, "],\"local\":[%.5f,%.5f,%.5f,%.6f,%.6f,%.6f,%.6f],\"hands\":[", local.position.x,
			local.position.y, local.position.z, local.orientation.x, local.orientation.y, local.orientation.z, local.orientation.w);
		for (int h = 0; h < 2; h++)
		{
			const input::Hand& hand = s.input.hands[h];
			const XrPosef& g = hand.grip;
			const XrPosef& a = hand.aim;
			len += snprintf(buf + len, sizeof(buf) - len,
				"%s[%d,%d,%d,%.5f,%.5f,%.5f,%.6f,%.6f,%.6f,%.6f,%.5f,%.5f,%.5f,%.6f,%.6f,%.6f,%.6f", h == 0 ? "" : ",",
				hand.active ? 1 : 0, hand.gripValid ? 1 : 0, hand.aimValid ? 1 : 0, g.position.x, g.position.y, g.position.z,
				g.orientation.x, g.orientation.y, g.orientation.z, g.orientation.w, a.position.x, a.position.y, a.position.z,
				a.orientation.x, a.orientation.y, a.orientation.z, a.orientation.w);
			for (int i = 0; i < input::SlotCount; i++)
			{
				len += snprintf(buf + len, sizeof(buf) - len, ",%.4f", hand.values[i]);
			}

			len += snprintf(buf + len, sizeof(buf) - len, ",%u,%u,%.4f,%.4f]", hand.pressed, hand.touched, hand.thumbX, hand.thumbY);
			c.handActive[h] += hand.active ? 1 : 0;
			c.handTracked[h] += hand.gripValid && hand.aimValid ? 1 : 0;
		}

		snprintf(buf + len, sizeof(buf) - len, "]}");

		if (g_loggedOnce.insert("first-page-view-message").second)
		{
			logf("page views: base %s, predicted %.2f periods ahead; first message %s", stage ? "STAGE" : "LOCAL", g_latencyFrames.load(), buf);
		}

		SentPose& sent = s.sentPoses[s.frameId % sentPoseCount];
		sent.id = s.frameId;
		sent.space = base;
		sent.views[0] = views[0];
		sent.views[1] = views[1];
		sent.sentAt = Clock::now();
		sent.target = fakeViews ? 0 : target;
		sent.checked = false;

		emit("frame", buf);
		c.pageFramesSent++;
		s.inFlight.push_back(s.frameId);
		if (s.inFlight.size() > 64)
		{
			s.inFlight.pop_front();
		}
	}

	const SentPose* findSentPose(const Session& s, uint64_t id)
	{
		const SentPose& p = s.sentPoses[id % sentPoseCount];
		return p.id == id && p.space != XR_NULL_HANDLE ? &p : nullptr;
	}

	void renderFrame(Session& s, Counters& c)
	{
		XrFrameState fs { XR_TYPE_FRAME_STATE };
		XrFrameWaitInfo wi { XR_TYPE_FRAME_WAIT_INFO };
		Clock::time_point waitStart = Clock::now();
		if (!check(xrWaitFrame(s.session, &wi, &fs), "xrWaitFrame", true))
		{
			return;
		}

		c.windowWaitMs += std::chrono::duration<double, std::milli>(Clock::now() - waitStart).count();

		// The rate told to JS at startup is a guess, and WiVRn reports a placeholder period (16 ms) until the headset is
		// worn, so follow the period.
		if (fs.predictedDisplayPeriod > 0)
		{
			double hz = 1e9 / (double)fs.predictedDisplayPeriod;
			if (g_loggedOnce.insert("display-period").second)
			{
				logf("display period %.3f ms (%.2f Hz)", fs.predictedDisplayPeriod / 1e6, hz);
			}

			if (std::fabs(hz - s.announcedHz) > 0.02 * s.announcedHz)
			{
				if (++s.rateMismatch >= 45)
				{
					logf("display period now %.3f ms (%.2f Hz, was %.2f Hz)", fs.predictedDisplayPeriod / 1e6, hz, s.announcedHz);
					s.announcedHz = hz;
					s.rateMismatch = 0;
					char buf[64];
					snprintf(buf, sizeof(buf), "{\"refreshHz\":%.3f}", hz);
					emit("refresh", buf);
				}
			}

			else
			{
				s.rateMismatch = 0;
			}
		}

		XrFrameBeginInfo bi { XR_TYPE_FRAME_BEGIN_INFO };
		if (!check(xrBeginFrame(s.session, &bi), "xrBeginFrame", true))
		{
			return;
		}

		s.frameId++;
		if (s.inputReady)
		{
			s.input.sync();
			std::vector<HapticPulse> pulses;
			{
				std::lock_guard<std::mutex> lock(g_hapticMutex);
				pulses.swap(g_haptics);
			}

			for (const HapticPulse& p : pulses)
			{
				s.input.haptic(p.hand, p.amplitude, p.durationMs, 0);
			}
		}

		if (fs.shouldRender)
		{
			emitFrame(s, fs, c);
			measurePrediction(s, c);
		}

		XrCompositionLayerProjectionView projViews[2] = { { XR_TYPE_COMPOSITION_LAYER_PROJECTION_VIEW },
			{ XR_TYPE_COMPOSITION_LAYER_PROJECTION_VIEW } };
		XrCompositionLayerProjection layer { XR_TYPE_COMPOSITION_LAYER_PROJECTION };
		std::vector<XrCompositionLayerBaseHeader*> layers;

		if (fs.shouldRender)
		{
			emitPose(s, fs.predictedDisplayTime);

			// Current views in LOCAL: the fallback pose for an untagged page frame.
			XrViewLocateInfo li { XR_TYPE_VIEW_LOCATE_INFO };
			li.viewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
			li.displayTime = fs.predictedDisplayTime;
			li.space = s.localSpace;
			XrViewState vs { XR_TYPE_VIEW_STATE };
			XrView views[2] = { { XR_TYPE_VIEW }, { XR_TYPE_VIEW } };
			uint32_t n = 0;
			bool located = check(xrLocateViews(s.session, &li, &vs, 2, &n, views), "xrLocateViews", true);
			bool valid = located && n == 2 && (vs.viewStateFlags & XR_VIEW_STATE_ORIENTATION_VALID_BIT);

			// Frame pacing. A paint arrives about one display period after its pose, give or take a few ms, so the
			// newest paint alternates between one and two frames old and now and then a frame repeats (a small jump
			// when moving). Instead each frame shows the paint from a fixed number of frames back: 1 while paints
			// reliably arrive in time (waiting briefly for a late one), else 2.
			int pacing = g_pacing.load();
			bool tagsLive = g_pageXr && Clock::now() - s.lastTagAt < tagTimeout;
			int age = pacing > 0 ? pacing : s.targetAge;
			uint64_t desired = s.frameId > (uint64_t)age ? s.frameId - age : 0;
			double periodMs = (double)fs.predictedDisplayPeriod / 1e6;
			double budget = std::min(g_paintWaitMs.load(), 0.4 * periodMs);
			if (pacing >= 0 && tagsLive && age == 1)
			{
				c.framesAtAge1++;
				if (desired > s.lastPaintedId)
				{
					Clock::time_point waitStart = Clock::now();
					bool arrived = surfaceWaitForTag((uint32_t)desired, waitStart + std::chrono::microseconds((int64_t)(std::max(0.0, budget) * 1000)));
					c.paintWaits++;
					c.paintWaitMs += std::chrono::duration<double, std::milli>(Clock::now() - waitStart).count();
					c.paintMisses += arrived ? 0 : 1;
				}
			}

			// Pose-to-paint delay of every tagged paint since the last frame.
			surfaceTakeArrivals(s.arrivals);
			for (const SurfaceArrival& a : s.arrivals)
			{
				uint64_t id = (s.frameId & ~0xffffffffull) | a.tag;
				if (id > s.frameId)
				{
					id -= 1ull << 32;
				}

				if (const SentPose* p = findSentPose(s, id))
				{
					double ms = std::chrono::duration<double, std::milli>(a.arrived - p->sentAt).count();
					c.paintDelays++;
					c.paintDelaySum += ms;
					c.paintDelayMax = std::max(c.paintDelayMax, ms);
					c.paintDelayLate += ms > periodMs ? 1 : 0;
					c.paintLateForAge1 += ms > periodMs + budget / 2 ? 1 : 0;
				}
			}

			// The newest page frame, and the pose it was rendered from (by the frame id stamped into it).
			SurfaceFrame page;
			bool fresh = false;
			uint32_t maxTag = (uint32_t)desired;
			bool havePage = surfaceAcquire(page, fresh, pacing >= 0 && tagsLive ? &maxTag : nullptr);
			const SentPose* rendered = nullptr;
			bool poseLost = false;
			if (havePage && fresh)
			{
				// Diagnostic for brief black flashes: short runs of all-black page frames between normal ones.
				bool black = surfaceLooksBlack(page.surface);
				if (black && !s.lastFreshBlack)
				{
					s.blackRunStart = s.frameId;
				}

				else if (!black && s.lastFreshBlack && s.frameId - s.blackRunStart <= 10 && s.blackRunStart != 0)
				{
					c.blackRuns++;
					if (s.blackRunsLogged++ < 20)
					{
						logf("black page frames: an all-black page surface for %llu frames (frames %llu-%llu), then normal again",
							(unsigned long long)(s.frameId - s.blackRunStart), (unsigned long long)s.blackRunStart,
							(unsigned long long)(s.frameId - 1));
					}
				}

				s.lastFreshBlack = black;
			}

			if (havePage)
			{
				uint64_t tag = 0;
				bool tagged = surfaceReadTag(page.surface, tag);
				if (tagged)
				{
					notePainted(s, tag);
					s.sawTag = true;
				}

				if (!tagged)
				{
					c.tagUnreadable++;
					if (g_loggedOnce.insert("tag-unreadable").second)
					{
						logf("page frame without a frame id tag (normal before the page's XR session starts); submitting it with the current pose");
					}

					// Well into a run an untagged frame is unexpected: show what is in the tag pixels (about once a second).
					if (c.tagUnreadable % 90 == 1 && s.frameId > 600)
					{
						logf("untagged page frame, bottom-left pixels (r,g,b): %s", surfaceDescribeTag(page.surface).c_str());
					}
				}

				else if ((rendered = findSentPose(s, (s.frameId & ~0xffffffffull) | tag)) == nullptr
					&& (rendered = findSentPose(s, ((s.frameId & ~0xffffffffull) | tag) - (1ull << 32))) == nullptr)
				{
					// Shown with any other pose it would swing with the head, so it isn't shown.
					c.tagUnmatched++;
					poseLost = true;
					if (g_loggedOnce.insert("tag-unmatched").second)
					{
						logf("WARNING: page frame %llu is older than the last %zu poses (now %llu); not shown",
							(unsigned long long)tag, sentPoseCount, (unsigned long long)s.frameId);
					}
				}

				else
				{
					uint64_t age = s.frameId - rendered->id;
					c.tagMatched++;
					c.tagAgeSum += age;
					c.tagAgeMax = std::max(c.tagAgeMax, age);
				}
			}

			// A page frame is submitted with its rendered pose, or with the current one if it has no tag. Until
			// the first tagged frame (or for 2 s, for a page that can't be tagged), the paints are likely the 2D page
			// still at its browsing size, so nothing is shown.
			bool settled = s.sawTag || Clock::now() - s.begunAt > std::chrono::seconds(2);
			bool usePage = havePage && g_pageXr && settled && !poseLost && (rendered != nullptr || valid);
			if (usePage)
			{
				uint32_t index[2] = { 0, 0 };
				bool acquired[2] = { false, false };
				for (int i = 0; i < 2; i++)
				{
					XrSwapchainImageAcquireInfo ai { XR_TYPE_SWAPCHAIN_IMAGE_ACQUIRE_INFO };
					acquired[i] = check(xrAcquireSwapchainImage(s.eyes[i].swapchain, &ai, &index[i]), "xrAcquireSwapchainImage", true);
					XrSwapchainImageWaitInfo swi { XR_TYPE_SWAPCHAIN_IMAGE_WAIT_INFO };
					swi.timeout = XR_INFINITE_DURATION;
					if (acquired[i])
					{
						check(xrWaitSwapchainImage(s.eyes[i].swapchain, &swi), "xrWaitSwapchainImage", true);
					}
				}

				bool drewPage = false;
				MTLSize copied = MTLSizeMake(0, 0, 0);
				@autoreleasepool
				{
					id<MTLCommandBuffer> cb = [s.queue commandBuffer];
					if (acquired[0] && acquired[1])
					{
						std::string error = surfaceBlit(s.device, cb, page.surface, s.eyes[0].images[index[0]], s.eyes[1].images[index[1]], copied);
						if (error.empty())
						{
							drewPage = true;
							if (copied.width != s.pageEyeSize.width || copied.height != s.pageEyeSize.height)
							{
								s.pageEyeSize = copied;
								logf("page renders %lux%lu per eye (%.0f%% of the %dx%d swapchain); submitted as that imageRect",
									(unsigned long)copied.width, (unsigned long)copied.height, 100.0 * (double)copied.width / s.eyes[0].recommendedWidth,
									s.eyes[0].recommendedWidth, s.eyes[0].recommendedHeight);
							}

							c.windowPageFrames++;
							c.windowStale += fresh ? 0 : 1;
							c.windowAgeMs += std::chrono::duration<double, std::milli>(Clock::now() - page.arrived).count();
							if (g_loggedOnce.insert("first-page-frame").second)
							{
								logf("first page frame in the headset (surface %u, Electron frameCount %llu)", IOSurfaceGetID(page.surface),
									(unsigned long long)page.frameCount);
							}
						}

						else if (g_loggedOnce.insert("blit:" + error).second)
						{
							logf("page copy failed: %s; showing nothing", error.c_str());
							setError(error);
						}
					}

					[cb commit];
				}

				for (int i = 0; i < 2; i++)
				{
					if (acquired[i])
					{
						XrSwapchainImageReleaseInfo ri { XR_TYPE_SWAPCHAIN_IMAGE_RELEASE_INFO };
						check(xrReleaseSwapchainImage(s.eyes[i].swapchain, &ri), "xrReleaseSwapchainImage", true);
					}
				}

				if (drewPage)
				{
					const XrView* layerViews = rendered ? rendered->views : views;
					for (int i = 0; i < 2; i++)
					{
						projViews[i].pose = layerViews[i].pose;
						projViews[i].fov = layerViews[i].fov;
						projViews[i].subImage.swapchain = s.eyes[i].swapchain;
						// The page may render below the swapchain size; the compositor scales the rect up.
						projViews[i].subImage.imageRect = XrRect2Di { { 0, 0 }, { (int32_t)copied.width, (int32_t)copied.height } };
						projViews[i].subImage.imageArrayIndex = 0;
					}

					layer.space = rendered ? rendered->space : s.localSpace;
					layer.viewCount = 2;
					layer.views = projViews;
					layers.push_back(reinterpret_cast<XrCompositionLayerBaseHeader*>(&layer));
				}
			}
		}

		if (layers.empty())
		{
			c.windowNoLayer++;
		}

		XrFrameEndInfo ei { XR_TYPE_FRAME_END_INFO };
		ei.displayTime = fs.predictedDisplayTime;
		ei.environmentBlendMode = XR_ENVIRONMENT_BLEND_MODE_OPAQUE;
		ei.layerCount = (uint32_t)layers.size();
		ei.layers = layers.data();
		if (!check(xrEndFrame(s.session, &ei), "xrEndFrame", true))
		{
			return;
		}

		// A display time more than 1.5 periods after the last one means frames were skipped.
		if (c.lastDisplayTime != 0 && fs.predictedDisplayPeriod > 0)
		{
			double periods = (double)(fs.predictedDisplayTime - c.lastDisplayTime) / (double)fs.predictedDisplayPeriod;
			if (periods > 1.5)
			{
				c.windowDropped += (uint64_t)std::llround(periods) - 1;
			}
		}

		c.lastDisplayTime = fs.predictedDisplayTime;
		c.windowFrames++;

		std::lock_guard<std::mutex> lock(g_mutex);
		g_stats.framesSubmitted++;
	}

	// The headset goes back to its own rate when it reconnects (e.g. when it's put on), so this asks again, once a
	// second while it differs.
	void keepRefreshRate(Session& s)
	{
		float current = 0;
		if (s.requestedRate <= 0 || !s.getRate || !XR_SUCCEEDED(s.getRate(s.session, &current)))
		{
			return;
		}

		if (std::fabs(current - s.requestedRate) < 0.5f)
		{
			s.rateRetries = 0;
			return;
		}

		bool ok = XR_SUCCEEDED(s.requestRate(s.session, s.requestedRate));
		if (s.rateRetries++ % 30 == 0)
		{
			logf("headset at %.0f Hz; asking for %.0f Hz again each second until it switches%s", current, s.requestedRate,
				ok ? "" : " (request failed)");
		}
	}

	void reportStats(Session& s, Counters& c)
	{
		double elapsed = std::chrono::duration<double>(Clock::now() - c.windowStart).count();
		if (elapsed < 1.0)
		{
			return;
		}

		double fps = c.windowFrames / elapsed;
		double waitMs = c.windowFrames > 0 ? c.windowWaitMs / c.windowFrames : 0;
		uint64_t submitted;
		uint64_t dropped;
		{
			std::lock_guard<std::mutex> lock(g_mutex);
			g_stats.fps = fps;
			g_stats.framesDropped += c.windowDropped;
			submitted = g_stats.framesSubmitted;
			dropped = g_stats.framesDropped;
		}

		if (s.sessionRunning)
		{
			logf("frames: %.1f fps, submitted %llu, dropped %llu (+%llu), without image %llu, xrWaitFrame avg %.2f ms, state %s",
				fps, (unsigned long long)submitted, (unsigned long long)dropped, (unsigned long long)c.windowDropped,
				(unsigned long long)c.windowNoLayer, waitMs, sessionStateString(s.state).c_str());
		}

		uint64_t pushes = surfacePushCount();
		{
			std::lock_guard<std::mutex> lock(g_mutex);
			g_stats.refreshHz = s.announcedHz;
			g_stats.paintsPerSec = (pushes - c.pushCountAtStart) / elapsed;
			g_stats.staleFrames = c.windowStale;
			g_stats.heldBack = c.pageFramesHeld;
			g_stats.untagged = c.tagUnreadable;
			g_stats.tooOld = c.tagUnmatched;
			g_stats.frameAgeMean = c.tagMatched > 0 ? (double)c.tagAgeSum / (double)c.tagMatched : 0.0;
			g_stats.surfaceAgeMs = c.windowPageFrames > 0 ? c.windowAgeMs / c.windowPageFrames : 0.0;
			g_stats.pageEyeWidth = (int)s.pageEyeSize.width;
			g_stats.pageEyeHeight = (int)s.pageEyeSize.height;
			g_stats.leftController = s.input.hands[0].active;
			g_stats.rightController = s.input.hands[1].active;
		}

		if (c.windowPageFrames > 0)
		{
			logf("pose match: %llu page frames submitted with their rendered pose, frame age mean %.2f max %llu frames; untagged %llu, too old %llu",
				(unsigned long long)c.tagMatched, c.tagMatched > 0 ? (double)c.tagAgeSum / (double)c.tagMatched : 0.0,
				(unsigned long long)c.tagAgeMax, (unsigned long long)c.tagUnreadable, (unsigned long long)c.tagUnmatched);
		}

		if (pushes > c.pushCountAtStart || c.windowPageFrames > 0)
		{
			logf("page: %.1f paints/s received, %llu frames submitted with a page surface, %llu reused a stale surface, surface age at submit avg %.1f ms; view messages sent %llu (invalid %llu, held back %llu, in flight max %zu), latency %.2f periods",
				(pushes - c.pushCountAtStart) / elapsed, (unsigned long long)c.windowPageFrames, (unsigned long long)c.windowStale,
				c.windowPageFrames > 0 ? c.windowAgeMs / c.windowPageFrames : 0.0, (unsigned long long)c.pageFramesSent,
				(unsigned long long)c.pageFramesInvalid, (unsigned long long)c.pageFramesHeld, c.inFlightMax, g_latencyFrames.load());
			uint64_t copies = 0;
			uint64_t fallbacks = 0;
			double copyAvg = 0;
			double copyMax = 0;
			surfaceCopyStats(copies, fallbacks, copyAvg, copyMax);
			if (copies > 0 || fallbacks > 0)
			{
				logf("paint copies: %llu, done avg %.2f ms, max %.2f ms after the paint (GPU)%s", (unsigned long long)copies, copyAvg, copyMax,
					fallbacks > 0 ? (", WARNING: " + std::to_string(fallbacks) + " paints used Electron's surface directly (no free copy)").c_str() : "");
			}
		}

		// A page painting well below the display rate repeats frames however they're paced: a small jump each time
		// when moving, since WiVRn only corrects rotation.
		double paintRate = (pushes - c.pushCountAtStart) / elapsed;
		double displayRate = s.announcedHz > 0 ? s.announcedHz : 0.0;
		bool slow = g_pageXr && c.windowPageFrames > 0 && displayRate > 0 && paintRate < 0.9 * displayRate;
		s.slowPageSeconds = slow ? s.slowPageSeconds + 1 : 0;
		if (s.slowPageSeconds == 3 && !s.slowPageWarned)
		{
			s.slowPageWarned = true;
			logf("WARNING: the page paints %.0f/s at %.0f Hz, so about %.0f frames/s repeat (a small jump each when moving). Lower --resolution-scale or --refresh-rate until it keeps up.",
				paintRate, displayRate, displayRate - paintRate);
		}

		keepRefreshRate(s);

		if (c.predN > 0)
		{
			uint64_t steps = c.predN > 1 ? c.predN - 1 : 1;
			logf("head prediction: left eye position off by avg %.1f mm, max %.1f mm; that error changes by avg %.2f mm, max %.2f mm from frame to frame (head moves avg %.2f mm per frame); orientation off by avg %.2f, max %.2f deg (%llu frames)",
				c.predErrSum / c.predN, c.predErrMax, c.predStepSum / steps, c.predStepMax, c.headMoveSum / steps,
				c.predRotSum / c.predN, c.predRotMax, (unsigned long long)c.predN);
		}

		int pacing = g_pacing.load();
		if (c.paintDelays > 0 || c.paintWaits > 0)
		{
			logf("timing: pose to paint avg %.1f ms, max %.1f ms, %llu of %llu over one period; pacing %s, target age %d; waited for the paint %llu times, avg %.2f ms, %llu missed (--paint-wait-ms=%.1f)",
				c.paintDelays > 0 ? c.paintDelaySum / c.paintDelays : 0.0, c.paintDelayMax, (unsigned long long)c.paintDelayLate,
				(unsigned long long)c.paintDelays, pacing == 0 ? "auto" : pacing < 0 ? "newest" : "fixed", pacing > 0 ? pacing : s.targetAge,
				(unsigned long long)c.paintWaits, c.paintWaits > 0 ? c.paintWaitMs / c.paintWaits : 0.0, (unsigned long long)c.paintMisses,
				g_paintWaitMs.load());
		}

		// Auto latency: predict views for when their frame is actually shown, frame age periods later.
		if (g_latencyAuto && c.tagMatched > 0)
		{
			double age = (double)c.tagAgeSum / (double)c.tagMatched;
			double previous = g_latencyFrames.load();
			double next = std::round((previous + (age - previous) * 0.5) * 100) / 100;
			if (std::fabs(next - previous) >= 0.25 || g_loggedOnce.insert("auto-latency").second)
			{
				logf("auto latency: %.2f periods (mean frame age %.2f)", next, age);
			}

			g_latencyFrames = next;
		}

		// Auto pacing: back to two frames when paints miss at one; to one after 3 s of paints all early enough.
		if (pacing == 0 && c.windowPageFrames > 0)
		{
			if (s.targetAge == 1 && c.paintMisses > std::max<uint64_t>(2, c.framesAtAge1 / 50))
			{
				s.targetAge = 2;
				s.goodSeconds = 0;
				logf("pacing: %llu of %llu frames missed their paint; now showing paints two frames back",
					(unsigned long long)c.paintMisses, (unsigned long long)c.framesAtAge1);
			}

			else if (s.targetAge == 2)
			{
				bool good = c.paintDelays * 10 >= c.windowFrames * 9 && c.paintLateForAge1 == 0;
				s.goodSeconds = good ? s.goodSeconds + 1 : 0;
				if (s.goodSeconds >= 3)
				{
					s.targetAge = 1;
					s.goodSeconds = 0;
					logf("pacing: every paint arrived within a period plus %.1f ms for 3 s; now showing paints one frame back",
						g_paintWaitMs.load() / 2);
				}
			}
		}

		if (c.blackRuns > 0)
		{
			logf("black page frames: %llu short black runs this second", (unsigned long long)c.blackRuns);
		}

		if (c.handActive[0] + c.handActive[1] > 0)
		{
			logf("input: left active %llu tracked %llu, right active %llu tracked %llu (of %llu view messages)",
				(unsigned long long)c.handActive[0], (unsigned long long)c.handTracked[0], (unsigned long long)c.handActive[1],
				(unsigned long long)c.handTracked[1], (unsigned long long)c.pageFramesSent);
		}

		Counters next;
		next.lastDisplayTime = c.lastDisplayTime;
		next.pushCountAtStart = pushes;
		c = next;
	}

	// Connects to WiVRn's server and the headset. Done per page VR session: WiVRn only counts apps with a session as
	// clients, so between sessions its server may exit and restart (it does when the headset wakes), and an instance
	// held from before would be talking to the old one.
	bool connect(Session& s)
	{
		// Debug: MICROLENS_DEBUG_HEADSET_AFTER=N acts as if the headset connects N s after the thread starts.
		static Clock::time_point started = Clock::now();
		static const char* after = getenv("MICROLENS_DEBUG_HEADSET_AFTER");
		if (after && Clock::now() - started < std::chrono::duration<double>(atof(after)))
		{
			setError("xrCreateInstance: XR_ERROR_RUNTIME_UNAVAILABLE (MICROLENS_DEBUG_HEADSET_AFTER)");
			return false;
		}

		return createInstance(s) && createSystem(s);
	}

	// Destroys the session, if any, and the instance, keeping only what outlives them.
	void disconnect(Session& s)
	{
		destroySession(s);
		if (s.messenger != XR_NULL_HANDLE)
		{
			PFN_xrDestroyDebugUtilsMessengerEXT destroy = nullptr;
			xrGetInstanceProcAddr(s.instance, "xrDestroyDebugUtilsMessengerEXT", (PFN_xrVoidFunction*)&destroy);
			if (destroy)
			{
				destroy(s.messenger);
			}
		}

		if (s.instance != XR_NULL_HANDLE)
		{
			check(xrDestroyInstance(s.instance), "xrDestroyInstance");
		}

		Session fresh;
		fresh.announcedHz = s.announcedHz;
		fresh.frameId = s.frameId;
		fresh.servedGeneration = s.servedGeneration;
		s = fresh;
	}

	// Tells JS the per-eye size (sizes the content window) and a refresh rate to start with: --refresh-rate, else
	// WiVRn's default. A session corrects the rate with a "refresh" event once the headset reports its period.
	void announce(Session& s)
	{
		double requested = g_refreshRate.load();
		s.announcedHz = requested > 0 ? requested : 90.0;
		char buf[200];
		snprintf(buf, sizeof(buf), "{\"eyeWidth\":%d,\"eyeHeight\":%d,\"refreshHz\":%.3f,\"maxRenderScale\":%.4f}", s.eyes[0].recommendedWidth,
			s.eyes[0].recommendedHeight, s.announcedHz, s.swapchainScale);
		emit("session", buf);
	}

	void threadMain()
	{
		@autoreleasepool
		{
			Session s;
			Counters c;

			// Whether the headset is connected to WiVRn, as last seen (-1 not yet known). While it isn't, it's looked for
			// every 2 s: a failed attempt costs little and WiVRn doesn't log it, but a successful one shows up in its log
			// as a client, so once it's connected it's only checked again when the page enters VR.
			int headsetSeen = -1;
			bool announced = false;
			auto seen = [&](bool connected)
			{
				if (!announced && connected)
				{
					announce(s);
					announced = true;
				}

				if (headsetSeen != (int)connected)
				{
					headsetSeen = connected;
					emit("headset", connected ? "connected" : "unavailable");
				}
			};

			// Connect once at startup for the eye size. Without a headset yet, the page opens at a stand-in size.
			bool connected = connect(s);
			if (!connected)
			{
				std::string error;
				{
					std::lock_guard<std::mutex> lock(g_mutex);
					error = g_stats.lastError;
				}

				logf("no headset yet (%s); looking for it every 2 s", error.c_str());
			}

			seen(connected);
			disconnect(s);
			setState("STANDBY");
			emit("state", "STANDBY");
			logf("frame thread running; it connects to WiVRn and starts a headset session when the page enters VR");
			Clock::time_point exitDeadline {};
			uint64_t attemptGeneration = 0;
			Clock::time_point attemptDeadline {};
			Clock::time_point retryAt {};
			Clock::time_point probeAt = Clock::now() + std::chrono::seconds(2);
			while (true)
			{
				if (s.instance != XR_NULL_HANDLE && !pollEvents(s))
				{
					bool requested = s.exitRequested;
					disconnect(s);
					setState("STANDBY");
					emit("state", "STANDBY");
					if (!requested)
					{
						emit("ended", "instance lost");
					}
				}

				// One session per page VR generation: the page entering VR again gets a new one, but a session the
				// runtime ended isn't recreated while the page is still leaving VR. Connecting is retried for 20 s
				// (WiVRn's server may be restarting, or the headset reconnecting).
				bool stopping = g_stopRequested;
				uint64_t wanted = g_pageXr ? g_pageXrGeneration.load() : 0;
				bool sessionWanted = !stopping && wanted != 0 && wanted != s.servedGeneration;
				Clock::time_point now = Clock::now();
				if (sessionWanted && s.session == XR_NULL_HANDLE && now >= retryAt)
				{
					// Retries are quiet until they succeed.
					bool retry = attemptGeneration == wanted;
					if (!retry)
					{
						attemptGeneration = wanted;
						attemptDeadline = now + std::chrono::seconds(20);
					}

					c = Counters {};
					c.pushCountAtStart = surfacePushCount();
					g_quiet = retry;
					bool reached = connect(s);
					g_quiet = false;
					if (reached && retry)
					{
						logf("connected to WiVRn and the headset");
					}

					seen(reached);
					if (reached && createSession(s))
					{
						s.servedGeneration = wanted;
						logf("headset session created for the page's VR session");
					}

					else
					{
						disconnect(s);
						if (now >= attemptDeadline)
						{
							s.servedGeneration = wanted;
							emit("ended", "couldn't connect to WiVRn and the headset within 20 s");
						}

						else
						{
							retryAt = now + std::chrono::milliseconds(500);
						}
					}
				}

				// Looking for the headset while it isn't connected and nothing else is going on.
				if (g_probeNow.exchange(false))
				{
					probeAt = now;
				}

				if (!stopping && !sessionWanted && headsetSeen == 0 && s.instance == XR_NULL_HANDLE && now >= probeAt)
				{
					g_quiet = true;
					bool reached = connect(s);
					g_quiet = false;
					if (reached)
					{
						logf("headset connected to WiVRn");
					}

					seen(reached);
					g_quiet = true;
					disconnect(s);
					g_quiet = false;
					probeAt = now + std::chrono::seconds(2);
				}

				if (s.session != XR_NULL_HANDLE && !s.exitRequested && (stopping || wanted != s.servedGeneration))
				{
					s.exitRequested = true;
					exitDeadline = Clock::now() + std::chrono::seconds(3);
					if (s.sessionRunning)
					{
						check(xrRequestExitSession(s.session), "xrRequestExitSession");
					}

					else
					{
						destroySession(s);
					}
				}

				if (s.session != XR_NULL_HANDLE && s.exitRequested && Clock::now() > exitDeadline)
				{
					logf("headset session did not exit within 3 s, destroying it anyway");
					destroySession(s);
				}

				// No session, no connection.
				if (s.session == XR_NULL_HANDLE && s.instance != XR_NULL_HANDLE)
				{
					disconnect(s);
				}

				if (stopping && s.session == XR_NULL_HANDLE)
				{
					break;
				}

				if (s.sessionRunning)
				{
					renderFrame(s, c);
				}

				else
				{
					std::this_thread::sleep_for(std::chrono::milliseconds(10));
				}

				reportStats(s, c);
			}

			disconnect(s);
			// A clean quit: errors from earlier sessions or probes aren't the exit's.
			setError("");
		}

		std::string error;
		{
			std::lock_guard<std::mutex> lock(g_mutex);
			g_stats.running = false;
			error = g_stats.lastError;
		}

		logf("frame thread exited%s%s", error.empty() ? "" : ", last error: ", error.c_str());
		emit("exited", error);
		g_emit = nullptr;
		g_running = false;
	}
}

namespace xr
{
	bool start(EventFn emitFn)
	{
		if (g_running)
		{
			return false;
		}

		if (g_thread.joinable())
		{
			g_thread.join();
		}

		{
			std::lock_guard<std::mutex> lock(g_mutex);
			g_stats = Stats {};
			g_stats.running = true;
		}

		g_loggedOnce.clear();
		g_emit = std::move(emitFn);
		g_stopRequested = false;
		g_running = true;
		g_thread = std::thread(threadMain);
		return true;
	}

	void stop()
	{
		g_stopRequested = true;
	}

	void shutdown()
	{
		g_stopRequested = true;
		if (g_thread.joinable())
		{
			g_thread.join();
		}

		surfaceReset();
	}

	void setPipelineLatency(double frames)
	{
		g_latencyAuto = frames < 0;
		g_latencyFrames = frames < 0 ? 1.0 : frames;
	}

	void setDebugFakeViews(bool enabled)
	{
		g_fakeViews = enabled;
	}

	void setPageXrActive(bool active)
	{
		if (active && !g_pageXr)
		{
			g_pageXrGeneration++;
		}

		g_pageXr = active;
	}

	void probeHeadset()
	{
		g_probeNow = true;
	}

	void setMaxFramesInFlight(int frames)
	{
		g_maxInFlight = frames;
	}

	void setPaintWait(double ms)
	{
		g_paintWaitMs = ms;
	}

	void setFramePacing(int pacing)
	{
		g_pacing = pacing;
	}

	void setRefreshRate(double hz)
	{
		g_refreshRate = hz;
	}

	void setSwapchainScale(double scale)
	{
		g_swapchainScale = std::max(1.0, scale);
	}

	void applyHaptic(int hand, float amplitude, double durationMs)
	{
		std::lock_guard<std::mutex> lock(g_hapticMutex);
		if (g_haptics.size() < 32)
		{
			g_haptics.push_back({ hand, amplitude, durationMs });
		}
	}

	Stats getStats()
	{
		std::lock_guard<std::mutex> lock(g_mutex);
		return g_stats;
	}
}

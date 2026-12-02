// N-API surface. Phase 1.1: a toolchain check that proves the addon loads in Electron and links the OpenXR loader.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <napi.h>
#include <openxr/openxr.h>
#include <openxr/openxr_platform.h>
#include <openxr/openxr_reflection.h>

#include <sys/stat.h>
#include <unistd.h>

#include <string>
#include <vector>

static std::string resultString(XrResult r)
{
	switch (r)
	{
#define TIDEPOOL_RESULT_CASE(name, value) \
	case name: \
		return #name;
		XR_LIST_ENUM_XrResult(TIDEPOOL_RESULT_CASE)
#undef TIDEPOOL_RESULT_CASE
		default:
			return "XrResult(" + std::to_string(r) + ")";
	}
}

// WiVRn's runtime finds its server at confstr(_CS_DARWIN_USER_TEMP_DIR) + "wivrn/comp_ipc", not $TMPDIR.
static std::string userTempDir()
{
	char tmp[PATH_MAX];
	size_t len = confstr(_CS_DARWIN_USER_TEMP_DIR, tmp, sizeof(tmp));
	return (len > 0 && len <= sizeof(tmp)) ? std::string(tmp) : std::string();
}

static std::string versionString(XrVersion v)
{
	return std::to_string(XR_VERSION_MAJOR(v)) + "." + std::to_string(XR_VERSION_MINOR(v)) + "."
		+ std::to_string(XR_VERSION_PATCH(v));
}

// Returns what the toolchain check needs: header/loader version, whether ARC is on, and what the loader sees.
// xrEnumerateInstanceExtensionProperties makes the loader find and load the active runtime, so its result also
// tells us whether runtime discovery works. It never creates an instance.
static Napi::Value Hello(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	Napi::Object out = Napi::Object::New(env);

	out.Set("addon", "ok");
	out.Set("loaderVersion", versionString(XR_CURRENT_API_VERSION));
	out.Set("arc", Napi::Boolean::New(env, __has_feature(objc_arc)));

	@autoreleasepool
	{
		id<MTLDevice> device = MTLCreateSystemDefaultDevice();
		out.Set("metalDevice", device ? std::string(device.name.UTF8String) : std::string("none"));
	}

	std::string tempDir = userTempDir();
	struct stat st;
	out.Set("userTempDir", tempDir);
	out.Set("wivrnSocket", Napi::Boolean::New(env, stat((tempDir + "wivrn/comp_ipc").c_str(), &st) == 0));

	uint32_t count = 0;
	XrResult result = xrEnumerateInstanceExtensionProperties(nullptr, 0, &count, nullptr);
	out.Set("enumerateResult", resultString(result));

	if (XR_SUCCEEDED(result))
	{
		std::vector<XrExtensionProperties> props(count);
		for (XrExtensionProperties& p : props)
		{
			p.type = XR_TYPE_EXTENSION_PROPERTIES;
		}

		xrEnumerateInstanceExtensionProperties(nullptr, count, &count, props.data());
		bool metal = false;
		for (const XrExtensionProperties& p : props)
		{
			if (std::string(p.extensionName) == XR_KHR_METAL_ENABLE_EXTENSION_NAME)
			{
				metal = true;
			}
		}
		out.Set("runtimeExtensions", Napi::Number::New(env, count));
		out.Set("metalEnable", Napi::Boolean::New(env, metal));
	}

	return out;
}

static Napi::Object Init(Napi::Env env, Napi::Object exports)
{
	exports.Set("hello", Napi::Function::New(env, Hello));
	return exports;
}

NODE_API_MODULE(tidepool_xr, Init)

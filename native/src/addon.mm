// N-API surface: hello() toolchain/runtime check, and start/stop/getStats for the OpenXR thread.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <napi.h>
#include <openxr/openxr.h>
#include <openxr/openxr_platform.h>

#include "surface_blit.h"
#include "xr_session.h"
#include "xr_util.h"

#include <sys/stat.h>
#include <unistd.h>

#include <memory>
#include <string>
#include <utility>
#include <vector>

// WiVRn's runtime finds its server at confstr(_CS_DARWIN_USER_TEMP_DIR) + "wivrn/comp_ipc", not $TMPDIR.
static std::string userTempDir()
{
	char tmp[PATH_MAX];
	size_t len = confstr(_CS_DARWIN_USER_TEMP_DIR, tmp, sizeof(tmp));
	return (len > 0 && len <= sizeof(tmp)) ? std::string(tmp) : std::string();
}

// Toolchain and discovery check. xrEnumerateInstanceExtensionProperties makes the loader find and load the
// runtime; it never creates an instance.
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
		std::vector<XrExtensionProperties> props(count, XrExtensionProperties { XR_TYPE_EXTENSION_PROPERTIES });
		xrEnumerateInstanceExtensionProperties(nullptr, count, &count, props.data());
		bool metal = false;
		for (const XrExtensionProperties& p : props)
		{
			metal |= std::string(p.extensionName) == XR_KHR_METAL_ENABLE_EXTENSION_NAME;
		}

		out.Set("runtimeExtensions", Napi::Number::New(env, count));
		out.Set("metalEnable", Napi::Boolean::New(env, metal));
	}

	return out;
}

using XrEventPair = std::pair<std::string, std::string>;

// start(onEvent): onEvent({ type, message }) is called on the JS thread for "log", "state", "pose" and finally
// "exited".
// Returns false if the OpenXR thread is already running.
static Napi::Value Start(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	if (info.Length() < 1 || !info[0].IsFunction())
	{
		Napi::TypeError::New(env, "start(onEvent) needs a callback").ThrowAsJavaScriptException();
		return env.Undefined();
	}

	auto tsfn = std::make_shared<Napi::ThreadSafeFunction>(
		Napi::ThreadSafeFunction::New(env, info[0].As<Napi::Function>(), "tidepool-xr-events", 0, 1));

	// NonBlockingCall (unbounded queue) so the OpenXR thread never waits on the JS thread.
	bool started = xr::start([tsfn](const std::string& type, const std::string& message)
	{
		auto* ev = new XrEventPair(type, message);
		napi_status status = tsfn->NonBlockingCall(ev, [](Napi::Env env, Napi::Function callback, XrEventPair* ev)
		{
			Napi::Object obj = Napi::Object::New(env);
			obj.Set("type", ev->first);
			obj.Set("message", ev->second);
			delete ev;
			callback.Call({ obj });
		});

		if (status != napi_ok)
		{
			delete ev;
		}

		if (type == "exited")
		{
			tsfn->Release();
		}
	});

	if (!started)
	{
		tsfn->Release();
	}

	return Napi::Boolean::New(env, started);
}

static Napi::Value Stop(const Napi::CallbackInfo& info)
{
	xr::stop();
	return info.Env().Undefined();
}

static Napi::Value GetStats(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	xr::Stats s = xr::getStats();
	Napi::Object out = Napi::Object::New(env);
	out.Set("running", Napi::Boolean::New(env, s.running));
	out.Set("fps", Napi::Number::New(env, s.fps));
	out.Set("framesSubmitted", Napi::Number::New(env, (double)s.framesSubmitted));
	out.Set("framesDropped", Napi::Number::New(env, (double)s.framesDropped));
	out.Set("state", s.state);
	out.Set("lastError", s.lastError);
	return out;
}

// inspectSurface(handle): handle is Electron's textureInfo.handle.ioSurface, a Buffer holding an IOSurfaceRef that is
// valid in this (main) process while the texture is unreleased.
static Napi::Value InspectSurface(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	if (info.Length() < 1 || !info[0].IsBuffer() || info[0].As<Napi::Buffer<uint8_t>>().Length() != sizeof(IOSurfaceRef))
	{
		Napi::TypeError::New(env, "inspectSurface(handle) needs an 8-byte IOSurfaceRef Buffer").ThrowAsJavaScriptException();
		return env.Undefined();
	}

	IOSurfaceRef surface = *reinterpret_cast<IOSurfaceRef*>(info[0].As<Napi::Buffer<uint8_t>>().Data());
	SurfaceInfo si = inspectSurface(surface);
	Napi::Object out = Napi::Object::New(env);
	out.Set("id", Napi::Number::New(env, si.id));
	out.Set("width", Napi::Number::New(env, (double)si.width));
	out.Set("height", Napi::Number::New(env, (double)si.height));
	out.Set("bytesPerRow", Napi::Number::New(env, (double)si.bytesPerRow));
	out.Set("planes", Napi::Number::New(env, (double)si.planes));
	out.Set("pixelFormat", si.pixelFormat);
	out.Set("inUse", Napi::Boolean::New(env, si.inUse));
	return out;
}

static Napi::Object Init(Napi::Env env, Napi::Object exports)
{
	exports.Set("hello", Napi::Function::New(env, Hello));
	exports.Set("start", Napi::Function::New(env, Start));
	exports.Set("stop", Napi::Function::New(env, Stop));
	exports.Set("getStats", Napi::Function::New(env, GetStats));
	exports.Set("inspectSurface", Napi::Function::New(env, InspectSurface));

	// If the process exits without stop(), end the session and join the thread so the runtime sees a clean exit.
	env.AddCleanupHook([]()
	{
		xr::shutdown();
	});

	return exports;
}

NODE_API_MODULE(tidepool_xr, Init)

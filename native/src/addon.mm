// N-API surface: hello() toolchain/runtime check, and start/stop/getStats for the OpenXR thread.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <napi.h>
#include <openxr/openxr.h>
#include <openxr/openxr_platform.h>

#include "page_view.h"
#include "surface_blit.h"
#include "swipe.h"
#include "rubberband.h"
#include "test_input.h"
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
		Napi::ThreadSafeFunction::New(env, info[0].As<Napi::Function>(), "microlens-xr-events", 0, 1));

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

static Napi::Value SetPipelineLatency(const Napi::CallbackInfo& info)
{
	if (info.Length() > 0 && info[0].IsNumber())
	{
		xr::setPipelineLatency(info[0].As<Napi::Number>().DoubleValue());
	}

	return info.Env().Undefined();
}

static Napi::Value SetDebugFakeViews(const Napi::CallbackInfo& info)
{
	xr::setDebugFakeViews(info.Length() > 0 && info[0].ToBoolean().Value());
	return info.Env().Undefined();
}

static Napi::Value SetMaxFramesInFlight(const Napi::CallbackInfo& info)
{
	if (info.Length() > 0 && info[0].IsNumber())
	{
		xr::setMaxFramesInFlight(info[0].As<Napi::Number>().Int32Value());
	}

	return info.Env().Undefined();
}

// setPaintWait(ms)
static Napi::Value SetPaintWait(const Napi::CallbackInfo& info)
{
	if (info.Length() > 0 && info[0].IsNumber())
	{
		xr::setPaintWait(info[0].As<Napi::Number>().DoubleValue());
	}

	return info.Env().Undefined();
}

// setFramePacing(0 auto | 1 | 2 | -1 newest)
static Napi::Value SetFramePacing(const Napi::CallbackInfo& info)
{
	if (info.Length() > 0 && info[0].IsNumber())
	{
		xr::setFramePacing(info[0].As<Napi::Number>().Int32Value());
	}

	return info.Env().Undefined();
}

// setRefreshRate(hz)
static Napi::Value SetRefreshRate(const Napi::CallbackInfo& info)
{
	if (info.Length() > 0 && info[0].IsNumber())
	{
		xr::setRefreshRate(info[0].As<Napi::Number>().DoubleValue());
	}

	return info.Env().Undefined();
}

// setSwapchainScale(scale)
static Napi::Value SetSwapchainScale(const Napi::CallbackInfo& info)
{
	if (info.Length() > 0 && info[0].IsNumber())
	{
		xr::setSwapchainScale(info[0].As<Napi::Number>().DoubleValue());
	}

	return info.Env().Undefined();
}

static Napi::Value SetPageXrActive(const Napi::CallbackInfo& info)
{
	xr::setPageXrActive(info.Length() > 0 && info[0].ToBoolean().Value());
	return info.Env().Undefined();
}

// applyHaptic(hand: 0 | 1, amplitude: 0..1, durationMs)
static Napi::Value ApplyHaptic(const Napi::CallbackInfo& info)
{
	if (info.Length() >= 3)
	{
		xr::applyHaptic(info[0].ToNumber().Int32Value(), info[1].ToNumber().FloatValue(), info[2].ToNumber().DoubleValue());
	}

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
	out.Set("refreshHz", Napi::Number::New(env, s.refreshHz));
	out.Set("paintsPerSec", Napi::Number::New(env, s.paintsPerSec));
	out.Set("staleFrames", Napi::Number::New(env, (double)s.staleFrames));
	out.Set("heldBack", Napi::Number::New(env, (double)s.heldBack));
	out.Set("untagged", Napi::Number::New(env, (double)s.untagged));
	out.Set("tooOld", Napi::Number::New(env, (double)s.tooOld));
	out.Set("frameAgeMean", Napi::Number::New(env, s.frameAgeMean));
	out.Set("surfaceAgeMs", Napi::Number::New(env, s.surfaceAgeMs));
	out.Set("pageEyeWidth", Napi::Number::New(env, s.pageEyeWidth));
	out.Set("pageEyeHeight", Napi::Number::New(env, s.pageEyeHeight));
	out.Set("leftController", Napi::Boolean::New(env, s.leftController));
	out.Set("rightController", Napi::Boolean::New(env, s.rightController));
	return out;
}

// Electron's textureInfo.handle.ioSurface is a Buffer holding an IOSurfaceRef, valid in this (main) process while
// the texture is unreleased. Returns nullptr (with a JS exception pending) if the argument isn't one.
static IOSurfaceRef surfaceArg(const Napi::CallbackInfo& info, const char* fn)
{
	if (info.Length() < 1 || !info[0].IsBuffer() || info[0].As<Napi::Buffer<uint8_t>>().Length() != sizeof(IOSurfaceRef))
	{
		Napi::TypeError::New(info.Env(), std::string(fn) + " needs textureInfo.handle.ioSurface (an 8-byte Buffer)").ThrowAsJavaScriptException();
		return nullptr;
	}

	return *reinterpret_cast<IOSurfaceRef*>(info[0].As<Napi::Buffer<uint8_t>>().Data());
}

static Napi::Value InspectSurface(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	IOSurfaceRef surface = surfaceArg(info, "inspectSurface(handle)");
	if (!surface)
	{
		return env.Undefined();
	}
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

// Called on the JS thread with a submitSurface id once that paint's copy is done and its texture can be released.
static Napi::ThreadSafeFunction g_copiedCallback;
static bool g_haveCopiedCallback = false;
static uint64_t g_nextCopyId = 0;

// onSurfaceCopied(callback(id))
static Napi::Value OnSurfaceCopied(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	if (info.Length() < 1 || !info[0].IsFunction())
	{
		Napi::TypeError::New(env, "onSurfaceCopied(callback) needs a function").ThrowAsJavaScriptException();
		return env.Undefined();
	}

	if (g_haveCopiedCallback)
	{
		g_copiedCallback.Release();
	}

	g_copiedCallback = Napi::ThreadSafeFunction::New(env, info[0].As<Napi::Function>(), "surfaceCopied", 0, 1);
	g_copiedCallback.Unref(env);
	g_haveCopiedCallback = true;
	return env.Undefined();
}

// submitSurface(handle, frameCount, view): copies the paint for the OpenXR thread and, with view 1 (the page) or 2
// (the left eye of a VR paint), for the browser window. Returns an id: keep Electron's texture until
// onSurfaceCopied's callback gets that id. 0: release it now.
static Napi::Value SubmitSurface(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	IOSurfaceRef surface = surfaceArg(info, "submitSurface(handle, frameCount, view)");
	if (!surface)
	{
		return Napi::Number::New(env, 0);
	}

	uint64_t frameCount = info.Length() > 1 && info[1].IsNumber() ? (uint64_t)info[1].As<Napi::Number>().Int64Value() : 0;
	int view = info.Length() > 2 && info[2].IsNumber() ? info[2].As<Napi::Number>().Int32Value() : 0;
	uint64_t id = ++g_nextCopyId;
	bool async = g_haveCopiedCallback;
	bool copying = surfacePush(surface, frameCount, [id, view, async](IOSurfaceRef copy)
	{
		if (view > 0)
		{
			CFRetain(copy);
			IOSurfaceIncrementUseCount(copy);
			dispatch_async(dispatch_get_main_queue(), ^
			{
				pageview::show(copy, view == 2);
				IOSurfaceDecrementUseCount(copy);
				CFRelease(copy);
			});
		}

		if (async)
		{
			g_copiedCallback.NonBlockingCall(new uint64_t(id), [](Napi::Env env, Napi::Function callback, uint64_t* done)
			{
				callback.Call({ Napi::Number::New(env, (double)*done) });
				delete done;
			});
		}
	});

	return Napi::Number::New(env, copying && async ? (double)id : 0);
}

// verifySurfaceCopy(handle): one-time diagnostic for the stereo-colors test page; blocks for one GPU copy.
static Napi::Value VerifySurfaceCopy(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	IOSurfaceRef surface = surfaceArg(info, "verifySurfaceCopy(handle)");
	if (!surface)
	{
		return env.Undefined();
	}

	@autoreleasepool
	{
		return Napi::String::New(env, surfaceCopySelfTest(surface));
	}
}

// probeSurface(handle, [[x, y], ...]): diagnostic CPU readback, returns [[r, g, b], ...].
static Napi::Value ProbeSurface(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	IOSurfaceRef surface = surfaceArg(info, "probeSurface(handle, points)");
	if (!surface || info.Length() < 2 || !info[1].IsArray())
	{
		return env.Undefined();
	}

	Napi::Array pts = info[1].As<Napi::Array>();
	std::vector<std::array<int, 2>> points;
	for (uint32_t i = 0; i < pts.Length(); i++)
	{
		Napi::Array p = pts.Get(i).As<Napi::Array>();
		points.push_back({ p.Get((uint32_t)0).As<Napi::Number>().Int32Value(), p.Get((uint32_t)1).As<Napi::Number>().Int32Value() });
	}

	std::vector<std::array<int, 3>> values = surfaceProbe(surface, points);
	Napi::Array out = Napi::Array::New(env, values.size());
	for (uint32_t i = 0; i < values.size(); i++)
	{
		Napi::Array v = Napi::Array::New(env, 3);
		for (uint32_t c = 0; c < 3; c++)
		{
			v.Set(c, Napi::Number::New(env, values[i][c]));
		}

		out.Set(i, v);
	}

	return out;
}

// pageViewAttach(window.getNativeWindowHandle()): shows the page in that window (see page_view.h). Throws on failure.
static Napi::Value PageViewAttach(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	if (info.Length() < 1 || !info[0].IsBuffer() || info[0].As<Napi::Buffer<uint8_t>>().Length() != sizeof(void*))
	{
		Napi::TypeError::New(env, "pageViewAttach(handle) needs getNativeWindowHandle()").ThrowAsJavaScriptException();
		return env.Undefined();
	}

	std::string error = pageview::attach(*reinterpret_cast<void**>(info[0].As<Napi::Buffer<uint8_t>>().Data()));
	if (!error.empty())
	{
		Napi::Error::New(env, "pageViewAttach: " + error).ThrowAsJavaScriptException();
	}

	return env.Undefined();
}

// pageViewSetFrame(x, y, width, height): the page area in points from the window content's top-left corner.
static Napi::Value PageViewSetFrame(const Napi::CallbackInfo& info)
{
	auto n = [&](size_t i) { return info.Length() > i && info[i].IsNumber() ? info[i].As<Napi::Number>().DoubleValue() : 0.0; };
	pageview::setFrame(n(0), n(1), n(2), n(3));
	return info.Env().Undefined();
}

static Napi::Value PageViewSetHidden(const Napi::CallbackInfo& info)
{
	pageview::setHidden(info.Length() > 0 && info[0].ToBoolean().Value());
	return info.Env().Undefined();
}

static Napi::Value PageViewPlacement(const Napi::CallbackInfo& info)
{
	return Napi::String::New(info.Env(), pageview::placement());
}

// setGlass([{ x, y, width, height, radius, tint, interactive, glow, image, tips, highlight }]): returns whether there
// is glass.
static Napi::Value SetGlass(const Napi::CallbackInfo& info)
{
	std::vector<pageview::Glass> rects;
	if (info.Length() > 0 && info[0].IsArray())
	{
		Napi::Array list = info[0].As<Napi::Array>();
		for (uint32_t i = 0; i < list.Length(); i++)
		{
			Napi::Object o = list.Get(i).As<Napi::Object>();
			auto n = [&](const char* key) { Napi::Value v = o.Get(key); return v.IsNumber() ? v.As<Napi::Number>().DoubleValue() : 0.0; };
			auto str = [&](Napi::Object from, const char* key) { Napi::Value v = from.Get(key); return v.IsString() ? v.As<Napi::String>().Utf8Value() : std::string(); };
			pageview::Glass glass { n("x"), n("y"), n("width"), n("height"), n("radius"), str(o, "tint"), o.Get("interactive").ToBoolean().Value(), o.Get("glow").ToBoolean().Value(), str(o, "image"), {} };
			if (o.Get("tips").IsArray())
			{
				Napi::Array tips = o.Get("tips").As<Napi::Array>();
				for (uint32_t j = 0; j < tips.Length(); j++)
				{
					Napi::Object t = tips.Get(j).As<Napi::Object>();
					auto tn = [&](const char* key) { Napi::Value v = t.Get(key); return v.IsNumber() ? v.As<Napi::Number>().DoubleValue() : 0.0; };
					glass.tips.push_back({ tn("x"), tn("y"), tn("width"), tn("height"), str(t, "text") });
				}
			}

			if (o.Get("highlight").IsBoolean())
			{
				glass.highlight = o.Get("highlight").ToBoolean().Value() ? 1 : 0;
			}

			rects.push_back(glass);
		}
	}

	return Napi::Boolean::New(info.Env(), pageview::setGlass(rects));
}

// symbolImage(name, pointSize, weight): an SF Symbol as { dataUrl, width, height } (see page_view.h); weight is
// NSFontWeight's (0 regular, 0.23 medium).
static Napi::Value SymbolImage(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	std::string name = info.Length() > 0 && info[0].IsString() ? info[0].As<Napi::String>().Utf8Value() : "";
	double size = info.Length() > 1 ? info[1].ToNumber().DoubleValue() : 13;
	double weight = info.Length() > 2 ? info[2].ToNumber().DoubleValue() : 0;
	pageview::Symbol symbol = pageview::symbolImage(name, size, weight);
	Napi::Object out = Napi::Object::New(env);
	out.Set("dataUrl", symbol.dataUrl);
	out.Set("width", symbol.width);
	out.Set("height", symbol.height);
	return out;
}

static Napi::Value CaptureWindow(const Napi::CallbackInfo& info)
{
	std::string path = info.Length() > 0 && info[0].IsString() ? info[0].As<Napi::String>().Utf8Value() : "";
	return Napi::String::New(info.Env(), pageview::capture(path));
}

// setBackdrop(red, green, blue, appearance): the window's color under the page and toolbar, sRGB 0 to 255, and the
// glass's appearance over it ("dark", "light", or "" for the system's).
static Napi::Value SetBackdrop(const Napi::CallbackInfo& info)
{
	if (info.Length() >= 3)
	{
		std::string appearance = info.Length() > 3 && info[3].IsString() ? info[3].As<Napi::String>().Utf8Value() : "";
		pageview::setBackdrop(info[0].ToNumber().DoubleValue() / 255, info[1].ToNumber().DoubleValue() / 255, info[2].ToNumber().DoubleValue() / 255, appearance);
	}

	return info.Env().Undefined();
}

static Napi::Value ProbeHeadset(const Napi::CallbackInfo& info)
{
	xr::probeHeadset();
	return info.Env().Undefined();
}

struct SwipeEvent
{
	std::string type;
	bool back;
	double progress;
};

// swipeStart(onEvent): onEvent({ type, back, progress }) for each two-finger swipe step (see swipe.h).
static Napi::Value SwipeStart(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	if (info.Length() < 1 || !info[0].IsFunction())
	{
		Napi::TypeError::New(env, "swipeStart(onEvent) needs a callback").ThrowAsJavaScriptException();
		return env.Undefined();
	}

	auto tsfn = std::make_shared<Napi::ThreadSafeFunction>(
		Napi::ThreadSafeFunction::New(env, info[0].As<Napi::Function>(), "microlens-swipe", 0, 1));
	// Keeps no event loop alive by itself.
	tsfn->Unref(env);
	swipe::start([tsfn](const std::string& type, bool back, double progress)
	{
		auto* ev = new SwipeEvent { type, back, progress };
		napi_status status = tsfn->NonBlockingCall(ev, [](Napi::Env env, Napi::Function callback, SwipeEvent* ev)
		{
			Napi::Object obj = Napi::Object::New(env);
			obj.Set("type", ev->type);
			obj.Set("back", ev->back);
			obj.Set("progress", ev->progress);
			delete ev;
			callback.Call({ obj });
		});

		if (status != napi_ok)
		{
			delete ev;
		}
	});
	return env.Undefined();
}

struct GlassEvent
{
	int index;
	std::string type;
	double x;
	double y;
};

// glassEvents(onEvent): onEvent({ index, type, x, y }) for mouse events on glass buttons (see page_view.h).
static Napi::Value GlassEvents(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	if (info.Length() < 1 || !info[0].IsFunction())
	{
		Napi::TypeError::New(env, "glassEvents(onEvent) needs a callback").ThrowAsJavaScriptException();
		return env.Undefined();
	}

	auto tsfn = std::make_shared<Napi::ThreadSafeFunction>(
		Napi::ThreadSafeFunction::New(env, info[0].As<Napi::Function>(), "microlens-glass", 0, 1));
	tsfn->Unref(env);
	pageview::setGlassHandler([tsfn](int index, const std::string& type, double x, double y)
	{
		auto* ev = new GlassEvent { index, type, x, y };
		napi_status status = tsfn->NonBlockingCall(ev, [](Napi::Env env, Napi::Function callback, GlassEvent* ev)
		{
			Napi::Object obj = Napi::Object::New(env);
			obj.Set("index", ev->index);
			obj.Set("type", ev->type);
			obj.Set("x", ev->x);
			obj.Set("y", ev->y);
			delete ev;
			callback.Call({ obj });
		});

		if (status != napi_ok)
		{
			delete ev;
		}
	});
	return env.Undefined();
}

// Test hook: testSendEvent({ type, x, y, button, clickCount, modifiers, characters, charactersIgnoringModifiers,
// keyCode, dx, dy, phase, momentumPhase, queue }) makes a native input event in the app (see test_input.h). Returns an
// error or "".
static Napi::Value TestSendEvent(const Napi::CallbackInfo& info)
{
	Napi::Env env = info.Env();
	if (info.Length() < 1 || !info[0].IsObject())
	{
		Napi::TypeError::New(env, "testSendEvent(event) needs an object").ThrowAsJavaScriptException();
		return env.Undefined();
	}

	Napi::Object o = info[0].As<Napi::Object>();
	auto num = [&](const char* key, double fallback)
	{
		return o.Has(key) && o.Get(key).IsNumber() ? o.Get(key).As<Napi::Number>().DoubleValue() : fallback;
	};
	auto str = [&](const char* key)
	{
		return o.Has(key) && o.Get(key).IsString() ? o.Get(key).As<Napi::String>().Utf8Value() : std::string();
	};

	testinput::Event e;
	e.type = str("type");
	e.x = num("x", 0);
	e.y = num("y", 0);
	e.button = (int)num("button", 0);
	e.clickCount = (int)num("clickCount", 1);
	e.modifiers = (unsigned)num("modifiers", 0);
	e.characters = str("characters");
	e.charactersIgnoringModifiers = str("charactersIgnoringModifiers");
	e.keyCode = (int)num("keyCode", 0);
	e.dx = num("dx", 0);
	e.dy = num("dy", 0);
	e.phase = (int)num("phase", 0);
	e.momentumPhase = (int)num("momentumPhase", 0);
	e.queue = o.Has("queue") && o.Get("queue").ToBoolean();
	return Napi::String::New(env, testinput::send(e));
}

static Napi::Value SetSwipeEdges(const Napi::CallbackInfo& info)
{
	swipe::setEdges(info.Length() > 0 && info[0].ToBoolean(), info.Length() > 1 && info[1].ToBoolean());
	return info.Env().Undefined();
}

// setScrollEdges(left, right, top, bottom): the edges a scroll further rubber-bands at (see rubberband.h).
static Napi::Value SetScrollEdges(const Napi::CallbackInfo& info)
{
	auto flag = [&](size_t i) { return info.Length() > i && info[i].ToBoolean().Value(); };
	rubberband::setEdges(flag(0), flag(1), flag(2), flag(3));
	return info.Env().Undefined();
}

static Napi::Value SetRubberbandEnabled(const Napi::CallbackInfo& info)
{
	rubberband::setEnabled(info.Length() > 0 && info[0].ToBoolean().Value());
	return info.Env().Undefined();
}

// setOverscrollColor(red, green, blue): past the page's edges while rubber-banding, sRGB 0 to 255.
static Napi::Value SetOverscrollColor(const Napi::CallbackInfo& info)
{
	if (info.Length() >= 3)
	{
		pageview::setOverscrollColor(info[0].ToNumber().DoubleValue() / 255, info[1].ToNumber().DoubleValue() / 255, info[2].ToNumber().DoubleValue() / 255);
	}

	return info.Env().Undefined();
}

// setScrollMetrics(x, y, contentWidth, contentHeight, viewWidth, viewHeight, dark): the page's scroll, for the scroll
// bars drawn over it (see page_view.h).
static Napi::Value SetScrollMetrics(const Napi::CallbackInfo& info)
{
	auto number = [&](size_t i) { return info.Length() > i ? info[i].ToNumber().DoubleValue() : 0.0; };
	pageview::setScrollMetrics(number(0), number(1), number(2), number(3), number(4), number(5), info.Length() > 6 && info[6].ToBoolean().Value());
	return info.Env().Undefined();
}

// setScrollerHover(axis): which scroll bar the mouse is over (0 none, 1 vertical, 2 horizontal).
static Napi::Value SetScrollerHover(const Napi::CallbackInfo& info)
{
	pageview::setScrollerHover(info.Length() > 0 ? info[0].ToNumber().Int32Value() : 0);
	return info.Env().Undefined();
}

static Napi::Value PageViewScale(const Napi::CallbackInfo& info)
{
	return Napi::Number::New(info.Env(), pageview::scale());
}

static Napi::Object Init(Napi::Env env, Napi::Object exports)
{
	exports.Set("hello", Napi::Function::New(env, Hello));
	exports.Set("start", Napi::Function::New(env, Start));
	exports.Set("stop", Napi::Function::New(env, Stop));
	exports.Set("getStats", Napi::Function::New(env, GetStats));
	exports.Set("setPipelineLatency", Napi::Function::New(env, SetPipelineLatency));
	exports.Set("setDebugFakeViews", Napi::Function::New(env, SetDebugFakeViews));
	exports.Set("setMaxFramesInFlight", Napi::Function::New(env, SetMaxFramesInFlight));
	exports.Set("setPageXrActive", Napi::Function::New(env, SetPageXrActive));
	exports.Set("setPaintWait", Napi::Function::New(env, SetPaintWait));
	exports.Set("setSwapchainScale", Napi::Function::New(env, SetSwapchainScale));
	exports.Set("setFramePacing", Napi::Function::New(env, SetFramePacing));
	exports.Set("setRefreshRate", Napi::Function::New(env, SetRefreshRate));
	exports.Set("pageViewAttach", Napi::Function::New(env, PageViewAttach));
	exports.Set("pageViewSetFrame", Napi::Function::New(env, PageViewSetFrame));
	exports.Set("pageViewSetHidden", Napi::Function::New(env, PageViewSetHidden));
	exports.Set("pageViewScale", Napi::Function::New(env, PageViewScale));
	exports.Set("pageViewPlacement", Napi::Function::New(env, PageViewPlacement));
	exports.Set("setGlass", Napi::Function::New(env, SetGlass));
	exports.Set("captureWindow", Napi::Function::New(env, CaptureWindow));
	exports.Set("probeHeadset", Napi::Function::New(env, ProbeHeadset));
	exports.Set("setBackdrop", Napi::Function::New(env, SetBackdrop));
	exports.Set("swipeStart", Napi::Function::New(env, SwipeStart));
	exports.Set("glassEvents", Napi::Function::New(env, GlassEvents));
	exports.Set("setScrollEdges", Napi::Function::New(env, SetScrollEdges));
	exports.Set("setRubberbandEnabled", Napi::Function::New(env, SetRubberbandEnabled));
	exports.Set("setOverscrollColor", Napi::Function::New(env, SetOverscrollColor));
	exports.Set("setScrollMetrics", Napi::Function::New(env, SetScrollMetrics));
	exports.Set("symbolImage", Napi::Function::New(env, SymbolImage));
	exports.Set("setScrollerHover", Napi::Function::New(env, SetScrollerHover));
	exports.Set("setSwipeEdges", Napi::Function::New(env, SetSwipeEdges));
	exports.Set("testSendEvent", Napi::Function::New(env, TestSendEvent));
	exports.Set("applyHaptic", Napi::Function::New(env, ApplyHaptic));
	exports.Set("inspectSurface", Napi::Function::New(env, InspectSurface));
	exports.Set("submitSurface", Napi::Function::New(env, SubmitSurface));
	exports.Set("onSurfaceCopied", Napi::Function::New(env, OnSurfaceCopied));
	exports.Set("verifySurfaceCopy", Napi::Function::New(env, VerifySurfaceCopy));
	exports.Set("probeSurface", Napi::Function::New(env, ProbeSurface));

	// If the process exits without stop(), end the session and join the thread so the runtime sees a clean exit.
	env.AddCleanupHook([]()
	{
		xr::shutdown();
		if (g_haveCopiedCallback)
		{
			g_haveCopiedCallback = false;
			g_copiedCallback.Release();
		}
	});

	return exports;
}

NODE_API_MODULE(microlens_xr, Init)

// Electron main. Runs the addon's OpenXR frame loop until quit, prints the head pose, and once the session reports
// its eye size, renders the page (--url=..., default test-pages/stereo-colors.html) in a hidden offscreen window.
import { app } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ContentWindow, createContentWindow, SessionInfo, SurfaceInfo } from "./content";
import { log, logFilePath } from "./log";

// Pages are local test content or the user's own dev server; the CSP warning is noise in our logs.
process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = "true";

interface HelloInfo
{
	addon: string;
	loaderVersion: string;
	arc: boolean;
	metalDevice: string;
	userTempDir: string;
	wivrnSocket: boolean;
	enumerateResult: string;
	runtimeExtensions?: number;
	metalEnable?: boolean;
}

interface XrEvent
{
	type: "log" | "state" | "session" | "refresh" | "frame" | "pose" | "exited";
	message: string;
}

interface PoseMessage
{
	t: number;
	p: [number, number, number];
	q: [number, number, number, number];
}

// Yaw (about +Y, positive = turned left), pitch (about +X, positive = looking up), roll, in degrees.
function eulerDegrees([x, y, z, w]: PoseMessage["q"]): [number, number, number]
{
	const deg = 180 / Math.PI;
	const yaw = Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y));
	const pitch = Math.asin(Math.max(-1, Math.min(1, 2 * (w * x - y * z))));
	const roll = Math.atan2(2 * (w * z + x * y), 1 - 2 * (x * x + z * z));
	return [yaw * deg, pitch * deg, roll * deg];
}

function formatPose(json: string): string
{
	const pose: PoseMessage = JSON.parse(json);
	const [x, y, z] = pose.p.map((v) => (v >= 0 ? " " : "") + v.toFixed(3));
	const [yaw, pitch, roll] = eulerDegrees(pose.q).map((v) => v.toFixed(1).padStart(6));
	return `head x ${x}  y ${y}  z ${z} m   yaw ${yaw}  pitch ${pitch}  roll ${roll} deg`;
}

interface XrStats
{
	running: boolean;
	fps: number;
	framesSubmitted: number;
	framesDropped: number;
	state: string;
	lastError: string;
}

interface Addon
{
	hello(): HelloInfo;
	start(onEvent: (event: XrEvent) => void): boolean;
	stop(): void;
	getStats(): XrStats;
	setPipelineLatency(frames: number): void;
	setMaxFramesInFlight(frames: number): void;
	setDebugFakeViews(enabled: boolean): void;
	inspectSurface(handle: Buffer): SurfaceInfo;
	submitSurface(handle: Buffer, frameCount: number): void;
	verifySurfaceCopy(handle: Buffer): string;
	probeSurface(handle: Buffer, points: [number, number][]): [number, number, number][];
	applyHaptic(hand: number, amplitude: number, durationMs: number): void;
}

const defaultUrl = pathToFileURL(path.join(__dirname, "..", "test-pages", "stereo-colors.html")).href;
// --url= takes a URL (http://localhost:5173) or a file path relative to the cwd, optionally with a query
// (test-pages/heavy-shader.html?loops=400).
function resolveUrl(arg: string | undefined): string
{
	if (!arg)
	{
		return defaultUrl;
	}

	if (/^[a-z][a-z0-9+.-]*:/i.test(arg))
	{
		return arg;
	}

	const [file, query] = arg.split("?", 2);
	return pathToFileURL(path.resolve(file)).href + (query ? `?${query}` : "");
}

const latencyArg = process.argv.find((arg) => arg.startsWith("--pipeline-latency="));
// 0 by default: felt best in the headset (Checkpoint 3.3), though frames are shown one OpenXR frame after their
// views were sent, so 1 would match the display time exactly. Submitting the rendered pose makes either stable.
const pipelineLatency = latencyArg ? Number(latencyArg.slice("--pipeline-latency=".length)) : 0;

// Poses sent to the page but not yet painted before new ones are held back; 0 = unlimited. Paints are counted as
// they arrive, so 2 covers the normal pipeline (one frame rendering, one queued).
const inFlightArg = process.argv.find((arg) => arg.startsWith("--max-frames-in-flight="));
const maxFramesInFlight = inFlightArg ? Number(inFlightArg.slice("--max-frames-in-flight=".length)) : 2;

// Render resolution relative to the runtime's recommended size, on top of the page's own framebufferScaleFactor
// (WILSON's "VR Quality" slider). The product is clamped to 0.1..1.
const scaleArg = process.argv.find((arg) => arg.startsWith("--resolution-scale="));
const renderScale = Math.min(1, Math.max(0.1, scaleArg ? Number(scaleArg.slice("--resolution-scale=".length)) || 1 : 1));

const contentUrl = resolveUrl(process.argv.find((arg) => arg.startsWith("--url="))?.slice("--url=".length));

const addonPath = path.join(__dirname, "..", "native", "build", "Release", "tidepool_xr.node");

// The Khronos loader on macOS only reads /usr/local/share/openxr/1/active_runtime.json, but WiVRn registers
// itself in ~/.config/openxr/1 (the Linux path), so without this the loader finds no runtime.
const wivrnManifest = "/Applications/WiVRn.app/Contents/Resources/openxr/1/openxr_wivrn.json";

// How long to wait for the OpenXR thread to end the session before quitting anyway.
const stopTimeoutMs = 5000;

let addon: Addon;
let contentWindow: ContentWindow | undefined;
let frameMessages = 0;
let xrRunning = false;
let quitting = false;

function checkEnvironment(): boolean
{
	log(`log file ${logFilePath}`);
	log(`electron ${process.versions.electron}, chromium ${process.versions.chrome}, node ${process.versions.node}, ${process.arch}`);

	if (process.env.XR_RUNTIME_JSON)
	{
		log(`XR_RUNTIME_JSON=${process.env.XR_RUNTIME_JSON} (from environment)`);
	}

	else
	{
		process.env.XR_RUNTIME_JSON = wivrnManifest;
		log(`XR_RUNTIME_JSON=${wivrnManifest} (default: WiVRn)`);
	}

	addon = require(addonPath);
	const info = addon.hello();

	log(`addon ${info.addon}, loader version ${info.loaderVersion}, ARC ${info.arc ? "on" : "OFF"}, Metal device ${info.metalDevice}`);
	log(`user temp dir ${info.userTempDir}, WiVRn socket ${info.wivrnSocket ? "found" : "NOT found"}`);

	if (!info.wivrnSocket)
	{
		log("WiVRn server socket not found. Is WiVRn.app running? If this terminal's temp dir looks unusual (e.g. ends in com.apple.shortcuts.mac-helper/), quit and reopen the terminal app.");
	}

	log(`xrEnumerateInstanceExtensionProperties: ${info.enumerateResult}`);
	return info.enumerateResult === "XR_SUCCESS" && info.metalEnable === true;
}

function onXrEvent(event: XrEvent): void
{
	if (event.type === "log")
	{
		log(`[xr] ${event.message}`);
	}

	else if (event.type === "session")
	{
		const session: SessionInfo = JSON.parse(event.message);
		log(`[xr] session: eye ${session.eyeWidth}x${session.eyeHeight}, ${session.refreshHz.toFixed(2)} Hz`);
		if (!contentWindow)
		{
			contentWindow = createContentWindow({ url: contentUrl, session, sink: addon, autoEnter: !process.argv.includes("--no-auto-enter"), renderScale });
		}
	}

	else if (event.type === "refresh")
	{
		const { refreshHz } = JSON.parse(event.message) as { refreshHz: number };
		log(`[xr] refresh rate changed to ${refreshHz.toFixed(2)} Hz`);
		contentWindow?.setRefreshRate(refreshHz);
	}

	else if (event.type === "frame")
	{
		if (frameMessages++ === 0)
		{
			log("first frame message from the addon (forwarded to the page every frame from now on)");
		}

		contentWindow?.sendFrame(event.message);
	}

	else if (event.type === "pose")
	{
		log(`[pose] ${formatPose(event.message)}`);
	}

	else if (event.type === "exited")
	{
		xrRunning = false;
		const stats = addon.getStats();
		log(`[xr] exited${event.message ? ` (${event.message})` : ""}; ${stats.framesSubmitted} frames submitted, ${stats.framesDropped} dropped`);
		if (!quitting)
		{
			log("OpenXR session ended, quitting");
		}

		app.exit(event.message && !quitting ? 1 : 0);
	}
}

function requestQuit(reason: string): void
{
	if (quitting)
	{
		return;
	}

	quitting = true;
	log(`quit requested (${reason})`);

	if (!xrRunning)
	{
		app.exit(0);
		return;
	}

	addon.stop();
	setTimeout(() =>
	{
		log(`OpenXR thread did not exit within ${stopTimeoutMs} ms, forcing quit`);
		app.exit(1);
	}, stopTimeoutMs).unref();
}

app.whenReady().then(() =>
{
	try
	{
		if (!checkEnvironment())
		{
			log("no usable OpenXR runtime, quitting");
			app.exit(1);
			return;
		}

		addon.setPipelineLatency(pipelineLatency);
		addon.setMaxFramesInFlight(maxFramesInFlight);
		if (process.argv.includes("--debug-fake-views"))
		{
			addon.setDebugFakeViews(true);
			log("DEBUG: --debug-fake-views: synthetic page views while the headset's are invalid");
		}

		log(`pipeline latency ${pipelineLatency} display periods (page views are predicted this far past each frame's display time; --pipeline-latency=N)`);
		log(`resolution scale ${renderScale} (times the page's framebufferScaleFactor; --resolution-scale=N)`);
		log(`max frames in flight ${maxFramesInFlight === 0 ? "unlimited" : maxFramesInFlight} (new poses wait while the page is this many frames behind; --max-frames-in-flight=N)`);
		xrRunning = addon.start(onXrEvent);
		log(`OpenXR thread ${xrRunning ? "started" : "FAILED to start"}`);
	}

	catch (error)
	{
		log(`FAILED: ${error instanceof Error ? error.stack : String(error)}`);
		app.exit(1);
	}
});

// No windows yet, so keep running until quit; Cmd-Q and the Dock go through before-quit.
app.on("window-all-closed", () => {});

app.on("before-quit", (event) =>
{
	if (xrRunning)
	{
		event.preventDefault();
		requestQuit("app quit");
	}
});

process.on("SIGINT", () => requestQuit("SIGINT"));
process.on("SIGTERM", () => requestQuit("SIGTERM"));

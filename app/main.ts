// Electron main. Phase 1.2: run the addon's OpenXR frame loop (left eye red, right eye blue) until quit.
import { app } from "electron";
import path from "node:path";
import { log, logFilePath } from "./log";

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
	type: "log" | "state" | "exited";
	message: string;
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
}

const addonPath = path.join(__dirname, "..", "native", "build", "Release", "tidepool_xr.node");

// The Khronos loader on macOS only reads /usr/local/share/openxr/1/active_runtime.json, but WiVRn registers
// itself in ~/.config/openxr/1 (the Linux path), so without this the loader finds no runtime.
const wivrnManifest = "/Applications/WiVRn.app/Contents/Resources/openxr/1/openxr_wivrn.json";

// How long to wait for the OpenXR thread to end the session before quitting anyway.
const stopTimeoutMs = 5000;

let addon: Addon;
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

// Electron main. Phase 1.1: load the native addon and report what the OpenXR loader sees, then quit.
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

interface Addon
{
	hello(): HelloInfo;
}

const addonPath = path.join(__dirname, "..", "native", "build", "Release", "tidepool_xr.node");

// The Khronos loader on macOS only reads /usr/local/share/openxr/1/active_runtime.json, but WiVRn registers
// itself in ~/.config/openxr/1 (the Linux path), so without this the loader finds no runtime.
const wivrnManifest = "/Applications/WiVRn.app/Contents/Resources/openxr/1/openxr_wivrn.json";

function run(): void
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

	const addon: Addon = require(addonPath);
	const info = addon.hello();

	log(`addon ${info.addon}, loader version ${info.loaderVersion}`);
	log(`ARC ${info.arc ? "on" : "OFF"}, Metal device ${info.metalDevice}`);
	log(`user temp dir ${info.userTempDir}, WiVRn socket ${info.wivrnSocket ? "found" : "NOT found"}`);
	log(`xrEnumerateInstanceExtensionProperties: ${info.enumerateResult}`);

	if (info.runtimeExtensions !== undefined)
	{
		log(`runtime offers ${info.runtimeExtensions} instance extensions, XR_KHR_metal_enable ${info.metalEnable ? "present" : "MISSING"}`);
	}
}

app.whenReady().then(() =>
{
	try
	{
		run();
	}

	catch (error)
	{
		log(`FAILED: ${error instanceof Error ? error.stack : String(error)}`);
		process.exitCode = 1;
	}

	app.quit();
});

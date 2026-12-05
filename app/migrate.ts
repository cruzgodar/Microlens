// Microlens was called Tidepool. On the first run under the new name, its profile (cookies, site storage, saved
// state) is copied over from the old one, leaving out caches. Imported first in main.ts, before Chromium opens the
// profile.
import { app } from "electron";
import fs from "node:fs";
import path from "node:path";

const profile = app.getPath("userData");
const oldProfile = path.join(app.getPath("appData"), "tidepool");
const skip = new Set(["Cache", "Code Cache", "GPUCache", "GPUPersistentCache", "DawnGraphiteCache", "DawnWebGPUCache", "GraphiteDawnCache", "ShaderCache", "DevToolsActivePort", "SingletonLock", "SingletonSocket", "SingletonCookie"]);

if (!fs.existsSync(path.join(profile, "Local State")) && fs.existsSync(oldProfile))
{
	try
	{
		fs.cpSync(oldProfile, profile, {
			recursive: true,
			filter: (source) => !skip.has(path.basename(source)),
		});
		const oldState = path.join(profile, "tidepool-state.json");
		if (fs.existsSync(oldState))
		{
			fs.renameSync(oldState, path.join(profile, "microlens-state.json"));
		}
	}

	catch (error)
	{
		console.error(`copying the Tidepool profile failed: ${String(error)}`);
	}
}

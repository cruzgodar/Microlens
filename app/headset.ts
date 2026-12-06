// Gets the headset ready before OpenXR starts: WiVRn's server running, and over USB, the Quest's WiVRn client pointed
// at it (adb reverse, then start the client). Nothing here is fatal: WiVRn can also connect over Wi-Fi.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { log } from "./log";

const run = promisify(execFile);

async function serverRunning(): Promise<boolean>
{
	try
	{
		await run("/usr/bin/pgrep", ["-x", "wivrn-server"]);
		return true;
	}

	catch
	{
		return false;
	}
}

// Apps opened from Finder get a minimal PATH, so look in the usual install places too.
function findAdb(): string | undefined
{
	const dirs = [
		...(process.env.PATH ?? "").split(":"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		path.join(os.homedir(), "Library", "Android", "sdk", "platform-tools"),
	];
	return dirs.map((dir) => path.join(dir, "adb")).find((file) => isExecutable(file));
}

function isExecutable(file: string): boolean
{
	try
	{
		fs.accessSync(file, fs.constants.X_OK);
		return true;
	}

	catch
	{
		return false;
	}
}

// The Quest among adb's devices (another Android device may be plugged in too): its serial once USB debugging is
// allowed, or whether one is waiting for that. An unknown model counts, as long as it's the only device.
async function findQuest(adb: string): Promise<{ serial?: string; unauthorized: boolean }>
{
	const { stdout } = await run(adb, ["devices", "-l"], { timeout: 3000 });
	const devices = stdout.split("\n").slice(1).map((line) => line.trim().split(/\s+/)).filter((fields) => fields.length >= 2);
	const isQuest = (fields: string[]) => fields.some((field) => /^(model:Quest|product:(eureka|hollywood|seacliff|panther))/i.test(field));
	const quests = devices.filter(isQuest);
	const candidates = quests.length > 0 ? quests : devices.length === 1 ? devices : [];
	return {
		serial: candidates.find((fields) => fields[1] === "device")?.[0],
		// adb doesn't list the model of a device waiting for USB debugging to be allowed.
		unauthorized: devices.some((fields) => fields[1] === "unauthorized") && !candidates.some((fields) => fields[1] === "device"),
	};
}

// Whether a Quest is plugged in over USB (with USB debugging allowed or waiting to be), as adb sees it, and whether
// it's on someone's head (its proximity sensor; undefined when adb can't ask).
export async function usbHeadset(): Promise<{ present: boolean; worn?: boolean }>
{
	const adb = findAdb();
	if (!adb)
	{
		return { present: false };
	}

	try
	{
		const quest = await findQuest(adb);
		if (!quest.serial)
		{
			return { present: quest.unauthorized };
		}

		// The headset's power manager: HEADSET_MOUNTED while worn (else HEADSET_UNMOUNTED, then STANDBY once asleep).
		const { stdout: power } = await run(adb, ["-s", quest.serial, "shell", "dumpsys vrpowermanager | grep -m1 '^State:'"], { timeout: 3000 });
		const state = /^State:\s*(\S+)/m.exec(power)?.[1];
		return { present: true, worn: state ? state === "HEADSET_MOUNTED" : undefined };
	}

	catch
	{
		return { present: false };
	}
}

export async function prepareHeadset(): Promise<void>
{
	if (!await serverRunning())
	{
		log("starting WiVRn...");
		try
		{
			await run("/usr/bin/open", ["-g", "-a", "WiVRn"]);
		}

		catch (error)
		{
			log(`couldn't open WiVRn.app: ${String(error)}`);
		}

		for (let i = 0; i < 30 && !await serverRunning(); i++)
		{
			await new Promise((resolve) => setTimeout(resolve, 500));
		}

		// Give the server a moment to publish its socket.
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}

	log(`WiVRn server ${await serverRunning() ? "running" : "NOT running (open WiVRn.app)"}`);

	const adb = findAdb();
	if (!adb)
	{
		log("adb not found (brew install android-platform-tools); skipping the USB connection");
		return;
	}

	let serial: string | undefined;
	try
	{
		serial = (await findQuest(adb)).serial;
	}

	catch
	{
		// adb failed: as if there's no Quest
	}

	if (!serial)
	{
		log("Quest not connected over USB (plug it in and allow USB debugging); WiVRn can still connect over Wi-Fi");
		return;
	}

	try
	{
		await run(adb, ["-s", serial, "reverse", "tcp:9757", "tcp:9757"], { timeout: 5000 });
		log("adb reverse tcp:9757 (WiVRn) ok");
		await run(adb, ["-s", serial, "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "wivrn+tcp://localhost", "org.meumeu.wivrn.github"], { timeout: 5000 });
		log("WiVRn client started on the headset");
	}

	catch (error)
	{
		log(`USB setup failed: ${String(error)}`);
	}
}

// When the page enters VR: WiVRn's server may have exited since startup (it exits when the headset reconnects with no
// app in VR, and its dashboard sometimes crashes then), so start it again. The OpenXR thread keeps retrying meanwhile.
export async function ensureServer(): Promise<void>
{
	if (!await serverRunning())
	{
		log("WiVRn server not running; starting it again");
		await prepareHeadset();
	}
}

// Electron main. Opens the browser window, runs the addon's OpenXR thread until quit (a headset session only while
// the page is in VR), and once it reports the eye size (or says the headset isn't connected yet), renders the page
// (--url=..., else the last URL, else test-pages/stereo-colors.html) in a hidden offscreen window shown in the browser
// window's page area. --no-xr skips OpenXR (browser only, for working without the headset).
import { app, Menu, MenuItemConstructorOptions, nativeTheme, powerSaveBlocker, screen, WebContents } from "electron";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BrowseSize, ContentWindow, createContentWindow, SessionInfo, SurfaceInfo } from "./content";
import { ensureServer, prepareHeadset, usbHeadsetPresent } from "./headset";
import { closeStatus, headsetConnected } from "./wivrn-status";
import { log, logFilePath } from "./log";
import { createShellWindow, Shell, toolbarColor } from "./shell";
import type { GlassRect, HeadsetLink, PageArea, ShellState, SwipeEvent } from "./shell-protocol";
import { installTestHook, TestEvent } from "./test-hook";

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
	type: "log" | "state" | "session" | "headset" | "refresh" | "frame" | "pose" | "ended" | "exited";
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
	refreshHz: number;
	paintsPerSec: number;
	staleFrames: number;
	heldBack: number;
	untagged: number;
	tooOld: number;
	frameAgeMean: number;
	surfaceAgeMs: number;
	pageEyeWidth: number;
	pageEyeHeight: number;
	leftController: boolean;
	rightController: boolean;
}

interface Addon
{
	hello(): HelloInfo;
	start(onEvent: (event: XrEvent) => void): boolean;
	stop(): void;
	getStats(): XrStats;
	setPipelineLatency(frames: number): void;
	setMaxFramesInFlight(frames: number): void;
	setPaintWait(ms: number): void;
	setFramePacing(pacing: number): void;
	setSwapchainScale(scale: number): void;
	setRefreshRate(hz: number): void;
	setDebugFakeViews(enabled: boolean): void;
	inspectSurface(handle: Buffer): SurfaceInfo;
	submitSurface(handle: Buffer, frameCount: number, view: number): number;
	onSurfaceCopied(callback: (id: number) => void): void;
	verifySurfaceCopy(handle: Buffer): string;
	probeSurface(handle: Buffer, points: [number, number][]): [number, number, number][];
	applyHaptic(hand: number, amplitude: number, durationMs: number): void;
	setPageXrActive(active: boolean): void;
	pageViewAttach(handle: Buffer): void;
	pageViewSetFrame(x: number, y: number, width: number, height: number): void;
	pageViewSetHidden(hidden: boolean): void;
	pageViewScale(): number;
	pageViewPlacement(): string;
	setGlass(rects: GlassRect[]): boolean;
	captureWindow(path: string): string;
	probeHeadset(): void;
	setBackdrop(red: number, green: number, blue: number): void;
	swipeStart(onEvent: (event: SwipeEvent) => void): void;
	setSwipeEdges(back: boolean, forward: boolean): void;
	testSendEvent(event: TestEvent): string;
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

	// host:port/... (as typed in the shell) is a web address, not a URL scheme: http for local servers, else https.
	if (/^(localhost|[\d.]+)(:\d+)?(\/|$)/i.test(arg))
	{
		return `http://${arg}`;
	}

	if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/i.test(arg))
	{
		return `https://${arg}`;
	}

	if (/^[a-z][a-z0-9+.-]*:/i.test(arg))
	{
		return arg;
	}

	const [file, query] = arg.split("?", 2);
	return pathToFileURL(path.resolve(file)).href + (query ? `?${query}` : "");
}

// Last URL and recent URLs, kept between runs.
interface SavedState
{
	lastUrl?: string;
	recentUrls?: string[];
	// The headset's per-eye size, for opening the page before it connects.
	eyeSize?: { width: number; height: number };
}

const statePath = path.join(app.getPath("userData"), "tidepool-state.json");

function loadState(): SavedState
{
	try
	{
		return JSON.parse(fs.readFileSync(statePath, "utf8")) as SavedState;
	}

	catch
	{
		return {};
	}
}

const saved = loadState();

function rememberUrl(url: string): void
{
	saved.lastUrl = url;
	saved.recentUrls = [url, ...(saved.recentUrls ?? []).filter((u) => u !== url)].slice(0, 50);
	saveState();
}

function saveState(): void
{
	try
	{
		fs.mkdirSync(path.dirname(statePath), { recursive: true });
		fs.writeFileSync(statePath, JSON.stringify(saved, null, "\t"));
	}

	catch (error)
	{
		log(`saving ${statePath} failed: ${String(error)}`);
	}
}

const latencyArg = process.argv.find((arg) => arg.startsWith("--pipeline-latency="))?.slice("--pipeline-latency=".length);
// 0 by default: felt best in the headset (Checkpoint 3.3), though frames are shown frame-age OpenXR frames after
// their views were sent, so that would match the display time exactly. auto (-1 to the addon) follows the measured
// frame age. Submitting the rendered pose makes any of these stable.
const pipelineLatency = latencyArg === "auto" ? -1 : Number(latencyArg ?? 0) || 0;

// Poses sent to the page but not yet painted before new ones are held back; 0 = unlimited. Paints are counted as
// they arrive, so 2 covers the normal pipeline (one frame rendering, one queued).
const inFlightArg = process.argv.find((arg) => arg.startsWith("--max-frames-in-flight="));
const maxFramesInFlight = inFlightArg ? Number(inFlightArg.slice("--max-frames-in-flight=".length)) : 2;

// Frame pacing (see renderFrame in xr_session.mm): each headset frame shows the page frame rendered 1 or 2 frames
// earlier. auto picks 1 while paints reliably arrive in time, else 2; newest is the old behavior (whatever painted
// last, so a frame repeats now and then).
const pacingArg = process.argv.find((arg) => arg.startsWith("--frame-pacing="))?.slice("--frame-pacing=".length) ?? "auto";
const framePacing = ({ auto: 0, "1": 1, "2": 2, newest: -1 } as Record<string, number>)[pacingArg] ?? 0;
// At one frame back, the longest wait (ms) for a late paint; capped at 0.4 display periods.
const paintWaitArg = process.argv.find((arg) => arg.startsWith("--paint-wait-ms="));
const paintWaitMs = paintWaitArg ? Math.max(0, Number(paintWaitArg.slice("--paint-wait-ms=".length)) || 0) : 3;

// Render resolution relative to the runtime's recommended size, on top of the page's own framebufferScaleFactor
// (WILSON's "VR Quality" slider). Above 1 supersamples: the swapchains are made that much larger. The product is
// clamped to 0.1..max(1, this); 2 is the runtime's maximum on Quest 3. The default 1.5 keeps a raymarched page sharp
// at WiVRn's 100% render resolution; it's lowered when the canvas would exceed Chromium's WebGL size limit.
const scaleArg = process.argv.find((arg) => arg.startsWith("--resolution-scale="));
const renderScale = Math.min(2, Math.max(0.1, scaleArg ? Number(scaleArg.slice("--resolution-scale=".length)) || 1.5 : 1.5));
// Headset refresh rate to request (the nearest one it offers); 0 leaves it to the headset.
const refreshArg = process.argv.find((arg) => arg.startsWith("--refresh-rate="));
const refreshRate = refreshArg ? Math.max(0, Number(refreshArg.slice("--refresh-rate=".length)) || 0) : 0;

const urlArg = process.argv.find((arg) => arg.startsWith("--url="))?.slice("--url=".length);
let contentUrl = urlArg ? resolveUrl(urlArg) : saved.lastUrl ?? defaultUrl;
const noXr = process.argv.includes("--no-xr");
// Off by default: the page's own Enter VR button starts VR. --auto-enter clicks it after each load.
const autoEnter = process.argv.includes("--auto-enter");

const addonPath = path.join(__dirname, "..", "native", "build", "Release", "tidepool_xr.node");

// The Khronos loader on macOS only reads /usr/local/share/openxr/1/active_runtime.json, but WiVRn registers
// itself in ~/.config/openxr/1 (the Linux path), so without this the loader finds no runtime.
const wivrnManifest = "/Applications/WiVRn.app/Contents/Resources/openxr/1/openxr_wivrn.json";

// How long to wait for the OpenXR thread to end the session before quitting anyway.
const stopTimeoutMs = 5000;

let addon: Addon;
let contentWindow: ContentWindow | undefined;
let shell: Shell | undefined;
let frameMessages = 0;
let xrRunning = false;
let quitting = false;
let pageInXr = false;
let headsetState = noXr ? "off" : "starting";
// Whether the headset is connected to WiVRn, as the OpenXR thread last saw it (it only looks while it isn't).
let headsetLink: "starting" | "connected" | "unavailable" = "starting";
// From WiVRn's server (see wivrn-status.ts): whether the headset is connected, undefined without an answer.
let wivrnHeadset: boolean | undefined;
let usbHeadset = false;
let startingUp = !noXr;
// The test hook's stand-in for what WiVRn and adb say (see test-hook.ts).
let fakeHeadset: "ready" | "present" | "absent" | null = null;
let connecting = false;
let glass = false;
let pageArea: PageArea | undefined;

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
	log(`user temp dir ${info.userTempDir}, WiVRn socket ${info.wivrnSocket ? "found" : "not found yet (WiVRn is started next)"}`);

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
		if (saved.eyeSize?.width !== session.eyeWidth || saved.eyeSize?.height !== session.eyeHeight)
		{
			saved.eyeSize = { width: session.eyeWidth, height: session.eyeHeight };
			saveState();
		}

		openContent(session);
	}

	// Whether the headset is connected to WiVRn. Without it at startup, the page opens at the last eye size seen.
	else if (event.type === "headset")
	{
		headsetLink = event.message === "connected" ? "connected" : "unavailable";
		log(`[xr] headset ${headsetLink === "connected" ? "connected" : "not connected to WiVRn"}`);
		if (headsetLink === "unavailable")
		{
			if (!contentWindow)
			{
				const eye = saved.eyeSize ?? { width: 2064, height: 2162 };
				log(`opening the page at the last eye size seen, ${eye.width}x${eye.height}`);
				openContent({ eyeWidth: eye.width, eyeHeight: eye.height, refreshHz: refreshRate || 90 });
			}

			if (pageInXr)
			{
				connectHeadset(false);
			}
		}

		sendState();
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

	else if (event.type === "state")
	{
		headsetState = event.message.replace(/^XR_SESSION_STATE_/, "");
		sendState();
	}

	// The headset session ended on the headset's side (or couldn't start): take the page out of VR to match.
	else if (event.type === "ended")
	{
		log(`[xr] headset session ended (${event.message})${pageInXr ? "; asking the page to exit VR" : ""}`);
		if (pageInXr)
		{
			contentWindow?.exitVr();
		}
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
			log("OpenXR instance lost, quitting");
		}

		app.exit(event.message && !quitting ? 1 : 0);
	}
}

function openContent(session: SessionInfo): void
{
	if (contentWindow)
	{
		return;
	}

	rememberUrl(contentUrl);
	contentWindow = createContentWindow({
		url: contentUrl,
		session,
		sink: addon,
		autoEnter,
		renderScale: Math.min(renderScale, Math.max(1, session.maxRenderScale ?? renderScale)),
		browse: browseSize(),
		onXrState(active)
		{
			pageInXr = active;
			addon.setPageXrActive(active);
			if (active && !noXr)
			{
				if (!headsetReady())
				{
					connectHeadset(false);
				}

				else
				{
					ensureServer().catch((error: unknown) => log(`checking WiVRn failed: ${String(error)}`));
				}
			}

			sendState();
		},
		onNavigationState: sendState,
		onLoadFailed(url)
		{
			// Not suggested again.
			saved.recentUrls = (saved.recentUrls ?? []).filter((u) => u !== url);
			saveState();
			sendState();
		},
		onCursor(cursor)
		{
			shell?.sendCursor(cursor);
		},
		onPinned: updateSwipeEdges,
		allowVr()
		{
			if (noXr || headsetReady())
			{
				return true;
			}

			const link = currentLink();
			log(`the page asked to enter VR, but the headset is ${link === "absent" ? "not plugged in" : "not connected to WiVRn"}`);
			shell?.showPopover(link === "absent" ? "Attach a headset first." : "Connect the headset first.");
			return false;
		},
	});
	addon.pageViewSetHidden(false);
	sendState();
}

// The page area in device pixels (a 1280x800-point guess until the browser window reports it).
function browseSize(): BrowseSize
{
	const scale = pageArea?.scale ?? screen.getPrimaryDisplay().scaleFactor;
	return {
		width: Math.max(1, Math.round((pageArea?.width ?? 1280) * scale)),
		height: Math.max(1, Math.round((pageArea?.height ?? 800) * scale)),
		scale,
	};
}

// Whether VR can start: the headset is connected to WiVRn (by WiVRn's own account when it answers).
function headsetReady(): boolean
{
	if (fakeHeadset)
	{
		return fakeHeadset === "ready";
	}

	return wivrnHeadset ?? headsetLink === "connected";
}

function currentLink(): HeadsetLink
{
	if (noXr)
	{
		return "off";
	}

	if (connecting)
	{
		return "connecting";
	}

	if (fakeHeadset)
	{
		return fakeHeadset;
	}

	if (headsetReady())
	{
		return "ready";
	}

	if (startingUp)
	{
		return "starting";
	}

	return usbHeadset ? "present" : "absent";
}

// Follows WiVRn's server (each second) and, while the headset isn't connected, whether it's plugged in (every 2 s).
async function watchHeadset(): Promise<void>
{
	for (let tick = 0; !quitting; tick++)
	{
		const before = currentLink();
		const wasConnected = wivrnHeadset;
		wivrnHeadset = await headsetConnected();
		if (wivrnHeadset !== wasConnected)
		{
			log(`WiVRn: headset ${wivrnHeadset === undefined ? "unknown (no answer from WiVRn)" : wivrnHeadset ? "connected" : "not connected"}`);
			// The OpenXR thread takes the session's eye size from the headset as soon as it's there.
			if (wivrnHeadset)
			{
				addon.probeHeadset();
			}
		}

		if (!wivrnHeadset && tick % 2 === 0)
		{
			usbHeadset = await usbHeadsetPresent();
		}

		if (currentLink() !== before)
		{
			sendState();
		}

		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
}

// Starts WiVRn's server if it isn't running and, over USB, the headset's WiVRn client, then waits for the headset to
// connect. From the toolbar's Connect Headset button, says what to do if it doesn't (the headset's client only starts
// while it's worn).
function connectHeadset(fromButton: boolean): void
{
	if (noXr || connecting)
	{
		return;
	}

	connecting = true;
	sendState();
	prepareHeadset()
		.then(async () =>
		{
			addon.probeHeadset();
			for (let i = 0; i < 16 && !quitting; i++)
			{
				wivrnHeadset = await headsetConnected();
				if (headsetReady())
				{
					return;
				}

				await new Promise((resolve) => setTimeout(resolve, 500));
			}

			log("the headset didn't connect to WiVRn within 8 s");
			if (fromButton)
			{
				shell?.showPopover("Put the headset on first.");
			}
		})
		.catch((error: unknown) => log(`connecting the headset failed: ${String(error)}`))
		.finally(() =>
		{
			connecting = false;
			sendState();
		});
}

// --- browser window ---

function shellState(): ShellState
{
	return {
		url: contentWindow?.url() ?? contentUrl,
		title: contentWindow?.title() ?? "",
		loading: contentWindow?.loading() ?? false,
		canGoBack: contentWindow?.canGoBack() ?? false,
		canGoForward: contentWindow?.canGoForward() ?? false,
		pageInXr,
		waiting: !contentWindow,
		headset: headsetState,
		link: currentLink(),
		glass,
		recentUrls: saved.recentUrls ?? [],
		favicon: contentWindow?.favicon() ?? "",
	};
}

function sendState(): void
{
	shell?.sendState(shellState());
	updateSwipeEdges();
}

// Two-finger swipes go back or forward while the page is shown in the window and scrolled to that edge.
function updateSwipeEdges(): void
{
	const page = pageInXr ? undefined : contentWindow;
	const pinned = page?.pinned();
	addon.setSwipeEdges(Boolean(pinned?.left && page?.canGoBack()), Boolean(pinned?.right && page?.canGoForward()));
}

function navigate(input: string): void
{
	const url = resolveUrl(input);
	contentUrl = url;
	rememberUrl(url);
	if (contentWindow)
	{
		contentWindow.navigate(url);
	}

	else
	{
		log(`will load ${url} once the headset session starts`);
	}

	sendState();
}

function openShell(): void
{
	shell = createShellWindow({
		ready()
		{
			log("browser window ready");
			sendState();
		},
		navigate,
		reload()
		{
			contentWindow?.reload();
		},
		back()
		{
			contentWindow?.back();
		},
		forward()
		{
			contentWindow?.forward();
		},
		historyKey(back)
		{
			contentWindow?.historyKey(back);
		},
		exitVr()
		{
			contentWindow?.exitVr();
		},
		connectHeadset: () => connectHeadset(true),
		glass(rects)
		{
			addon.setGlass(rects);
		},
		pageArea(area)
		{
			pageArea = area;
			addon.pageViewSetFrame(area.x, area.y, area.width, area.height);
			contentWindow?.setBrowseSize(browseSize());
		},
		input(event)
		{
			contentWindow?.sendInput(event);
		},
		closed()
		{
			shell = undefined;
			requestQuit("browser window closed");
		},
	});

	addon.pageViewAttach(shell.window.getNativeWindowHandle());
	addon.pageViewSetHidden(true);
	addon.setBackdrop(...toolbarColor());
	nativeTheme.on("updated", () => addon.setBackdrop(...toolbarColor()));
	glass = addon.setGlass([]);
	log(`page view attached ${addon.pageViewPlacement()}, backing scale ${addon.pageViewScale()}, liquid glass ${glass ? "on" : "unavailable"}`);
	if (process.env.TIDEPOOL_CAPTURE)
	{
		// Debug: PNGs of the window every 2 s, as on screen (without the toolbar's web content, which is drawn
		// out of process) and of the toolbar's web content.
		setInterval(() =>
		{
			const file = process.env.TIDEPOOL_CAPTURE!;
			const error = addon.captureWindow(file);
			if (error)
			{
				log(`window capture: ${error}`);
			}

			shell?.window.webContents.capturePage().then((image) => fs.writeFileSync(file.replace(".png", "-web.png"), image.toPNG()));
		}, 2000);
	}

	addon.swipeStart((event) =>
	{
		if (event.type === "begin" || event.type === "cancel")
		{
			log(`swipe ${event.back ? "back" : "forward"} ${event.type === "begin" ? "started" : `cancelled at ${event.progress.toFixed(2)}`}`);
		}

		else if (event.type === "commit")
		{
			log(`swipe ${event.back ? "back" : "forward"} at ${event.progress.toFixed(2)}`);
			if (event.back)
			{
				contentWindow?.back();
			}

			else
			{
				contentWindow?.forward();
			}
		}

		shell?.sendSwipe(event);
	});

	Menu.setApplicationMenu(buildMenu());

	if (process.env.TIDEPOOL_TEST)
	{
		installTestHook({
			testSendEvent: (event) => addon.testSendEvent(event),
			captureWindow: (file) => addon.captureWindow(file),
			scale: () => addon.pageViewScale(),
			shellWindow: () => shell?.window,
			pageWindow: () => contentWindow?.window,
			pageArea: () => pageArea,
			state: shellState,
			navigate,
			fakeHeadset(link)
			{
				fakeHeadset = link;
				sendState();
			},
		});
	}
}

// Edit commands go to the page while its area has focus, else to the toolbar.
function editTarget(): WebContents | undefined
{
	if (shell?.pageFocused() && contentWindow)
	{
		return contentWindow.window.webContents;
	}

	return shell?.window.webContents;
}

function buildMenu(): Menu
{
	const edit = (label: string, accelerator: string, run: (w: WebContents) => void): MenuItemConstructorOptions => ({
		label,
		accelerator,
		click: () =>
		{
			const target = editTarget();
			if (target)
			{
				run(target);
			}
		},
	});

	const template: MenuItemConstructorOptions[] = [
		{ role: "appMenu" },
		{
			label: "File",
			submenu: [
				{ label: "Open Location…", accelerator: "CmdOrCtrl+L", click: () => shell?.focusUrl() },
				{ type: "separator" },
				{ role: "close" },
			],
		},
		{
			label: "Edit",
			submenu: [
				edit("Undo", "CmdOrCtrl+Z", (w) => w.undo()),
				edit("Redo", "Shift+CmdOrCtrl+Z", (w) => w.redo()),
				{ type: "separator" },
				edit("Cut", "CmdOrCtrl+X", (w) => w.cut()),
				edit("Copy", "CmdOrCtrl+C", (w) => w.copy()),
				edit("Paste", "CmdOrCtrl+V", (w) => w.paste()),
				edit("Select All", "CmdOrCtrl+A", (w) => w.selectAll()),
			],
		},
		{
			label: "View",
			submenu: [
				{ label: "Reload", accelerator: "CmdOrCtrl+R", click: () => contentWindow?.reload() },
				{ label: "Back", accelerator: "CmdOrCtrl+[", click: () => contentWindow?.back() },
				{ label: "Forward", accelerator: "CmdOrCtrl+]", click: () => contentWindow?.forward() },
				{ type: "separator" },
				{ label: "Exit VR", accelerator: "CmdOrCtrl+E", click: () => contentWindow?.exitVr() },
				{ type: "separator" },
				{ label: "Page Developer Tools", accelerator: "Alt+CmdOrCtrl+I", click: () => contentWindow?.window.webContents.openDevTools({ mode: "detach" }) },
				{ label: "Toolbar Developer Tools", click: () => shell?.window.webContents.openDevTools({ mode: "detach" }) },
			],
		},
		{ role: "windowMenu" },
	];
	return Menu.buildFromTemplate(template);
}

function requestQuit(reason: string): void
{
	if (quitting)
	{
		return;
	}

	quitting = true;
	closeStatus();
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

app.whenReady().then(async () =>
{
	try
	{
		if (!checkEnvironment() && !noXr)
		{
			log("no usable OpenXR runtime, quitting");
			app.exit(1);
			return;
		}

		openShell();
		// App Nap slows the app's timers once its windows are in the background (e.g. while in VR), which drops the
		// hidden page to about 60 fps after ~15 s.
		const napBlocker = powerSaveBlocker.start("prevent-app-suspension");
		log(`App Nap blocked: ${powerSaveBlocker.isStarted(napBlocker)}`);

		log(`auto Enter VR ${autoEnter ? "on" : "off (--auto-enter turns it on)"}`);
		addon.setPipelineLatency(pipelineLatency);
		addon.setMaxFramesInFlight(maxFramesInFlight);
		addon.setPaintWait(paintWaitMs);
		addon.setFramePacing(framePacing);
		addon.setSwapchainScale(renderScale);
		addon.setRefreshRate(refreshRate);
		if (process.argv.includes("--debug-fake-views"))
		{
			addon.setDebugFakeViews(true);
			log("DEBUG: --debug-fake-views: synthetic page views while the headset's are invalid");
		}

		log(`pipeline latency ${pipelineLatency < 0 ? "auto (mean frame age)" : pipelineLatency} display periods (page views are predicted this far past each frame's display time; --pipeline-latency=N)`);
		log(`resolution scale ${renderScale} (times the page's framebufferScaleFactor; --resolution-scale=N)`);
		log(`frame pacing ${["newest", "auto", "1 frame back", "2 frames back"][framePacing + 1]} (--frame-pacing=auto|1|2|newest), paint wait up to ${paintWaitMs} ms at 1 frame back (--paint-wait-ms=N)`);
		log(`max frames in flight ${maxFramesInFlight === 0 ? "unlimited" : maxFramesInFlight} (new poses wait while the page is this many frames behind; --max-frames-in-flight=N)`);
		if (noXr)
		{
			// No headset: a Quest 3-sized session (WiVRn's 90 Hz recommendation) so the page and browser still work.
			log("--no-xr: not starting OpenXR; using a 2476x2594, 90 Hz stand-in session");
			openContent({ eyeWidth: 2476, eyeHeight: 2594, refreshHz: 90 });
			return;
		}

		// The window is up meanwhile, saying WiVRn is starting.
		await prepareHeadset();
		startingUp = false;
		watchHeadset().catch((error: unknown) => log(`watching the headset failed: ${String(error)}`));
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

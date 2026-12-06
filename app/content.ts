// The hidden offscreen window that renders the page on the Mac's GPU. Each paint's IOSurface goes to the addon,
// which copies its halves into the eyes.
import { BrowserWindow, ipcMain, MessageChannelMain, MessagePortMain, OffscreenSharedTexture } from "electron";
import path from "node:path";
import { log } from "./log";
import { Channels, DialogMessage, DialogReply, HapticMessage, PinnedMessage, PortMessage, PROTOCOL_VERSION, ResizeMessage, SessionInfo, SessionInfoReply, XrStateMessage } from "./protocol";
import type { ShellInputEvent } from "./shell-protocol";

export type { SessionInfo } from "./protocol";

export interface SurfaceInfo
{
	id: number;
	width: number;
	height: number;
	bytesPerRow: number;
	planes: number;
	pixelFormat: string;
	inUse: boolean;
}

export interface SurfaceSink
{
	inspectSurface(handle: Buffer): SurfaceInfo;
	// Copies a paint for the headset and, with view 1 (the page) or 2 (the left eye of a VR paint), for the browser
	// window. Returns an id: keep the texture until onSurfaceCopied's callback gets it (0: release it now).
	submitSurface(handle: Buffer, frameCount: number, view: number): number;
	onSurfaceCopied(callback: (id: number) => void): void;
	verifySurfaceCopy(handle: Buffer): string;
	probeSurface(handle: Buffer, points: [number, number][]): [number, number, number][];
	applyHaptic(hand: number, amplitude: number, durationMs: number): void;
}

// Outside VR the hidden window matches the browser window's page area in device pixels, with the page zoomed by the
// display's scale factor so it lays out at the same CSS size and renders sharp on Retina. While in VR the window
// takes the page's render size (2 x eye width by eye height; see applyRenderSize in xr-page.ts).
export interface BrowseSize
{
	width: number;  // device pixels
	height: number;
	scale: number;  // device pixels per point, also the page's zoom factor
}

// <select> popups are separate widgets in offscreen rendering, painted apart from the page with no position given.
// The customizable select draws its picker inside the page instead.
const selectCss = "select, select::picker(select) { appearance: base-select !important; }";

// Electron's cursor types to CSS cursors, where they differ.
const cursorNames: Record<string, string> = {
	pointer: "default",
	hand: "pointer",
	nodrop: "no-drop",
	custom: "default",
	"m-panning": "all-scroll",
	"e-panning": "e-resize",
	"n-panning": "n-resize",
	"ne-panning": "ne-resize",
	"nw-panning": "nw-resize",
	"s-panning": "s-resize",
	"se-panning": "se-resize",
	"sw-panning": "sw-resize",
	"w-panning": "w-resize",
};

interface PaintWindow
{
	start: number;
	inputs: number;
	inputTypes: Record<string, number>;
	submitMs: number;
	heldMax: number;
	gapMax: number;
	lastPaint: number;
	paints: number;
	frameGaps: number;
	lastFrameCount: number;
	dirtyFull: number;
}

// Clicks the page's own "Enter VR" control. Run with userGesture = true so requestSession has user activation.
// Real buttons first; then any visible element whose whole text is "Enter VR" (e.g. a styled div), clicked so the
// event bubbles to whatever ancestor holds the handler.
const enterVrScript = `(() =>
{
	const label = (e) => (e.textContent || e.value || "").trim();
	const visible = (e) => e.offsetParent !== null || getComputedStyle(e).position === "fixed";
	const buttons = [...document.querySelectorAll("button, a, input[type=button], [role=button], #VRButton")];
	let element = buttons.find((e) => !e.disabled && visible(e) && /enter\\s*vr/i.test(label(e)))
		?? document.getElementById("VRButton");
	if (!element)
	{
		element = [...document.querySelectorAll("body *")]
			.find((e) => e.children.length === 0 && visible(e) && /^\\W*enter\\s*vr\\W*$/i.test(label(e)));
	}

	if (!element)
	{
		return null;
	}

	element.click();
	return element.tagName.toLowerCase() + (element.id ? "#" + element.id : "")
		+ (typeof element.className === "string" && element.className ? "." + element.className.trim().split(/\\s+/).join(".") : "")
		+ " " + JSON.stringify(label(element).slice(0, 40));
})()`;

// When no Enter VR control is found: elements that look XR-related, to see what the page uses instead.
const xrCandidatesScript = `(() =>
{
	const describe = (e) =>
	{
		const text = (e.textContent || e.value || "").trim().replace(/\\s+/g, " ").slice(0, 40);
		return e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + (e.className && typeof e.className === "string" ? "." + e.className.trim().split(/\\s+/).join(".") : "")
			+ (text ? " " + JSON.stringify(text) : "") + (e.getAttribute("aria-label") ? " aria-label=" + JSON.stringify(e.getAttribute("aria-label")) : "")
			+ (e.offsetParent === null ? " (hidden)" : "");
	};
	const pattern = /\\b(vr|xr|immersive)\\b|webxr/i;
	return [...document.querySelectorAll("body *")]
		.filter((e) => e.children.length === 0 || e.matches("button, a, input, [role=button]"))
		.filter((e) => pattern.test([e.textContent, e.id, typeof e.className === "string" ? e.className : "", e.getAttribute("aria-label"), e.getAttribute("title"), e.value].join(" ")))
		.slice(0, 12)
		.map(describe);
})()`;

const autoEnterAttempts = 15;

const seenChannels = new Set<string>();

function logFirstMessage(channel: string): void
{
	if (!seenChannels.has(channel))
	{
		seenChannels.add(channel);
		log(`IPC: first ${channel} message`);
	}
}

export type PageEdges = Omit<PinnedMessage, "version">;

export interface ContentOptions
{
	url: string;
	session: SessionInfo;
	sink: SurfaceSink;
	autoEnter: boolean;
	renderScale: number;
	browse: BrowseSize;
	// The page's WebXR session started (true) or ended (false), including by navigating away.
	onXrState(active: boolean): void;
	// URL, title, loading state or history changed.
	onNavigationState(): void;
	// The page at this URL couldn't be loaded (not counting loads cut short by another).
	onLoadFailed(url: string): void;
	onCursor(cursor: string): void;
	// The page reported its scroll edges (see pinned()): each frame it scrolls.
	onPinned(): void;
	// Gets the headset ready as the page requests an immersive session; resolves whether the page may start it.
	prepareVr(): Promise<boolean>;
	// Shows the page's alert(), confirm() or prompt() for the page at this URL (the page waits for the reply).
	showDialog(message: DialogMessage, url: string): Promise<DialogReply>;
}

export interface ContentWindow
{
	window: BrowserWindow;
	// Forwards one FrameMessage JSON string to the page (dropped until the page has its port).
	sendFrame(json: string): void;
	// The headset's refresh rate changed: repaint at the new rate.
	setRefreshRate(hz: number): void;
	navigate(url: string): void;
	reload(): void;
	back(): void;
	forward(): void;
	// ⌘← / ⌘→: to the start or end of the line in a text field, else back or forward (as in Safari).
	historyKey(back: boolean): void;
	// The page's icon URL, or "".
	favicon(): string;
	// The page's theme-color ("#rrggbb"), or "".
	themeColor(): string;
	// The browser window's page area changed size or moved to a display with another scale factor.
	setBrowseSize(size: BrowseSize): void;
	// Clicks the page's Enter VR control (a few attempts while the page finishes loading).
	enterVr(): void;
	exitVr(): void;
	setAutoEnter(enabled: boolean): void;
	sendInput(event: ShellInputEvent): void;
	url(): string;
	title(): string;
	loading(): boolean;
	canGoBack(): boolean;
	canGoForward(): boolean;
	// Which edges the page, where the mouse is, is scrolled to, whether it scrolls sideways, and its background.
	pinned(): PageEdges;
	// Scrolls the document (for the scroll bars Microlens draws), CSS pixels.
	scrollTo(x: number, y: number, smooth: boolean): void;
}

export function createContentWindow(options: ContentOptions): ContentWindow
{
	const { url, session, sink, renderScale, onXrState, onNavigationState, onLoadFailed, onCursor, onPinned, prepareVr, showDialog } = options;
	let { autoEnter, browse } = options;
	const width = browse.width;
	const height = browse.height;
	let frameRate = Math.round(session.refreshHz);

	const win = new BrowserWindow({
		show: false,
		width,
		height,
		useContentSize: true,
		enableLargerThanScreen: true,
		webPreferences: {
			offscreen: {
				useSharedTexture: true,
				deviceScaleFactor: 1,
			},
			backgroundThrottling: false,
			contextIsolation: true,
			preload: path.join(__dirname, "preload-xr.js"),
			zoomFactor: browse.scale,
		},
	});

	let xrStarted = false;
	let framePort: MessagePortMain | null = null;

	ipcMain.on(Channels.wantPort, (event) =>
	{
		logFirstMessage(Channels.wantPort);
		framePort?.close();
		const { port1, port2 } = new MessageChannelMain();
		framePort = port1;
		const message: PortMessage = { version: PROTOCOL_VERSION };
		event.sender.postMessage(Channels.port, message, [port2]);
		log("frame port sent to the page");
	});
	let probeAt = 0; // time to probe the eye centers once after the session starts

	ipcMain.on(Channels.sessionInfo, (event) =>
	{
		logFirstMessage(Channels.sessionInfo);
		const reply: SessionInfoReply = { version: PROTOCOL_VERSION, session, renderScale };
		event.returnValue = reply;
	});

	ipcMain.removeHandler(Channels.prepareVr);
	ipcMain.handle(Channels.prepareVr, () => prepareVr());

	// The page waits on the sync message until returnValue is set, which can be later, so main isn't blocked meanwhile.
	ipcMain.on(Channels.dialog, (event, message: DialogMessage) =>
	{
		showDialog(message, win.webContents.getURL())
			.then((reply) =>
			{
				event.returnValue = reply;
			})
			.catch((error: unknown) =>
			{
				log(`showing the page's ${message.kind}() failed: ${String(error)}`);
				event.returnValue = null;
			});
	});

	ipcMain.on(Channels.xrState, (_event, message: XrStateMessage) =>
	{
		logFirstMessage(Channels.xrState);
		xrStarted = message.state === "started";
		awaitingBrowsePaint = !xrStarted;
		probeAt = xrStarted ? Date.now() + 1500 : 0;
		log(`page WebXR session ${message.state} (${message.detail})`);
		stuckResets = 0;
		// In case input before Enter VR left the page at 60 fps (see scheduleFrameRateRestore).
		scheduleFrameRateRestore();
		onXrState(xrStarted);
	});

	ipcMain.on(Channels.resize, (_event, message: ResizeMessage) =>
	{
		logFirstMessage(Channels.resize);
		resize(message.width > 0 ? message.width : browse.width, message.height > 0 ? message.height : browse.height,
			message.width > 0 ? "the page's render size" : "browsing");
	});

	let pinned: PageEdges = { left: true, right: true, top: true, bottom: true, scrollsX: false, background: "rgb(255, 255, 255)", wheelHandled: false, scroll: { x: 0, y: 0, width: 0, height: 0, viewWidth: 0, viewHeight: 0 } };
	ipcMain.on(Channels.pinned, (event, message: PinnedMessage) =>
	{
		if (event.sender === win.webContents)
		{
			const { version: _version, ...edges } = message;
			pinned = edges;
			onPinned();
		}
	});

	ipcMain.on(Channels.haptic, (_event, message: HapticMessage) =>
	{
		logFirstMessage(Channels.haptic);
		sink.applyHaptic(message.hand === "left" ? 0 : 1, message.intensity, message.durationMs);
	});

	log(`content window requested ${width}x${height} at zoom ${browse.scale} (browsing size; ${session.eyeWidth * 2}x${session.eyeHeight} in VR), got content size ${win.getContentSize().join("x")}`);

	// Paints at the requested size confirm a resize; Electron could cap very large windows.
	let expectedSize = `${width}x${height}`;
	let sizeCheckAt = 0;

	function resize(w: number, h: number, why: string): void
	{
		const [cw, ch] = win.getContentSize();
		if (cw === w && ch === h)
		{
			return;
		}

		win.setContentSize(w, h);
		expectedSize = `${w}x${h}`;
		sizeCheckAt = Date.now() + 1000;
		log(`content window resized to ${w}x${h} for ${why}, got ${win.getContentSize().join("x")}`);
	}

	win.webContents.setFrameRate(frameRate);
	log(`content frame rate set to ${frameRate}, reads back ${win.webContents.getFrameRate()}`);

	// Any input event (mouse moves and clicks as well as the wheel) leaves the offscreen page painting at 60 fps until
	// the frame rate is set again (Electron 45; getFrameRate still reads back the old value). Setting it to another
	// value and back restores it once the input stops. During the input itself it stays near 60.
	// Now and then the cap outlasts that (in VR after input right after Enter VR; not reproduced in tests), so in VR a
	// page painting 60/s with no input gets its frame rate set again too.
	let restoreTimer: NodeJS.Timeout | undefined;
	let lastResetAt = 0;
	let stuckResets = 0;

	function resetFrameRate(): void
	{
		lastResetAt = Date.now();
		win.webContents.setFrameRate(frameRate - 1);
		// A frame later, so Chromium sees the change rather than two settings at once.
		setTimeout(() => win.webContents.setFrameRate(frameRate), 20);
	}

	function scheduleFrameRateRestore(): void
	{
		clearTimeout(restoreTimer);
		restoreTimer = setTimeout(resetFrameRate, 100);
	}

	function countInput(type: string): void
	{
		stats.inputs++;
		stats.inputTypes[type] = (stats.inputTypes[type] ?? 0) + 1;
		scheduleFrameRateRestore();
	}

	let awaitingBrowsePaint = false;
	let firstPaint = true;
	let popupLogged = false;
	let verifyNextFrame = false;
	let lastSize = "";
	// Textures whose GPU copy is still running, by copy id.
	const held = new Map<number, OffscreenSharedTexture>();
	sink.onSurfaceCopied((id) =>
	{
		held.get(id)?.release();
		held.delete(id);
	});

	let stats: PaintWindow = { start: Date.now(), inputs: 0, inputTypes: {}, submitMs: 0, heldMax: 0, gapMax: 0, lastPaint: 0, paints: 0, frameGaps: 0, lastFrameCount: -1, dirtyFull: 0 };

	win.webContents.on("paint", (event, dirty) =>
	{
		const texture: OffscreenSharedTexture | undefined = event.texture;
		if (!texture)
		{
			if (firstPaint)
			{
				log("paint event WITHOUT a shared texture: offscreen.useSharedTexture is not taking effect");
				firstPaint = false;
			}

			return;
		}

		const info = texture.textureInfo;
		const size = `${info.codedSize.width}x${info.codedSize.height}`;
		let keep = false;

		try
		{
			if (firstPaint)
			{
				firstPaint = false;
				const cs = info.colorSpace;
				log(`first paint: widgetType ${info.widgetType}, pixelFormat ${info.pixelFormat}, codedSize ${size}, visibleRect ${JSON.stringify(info.visibleRect)}`);
				log(`first paint: colorSpace primaries ${cs.primaries} transfer ${cs.transfer} matrix ${cs.matrix} range ${cs.range}, metadata ${JSON.stringify(info.metadata)}`);
				log(`first paint: handle keys ${Object.keys(info.handle).join(", ")}, ioSurface Buffer ${info.handle.ioSurface?.length ?? "missing"} bytes`);
				if (info.handle.ioSurface)
				{
					const s = sink.inspectSurface(info.handle.ioSurface);
					log(`first paint: IOSurface id ${s.id}, ${s.width}x${s.height}, format '${s.pixelFormat}', ${s.bytesPerRow} bytes/row, ${s.planes} planes, in use ${s.inUse}`);
					if (url.endsWith("stereo-colors.html"))
					{
						verifyNextFrame = true;
					}
				}
			}

			if (size !== lastSize)
			{
				log(`paint codedSize ${size}, pixelFormat ${info.pixelFormat}`);
				lastSize = size;
			}

			if (sizeCheckAt && Date.now() >= sizeCheckAt && info.widgetType === "frame")
			{
				sizeCheckAt = 0;
				if (size !== expectedSize)
				{
					log(`WARNING: paints are ${size}, but the window was resized to ${expectedSize}`);
				}
			}

			const frameCount = info.metadata.frameCount;
			if (frameCount !== undefined)
			{
				if (stats.lastFrameCount >= 0 && frameCount > stats.lastFrameCount + 1)
				{
					stats.frameGaps += frameCount - stats.lastFrameCount - 1;
				}

				stats.lastFrameCount = frameCount;
			}

			if (dirty.width >= info.codedSize.width && dirty.height >= info.codedSize.height)
			{
				stats.dirtyFull++;
			}

			// Check the copy on a later frame, once the page has rendered its content (not the blank first paint).
			if (verifyNextFrame && info.handle.ioSurface && frameCount !== undefined && frameCount >= 10)
			{
				verifyNextFrame = false;
				log(`surface copy self-test: ${sink.verifySurfaceCopy(info.handle.ioSurface)}`);
			}

			// Once, shortly after a WebXR session starts: what's at the center of each eye.
			if (probeAt && Date.now() >= probeAt && info.handle.ioSurface)
			{
				probeAt = 0;
				const w = info.codedSize.width;
				const h = info.codedSize.height;
				const [left, right] = sink.probeSurface(info.handle.ioSurface, [[w / 4, h / 2], [3 * w / 4, h / 2]]);
				log(`XR output probe: left eye center rgb(${left.join(",")}), right eye center rgb(${right.join(",")})`);
			}

			// The addon copies the paint on the GPU; Chromium may draw into the surface again once the texture is released,
			// so it's kept until the copy is done.
			if (info.widgetType === "frame" && info.handle.ioSurface)
			{
				// In VR the browser window mirrors the left eye, once paints are at the VR size. Afterwards, it keeps the
				// last frame until a paint at the browsing size.
				const browseSized = info.codedSize.width === browse.width && info.codedSize.height === browse.height;
				if (awaitingBrowsePaint && browseSized)
				{
					awaitingBrowsePaint = false;
				}

				const view = xrStarted && !browseSized ? 2 : !xrStarted && !awaitingBrowsePaint ? 1 : 0;
				const t0 = performance.now();
				const copyId = sink.submitSurface(info.handle.ioSurface, frameCount ?? 0, view);
				if (copyId !== 0)
				{
					held.set(copyId, texture);
					keep = true;
					stats.heldMax = Math.max(stats.heldMax, held.size);
				}

				stats.submitMs += performance.now() - t0;
				if (stats.lastPaint)
				{
					stats.gapMax = Math.max(stats.gapMax, t0 - stats.lastPaint);
				}

				stats.lastPaint = t0;
			}

			else if (info.widgetType === "popup" && !popupLogged)
			{
				popupLogged = true;
				log(`popup paint ${size}, dirty ${JSON.stringify(dirty)} (not shown; only the page is)`);
			}

			stats.paints++;
		}

		finally
		{
			// Only a few textures can exist at once: release it unless its copy is still running.
			if (!keep)
			{
				texture.release();
			}
		}

		const elapsed = (Date.now() - stats.start) / 1000;
		if (elapsed >= 1)
		{
			const rate = stats.paints / elapsed;
			const types = Object.entries(stats.inputTypes).map(([type, n]) => `${type} ${n}`).join(", ");
			log(`paint: ${rate.toFixed(1)}/s, codedSize ${size}, ${info.pixelFormat}, frameCount gaps ${stats.frameGaps}, full-frame dirty ${stats.dirtyFull}/${stats.paints}, submit ${(stats.submitMs / Math.max(1, stats.paints)).toFixed(2)} ms, textures held ${stats.heldMax}, max gap ${stats.gapMax.toFixed(0)} ms${stats.inputs ? `, input ${(stats.inputs / elapsed).toFixed(0)}/s (${types})` : ""}`);
			// Stuck at 60 in VR with no input: set the frame rate again, every 3 s, up to 5 times per session. The cap
			// paints steadily (gaps under ~22 ms); a GPU-bound page near 60/s has uneven gaps of 30 ms and more.
			if (xrStarted && frameRate > 66 && Math.abs(rate - 60) < 2.5 && stats.gapMax < 25 && stats.inputs === 0 && Date.now() - lastResetAt > 3000 && stuckResets < 5)
			{
				stuckResets++;
				log(`page paints ${rate.toFixed(1)}/s at frame rate ${frameRate} with no input (Chromium's 60 fps input cap?); setting its frame rate again (${stuckResets} of 5)`);
				resetFrameRate();
			}

			stats = { start: Date.now(), inputs: 0, inputTypes: {}, submitMs: 0, heldMax: 0, gapMax: 0, lastPaint: stats.lastPaint, paints: 0, frameGaps: 0, lastFrameCount: stats.lastFrameCount, dirtyFull: 0 };
		}
	});

	// Up to 50 page console lines a second, each cut to 2000 characters: a page logging every frame would otherwise
	// spend the main thread on log writes.
	let consoleWindow = { start: 0, lines: 0, dropped: 0 };
	win.webContents.on("console-message", (details) =>
	{
		const now = Date.now();
		if (now - consoleWindow.start >= 1000)
		{
			if (consoleWindow.dropped)
			{
				log(`[page] ${consoleWindow.dropped} more console messages not logged`);
			}

			consoleWindow = { start: now, lines: 0, dropped: 0 };
		}

		if (++consoleWindow.lines > 50)
		{
			consoleWindow.dropped++;
			return;
		}

		const message = details.message.length > 2000 ? `${details.message.slice(0, 2000)}…` : details.message;
		log(`[page ${details.level}] ${message}`);
	});

	win.webContents.on("did-fail-load", (_event, code, description, failedUrl, isMainFrame) =>
	{
		log(`page failed to load: ${failedUrl}: ${description} (${code})`);
		// -3: aborted, as by navigating elsewhere.
		if (isMainFrame && code !== -3)
		{
			onLoadFailed(failedUrl);
		}
	});

	// A new document has no WebXR session; lay it out at the browsing size again.
	let favicon = "";

	function originOf(address: string): string
	{
		try
		{
			return new URL(address).origin;
		}

		catch
		{
			return "";
		}
	}

	// The page's icon link, or the site's /favicon.ico, when Chromium hasn't reported one.
	function findFavicon()
	{
		const script = `(() =>
		{
			const link = document.querySelector("link[rel~='icon']");
			if (link && link.href)
			{
				return link.href;
			}

			return location.protocol.startsWith("http") ? location.origin + "/favicon.ico" : "";
		})()`;
		win.webContents.executeJavaScript(script)
			.then((found: unknown) =>
			{
				if (!favicon && typeof found === "string" && found)
				{
					favicon = found;
					onNavigationState();
				}
			})
			.catch((error: unknown) => log(`looking for the favicon failed: ${String(error)}`));
	}

	let themeColor = "";
	win.webContents.on("did-change-theme-color", (_event, color) =>
	{
		themeColor = color ?? "";
		onNavigationState();
	});

	win.webContents.on("page-favicon-updated", (_event, favicons) =>
	{
		favicon = favicons[0] ?? "";
		onNavigationState();
	});

	win.webContents.on("did-start-navigation", (details) =>
	{
		if (!details.isMainFrame || details.isSameDocument)
		{
			return;
		}

		// Chromium doesn't report the icon again when it hasn't changed (a reload, say), so keep it within a site.
		if (originOf(details.url) !== originOf(win.webContents.getURL()))
		{
			favicon = "";
		}

		enterGeneration++;
		if (xrStarted)
		{
			xrStarted = false;
			awaitingBrowsePaint = true;
			log("page navigated away during its WebXR session");
			onXrState(false);
		}

		resize(browse.width, browse.height, "browsing");
	});

	win.webContents.on("dom-ready", () =>
	{
		win.webContents.insertCSS(selectCss, { cssOrigin: "user" })
			.catch((error: unknown) => log(`inserting the select style failed: ${String(error)}`));
	});

	// Back and forward go one entry, as Safari does: Chromium's goBack() skips entries a page added without a user
	// gesture (its history manipulation intervention).
	const step = (by: number) =>
	{
		const history = win.webContents.navigationHistory;
		const index = history.getActiveIndex() + by;
		if (index >= 0 && index < history.length())
		{
			history.goToIndex(index);
		}
	};

	// Zoom is kept per origin; a new origin starts at the default.
	win.webContents.on("did-navigate", () =>
	{
		win.webContents.setZoomFactor(browse.scale);
		onNavigationState();
	});
	win.webContents.on("did-navigate-in-page", () => onNavigationState());
	win.webContents.on("page-title-updated", () => onNavigationState());
	win.webContents.on("did-start-loading", () => onNavigationState());
	win.webContents.on("did-stop-loading", () => onNavigationState());

	win.webContents.on("cursor-changed", (_event, type) =>
	{
		onCursor(cursorNames[type] ?? type);
	});

	// Links that would open a new window load here instead.
	win.webContents.setWindowOpenHandler(({ url: target }) =>
	{
		log(`opening ${target} here instead of a new window`);
		win.loadURL(target).catch((error: unknown) => log(`loading ${target} failed: ${String(error)}`));
		return { action: "deny" };
	});

	win.webContents.on("did-finish-load", () =>
	{
		log(`page loaded: ${win.webContents.getURL()}`);
		if (!favicon)
		{
			findFavicon();
		}

		if (autoEnter)
		{
			tryEnterVr(1, autoEnterAttempts, enterGeneration);
		}

		win.webContents.executeJavaScript("[window.innerWidth, window.innerHeight, window.devicePixelRatio]")
			.then(([w, h, dpr]: [number, number, number]) =>
			{
				const [cw, ch] = win.getContentSize();
				const matches = Math.abs(w * dpr - cw) <= dpr && Math.abs(h * dpr - ch) <= dpr;
				log(`page viewport ${w}x${h} CSS px, devicePixelRatio ${dpr}${matches ? "" : ` (MISMATCH with the ${cw}x${ch} window)`}`);
			})
			.catch((error: unknown) => log(`page viewport query failed: ${String(error)}`));
	});

	// A crashed page leaves VR and loads again, unless it crashed within 10 s of the last reload.
	let crashReloadAt = 0;
	win.webContents.on("render-process-gone", (_event, details) =>
	{
		log(`page renderer gone: ${details.reason} (exit code ${details.exitCode})`);
		enterGeneration++;
		if (xrStarted)
		{
			xrStarted = false;
			awaitingBrowsePaint = true;
			onXrState(false);
		}

		if (details.reason !== "clean-exit" && !win.isDestroyed() && Date.now() - crashReloadAt > 10000)
		{
			crashReloadAt = Date.now();
			resize(browse.width, browse.height, "browsing");
			win.webContents.reload();
		}
	});

	// Bumped by each navigation and each manual Enter VR, so a stale retry loop stops.
	let enterGeneration = 0;

	function tryEnterVr(attempt: number, attempts: number, generation: number, delayMs = 1000): void
	{
		setTimeout(() =>
		{
			if (xrStarted || win.isDestroyed() || generation !== enterGeneration)
			{
				return;
			}

			win.webContents.executeJavaScript(enterVrScript, true)
				.then((clicked: string | null) =>
				{
					if (clicked)
					{
						log(`Enter VR (attempt ${attempt}): clicked ${clicked}`);
					}

					if (attempt < attempts)
					{
						tryEnterVr(attempt + 1, attempts, generation);
					}

					else if (!xrStarted)
					{
						log(`Enter VR: no session after ${attempts} attempts${clicked ? "" : " (no Enter VR control found)"}`);
						win.webContents.executeJavaScript(xrCandidatesScript)
							.then((candidates: string[]) => log(`XR-looking elements on the page: ${candidates.length ? candidates.join(" | ") : "none"}`))
							.catch((error: unknown) => log(`listing XR-looking elements failed: ${String(error)}`));
					}
				})
				.catch((error: unknown) => log(`auto Enter VR failed: ${String(error)}`));
		}, delayMs);
	}

	log(`loading ${url}`);
	win.loadURL(url);
	let currentUrl = url;
	return {
		window: win,
		sendFrame(json: string)
		{
			framePort?.postMessage(json);
		},
		setRefreshRate(hz: number)
		{
			// Later sessionInfo replies (page reloads) get the new rate too.
			session.refreshHz = hz;
			frameRate = Math.round(hz);
			win.webContents.setFrameRate(frameRate);
			log(`content frame rate set to ${Math.round(hz)}, reads back ${win.webContents.getFrameRate()}`);
		},
		navigate(next: string)
		{
			currentUrl = next;
			log(`loading ${next}`);
			win.loadURL(next).catch((error: unknown) => log(`loading ${next} failed: ${String(error)}`));
		},
		reload()
		{
			log(`reloading ${win.webContents.getURL()}`);
			win.webContents.reload();
		},
		back()
		{
			step(-1);
		},
		forward()
		{
			step(1);
		},
		historyKey(back: boolean)
		{
			// In a text field: to the start or end of the line, done in the page (the hidden page ignores a synthetic ⌘←).
			// Returns false elsewhere.
			const toLineEdge = `((back) => {
				const el = document.activeElement;
				if (!el) return false;
				if (el.isContentEditable) {
					getSelection().modify("move", back ? "backward" : "forward", "lineboundary");
					return true;
				}
				const text = el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !/^(button|checkbox|radio|submit|reset|range|color|file|image|hidden)$/.test(el.type));
				if (!text) return false;
				const value = el.value;
				let at = back ? 0 : value.length;
				if (el.tagName === "TEXTAREA") {
					const from = el.selectionStart;
					at = back ? value.lastIndexOf("\\n", from - 1) + 1 : (value.indexOf("\\n", from) + 1 || value.length + 1) - 1;
				}
				try { el.setSelectionRange(at, at); } catch {}
				return true;
			})(${back})`;
			win.webContents.executeJavaScript(toLineEdge, true).then((inField: boolean) =>
			{
				if (inField)
				{
					return;
				}

				step(back ? -1 : 1);
			}).catch((error: unknown) => log(`⌘${back ? "←" : "→"} failed: ${String(error)}`));
		},
		favicon: () => favicon,
		themeColor: () => themeColor,
		setBrowseSize(size: BrowseSize)
		{
			if (size.scale !== browse.scale)
			{
				win.webContents.setZoomFactor(size.scale);
				log(`page zoom set to ${size.scale}`);
			}

			browse = size;
			if (!xrStarted)
			{
				resize(size.width, size.height, "browsing");
			}
		},
		enterVr()
		{
			enterGeneration++;
			tryEnterVr(1, 5, enterGeneration, 0);
		},
		exitVr()
		{
			win.webContents.executeJavaScript("window[Symbol.for('microlens.exitXR')]?.()")
				.catch((error: unknown) => log(`Exit VR failed: ${String(error)}`));
		},
		setAutoEnter(enabled: boolean)
		{
			autoEnter = enabled;
		},
		sendInput(event: ShellInputEvent)
		{
			if (event.type === "mouseDown")
			{
				win.webContents.focus();
			}

			countInput(event.type);
			// Points to the hidden window's pixels.
			const s = browse.scale;
			if (event.x !== undefined && event.y !== undefined)
			{
				event.x = Math.round(event.x * s);
				event.y = Math.round(event.y * s);
			}

			if (event.type === "mouseWheel")
			{
				const wheel: Electron.MouseWheelInputEvent = {
					type: "mouseWheel",
					x: event.x ?? 0,
					y: event.y ?? 0,
					deltaX: (event.deltaX ?? 0) * s,
					deltaY: (event.deltaY ?? 0) * s,
					hasPreciseScrollingDeltas: true,
					canScroll: true,
					modifiers: event.modifiers as Electron.MouseWheelInputEvent["modifiers"],
				};
				win.webContents.sendInputEvent(wheel);
				return;
			}

			win.webContents.sendInputEvent(event as Electron.MouseInputEvent | Electron.KeyboardInputEvent);
		},
		url: () => win.webContents.getURL() || currentUrl,
		title: () => win.webContents.getTitle(),
		loading: () => win.webContents.isLoading(),
		canGoBack: () => win.webContents.navigationHistory.getActiveIndex() > 0,
		canGoForward: () => win.webContents.navigationHistory.getActiveIndex() < win.webContents.navigationHistory.length() - 1,
		pinned: () => pinned,
		scrollTo(x, y, smooth)
		{
			const behavior = smooth ? "smooth" : "instant";
			win.webContents.executeJavaScript(`(document.scrollingElement || document.documentElement).scrollTo({ left: ${Number(x)}, top: ${Number(y)}, behavior: "${behavior}" }); 0`)
				.catch((error: unknown) => log(`scrolling the page failed: ${String(error)}`));
		},
	};
}

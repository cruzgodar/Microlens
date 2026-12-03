// The hidden offscreen window that renders the page on the Mac's GPU. Each paint's IOSurface goes to the addon,
// which copies its halves into the eyes.
import { BrowserWindow, ipcMain, MessageChannelMain, MessagePortMain, OffscreenSharedTexture } from "electron";
import path from "node:path";
import { log } from "./log";
import { Channels, HapticMessage, PortMessage, PROTOCOL_VERSION, ResizeMessage, SessionInfo, SessionInfoReply, XrStateMessage } from "./protocol";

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
	submitSurface(handle: Buffer, frameCount: number): void;
	verifySurfaceCopy(handle: Buffer): string;
	probeSurface(handle: Buffer, points: [number, number][]): [number, number, number][];
	applyHaptic(hand: number, amplitude: number, durationMs: number): void;
}

// If Electron won't give us the full side-by-side size, fall back to this fraction of the per-eye size.
const fallbackScale = 0.7;

interface PaintWindow
{
	start: number;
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

export interface ContentOptions
{
	url: string;
	session: SessionInfo;
	sink: SurfaceSink;
	autoEnter: boolean;
	renderScale: number;
}

export interface ContentWindow
{
	window: BrowserWindow;
	// Forwards one FrameMessage JSON string to the page (dropped until the page has its port).
	sendFrame(json: string): void;
	// The headset's refresh rate changed: repaint at the new rate.
	setRefreshRate(hz: number): void;
}

export function createContentWindow({ url, session, sink, autoEnter, renderScale }: ContentOptions): ContentWindow
{
	let width = session.eyeWidth * 2;
	let height = session.eyeHeight;
	const frameRate = Math.round(session.refreshHz);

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

	ipcMain.on(Channels.xrState, (_event, message: XrStateMessage) =>
	{
		logFirstMessage(Channels.xrState);
		xrStarted = message.state === "started";
		probeAt = xrStarted ? Date.now() + 1500 : 0;
		log(`page WebXR session ${message.state} (${message.detail})`);
	});

	ipcMain.on(Channels.resize, (_event, message: ResizeMessage) =>
	{
		logFirstMessage(Channels.resize);
		win.setContentSize(message.width, message.height);
		log(`content window resized to ${message.width}x${message.height} for the page's render size, got ${win.getContentSize().join("x")}`);
	});

	ipcMain.on(Channels.haptic, (_event, message: HapticMessage) =>
	{
		logFirstMessage(Channels.haptic);
		sink.applyHaptic(message.hand === "left" ? 0 : 1, message.intensity, message.durationMs);
	});

	log(`content window requested ${width}x${height} (2 x ${session.eyeWidth}x${session.eyeHeight}), got content size ${win.getContentSize().join("x")}`);

	win.webContents.setFrameRate(frameRate);
	log(`content frame rate set to ${frameRate}, reads back ${win.webContents.getFrameRate()}`);

	let firstPaint = true;
	let verifyNextFrame = false;
	let lastSize = "";
	let checkedSize = false;
	let stats: PaintWindow = { start: Date.now(), paints: 0, frameGaps: 0, lastFrameCount: -1, dirtyFull: 0 };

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

			if (!checkedSize && info.widgetType === "frame")
			{
				checkedSize = true;
				if (info.codedSize.width < width || info.codedSize.height < height)
				{
					width = Math.round(session.eyeWidth * fallbackScale) * 2;
					height = Math.round(session.eyeHeight * fallbackScale);
					log(`Electron capped the window at ${size} (asked ${win.getContentSize().join("x")}); falling back to ${fallbackScale * 100}%: ${width}x${height}`);
					win.setContentSize(width, height);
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

			// The addon retains the IOSurface, so the texture can be released right after.
			if (info.widgetType === "frame" && info.handle.ioSurface)
			{
				sink.submitSurface(info.handle.ioSurface, frameCount ?? 0);
			}

			stats.paints++;
		}

		finally
		{
			// Only a few textures can exist at once; never hold one past this handler.
			texture.release();
		}

		const elapsed = (Date.now() - stats.start) / 1000;
		if (elapsed >= 1)
		{
			log(`paint: ${(stats.paints / elapsed).toFixed(1)}/s, codedSize ${size}, ${info.pixelFormat}, frameCount gaps ${stats.frameGaps}, full-frame dirty ${stats.dirtyFull}/${stats.paints}`);
			stats = { start: Date.now(), paints: 0, frameGaps: 0, lastFrameCount: stats.lastFrameCount, dirtyFull: 0 };
		}
	});

	win.webContents.on("console-message", (details) =>
	{
		log(`[page ${details.level}] ${details.message}`);
	});

	win.webContents.on("did-fail-load", (_event, code, description, failedUrl) =>
	{
		log(`page failed to load: ${failedUrl}: ${description} (${code})`);
	});

	win.webContents.on("did-finish-load", () =>
	{
		log(`page loaded: ${win.webContents.getURL()}`);
		if (autoEnter)
		{
			tryEnterVr(1);
		}

		win.webContents.executeJavaScript("[window.innerWidth, window.innerHeight, window.devicePixelRatio]")
			.then(([w, h, dpr]: [number, number, number]) =>
			{
				log(`page viewport ${w}x${h} CSS px, devicePixelRatio ${dpr}${dpr === 1 && w === width && h === height ? " (CSS px = device px)" : " (MISMATCH with the window)"}`);
			})
			.catch((error: unknown) => log(`page viewport query failed: ${String(error)}`));
	});

	win.webContents.on("render-process-gone", (_event, details) =>
	{
		log(`page renderer gone: ${details.reason} (exit code ${details.exitCode})`);
	});

	function tryEnterVr(attempt: number): void
	{
		setTimeout(() =>
		{
			if (xrStarted || win.isDestroyed())
			{
				return;
			}

			win.webContents.executeJavaScript(enterVrScript, true)
				.then((clicked: string | null) =>
				{
					if (clicked)
					{
						log(`auto Enter VR (attempt ${attempt}): clicked ${clicked}`);
					}

					if (attempt < autoEnterAttempts)
					{
						tryEnterVr(attempt + 1);
					}

					else if (!xrStarted)
					{
						log(`auto Enter VR: no session after ${autoEnterAttempts} attempts${clicked ? "" : " (no Enter VR control found)"}`);
						win.webContents.executeJavaScript(xrCandidatesScript)
							.then((candidates: string[]) => log(`XR-looking elements on the page: ${candidates.length ? candidates.join(" | ") : "none"}`))
							.catch((error: unknown) => log(`listing XR-looking elements failed: ${String(error)}`));
					}
				})
				.catch((error: unknown) => log(`auto Enter VR failed: ${String(error)}`));
		}, 1000);
	}

	log(`loading ${url}`);
	win.loadURL(url);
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
			win.webContents.setFrameRate(Math.round(hz));
			log(`content frame rate set to ${Math.round(hz)}, reads back ${win.webContents.getFrameRate()}`);
		},
	};
}

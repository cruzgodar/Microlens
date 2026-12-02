// The hidden offscreen window that renders the page on the Mac's GPU. Each paint's IOSurface goes to the addon,
// which copies its halves into the eyes.
import { BrowserWindow, OffscreenSharedTexture } from "electron";
import { log } from "./log";

export interface SessionInfo
{
	eyeWidth: number;
	eyeHeight: number;
	refreshHz: number;
}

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

export function createContentWindow(url: string, session: SessionInfo, sink: SurfaceSink): BrowserWindow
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
		},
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

	log(`loading ${url}`);
	win.loadURL(url);
	return win;
}

// The browser window: toolbar (shell.html / shell-ui.ts) with the hidden page shown under it by the addon's native
// layer.
import { BrowserWindow, ipcMain, nativeTheme } from "electron";
import path from "node:path";
import { log } from "./log";
import { GlassEvent, GlassRect, PageArea, ShellChannels, ShellInputEvent, ShellState, SwipeEvent, SymbolImage } from "./shell-protocol";

export interface ShellHandlers
{
	ready(): void;
	navigate(url: string): void;
	reload(): void;
	back(): void;
	forward(): void;
	historyKey(back: boolean): void;
	exitVr(): void;
	connectHeadset(): void;
	glass(rects: GlassRect[]): void;
	pageArea(area: PageArea): void;
	input(event: ShellInputEvent): void;
	symbols(): Record<string, SymbolImage>;
	closed(): void;
}

export interface Shell
{
	window: BrowserWindow;
	// Whether the page area (not the URL bar) has keyboard focus, for routing Edit menu commands.
	pageFocused(): boolean;
	sendState(state: ShellState): void;
	sendCursor(cursor: string): void;
	focusUrl(): void;
	sendSwipe(event: SwipeEvent): void;
	// A note under the headset status (why VR can't start, or what to do to connect).
	sendGlassEvent(event: GlassEvent): void;
}

// Safari's toolbar colors, as sRGB.
export function toolbarColor(): [number, number, number]
{
	return nativeTheme.shouldUseDarkColors ? [24, 24, 24] : [255, 255, 255];
}

export function createShellWindow(handlers: ShellHandlers): Shell
{
	const win = new BrowserWindow({
		width: 1280,
		height: 840,
		minWidth: 500, // the toolbar at its narrowest, with the headset status on two lines
		minHeight: 320,
		title: "Microlens",
		useContentSize: true,
		// A Safari-like toolbar: the traffic lights sit in it, and the native layers (the window's color, the page,
		// the glass capsules) show through the web view. Electron draws the web view transparent only with vibrancy;
		// the addon covers the vibrancy with Safari's solid toolbar color (setBackdrop).
		titleBarStyle: "hidden",
		trafficLightPosition: { x: 19, y: 19 },
		vibrancy: "titlebar",
		visualEffectState: "followWindow",
		// Automated tests open the window without taking focus.
		show: !process.env.MICROLENS_INACTIVE,
		webPreferences: {
			contextIsolation: true,
			preload: path.join(__dirname, "preload-shell.js"),
			// Its own zoom map: the page is zoomed to the display's scale factor, and file:// pages share an origin
			// with this one.
			partition: "microlens-shell",
		},
	});

	let pageFocused = false;

	ipcMain.on(ShellChannels.ready, () => handlers.ready());
	ipcMain.on(ShellChannels.navigate, (_e, url: string) => handlers.navigate(url));
	ipcMain.on(ShellChannels.reload, () => handlers.reload());
	ipcMain.on(ShellChannels.back, () => handlers.back());
	ipcMain.on(ShellChannels.forward, () => handlers.forward());
	ipcMain.on(ShellChannels.historyKey, (_e, back: boolean) => handlers.historyKey(Boolean(back)));
	ipcMain.on(ShellChannels.exitVr, () => handlers.exitVr());
	ipcMain.on(ShellChannels.connectHeadset, () => handlers.connectHeadset());
	ipcMain.on(ShellChannels.glass, (_e, rects: GlassRect[]) => handlers.glass(rects));
	ipcMain.on(ShellChannels.pageArea, (_e, area: PageArea) => handlers.pageArea(area));
	ipcMain.on(ShellChannels.pageFocus, (_e, focused: boolean) =>
	{
		pageFocused = Boolean(focused);
	});
	ipcMain.on(ShellChannels.input, (_e, event: ShellInputEvent) => handlers.input(event));
	ipcMain.on(ShellChannels.symbols, (event) =>
	{
		event.returnValue = handlers.symbols();
	});

	if (process.env.MICROLENS_INACTIVE)
	{
		win.showInactive();
	}

	win.on("closed", () => handlers.closed());
	win.webContents.on("render-process-gone", (_e, details) => log(`shell renderer gone: ${details.reason}`));
	win.loadFile(path.join(__dirname, "..", "app", "shell.html"));

	const send = (channel: string, ...args: unknown[]) =>
	{
		if (!win.isDestroyed())
		{
			win.webContents.send(channel, ...args);
		}
	};

	return {
		window: win,
		pageFocused: () => pageFocused && !win.isDestroyed() && win.isFocused(),
		sendState: (state) => send(ShellChannels.state, state),
		sendCursor: (cursor) => send(ShellChannels.cursor, cursor),
		focusUrl: () => send(ShellChannels.focusUrl),
		sendSwipe: (event) => send(ShellChannels.swipe, event),
		sendGlassEvent: (event) => send(ShellChannels.glassEvent, event),
	};
}

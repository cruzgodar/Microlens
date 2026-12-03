// The visible shell window: URL bar, Enter/Exit VR, stats, page preview and log (UI in shell.html / shell-ui.ts).
import { BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { log } from "./log";
import { PreviewInfo, ShellChannels, ShellInputEvent, ShellState, ShellStats } from "./shell-protocol";

export interface ShellHandlers
{
	ready(): void;
	navigate(url: string): void;
	reload(): void;
	enterVr(): void;
	exitVr(): void;
	setLatency(periods: number): void;
	setAutoEnter(enabled: boolean): void;
	input(event: ShellInputEvent): void;
	closed(): void;
}

export interface Shell
{
	window: BrowserWindow;
	// Whether the preview is worth producing (window shown and not minimized).
	wantsPreview(): boolean;
	sendLog(lines: string[]): void;
	sendStats(stats: ShellStats): void;
	sendState(state: ShellState): void;
	sendPreview(jpeg: Buffer, info: PreviewInfo): void;
}

export function createShellWindow(handlers: ShellHandlers): Shell
{
	const win = new BrowserWindow({
		width: 1100,
		height: 900,
		minWidth: 640,
		minHeight: 480,
		title: "Tidepool",
		webPreferences: {
			contextIsolation: true,
			preload: path.join(__dirname, "preload-shell.js"),
		},
	});

	ipcMain.on(ShellChannels.ready, () => handlers.ready());
	ipcMain.on(ShellChannels.navigate, (_e, url: string) => handlers.navigate(url));
	ipcMain.on(ShellChannels.reload, () => handlers.reload());
	ipcMain.on(ShellChannels.enterVr, () => handlers.enterVr());
	ipcMain.on(ShellChannels.exitVr, () => handlers.exitVr());
	ipcMain.on(ShellChannels.latency, (_e, periods: number) => handlers.setLatency(Number(periods)));
	ipcMain.on(ShellChannels.autoEnter, (_e, enabled: boolean) => handlers.setAutoEnter(Boolean(enabled)));
	ipcMain.on(ShellChannels.input, (_e, event: ShellInputEvent) => handlers.input(event));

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
		wantsPreview: () => !win.isDestroyed() && win.isVisible() && !win.isMinimized(),
		sendLog: (lines) => send(ShellChannels.log, lines),
		sendStats: (stats) => send(ShellChannels.stats, stats),
		sendState: (state) => send(ShellChannels.state, state),
		sendPreview: (jpeg, info) => send(ShellChannels.preview, jpeg, info),
	};
}

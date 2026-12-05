// Preload for the browser window's toolbar: a small bridge to main.
import { contextBridge, ipcRenderer } from "electron";
import { GlassEvent, ShellBridge, ShellChannels, ShellState, SwipeEvent } from "./shell-protocol";

const bridge: ShellBridge = {
	navigate: (url) => ipcRenderer.send(ShellChannels.navigate, url),
	reload: () => ipcRenderer.send(ShellChannels.reload),
	back: () => ipcRenderer.send(ShellChannels.back),
	forward: () => ipcRenderer.send(ShellChannels.forward),
	historyKey: (back) => ipcRenderer.send(ShellChannels.historyKey, back),
	exitVr: () => ipcRenderer.send(ShellChannels.exitVr),
	connectHeadset: () => ipcRenderer.send(ShellChannels.connectHeadset),
	glass: (rects) => ipcRenderer.send(ShellChannels.glass, rects),
	pageArea: (area) => ipcRenderer.send(ShellChannels.pageArea, area),
	pageFocus: (focused) => ipcRenderer.send(ShellChannels.pageFocus, focused),
	input: (event) => ipcRenderer.send(ShellChannels.input, event),
	onState: (handler) => ipcRenderer.on(ShellChannels.state, (_e, state: ShellState) => handler(state)),
	onCursor: (handler) => ipcRenderer.on(ShellChannels.cursor, (_e, cursor: string) => handler(cursor)),
	onFocusUrl: (handler) => ipcRenderer.on(ShellChannels.focusUrl, () => handler()),
	onSwipe: (handler) => ipcRenderer.on(ShellChannels.swipe, (_e, event: SwipeEvent) => handler(event)),
	onGlassEvent: (handler) => ipcRenderer.on(ShellChannels.glassEvent, (_e, event: GlassEvent) => handler(event)),
	onPopover: (handler) => ipcRenderer.on(ShellChannels.popover, (_e, text: string) => handler(text)),
};

contextBridge.exposeInMainWorld("tidepoolShell", bridge);
window.addEventListener("DOMContentLoaded", () => ipcRenderer.send(ShellChannels.ready));

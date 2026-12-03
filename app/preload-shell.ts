// Preload for the shell window: a small bridge to main.
import { contextBridge, ipcRenderer } from "electron";
import { PreviewInfo, ShellBridge, ShellChannels, ShellState, ShellStats } from "./shell-protocol";

const bridge: ShellBridge = {
	navigate: (url) => ipcRenderer.send(ShellChannels.navigate, url),
	reload: () => ipcRenderer.send(ShellChannels.reload),
	enterVr: () => ipcRenderer.send(ShellChannels.enterVr),
	exitVr: () => ipcRenderer.send(ShellChannels.exitVr),
	setLatency: (periods) => ipcRenderer.send(ShellChannels.latency, periods),
	setAutoEnter: (enabled) => ipcRenderer.send(ShellChannels.autoEnter, enabled),
	input: (event) => ipcRenderer.send(ShellChannels.input, event),
	onLog: (handler) => ipcRenderer.on(ShellChannels.log, (_e, lines: string[]) => handler(lines)),
	onStats: (handler) => ipcRenderer.on(ShellChannels.stats, (_e, stats: ShellStats) => handler(stats)),
	onState: (handler) => ipcRenderer.on(ShellChannels.state, (_e, state: ShellState) => handler(state)),
	onPreview: (handler) => ipcRenderer.on(ShellChannels.preview, (_e, jpeg: Uint8Array, info: PreviewInfo) => handler(jpeg, info)),
};

contextBridge.exposeInMainWorld("tidepoolShell", bridge);
window.addEventListener("DOMContentLoaded", () => ipcRenderer.send(ShellChannels.ready));

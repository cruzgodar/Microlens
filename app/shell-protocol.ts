// Messages between Electron main and the shell window (URL bar, VR buttons, stats, preview, log).

export const ShellChannels = {
	// shell -> main
	ready: "shell:ready",
	navigate: "shell:navigate",       // string URL
	reload: "shell:reload",
	enterVr: "shell:enter-vr",
	exitVr: "shell:exit-vr",
	latency: "shell:latency",         // number of display periods
	autoEnter: "shell:auto-enter",    // boolean
	input: "shell:input",             // ShellInputEvent
	// main -> shell
	log: "shell:log",                 // string[] lines
	stats: "shell:stats",             // ShellStats
	state: "shell:state",             // ShellState
	preview: "shell:preview",         // Uint8Array JPEG, PreviewInfo
} as const;

export interface ShellState
{
	url: string;
	pageInXr: boolean;
	autoEnter: boolean;
	latency: number;
	headset: string;      // OpenXR session state, or why there is none
	recentUrls: string[];
}

export interface ShellStats
{
	fps: number;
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

export interface PreviewInfo
{
	width: number;
	height: number;
	// The page's size in CSS pixels (= device pixels): input coordinates are in this space.
	sourceWidth: number;
	sourceHeight: number;
}

// A subset of Electron's InputEvent shapes, forwarded to webContents.sendInputEvent.
export interface ShellInputEvent
{
	type: "mouseDown" | "mouseUp" | "mouseMove" | "mouseEnter" | "mouseLeave" | "mouseWheel" | "keyDown" | "keyUp" | "char";
	x?: number;
	y?: number;
	button?: "left" | "middle" | "right";
	clickCount?: number;
	deltaX?: number;
	deltaY?: number;
	keyCode?: string;
	modifiers?: string[];
}

// What the shell's preload exposes as window.tidepoolShell.
export interface ShellBridge
{
	navigate(url: string): void;
	reload(): void;
	enterVr(): void;
	exitVr(): void;
	setLatency(periods: number): void;
	setAutoEnter(enabled: boolean): void;
	input(event: ShellInputEvent): void;
	onLog(handler: (lines: string[]) => void): void;
	onStats(handler: (stats: ShellStats) => void): void;
	onState(handler: (state: ShellState) => void): void;
	onPreview(handler: (jpeg: Uint8Array, info: PreviewInfo) => void): void;
}

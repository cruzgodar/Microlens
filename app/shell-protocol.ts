// Messages between Electron main and the browser window's toolbar and page area.

export const ShellChannels = {
	// shell -> main
	ready: "shell:ready",
	navigate: "shell:navigate",       // string URL
	reload: "shell:reload",
	back: "shell:back",
	forward: "shell:forward",
	exitVr: "shell:exit-vr",
	pageArea: "shell:page-area",      // PageArea
	pageFocus: "shell:page-focus",    // boolean: the page area (not the URL bar) has keyboard focus
	input: "shell:input",             // ShellInputEvent
	// main -> shell
	state: "shell:state",             // ShellState
	cursor: "shell:cursor",           // CSS cursor name
	focusUrl: "shell:focus-url",
} as const;

export interface ShellState
{
	url: string;
	title: string;
	loading: boolean;
	canGoBack: boolean;
	canGoForward: boolean;
	pageInXr: boolean;
	// No page yet: it loads once the headset session reports its eye size.
	waiting: boolean;
	headset: string;      // OpenXR session state, or why there is none
	recentUrls: string[];
}

// The page area in the shell window, in points (CSS px of the shell) from its top-left corner.
export interface PageArea
{
	x: number;
	y: number;
	width: number;
	height: number;
	scale: number;        // the shell's devicePixelRatio (2 on Retina)
}

// A subset of Electron's InputEvent shapes, forwarded to webContents.sendInputEvent. Positions and deltas are in
// page area points; main scales them to the page's pixels.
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
	back(): void;
	forward(): void;
	exitVr(): void;
	pageArea(area: PageArea): void;
	pageFocus(focused: boolean): void;
	input(event: ShellInputEvent): void;
	onState(handler: (state: ShellState) => void): void;
	onCursor(handler: (cursor: string) => void): void;
	onFocusUrl(handler: () => void): void;
}

// Messages between Electron main and the browser window's toolbar and page area.

export const ShellChannels = {
	// shell -> main
	ready: "shell:ready",
	navigate: "shell:navigate",       // string URL
	reload: "shell:reload",
	back: "shell:back",
	forward: "shell:forward",
	historyKey: "shell:history-key", // boolean back: ⌘← or ⌘→ on the page
	exitVr: "shell:exit-vr",
	connectHeadset: "shell:connect-headset",
	glass: "shell:glass",             // GlassRect[]
	pageArea: "shell:page-area",      // PageArea
	pageFocus: "shell:page-focus",    // boolean: the page area (not the URL bar) has keyboard focus
	input: "shell:input",             // ShellInputEvent
	symbols: "shell:symbols",         // sync: Record<string, SymbolImage>
	// main -> shell
	state: "shell:state",             // ShellState
	cursor: "shell:cursor",           // CSS cursor name
	focusUrl: "shell:focus-url",
	swipe: "shell:swipe",             // SwipeEvent
	glassEvent: "shell:glass-event",  // GlassEvent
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
	link: HeadsetLink;
	// Native liquid glass shows behind the shapes sent with glass() (else the toolbar draws its own).
	glass: boolean;
	recentUrls: string[];
	// The page's icon URL, or "".
	favicon: string;
	// Icons seen for the recent sites, by origin (for the URL field's icon as you type).
	favicons: Record<string, string>;
	// The toolbar's color when the page sets one (its theme-color), and whether it's dark; null for the system's.
	theme: { color: string; dark: boolean } | null;
}

// The headset, as the toolbar shows it: "ready" once it's connected to WiVRn (VR can start), "present" while it's
// plugged in over USB and worn but not connected, "notWorn" while it's plugged in but off someone's head, "absent"
// with none of that, "connecting" while starting WiVRn and the headset's client, "starting" while WiVRn starts at
// launch, and "off" with --no-xr.
export type HeadsetLink = "off" | "starting" | "connecting" | "ready" | "present" | "notWorn" | "absent";

// A glass shape behind the toolbar, in points from the window's top-left corner.
export interface GlassRect
{
	x: number;
	y: number;
	width: number;
	height: number;
	radius: number;
	tint: "" | "red" | "accent";
	// A glass button: native, over the toolbar, glowing when pressed and stretching when dragged. It draws image (a
	// base64 PNG of its content, drawn by the toolbar) and sends its mouse events back as GlassEvents.
	interactive: boolean;
	// Lightens while the mouse is over it.
	glow?: boolean;
	image?: string;
	tips?: { x: number; y: number; width: number; height: number; text: string }[];
	// Plain glass lightened while the mouse is over it (the URL field); left out for glass that isn't.
	highlight?: boolean;
}

// A mouse event on a glass button: its index in the last glass() list, and where, in window points.
export interface GlassEvent
{
	index: number;
	type: "enter" | "move" | "exit" | "down" | "drag" | "up";
	x: number;
	y: number;
}

// A step of a two-finger swipe back or forward (see native/src/swipe.h).
export interface SwipeEvent
{
	type: "begin" | "progress" | "commit" | "cancel" | "done";
	back: boolean;
	progress: number;     // 0 to 1, toward navigating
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

// What the shell's preload exposes as window.microlensShell.
export interface ShellBridge
{
	navigate(url: string): void;
	reload(): void;
	back(): void;
	forward(): void;
	historyKey(back: boolean): void;
	exitVr(): void;
	connectHeadset(): void;
	glass(rects: GlassRect[]): void;
	pageArea(area: PageArea): void;
	pageFocus(focused: boolean): void;
	input(event: ShellInputEvent): void;
	onState(handler: (state: ShellState) => void): void;
	onCursor(handler: (cursor: string) => void): void;
	onFocusUrl(handler: () => void): void;
	onSwipe(handler: (event: SwipeEvent) => void): void;
	onGlassEvent(handler: (event: GlassEvent) => void): void;
	// The toolbar's SF Symbols, drawn by the addon (fixed for the run).
	symbols(): Record<string, SymbolImage>;
}

// An SF Symbol as a black-on-clear PNG data URL (a mask), and its size in points.
export interface SymbolImage
{
	dataUrl: string;
	width: number;
	height: number;
}

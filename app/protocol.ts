// Cross-process messages between Electron main, the content page's preload and the page's main world.
// Bump PROTOCOL_VERSION when a message shape changes.

export const PROTOCOL_VERSION = 4;

// Per-eye size and refresh rate from the OpenXR session; sizes the content window.
export interface SessionInfo
{
	eyeWidth: number;
	eyeHeight: number;
	refreshHz: number;
	// Largest render scale the swapchains allow (set when they were made larger than recommended).
	maxRenderScale?: number;
}

export const Channels = {
	// preload -> main, sync: returns SessionInfoReply.
	sessionInfo: "tidepool:session-info",
	// preload -> main: XrStateMessage when the page's WebXR session starts or ends.
	xrState: "tidepool:xr-state",
	// preload -> main: asks for the frame port (sent at every page load).
	wantPort: "tidepool:want-port",
	// main -> preload: PortMessage, with a MessagePort that carries FrameMessage JSON strings.
	port: "tidepool:port",
	// preload -> main: HapticMessage when the page pulses a controller.
	haptic: "tidepool:haptic",
	// preload -> main: ResizeMessage when the page's render size changes (resolution scale).
	resize: "tidepool:resize",
	// preload -> main, invoke: resolves whether the page may start an immersive session now (main gets the headset
	// ready first: connected, its session running).
	prepareVr: "tidepool:prepare-vr",
	// preload -> main, sync: DialogMessage for the page's alert(), confirm() or prompt(); returns DialogReply.
	dialog: "tidepool:dialog",
	// preload -> main: PinnedMessage when the page's horizontal scroll reaches or leaves an edge (for swipes).
	pinned: "tidepool:pinned",
} as const;

// Whether the page, where the mouse is, is scrolled all the way left and right (true if it can't scroll that way).
export interface PinnedMessage
{
	version: number;
	left: boolean;
	right: boolean;
	top: boolean;
	bottom: boolean;
	// Whether anything under the mouse (or the document) scrolls sideways.
	scrollsX: boolean;
	// The page's background color (CSS), shown past its edges while rubber-banding.
	background: string;
	// Whether something under the mouse has a wheel listener that may cancel the scroll (the page's own handling then
	// comes before swipes and rubber-banding).
	wheelHandled: boolean;
	// The document's scroll position and size, and its viewport's (CSS pixels), for the scroll bars shown while
	// rubber-banding; and whether its scroll bars overlay the page (take no room).
	scroll: { x: number; y: number; width: number; height: number; viewWidth: number; viewHeight: number };
	overlayScrollbars: boolean;
}

export interface DialogMessage
{
	kind: "alert" | "confirm" | "prompt";
	text: string;
	defaultValue?: string;
}

// confirm(): whether OK; prompt(): the text, or null if cancelled; alert(): nothing.
export type DialogReply = boolean | string | null;

export interface PortMessage
{
	version: number;
}

// One OpenXR frame's views for the page, sent as a JSON string over the frame port. Views are located
// pipelineLatency display periods past the frame's predicted display time, in STAGE (floor origin) when
// stage is true, else LOCAL.
export interface FrameMessage
{
	// OpenXR frame counter.
	id: number;
	// Milliseconds from when the addon sent it until the views' display time.
	aheadMs: number;
	// Current display refresh rate (it can change after the session starts).
	hz: number;
	stage: boolean;
	// Per view: position x, y, z, orientation x, y, z, w, then XrFovf angleLeft, angleRight, angleUp, angleDown.
	views: number[];
	// LOCAL's pose in the base space: position, orientation.
	local: number[];
	// Left and right controller, HAND_STRIDE numbers each (see Hand), in the same space and at the same time as
	// the views.
	hands: number[][];
}

// Offsets into one FrameMessage.hands entry. Poses are position x, y, z, orientation x, y, z, w. Buttons are in
// the xr-standard gamepad order IWER's Touch config uses: trigger, squeeze, (touchpad), thumbstick, X/A, Y/B,
// thumbrest, menu (left only). Pressed and touched are bit masks over those slots. Thumbstick y is OpenXR's
// (+1 forward); WebXR's gamepad axis is the opposite.
export const Hand = {
	active: 0,
	gripValid: 1,
	aimValid: 2,
	grip: 3,
	aim: 10,
	values: 17,
	pressed: 25,
	touched: 26,
	thumbX: 27,
	thumbY: 28,
} as const;

export const HAND_STRIDE = 29;
export const HAND_BUTTONS = 8;

export interface SessionInfoReply
{
	version: number;
	session: SessionInfo | null;
	// --resolution-scale: multiplies the page's own framebufferScaleFactor (result clamped to 0.1..max(1, this)).
	renderScale: number;
}

// The content window's new size: 2 x eye width by eye height at the current resolution scale.
export interface ResizeMessage
{
	version: number;
	width: number;
	height: number;
}

export interface HapticMessage
{
	version: number;
	hand: "left" | "right";
	intensity: number;
	durationMs: number;
}

export interface XrStateMessage
{
	version: number;
	state: "started" | "ended";
	detail: string;
}

// What the preload exposes to the page's main world as window.__tidepool.
export interface MainWorldBridge
{
	version: number;
	session: SessionInfo;
	renderScale: number;
	resize(width: number, height: number): void;
	xrState(state: XrStateMessage["state"], detail: string): void;
	// Registers the handler for FrameMessage JSON strings (replaces any previous one).
	onFrame(handler: (json: string) => void): void;
	haptic(hand: HapticMessage["hand"], intensity: number, durationMs: number): void;
	// Gets the headset ready for an immersive session and resolves whether it may start; when not, an alert has said
	// why.
	prepareVr(): Promise<boolean>;
	// The page's alert(), confirm() and prompt(), shown on the browser window (the page's own window is hidden).
	dialog(message: DialogMessage): DialogReply;
	// Whether something under the mouse now has a wheel listener that may cancel the scroll.
	wheelHandled(handled: boolean): void;
}

export const bridgeKey = "__tidepool";

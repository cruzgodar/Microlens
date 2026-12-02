// Cross-process messages between Electron main, the content page's preload and the page's main world.
// Bump PROTOCOL_VERSION when a message shape changes.

export const PROTOCOL_VERSION = 1;

// Per-eye size and refresh rate from the OpenXR session; sizes the content window.
export interface SessionInfo
{
	eyeWidth: number;
	eyeHeight: number;
	refreshHz: number;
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
} as const;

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
	stage: boolean;
	// Per view: position x, y, z, orientation x, y, z, w, then XrFovf angleLeft, angleRight, angleUp, angleDown.
	views: number[];
	// LOCAL's pose in the base space: position, orientation.
	local: number[];
}

export interface SessionInfoReply
{
	version: number;
	session: SessionInfo | null;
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
	xrState(state: XrStateMessage["state"], detail: string): void;
	// Registers the handler for FrameMessage JSON strings (replaces any previous one).
	onFrame(handler: (json: string) => void): void;
}

export const bridgeKey = "__tidepool";

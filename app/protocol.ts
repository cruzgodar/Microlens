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
} as const;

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
}

export const bridgeKey = "__tidepool";

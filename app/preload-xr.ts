// Preload for the content page (isolated world, sandboxed). Exposes a small bridge to the page's main world and
// injects the IWER bundle there before any page script runs.
import { contextBridge, ipcRenderer, webFrame } from "electron";
import pageScript from "../dist/xr-page.txt";
import { bridgeKey, Channels, HapticMessage, MainWorldBridge, PinnedMessage, PortMessage, PROTOCOL_VERSION, ResizeMessage, SessionInfoReply, XrStateMessage } from "./protocol";

const reply: SessionInfoReply = ipcRenderer.sendSync(Channels.sessionInfo);

if (reply.version !== PROTOCOL_VERSION || !reply.session)
{
	console.error(`[tidepool] preload: no session info (main protocol ${reply.version}, preload ${PROTOCOL_VERSION}); WebXR not installed`);
}

else
{
	let frameHandler: ((json: string) => void) | null = null;

	ipcRenderer.on(Channels.port, (event, message: PortMessage) =>
	{
		if (message.version !== PROTOCOL_VERSION)
		{
			console.error(`[tidepool] preload: frame port protocol ${message.version}, expected ${PROTOCOL_VERSION}`);
			return;
		}

		const port = event.ports[0];
		port.onmessage = (frame) => frameHandler?.(frame.data);
		port.start();
	});
	ipcRenderer.send(Channels.wantPort);

	const bridge: MainWorldBridge = {
		version: PROTOCOL_VERSION,
		session: reply.session,
		renderScale: reply.renderScale,
		resize(width, height)
		{
			const message: ResizeMessage = { version: PROTOCOL_VERSION, width, height };
			ipcRenderer.send(Channels.resize, message);
		},
		xrState(state, detail)
		{
			const message: XrStateMessage = { version: PROTOCOL_VERSION, state, detail };
			ipcRenderer.send(Channels.xrState, message);
		},
		onFrame(handler)
		{
			frameHandler = handler;
		},
		canEnterVr()
		{
			return ipcRenderer.sendSync(Channels.canEnterVr) === true;
		},
		haptic(hand, intensity, durationMs)
		{
			const message: HapticMessage = { version: PROTOCOL_VERSION, hand, intensity, durationMs };
			ipcRenderer.send(Channels.haptic, message);
		},
	};

	contextBridge.exposeInMainWorld(bridgeKey, bridge);
	webFrame.executeJavaScript(pageScript).catch((error: unknown) =>
	{
		console.error(`[tidepool] preload: injecting IWER failed: ${String(error)}`);
	});
}

// Two-finger swipes go back or forward only from a horizontal edge, so main hears whether the page (any scroller under
// the mouse, and the document) is scrolled all the way left and right.
let pointed: Element | null = null;
let lastPinned = "";
let pinnedQueued = false;

function atEdges(el: Element): { left: boolean; right: boolean }
{
	const max = el.scrollWidth - el.clientWidth;
	const x = el.scrollLeft;
	// Right-to-left scrollers count down from 0.
	if (getComputedStyle(el).direction === "rtl")
	{
		return { left: x <= -max + 1, right: x >= -1 };
	}

	return { left: x <= 1, right: x >= max - 1 };
}

function reportPinned(): void
{
	pinnedQueued = false;
	let left = true;
	let right = true;
	const root = document.scrollingElement;
	for (let el: Element | null = pointed; el && el !== root; el = el.parentElement)
	{
		if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX))
		{
			const edges = atEdges(el);
			left &&= edges.left;
			right &&= edges.right;
		}
	}

	if (root && root.scrollWidth > root.clientWidth + 1)
	{
		const edges = atEdges(root);
		left &&= edges.left;
		right &&= edges.right;
	}

	const key = `${left} ${right}`;
	if (key !== lastPinned)
	{
		lastPinned = key;
		const message: PinnedMessage = { version: PROTOCOL_VERSION, left, right };
		ipcRenderer.send(Channels.pinned, message);
	}
}

function queuePinned(): void
{
	if (!pinnedQueued)
	{
		pinnedQueued = true;
		setTimeout(reportPinned, 100);
	}
}

window.addEventListener("mousemove", (event) =>
{
	pointed = event.target instanceof Element ? event.target : null;
	queuePinned();
}, { capture: true, passive: true });
window.addEventListener("scroll", queuePinned, { capture: true, passive: true });
window.addEventListener("resize", queuePinned, { passive: true });
window.addEventListener("load", queuePinned);

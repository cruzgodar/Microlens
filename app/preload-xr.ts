// Preload for the content page (isolated world, sandboxed). Exposes a small bridge to the page's main world and
// injects the IWER bundle there before any page script runs.
import { contextBridge, ipcRenderer, webFrame } from "electron";
import pageScript from "../dist/xr-page.txt";
import { bridgeKey, Channels, HapticMessage, MainWorldBridge, PinnedMessage, PortMessage, PROTOCOL_VERSION, ResizeMessage, SessionInfoReply, XrStateMessage } from "./protocol";

// The document's scroll bars are Microlens's own (drawn natively over the page, so they stay put while it
// rubber-bands); user CSS beats the page's, and isn't in its DOM.
webFrame.insertCSS("html { scrollbar-width: none !important; }", { cssOrigin: "user" });

const reply: SessionInfoReply = ipcRenderer.sendSync(Channels.sessionInfo);

if (reply.version !== PROTOCOL_VERSION || !reply.session)
{
	console.error(`[microlens] preload: no session info (main protocol ${reply.version}, preload ${PROTOCOL_VERSION}); WebXR not installed`);
}

else
{
	let frameHandler: ((json: string) => void) | null = null;

	ipcRenderer.on(Channels.port, (event, message: PortMessage) =>
	{
		if (message.version !== PROTOCOL_VERSION)
		{
			console.error(`[microlens] preload: frame port protocol ${message.version}, expected ${PROTOCOL_VERSION}`);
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
		prepareVr()
		{
			return ipcRenderer.invoke(Channels.prepareVr).then((allowed) => allowed === true);
		},
		dialog(message)
		{
			return ipcRenderer.sendSync(Channels.dialog, message);
		},
		wheelHandled(handled)
		{
			wheelHandled = handled;
			queuePinned();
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
		console.error(`[microlens] preload: injecting IWER failed: ${String(error)}`);
	});
}

// Two-finger swipes go back or forward only from a horizontal edge, and scrolling past an edge rubber-bands, so main
// hears which edges the page (every scroller under the mouse, and the document) is scrolled to. Sent each frame
// something scrolled, even unchanged: main assumes the page left an edge as soon as it scrolls away from it.
let pointed: Element | null = null;
let pinnedQueued = false;
// A report queued only by the mouse moving onto another element is sent only if it changed.
let pinnedNeeded = false;
let lastPinned = "";
// From the page's main world (see xr-page.ts).
let wheelHandled = false;

function atEdges(el: Element): { left: boolean; right: boolean; top: boolean; bottom: boolean }
{
	const maxX = el.scrollWidth - el.clientWidth;
	const maxY = el.scrollHeight - el.clientHeight;
	const x = el.scrollLeft;
	const y = el.scrollTop;
	// Right-to-left scrollers count down from 0.
	const rtl = getComputedStyle(el).direction === "rtl";
	return {
		left: rtl ? x <= -maxX + 1 : x <= 1,
		right: rtl ? x >= -1 : x >= maxX - 1,
		top: y <= 1,
		bottom: y >= maxY - 1,
	};
}

function backgroundOf(): string
{
	for (const el of [document.documentElement, document.body])
	{
		const color = el ? getComputedStyle(el).backgroundColor : "";
		if (color && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color))
		{
			return color;
		}
	}

	return matchMedia("(prefers-color-scheme: dark)").matches && getComputedStyle(document.documentElement).colorScheme.includes("dark") ? "rgb(18, 18, 18)" : "rgb(255, 255, 255)";
}

function reportPinned(): void
{
	pinnedQueued = false;
	const pinned = { left: true, right: true, top: true, bottom: true };
	let scrollsX = false;
	const add = (el: Element) =>
	{
		const edges = atEdges(el);
		const style = getComputedStyle(el);
		const isRoot = el === document.scrollingElement;
		if (el.scrollWidth > el.clientWidth + 1 && (isRoot || /auto|scroll/.test(style.overflowX)))
		{
			scrollsX = true;
			pinned.left &&= edges.left;
			pinned.right &&= edges.right;
		}

		if (el.scrollHeight > el.clientHeight + 1 && (isRoot || /auto|scroll/.test(style.overflowY)))
		{
			pinned.top &&= edges.top;
			pinned.bottom &&= edges.bottom;
		}
	};

	const root = document.scrollingElement;
	for (let el: Element | null = pointed; el && el !== root; el = el.parentElement)
	{
		add(el);
	}

	if (root)
	{
		add(root);
	}

	const doc = document.scrollingElement ?? document.documentElement;
	const scroll = { x: doc.scrollLeft, y: doc.scrollTop, width: doc.scrollWidth, height: doc.scrollHeight, viewWidth: doc.clientWidth, viewHeight: doc.clientHeight };
	const message: PinnedMessage = { version: PROTOCOL_VERSION, ...pinned, scrollsX, background: backgroundOf(), wheelHandled, scroll };
	const json = JSON.stringify(message);
	if (pinnedNeeded || json !== lastPinned)
	{
		ipcRenderer.send(Channels.pinned, message);
	}

	pinnedNeeded = false;
	lastPinned = json;
}

function queuePinned(): void
{
	pinnedNeeded = true;
	queueReport();
}

function queueReport(): void
{
	if (!pinnedQueued)
	{
		pinnedQueued = true;
		requestAnimationFrame(reportPinned);
	}
}

window.addEventListener("mousemove", (event) =>
{
	const target = event.target instanceof Element ? event.target : null;
	if (target !== pointed)
	{
		pointed = target;
		queueReport();
	}
}, { capture: true, passive: true });
window.addEventListener("scroll", queuePinned, { capture: true, passive: true });
window.addEventListener("wheel", queuePinned, { capture: true, passive: true });
window.addEventListener("resize", queuePinned, { passive: true });
window.addEventListener("load", queuePinned);

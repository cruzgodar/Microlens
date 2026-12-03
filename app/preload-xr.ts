// Preload for the content page (isolated world, sandboxed). Exposes a small bridge to the page's main world and
// injects the IWER bundle there before any page script runs.
import { contextBridge, ipcRenderer, webFrame } from "electron";
import pageScript from "../dist/xr-page.txt";
import { bridgeKey, Channels, HapticMessage, MainWorldBridge, PortMessage, PROTOCOL_VERSION, ResizeMessage, SessionInfoReply, XrStateMessage } from "./protocol";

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

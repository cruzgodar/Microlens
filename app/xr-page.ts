// Runs in the content page's main world before its scripts: installs IWER in host mode as navigator.xr.
//
// Host mode: we decide when XR frames happen and pass the real per-eye poses and FOVs to runHostFrame, which runs
// the page's XR callbacks synchronously. Output: IWER's host layer renders into its own framebuffer; we make the
// layer report framebuffer = null instead, so the page draws straight into its canvas, which we stretch over the
// whole (side-by-side, 2 x eye width) window for Electron to paint. No extra copy.
//
// Each OpenXR frame's view message (pose + FOV per eye, predicted ahead; see FrameMessage) runs one page XR frame.
import { HOST_VIEW_STRIDE, metaQuest3, XRDevice } from "iwer/host";
import type { XRHostBackend, XRHostFrame, XRHostSwapchain, XRHostSwapchainOptions } from "iwer/host";
import { bridgeKey, FrameMessage, MainWorldBridge } from "./protocol";

const bridge = (window as unknown as Record<string, MainWorldBridge>)[bridgeKey];
const { eyeWidth, eyeHeight, refreshHz } = bridge.session;
const width = eyeWidth * 2;
const height = eyeHeight;

function log(message: string): void
{
	console.log(`[tidepool] ${message}`);
}

// --- canvas: stretch the page's WebGL canvas over the window while a session runs ---

interface CanvasRestore
{
	canvas: HTMLCanvasElement;
	placeholder: Comment;
	width: number;
	height: number;
	style: string;
}

let canvasRestore: CanvasRestore | null = null;

function takeOverCanvas(canvas: HTMLCanvasElement): void
{
	if (canvasRestore?.canvas === canvas)
	{
		return;
	}

	const placeholder = document.createComment("tidepool canvas placeholder");
	canvas.parentNode?.insertBefore(placeholder, canvas);
	canvasRestore = { canvas, placeholder, width: canvas.width, height: canvas.height, style: canvas.getAttribute("style") ?? "" };

	// Last child of body, fixed over everything: a parent's transform or display:none can't affect it.
	document.body.appendChild(canvas);
	canvas.setAttribute("style", "position:fixed; left:0; top:0; width:100vw; height:100vh; z-index:2147483647; display:block; margin:0; padding:0; border:0;");
	canvas.width = width;
	canvas.height = height;
	log(`canvas ${canvasRestore.width}x${canvasRestore.height} taken over: now ${canvas.width}x${canvas.height}, full window`);
}

function restoreCanvas(): void
{
	if (!canvasRestore)
	{
		return;
	}

	const { canvas, placeholder, style } = canvasRestore;
	placeholder.parentNode?.insertBefore(canvas, placeholder);
	placeholder.remove();
	canvas.setAttribute("style", style);
	canvas.width = canvasRestore.width;
	canvas.height = canvasRestore.height;
	canvasRestore = null;
	log("canvas restored");
}

// --- host backend ---

// IWER's host layer attaches wrapTexture(colorTexture) to its own framebuffer every frame. That framebuffer goes
// unused (the layer reports null), but the attachment must succeed, so hand it a 1x1 texture.
let dummyTexture: WebGLTexture | null = null;

// The members of IWER's XRWebGLLayer the glue uses (IWER's type differs from the DOM's).
interface HostLayer
{
	context: WebGLRenderingContext | WebGL2RenderingContext;
	framebufferWidth: number;
	framebufferHeight: number;
}

function baseLayer(): HostLayer | null
{
	return (device.activeSession?.renderState.baseLayer as unknown as HostLayer | undefined) ?? null;
}

const backend: XRHostBackend = {
	beginSwapchain(options: XRHostSwapchainOptions): XRHostSwapchain
	{
		log(`beginSwapchain: arraySize ${options.arraySize}, scale ${options.scale}, format 0x${options.format.toString(16)} -> ${width}x${height} side by side, ${refreshHz.toFixed(1)} Hz`);
		return { width, height, arraySize: 1, rate: refreshHz, rates: [refreshHz], hasStage: false };
	},

	endSession(): void
	{
		log("page ended the session");
		onSessionEnded("page called end()");
	},

	wrapTexture(): WebGLTexture | null
	{
		const layer = baseLayer();
		if (!layer)
		{
			return null;
		}

		const gl = layer.context;
		if (!dummyTexture)
		{
			const previous = gl.getParameter(gl.TEXTURE_BINDING_2D);
			dummyTexture = gl.createTexture();
			gl.bindTexture(gl.TEXTURE_2D, dummyTexture);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
			gl.bindTexture(gl.TEXTURE_2D, previous);
		}

		return dummyTexture;
	},

	reportError(error: unknown, source: string): void
	{
		console.error(`[tidepool] IWER ${source} error:`, error);
	},
};

// --- device ---

const device = new XRDevice(
	{ ...metaQuest3, supportedSessionModes: ["inline", "immersive-vr"] },
	{ host: backend, stereoEnabled: true },
);
device.installRuntime({ forceInstall: true });

// Every layer renders into its canvas's default framebuffer (patched on the prototype so the first frame does too).
Object.defineProperty((window as unknown as { XRWebGLLayer: { prototype: object } }).XRWebGLLayer.prototype, "framebuffer", {
	get: () => null,
	configurable: true,
});

let sessionActive = false;
let layerPatched: HostLayer | null = null;

function onSessionStarted(session: XRSession, mode: string): void
{
	sessionActive = true;
	session.addEventListener("end", () => onSessionEnded("session end event"));
	bridge.xrState("started", mode);
}

function onSessionEnded(detail: string): void
{
	if (!sessionActive)
	{
		return;
	}

	sessionActive = false;
	layerPatched = null;
	dummyTexture = null;
	restoreCanvas();
	bridge.xrState("ended", detail);
}

// Log what the page asks for, and notice when a session starts.
const xr = navigator.xr!;
const isSessionSupported = xr.isSessionSupported.bind(xr);
xr.isSessionSupported = async (mode: XRSessionMode) =>
{
	const supported = await isSessionSupported(mode);
	log(`isSessionSupported(${mode}) = ${supported}`);
	return supported;
};

const requestSession = xr.requestSession.bind(xr);
xr.requestSession = async (mode: XRSessionMode, init?: XRSessionInit) =>
{
	log(`requestSession(${mode}, ${JSON.stringify(init ?? {})})`);
	try
	{
		const session = await requestSession(mode, init);
		log(`requestSession(${mode}) resolved`);
		if (mode !== "inline")
		{
			onSessionStarted(session, mode);
		}

		return session;
	}

	catch (error)
	{
		log(`requestSession(${mode}) rejected: ${String(error)}`);
		throw error;
	}
};

// Stretch the base layer's canvas over the window.
function prepareLayer(): boolean
{
	const layer = baseLayer();
	if (!layer)
	{
		return false;
	}

	if (layer !== layerPatched)
	{
		const gl = layer.context;
		if (!(gl.canvas instanceof HTMLCanvasElement))
		{
			log("the page renders to an OffscreenCanvas, which isn't supported yet");
			return false;
		}

		takeOverCanvas(gl.canvas);
		const attributes = gl.getContextAttributes();
		const colorSpace = (gl as unknown as { drawingBufferColorSpace?: string }).drawingBufferColorSpace ?? "srgb";
		log(`base layer: ${typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext ? "WebGL2" : "WebGL1"}, framebuffer ${layer.framebufferWidth}x${layer.framebufferHeight}, antialias ${attributes?.antialias}, depth ${attributes?.depth}, drawingBufferColorSpace ${colorSpace}; frame id tag ${tagBits} px`);
		layerPatched = layer;
	}

	return true;
}

// --- frame id tag: 40 pixels along the bottom-left edge of the left eye ---

// One bit per pixel, black (0) or white (1), so the tag survives Chromium's color conversion of non-sRGB canvases
// (WILSON uses display-p3; black and white map to themselves). Bits 0-31: frame id (low 32 bits, LSB first);
// bits 32-39: checksum = XOR of the id's 4 bytes, then XOR 0xA5. Drawn with scissored clears after the page's frame.
const tagBits = 40;

function tagBitsFor(id: number): boolean[]
{
	const low = id >>> 0;
	const checksum = ((low & 255) ^ ((low >>> 8) & 255) ^ ((low >>> 16) & 255) ^ ((low >>> 24) & 255) ^ 0xa5) & 255;
	const bits: boolean[] = [];
	for (let i = 0; i < 32; i++)
	{
		bits.push(((low >>> i) & 1) === 1);
	}

	for (let i = 0; i < 8; i++)
	{
		bits.push(((checksum >>> i) & 1) === 1);
	}

	return bits;
}

function stampFrameId(id: number): void
{
	const layer = baseLayer();
	if (!layer)
	{
		return;
	}

	const gl = layer.context;
	const webgl2 = typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext;
	const bindingEnum = webgl2 ? (gl as WebGL2RenderingContext).DRAW_FRAMEBUFFER_BINDING : gl.FRAMEBUFFER_BINDING;
	const targetEnum = webgl2 ? (gl as WebGL2RenderingContext).DRAW_FRAMEBUFFER : gl.FRAMEBUFFER;

	const framebuffer = gl.getParameter(bindingEnum);
	const scissorTest = gl.isEnabled(gl.SCISSOR_TEST);
	const dither = gl.isEnabled(gl.DITHER);
	const scissorBox = gl.getParameter(gl.SCISSOR_BOX);
	const clearColor = gl.getParameter(gl.COLOR_CLEAR_VALUE);
	const colorMask = gl.getParameter(gl.COLOR_WRITEMASK);

	gl.bindFramebuffer(targetEnum, null);
	gl.enable(gl.SCISSOR_TEST);
	gl.disable(gl.DITHER);
	gl.colorMask(true, true, true, true);
	const bits = tagBitsFor(id);
	for (let i = 0; i < bits.length; i++)
	{
		const v = bits[i] ? 1 : 0;
		gl.scissor(i, 0, 1, 1);
		gl.clearColor(v, v, v, 1);
		gl.clear(gl.COLOR_BUFFER_BIT);
	}

	gl.colorMask(colorMask[0], colorMask[1], colorMask[2], colorMask[3]);
	gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
	gl.scissor(scissorBox[0], scissorBox[1], scissorBox[2], scissorBox[3]);
	if (dither)
	{
		gl.enable(gl.DITHER);
	}

	if (!scissorTest)
	{
		gl.disable(gl.SCISSOR_TEST);
	}

	gl.bindFramebuffer(targetEnum, framebuffer);
}

// --- diagnostic: does the page draw inside its XR frame callbacks, or later (e.g. from window rAF)? ---

let insideHostFrame = false;
let drawsInside = 0;
let drawsOutside = 0;
let drawsWrapped: WebGLRenderingContext | WebGL2RenderingContext | null = null;

function wrapDrawCalls(gl: WebGLRenderingContext | WebGL2RenderingContext): void
{
	if (drawsWrapped === gl)
	{
		return;
	}

	drawsWrapped = gl;
	const target = gl as unknown as Record<string, (...args: unknown[]) => unknown>;
	for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "drawRangeElements", "clear"])
	{
		const original = target[name];
		if (typeof original !== "function")
		{
			continue;
		}

		target[name] = function (this: unknown, ...args: unknown[])
		{
			if (insideHostFrame)
			{
				drawsInside++;
			}

			else
			{
				drawsOutside++;
			}

			return original.apply(this, args);
		};
	}
}

// --- frame driver: one page XR frame per OpenXR frame, with that frame's predicted views ---

const hostFrame: XRHostFrame = {
	predictedDisplayTime: 0,
	shouldRender: true,
	viewCount: 2,
	views: new Float32Array(2 * HOST_VIEW_STRIDE),
	localPose: new Float32Array([0, 0, 0, 0, 0, 0, 1]),
	baseIsStage: false,
	colorTexture: 1,
	frameRate: refreshHz,
};

let frames = 0;
let aheadSum = 0;
let runMsSum = 0;
let lastFrameId = 0;
let skippedIds = 0;
let windowStart = performance.now();

bridge.onFrame((json: string) =>
{
	if (!sessionActive || !device.activeSession)
	{
		return;
	}

	const message: FrameMessage = JSON.parse(json);
	(hostFrame.views as Float32Array).set(message.views);
	(hostFrame.localPose as Float32Array).set(message.local);
	hostFrame.baseIsStage = message.stage;

	const start = performance.now();
	hostFrame.predictedDisplayTime = start + message.aheadMs;

	// The layer becomes active during the first frame, so that frame still renders off-screen.
	prepareLayer();
	const layer = baseLayer();
	if (layer)
	{
		wrapDrawCalls(layer.context);
	}

	insideHostFrame = true;
	device.runHostFrame(hostFrame);
	insideHostFrame = false;
	stampFrameId(message.id);

	frames++;
	aheadSum += message.aheadMs;
	runMsSum += performance.now() - start;
	if (lastFrameId !== 0 && message.id > lastFrameId + 1)
	{
		skippedIds += message.id - lastFrameId - 1;
	}

	lastFrameId = message.id;
});

setInterval(() =>
{
	const now = performance.now();
	if (frames > 0)
	{
		const canvas = canvasRestore?.canvas;
		log(`XR frames: ${(frames * 1000 / (now - windowStart)).toFixed(1)}/s from headset poses, views ${aheadSum / frames >= 0 ? "" : "-"}${Math.abs(aheadSum / frames).toFixed(1)} ms ahead on arrival, page frame callbacks avg ${(runMsSum / frames).toFixed(2)} ms, OpenXR frames missed ${skippedIds}; GL draws inside XR callbacks ${drawsInside}, outside ${drawsOutside}; canvas ${canvas ? `${canvas.width}x${canvas.height}` : "?"}`);
	}

	frames = 0;
	drawsInside = 0;
	drawsOutside = 0;
	aheadSum = 0;
	runMsSum = 0;
	skippedIds = 0;
	windowStart = now;
}, 1000);

log(`IWER ${device.version} installed in host mode (protocol ${bridge.version}); document.readyState ${document.readyState}, ${document.scripts.length} scripts in the DOM so far`);

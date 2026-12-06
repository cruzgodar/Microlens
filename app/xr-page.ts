// Runs in the content page's main world before its scripts: installs IWER in host mode as navigator.xr.
//
// Host mode: we decide when XR frames happen and pass the real per-eye poses and FOVs to runHostFrame, which runs
// the page's XR callbacks synchronously. Output: IWER's host layer renders into its own framebuffer; we make the
// layer report framebuffer = null instead, so the page draws straight into its canvas, which we stretch over the
// whole (side-by-side, 2 x eye width) window for Electron to paint. No extra copy.
//
// Each OpenXR frame's view message (pose + FOV per eye, predicted ahead; see FrameMessage) runs one page XR frame.
import { HOST_VIEW_STRIDE, metaQuest3, XRDevice, XRHostInputMode } from "iwer/host";
import type { XRHostBackend, XRHostFrame, XRHostSwapchain, XRHostSwapchainOptions } from "iwer/host";
import { bridgeKey, FrameMessage, Hand, HAND_BUTTONS, MainWorldBridge } from "./protocol";

const bridge = (window as unknown as Record<string, MainWorldBridge>)[bridgeKey];
const { eyeWidth, eyeHeight, refreshHz } = bridge.session;
// The current render size: both eyes side by side, scaled from the recommended size (see applyRenderSize).
let width = eyeWidth * 2;
let height = eyeHeight;

function log(message: string): void
{
	console.log(`[microlens] ${message}`);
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

// Pages restyle their canvas (WILSON sets style.height and friends), which would shrink or move it and put the wrong
// pixels in each eye. Author !important rules beat the page's inline styles.
const canvasAttribute = "data-microlens-xr";
const canvasStyle = document.createElement("style");
canvasStyle.textContent = `canvas[${canvasAttribute}]
{
	position: fixed !important; left: 0 !important; top: 0 !important; right: auto !important; bottom: auto !important;
	width: 100vw !important; height: 100vh !important; min-width: 0 !important; min-height: 0 !important;
	max-width: none !important; max-height: none !important; aspect-ratio: auto !important; object-fit: fill !important;
	margin: 0 !important; padding: 0 !important; border: 0 !important; transform: none !important; filter: none !important;
	clip-path: none !important; mask: none !important; border-radius: 0 !important; outline: none !important;
	box-shadow: none !important; display: block !important; visibility: visible !important; opacity: 1 !important;
	z-index: 2147483647 !important;
}`;
let canvasFixups = 0;

function takeOverCanvas(canvas: HTMLCanvasElement): void
{
	if (canvasRestore?.canvas === canvas)
	{
		return;
	}

	const placeholder = document.createComment("microlens canvas placeholder");
	canvas.parentNode?.insertBefore(placeholder, canvas);
	canvasRestore = { canvas, placeholder, width: canvas.width, height: canvas.height, style: canvas.getAttribute("style") ?? "" };

	// Last child of body, fixed over everything: a parent's transform or display:none can't affect it.
	document.head.appendChild(canvasStyle);
	canvas.setAttribute(canvasAttribute, "");
	document.body.appendChild(canvas);
	canvas.width = width;
	canvas.height = height;
	canvasFixups = 0;
	log(`canvas ${canvasRestore.width}x${canvasRestore.height} taken over: now ${canvas.width}x${canvas.height}, full window`);
}

// Each frame: undo any resize or move the page made since the last one.
let drawingBufferChecked = "";

function keepCanvas(): void
{
	if (!canvasRestore)
	{
		return;
	}

	const { canvas } = canvasRestore;
	const changes: string[] = [];
	if (canvas.width !== width || canvas.height !== height)
	{
		changes.push(`size ${canvas.width}x${canvas.height}`);
		canvas.width = width;
		canvas.height = height;
	}

	if (canvas.parentNode !== document.body || !canvas.hasAttribute(canvasAttribute))
	{
		changes.push("moved or restyled");
		canvas.setAttribute(canvasAttribute, "");
		document.body.appendChild(canvas);
	}

	if (!canvasStyle.isConnected)
	{
		changes.push("style removed");
		document.head.appendChild(canvasStyle);
	}

	if (changes.length > 0 && canvasFixups++ < 5)
	{
		log(`the page changed the canvas (${changes.join(", ")}); put back`);
	}

	// Chromium caps a WebGL drawing buffer's area and scales a larger canvas, which breaks the frame id tag.
	const gl = baseLayer()?.context;
	const drawing = gl ? `${gl.drawingBufferWidth}x${gl.drawingBufferHeight}` : "";
	if (gl && drawing !== drawingBufferChecked)
	{
		drawingBufferChecked = drawing;
		if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height)
		{
			log(`WARNING: WebGL drawing buffer is ${drawing}, smaller than the ${width}x${height} canvas (Chromium's size limit); frames can't be matched to their poses. Use a lower --resolution-scale.`);
		}
	}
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
	canvas.removeAttribute(canvasAttribute);
	canvasStyle.remove();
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

// --- resolution scale ---

// IWER creates the session's swapchain once (from the first layer) and copies its size into each new layer, so the
// size of later layers (WILSON's "VR Quality" slider builds a new layer) is set by resizing this object first.
let swapchain: XRHostSwapchain | null = null;

// force: the window is at the browsing size (session start), so resize it even if the render size is unchanged.
function applyRenderSize(pageScale: number, force = false): void
{
	const requested = pageScale > 0 ? pageScale : 1;
	// The swapchain is max(1, Microlens scale) times the recommended size.
	const scale = Math.min(Math.max(1, bridge.renderScale), Math.max(0.1, requested * bridge.renderScale));
	const eye = Math.round(eyeWidth * scale);
	const newWidth = eye * 2;
	const newHeight = Math.round(eyeHeight * scale);
	if (swapchain)
	{
		swapchain.width = newWidth;
		swapchain.height = newHeight;
	}

	if (newWidth === width && newHeight === height && !force)
	{
		return;
	}

	width = newWidth;
	height = newHeight;
	log(`render size ${eye}x${height} per eye: ${Math.round(scale * 100)}% of ${eyeWidth}x${eyeHeight} (page scale ${requested}, Microlens scale ${bridge.renderScale})`);
	if (canvasRestore)
	{
		canvasRestore.canvas.width = width;
		canvasRestore.canvas.height = height;
	}

	bridge.resize(width, height);
}

const backend: XRHostBackend = {
	beginSwapchain(options: XRHostSwapchainOptions): XRHostSwapchain
	{
		applyRenderSize(options.scale, true);
		log(`beginSwapchain: arraySize ${options.arraySize}, scale ${options.scale}, format 0x${options.format.toString(16)} -> ${width}x${height} side by side, ${refreshHz.toFixed(1)} Hz`);
		// No rate list: the headset's rate can change after this (see FrameMessage.hz), and only it picks the rate.
		swapchain = { width, height, arraySize: 1, rate: refreshHz, rates: [], hasStage: false };
		return swapchain;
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
		console.error(`[microlens] IWER ${source} error:`, error);
	},
};

// --- device ---

const device = new XRDevice(
	{ ...metaQuest3, supportedSessionModes: ["inline", "immersive-vr"] },
	{ host: backend, stereoEnabled: true },
);
device.installRuntime({ forceInstall: true });

// A new layer's framebufferScaleFactor resizes the shared swapchain before IWER's constructor copies its size.
type LayerConstructor = new (session: XRSession, context: WebGLRenderingContext | WebGL2RenderingContext, init?: XRWebGLLayerInit) => object;
const layerGlobal = window as unknown as { XRWebGLLayer: LayerConstructor };
const IwerLayer = layerGlobal.XRWebGLLayer;
layerGlobal.XRWebGLLayer = class extends IwerLayer
{
	constructor(session: XRSession, context: WebGLRenderingContext | WebGL2RenderingContext, init?: XRWebGLLayerInit)
	{
		if (swapchain)
		{
			applyRenderSize(init?.framebufferScaleFactor ?? 1);
		}

		super(session, context, init);
	}
};

// The shell's Exit VR button (main runs this in the page).
Object.defineProperty(window, Symbol.for("microlens.exitXR"), {
	value: () =>
	{
		const session = device.activeSession;
		if (session)
		{
			log("Exit VR from the shell");
			session.end().catch((error: unknown) => log(`ending the session failed: ${String(error)}`));
		}
	},
});

// --- controllers: the addon's OpenXR action state, written into IWER's host input before each frame ---

const hostInput = device.enableHostInput({
	onHaptic: (handedness, intensity, durationMs) =>
	{
		bridge.haptic(handedness, intensity, durationMs);
	},
});

function applyHands(hands: number[][] | undefined): void
{
	for (let h = 0; h < 2; h++)
	{
		const data = hands?.[h];
		const state = h === 0 ? hostInput.left : hostInput.right;
		if (!data || data[Hand.active] !== 1)
		{
			state.mode = XRHostInputMode.None;
			continue;
		}

		state.mode = XRHostInputMode.Controller;
		state.gripValid = data[Hand.gripValid] === 1;
		state.targetRayValid = data[Hand.aimValid] === 1;
		for (let i = 0; i < 7; i++)
		{
			state.grip[i] = data[Hand.grip + i];
			state.targetRay[i] = data[Hand.aim + i];
		}

		const pressed = data[Hand.pressed];
		const touched = data[Hand.touched];
		for (let i = 0; i < HAND_BUTTONS; i++)
		{
			state.buttonValues[i] = data[Hand.values + i];
			state.buttonPressed[i] = (pressed >> i) & 1;
			state.buttonTouched[i] = (touched >> i) & 1;
		}

		// WebXR gamepads: thumbstick up is -1.
		state.axes[0] = 0;
		state.axes[1] = 0;
		state.axes[2] = data[Hand.thumbX];
		state.axes[3] = -data[Hand.thumbY];
	}
}

function describeSource(source: XRInputSource): string
{
	return `${source.handedness} ${source.targetRayMode} [${source.profiles.join(", ")}]${source.gamepad ? `, gamepad ${source.gamepad.buttons.length} buttons ${source.gamepad.axes.length} axes` : ""}`;
}

function watchInput(session: XRSession): void
{
	session.addEventListener("inputsourceschange", (event) =>
	{
		const e = event as XRInputSourcesChangeEvent;
		for (const source of e.added)
		{
			log(`input source added: ${describeSource(source)}`);
		}

		for (const source of e.removed)
		{
			log(`input source removed: ${describeSource(source)}`);
		}
	});

	for (const type of ["selectstart", "select", "selectend", "squeezestart", "squeeze", "squeezeend"])
	{
		session.addEventListener(type, (event) =>
		{
			log(`${type} (${(event as XRInputSourceEvent).inputSource.handedness})`);
		});
	}
}

// Every layer renders into its canvas's default framebuffer (patched on the prototype so the first frame does too).
Object.defineProperty(IwerLayer.prototype, "framebuffer", {
	get: () => null,
	configurable: true,
});

let sessionActive = false;
let layerPatched: HostLayer | null = null;

function onSessionStarted(session: XRSession, mode: string): void
{
	sessionActive = true;
	session.addEventListener("end", () => onSessionEnded("session end event"));
	watchInput(session);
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
	swapchain = null;
	restoreCanvas();
	// Back to the browsing size (0 x 0: main's choice).
	bridge.resize(0, 0);

	bridge.xrState("ended", detail);
}

// The page's own window is hidden (it renders offscreen), so its dialogs are shown on the browser window instead.
window.alert = (text?: unknown) =>
{
	bridge.dialog({ kind: "alert", text: text === undefined ? "" : String(text) });
};
window.confirm = (text?: unknown) => bridge.dialog({ kind: "confirm", text: text === undefined ? "" : String(text) }) === true;
window.prompt = (text?: unknown, defaultValue?: unknown) =>
{
	const reply = bridge.dialog({ kind: "prompt", text: text === undefined ? "" : String(text), defaultValue: defaultValue === undefined ? "" : String(defaultValue) });
	return typeof reply === "string" ? reply : null;
};

// Wheel listeners. Those that may cancel the scroll are tracked, so main lets the page handle scrolls over them (a
// canvas that zooms, say) instead of swiping or rubber-banding. As in Chromium, listeners on the window, document and
// body are passive unless they say otherwise; elsewhere they aren't unless they say so. Listeners below the body only
// run for scrolls latched to them (see below), so they're wrapped.
const wheelTypes = new Set(["wheel", "mousewheel", "DOMMouseScroll"]);
const wheelListeners = new WeakMap<EventTarget, Set<string>>();
const wrappedListeners = new WeakMap<EventTarget, Map<string, EventListener>>();
const listenerIds = new WeakMap<object, number>();
let nextListenerId = 1;
// Whether the current scroll is latched to a listener below the body (set before any of them runs).
let latchedToHandler = false;

function listenerKey(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): string
{
	if (!listenerIds.has(listener))
	{
		listenerIds.set(listener, nextListenerId++);
	}

	const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
	return `${type}:${listenerIds.get(listener)}:${capture}`;
}

function isDocumentLevel(target: EventTarget): boolean
{
	return target === window || target === document || target === document.documentElement || target === document.body;
}

const addEventListener = EventTarget.prototype.addEventListener;
const removeEventListener = EventTarget.prototype.removeEventListener;
EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions)
{
	if (!listener || !wheelTypes.has(type))
	{
		return addEventListener.call(this, type, listener, options);
	}

	const signal = typeof options === "object" ? options.signal : undefined;
	if (signal?.aborted)
	{
		return undefined;
	}

	const key = listenerKey(type, listener, options);
	const documentLevel = isDocumentLevel(this);
	const once = typeof options === "object" && Boolean(options.once);
	const passive = typeof options === "object" ? options.passive : undefined;
	if (documentLevel ? passive === false : passive !== true)
	{
		let keys = wheelListeners.get(this);
		if (!keys)
		{
			keys = new Set();
			wheelListeners.set(this, keys);
		}

		keys.add(key);
	}

	const target = this;
	// The document level's listeners hear every scroll, so they're only wrapped to keep track of once.
	if (documentLevel && !once)
	{
		signal?.addEventListener("abort", () => wheelListeners.get(target)?.delete(key), { once: true });
		return addEventListener.call(this, type, listener, options);
	}

	let wrappers = wrappedListeners.get(this);
	if (!wrappers)
	{
		wrappers = new Map();
		wrappedListeners.set(this, wrappers);
	}

	if (wrappers.has(key))
	{
		return undefined;
	}

	// once and signal are handled here rather than by the browser: a wrapper skipped while unlatched isn't used up,
	// and a removed one is forgotten (else adding it again would do nothing).
	const wrapperMap = wrappers;
	const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
	const wrapper = function (this: unknown, event: Event)
	{
		if (!documentLevel && !latchedToHandler)
		{
			return;
		}

		if (once)
		{
			forget();
		}

		return typeof listener === "function" ? listener.call(this, event) : listener.handleEvent(event);
	};
	function forget(): void
	{
		wrapperMap.delete(key);
		wheelListeners.get(target)?.delete(key);
		removeEventListener.call(target, type, wrapper, capture);
	}

	wrappers.set(key, wrapper);
	signal?.addEventListener("abort", forget, { once: true });
	return addEventListener.call(this, type, wrapper, typeof options === "object" ? { capture, passive } : options);
};

EventTarget.prototype.removeEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions)
{
	if (listener && wheelTypes.has(type))
	{
		const key = listenerKey(type, listener, options);
		wheelListeners.get(this)?.delete(key);
		const wrapper = wrappedListeners.get(this)?.get(key);
		if (wrapper)
		{
			wrappedListeners.get(this)?.delete(key);
			return removeEventListener.call(this, type, wrapper, options);
		}
	}

	return removeEventListener.call(this, type, listener, options);
};

function handlesWheel(target: EventTarget): boolean
{
	return (wheelListeners.get(target)?.size ?? 0) > 0 || (target instanceof HTMLElement && target !== document.body && typeof target.onwheel === "function");
}

// Latching. The window, document, root and body's listeners see every scroll (a page that scrolls itself). Anything
// else's only see a scroll that started over it while the page was still, as wheel events latch to their target in
// Safari: a scroll already going on (the page moving, or a sequence of wheel events) carries on as a scroll, and those
// listeners don't hear of it. Forwarded wheel events carry no gesture phases, so a sequence is wheel events
// less than 150 ms apart, and the page is moving if anything scrolled in the last 150 ms.
const sequenceGap = 150;
let lastWheel = -Infinity;
let lastScroll = -Infinity;
// Whether the latched listeners may cancel the scroll.
let latchedCancelable = false;
let pointerX = -1;
let pointerY = -1;

// From a node up: whether elements below the body have any wheel listeners, or ones that may cancel the scroll, and
// whether the document level has ones that may.
function wheelHandlers(from: Node | null): { anyElement: boolean; element: boolean; document: boolean }
{
	const found = { anyElement: false, element: false, document: handlesWheel(window) };
	for (let node: Node | null = from; node; node = node.parentNode ?? (node instanceof ShadowRoot ? node.host : null))
	{
		if (isDocumentLevel(node))
		{
			found.document ||= handlesWheel(node);
			continue;
		}

		found.element ||= handlesWheel(node);
		found.anyElement ||= found.element || (wrappedListeners.get(node)?.size ?? 0) > 0;
	}

	return found;
}

// The node under the mouse, from the last mouse or wheel event; looked up again (a layout) only once something
// scrolled under it.
let pointerTarget: Node | null = null;

function pointed(): Node | null
{
	if (!pointerTarget && pointerX >= 0)
	{
		pointerTarget = document.elementFromPoint(pointerX, pointerY);
	}

	return pointerTarget;
}

function eventTarget(event: Event): Node | null
{
	const target = event.composedPath()[0];
	return target instanceof Node ? target : null;
}

// What main hears: whether the page itself takes scrolls under the mouse now (so no swipes or rubber-banding there).
let wheelHandled = false;
let reportTimer = 0;

function reportWheelHandled(): void
{
	const now = performance.now();
	const handlers = wheelHandlers(pointed());
	const handled = handlers.document || (now - lastWheel < sequenceGap ? latchedCancelable : handlers.element && now - lastScroll >= sequenceGap);
	if (handled !== wheelHandled)
	{
		wheelHandled = handled;
		bridge.wheelHandled(handled);
	}

	// Again once the sequence and the page's movement are over.
	clearTimeout(reportTimer);
	const until = Math.max(lastWheel, lastScroll) + sequenceGap - now;
	if (until > 0)
	{
		reportTimer = window.setTimeout(reportWheelHandled, until + 10);
	}
}

// First of all wheel listeners (this runs before the page's scripts): it latches each sequence before the page's run.
addEventListener.call(window, "wheel", (event: Event) =>
{
	const wheel = event as WheelEvent;
	const now = performance.now();
	pointerX = wheel.clientX;
	pointerY = wheel.clientY;
	pointerTarget = eventTarget(wheel);
	if (now - lastWheel >= sequenceGap)
	{
		const handlers = wheelHandlers(wheel.target as Node);
		const still = now - lastScroll >= sequenceGap;
		latchedToHandler = handlers.anyElement && still;
		latchedCancelable = handlers.element && still;
	}

	lastWheel = now;
	reportWheelHandled();
}, { capture: true, passive: true });

addEventListener.call(window, "scroll", () =>
{
	lastScroll = performance.now();
	pointerTarget = null;
	reportWheelHandled();
}, { capture: true, passive: true });

// Mouse moves are reported once a frame, and only when the mouse is over another node.
let moveQueued = false;
addEventListener.call(window, "mousemove", (event: Event) =>
{
	pointerX = (event as MouseEvent).clientX;
	pointerY = (event as MouseEvent).clientY;
	const target = eventTarget(event);
	if (target !== pointerTarget && !moveQueued)
	{
		moveQueued = true;
		requestAnimationFrame(() =>
		{
			moveQueued = false;
			reportWheelHandled();
		});
	}

	pointerTarget = target;
}, { capture: true, passive: true });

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
	// Rejected when VR can't start, after Microlens's alert says why (nothing about the page has changed yet).
	if (mode !== "inline" && !await bridge.prepareVr())
	{
		log(`requestSession(${mode}) rejected: the headset isn't ready`);
		throw new DOMException("The headset isn't ready.", "NotAllowedError");
	}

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
let stamping = false;
let drawsInside = 0;
let drawsOutside = 0;
let callsThisFrame = 0; // clears and draws inside the current XR frame
let drawsThisFrame = 0; // draws (not clears) inside the current XR frame
let framesWithoutGl = 0;
let framesClearOnly = 0;
let emptyFramesLogged = 0;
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
			if (stamping)
			{
				// our own tag clears
			}

			else if (insideHostFrame)
			{
				drawsInside++;
				callsThisFrame++;
				if (name !== "clear")
				{
					drawsThisFrame++;
				}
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
	hostFrame.frameRate = message.hz > 0 ? message.hz : refreshHz;
	applyHands(message.hands);

	const start = performance.now();
	hostFrame.predictedDisplayTime = start + message.aheadMs;

	// The layer becomes active during the first frame, so that frame still renders off-screen.
	prepareLayer();
	keepCanvas();
	const layer = baseLayer();
	if (layer)
	{
		wrapDrawCalls(layer.context);
	}

	callsThisFrame = 0;
	drawsThisFrame = 0;
	insideHostFrame = true;
	device.runHostFrame(hostFrame);
	insideHostFrame = false;

	// A frame the page didn't draw in must not be presented: with preserveDrawingBuffer false, the stamp alone would
	// put a cleared (black) canvas on screen. Unstamped, the canvas keeps showing the last frame.
	if (callsThisFrame === 0)
	{
		framesWithoutGl++;
		if (layer && emptyFramesLogged++ < 10)
		{
			log(`XR frame ${message.id}: the page made no GL calls; not stamped, so the previous frame stays on screen`);
		}
	}

	else
	{
		if (drawsThisFrame === 0)
		{
			framesClearOnly++;
			if (emptyFramesLogged++ < 10)
			{
				log(`XR frame ${message.id}: the page cleared but drew nothing (this frame will be blank)`);
			}
		}

		stamping = true;
		stampFrameId(message.id);
		stamping = false;
	}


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
		const problems: string[] = [];
		if (canvas)
		{
			const rect = canvas.getBoundingClientRect();
			// Within a CSS pixel: at page zoom 2 an odd window height is a fractional viewport (innerHeight rounds down).
			const off = (a: number, b: number) => Math.abs(a - b) > 1;
			if (off(rect.left, 0) || off(rect.top, 0) || off(rect.width, window.innerWidth) || off(rect.height, window.innerHeight))
			{
				problems.push(`canvas shown at ${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}, not full window`);
			}

			// The frame id tag lives in the bottom-left corner, so something covering or clipping it breaks pose matching.
			const corner = document.elementFromPoint(1, window.innerHeight - 1);
			if (corner !== canvas)
			{
				problems.push(`bottom-left corner shows ${corner ? corner.tagName.toLowerCase() + (corner.id ? "#" + corner.id : "") : "nothing"}, not the canvas`);
			}
		}

		if (drawsOutside > 0)
		{
			problems.push(`${drawsOutside} GL draws outside XR callbacks`);
		}

		if (framesWithoutGl > 0 || framesClearOnly > 0)
		{
			problems.push(`${framesWithoutGl} XR frames without GL calls, ${framesClearOnly} cleared but not drawn`);
		}

		log(`XR frames: ${(frames * 1000 / (now - windowStart)).toFixed(1)}/s from headset poses, views ${aheadSum / frames >= 0 ? "" : "-"}${Math.abs(aheadSum / frames).toFixed(1)} ms ahead on arrival, page frame callbacks avg ${(runMsSum / frames).toFixed(2)} ms, frame ids skipped (held back or missed) ${skippedIds}${problems.length ? "; WARNING: " + problems.join("; ") : ""}`);
	}

	frames = 0;
	drawsInside = 0;
	drawsOutside = 0;
	framesWithoutGl = 0;
	framesClearOnly = 0;
	aheadSum = 0;
	runMsSum = 0;
	skippedIds = 0;
	windowStart = now;
}, 1000);

log(`IWER ${device.version} installed in host mode (protocol ${bridge.version}); document.readyState ${document.readyState}, ${document.scripts.length} scripts in the DOM so far`);

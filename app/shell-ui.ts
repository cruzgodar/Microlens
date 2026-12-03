// The browser window's toolbar, and input over the page area. The page itself is a native layer over #page (see
// native/src/page_view.mm), so mouse and keyboard events land here and are forwarded to the hidden page.
import type { ShellBridge, ShellInputEvent, ShellState } from "./shell-protocol";

const shell = (window as unknown as { tidepoolShell: ShellBridge }).tidepoolShell;

function $<T extends HTMLElement>(id: string): T
{
	return document.getElementById(id) as T;
}

const urlInput = $<HTMLInputElement>("url");
const recent = $<HTMLDataListElement>("recent");
const back = $<HTMLButtonElement>("back");
const forward = $<HTMLButtonElement>("forward");
const headset = $<HTMLSpanElement>("headset");
const page = $<HTMLDivElement>("page");
const placeholder = $<HTMLDivElement>("placeholder");
const exitVr = $<HTMLButtonElement>("exit-vr");

// Mouse input goes to the page only while it's laid out for the window (not while waiting or in VR, when the window
// keeps showing the last frame from before VR). Keys have no position, so they go whenever there's a page.
let pageLive = false;
let pageExists = false;

// --- toolbar ---

$<HTMLFormElement>("nav").addEventListener("submit", (event) =>
{
	event.preventDefault();
	const url = urlInput.value.trim();
	if (url)
	{
		shell.navigate(url);
		urlInput.blur();
		page.focus();
	}
});

back.addEventListener("click", () => shell.back());
forward.addEventListener("click", () => shell.forward());
$<HTMLButtonElement>("reload").addEventListener("click", () => shell.reload());
exitVr.addEventListener("click", () => shell.exitVr());

urlInput.addEventListener("focus", () => urlInput.select());
urlInput.addEventListener("keydown", (event) =>
{
	if (event.key === "Escape")
	{
		urlInput.blur();
		page.focus();
	}
});

shell.onFocusUrl(() =>
{
	urlInput.focus();
	urlInput.select();
});

shell.onState((state: ShellState) =>
{
	if (document.activeElement !== urlInput)
	{
		urlInput.value = state.url;
	}

	document.title = state.title ? `${state.title} — Tidepool` : "Tidepool";
	back.disabled = !state.canGoBack;
	forward.disabled = !state.canGoForward;

	headset.textContent = `headset ${state.headset.toLowerCase()}`;
	headset.className = state.headset === "FOCUSED" ? "on" : state.headset === "VISIBLE" || state.headset === "SYNCHRONIZED" ? "warn" : "";

	pageExists = !state.waiting;
	pageLive = pageExists && !state.pageInXr;
	placeholder.hidden = !state.waiting;
	exitVr.hidden = !state.pageInXr;

	recent.replaceChildren(...state.recentUrls.map((url) =>
	{
		const option = document.createElement("option");
		option.value = url;
		return option;
	}));
});

shell.onCursor((cursor) =>
{
	page.style.cursor = cursor;
});

// --- page area ---

function sendArea(): void
{
	const r = page.getBoundingClientRect();
	shell.pageArea({ x: r.left, y: r.top, width: r.width, height: r.height, scale: window.devicePixelRatio });
}

new ResizeObserver(sendArea).observe(page);
// Moving to a display with another scale factor.
matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener("change", function onChange()
{
	sendArea();
	matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener("change", onChange, { once: true });
}, { once: true });

page.addEventListener("focus", () => shell.pageFocus(true));
page.addEventListener("blur", () => shell.pageFocus(false));

function modifiers(event: MouseEvent | KeyboardEvent): string[]
{
	const list: string[] = [];
	if (event.shiftKey)
	{
		list.push("shift");
	}

	if (event.ctrlKey)
	{
		list.push("control");
	}

	if (event.altKey)
	{
		list.push("alt");
	}

	if (event.metaKey)
	{
		list.push("meta");
	}

	if (event instanceof MouseEvent)
	{
		if (event.buttons & 1)
		{
			list.push("leftButtonDown");
		}

		if (event.buttons & 2)
		{
			list.push("rightButtonDown");
		}

		if (event.buttons & 4)
		{
			list.push("middleButtonDown");
		}
	}

	return list;
}

const buttons = ["left", "middle", "right"] as const;

function sendMouse(type: ShellInputEvent["type"], event: MouseEvent): void
{
	if (!pageLive)
	{
		return;
	}

	const r = page.getBoundingClientRect();
	shell.input({
		type,
		x: event.clientX - r.left,
		y: event.clientY - r.top,
		button: buttons[event.button] ?? "left",
		clickCount: Math.max(1, event.detail),
		modifiers: modifiers(event),
	});
}

// Keep receiving moves and the release while dragging outside the page area.
page.addEventListener("pointerdown", (event) => page.setPointerCapture(event.pointerId));
page.addEventListener("mousedown", (event) =>
{
	event.preventDefault();
	page.focus();
	sendMouse("mouseDown", event);
});
page.addEventListener("mouseup", (event) => sendMouse("mouseUp", event));
page.addEventListener("mousemove", (event) => sendMouse("mouseMove", event));
page.addEventListener("mouseenter", (event) => sendMouse("mouseEnter", event));
page.addEventListener("mouseleave", (event) => sendMouse("mouseLeave", event));
page.addEventListener("contextmenu", (event) => event.preventDefault());
page.addEventListener("wheel", (event) =>
{
	event.preventDefault();
	if (!pageLive)
	{
		return;
	}

	const r = page.getBoundingClientRect();
	// DOM deltas are positive when scrolling down; Chromium's wheel events the other way.
	shell.input({ type: "mouseWheel", x: event.clientX - r.left, y: event.clientY - r.top, deltaX: -event.deltaX, deltaY: -event.deltaY, modifiers: modifiers(event) });
}, { passive: false });

// KeyboardEvent.key to Electron accelerator key names; single characters pass through.
const keyNames: Record<string, string> = {
	ArrowUp: "Up",
	ArrowDown: "Down",
	ArrowLeft: "Left",
	ArrowRight: "Right",
	" ": "Space",
	"+": "Plus",
	Enter: "Enter",
	Escape: "Escape",
	Backspace: "Backspace",
	Delete: "Delete",
	Tab: "Tab",
	Home: "Home",
	End: "End",
	PageUp: "PageUp",
	PageDown: "PageDown",
	Insert: "Insert",
	Shift: "Shift",
	Control: "Control",
	Alt: "Alt",
	Meta: "Meta",
	CapsLock: "Capslock",
};

function keyName(key: string): string | null
{
	if (keyNames[key])
	{
		return keyNames[key];
	}

	if (key.length === 1 || /^F\d{1,2}$/.test(key))
	{
		return key;
	}

	return null;
}

page.addEventListener("keydown", (event) =>
{
	if (!pageExists)
	{
		return;
	}

	event.preventDefault();
	const name = keyName(event.key);
	if (name)
	{
		shell.input({ type: "keyDown", keyCode: name, modifiers: modifiers(event) });
	}

	if (event.key.length === 1 && !event.ctrlKey && !event.metaKey)
	{
		shell.input({ type: "char", keyCode: event.key, modifiers: modifiers(event) });
	}

	else if (event.key === "Enter")
	{
		shell.input({ type: "char", keyCode: "\r", modifiers: modifiers(event) });
	}
});

page.addEventListener("keyup", (event) =>
{
	const name = keyName(event.key);
	if (pageExists && name)
	{
		event.preventDefault();
		shell.input({ type: "keyUp", keyCode: name, modifiers: modifiers(event) });
	}
});

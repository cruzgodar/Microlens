// The browser window's toolbar, and input over the page area. The page itself is a native layer over #page (see
// native/src/page_view.mm), so mouse and keyboard events land here and are forwarded to the hidden page.
import type { GlassRect, ShellBridge, ShellInputEvent, ShellState } from "./shell-protocol";

const shell = (window as unknown as { tidepoolShell: ShellBridge }).tidepoolShell;

function $<T extends HTMLElement>(id: string): T
{
	return document.getElementById(id) as T;
}

const nav = $<HTMLFormElement>("nav");
const urlInput = $<HTMLInputElement>("url");
const suggestionList = $<HTMLDivElement>("suggestions");
const progress = $<HTMLDivElement>("progress");
const back = $<HTMLButtonElement>("back");
const forward = $<HTMLButtonElement>("forward");
const status = $<HTMLButtonElement>("status");
const page = $<HTMLDivElement>("page");
const placeholder = $<HTMLDivElement>("placeholder");
const exitVr = $<HTMLButtonElement>("exit-vr");

// Mouse input goes to the page only while it's laid out for the window (not while waiting or in VR, when the window
// mirrors the left eye). Keys have no position, so they go whenever there's a page.
let pageLive = false;
let pageExists = false;
let currentUrl = "";
let recentUrls: string[] = [];
let link: ShellState["link"] = "starting";

// --- toolbar ---

// How a URL reads in the toolbar: no http(s) scheme or trailing slash.
function displayUrl(url: string): string
{
	return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

// Unfocused, the URL field shows just the site (or the file's name), like Safari.
function shortUrl(url: string): string
{
	try
	{
		const parsed = new URL(url);
		if (parsed.protocol === "file:")
		{
			return decodeURIComponent(parsed.pathname.split("/").pop() || parsed.pathname);
		}

		return parsed.host.replace(/^www\./, "") || url;
	}

	catch
	{
		return url;
	}
}

function showUrl(): void
{
	urlInput.value = document.activeElement === urlInput ? currentUrl : shortUrl(currentUrl);
}

function go(url: string): void
{
	hideSuggestions();
	shell.navigate(url);
	urlInput.blur();
	page.focus();
}

// Suggestions: recent URLs matching what's typed, best first. The first is selected, so Enter goes to it; after a
// deletion none is, so Enter goes to what's typed (as Safari's inline completion does). Arrow keys move the selection.
let suggestions: string[] = [];
let selected = -1;

function matchRank(url: string, query: string): number
{
	const text = displayUrl(url).toLowerCase();
	if (text === query)
	{
		return 0;
	}

	if (text.startsWith(query) || text.replace(/^www\./, "").startsWith(query))
	{
		return 1;
	}

	if (text.split(/[./?#=&_-]/).some((part) => part.startsWith(query)))
	{
		return 2;
	}

	return text.includes(query) ? 3 : -1;
}

function updateSuggestions(selectFirst: boolean): void
{
	const query = urlInput.value.trim().toLowerCase();
	suggestions = !query ? [] : recentUrls
		.map((url, order) => ({ url, order, rank: matchRank(url, query) }))
		.filter((match) => match.rank >= 0)
		.sort((a, b) => a.rank - b.rank || a.order - b.order)
		.slice(0, 8)
		.map((match) => match.url);
	selected = selectFirst && suggestions.length > 0 ? 0 : -1;
	renderSuggestions();
}

function renderSuggestions(): void
{
	const query = urlInput.value.trim().toLowerCase();
	suggestionList.replaceChildren(...suggestions.map((url, i) =>
	{
		const row = document.createElement("div");
		row.className = i === selected ? "suggestion selected" : "suggestion";
		const text = displayUrl(url);
		const at = text.toLowerCase().indexOf(query);
		if (at >= 0 && query)
		{
			const bold = document.createElement("b");
			bold.textContent = text.slice(at, at + query.length);
			row.append(text.slice(0, at), bold, text.slice(at + query.length));
		}

		else
		{
			row.textContent = text;
		}

		row.addEventListener("mousedown", (event) =>
		{
			event.preventDefault();
			go(url);
		});
		row.addEventListener("mousemove", () =>
		{
			if (selected !== i)
			{
				selected = i;
				renderSuggestions();
			}
		});
		return row;
	}));
	suggestionList.hidden = suggestions.length === 0;
}

function hideSuggestions(): void
{
	suggestions = [];
	selected = -1;
	suggestionList.hidden = true;
}

nav.addEventListener("submit", (event) =>
{
	event.preventDefault();
	const url = selected >= 0 ? suggestions[selected] : urlInput.value.trim();
	if (url)
	{
		go(url);
	}
});

urlInput.addEventListener("input", (event) =>
{
	updateSuggestions(!(event as InputEvent).inputType?.startsWith("delete"));
});

urlInput.addEventListener("focus", () =>
{
	nav.classList.add("focused");
	urlInput.value = currentUrl;
	urlInput.select();
	syncGlass();
});

urlInput.addEventListener("blur", () =>
{
	nav.classList.remove("focused");
	hideSuggestions();
	showUrl();
});

urlInput.addEventListener("keydown", (event) =>
{
	if (event.key === "ArrowDown" || event.key === "ArrowUp")
	{
		if (suggestions.length > 0)
		{
			event.preventDefault();
			// -1 (what's typed) sits before the first.
			const count = suggestions.length + 1;
			selected = (selected + 1 + (event.key === "ArrowDown" ? 1 : -1) + count) % count - 1;
			renderSuggestions();
		}
	}

	else if (event.key === "Escape")
	{
		if (!suggestionList.hidden)
		{
			hideSuggestions();
		}

		else
		{
			urlInput.blur();
			page.focus();
		}
	}
});

back.addEventListener("click", () => shell.back());
forward.addEventListener("click", () => shell.forward());
$<HTMLButtonElement>("reload").addEventListener("click", () => shell.reload());
exitVr.addEventListener("click", () => shell.exitVr());
status.addEventListener("click", () =>
{
	if (link === "unavailable")
	{
		shell.connectHeadset();
	}
});

// Toolbar buttons don't keep focus (keys go back to the page).
for (const button of document.querySelectorAll<HTMLButtonElement>("#toolbar button"))
{
	button.addEventListener("mousedown", (event) => event.preventDefault());
}

shell.onFocusUrl(() =>
{
	urlInput.focus();
	urlInput.select();
});

const statusLabels: Record<ShellState["link"], string> = {
	off: "No headset",
	starting: "Starting WiVRn…",
	connecting: "Connecting…",
	connected: "Headset ready",
	unavailable: "Headset not connected",
};

shell.onState((state: ShellState) =>
{
	currentUrl = state.url;
	recentUrls = state.recentUrls;
	if (document.activeElement !== urlInput)
	{
		showUrl();
	}

	document.title = state.title ? `${state.title} — Tidepool` : "Tidepool";
	back.disabled = !state.canGoBack;
	forward.disabled = !state.canGoForward;
	progress.hidden = !state.loading;

	link = state.link;
	status.textContent = statusLabels[state.link];
	status.className = `capsule ${state.link}${state.link === "unavailable" ? " clickable" : ""}`;
	status.title = state.link === "unavailable" ? "Click to start WiVRn and the headset's WiVRn client again" : `OpenXR: ${state.headset.toLowerCase()}`;

	pageExists = !state.waiting;
	pageLive = pageExists && !state.pageInXr;
	placeholder.hidden = !state.waiting;
	exitVr.hidden = !state.pageInXr;
	status.hidden = state.pageInXr;

	document.body.classList.toggle("glass", state.glass);
	syncGlass();
});

shell.onCursor((cursor) =>
{
	page.style.cursor = cursor;
});

// The native glass behind each visible capsule, sent whenever the layout changes.
let lastGlass = "";
let glassQueued = false;

function syncGlass(): void
{
	if (glassQueued)
	{
		return;
	}

	glassQueued = true;
	requestAnimationFrame(() =>
	{
		glassQueued = false;
		const rects: GlassRect[] = [];
		for (const capsule of document.querySelectorAll<HTMLElement>(".capsule"))
		{
			const r = capsule.getBoundingClientRect();
			if (!capsule.hidden && r.width > 0)
			{
				rects.push({ x: r.left, y: r.top, width: r.width, height: r.height, radius: r.height / 2, tinted: capsule === exitVr });
			}
		}

		const json = JSON.stringify(rects);
		if (json !== lastGlass)
		{
			lastGlass = json;
			shell.glass(rects);
		}
	});
}

const capsuleObserver = new ResizeObserver(syncGlass);
for (const capsule of document.querySelectorAll<HTMLElement>(".capsule"))
{
	capsuleObserver.observe(capsule);
}

window.addEventListener("resize", syncGlass);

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

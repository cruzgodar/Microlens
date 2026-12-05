// The browser window's toolbar, and input over the page area. The page itself is a native layer over #page (see
// native/src/page_view.mm), so mouse and keyboard events land here and are forwarded to the hidden page.
import type { GlassRect, ShellBridge, ShellInputEvent, ShellState } from "./shell-protocol";

const shell = (window as unknown as { tidepoolShell: ShellBridge }).tidepoolShell;

function $<T extends HTMLElement>(id: string): T
{
	return document.getElementById(id) as T;
}

const nav = $<HTMLFormElement>("nav");
const field = $<HTMLDivElement>("field");
const urlInput = $<HTMLInputElement>("url");
const suggestionList = $<HTMLDivElement>("suggestions");
const progress = $<HTMLDivElement>("progress");
const back = $<HTMLButtonElement>("back");
const forward = $<HTMLButtonElement>("forward");
const status = $<HTMLButtonElement>("status");
const page = $<HTMLDivElement>("page");
const placeholder = $<HTMLDivElement>("placeholder");
const exitVr = $<HTMLButtonElement>("exit-vr");
const favicon = $<HTMLImageElement>("favicon");
const swipeArrow = $<HTMLDivElement>("swipe");
const popover = $<HTMLDivElement>("popover");

// Mouse input goes to the page only while it's laid out for the window (not while waiting or in VR, when the window
// mirrors the left eye). Keys have no position, so they go whenever there's a page.
let pageLive = false;
let pageExists = false;
let currentUrl = "";
let recentUrls: string[] = [];
let link: ShellState["link"] = "starting";
// The page's icon, unless it failed to load.
let faviconUrl = "";
let faviconFailed = "";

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

// Focused, the field shows the URL to edit: without https:// (as Chrome does), and without the slash of a bare host.
function editUrl(url: string): string
{
	return url.replace(/^https:\/\//, "").replace(/^([^/]+)\/$/, "$1");
}

function showUrl(): void
{
	urlInput.value = document.activeElement === urlInput ? editUrl(currentUrl) : shortUrl(currentUrl);
	placeFavicon();
}

function go(url: string): void
{
	hideSuggestions();
	shell.navigate(url);
	urlInput.blur();
	page.focus();
}

// Suggestions: recent URLs matching what's typed, best first. The first is selected, so Enter goes to it, and if it
// starts with what's typed the rest shows after the caret, selected; after a deletion none is, so Enter goes to what's
// typed (as in Safari). Arrow keys move the selection.
let suggestions: string[] = [];
let selected = -1;
// What was typed; the field can show more after it.
let typed = "";

// The rest of the URL after the typed text, if it starts with it (ignoring case, and www.).
function completion(url: string, text: string): string
{
	const full = displayUrl(url);
	for (const candidate of [full, full.replace(/^www\./, "")])
	{
		if (text && candidate.toLowerCase().startsWith(text.toLowerCase()))
		{
			return candidate.slice(text.length);
		}
	}

	return "";
}

// Shows what was typed, then the selected suggestion's completion, selected so typing replaces it.
function showTyped(): void
{
	const url = selected >= 0 ? suggestions[selected] : "";
	const rest = url ? completion(url, typed) : "";
	if (url && !rest && matchRank(url, typed.trim().toLowerCase()) > 0)
	{
		// Chosen with the arrow keys and not starting with what's typed: shows in full.
		urlInput.value = displayUrl(url);
		return;
	}

	urlInput.value = typed + rest;
	urlInput.setSelectionRange(typed.length, typed.length + rest.length);
}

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
	const query = typed.trim().toLowerCase();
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
	const query = typed.trim().toLowerCase();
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
	// The URL as shown when focused goes to exactly that URL.
	const text = urlInput.value.trim();
	const url = selected >= 0 ? suggestions[selected] : text === editUrl(currentUrl) ? currentUrl : text;
	if (url)
	{
		go(url);
	}
});

urlInput.addEventListener("input", (event) =>
{
	const deleting = (event as InputEvent).inputType?.startsWith("delete") ?? false;
	const atEnd = urlInput.selectionStart === urlInput.value.length;
	typed = urlInput.value;
	updateSuggestions(!deleting);
	if (!deleting && atEnd)
	{
		showTyped();
	}
});

// Clicking into the field selects all of it (a click once it has focus places the caret).
urlInput.addEventListener("mousedown", (event) =>
{
	if (document.activeElement !== urlInput)
	{
		event.preventDefault();
		urlInput.focus();
	}
});

// Focusing slides the site from the middle of the field to where it sits in the full URL at the left, and back on
// blur, as in Safari.
const measure = document.createElement("canvas").getContext("2d")!;

function textWidth(text: string): number
{
	measure.font = getComputedStyle(urlInput).font;
	return measure.measureText(text).width;
}

// The left of the field's text box, and its width, in window coordinates.
function textBox(): { left: number; width: number }
{
	const style = getComputedStyle(urlInput);
	const left = parseFloat(style.paddingLeft);
	return {
		left: urlInput.getBoundingClientRect().left + left,
		width: urlInput.clientWidth - left - parseFloat(style.paddingRight),
	};
}

// Where text of this width starts when centered (or at the left, if it doesn't fit).
function centeredOffset(text: string): number
{
	return Math.max(0, (textBox().width - textWidth(text)) / 2);
}

let slideTimer = 0;

// Moves the text from one indent to another, then back to the field's own alignment.
function slide(from: number, to: number): void
{
	window.clearTimeout(slideTimer);
	urlInput.classList.remove("moving");
	urlInput.classList.add("sliding");
	urlInput.style.textIndent = `${from}px`;
	void urlInput.offsetWidth;
	urlInput.classList.add("moving");
	urlInput.style.textIndent = `${to}px`;
	slideTimer = window.setTimeout(() =>
	{
		urlInput.classList.remove("sliding", "moving");
		urlInput.style.textIndent = "";
		placeFavicon();
	}, 320);
}

// The page's icon sits just before the site, like Safari's; the pair is centered (the field's padding makes room).
// Hidden while focused or sliding.
function placeFavicon(): void
{
	const show = Boolean(faviconUrl) && faviconFailed !== faviconUrl && document.activeElement !== urlInput;
	field.classList.toggle("has-favicon", show);
	favicon.hidden = !show || urlInput.classList.contains("sliding");
	if (!favicon.hidden)
	{
		const left = textBox().left + centeredOffset(urlInput.value) - field.getBoundingClientRect().left;
		favicon.style.left = `${left - 22}px`;
	}
}

favicon.addEventListener("error", () =>
{
	faviconFailed = faviconUrl;
	placeFavicon();
});

new ResizeObserver(placeFavicon).observe(field);

// The text slides from where it starts, centered, to the left (and back on blur).
urlInput.addEventListener("focus", () =>
{
	const from = textBox().left + centeredOffset(urlInput.value);
	field.classList.add("focused");
	favicon.hidden = true;
	typed = editUrl(currentUrl);
	urlInput.value = typed;
	urlInput.select();
	urlInput.scrollLeft = 0;
	if (currentUrl)
	{
		slide(from - textBox().left, 0);
	}
});

urlInput.addEventListener("blur", () =>
{
	// Slides only if the URL is still what's shown.
	const from = currentUrl && urlInput.value === editUrl(currentUrl) ? textBox().left - urlInput.scrollLeft : null;
	field.classList.remove("focused");
	hideSuggestions();
	showUrl();
	if (from !== null)
	{
		slide(from - textBox().left, centeredOffset(urlInput.value));
	}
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
			showTyped();
		}
	}

	else if (event.key === "Escape")
	{
		if (!suggestionList.hidden)
		{
			hideSuggestions();
			urlInput.value = typed;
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
	if (link === "present")
	{
		hidePopover();
		shell.connectHeadset();
	}
});

// A note pointing up at the headset status, until it's clicked away or times out.
let popoverTimer = 0;

function showPopover(text: string): void
{
	popover.textContent = text;
	popover.hidden = false;
	placePopover();
	popover.classList.remove("shown");
	void popover.offsetWidth;
	popover.classList.add("shown");
	clearTimeout(popoverTimer);
	popoverTimer = window.setTimeout(hidePopover, 5000);
}

function hidePopover(): void
{
	clearTimeout(popoverTimer);
	popover.hidden = true;
	popover.classList.remove("shown");
}

// Under the status, its arrow at the status's dot, kept inside the window.
function placePopover(): void
{
	if (popover.hidden)
	{
		return;
	}

	const anchor = status.hidden ? exitVr.getBoundingClientRect() : status.getBoundingClientRect();
	const dotX = status.hidden ? anchor.left + anchor.width / 2 : anchor.left + parseFloat(getComputedStyle(status).paddingLeft) + 4;
	const width = popover.offsetWidth;
	const left = Math.max(8, Math.min(window.innerWidth - width - 8, dotX - width / 2));
	popover.style.left = `${left}px`;
	popover.style.top = `${anchor.bottom + 10}px`;
	popover.style.setProperty("--arrow-x", `${dotX - left}px`);
}

shell.onPopover(showPopover);
window.addEventListener("resize", placePopover);
document.addEventListener("mousedown", (event) =>
{
	if (!popover.hidden && event.target !== status)
	{
		hidePopover();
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

// Two-finger swipes (tracked natively): the arrow follows the gesture in from the edge, and turns blue once it goes.
shell.onSwipe((event) =>
{
	if (event.type === "done")
	{
		swipeArrow.hidden = true;
		return;
	}

	if (event.type === "begin")
	{
		swipeArrow.classList.remove("ready");
		swipeArrow.classList.toggle("forward", !event.back);
		swipeArrow.hidden = false;
	}

	else if (event.type === "commit")
	{
		swipeArrow.classList.add("ready");
	}

	// AppKit goes back or forward from about 0.3 of a swipe, so the arrow is all the way in by then.
	const shown = Math.min(1, event.progress / 0.3);
	swipeArrow.style.transform = `translateX(${(event.back ? 1 : -1) * shown * 76}px)`;
	swipeArrow.style.opacity = String(Math.min(1, shown * 3));
});

const statusLabels: Record<ShellState["link"], string> = {
	off: "No headset (--no-xr)",
	starting: "Starting WiVRn…",
	connecting: "Connecting…",
	ready: "Headset Ready",
	present: "Connect Headset",
	absent: "No Headset Present",
};

const statusTitles: Record<ShellState["link"], string> = {
	off: "",
	starting: "",
	connecting: "Starting WiVRn and the headset's WiVRn client",
	ready: "The headset is connected to WiVRn",
	present: "Start WiVRn and the headset's WiVRn client",
	absent: "Plug the headset in over USB, or connect it to WiVRn over Wi-Fi",
};

shell.onState((state: ShellState) =>
{
	currentUrl = state.url;
	recentUrls = state.recentUrls;
	if (document.activeElement !== urlInput)
	{
		showUrl();
	}

	if (state.favicon !== faviconUrl)
	{
		faviconUrl = state.favicon;
		if (faviconUrl)
		{
			favicon.src = faviconUrl;
		}

		placeFavicon();
	}

	document.title = state.title ? `${state.title} — Tidepool` : "Tidepool";
	back.disabled = !state.canGoBack;
	forward.disabled = !state.canGoForward;
	progress.hidden = !state.loading;

	if (state.link !== link && state.link === "ready")
	{
		hidePopover();
	}

	link = state.link;
	status.textContent = statusLabels[state.link];
	// A glass button while it can connect the headset (or is connecting it); plain text otherwise.
	const button = state.link === "present" || state.link === "connecting";
	status.className = `${state.link}${button ? " capsule" : ""}${state.link === "present" ? " interactive" : ""}`;
	status.title = statusTitles[state.link];

	pageExists = !state.waiting;
	pageLive = pageExists && !state.pageInXr;
	placeholder.hidden = !state.waiting;
	exitVr.hidden = !state.pageInXr;
	status.hidden = state.pageInXr;

	document.body.classList.toggle("glass", state.glass);
	syncGlass();
	placePopover();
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
				rects.push({ x: r.left, y: r.top, width: r.width, height: r.height, radius: r.height / 2, tint: capsule === exitVr ? "red" : "", interactive: capsule.classList.contains("interactive") });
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

// Menu shortcuts (⌘R, ⌘L, ⌘W, ⌘Q, ⌘[, editing, …) aren't the page's: left unhandled, Chromium passes them to the menu.
const menuKeys = new Set(["a", "c", "e", "h", "l", "m", "q", "r", "v", "w", "x", "z", "[", "]", ",", "`"]);

function isMenuKey(event: KeyboardEvent): boolean
{
	return event.metaKey && (event.altKey || menuKeys.has(event.key.toLowerCase()));
}

// ⌘← and ⌘→: main decides between moving in a text field and going back or forward.
function isHistoryKey(event: KeyboardEvent): boolean
{
	return event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight");
}

page.addEventListener("keydown", (event) =>
{
	if (!pageExists || isMenuKey(event))
	{
		return;
	}

	if (isHistoryKey(event))
	{
		event.preventDefault();
		shell.historyKey(event.key === "ArrowLeft");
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
	if (pageExists && name && !isMenuKey(event) && !isHistoryKey(event))
	{
		event.preventDefault();
		shell.input({ type: "keyUp", keyCode: name, modifiers: modifiers(event) });
	}
});

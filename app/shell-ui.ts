// The browser window's toolbar, and input over the page area. The page itself is a native layer over #page (see
// native/src/page_view.mm), so mouse and keyboard events land here and are forwarded to the hidden page.
import type { GlassRect, ShellBridge, ShellInputEvent, ShellState } from "./shell-protocol";
import { fieldTarget, FieldTarget, originOf } from "./url";

const shell = (window as unknown as { microlensShell: ShellBridge }).microlensShell;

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
const statusLabel = $<HTMLSpanElement>("status-label");
const page = $<HTMLDivElement>("page");
const placeholder = $<HTMLDivElement>("placeholder");
const exitVr = $<HTMLButtonElement>("exit-vr");
const favicon = $<HTMLSpanElement>("favicon");
const faviconImage = $<HTMLImageElement>("favicon-image");
const faviconSymbol = $<HTMLSpanElement>("favicon-symbol");
const swipeArrow = $<HTMLDivElement>("swipe");

// Mouse input goes to the page only while it's laid out for the window (not while waiting or in VR, when the window
// mirrors the left eye). Keys have no position, so they go whenever there's a page.
let pageLive = false;
let pageExists = false;
let currentUrl = "";
let recentUrls: string[] = [];
let link: ShellState["link"] = "starting";
// The page's icon, and icons that failed to load.
let faviconUrl = "";
const failedIcons = new Set<string>();
// Icons seen for recent sites, by origin.
let favicons: Record<string, string> = {};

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

// Focused, the field shows the full URL to edit, without the slash of a bare host.
function editUrl(url: string): string
{
	return url.replace(/^([a-z]+:\/\/[^/]+)\/$/i, "$1");
}

function showUrl(): void
{
	urlInput.value = document.activeElement === urlInput ? editUrl(currentUrl) : shortUrl(currentUrl);
	placeUrl();
}

function go(url: string): void
{
	hideSuggestions();
	shell.navigate(url);
	urlInput.blur();
	page.focus();
}

// Suggestions: recent URLs matching what's typed, best first. The first is selected if it starts with what's typed, so
// Enter goes to it and the rest shows after the caret, selected; otherwise, and after a deletion, none is, so Enter goes
// to what's typed (a URL or a search, as in Safari). Arrow keys move the selection.
let suggestions: string[] = [];
let selected = -1;
// What was typed; the field can show more after it.
let typed = "";

// The rest of the URL after the typed text, if it starts with it (ignoring case, and www.).
function completion(url: string, text: string): string
{
	const full = displayUrl(url);
	for (const candidate of [url, full, full.replace(/^www\./, "")])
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
	// The first is selected only if it starts with what's typed, so it can complete it; else Enter goes to what's typed.
	selected = selectFirst && suggestions.length > 0 && completion(suggestions[0], typed) ? 0 : -1;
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
	updateIcon();
}

function hideSuggestions(): void
{
	suggestions = [];
	selected = -1;
	suggestionList.hidden = true;
	updateIcon();
}

// Where Enter goes from the field: the selected suggestion, the page's own URL if that's what's shown (exactly), or
// what's typed as a URL or a search.
function enterTarget(): FieldTarget | null
{
	const text = urlInput.value.trim();
	if (selected >= 0)
	{
		return { url: suggestions[selected], search: false };
	}

	return text && text === editUrl(currentUrl) ? { url: currentUrl, search: false } : fieldTarget(text);
}

// The field's icon: unfocused, the page's; focused, a magnifying glass when Enter would search (or there's nothing to
// go to), else the icon seen for the site Enter goes to. A globe stands in for a site with none.
function updateIcon(): void
{
	let icon = "";
	let symbol = "";
	if (field.classList.contains("focused"))
	{
		const target = enterTarget();
		if (!target || target.search)
		{
			symbol = "search";
		}

		else
		{
			icon = target.url === currentUrl ? pageIcon() : favicons[originOf(target.url)] ?? "";
		}
	}

	else
	{
		icon = pageIcon();
	}

	symbol ||= icon && !failedIcons.has(icon) ? "" : "globe";
	applySymbol(faviconSymbol, symbol);
	faviconSymbol.hidden = !symbol;
	faviconImage.hidden = Boolean(symbol);
	if (icon && faviconImage.getAttribute("src") !== icon)
	{
		faviconImage.src = icon;
	}
}

// SF Symbols, drawn by the addon: each .symbol element shows the one its data-symbol names, at its own size.
const symbols = shell.symbols();

function applySymbol(element: HTMLElement, name: string): void
{
	const symbol = symbols[name];
	element.dataset.symbol = name;
	if (symbol?.dataUrl)
	{
		element.style.setProperty("--symbol", `url("${symbol.dataUrl}")`);
		element.style.width = `${symbol.width}px`;
		element.style.height = `${symbol.height}px`;
	}
}

for (const element of document.querySelectorAll<HTMLElement>(".symbol[data-symbol]"))
{
	applySymbol(element, element.dataset.symbol ?? "");
}

function pageIcon(): string
{
	return faviconUrl;
}

nav.addEventListener("submit", (event) =>
{
	event.preventDefault();
	const url = enterTarget()?.url;
	if (url)
	{
		go(url);
	}
});

urlInput.addEventListener("input", (event) =>
{
	finishSlide();
	const deleting = (event as InputEvent).inputType?.startsWith("delete") ?? false;
	const atEnd = urlInput.selectionStart === urlInput.value.length;
	typed = urlInput.value;
	updateSuggestions(!deleting && atEnd);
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

// Unfocused, the field shows the site with its icon, centered; focusing slides them to the left as the rest of the URL
// (scheme, path) fades in, and blurring hides the rest at once and slides them back. That's drawn by #url-display, over the field's own text,
// which is hidden meanwhile (and while unfocused). The display stays laid out (invisible while focused) to be measured.
const urlDisplay = $<HTMLDivElement>("url-display");
const urlPre = $<HTMLSpanElement>("url-pre");
const urlHost = $<HTMLSpanElement>("url-host");
const urlPost = $<HTMLSpanElement>("url-post");
// The icon's width and the gap after it.
const faviconSpace = 22;

// The URL to edit, split around the part shown unfocused. Null if that part isn't in it as is.
function urlParts(url: string): { pre: string; host: string; post: string } | null
{
	const full = editUrl(url);
	const short = shortUrl(url);
	const at = short ? full.indexOf(short) : -1;
	return at < 0 ? null : { pre: full.slice(0, at), host: short, post: full.slice(at + short.length) };
}

// The field shows an icon (the site's, a globe or a magnifying glass) while focused, or with a page.
function hasFavicon(): boolean
{
	return field.classList.contains("focused") || Boolean(currentUrl);
}

// The left of the field's text box, and its width, relative to the field.
function textBox(): { left: number; width: number }
{
	const style = getComputedStyle(urlInput);
	const left = parseFloat(style.paddingLeft);
	return {
		left: urlInput.getBoundingClientRect().left - field.getBoundingClientRect().left + left,
		width: urlInput.clientWidth - left - parseFloat(style.paddingRight),
	};
}

// Where the site starts (and the icon, before it) in the field as it's laid out now: centered with its icon when
// unfocused, at the left after the icon when focused.
function hostPosition(): { host: number; icon: number }
{
	const box = textBox();
	const icon = hasFavicon() ? faviconSpace : 0;
	if (field.classList.contains("focused"))
	{
		return { host: box.left + urlHost.offsetLeft - urlPre.offsetLeft - urlInput.scrollLeft, icon: box.left - icon };
	}

	const left = box.left + Math.max(0, (box.width - icon - urlHost.offsetWidth) / 2);
	return { host: left + icon, icon: left };
}

// Puts the display (and icon) where the layout says, with the scheme and path shown or not.
function placeDisplay(full: boolean): void
{
	const { host, icon } = hostPosition();
	urlDisplay.style.transform = `translateX(${host - urlHost.offsetLeft}px)`;
	favicon.style.transform = `translateX(${icon}px)`;
	urlDisplay.classList.toggle("full", full);
}

let slideTimer = 0;

// Slides from where things are now to where the layout puts them after change(), with the scheme and path fading to
// full or not; the field's text shows again once it's done if it's focused.
function slideTo(change: () => void, full: boolean): void
{
	window.clearTimeout(slideTimer);
	field.classList.add("sliding");
	change();
	void urlDisplay.offsetWidth;
	field.classList.add("moving");
	placeDisplay(full);
	slideTimer = window.setTimeout(() =>
	{
		field.classList.remove("sliding", "moving");
		urlDisplay.classList.remove("selected");
		placeUrl();
	}, 320);
}

// The display and icon at rest: the display shows the site while unfocused, and the field its own text while focused.
function placeUrl(): void
{
	favicon.hidden = !hasFavicon();
	field.classList.toggle("has-favicon", hasFavicon());
	updateIcon();
	if (field.classList.contains("sliding"))
	{
		return;
	}

	const focused = field.classList.contains("focused");
	const parts = currentUrl ? urlParts(currentUrl) ?? { pre: "", host: shortUrl(currentUrl), post: "" } : null;
	field.classList.toggle("has-url", Boolean(parts));
	urlPre.textContent = parts?.pre ?? "";
	urlHost.textContent = parts?.host ?? "";
	urlPost.textContent = parts?.post ?? "";
	placeDisplay(focused);
	favicon.hidden ||= !parts;
}

// An icon that doesn't load gives way to the globe.
faviconImage.addEventListener("error", () =>
{
	failedIcons.add(faviconImage.getAttribute("src") ?? "");
	updateIcon();
});

new ResizeObserver(() => placeUrl()).observe(field);

// Ends a slide at once, where it was going (typing during it skips the rest).
function finishSlide(): void
{
	if (field.classList.contains("sliding"))
	{
		window.clearTimeout(slideTimer);
		field.classList.remove("sliding", "moving");
		urlDisplay.classList.remove("selected");
		placeUrl();
	}
}

// Hovering the field lightens its glass, as hovering a glass button does.
field.addEventListener("mouseenter", () => syncGlass());
field.addEventListener("mouseleave", () => syncGlass());

urlInput.addEventListener("focus", () =>
{
	// Back from the window being inactive: still open as it was, its highlight blue again.
	if (field.classList.contains("focused"))
	{
		field.classList.remove("inactive");
		return;
	}

	typed = editUrl(currentUrl);
	const slides = Boolean(currentUrl && urlParts(currentUrl));
	const focus = () =>
	{
		field.classList.add("focused");
		urlInput.value = typed;
		urlInput.select();
		urlInput.scrollLeft = 0;
		// The selection, on the sliding text until the field's own shows.
		urlDisplay.classList.add("selected");
	};

	if (slides)
	{
		slideTo(focus, true);
	}

	else
	{
		focus();
		placeUrl();
	}
});

urlInput.addEventListener("blur", () =>
{
	hideSuggestions();
	// The window went inactive: the field stays open, its highlight gray.
	if (!document.hasFocus())
	{
		field.classList.add("inactive");
		return;
	}

	field.classList.remove("inactive");
	// Slides back only if the URL is still what's shown.
	const slides = Boolean(currentUrl && urlInput.value === editUrl(currentUrl) && urlParts(currentUrl));
	const blur = () =>
	{
		field.classList.remove("focused");
		showUrl();
	};
	urlDisplay.classList.remove("selected");

	if (slides)
	{
		// From where the field's text is (it may be scrolled).
		window.clearTimeout(slideTimer);
		field.classList.remove("moving");
		field.classList.add("sliding");
		placeDisplay(true);
		slideTo(blur, false);
	}

	else
	{
		blur();
	}
});

urlInput.addEventListener("keydown", (event) =>
{
	finishSlide();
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

// Two-finger swipes (tracked natively): a gray arrow follows the gesture in from the edge at half opacity, and turns
// solid once letting go would go back or forward. Let go, it fades out if it went, or slides back out if not.
// AppKit goes back or forward from about 0.3 of a swipe, so the arrow is all the way in by then.
const swipeThreshold = 0.3;
let swipeEnding = false;
let swipeTimer = 0;

function endSwipe(className: "leaving" | "returning"): void
{
	swipeEnding = true;
	swipeArrow.classList.add(className);
	if (className === "leaving")
	{
		swipeArrow.style.opacity = "0";
		swipeArrow.style.transform += " scale(1.25)";
	}

	else
	{
		swipeArrow.style.transform = "translateX(0)";
	}

	clearTimeout(swipeTimer);
	swipeTimer = window.setTimeout(() =>
	{
		swipeArrow.hidden = true;
		swipeArrow.classList.remove("leaving", "returning");
	}, 200);
}

shell.onSwipe((event) =>
{
	if (event.type === "begin")
	{
		clearTimeout(swipeTimer);
		swipeEnding = false;
		swipeArrow.classList.remove("leaving", "returning", "ready");
		swipeArrow.classList.toggle("forward", !event.back);
		swipeArrow.hidden = false;
	}

	// After letting go AppKit springs the amount to 1 or 0; the arrow animates on its own instead.
	if (swipeEnding || event.type === "done")
	{
		return;
	}

	if (event.type === "commit" || event.type === "cancel")
	{
		endSwipe(event.type === "commit" ? "leaving" : "returning");
		return;
	}

	const shown = Math.min(1, event.progress / swipeThreshold);
	const ready = event.progress >= swipeThreshold;
	swipeArrow.style.transform = `translateX(${(event.back ? 1 : -1) * shown * 76}px)`;
	swipeArrow.style.opacity = ready ? "1" : "0.5";
	swipeArrow.classList.toggle("ready", ready);
});

const statusLabels: Record<ShellState["link"], string> = {
	off: "No headset (--no-xr)",
	starting: "Starting WiVRn…",
	connecting: "Connecting…",
	ready: "Headset Ready",
	present: "Connect Headset",
	notWorn: "Headset Not Worn",
	absent: "No Headset Present",
};

const statusTitles: Record<ShellState["link"], string> = {
	off: "",
	starting: "",
	connecting: "Starting WiVRn and the headset's WiVRn client",
	ready: "The headset is connected to WiVRn",
	present: "Start WiVRn and the headset's WiVRn client",
	notWorn: "Put the headset on to use it",
	absent: "Plug the headset in over USB, or connect it to WiVRn over Wi-Fi",
};

// The headset status on one line, or on two (broken at the space nearest the middle) when the toolbar is too narrow
// for it on one.
const toolbar = $<HTMLDivElement>("toolbar");

function fitStatus(): void
{
	const text = statusLabels[link];
	statusLabel.textContent = text;
	if (toolbar.scrollWidth <= toolbar.clientWidth)
	{
		return;
	}

	let at = -1;
	for (let i = text.indexOf(" "); i >= 0; i = text.indexOf(" ", i + 1))
	{
		if (at < 0 || Math.abs(i - text.length / 2) < Math.abs(at - text.length / 2))
		{
			at = i;
		}
	}

	if (at >= 0)
	{
		statusLabel.textContent = `${text.slice(0, at)}\n${text.slice(at + 1)}`;
	}
}

window.addEventListener("resize", fitStatus);

shell.onState((state: ShellState) =>
{
	currentUrl = state.url;
	recentUrls = state.recentUrls;
	if (document.activeElement !== urlInput)
	{
		showUrl();
	}

	favicons = state.favicons;
	if (state.favicon !== faviconUrl)
	{
		faviconUrl = state.favicon;
		placeUrl();
	}

	document.title = state.title ? `${state.title} — Microlens` : "Microlens";
	back.disabled = !state.canGoBack;
	forward.disabled = !state.canGoForward;
	progress.hidden = !state.loading;

	link = state.link;
	fitStatus();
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
	document.body.classList.toggle("theme-dark", state.theme?.dark === true);
	document.body.classList.toggle("theme-light", state.theme?.dark === false);
	syncGlass();
});

shell.onCursor((cursor) =>
{
	page.style.cursor = cursor;
});

// The native glass for each visible capsule, sent whenever the layout changes. Interactive capsules are native glass
// buttons over the toolbar, showing a picture of their content drawn here.
let lastGlass = "";
let glassQueued = false;
let glassGeneration = 0;
// The capsules of the last list sent, by index (glass button events name them by index).
let glassCapsules: HTMLElement[] = [];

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
		sendGlass().catch((error: unknown) => console.error(`[microlens] drawing the glass buttons failed: ${String(error)}`));
	});
}

async function sendGlass(): Promise<void>
{
	const generation = ++glassGeneration;
	const glassOn = document.body.classList.contains("glass");
	const capsules: HTMLElement[] = [];
	const rects: GlassRect[] = [];
	for (const capsule of document.querySelectorAll<HTMLElement>(".capsule"))
	{
		const r = capsule.getBoundingClientRect();
		if (capsule.hidden || r.width <= 0)
		{
			continue;
		}

		const rect: GlassRect = { x: r.left, y: r.top, width: r.width, height: r.height, radius: r.height / 2, tint: capsule === exitVr ? "red" : "", interactive: capsule.classList.contains("interactive") };
		if (capsule === field)
		{
			rect.highlight = field.matches(":hover");
		}
		if (rect.interactive && glassOn)
		{
			rect.glow = capsule instanceof HTMLButtonElement;
			rect.image = await drawCapsule(capsule);
			rect.tips = buttonsOf(capsule).filter((button) => button.title).map((button) =>
			{
				const b = button.getBoundingClientRect();
				return { x: b.left - r.left, y: b.top - r.top, width: b.width, height: b.height, text: button.title };
			});
		}

		capsules.push(capsule);
		rects.push(rect);
	}

	// A newer layout was drawn meanwhile.
	if (generation !== glassGeneration)
	{
		return;
	}

	glassCapsules = capsules;
	const json = JSON.stringify(rects);
	if (json !== lastGlass)
	{
		lastGlass = json;
		shell.glass(rects);
	}
}

function buttonsOf(capsule: HTMLElement): HTMLButtonElement[]
{
	return capsule instanceof HTMLButtonElement ? [capsule] : [...capsule.querySelectorAll<HTMLButtonElement>("button")];
}

// Draws a capsule's content (backgrounds, its ::before circles, SVG icons and text) as a base64 PNG at the screen's
// scale, for its glass button. Drawings are kept by the capsule's markup and size.
const drawings = new Map<string, string>();

async function drawCapsule(capsule: HTMLElement): Promise<string>
{
	const box = capsule.getBoundingClientRect();
	const scale = window.devicePixelRatio || 1;
	const dark = matchMedia("(prefers-color-scheme: dark)").matches;
	const key = `${capsule.outerHTML}|${box.width}x${box.height}@${scale}|${dark}|${document.body.className}`;
	const cached = drawings.get(key);
	if (cached !== undefined)
	{
		return cached;
	}

	const canvas = document.createElement("canvas");
	canvas.width = Math.ceil(box.width * scale);
	canvas.height = Math.ceil(box.height * scale);
	const context = canvas.getContext("2d")!;
	context.scale(scale, scale);

	const fill = (color: string, x: number, y: number, width: number, height: number, radius: number, opacity: number) =>
	{
		if (color === "transparent" || /rgba\(.*,\s*0\)$/.test(color))
		{
			return;
		}

		context.globalAlpha = opacity;
		context.fillStyle = color;
		context.beginPath();
		context.roundRect(x, y, width, height, Math.min(radius, width / 2, height / 2));
		context.fill();
	};

	const drawSvg = async (svg: SVGSVGElement, opacity: number) =>
	{
		const r = svg.getBoundingClientRect();
		const copy = svg.cloneNode(true) as SVGSVGElement;
		copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
		copy.setAttribute("width", String(r.width));
		copy.setAttribute("height", String(r.height));
		// Stylesheets don't reach an SVG drawn as an image, so its computed paint goes on each shape.
		const originals = [svg, ...svg.querySelectorAll<SVGElement>("*")];
		const copies = [copy, ...copy.querySelectorAll<SVGElement>("*")];
		originals.forEach((original, i) =>
		{
			const style = getComputedStyle(original);
			copies[i].setAttribute("style", `fill:${style.fill};stroke:${style.stroke};stroke-width:${style.strokeWidth};stroke-linecap:${style.strokeLinecap};stroke-linejoin:${style.strokeLinejoin};opacity:${style.opacity}`);
		});
		const image = new Image();
		image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
		await image.decode();
		context.globalAlpha = opacity;
		context.drawImage(image, r.left - box.left, r.top - box.top, r.width, r.height);
	};

	const drawText = (node: Text, style: CSSStyleDeclaration, opacity: number) =>
	{
		const text = node.textContent?.trim();
		if (!text)
		{
			return;
		}

		const range = document.createRange();
		range.selectNodeContents(node);
		context.globalAlpha = opacity;
		context.fillStyle = style.color;
		context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
		context.textBaseline = "alphabetic";
		// Line by line where it's broken (a line per rect), else as one.
		const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
		const lineRects = [...range.getClientRects()].filter((rect) => rect.width > 0);
		const pieces = lines.length > 1 && lineRects.length === lines.length
			? lines.map((line, i) => ({ line, r: lineRects[i] }))
			: [{ line: text.replace(/\s+/g, " "), r: range.getBoundingClientRect() }];
		for (const { line, r } of pieces)
		{
			const metrics = context.measureText(line);
			const ascent = metrics.fontBoundingBoxAscent;
			const descent = metrics.fontBoundingBoxDescent;
			context.fillText(line, r.left - box.left, r.top - box.top + (r.height + ascent - descent) / 2);
		}
	};

	const walk = async (element: Element, opacity: number, isCapsule: boolean) =>
	{
		const style = getComputedStyle(element);
		const alpha = isCapsule ? opacity : opacity * parseFloat(style.opacity);
		if (!isCapsule)
		{
			const r = element.getBoundingClientRect();
			fill(style.backgroundColor, r.left - box.left, r.top - box.top, r.width, r.height, parseFloat(style.borderTopLeftRadius) || 0, alpha);
		}

		// An absolutely placed ::before (the back and forward hover circles).
		const before = getComputedStyle(element, "::before");
		if (before.content !== "none" && before.position === "absolute")
		{
			const r = element.getBoundingClientRect();
			const left = parseFloat(before.left) || 0;
			const top = parseFloat(before.top) || 0;
			const right = parseFloat(before.right) || 0;
			const bottom = parseFloat(before.bottom) || 0;
			fill(before.backgroundColor, r.left - box.left + left, r.top - box.top + top, r.width - left - right, r.height - top - bottom, parseFloat(before.borderTopLeftRadius) || 0, alpha);
		}

		for (const child of element.childNodes)
		{
			if (child instanceof Text)
			{
				drawText(child, style, alpha);
			}

			else if (child instanceof SVGSVGElement)
			{
				await drawSvg(child, alpha * parseFloat(getComputedStyle(child).opacity));
			}

			else if (child instanceof HTMLElement && !child.hidden && getComputedStyle(child).display !== "none")
			{
				await walk(child, alpha, false);
			}
		}
	};

	await walk(capsule, 1, true);
	const png = canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
	if (drawings.size > 64)
	{
		drawings.clear();
	}

	drawings.set(key, png);
	return png;
}

// Mouse events from the glass buttons: hover and pressed looks, and clicks on the button under the mouse.
let pressedButton: HTMLButtonElement | null = null;

function buttonAt(capsule: HTMLElement, x: number, y: number): HTMLButtonElement | null
{
	// A little slack, since the glass stretches toward the mouse.
	const slack = 8;
	return buttonsOf(capsule).find((button) =>
	{
		const r = button.getBoundingClientRect();
		return x >= r.left - slack && x <= r.right + slack && y >= r.top - slack && y <= r.bottom + slack;
	}) ?? null;
}

function setClass(capsule: HTMLElement, name: string, target: HTMLButtonElement | null): void
{
	let changed = false;
	for (const button of buttonsOf(capsule))
	{
		const on = button === target;
		if (button.classList.contains(name) !== on)
		{
			button.classList.toggle(name, on);
			changed = true;
		}
	}

	if (changed)
	{
		syncGlass();
	}
}

shell.onGlassEvent((event) =>
{
	const capsule = glassCapsules[event.index];
	if (!capsule)
	{
		return;
	}

	const target = buttonAt(capsule, event.x, event.y);
	if (event.type === "enter" || event.type === "move")
	{
		setClass(capsule, "hover", pressedButton ? null : target);
	}

	else if (event.type === "exit")
	{
		setClass(capsule, "hover", null);
	}

	else if (event.type === "down")
	{
		pressedButton = target && !target.disabled ? target : null;
		setClass(capsule, "hover", null);
		setClass(capsule, "pressed", pressedButton);
	}

	else if (event.type === "drag")
	{
		setClass(capsule, "pressed", pressedButton && target === pressedButton ? pressedButton : null);
	}

	else if (event.type === "up")
	{
		const pressed = pressedButton;
		pressedButton = null;
		setClass(capsule, "pressed", null);
		setClass(capsule, "hover", target);
		if (pressed && pressed === target && !pressed.disabled)
		{
			pressed.click();
		}
	}
});

const capsuleObserver = new ResizeObserver(syncGlass);
for (const capsule of document.querySelectorAll<HTMLElement>(".capsule, #status"))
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

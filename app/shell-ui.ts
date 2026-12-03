// The shell window's UI: URL bar, VR buttons, stats line, page preview (forwarding mouse and keyboard) and log.
import type { PreviewInfo, ShellBridge, ShellInputEvent, ShellState, ShellStats } from "./shell-protocol";

const shell = (window as unknown as { tidepoolShell: ShellBridge }).tidepoolShell;

function $<T extends HTMLElement>(id: string): T
{
	return document.getElementById(id) as T;
}

const urlInput = $<HTMLInputElement>("url");
const recent = $<HTMLDataListElement>("recent");
const autoEnter = $<HTMLInputElement>("auto-enter");
const latency = $<HTMLInputElement>("latency");
const latencyValue = $<HTMLSpanElement>("latency-value");
const headset = $<HTMLSpanElement>("headset");
const pageXr = $<HTMLSpanElement>("page-xr");
const stats = $<HTMLDivElement>("stats");
const preview = $<HTMLImageElement>("preview");
const previewHint = $<HTMLSpanElement>("preview-hint");
const logView = $<HTMLPreElement>("log");

// --- navigation and VR ---

$<HTMLFormElement>("nav").addEventListener("submit", (event) =>
{
	event.preventDefault();
	const url = urlInput.value.trim();
	if (url)
	{
		shell.navigate(url);
	}
});

$<HTMLButtonElement>("reload").addEventListener("click", () => shell.reload());
$<HTMLButtonElement>("enter-vr").addEventListener("click", () => shell.enterVr());
$<HTMLButtonElement>("exit-vr").addEventListener("click", () => shell.exitVr());
autoEnter.addEventListener("change", () => shell.setAutoEnter(autoEnter.checked));
latency.addEventListener("input", () =>
{
	latencyValue.textContent = Number(latency.value).toFixed(2);
	shell.setLatency(Number(latency.value));
});

let urlEdited = false;
urlInput.addEventListener("input", () =>
{
	urlEdited = true;
});
urlInput.addEventListener("blur", () =>
{
	urlEdited = false;
});

shell.onState((state: ShellState) =>
{
	if (!urlEdited || document.activeElement !== urlInput)
	{
		urlInput.value = state.url;
	}

	autoEnter.checked = state.autoEnter;
	if (document.activeElement !== latency)
	{
		latency.value = String(state.latency);
		latencyValue.textContent = state.latency.toFixed(2);
	}

	headset.textContent = `headset: ${state.headset}`;
	headset.className = "badge" + (state.headset === "FOCUSED" ? " on" : state.headset === "VISIBLE" || state.headset === "SYNCHRONIZED" ? " warn" : "");
	pageXr.textContent = state.pageInXr ? "page: in VR" : "page: not in VR";
	pageXr.className = "badge" + (state.pageInXr ? " on" : "");
	$<HTMLButtonElement>("enter-vr").disabled = state.pageInXr;
	$<HTMLButtonElement>("exit-vr").disabled = !state.pageInXr;

	recent.replaceChildren(...state.recentUrls.map((url) =>
	{
		const option = document.createElement("option");
		option.value = url;
		return option;
	}));
});

// --- stats ---

shell.onStats((s: ShellStats) =>
{
	const parts = [
		`${s.fps.toFixed(0)} fps / ${s.refreshHz.toFixed(0)} Hz`,
		`page ${s.paintsPerSec.toFixed(0)} paints/s`,
	];
	if (s.pageEyeWidth > 0)
	{
		parts.push(`${s.pageEyeWidth}x${s.pageEyeHeight}/eye`);
	}

	parts.push(`stale ${s.staleFrames}/s`, `frame age ${s.frameAgeMean.toFixed(1)}`, `held back ${s.heldBack}/s`);
	if (s.untagged + s.tooOld > 0)
	{
		parts.push(`unmatched ${s.untagged + s.tooOld}/s`);
	}

	parts.push(`controllers ${s.leftController ? "L" : "-"}${s.rightController ? "R" : "-"}`);
	stats.textContent = parts.join("  ·  ");
});

// --- preview ---

let previewUrl = "";
let source: PreviewInfo = { width: 0, height: 0, sourceWidth: 0, sourceHeight: 0 };

shell.onPreview((jpeg: Uint8Array, info: PreviewInfo) =>
{
	const url = URL.createObjectURL(new Blob([jpeg as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }));
	preview.onload = () =>
	{
		if (previewUrl)
		{
			URL.revokeObjectURL(previewUrl);
		}

		previewUrl = url;
	};
	preview.src = url;
	source = info;
	preview.hidden = false;
	previewHint.hidden = true;
});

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

// Preview pixels to page CSS pixels.
function pagePoint(event: MouseEvent): { x: number; y: number }
{
	const rect = preview.getBoundingClientRect();
	return {
		x: Math.round((event.clientX - rect.left) / rect.width * source.sourceWidth),
		y: Math.round((event.clientY - rect.top) / rect.height * source.sourceHeight),
	};
}

const buttons = ["left", "middle", "right"] as const;

function sendMouse(type: ShellInputEvent["type"], event: MouseEvent): void
{
	if (source.sourceWidth === 0)
	{
		return;
	}

	const { x, y } = pagePoint(event);
	shell.input({ type, x, y, button: buttons[event.button] ?? "left", clickCount: Math.max(1, event.detail), modifiers: modifiers(event) });
}

preview.addEventListener("mousedown", (event) =>
{
	preview.focus();
	event.preventDefault();
	sendMouse("mouseDown", event);
});
preview.addEventListener("mouseup", (event) => sendMouse("mouseUp", event));
preview.addEventListener("mousemove", (event) => sendMouse("mouseMove", event));
preview.addEventListener("mouseenter", (event) => sendMouse("mouseEnter", event));
preview.addEventListener("mouseleave", (event) => sendMouse("mouseLeave", event));
preview.addEventListener("contextmenu", (event) => event.preventDefault());
preview.addEventListener("wheel", (event) =>
{
	event.preventDefault();
	if (source.sourceWidth === 0)
	{
		return;
	}

	const { x, y } = pagePoint(event);
	// DOM deltas are positive when scrolling down; Chromium's wheel events the other way.
	shell.input({ type: "mouseWheel", x, y, deltaX: -event.deltaX, deltaY: -event.deltaY, modifiers: modifiers(event) });
}, { passive: false });

// KeyboardEvent.key to Electron accelerator key names.
const keyNames: Record<string, string> = {
	ArrowUp: "Up",
	ArrowDown: "Down",
	ArrowLeft: "Left",
	ArrowRight: "Right",
	" ": "Space",
	Enter: "Enter",
	Escape: "Escape",
	Backspace: "Backspace",
	Delete: "Delete",
	Tab: "Tab",
	Home: "Home",
	End: "End",
	PageUp: "PageUp",
	PageDown: "PageDown",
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

preview.addEventListener("keydown", (event) =>
{
	const name = keyName(event.key);
	if (!name)
	{
		return;
	}

	event.preventDefault();
	shell.input({ type: "keyDown", keyCode: name, modifiers: modifiers(event) });
	if (event.key.length === 1 && !event.ctrlKey && !event.metaKey)
	{
		shell.input({ type: "char", keyCode: event.key, modifiers: modifiers(event) });
	}

	else if (event.key === "Enter")
	{
		shell.input({ type: "char", keyCode: "\r", modifiers: modifiers(event) });
	}
});
preview.addEventListener("keyup", (event) =>
{
	const name = keyName(event.key);
	if (name)
	{
		event.preventDefault();
		shell.input({ type: "keyUp", keyCode: name, modifiers: modifiers(event) });
	}
});

// --- log ---

const maxLogLines = 2000;
let logLines: string[] = [];

shell.onLog((lines: string[]) =>
{
	const atBottom = logView.scrollTop + logView.clientHeight >= logView.scrollHeight - 4;
	logLines = logLines.concat(lines);
	if (logLines.length > maxLogLines)
	{
		logLines = logLines.slice(logLines.length - maxLogLines);
		logView.textContent = logLines.join("\n") + "\n";
	}

	else
	{
		logView.append(lines.join("\n") + "\n");
	}

	if (atBottom)
	{
		logView.scrollTop = logView.scrollHeight;
	}
});

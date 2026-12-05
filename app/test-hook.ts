// Test hook (MICROLENS_TEST=1): globalThis.microlensTest in the main process, for driving a dev instance through Node's
// inspector (scripts/test/microlens-test.mjs). Input is made inside the app as native events, so it takes the same path
// as real input (menus, key equivalents, Chromium, scroll monitors) without any permission to post system events.
import { app, BrowserWindow, Menu, MenuItem, nativeImage } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log, logFilePath } from "./log";
import type { ShellState } from "./shell-protocol";

export interface TestEvent
{
	type: "keyDown" | "keyUp" | "mouseDown" | "mouseUp" | "mouseMove" | "mouseDrag" | "scroll";
	x?: number;
	y?: number;
	button?: number;
	clickCount?: number;
	modifiers?: number;
	characters?: string;
	charactersIgnoringModifiers?: string;
	keyCode?: number;
	dx?: number;
	dy?: number;
	phase?: number;
	momentumPhase?: number;
	queue?: boolean;
}

export interface TestDeps
{
	testSendEvent(event: TestEvent): string;
	captureWindow(path: string): string;
	scale(): number;
	shellWindow(): BrowserWindow | undefined;
	pageWindow(): BrowserWindow | undefined;
	pageArea(): { x: number; y: number; width: number; height: number } | undefined;
	state(): ShellState;
	navigate(url: string): void;
	// Shows the headset as ready, present or absent whatever WiVRn and adb say (null: what they say).
	fakeHeadset(link: "ready" | "present" | "absent" | "notWorn" | null): void;
}

// A point in window points: a CSS selector in the toolbar (its center), { x, y } in the window, or { page: [x, y] } in
// the page area (CSS px of the page's 1:1 zoom, i.e. points).
export type Target = string | { x: number; y: number } | { page: [number, number] };

const modifierBits: Record<string, number> = { shift: 1, ctrl: 2, control: 2, alt: 4, option: 4, opt: 4, cmd: 8, command: 8, meta: 8 };

// macOS virtual key codes (kVK_*) and the characters AppKit reports for them.
const keyCodes: Record<string, number> = {
	a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
	"1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
	"]": 30, o: 31, u: 32, "[": 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42, ",": 43,
	"/": 44, n: 45, m: 46, ".": 47, "`": 50, " ": 49,
};

const shifted: Record<string, string> = {
	"!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
	"_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
};

const namedKeys: Record<string, { code: number; chars: string }> = {
	enter: { code: 36, chars: "\r" },
	return: { code: 36, chars: "\r" },
	tab: { code: 48, chars: "\t" },
	space: { code: 49, chars: " " },
	backspace: { code: 51, chars: "\x7f" },
	escape: { code: 53, chars: "\x1b" },
	esc: { code: 53, chars: "\x1b" },
	delete: { code: 117, chars: "" },
	left: { code: 123, chars: "" },
	right: { code: 124, chars: "" },
	down: { code: 125, chars: "" },
	up: { code: 126, chars: "" },
	home: { code: 115, chars: "" },
	end: { code: 119, chars: "" },
	pageup: { code: 116, chars: "" },
	pagedown: { code: 121, chars: "" },
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function installTestHook(deps: TestDeps): void
{
	const send = (event: TestEvent) =>
	{
		const error = deps.testSendEvent(event);
		if (error)
		{
			throw new Error(error);
		}
	};

	// "cmd+shift+l", "Enter", "a", "A" -> a key event's fields.
	function parseKey(combo: string): Omit<TestEvent, "type">
	{
		const parts = combo.length === 1 ? [combo] : combo.split("+").map((part, i, all) => (part === "" && i === all.length - 1 ? "+" : part)).filter(Boolean);
		let key = parts.pop() ?? "";
		let modifiers = 0;
		for (const part of parts)
		{
			const bit = modifierBits[part.toLowerCase()];
			if (bit === undefined)
			{
				throw new Error(`unknown modifier ${part} in ${combo}`);
			}

			modifiers |= bit;
		}

		const named = key.length > 1 ? namedKeys[key.toLowerCase()] : undefined;
		if (named)
		{
			return { modifiers, keyCode: named.code, characters: named.chars, charactersIgnoringModifiers: named.chars };
		}

		if (key.length > 1)
		{
			throw new Error(`unknown key ${key}`);
		}

		// Shifted characters: the base key with shift.
		let base = key.toLowerCase();
		if (shifted[key])
		{
			base = shifted[key];
			modifiers |= 1;
		}

		else if (key !== key.toLowerCase())
		{
			modifiers |= 1;
		}

		if (modifiers & 1)
		{
			key = key.toUpperCase();
		}

		// Command and control keep the plain character, as AppKit reports them.
		const characters = modifiers & 8 ? base : key;
		return { modifiers, keyCode: keyCodes[base] ?? 0, characters, charactersIgnoringModifiers: modifiers & 1 ? key : base };
	}

	async function point(target: Target): Promise<{ x: number; y: number }>
	{
		if (typeof target === "string")
		{
			const shell = deps.shellWindow();
			if (!shell)
			{
				throw new Error("no browser window");
			}

			const r = await shell.webContents.executeJavaScript(`(() => { const el = document.querySelector(${JSON.stringify(target)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
			if (!r)
			{
				throw new Error(`nothing in the toolbar matches ${target}`);
			}

			return r;
		}

		if ("page" in target)
		{
			const area = deps.pageArea();
			if (!area)
			{
				throw new Error("no page area yet");
			}

			return { x: area.x + target.page[0], y: area.y + target.page[1] };
		}

		return target;
	}

	function findMenuItem(labels: string[]): MenuItem
	{
		let items = Menu.getApplicationMenu()?.items ?? [];
		let found: MenuItem | undefined;
		for (const label of labels)
		{
			found = items.find((item) => item.label.replace("…", "...").toLowerCase() === label.replace("…", "...").toLowerCase());
			if (!found)
			{
				throw new Error(`no menu item ${labels.join(" > ")}`);
			}

			items = found.submenu?.items ?? [];
		}

		if (!found)
		{
			throw new Error("menu() needs labels");
		}

		return found;
	}

	const api = {
		// Toolbar state, as the shell last got it, plus where the log is.
		state: () => ({ ...deps.state(), logFile: logFilePath }),

		// The log's last lines.
		log: (lines = 40) => fs.readFileSync(logFilePath, "utf8").trimEnd().split("\n").slice(-lines).join("\n"),

		wait: sleep,

		// One native event as is (see TestEvent; positions in window points).
		raw: (event: TestEvent) => send(event),

		// A key press: "cmd+l", "Enter", "shift+Tab", "a". Command keys go as AppKit sends them (the focused view,
		// then the menu).
		async key(combo: string)
		{
			const fields = parseKey(combo);
			send({ type: "keyDown", ...fields });
			await sleep(16);
			send({ type: "keyUp", ...fields });
			await sleep(16);
		},

		// Types text one key at a time.
		async type(text: string)
		{
			for (const ch of text)
			{
				await api.key(ch === "\n" ? "Enter" : ch === " " ? "space" : ch);
			}
		},

		async move(target: Target)
		{
			const p = await point(target);
			send({ type: "mouseMove", ...p });
			await sleep(16);
		},

		// A click (or double click with { count: 2 }, right click with { button: 1 }, modifiers like { modifiers: "cmd" }).
		async click(target: Target, options: { count?: number; button?: number; modifiers?: string } = {})
		{
			const p = await point(target);
			const modifiers = (options.modifiers ?? "").split("+").filter(Boolean).reduce((bits, m) => bits | (modifierBits[m.toLowerCase()] ?? 0), 0);
			send({ type: "mouseMove", ...p, modifiers });
			for (let i = 1; i <= (options.count ?? 1); i++)
			{
				send({ type: "mouseDown", ...p, button: options.button ?? 0, clickCount: i, modifiers });
				await sleep(16);
				send({ type: "mouseUp", ...p, button: options.button ?? 0, clickCount: i, modifiers });
				await sleep(16);
			}
		},

		async drag(from: Target, to: Target, steps = 10)
		{
			const a = await point(from);
			const b = await point(to);
			send({ type: "mouseMove", ...a });
			send({ type: "mouseDown", ...a });
			for (let i = 1; i <= steps; i++)
			{
				await sleep(16);
				send({ type: "mouseDrag", x: a.x + (b.x - a.x) * i / steps, y: a.y + (b.y - a.y) * i / steps });
			}

			send({ type: "mouseUp", ...b });
			await sleep(16);
		},

		// A two-finger trackpad scroll over the target: dx, dy in total, as DOM wheel deltas (positive dy scrolls down,
		// positive dx right), as a gesture with phases, queued like real input. { momentum: true } adds a short coast
		// after the fingers lift.
		async scroll(target: Target, dx: number, dy: number, options: { steps?: number; momentum?: boolean } = {})
		{
			const p = await point(target);
			const steps = options.steps ?? 12;
			// NSEvent's deltas are the reverse of the DOM's.
			const gesture = (fields: Partial<TestEvent>) => send({ type: "scroll", ...p, queue: true, ...fields, dx: -(fields.dx ?? 0), dy: -(fields.dy ?? 0) });
			gesture({ phase: 32 });
			await sleep(16);
			for (let i = 0; i < steps; i++)
			{
				gesture({ phase: i === 0 ? 1 : 4, dx: dx / steps, dy: dy / steps });
				await sleep(16);
			}

			gesture({ phase: 8 });
			if (options.momentum)
			{
				for (let i = 0; i < 10; i++)
				{
					await sleep(16);
					gesture({ momentumPhase: i === 0 ? 1 : 4, dx: dx / steps / (i + 2), dy: dy / steps / (i + 2) });
				}

				gesture({ momentumPhase: 8 });
			}

			await sleep(50);
		},

		// A two-finger swipe over the page: "back" (fingers move right) or "forward". AppKit measures swipes in its own
		// units, not these deltas: 6000 px reaches about 0.3 of a swipe, enough to go; 1200 px is cancelled.
		async swipe(direction: "back" | "forward", distance = 8000)
		{
			const area = deps.pageArea();
			// Back scrolls toward the page's left edge.
			await api.scroll({ page: [(area?.width ?? 800) / 2, (area?.height ?? 600) / 2] }, direction === "back" ? -distance : distance, 0, { steps: 20 });
			await sleep(600);
		},

		// Clicks a menu item: menu("View", "Reload").
		menu(...labels: string[])
		{
			const item = findMenuItem(labels);
			item.click();
			return item.label;
		},

		shellEval: (code: string) => deps.shellWindow()?.webContents.executeJavaScript(code, true),
		pageEval: (code: string) => deps.pageWindow()?.webContents.executeJavaScript(code, true),

		navigate(url: string)
		{
			deps.navigate(url);
		},

		// A PNG of the window as on screen: the native layers (page, glass, traffic lights) with the toolbar's web
		// content over them. crop is in window points. Returns the file's path.
		async snapshot(options: { path?: string; crop?: { x: number; y: number; width: number; height: number } } = {})
		{
			const shell = deps.shellWindow();
			if (!shell)
			{
				throw new Error("no browser window");
			}

			const file = options.path ?? path.join(__dirname, "..", "out", "test", "snapshot.png");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const nativeFile = path.join(os.tmpdir(), `microlens-native-${process.pid}.png`);
			const error = deps.captureWindow(nativeFile);
			if (error)
			{
				throw new Error(`window capture: ${error}`);
			}

			const scale = deps.scale();
			const under = nativeImage.createFromPath(nativeFile);
			const over = await shell.webContents.capturePage();
			const { width, height } = under.getSize();
			const base = under.toBitmap();
			// capturePage's image can hold only a 1x representation: take its largest, scaled to the window's pixels.
			const factor = Math.max(...over.getScaleFactors());
			const sized = over.getSize(factor).width === width ? over : nativeImage.createFromBitmap(over.toBitmap({ scaleFactor: factor }), over.getSize(factor)).resize({ width, quality: "best" });
			const top = sized.toBitmap();
			const topWidth = sized.getSize().width;
			const topHeight = Math.min(height, Math.round(top.length / 4 / topWidth));
			// The web view over the native layers, by its alpha (BGRA), as the window server composites them.
			for (let y = 0; y < topHeight; y++)
			{
				for (let x = 0; x < Math.min(width, topWidth); x++)
				{
					const i = (y * topWidth + x) * 4;
					const o = (y * width + x) * 4;
					const a = top[i + 3] / 255;
					for (let c = 0; c < 3; c++)
					{
						// capturePage's pixels are premultiplied.
						base[o + c] = Math.min(255, Math.round(top[i + c] + base[o + c] * (1 - a)));
					}
				}
			}

			fs.rmSync(nativeFile, { force: true });
			let image = nativeImage.createFromBitmap(base, { width, height });
			if (options.crop)
			{
				const c = options.crop;
				image = image.crop({ x: Math.round(c.x * scale), y: Math.round(c.y * scale), width: Math.round(c.width * scale), height: Math.round(c.height * scale) });
			}

			fs.writeFileSync(file, image.toPNG());
			return file;
		},

		fakeHeadset: (link: "ready" | "present" | "absent" | "notWorn" | null) => deps.fakeHeadset(link),
		// Brings the window to the front and activates the app, taking focus from whatever the user is doing. Only
		// with their OK.
		focus()
		{
			app.focus({ steal: true });
			deps.shellWindow()?.focus();
		},
	};

	(globalThis as unknown as { microlensTest: typeof api }).microlensTest = api;
	log("MICROLENS_TEST: test hook on (globalThis.microlensTest)");
}

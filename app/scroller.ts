// The page's scroll bars are drawn natively over it (see setScrollMetrics in native/src/page_view.h); the page's own
// are hidden. This is their mouse handling, on the page area's events before they go to the page: hovering a bar
// widens it, dragging its knob scrolls, and clicking its track pages toward the click. Geometry matches the native
// drawing (AppKit's overlay scroll bar).
import type { ShellInputEvent } from "./shell-protocol";

export interface ScrollMetrics
{
	x: number;
	y: number;
	width: number;
	height: number;
	viewWidth: number;
	viewHeight: number;
}

export interface ScrollerDeps
{
	// The page area's size (points), and the document's scroll (CSS pixels).
	area(): { width: number; height: number } | undefined;
	metrics(): ScrollMetrics | undefined;
	// 0 none, 1 vertical, 2 horizontal.
	setHover(axis: number): void;
	scrollTo(x: number, y: number, smooth: boolean): void;
}

// The strip along the right (or bottom) edge that's the bar's, the track's inset at each end, the shortest knob.
const zone = 16;
const inset = 2;
const minLength = 20;

export function createScroller(deps: ScrollerDeps): (event: ShellInputEvent) => boolean
{
	let hover = 0;
	// While dragging a knob: its axis, and where along the knob it was grabbed (points).
	let drag: { axis: number; grab: number } | null = null;
	// Whether the button that's down was pressed on a bar's track (its release is ours too) or in the page.
	let press: "track" | "page" | null = null;

	// One axis's knob, in points along the page area: start and length; null if it doesn't scroll.
	function knob(axis: number): { at: number; length: number; track: number; range: number; scale: number } | null
	{
		const area = deps.area();
		const m = deps.metrics();
		if (!area || !m)
		{
			return null;
		}

		const content = axis === 1 ? m.height : m.width;
		const view = axis === 1 ? m.viewHeight : m.viewWidth;
		const areaLength = axis === 1 ? area.height : area.width;
		if (content <= view + 1)
		{
			return null;
		}

		const track = areaLength - 2 * inset;
		const length = Math.max(minLength, track * view / content);
		const range = content - view;
		const scroll = axis === 1 ? m.y : m.x;
		return { at: inset + Math.min(1, Math.max(0, scroll / range)) * (track - length), length, track, range, scale: view / areaLength };
	}

	function axisAt(x: number, y: number): number
	{
		const area = deps.area();
		if (!area)
		{
			return 0;
		}

		if (x >= area.width - zone && x <= area.width && knob(1))
		{
			return 1;
		}

		if (y >= area.height - zone && y <= area.height && knob(2))
		{
			return 2;
		}

		return 0;
	}

	function setHover(axis: number): void
	{
		if (axis !== hover)
		{
			hover = axis;
			deps.setHover(axis);
		}
	}

	function scrollAlong(axis: number, scroll: number, smooth: boolean): void
	{
		const m = deps.metrics();
		if (m)
		{
			deps.scrollTo(axis === 2 ? scroll : m.x, axis === 1 ? scroll : m.y, smooth);
		}
	}

	return (event) =>
	{
		const x = event.x ?? 0;
		const y = event.y ?? 0;
		const along = (axis: number) => axis === 1 ? y : x;
		if (drag)
		{
			const k = knob(drag.axis);
			if (event.type === "mouseUp" || !k)
			{
				drag = null;
				setHover(axisAt(x, y));
				return true;
			}

			if (event.type === "mouseMove")
			{
				const start = along(drag.axis) - drag.grab;
				scrollAlong(drag.axis, (start - inset) / Math.max(1, k.track - k.length) * k.range, false);
			}

			return true;
		}

		if (event.type === "mouseLeave")
		{
			setHover(0);
			return false;
		}

		if (event.type === "mouseUp")
		{
			const mine = press === "track";
			press = null;
			setHover(axisAt(x, y));
			return mine;
		}

		const axis = axisAt(x, y);
		if (event.type === "mouseMove" || event.type === "mouseEnter")
		{
			// A drag in the page doesn't widen a bar it passes over.
			setHover(press === "page" ? 0 : axis);
			return false;
		}

		if (event.type === "mouseDown" && axis && event.button !== "right")
		{
			const k = knob(axis)!;
			const at = along(axis);
			if (at >= k.at && at <= k.at + k.length)
			{
				drag = { axis, grab: at - k.at };
			}

			else
			{
				press = "track";
				// A page toward the click, as AppKit's default.
				const m = deps.metrics()!;
				const scroll = axis === 1 ? m.y : m.x;
				const page = (axis === 1 ? m.viewHeight : m.viewWidth) * 0.875;
				scrollAlong(axis, scroll + (at < k.at ? -page : page), true);
			}

			return true;
		}

		if (event.type === "mouseDown")
		{
			press = "page";
		}

		return false;
	};
}

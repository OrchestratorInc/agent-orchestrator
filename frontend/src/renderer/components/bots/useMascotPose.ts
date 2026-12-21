import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { type Pose, rest, turnFrames } from "../../lib/bot-figure";

export const WorkingMascot = createContext<"working" | "paused" | null>(null);

export type Frame = [duration: number, pose: Pose];
const blink: Frame[] = [
	[50, { eyes: "half" }],
	[100, { eyes: "blink" }],
	[50, { eyes: "half" }],
];
const previewBlink: Frame[] = [[1800, rest], ...blink, [1800, rest]];
const play: Frame[] = Array.from({ length: 47 }, (_, i): Frame => [37.5, { play: (i + 1) / 48 }]);
const hop: Frame[] = [
	[110, { hop: 0 }],
	[210, { hop: 1 }],
	[60, { hop: 2 }],
];
const spin: Frame[] = [
	[300, { spin: 0 }],
	[1200, { spin: 1 }],
	[1400, { spin: 2 }],
	[500, { spin: 3 }],
];
/** A face at work thinks for as long as the turn runs; `BotMascot` moves it on the wall clock. */
const thinking: Pose = { think: true };
const sequence: Frame[] = [
	[480, rest],
	...blink,
	[940, rest],
	...play,
	[520, rest],
	[500, { dx: -1 }],
	[500, { dy: -1 }],
	[500, { dx: 1 }],
	[960, rest],
	...hop,
	[620, rest],
	[1060, { eyes: "smile" }],
	[660, rest],
	...blink,
	[960, rest],
	[1060, { eyes: "squint" }],
	[540, rest],
	...turnFrames.map<Frame>((turn) => [140, { turn }]),
	[560, rest],
	...spin,
	[560, rest],
	...play,
	[440, rest],
];

/**
 * Where a loop of `frames` stands at `now`. Every loop runs on the wall clock,
 * not from when its mascot mounted, so a face that mounts again (switching to or
 * back to a session, a reload, the same chat in another pane, scrolling back into
 * view) carries on mid-loop instead of starting over, and two faces of one bot agree.
 */
export function loopPosition(frames: readonly Frame[], now: number): { index: number; left: number } {
	const total = frames.reduce((sum, [duration]) => sum + duration, 0);
	let at = ((now % total) + total) % total;
	for (let index = 0; index < frames.length; index++) {
		const duration = frames[index][0];
		if (at < duration) return { index, left: duration - at };
		at -= duration;
	}
	return { index: 0, left: frames[0][0] };
}

type Pointer = { clientX: number; clientY: number } | null;
const trackers = new Set<(pointer: Pointer) => void>();
let pointer: Pointer = null;
let pending: number | undefined;
function update() {
	pending = undefined;
	for (const track of trackers) track(pointer);
}
function schedule() {
	if (pending === undefined) pending = requestAnimationFrame(update);
}
function move(event: PointerEvent) {
	pointer = event.pointerType === "touch" ? null : { clientX: event.clientX, clientY: event.clientY };
	schedule();
}
function reset() {
	pointer = null;
	schedule();
}
function subscribe(track: (pointer: Pointer) => void) {
	if (!trackers.size) {
		window.addEventListener("pointermove", move);
		window.addEventListener("blur", reset);
		document.documentElement.addEventListener("pointerleave", reset);
		document.addEventListener("scroll", schedule, true);
	}
	trackers.add(track);
	// A mascot that restarts (its agent starts or stops) under a resting pointer
	// looks at it again at once, not on the next move.
	if (pointer) schedule();
	return () => {
		trackers.delete(track);
		if (trackers.size) return;
		window.removeEventListener("pointermove", move);
		window.removeEventListener("blur", reset);
		document.documentElement.removeEventListener("pointerleave", reset);
		document.removeEventListener("scroll", schedule, true);
		if (pending !== undefined) cancelAnimationFrame(pending);
		pending = undefined;
		// A restart unsubscribes and subscribes again in the same commit, so the
		// position is kept until then; once nothing tracks, it is dropped.
		queueMicrotask(() => {
			if (!trackers.size) pointer = null;
		});
	};
}
/** The row a sidebar or choice face sits in: hovering the row counts as hovering the face. */
const ROW = "button, a, [role=button], [role=treeitem]";

function follow(el: SVGSVGElement, sidebar: boolean, point: Pointer): Pose {
	if (!point) return rest;
	const rect = el.getBoundingClientRect();
	if (!rect.width || rect.bottom < 0 || rect.top > window.innerHeight || (!sidebar && rect.height < 32)) return rest;
	const bounds = (sidebar && el.closest(ROW)?.getBoundingClientRect()) || rect;
	const x = point.clientX - rect.left - rect.width / 2;
	const y = point.clientY - rect.top - rect.height * 0.425;
	const distance = Math.hypot(x, y);
	const hover =
		point.clientX >= bounds.left && point.clientX <= bounds.right && point.clientY >= bounds.top && point.clientY <= bounds.bottom;
	if (!hover && (sidebar ? Math.hypot(x / 94, y / 26) >= 1 : distance >= rect.width * 0.96)) return rest;
	const step = (v: number) => (hover && Math.abs(v) >= 0.1 ? Math.sign(v) : 0);
	const yaw = step(x / rect.width);
	const pitch = step((point.clientY - bounds.top) / bounds.height - 0.5);
	const scale = Math.max(distance, rect.width * 0.36);
	return { turn: yaw < 0 ? 13 : yaw > 0 ? 12 : 0, pitch, dx: Math.round(x / scale), dy: pitch ? 0 : Math.round(y / scale) };
}

/** `choice` is a face in a row or cell that picks it: it looks at the pointer, jumps when the row is hovered and plays its instrument once when picked. */
export function useMascotPose(sidebar: boolean, preview: boolean, busy: boolean, blinking: boolean, choice = false) {
	const ref = useRef<SVGSVGElement>(null);
	const working = useContext(WorkingMascot);
	const [pose, setPose] = useState<Pose>(rest);
	// Before paint, so a face that mounts mid-loop is drawn in that pose on its first
	// frame rather than resting for one frame and then jumping.
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || !window.matchMedia || (!working && !sidebar && !preview && !choice)) return;
		const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
		let visible = true;
		let timer: number | undefined;
		let unsubscribe: (() => void) | undefined;
		let unlisten: (() => void) | undefined;
		function stop() {
			window.clearTimeout(timer);
			unsubscribe?.();
			unsubscribe = undefined;
			unlisten?.();
			unlisten = undefined;
		}
		const start = () => {
			stop();
			if (reduced.matches || document.hidden || !visible) {
				setPose(rest);
				return;
			}
			// A paused face rests, not frozen mid-turn or with its eyes shut.
			if (working === "paused") {
				setPose(rest);
				return;
			}
			let gaze = rest;
			let current = rest;
			const frames = blinking ? previewBlink : sequence;
			const idle = () => {
				const at = loopPosition(frames, Date.now());
				let index = at.index;
				const next = (left?: number) => {
					const [duration, frame] = frames[index];
					current = frame;
					setPose(gaze === rest ? frame : { ...frame, ...gaze });
					index = (index + 1) % frames.length;
					timer = window.setTimeout(next, left ?? duration);
				};
				next(at.left);
			};
			if (working) {
				setPose(thinking);
				return;
			}
			setPose(rest);
			const row = choice ? el.closest(ROW) : null;
			if (row) {
				const once = (frames: Frame[]) => {
					window.clearTimeout(timer);
					let index = 0;
					const next = () => {
						// Done: back to what the move interrupted, the thinking pose or the loop, else rest.
						if (index === frames.length && busy) current = thinking;
						else if (index === frames.length && (animate || blinking)) return idle();
						else current = index < frames.length ? frames[index][1] : rest;
						setPose(gaze === rest ? current : { ...current, ...gaze });
						if (index < frames.length) timer = window.setTimeout(next, frames[index++][0]);
					};
					next();
				};
				const jump = () => once(hop);
				const pick = () => once(play);
				row.addEventListener("pointerenter", jump);
				row.addEventListener("click", pick);
				unlisten = () => {
					row.removeEventListener("pointerenter", jump);
					row.removeEventListener("click", pick);
				};
			}
			if (!sidebar && !choice && el.getBoundingClientRect().height < 32) return;
			const animate = !sidebar && !!el.closest("[data-bot-panel]");
			if (busy) {
				current = thinking;
				setPose(thinking);
			} else if (animate || blinking) idle();

			unsubscribe = subscribe((point) => {
				const frame = follow(el, sidebar || choice, point);
				if (frame.turn === gaze.turn && frame.pitch === gaze.pitch && frame.dx === gaze.dx && frame.dy === gaze.dy) return;
				gaze = frame;
				if (busy || blinking || choice) {
					setPose({ ...current, ...gaze });
					return;
				}
				if (animate) {
					window.clearTimeout(timer);
					if (frame === rest) {
						idle();
						return;
					}
				}
				setPose(frame);
			});
		};
		// Any mascot out of view (scrolled away, a hidden pane or rail) stops its loop and its tracking.
		const observer =
			typeof IntersectionObserver !== "undefined"
				? new IntersectionObserver(([entry]) => {
						if (visible === entry.isIntersecting) return;
						visible = entry.isIntersecting;
						start();
					})
				: undefined;
		observer?.observe(el);
		start();
		reduced.addEventListener("change", start);
		document.addEventListener("visibilitychange", start);
		return () => {
			stop();
			observer?.disconnect();
			reduced.removeEventListener("change", start);
			document.removeEventListener("visibilitychange", start);
		};
	}, [sidebar, preview, working, busy, blinking, choice]);
	return { ref, pose };
}

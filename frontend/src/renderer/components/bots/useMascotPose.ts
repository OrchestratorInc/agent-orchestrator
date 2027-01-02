import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { type Frame, hop, idleFrames, loopPosition, play, previewFrames } from "../../../../../packages/shared/orchestrator/bot-idle";
import { type Pose, rest } from "../../lib/bot-figure";

export const WorkingMascot = createContext<"working" | "paused" | null>(null);

export type MascotAnimation = "choice" | "preview";
/** A face at work thinks for as long as the turn runs; `BotMascot` moves it on the wall clock. */
const thinking: Pose = { think: true };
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

export function useMascotPose(sidebar: boolean, large: boolean, busy: boolean, animation?: MascotAnimation) {
	const ref = useRef<SVGSVGElement>(null);
	const working = useContext(WorkingMascot);
	const [pose, setPose] = useState<Pose>(rest);
	// Before paint, so a face that mounts mid-loop is drawn in that pose on its first
	// frame rather than resting for one frame and then jumping.
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || !window.matchMedia || (!working && !sidebar && !large && !animation)) return;
		const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
		const choice = animation === "choice";
		const preview = animation === "preview";
		const started = preview ? Date.now() : 0;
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
				setPose(reduced.matches ? { ...rest } : rest);
				return;
			}
			// A paused face rests, not frozen mid-turn or with its eyes shut.
			if (working === "paused") {
				setPose(rest);
				return;
			}
			let gaze = rest;
			let current = rest;
			const run = (frames: Frame[], loop = false) => {
				window.clearTimeout(timer);
				const at = loop ? loopPosition(frames, Date.now() - started) : { index: 0, left: frames[0][0] };
				let index = at.index;
				const next = (left?: number) => {
					const frame = frames[index];
					current = frame?.[1] ?? (busy ? thinking : rest);
					setPose(gaze === rest ? current : { ...current, ...gaze });
					if (!frame) return;
					index++;
					if (loop && index === frames.length) index = 0;
					timer = window.setTimeout(next, left ?? frame[0]);
				};
				next(at.left);
			};
			const idle = () => run(preview ? previewFrames : idleFrames, true);
			if (working) {
				setPose(thinking);
				return;
			}
			setPose(rest);
			const row = choice ? el.closest(ROW) : null;
			if (row) {
				const jump = () => run(hop);
				const pick = () => run(play);
				row.addEventListener("pointerenter", jump);
				row.addEventListener("click", pick);
				unlisten = () => {
					row.removeEventListener("pointerenter", jump);
					row.removeEventListener("click", pick);
				};
			}
			if (!sidebar && !animation && el.getBoundingClientRect().height < 32) return;
			const animate = !sidebar && !animation && !!el.closest("[data-bot-panel]");
			if (busy) {
				current = thinking;
				setPose(thinking);
			} else if (animate || preview) idle();

			unsubscribe = subscribe((point) => {
				const frame = follow(el, sidebar || choice, point);
				if (frame.turn === gaze.turn && frame.pitch === gaze.pitch && frame.dx === gaze.dx && frame.dy === gaze.dy) return;
				gaze = frame;
				if (busy || animation) {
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
	}, [sidebar, large, working, busy, animation]);
	return { ref, pose };
}

import { useContext, useLayoutEffect, useRef } from "react";
import {
	aimMascot,
	applyTarget,
	buildMascot,
	drawMascot,
	drawResting,
	integrate,
	type MascotGaze,
	type MascotMode,
	type MascotRig,
	PLAY_LENGTH,
	restFor,
	settle,
	snap,
} from "../../lib/bot-mascot-rig";
import type { BotCharacter } from "../../lib/bot-palette";
import { WorkingMascot } from "./useMascotPose";

/** The row a mascot sits in: hovering the row counts as hovering the mascot. A choice hops when hovered and plays when picked. */
export type MascotRow = "sidebar" | "choice";


interface Player {
	el: SVGSVGElement;
	rig: MascotRig;
	mode: MascotMode;
	bounds: Element;
	row: boolean;
	gaze: MascotGaze | null;
	last: number;
	still: boolean;
}
type Pointer = { x: number; y: number } | null;
const players = new Set<Player>();
let pointer: Pointer = null;
let looked = true;
let frame: number | undefined;
let timer: number | undefined;

const clamp = (x: number) => Math.min(1, Math.max(-1, x));
function follow(player: Player, point: Pointer): MascotGaze | null {
	if (!point || player.mode === "chat") return null;
	const rect = player.el.getBoundingClientRect();
	if (!rect.width || rect.bottom < 0 || rect.top > window.innerHeight) return null;
	const bounds = player.bounds === player.el ? rect : player.bounds.getBoundingClientRect();
	const x = point.x - rect.left - rect.width / 2;
	const y = point.y - rect.top - rect.height * 0.45;
	const distance = Math.hypot(x, y);
	const hover = point.x >= bounds.left && point.x < bounds.right && point.y >= bounds.top && point.y < bounds.bottom;
	if (!hover && (player.row ? Math.hypot(x / 94, y / 26) >= 1 : distance >= rect.width * 1.1)) return null;
	if (player.mode === "show") {
		// The preview reacts to the pointer as #12031's faces do: a glance and, over it, a turn and tilt by one step.
		const near = point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
		const dx = point.x - rect.left - rect.width / 2;
		const dy = point.y - rect.top - rect.height * 0.425;
		const far = Math.hypot(dx, dy);
		if (!near && far >= rect.width * 0.96) return null;
		const step = (v: number) => (near && Math.abs(v) >= 0.1 ? Math.sign(v) : 0);
		const yn = step((point.y - rect.top) / rect.height - 0.5);
		const reach = Math.max(far, rect.width * 0.36);
		return { gx: Math.round(dx / reach), gy: yn ? 0 : Math.round(dy / reach), hover: near, xn: step(dx / rect.width), yn };
	}
	const scale = Math.max(distance, rect.width * 0.45);
	return {
		gx: clamp(x / scale),
		gy: clamp(y / scale),
		hover,
		xn: hover ? clamp(x / (bounds.width / 2)) : 0,
		yn: hover ? clamp((point.y - bounds.top - bounds.height / 2) / (bounds.height / 2)) : 0,
	};
}

// One loop for every mascot: all the layout reads, then all the writes.
function tick() {
	frame = undefined;
	const now = Date.now();
	if (!looked) {
		looked = true;
		for (const player of players) player.gaze = follow(player, pointer);
	}
	let moving = false;
	let rest = Number.POSITIVE_INFINITY;
	for (const player of players) {
		const { rig } = player;
		const seconds = Math.min(50, Math.max(0, now - player.last)) / 1000;
		player.last = now;
		applyTarget(rig, aimMascot(rig, player.mode, now, player.gaze));
		integrate(rig.s, seconds);
		// `quiet`, `show` and `idle` faces settle between moves; a playing one keeps drawing until its play is done.
		const sleeps = player.mode === "quiet" || player.mode === "show" || player.mode === "idle";
		const still = sleeps && now - rig.playAt >= PLAY_LENGTH && settle(rig.s);
		if (!still || !player.still) drawMascot(rig, now);
		player.still = still;
		const wait = still ? restFor(rig, player.mode, now) : 0;
		if (wait > 0) rest = Math.min(rest, wait);
		else moving = true;
	}
	if (moving) frame = requestAnimationFrame(tick);
	else if (Number.isFinite(rest)) timer = window.setTimeout(schedule, rest + 2);
}
function schedule() {
	window.clearTimeout(timer);
	timer = undefined;
	if (frame === undefined) frame = requestAnimationFrame(tick);
}
function look() {
	looked = false;
	schedule();
}
function move(event: PointerEvent) {
	pointer = event.pointerType === "touch" ? null : { x: event.clientX, y: event.clientY };
	look();
}
function reset() {
	pointer = null;
	look();
}

function play(el: SVGSVGElement, character: BotCharacter, instrument: boolean, mode: MascotMode, row: MascotRow | undefined, small: boolean) {
	if (!players.size) {
		window.addEventListener("pointermove", move);
		window.addEventListener("blur", reset);
		document.documentElement.addEventListener("pointerleave", reset);
		document.addEventListener("scroll", look, true);
	}
	const now = Date.now();
	const rig = buildMascot(el, character, instrument, small);
	rig.since = now;
	const bounds = (row && el.closest("button, a, [role=button], [role=treeitem]")) || el;
	const player: Player = { el, rig, mode, bounds, row: !!row, gaze: null, last: now, still: false };
	// It starts where its loop stands, not by springing there from rest.
	applyTarget(rig, aimMascot(rig, mode, now, null));
	snap(rig.s);
	drawMascot(rig, now);
	const hop = () => {
		rig.hopAt = Date.now();
		schedule();
	};
	const perform = () => {
		rig.playAt = Date.now();
		schedule();
	};
	const picked = row === "choice" ? perform : hop;
	if (mode !== "chat") bounds.addEventListener("click", picked);
	if (row === "choice") bounds.addEventListener("pointerenter", hop);
	players.add(player);
	// A mascot that restarts under a resting pointer looks at it at once, not on the next move.
	look();
	return () => {
		bounds.removeEventListener("click", picked);
		bounds.removeEventListener("pointerenter", hop);
		players.delete(player);
		if (players.size) return;
		window.removeEventListener("pointermove", move);
		window.removeEventListener("blur", reset);
		document.documentElement.removeEventListener("pointerleave", reset);
		document.removeEventListener("scroll", look, true);
		if (frame !== undefined) cancelAnimationFrame(frame);
		window.clearTimeout(timer);
		frame = timer = undefined;
		// A restart stops and starts in the same commit, so the pointer is kept until then.
		queueMicrotask(() => {
			if (!players.size) pointer = null;
		});
	};
}

/** The preview's mascot: the spring rig of #12052, with its own moves. */
export function useMascotRig(character: BotCharacter, instrument: boolean, row: MascotRow | undefined, preview: boolean, busy: boolean, lively: boolean) {
	const ref = useRef<SVGSVGElement>(null);
	const working = useContext(WorkingMascot);
	// Before paint, so a face that mounts mid-loop is drawn in that pose on its first frame.
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		// A paused face rests, not frozen mid-turn or with its eyes shut.
		if (!window.matchMedia || working === "paused" || (!working && !row && !preview)) {
			drawResting(el, character, instrument);
			return;
		}
		const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
		let visible = true;
		let stop: (() => void) | undefined;
		const start = () => {
			stop?.();
			stop = undefined;
			const height = reduced.matches || document.hidden || !visible ? 0 : el.getBoundingClientRect().height;
			if (!height || (!working && !row && height < 32)) {
				drawResting(el, character, instrument);
				return;
			}
			const mode: MascotMode = working ? "chat" : busy ? "busy" : row ? "quiet" : lively ? "show" : el.closest("[data-bot-panel]") ? "idle" : "face";
			stop = play(el, character, instrument, mode, row, height < 32);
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
			stop?.();
			observer?.disconnect();
			reduced.removeEventListener("change", start);
			document.removeEventListener("visibilitychange", start);
		};
	}, [character, instrument, row, preview, working, busy, lively]);
	return ref;
}

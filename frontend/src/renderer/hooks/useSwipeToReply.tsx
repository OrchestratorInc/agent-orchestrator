import { type RefObject, useCallback, useRef } from "react";
import { Undo2 } from "@/components/app-icons";
import { aoBridge } from "../lib/bridge";
import { SWIPE_BACK_SPRING, springSwing } from "../lib/motion";
import { claimSwipe } from "../lib/swipe-ownership";

const SWIPE_REPLY_ATTRIBUTE = "data-swipe-reply";
const SWIPE_REPLY_ACTION_ATTRIBUTE = "data-swipe-reply-action";
const SWIPE_REPLY_PX = 64;
const OVERPULL_PX = 40;
const AXIS_DECIDE_PX = 8;
const NOTCH_PX = 40;
const MIN_ARM_EVENTS = 4;
const IDLE_MS = 120;
const MOMENTUM_GAP_MS = 120;
const FLICK_PX_PER_MS = 0.5;
const MOMENTUM_DECAY_EVENTS = 4;
const MOMENTUM_SLOWDOWN = 0.7;
const STILL_MS = 50;
const ICON_PX = 16;
const ICON_GAP_PX = 12;
const MAX_RELEASE_VELOCITY = 2000;

type Icon = { box: HTMLElement; glyph: HTMLElement };

type Swipe = {
	mode: "pending" | "tracking" | "done" | "ignored";
	row?: HTMLElement;
	path: EventTarget[];
	sign: 1 | -1;
	reduced: boolean;
	sumX: number;
	sumY: number;
	steps: number;
	pull: number;
	shown: number;
	velocity: number;
	at: number;
	speed: number;
	peak: number;
	sincePeak: number;
	icon?: Icon;
};

type Settling = { animations: Animation[]; values: number[]; startedAt: number; icon?: Icon };

function prefersReducedMotion(): boolean {
	return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function resist(pull: number): number {
	return pull <= SWIPE_REPLY_PX ? pull : SWIPE_REPLY_PX + OVERPULL_PX * (1 - Math.exp(-(pull - SWIPE_REPLY_PX) / OVERPULL_PX));
}

function unresist(shown: number): number {
	if (shown <= SWIPE_REPLY_PX) return Math.max(0, shown);
	return SWIPE_REPLY_PX - OVERPULL_PX * Math.log(1 - Math.min(0.99, (shown - SWIPE_REPLY_PX) / OVERPULL_PX));
}

const rowTransform = (sign: number, x: number) => `translate3d(${(sign * x).toFixed(2)}px, 0, 0)`;
const boxTransform = (sign: number, x: number) => `translate3d(${(-sign * x).toFixed(2)}px, 0, 0)`;
const glyphTransform = (sign: number, x: number) => `translate3d(${(sign * (Math.min(x, SWIPE_REPLY_PX) - ICON_GAP_PX - ICON_PX)).toFixed(2)}px, 0, 0)`;

// Attributes only: a scroll that is not a swipe reads no layout.
function swipeRow(path: EventTarget[], scroller: HTMLElement): HTMLElement | undefined {
	for (const node of path) {
		if (node === scroller) return undefined;
		if (node instanceof HTMLElement && node.hasAttribute(SWIPE_REPLY_ATTRIBUTE)) return node;
	}
	return undefined;
}

function scrollsSideways(path: EventTarget[], row: HTMLElement): boolean {
	for (const node of path) {
		if (node === row) return false;
		if (node instanceof Element && node.scrollWidth > node.clientWidth) {
			const overflowX = getComputedStyle(node).overflowX;
			if (overflowX === "auto" || overflowX === "scroll") return true;
		}
	}
	return false;
}

/** A horizontal trackpad swipe over a bubble row slides it with the fingers and, let go past SWIPE_REPLY_PX, presses the row's own Reply. */
function attachSwipeToReply(scroller: HTMLElement, template: () => HTMLElement | null): () => void {
	let swipe: Swipe | null = null;
	let idleTimer: number | undefined;
	let nativePhases = false;
	let fingersDown = false;
	let lastEndAt = Number.NEGATIVE_INFINITY;
	const settling = new WeakMap<HTMLElement, Settling>();

	const clear = (row: HTMLElement, icon?: Icon) => {
		row.style.removeProperty("transform");
		row.removeAttribute("data-swiping");
		icon?.box.remove();
	};

	const catchSettling = (row: HTMLElement): number => {
		const settle = settling.get(row);
		if (!settle) return 0;
		settling.delete(row);
		const frame = Math.floor((performance.now() - settle.startedAt) / (1000 / 60));
		const x = settle.values[Math.min(settle.values.length - 1, Math.max(0, frame))] ?? 0;
		for (const animation of settle.animations) animation.cancel();
		clear(row, settle.icon);
		return Math.max(0, x);
	};

	const makeIcon = (row: HTMLElement, sign: 1 | -1): Icon | undefined => {
		const box = template()?.cloneNode(true);
		if (!(box instanceof HTMLElement)) return undefined;
		const glyph = box.firstElementChild;
		if (!(glyph instanceof HTMLElement)) return undefined;
		box.dataset.side = sign > 0 ? "start" : "end";
		row.append(box);
		return { box, glyph };
	};

	const paint = (s: Swipe) => {
		if (!s.row || s.reduced) return;
		s.row.style.transform = rowTransform(s.sign, s.shown);
		if (!s.icon) return;
		s.icon.box.style.transform = boxTransform(s.sign, s.shown);
		s.icon.glyph.style.transform = glyphTransform(s.sign, s.shown);
		s.icon.box.toggleAttribute("data-armed", s.shown >= SWIPE_REPLY_PX);
	};

	const reply = (row: HTMLElement) => {
		row.querySelector<HTMLElement>(`[${SWIPE_REPLY_ACTION_ATTRIBUTE}]`)?.click();
	};

	const springBack = (s: Swipe) => {
		const row = s.row;
		if (!row) return;
		if (s.reduced || s.shown <= 0) return clear(row, s.icon);
		const moving = performance.now() - s.at <= STILL_MS ? s.velocity : 0;
		const velocity = Math.max(-MAX_RELEASE_VELOCITY, Math.min(MAX_RELEASE_VELOCITY, moving));
		const { values, durationMs } = springSwing(SWIPE_BACK_SPRING, velocity, s.shown);
		const timing = { duration: durationMs };
		const animations = [row.animate(values.map((x) => ({ transform: rowTransform(s.sign, x) })), timing)];
		if (s.icon) {
			s.icon.box.removeAttribute("data-armed");
			animations.push(
				s.icon.box.animate(values.map((x) => ({ transform: boxTransform(s.sign, x) })), timing),
				s.icon.glyph.animate(values.map((x) => ({ transform: glyphTransform(s.sign, x) })), timing),
			);
		}
		const settle: Settling = { animations, values, startedAt: performance.now(), icon: s.icon };
		settling.set(row, settle);
		row.style.removeProperty("transform");
		void animations[0].finished.then(() => {
			if (settling.get(row) !== settle) return;
			settling.delete(row);
			clear(row, s.icon);
		}, () => undefined);
	};

	// A mouse wheel notch arrives in one or a few large steps; a trackpad swipe ramps up over many.
	const armed = (s: Swipe) => s.steps >= MIN_ARM_EVENTS && s.pull >= SWIPE_REPLY_PX;

	const finish = () => {
		window.clearTimeout(idleTimer);
		idleTimer = undefined;
		const ended = swipe;
		swipe = null;
		if (!ended || ended.mode !== "tracking" || !ended.row) return;
		lastEndAt = performance.now();
		if (!ended.reduced && armed(ended)) reply(ended.row);
		springBack(ended);
	};

	const track = (s: Swipe, pull: number, timeStamp: number) => {
		s.pull = Math.max(0, pull);
		const shown = resist(s.steps < MIN_ARM_EVENTS ? Math.min(s.pull, SWIPE_REPLY_PX - 1) : s.pull);
		s.velocity = ((shown - s.shown) / Math.max(1, timeStamp - s.at)) * 1000;
		s.at = timeStamp;
		s.shown = shown;
		if (s.reduced && s.row && armed(s)) {
			reply(s.row);
			s.mode = "done";
			return;
		}
		paint(s);
	};

	const onWheel = (event: WheelEvent) => {
		if (event.ctrlKey || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return;
		if (nativePhases && !fingersDown) return;
		if (!nativePhases) {
			window.clearTimeout(idleTimer);
			idleTimer = window.setTimeout(finish, IDLE_MS);
		}
		if (!swipe) {
			const path = event.composedPath();
			const row = swipeRow(path, scroller);
			const sign = row?.getAttribute(SWIPE_REPLY_ATTRIBUTE) === "left" ? -1 : 1;
			// Momentum can arrive as a new scroll right after a swipe ends; it is that swipe's.
			const mode = !row ? "ignored" : performance.now() - lastEndAt <= MOMENTUM_GAP_MS ? "done" : "pending";
			swipe = { mode, row, path, sign, reduced: prefersReducedMotion(), sumX: 0, sumY: 0, steps: 0, pull: 0, shown: 0, velocity: 0, at: event.timeStamp, speed: 0, peak: 0, sincePeak: 0 };
		}
		const s = swipe;
		if (s.mode === "ignored") return;
		if (s.mode === "done") return claimSwipe();
		if (!s.row) return;
		// Fingers moving right scroll toward the left edge (negative deltaX).
		const along = -s.sign * event.deltaX;
		s.steps += 1;
		if (s.mode === "pending") {
			if (Math.abs(event.deltaX) >= NOTCH_PX) {
				s.mode = "ignored";
				return;
			}
			s.sumX += event.deltaX;
			s.sumY += event.deltaY;
			if (Math.abs(s.sumX) + Math.abs(s.sumY) < AXIS_DECIDE_PX) return;
			const horizontal = Math.abs(s.sumX) > Math.abs(s.sumY) * 1.5 && -s.sign * s.sumX > 0;
			if (!horizontal || !s.row.querySelector(`[${SWIPE_REPLY_ACTION_ATTRIBUTE}]`) || scrollsSideways(s.path, s.row)) {
				s.mode = "ignored";
				return;
			}
			s.mode = "tracking";
			claimSwipe();
			if (!s.reduced) {
				s.shown = catchSettling(s.row);
				s.row.setAttribute("data-swiping", "");
				s.icon = makeIcon(s.row, s.sign);
			}
			track(s, unresist(s.shown) - s.sign * s.sumX, event.timeStamp);
			return;
		}
		claimSwipe();
		const elapsed = Math.max(1, event.timeStamp - s.at);
		track(s, s.pull + along, event.timeStamp);
		if (along < 0) {
			s.speed = 0;
			s.peak = 0;
			s.sincePeak = 0;
		} else {
			s.speed = s.speed > 0 ? (s.speed + along / elapsed) / 2 : along / elapsed;
			if (s.speed > s.peak) {
				s.peak = s.speed;
				s.sincePeak = 0;
			} else s.sincePeak += 1;
		}
		// Chromium holds the scroll end until momentum stops, up to a second; momentum is a fast swipe that keeps slowing, in repeated steps.
		if (s.mode === "tracking" && s.sincePeak >= MOMENTUM_DECAY_EVENTS && s.peak >= FLICK_PX_PER_MS && s.speed <= s.peak * MOMENTUM_SLOWDOWN && armed(s)) {
			finish();
			swipe = { ...s, mode: "done", row: undefined, icon: undefined };
			if (!nativePhases) idleTimer = window.setTimeout(finish, IDLE_MS);
		}
	};

	const stopPhases = aoBridge.app.onScrollPhase((phase) => {
		nativePhases = true;
		if (phase === "down") {
			fingersDown = true;
			window.clearTimeout(idleTimer);
			return;
		}
		fingersDown = false;
		finish();
	});
	scroller.addEventListener("wheel", onWheel, { passive: true });
	return () => {
		stopPhases();
		scroller.removeEventListener("wheel", onWheel);
		window.clearTimeout(idleTimer);
		if (swipe?.row) clear(swipe.row, swipe.icon);
		swipe = null;
	};
}

/** Swipe to reply on a chat scroller: pass `ref` into its ref and render `<SwipeReplyIcon iconRef={iconRef} />` once. */
export function useSwipeToReply(enabled: boolean) {
	const iconRef = useRef<HTMLSpanElement>(null);
	const detach = useRef<(() => void) | undefined>(undefined);
	const ref = useCallback((node: HTMLElement | null) => {
		detach.current?.();
		detach.current = node && enabled ? attachSwipeToReply(node, () => iconRef.current) : undefined;
	}, [enabled]);
	return { ref, iconRef };
}

/** The Reply icon a swiped bubble uncovers; each swipe draws a copy inside its row. */
export function SwipeReplyIcon({ iconRef }: { iconRef: RefObject<HTMLSpanElement | null> }) {
	return (
		<span hidden aria-hidden="true">
			<span
				ref={iconRef}
				aria-hidden="true"
				data-swipe-reply-icon=""
				className="pointer-events-none absolute inset-0 flex items-center overflow-clip text-muted-foreground data-armed:text-foreground data-[side=end]:justify-end"
			>
				<span className="flex shrink-0">
					<Undo2 aria-hidden="true" className="size-icon-md" />
				</span>
			</span>
		</span>
	);
}

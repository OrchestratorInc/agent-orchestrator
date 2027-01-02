import type { BoardSessionPresentation, KanbanColumn } from "@aoagents/product-ui";
import { motion, useReducedMotion } from "motion/react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { PHONE_SCREEN_WIDTH } from "./OnboardingPhone";

// The right half of each onboarding step: the stage the line-drawn app window
// and phone sit on. Everything is illustration: aria-hidden and inert.

/** The app as it lays out in a 1040x760 window: the same UI at a smaller
 * window size, so the whole window fits the stage at a readable scale. */
export const APP_WIDTH = 1040;
export const APP_HEIGHT = 760;
/** Window inset from the stage's left edge. */
const STAGE_INSET = 40;

/** The iPhone body's width per height, close to iPhone's 393×852 display
 * once the band and bezel are taken off. */
const PHONE_WIDTH_PER_HEIGHT = 0.475;
const PHONE_GAP = 32;
/** Turned on its vertical axis, its face angled away, then squared up as it lands. */
const PHONE_TURN = 40;
const SLIDE_SPRING = { type: "spring", visualDuration: 0.4, bounce: 0.12 } as const;

/** A plain iPhone body as a line drawing: one stroke for the body, a second
 * for the display, side buttons as short strokes. No fill, gloss or shadow;
 * only the display is filled, with the page, so the window behind it does not
 * show through. The screen lays out at the phone's logical width
 * (393pt) and is scaled as one piece to fill the display, like the window. */
function PhoneFrame({ height, children }: { height: number; children: ReactNode }) {
	const width = height * PHONE_WIDTH_PER_HEIGHT;
	const radius = width * 0.17;
	const band = Math.max(1.5, width * 0.009);
	const bezel = width * 0.026;
	const displayWidth = width - 2 * (band + bezel);
	const displayHeight = height - 2 * (band + bezel);
	const screenScale = displayWidth / PHONE_SCREEN_WIDTH;
	const button = (side: "left" | "right", top: number, length: number) => (
		<span
			className="absolute w-[3px] rounded-[2px] border border-(--schematic-line)"
			style={{ [side]: -2.5, top: `${top}%`, height: `${length}%` }}
		/>
	);
	return (
		<div className="relative size-full">
			{button("left", 17, 4.5)}
			{button("left", 25, 8)}
			{button("left", 35, 8)}
			{button("right", 27, 12)}
			<div
				className="relative size-full bg-(--schematic-page) shadow-[inset_0_0_0_1px_var(--schematic-line)]"
				style={{ borderRadius: radius, padding: band }}
			>
				<div className="size-full" style={{ borderRadius: radius - band, padding: bezel }}>
					<div className="relative size-full overflow-hidden shadow-[0_0_0_1px_var(--schematic-line)]" style={{ borderRadius: radius - band - bezel }}>
						<div
							className="absolute left-0 top-0 origin-top-left"
							style={{ width: PHONE_SCREEN_WIDTH, height: displayHeight / screenScale, transform: `scale(${screenScale})` }}
						>
							{children}
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

/** `phone` is the phone's screen; given one, the phone slides in beside the window. */
type AppRect = { left: number; top: number; width: number; height: number };

function sameRect(a: AppRect | null, b: AppRect | null): boolean {
	if (!a || !b) return a === b;
	return Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
}

/** An element's laid-out rect in the window's own (unscaled) coordinates,
 * from the offset chain, so the camera, a sliding page or a card in flight
 * (all transforms) never move what it measures: it is where things land. */
function layoutRect(box: HTMLElement, element: HTMLElement): AppRect | null {
	let left = 0;
	let top = 0;
	let node: HTMLElement | null = element;
	while (node && node !== box) {
		left += node.offsetLeft;
		top += node.offsetTop;
		node = node.offsetParent as HTMLElement | null;
	}
	if (node !== box) return null;
	return { left, top, width: element.offsetWidth, height: element.offsetHeight };
}

const DRAWING_EDGE = "linear-gradient(to right, black 93%, rgb(0 0 0 / 0.6) 96.5%, transparent 100%)";

/** Blur steps for DrawingBlur, softest first. Each comes in along a long ramp
 * overlapping the next, so the blur deepens continuously towards the bottom
 * edge with no band where a layer starts. */
const BLUR_STEPS = [1, 2, 4, 8, 16] as const;
/** The blur only starts this close to the window's bottom edge, so a part of
 * the drawing that merely sits low (the phone) stays sharp; only what runs
 * off the edge goes soft. */
const BLUR_BAND = 96;

/** The drawing goes soft towards the window's bottom edge instead of being
 * cut: blur only, no fade. */
function DrawingBlur() {
	return (
		<div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0" style={{ height: BLUR_BAND }}>
			{BLUR_STEPS.map((blur, index) => {
				const start = (index / BLUR_STEPS.length) * 70;
				const mask = `linear-gradient(to bottom, transparent ${start}%, black ${start + 30}%)`;
				return (
					<div
						key={blur}
						className="absolute inset-0"
						style={{ backdropFilter: `blur(${blur}px)`, WebkitBackdropFilter: `blur(${blur}px)`, maskImage: mask, WebkitMaskImage: mask }}
					/>
				);
			})}
		</div>
	);
}

/** How far the camera may zoom past the fitted window, so text stays crisp. */
/** How far the camera may zoom past the fitted window: enough to read a menu,
 * not so far that the window stops reading as the app. */
const MAX_ZOOM = 1.35;
/** The camera: a soft spring that eases into a framing and can retarget mid-move. */
const CAMERA_SPRING = { type: "spring", visualDuration: 0.6, bounce: 0.08 } as const;

export function PreviewStage({
	children,
	phone,
	phoneShown = false,
	phoneDelay = 0,
	opaque = false,
	frameWidth,
}: {
	children: ReactNode;
	phone?: ReactNode;
	phoneShown?: boolean;
	/** Seconds to hold the phone (and the window's shift) before it slides. */
	phoneDelay?: number;
	/** Paint the window without transparency (as with the setting off). */
	opaque?: boolean;
	/** Lay the stage out at this width whatever its column's current width, so a
	 * collapsing column crops the stage instead of rescaling it. */
	frameWidth?: number;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const reduceMotion = useReducedMotion();
	const [measured, setMeasured] = useState<{ width: number; height: number } | null>(null);
	const size = measured ? { width: frameWidth ?? measured.width, height: measured.height } : null;
	const hasSize = measured !== null;
	// Where the window's center panel sits (same on every step), so the plate
	// can back it with the panel colour when the window turns opaque; and what
	// the current step asks the camera to frame (its [data-preview-focus]
	// elements, ignoring a step that is on its way out).
	const boxRef = useRef<HTMLDivElement>(null);
	const [panel, setPanel] = useState<AppRect | null>(null);
	const [focus, setFocus] = useState<AppRect | null>(null);
	useLayoutEffect(() => {
		const box = boxRef.current;
		if (!box) return;
		const measure = () => {
			const surface = box.querySelector<HTMLElement>(".center-panel-surface");
			const nextPanel = surface ? layoutRect(box, surface) : null;
			if (nextPanel) setPanel((current) => (sameRect(current, nextPanel) ? current : nextPanel));
			const targets = [...box.querySelectorAll<HTMLElement>("[data-preview-focus]")];
			let union: AppRect | null = null;
			for (const target of targets) {
				const rect = layoutRect(box, target);
				if (!rect) continue;
				if (!union) union = rect;
				else {
					const right = Math.max(union.left + union.width, rect.left + rect.width);
					const bottom = Math.max(union.top + union.height, rect.top + rect.height);
					const left = Math.min(union.left, rect.left);
					const top = Math.min(union.top, rect.top);
					union = { left, top, width: right - left, height: bottom - top };
				}
			}
			setFocus((current) => (sameRect(current, union) ? current : union));
		};
		measure();
		const observer = new MutationObserver(measure);
		observer.observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-preview-focus"] });
		return () => observer.disconnect();
	}, [hasSize]);
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		const measure = () => setMeasured({ width: element.clientWidth, height: element.clientHeight });
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	// Fit the whole window with an even margin, never above true size.
	const scale = size ? Math.min(1, (size.width - 2 * STAGE_INSET) / APP_WIDTH, (size.height - 2 * STAGE_INSET) / APP_HEIGHT) : 0;
	const left = size ? (size.width - APP_WIDTH * scale) / 2 : 0;
	const top = size ? (size.height - APP_HEIGHT * scale) / 2 : 0;
	// With the phone: the phone takes the window's height at the left inset,
	// and the window slides right to sit a gap after it, cropped by the stage.
	const windowHeight = APP_HEIGHT * scale;
	const phoneWidth = windowHeight * PHONE_WIDTH_PER_HEIGHT;
	const windowShift = phone != null && phoneShown && size ? STAGE_INSET + phoneWidth + PHONE_GAP - left : 0;
	// Off the stage's left edge with room for the tilted corners.
	const phoneOffset = -(STAGE_INSET + phoneWidth * 1.4 + PHONE_GAP);
	// A soft spring: settles with a hint of overshoot, the same both ways, and
	// picks up mid-flight if the step changes again before it lands.
	const transition = reduceMotion ? { duration: 0 } : { ...SLIDE_SPRING, delay: phoneDelay };
	// The camera: the fitted window, or the focus rect filling the stage with an
	// even margin (never smaller than the fit, at most MAX_ZOOM of it), centred.
	let camera = { x: left, y: top, scale };
	if (focus && size && scale) {
		const zoom = Math.max(scale, Math.min(scale * MAX_ZOOM, (size.width - 2 * STAGE_INSET) / focus.width, (size.height - 2 * STAGE_INSET) / focus.height));
		camera = {
			x: size.width / 2 - (focus.left + focus.width / 2) * zoom,
			y: size.height / 2 - (focus.top + focus.height / 2) * zoom,
			scale: zoom,
		};
	}
	return (
		// Not clipped: the drawing runs on past the stage, under the copy and off
		// the window's edges, like a sheet that keeps going.
		<div ref={ref} aria-hidden="true" inert className="pointer-events-none relative min-h-0 flex-1 select-none">
			<div data-opaque={opaque} className="onboarding-preview-stage absolute inset-y-0 left-0" style={{ width: size?.width ?? "100%" }}>
			{size ? (
				// Its own backdrop root (the no-op filter), so the blur below sees only
				// the drawing, never the wallpaper behind it. A short soft edge at the
				// stage's right boundary keeps a zoomed drawing from running under the
				// copy; the rest of the drawing is never faded.
				<motion.div
					className="absolute inset-0"
					style={{ filter: "blur(0px)", maskImage: DRAWING_EDGE, WebkitMaskImage: DRAWING_EDGE }}
					initial={{ x: 0 }}
					animate={{ x: windowShift }}
					transition={transition}
				>
					<motion.div
						ref={boxRef}
						data-preview-box=""
						className="absolute left-0 top-0"
						style={{ width: APP_WIDTH, height: APP_HEIGHT, originX: 0, originY: 0 }}
						initial={false}
						animate={camera}
						transition={reduceMotion ? { duration: 0 } : CAMERA_SPRING}
					>
						{/* The window's glass, tint and shadow: one persistent plate under
						    whichever step's contents are showing. */}
						<div className="onboarding-preview-plate absolute inset-0 rounded-[16px]">
							{panel ? <div className="onboarding-preview-panel-backing absolute" style={panel} /> : null}
						</div>
						{children}
					</motion.div>
					<DrawingBlur />
				</motion.div>
			) : null}
			{size && phone != null ? (
				<motion.div
					className="absolute z-10"
					style={{ left: STAGE_INSET, top, width: phoneWidth, height: windowHeight }}
					// Slides in turned and squares up as it lands; leaves the same way.
					initial={{ x: phoneOffset, rotateY: PHONE_TURN, transformPerspective: 1400 }}
					animate={phoneShown ? { x: 0, rotateY: 0, transformPerspective: 1400 } : { x: phoneOffset, rotateY: PHONE_TURN, transformPerspective: 1400 }}
					transition={transition}
				>
					<PhoneFrame height={windowHeight}>{phone}</PhoneFrame>
				</motion.div>
			) : null}
			</div>
		</div>
	);
}

export type PreviewCard = {
	id: string;
	title: string;
	provider: string;
	column: KanbanColumn;
	status: BoardSessionPresentation["status"];
	displayStatus?: string;
	minutesAgo: number;
	working?: boolean;
	branch?: string;
	/** The worker's open pull request, shown as the card's PR row. */
	pr?: number;
	/** The file the agent is in, and its change so far, for the detailed card. */
	file?: string;
	diff?: ReadonlyArray<readonly ["+" | "-", string]>;
	added?: number;
	removed?: number;
	/** What the worker is asking you, while it waits on you. */
	question?: string;
};

export type ScenePage = "chat" | "board" | "new";

import { motion, useReducedMotion } from "motion/react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Laptop, LoaderCircle } from "@/components/app-icons";
import { EASE_IN_OUT, EASE_OUT } from "../lib/motion";

/**
 * The Move to cloud dialog's picture, a full-bleed band like the project
 * click notice's preview: the session's own board card (its real title,
 * branch, Working or Idle, and This computer) and a large cloud, the app's
 * filled cloud mark drawn big and named for the destination project.
 * The card winds back to the left, then shoots right out of the band; the
 * session's live mark appears, the card drifts back in small, and the cloud
 * sweeps in from the right and settles in the middle. It loops. Done shows
 * the cloud settled; reduced motion keeps the first frame.
 */

// The band's 400px stage, laid out in pixels so the card's flight is exact.
const STAGE_W = 400;
const CARD_LEFT = 24;
const CARD_TOP = 30;
const CARD_W = 196;
const CLOUD_SIZE = 132;
const CLOUD_LEFT = 252;
const CLOUD_TOP = 12;
/** The cloud mark's visual centre inside its 24px box (x 1.3–22.5, y 4.3–19.6). */
const CLOUD_CENTER_X = CLOUD_LEFT + (11.9 / 24) * CLOUD_SIZE;
const CLOUD_CENTER_Y = CLOUD_TOP + (11.95 / 24) * CLOUD_SIZE;
/** The app's filled cloud mark (Myna cloud-solid), drawn large. */
const CLOUD_PATH =
	"M12.103 4.552c2 .614 3.66 2.175 4.493 4.836 2.05.177 3.997 1.285 5.063 2.803.59.842.932 1.844.82 2.9-.113 1.066-.677 2.087-1.713 2.975-1.116.957-2.676 1.184-3.894 1.184H8.026a6.14 6.14 0 0 1-4.72-2.211c-2-2.263-2.424-4.666-1.773-6.796.64-2.09 2.28-3.812 4.216-4.86 1.935-1.046 4.267-1.472 6.354-.831";

// One loop, keyed in the motion editor. An illustration keeps its own rhythm
// (DESIGN.md Motion), like the first-run drawings.
const LOOP_MS = 3400;
/** The frame Done holds: the cloud has settled in the middle. */
const DONE_MS = 3290;
type Bezier = readonly [number, number, number, number];
const LINEAR: Bezier = [0, 0, 1, 1];
/** The shot: it leaves slowly and arrives fast, as something thrown. */
const SHOT: Bezier = [0.6, 0, 0.9, 0.5];
/** A key: its time in ms, its value, and the ease that runs to the next key. */
type Key = readonly [ms: number, value: number, ease?: Bezier];

const CARD_X: Key[] = [[0, 0], [350, 0, EASE_IN_OUT], [830, -20], [990, -20, SHOT], [1502, 433.8], [1680, 433.8, EASE_OUT], [2930, 331.8]];
const CARD_SCALE: Key[] = [[0, 1], [350, 1, EASE_IN_OUT], [2930, 0.816], [3010, 0.342]];
const CARD_ROTATE_Y: Key[] = [[0, 0], [350, 0, EASE_IN_OUT], [830, 12], [990, 12, SHOT], [1502, 0]];
const CLOUD_X: Key[] = [[0, 250.4, EASE_IN_OUT], [3010, 152.4, EASE_IN_OUT], [3290, -108.8]];
const CLOUD_SCALE: Key[] = [[0, 1], [1502, 1, EASE_OUT], [1662, 1.07, EASE_IN_OUT], [1854, 1], [3010, 1.335]];
const MARK_OPACITY: Key[] = [[0, 0], [1534, 0, EASE_OUT], [1726, 1], [2850, 1, EASE_IN_OUT], [3050, 0]];
const MARK_SCALE: Key[] = [[0, 0.6], [1534, 0.6, EASE_OUT], [1726, 1], [3050, 1], [3060, 0.6]];

/** A track as motion keyframes over the whole loop: held before its first key and after its last. */
function loop(keys: Key[]) {
	const all: Key[] = [...keys];
	if (all[0][0] > 0) all.unshift([0, all[0][1]]);
	const last = all[all.length - 1];
	if (last[0] < LOOP_MS) all.push([LOOP_MS, last[1]]);
	return {
		values: all.map((key) => key[1]),
		transition: {
			duration: LOOP_MS / 1000,
			times: all.map((key) => key[0] / LOOP_MS),
			ease: all.slice(0, -1).map((key) => key[2] ?? LINEAR),
			repeat: Infinity,
		},
	};
}

/** A track's value at one of its key times (or in a hold after it), for the still frames. */
function at(keys: Key[], ms: number) {
	let value = keys[0][1];
	for (const [time, v] of keys) if (time <= ms) value = v;
	return value;
}

const TRACKS = {
	cardX: loop(CARD_X),
	cardScale: loop(CARD_SCALE),
	cardRotateY: loop(CARD_ROTATE_Y),
	cloudX: loop(CLOUD_X),
	cloudScale: loop(CLOUD_SCALE),
	markOpacity: loop(MARK_OPACITY),
	markScale: loop(MARK_SCALE),
};

export type MoveIllustrationState = "idle" | "done";

export function MoveIllustration({ title, branch, project, working, state = "idle" }: {
	title: string;
	branch?: string;
	project: string;
	working: boolean;
	state?: MoveIllustrationState;
}) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const plays = state !== "done" && !reducedMotion;
	const still = state === "done" ? DONE_MS : 0;
	const cloudFill = "color-mix(in oklch, var(--foreground) 13%, var(--sidebar))";

	return (
		<div
			aria-hidden="true"
			className="relative h-44 w-full shrink-0 select-none overflow-hidden border-b border-(--color-border-settings-dialog) bg-sidebar"
			data-testid="move-illustration"
		>
			{/* Perspective reaches only direct children, so it sits on the stage that holds the card.
			    The key remounts it when the loop stops, so Done starts from its own frame. */}
			<div className="absolute inset-y-0 left-1/2 -translate-x-1/2" key={plays ? "loop" : still} style={{ width: STAGE_W, perspective: 700, perspectiveOrigin: "72% 50%" }}>
				{/* The session's board card: winds back, shoots out to the right, drifts back in small. */}
				<motion.div
					animate={plays ? { x: TRACKS.cardX.values, scale: TRACKS.cardScale.values, rotateY: TRACKS.cardRotateY.values } : undefined}
					className="absolute z-[1] rounded-xl border border-(--color-border-overlay) bg-card px-3.5 py-3"
					initial={{ x: at(CARD_X, still), scale: at(CARD_SCALE, still), rotateY: at(CARD_ROTATE_Y, still) }}
					style={{ left: CARD_LEFT, top: CARD_TOP, width: CARD_W }}
					transition={{ x: TRACKS.cardX.transition, scale: TRACKS.cardScale.transition, rotateY: TRACKS.cardRotateY.transition }}
				>
					<span className="flex min-w-0 items-center gap-2">
						<span className="size-1.5 shrink-0 rounded-full bg-status-working" />
						<span className="truncate text-control font-medium text-foreground">{title}</span>
					</span>
					{branch ? <span className="mt-1.5 block truncate pl-3.5 text-xs text-muted-foreground">{branch}</span> : null}
					<span className="mt-2.5 flex items-center justify-between gap-2 border-t border-(--color-border-overlay) pt-2 text-xs">
						{working ? (
							<span className="inline-flex items-center gap-1.5 font-medium text-status-working">
								<LoaderCircle className="size-icon-xs animate-spin motion-reduce:animate-none" />
								{t("activity.active")}
							</span>
						) : (
							<span className="text-muted-foreground">{t("activity.idle")}</span>
						)}
						<span className="inline-flex min-w-0 items-center gap-1 text-passive">
							<Laptop className="size-icon-xs shrink-0" />
							<span className="truncate">{t("shell.orchestratorPreview.thisComputer")}</span>
						</span>
					</span>
				</motion.div>

				{/* The cloud, in front of the card: sweeps in from the right and settles in the middle. */}
				<motion.svg
					animate={plays ? { x: TRACKS.cloudX.values, scale: TRACKS.cloudScale.values } : undefined}
					className="absolute z-[2]"
					fill={cloudFill}
					height={CLOUD_SIZE}
					initial={{ x: at(CLOUD_X, still), scale: at(CLOUD_SCALE, still) }}
					style={{ left: CLOUD_LEFT, top: CLOUD_TOP }}
					transition={{ x: TRACKS.cloudX.transition, scale: TRACKS.cloudScale.transition }}
					viewBox="0 0 24 24"
					width={CLOUD_SIZE}
				>
					<path d={CLOUD_PATH} />
				</motion.svg>

				{/* The session's live mark, while the card is away. */}
				<motion.span
					animate={plays ? { opacity: TRACKS.markOpacity.values, scale: TRACKS.markScale.values } : undefined}
					className="absolute z-[3] grid -translate-x-1/2 -translate-y-1/2 place-items-center text-status-working"
					initial={{ opacity: at(MARK_OPACITY, still), scale: at(MARK_SCALE, still) }}
					style={{ left: CLOUD_CENTER_X, top: CLOUD_CENTER_Y + 4 } as CSSProperties}
					transition={{ opacity: TRACKS.markOpacity.transition, scale: TRACKS.markScale.transition }}
				>
					{working ? <LoaderCircle className="size-icon-md animate-spin motion-reduce:animate-none" /> : <span className="size-2 rounded-full bg-status-working" />}
				</motion.span>

				{/* The destination, named under the cloud's resting place. */}
				<span
					className="absolute flex justify-center text-caption leading-none text-muted-foreground"
					style={{ left: CLOUD_LEFT, top: CLOUD_TOP + CLOUD_SIZE - 4, width: CLOUD_SIZE }}
				>
					<span className="truncate">{project}</span>
				</span>
			</div>
		</div>
	);
}

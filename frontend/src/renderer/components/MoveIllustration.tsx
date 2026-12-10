import { motion, useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import { Laptop, LoaderCircle } from "@/components/app-icons";
import { EASE_IN_OUT, EASE_OUT } from "../lib/motion";

/**
 * The Move to cloud dialog's picture, a full-bleed band like the project
 * click notice's preview: the session's own board card (its real title,
 * branch, Working or Idle, and This computer) and, off to the right, a large
 * cloud, the app's filled cloud mark named for the destination project.
 * The card winds back, then shoots right; the camera follows a beat late,
 * panning across as the card shrinks into the distance and into the cloud.
 * The cloud gives a small bounce, the session's live mark appears on it, and
 * after a moment the scene fades and starts again. Done holds on the cloud;
 * reduced motion keeps the card at rest.
 */

// The band's 400px stage. The scene is wider than the stage and pans under it.
const STAGE_W = 400;
const CARD_LEFT = 24;
const CARD_TOP = 30;
const CARD_W = 196;
const CLOUD_SIZE = 132;
const CLOUD_TOP = 12;
/** Where the cloud's visual centre sits in the scene, off the stage's right edge. */
const CLOUD_CENTER_X = 560;
/** The cloud mark's visual centre inside its 24px box (x 1.3–22.5, y 4.3–19.6). */
const CLOUD_LEFT = CLOUD_CENTER_X - (11.9 / 24) * CLOUD_SIZE;
const CLOUD_CENTER_Y = CLOUD_TOP + (11.95 / 24) * CLOUD_SIZE;
/** The pan that centres the cloud on the stage. */
const CAMERA_END = STAGE_W / 2 - CLOUD_CENTER_X;
/** From the card's centre into the cloud's. */
const FLIGHT = CLOUD_CENTER_X - (CARD_LEFT + CARD_W / 2);
/** The app's filled cloud mark (Myna cloud-solid), drawn large. */
const CLOUD_PATH =
	"M12.103 4.552c2 .614 3.66 2.175 4.493 4.836 2.05.177 3.997 1.285 5.063 2.803.59.842.932 1.844.82 2.9-.113 1.066-.677 2.087-1.713 2.975-1.116.957-2.676 1.184-3.894 1.184H8.026a6.14 6.14 0 0 1-4.72-2.211c-2-2.263-2.424-4.666-1.773-6.796.64-2.09 2.28-3.812 4.216-4.86 1.935-1.046 4.267-1.472 6.354-.831";

// One loop, in ms. An illustration keeps its own rhythm (DESIGN.md Motion),
// like the first-run drawings.
const LOOP_MS = 3700;
/** The still frames: the card at rest, and the camera settled on the cloud. */
const REST_MS = 450;
const DONE_MS = 3000;
type Bezier = readonly [number, number, number, number];
const LINEAR: Bezier = [0, 0, 1, 1];
/** The throw: a hard launch, then a long glide as the card falls into the distance. */
const THROW: Bezier = [0.55, 0, 0.15, 1];
/** The camera: slow to react, then catching up and settling. */
const FOLLOW: Bezier = [0.65, 0, 0.25, 1];
/** A key: its time in ms, its value, and the ease that runs to the next key. */
type Key = readonly [ms: number, value: number, ease?: Bezier];

const SCENE_OPACITY: Key[] = [[0, 0, EASE_OUT], [300, 1], [3250, 1, EASE_IN_OUT], [3500, 0]];
const CAMERA_X: Key[] = [[0, 0], [1180, 0, FOLLOW], [1950, CAMERA_END]];
const CARD_X: Key[] = [[0, 0], [450, 0, EASE_IN_OUT], [900, -22], [1060, -22, THROW], [1900, FLIGHT]];
const CARD_SCALE: Key[] = [[0, 1], [450, 1, EASE_IN_OUT], [900, 0.96], [1060, 0.96, THROW], [1900, 0.36]];
const CARD_ROTATE_Y: Key[] = [[0, 0], [450, 0, EASE_IN_OUT], [900, 14], [1060, 14, THROW], [1900, 0]];
const CARD_OPACITY: Key[] = [[0, 1], [1760, 1, EASE_IN_OUT], [1880, 0]];
const CLOUD_SCALE: Key[] = [[0, 1], [1760, 1, EASE_OUT], [1890, 1.06, EASE_IN_OUT], [2090, 1]];
const MARK_OPACITY: Key[] = [[0, 0], [1840, 0, EASE_OUT], [2040, 1]];
const MARK_SCALE: Key[] = [[0, 0.6], [1840, 0.6, EASE_OUT], [2040, 1]];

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

/** A track's value at a still frame, which falls in a hold, so no easing is needed. */
function at(keys: Key[], ms: number) {
	let value = keys[0][1];
	for (const [time, v] of keys) if (time <= ms) value = v;
	return value;
}

const TRACKS = {
	sceneOpacity: loop(SCENE_OPACITY),
	cameraX: loop(CAMERA_X),
	cardX: loop(CARD_X),
	cardScale: loop(CARD_SCALE),
	cardRotateY: loop(CARD_ROTATE_Y),
	cardOpacity: loop(CARD_OPACITY),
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
	const still = state === "done" ? DONE_MS : REST_MS;
	const cloudFill = "color-mix(in oklch, var(--foreground) 13%, var(--sidebar))";

	return (
		<div
			aria-hidden="true"
			className="relative h-44 w-full shrink-0 select-none overflow-hidden border-b border-(--color-border-settings-dialog) bg-sidebar"
			data-testid="move-illustration"
		>
			<div className="absolute inset-y-0 left-1/2 -translate-x-1/2" style={{ width: STAGE_W }}>
				{/* The scene, which the camera pans. The key remounts it when the loop stops, so a still frame starts clean. */}
				<motion.div
					animate={plays ? { x: TRACKS.cameraX.values, opacity: TRACKS.sceneOpacity.values } : undefined}
					className="absolute inset-0"
					initial={plays ? { x: 0, opacity: 0 } : { x: at(CAMERA_X, still), opacity: at(SCENE_OPACITY, still) }}
					key={plays ? "loop" : still}
					transition={{ x: TRACKS.cameraX.transition, opacity: TRACKS.sceneOpacity.transition }}
				>
					{/* The session's board card: winds back, then is thrown into the cloud. */}
					<motion.div
						animate={plays ? { x: TRACKS.cardX.values, scale: TRACKS.cardScale.values, rotateY: TRACKS.cardRotateY.values, opacity: TRACKS.cardOpacity.values } : undefined}
						className="absolute z-[1] rounded-xl border border-(--color-border-overlay) bg-card px-3.5 py-3"
						initial={{ x: at(CARD_X, still), scale: at(CARD_SCALE, still), rotateY: at(CARD_ROTATE_Y, still), opacity: at(CARD_OPACITY, still) }}
						style={{ left: CARD_LEFT, top: CARD_TOP, width: CARD_W, transformPerspective: 700 }}
						transition={{ x: TRACKS.cardX.transition, scale: TRACKS.cardScale.transition, rotateY: TRACKS.cardRotateY.transition, opacity: TRACKS.cardOpacity.transition }}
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

					{/* The cloud, in front of the card, with a small bounce as the card lands in it. */}
					<motion.svg
						animate={plays ? { scale: TRACKS.cloudScale.values } : undefined}
						className="absolute z-[2]"
						fill={cloudFill}
						height={CLOUD_SIZE}
						initial={{ scale: at(CLOUD_SCALE, still) }}
						style={{ left: CLOUD_LEFT, top: CLOUD_TOP }}
						transition={{ scale: TRACKS.cloudScale.transition }}
						viewBox="0 0 24 24"
						width={CLOUD_SIZE}
					>
						<path d={CLOUD_PATH} />
					</motion.svg>

					{/* The session's live mark, on the cloud once the card lands. */}
					<span className="absolute z-[3] -translate-x-1/2 -translate-y-1/2" style={{ left: CLOUD_CENTER_X, top: CLOUD_CENTER_Y + 4 }}>
						<motion.span
							animate={plays ? { opacity: TRACKS.markOpacity.values, scale: TRACKS.markScale.values } : undefined}
							className="grid place-items-center text-status-working"
							initial={{ opacity: at(MARK_OPACITY, still), scale: at(MARK_SCALE, still) }}
							transition={{ opacity: TRACKS.markOpacity.transition, scale: TRACKS.markScale.transition }}
						>
							{working ? <LoaderCircle className="size-icon-md animate-spin motion-reduce:animate-none" /> : <span className="size-2 rounded-full bg-status-working" />}
						</motion.span>
					</span>

					{/* The destination, named under the cloud. */}
					<span
						className="absolute z-[2] flex justify-center text-caption leading-none text-muted-foreground"
						style={{ left: CLOUD_LEFT, top: CLOUD_TOP + CLOUD_SIZE - 4, width: CLOUD_SIZE }}
					>
						<span className="truncate">{project}</span>
					</span>
				</motion.div>
			</div>
		</div>
	);
}

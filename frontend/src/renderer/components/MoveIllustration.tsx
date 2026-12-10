import { motion, useReducedMotion } from "motion/react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Laptop, LoaderCircle } from "@/components/app-icons";
import { EASE_IN_OUT, EASE_OUT } from "../lib/motion";

/**
 * The Move to cloud dialog's picture, a full-bleed band like the project
 * click notice's preview: the session's own board card (its real title,
 * branch, Working or Idle, and This computer) beside a large cloud, the
 * app's filled cloud mark drawn big and named for the destination project.
 * On open the card winds back to the left, then shoots right in perspective,
 * turning and shrinking into depth, and disappears behind the cloud; the
 * cloud gives a small bounce and the session's live mark appears on it. It
 * plays once and stops there. Done shows that last frame; reduced motion
 * keeps the first.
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
/** From the card's centre to the cloud's. */
const FLIGHT = CLOUD_CENTER_X - (CARD_LEFT + CARD_W / 2);
/** The app's filled cloud mark (Myna cloud-solid), drawn large. */
const CLOUD_PATH =
	"M12.103 4.552c2 .614 3.66 2.175 4.493 4.836 2.05.177 3.997 1.285 5.063 2.803.59.842.932 1.844.82 2.9-.113 1.066-.677 2.087-1.713 2.975-1.116.957-2.676 1.184-3.894 1.184H8.026a6.14 6.14 0 0 1-4.72-2.211c-2-2.263-2.424-4.666-1.773-6.796.64-2.09 2.28-3.812 4.216-4.86 1.935-1.046 4.267-1.472 6.354-.831";

// One run, in seconds. An illustration keeps its own rhythm (DESIGN.md Motion),
// like the first-run drawings: a wind-up, a beat, then the shot.
const DELAY_S = 0.35;
const RUN_S = 1.6;
/** Wind-up ends, the beat ends, the card is behind the cloud. */
const TIMES = [0, 0.3, 0.4, 0.72, 1];
/** The shot: it leaves slowly and arrives fast, as something thrown. */
const SHOT_EASE = [0.6, 0, 0.9, 0.5] as const;
const RUN = { duration: RUN_S, delay: DELAY_S, times: TIMES, ease: [EASE_IN_OUT, EASE_IN_OUT, SHOT_EASE, EASE_IN_OUT] };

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
	const landed = state === "done";
	const plays = !landed && !reducedMotion;
	const cloudFill = "color-mix(in oklch, var(--foreground) 13%, var(--sidebar))";

	return (
		<div
			aria-hidden="true"
			className="relative h-44 w-full shrink-0 select-none overflow-hidden border-b border-(--color-border-settings-dialog) bg-sidebar"
			data-testid="move-illustration"
		>
			{/* Perspective reaches only direct children, so it sits on the stage that holds the card. */}
			<div className="absolute inset-y-0 left-1/2 -translate-x-1/2" style={{ width: STAGE_W, perspective: 700, perspectiveOrigin: "72% 50%" }}>
				{/* The session's board card: winds back, then shoots into the cloud. */}
				{landed ? null : (
					<motion.div
						animate={plays ? { x: [0, -20, -20, FLIGHT, FLIGHT], y: [0, 0, 0, -4, -4], rotateY: [0, 12, 12, -35, -35], scale: [1, 0.97, 0.97, 0.42, 0.42], opacity: [1, 1, 1, 0, 0] } : undefined}
						className="absolute z-[1] rounded-xl border border-(--color-border-overlay) bg-card px-3.5 py-3"
						initial={false}
						style={{ left: CARD_LEFT, top: CARD_TOP, width: CARD_W }}
						transition={{ ...RUN, opacity: { duration: RUN_S, delay: DELAY_S, times: [0, 0.3, 0.66, 0.72, 1], ease: EASE_IN_OUT } }}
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
				)}

				{/* The cloud, in front of the card, with a small bounce as it lands. */}
				<motion.svg
					animate={plays ? { scale: [1, 1, 1, 1.07, 1] } : undefined}
					className="absolute z-[2]"
					fill={cloudFill}
					height={CLOUD_SIZE}
					initial={false}
					style={{ left: CLOUD_LEFT, top: CLOUD_TOP }}
					transition={{ duration: RUN_S, delay: DELAY_S, times: [0, 0.68, 0.72, 0.82, 0.94], ease: EASE_OUT }}
					viewBox="0 0 24 24"
					width={CLOUD_SIZE}
				>
					<path d={CLOUD_PATH} />
				</motion.svg>

				{/* The session's live mark, on the cloud once it lands. */}
				{landed || plays ? <motion.span
					animate={plays ? { opacity: [0, 0, 0, 1, 1], scale: [0.6, 0.6, 0.6, 1, 1] } : undefined}
					className="absolute z-[3] grid -translate-x-1/2 -translate-y-1/2 place-items-center text-status-working"
					initial={plays ? { opacity: 0, scale: 0.6 } : false}
					style={{ left: CLOUD_CENTER_X, top: CLOUD_CENTER_Y + 4 } as CSSProperties}
					transition={{ duration: RUN_S, delay: DELAY_S, times: [0, 0.7, 0.74, 0.86, 1], ease: EASE_OUT }}
				>
					{working ? <LoaderCircle className="size-icon-md animate-spin motion-reduce:animate-none" /> : <span className="size-2 rounded-full bg-status-working" />}
				</motion.span> : null}

				{/* The destination, named under the cloud. */}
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

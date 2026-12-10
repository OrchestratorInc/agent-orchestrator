import { motion, useReducedMotion } from "motion/react";
import type { CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Cloud, Laptop } from "@/components/app-icons";
import { EASE_IN_OUT, EASE_OUT } from "../lib/motion";
import { cn } from "../lib/utils";

/**
 * The Move to cloud dialog's picture: a line drawing of the move, in the
 * first-run illustrations' language (one thin line weight in the foreground
 * at fixed strengths, faces in the surface colour, no fills, glow or
 * gradient). This computer is a laptop whose screen holds the session as a
 * small card with its real title; the cloud is the destination project's
 * window, headed with its real name, with an empty slot. A copy of the card
 * travels the dashed arc between them and settles in the slot, on a slow
 * loop. Once the move is done the card rests in the cloud and the laptop's
 * slot is left empty; with reduced motion nothing travels.
 */

// The drawing is laid out on a fixed 344 × 112 sheet so the card's path is exact.
const SHEET_W = 344;
const SHEET_H = 112;
const DEVICE_W = 132;
const DEVICE_H = 84;
const CLOUD_X = SHEET_W - DEVICE_W;
const CARD_INSET = 8;
const CARD_TOP = 30;
const CARD_W = DEVICE_W - CARD_INSET * 2;
const CARD_H = 30;
/** How far the card travels, laptop screen to cloud slot. */
const TRAVEL = CLOUD_X;
/** How high the arc lifts the card at its middle. */
const ARC_LIFT = 30;
/** One loop: rest on the laptop, cross, rest in the cloud, fade. An illustration loop keeps its own rhythm (DESIGN.md Motion). */
const LOOP_S = 3.8;
const TIMES = [0, 0.18, 0.44, 0.7, 0.92, 1];

const SHEET_STYLE = {
	width: SHEET_W,
	height: SHEET_H,
	"--move-line": "color-mix(in srgb, var(--foreground) 20%, transparent)",
	"--move-line-strong": "color-mix(in srgb, var(--foreground) 34%, transparent)",
} as CSSProperties;

export type MoveIllustrationState = "idle" | "done";

export function MoveIllustration({ title, project, state = "idle" }: { title: string; project: string; state?: MoveIllustrationState }) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const done = state === "done";
	const travels = !done && !reducedMotion;
	const arcMid = CARD_TOP + CARD_H / 2;
	const arcFrom = DEVICE_W - CARD_INSET + 4;
	const arcTo = CLOUD_X + CARD_INSET - 4;
	return (
		<div aria-hidden="true" className="relative mx-auto shrink-0 select-none" data-testid="move-illustration" style={SHEET_STYLE}>
			{/* The arc, drawn under everything that crosses it. */}
			<svg className="absolute inset-0" fill="none" height={SHEET_H} viewBox={`0 0 ${SHEET_W} ${SHEET_H}`} width={SHEET_W}>
				<path
					d={`M ${arcFrom} ${arcMid} C ${arcFrom + 26} ${arcMid - ARC_LIFT - 10}, ${arcTo - 26} ${arcMid - ARC_LIFT - 10}, ${arcTo} ${arcMid}`}
					stroke="var(--move-line-strong)"
					strokeDasharray="2 4"
					strokeLinecap="round"
					strokeWidth={1.25}
				/>
				<path d={`M ${arcTo - 6} ${arcMid - 5} L ${arcTo} ${arcMid} L ${arcTo - 7.5} ${arcMid + 1.5}`} stroke="var(--move-line-strong)" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.25} />
			</svg>

			{/* This computer: a laptop, its screen showing the session. */}
			<div className="absolute top-0 left-0 rounded-md border border-(--move-line-strong)" style={{ width: DEVICE_W, height: DEVICE_H }}>
				<span className="absolute top-3 left-2 h-1 w-10 rounded-full bg-(--move-line)" />
				<span className="absolute right-2 top-3 h-1 w-4 rounded-full bg-(--move-line)" />
				<span className="absolute bottom-3 left-2 h-1 w-16 rounded-full bg-(--move-line)" />
			</div>
			<div className="absolute rounded-b-md border border-t-0 border-(--move-line-strong)" style={{ left: -8, top: DEVICE_H, width: DEVICE_W + 16, height: 6 }} />
			{done ? (
				<SessionSlot left={CARD_INSET} />
			) : (
				<MiniSession className="absolute" style={{ left: CARD_INSET, top: CARD_TOP }} title={title} />
			)}
			<Caption icon={<Laptop aria-hidden="true" className="size-icon-xs shrink-0" />} left={0} label={t("shell.orchestratorPreview.thisComputer")} />

			{/* The cloud: the destination project's window, with the slot the session lands in. */}
			<div className="absolute top-0 rounded-md border border-(--move-line-strong)" style={{ left: CLOUD_X, width: DEVICE_W, height: DEVICE_H }}>
				<div className="flex h-5.5 min-w-0 items-center border-b border-(--move-line) px-2">
					<span className="truncate text-caption leading-none text-muted-foreground">{project}</span>
				</div>
				<span className="absolute bottom-3 left-2 h-1 w-16 rounded-full bg-(--move-line)" />
			</div>
			{done ? (
				<MiniSession className="absolute" style={{ left: CLOUD_X + CARD_INSET, top: CARD_TOP }} title={title} />
			) : (
				<SessionSlot left={CLOUD_X + CARD_INSET} />
			)}
			<Caption icon={<Cloud aria-hidden="true" className="size-icon-xs shrink-0" />} left={CLOUD_X} label={t("shell.cloudProjectBadge")} />

			{/* The copy that crosses, laptop to cloud, on a loop. */}
			{travels ? (
				<motion.div
					animate={{ x: [0, 0, TRAVEL / 2, TRAVEL, TRAVEL, TRAVEL], y: [0, 0, -ARC_LIFT, 0, 0, 0], opacity: [1, 1, 1, 1, 1, 0] }}
					className="absolute"
					initial={false}
					style={{ left: CARD_INSET, top: CARD_TOP }}
					transition={{
						duration: LOOP_S,
						times: TIMES,
						repeat: Infinity,
						x: { duration: LOOP_S, times: TIMES, repeat: Infinity, ease: [EASE_IN_OUT, EASE_IN_OUT, EASE_IN_OUT, EASE_IN_OUT, EASE_IN_OUT] },
						y: { duration: LOOP_S, times: TIMES, repeat: Infinity, ease: [EASE_IN_OUT, EASE_OUT, EASE_IN_OUT, EASE_IN_OUT, EASE_IN_OUT] },
					}}
				>
					<MiniSession title={title} />
				</motion.div>
			) : null}
		</div>
	);
}

/** The session as a card: the live dot, its title and a line of text. */
function MiniSession({ title, className, style }: { title: string; className?: string; style?: CSSProperties }) {
	return (
		<div
			className={cn("flex flex-col justify-center gap-1.5 rounded-sm border border-(--move-line-strong) bg-popover px-2", className)}
			style={{ width: CARD_W, height: CARD_H, ...style }}
		>
			<span className="flex min-w-0 items-center gap-1.5">
				<span className="size-1.5 shrink-0 rounded-full bg-status-working" />
				<span className="truncate text-caption leading-none text-foreground">{title}</span>
			</span>
			<span className="ml-3 h-1 w-3/5 rounded-full bg-(--move-line)" />
		</div>
	);
}

/** Where a session card sits, empty. */
function SessionSlot({ left }: { left: number }) {
	return <div className="absolute rounded-sm border border-dashed border-(--move-line)" style={{ left, top: CARD_TOP, width: CARD_W, height: CARD_H }} />;
}

function Caption({ icon, label, left }: { icon: ReactNode; label: string; left: number }) {
	return (
		<span className="absolute flex items-center justify-center gap-1 text-caption leading-none text-passive" style={{ left, top: DEVICE_H + 16, width: DEVICE_W }}>
			{icon}
			{label}
		</span>
	);
}

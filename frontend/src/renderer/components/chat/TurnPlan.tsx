/**
 * The agent's plan for a turn, as a live checklist.
 *
 * One panel per turn, not a row per revision. The provider re-sends the whole plan
 * every time it changes — a dozen times in a long turn — and the daemon overwrites
 * the turn's copy rather than appending, so this is current state. Rendering each
 * revision would read as though the agent had planned a dozen separate times.
 *
 * Position is load-bearing. It sits at the end of its turn, next to the changed
 * files, because both answer "where has this turn got to" — and because a panel that
 * grows at the end of a turn pushes nothing the reader is looking at. Ticking a step
 * changes no layout at all: the row keeps its height and only the mark and the tone
 * change, so a plan settling under a reader's eyes never moves the text they are on.
 *
 * A long plan scrolls inside a fixed window that follows the step being worked on,
 * fading at whichever edge has more to show. Once every step is done the list folds
 * to its header — the count already says how it went — and opens again if the agent
 * re-plans, unless the reader folded or opened it themselves: their choice sticks.
 * It folds the same way when the turn stops short of the plan (a failure, a stop, a
 * usage limit): the row that says why is then the end of the turn, and the header
 * keeps the count and the step it stopped on.
 *
 * A plan an attempt of the turn left behind when it ended is not the running
 * attempt's plan. It is named as earlier and starts folded, in a row where that
 * attempt ended, until the running attempt sends a plan of its own.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import { ChatMarkdown } from "./ChatMarkdown";
import { Pressable } from "../ui/pressable";
import type { ConversationPlan, PlanStepStatus } from "../../types/conversation";
import { syncEdgeFade as syncViewportEdgeFade } from "../../hooks/useEdgeFade";
import { EASE_OUT, MOTION_S, SHELL_SPRING } from "@/lib/motion";

const STEP_LABEL: Record<PlanStepStatus, string> = {
	pending: "not started",
	in_progress: "in progress",
	completed: "done",
};

/**
 * What the reader chose for each plan, by the turn it belongs to. A plan unmounts
 * when its turn scrolls out of the rendered window or the transcript regroups, and
 * a reader who folded it must not find it open again when it comes back.
 */
const chosenOpen = new Map<string, boolean>();
const CHOSEN_LIMIT = 500;

function rememberChoice(key: string | undefined, open: boolean) {
	if (!key) return;
	chosenOpen.delete(key);
	chosenOpen.set(key, open);
	if (chosenOpen.size > CHOSEN_LIMIT) chosenOpen.delete(chosenOpen.keys().next().value!);
}

/** Opens and folds the body. A spring, so a click mid-fold turns it round instead of restarting it. */
const BODY_SPRING = { type: "spring", ...SHELL_SPRING } as const;

export const TurnPlan = memo(function TurnPlan({
	plan,
	live,
	earlier,
	stopped,
	stateKey,
}: {
	plan: ConversationPlan;
	/** An attempt of the turn that is over left this plan: it is earlier work, folded until the reader opens it. */
	earlier?: boolean;
	/** The turn is still running, so the plan can still change. */
	live?: boolean;
	/** The turn ended before its plan did (it failed, was stopped or hit a limit), and its last row says so. */
	stopped?: boolean;
	/** Keeps the reader's open or folded choice across remounts, such as the turn's id. */
	stateKey?: string;
}) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const done = plan.steps.filter((step) => step.status === "completed").length;
	const allDone = plan.steps.length > 0 && done === plan.steps.length;
	const settled = allDone || Boolean(stopped);
	const [expanded, setExpanded] = useState(() => (stateKey ? chosenOpen.get(stateKey) : undefined) ?? (!settled && !earlier));
	const wasSettled = useRef(settled);
	const viewportRef = useRef<HTMLDivElement>(null);
	const followed = useRef(false);
	const activeStep = activeStepIndex(plan);

	// Fold when the last step is ticked or the turn stops short of it, open again if
	// the agent re-plans or the turn runs again. Only on the change, and never over
	// the reader's own choice: a plan they folded stays folded however the agent
	// revises it, and one they opened stays open.
	useEffect(() => {
		if (wasSettled.current === settled) return;
		wasSettled.current = settled;
		if (stateKey && chosenOpen.has(stateKey)) return;
		setExpanded(!settled);
	}, [settled, stateKey]);

	const toggle = useCallback(() => {
		rememberChoice(stateKey, !expanded);
		setExpanded(!expanded);
	}, [expanded, stateKey]);

	const syncEdgeFade = useCallback(() => {
		if (viewportRef.current) syncViewportEdgeFade(viewportRef.current);
	}, []);

	// Keep the step being worked on in view, centred so the finished step before it
	// stays visible as context. Scrolls only this window, never the transcript, and
	// lands instantly the first time so a plan scrolled back into view does not glide.
	useLayoutEffect(() => {
		const viewport = viewportRef.current;
		if (!expanded || !viewport) {
			followed.current = false;
			return;
		}
		const step = viewport.querySelector<HTMLElement>(`[data-plan-step="${activeStep}"]`);
		const overflow = viewport.scrollHeight - viewport.clientHeight;
		if (step && overflow > 0) {
			const top = Math.min(
				overflow,
				Math.max(0, step.offsetTop - (viewport.clientHeight - step.offsetHeight) / 2),
			);
			viewport.scrollTo({ top, behavior: followed.current && !reducedMotion ? "smooth" : "auto" });
		}
		followed.current = true;
		syncEdgeFade();
	}, [activeStep, expanded, plan.steps.length, reducedMotion, syncEdgeFade]);

	// Steps wrap differently as the column resizes, which changes what overflows.
	useEffect(() => {
		const viewport = viewportRef.current;
		if (!expanded || !viewport) return;
		const observer = new ResizeObserver(syncEdgeFade);
		observer.observe(viewport);
		if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
		return () => observer.disconnect();
	}, [expanded, syncEdgeFade]);

	if (plan.steps.length === 0) return null;
	const total = plan.steps.length;
	// Folded, the header still says where the agent is.
	const currentStep = !expanded && !allDone && !earlier ? plan.steps[activeStep]?.text : undefined;

	return (
		<section
			aria-label="Agent plan"
			// Busy while the agent can still tick steps off, so assistive tech knows the
			// list is changing rather than final.
			aria-busy={Boolean(live) && !allDone}
			className="overflow-hidden rounded-xl border border-border"
			data-turn-plan="true"
		>
			{/* The whole header is the toggle, so the target is the row rather than an icon. */}
			<Pressable
				onClick={toggle}
				aria-expanded={expanded}
				aria-label={expanded ? "Collapse plan" : "Expand plan"}
				className="group/plan flex h-10 w-full items-center gap-2.5 px-3"
			>
				<PlanProgress done={done} total={total} />
				<span className="shrink-0 text-sm font-medium text-foreground">{earlier ? t("chat.plan.earlier") : "Plan"}</span>
				<span className="min-w-0 flex-1 truncate text-left text-sm text-muted-foreground" title={currentStep}>
					{currentStep}
				</span>
				{/* Tabular so the count does not jitter the header as it climbs. The ring
				    already says how far along it is, so the count stays quiet. */}
				<span className="shrink-0 text-xs tabular-nums text-muted-foreground">
					{done}/{total}
				</span>
				<ChevronDown
					aria-hidden="true"
					className={cn(
						"size-icon-sm shrink-0 text-passive transition-[transform,color] duration-moderate ease-out group-hover/plan:text-foreground motion-reduce:transition-none",
						expanded && "rotate-180",
					)}
				/>
			</Pressable>

			<AnimatePresence initial={false}>
				{expanded ? (
					<motion.div
						key="plan-body"
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={
							reducedMotion
								? { duration: 0 }
								: { height: BODY_SPRING, opacity: { duration: MOTION_S.fast, ease: EASE_OUT } }
						}
						className="overflow-hidden"
					>
						{plan.explanation ? (
							// The same row as a step, with an empty mark slot, so the note lines up
							// with the step text and the header label by construction. Markdown like
							// the reply around it, so a path or link reads as its chip.
							<div className="flex gap-2.5 px-3 pb-1.5">
								<span aria-hidden="true" className="w-4 shrink-0" />
								<div className="min-w-0 flex-1" style={{ "--chat-readable-font-size": "var(--text-xs)" } as CSSProperties}>
									<ChatMarkdown text={plan.explanation} muted className="chat-md-small text-xs leading-relaxed" />
								</div>
							</div>
						) : null}

						<div
							ref={viewportRef}
							onScroll={syncEdgeFade}
							className="edge-fade scrollbar-none relative max-h-72 overflow-y-auto"
						>
							{/* A real list, so a screen reader hears "list, 5 items" and the status of each
							    step is spoken rather than left to a colour. */}
							<ol className="flex flex-col px-3 pb-2.5">
								{plan.steps.map((step, index) => (
									<li
										key={`${index}-${step.text}`}
										data-plan-step={index}
										className="flex items-start gap-2.5 py-0.5"
										aria-label={`${step.text} — ${STEP_LABEL[step.status]}`}
									>
										<StepMark status={step.status} live={Boolean(live)} />
										{/* Only the tone changes as a step moves on, so a row being ticked
										    off never re-wraps or moves the rows under it. */}
										<div
											className={cn(
												"min-w-0 flex-1 text-sm leading-5 transition-colors duration-slow ease-out motion-reduce:transition-none",
												step.status === "completed" && "text-passive",
												step.status === "in_progress" && "text-foreground",
												step.status === "pending" && "text-muted-foreground",
											)}
											style={{ "--chat-readable-font-size": "var(--text-sm)" } as CSSProperties}
										>
											{/* The step's colour carries into its markdown. */}
											<ChatMarkdown text={step.text} className="leading-5 text-inherit" />
										</div>
									</li>
								))}
							</ol>
						</div>
					</motion.div>
				) : null}
			</AnimatePresence>
		</section>
	);
});

/** Arc length of the header ring (r = 6). */
const RING = 2 * Math.PI * 6;

/**
 * The header's mark: a ring that fills as steps are done, so how far along the
 * plan is reads at a glance, and a filled tick once it is all done.
 */
export function PlanProgress({ done, total }: { done: number; total: number }) {
	const allDone = total > 0 && done === total;
	return (
		<span aria-hidden="true" className="relative grid size-4 shrink-0 place-items-center">
			<svg
				viewBox="0 0 16 16"
				className={cn(
					"absolute size-4 -rotate-90 transition-[opacity,scale] duration-moderate ease-out motion-reduce:transition-none",
					allDone ? "scale-75 opacity-0" : "scale-100 opacity-100",
				)}
			>
				<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-passive" />
				<circle
					cx="8"
					cy="8"
					r="6"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeLinecap="round"
					strokeDasharray={RING}
					strokeDashoffset={RING * (1 - (total ? done / total : 0))}
					className={cn(
						"text-muted-foreground transition-[stroke-dashoffset,opacity] duration-slow ease-out motion-reduce:transition-none",
						done === 0 && "opacity-0",
					)}
				/>
			</svg>
			<svg
				viewBox="0 0 16 16"
				className={cn(
					// A finished plan is completed work, not an actionable success, so the
					// tick takes the success hue at reduced strength rather than full ready green.
					"absolute size-4 text-success transition-[opacity,scale] duration-moderate ease-out motion-reduce:transition-none",
					allDone ? "scale-100 opacity-100" : "scale-75 opacity-0",
				)}
			>
				<circle cx="8" cy="8" r="7" fill="currentColor" />
				<path
					d="M5 8.3 7 10.3 11.1 6"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.75"
					strokeLinecap="round"
					strokeLinejoin="round"
					className="text-background"
				/>
			</svg>
		</span>
	);
}

/** The step the window follows: the one in progress, else the next to start, else the last. */
function activeStepIndex(plan: ConversationPlan): number {
	const inProgress = plan.steps.findIndex((step) => step.status === "in_progress");
	if (inProgress >= 0) return inProgress;
	const next = plan.steps.findIndex((step) => step.status === "pending");
	return next >= 0 ? next : plan.steps.length - 1;
}

/** The arc's fade (duration-moderate on the step marks). */
const ARC_FADE_MS = 200;

/** True while `on` is, and for `ms` after it turns false. */
function useTrailing(on: boolean, ms: number): boolean {
	const [trailing, setTrailing] = useState(on);
	useEffect(() => {
		if (on) {
			setTrailing(true);
			return undefined;
		}
		const timer = window.setTimeout(() => setTrailing(false), ms);
		return () => window.clearTimeout(timer);
	}, [on, ms]);
	return on || trailing;
}

/**
 * The mark for one step, in a fixed-size slot.
 *
 * Same box whatever the state, because these change while the reader is looking at
 * them: a spinner that is a pixel taller than a tick would nudge every line below it
 * each time a step finished. All three marks are drawn and only the current one is
 * shown, so a step that ticks over cross-fades in place instead of popping.
 *
 * The arc shows only while the turn runs. A turn that has ended, failed or been
 * stopped is not working on anything, so its unfinished step keeps only the faint
 * ring. The arc keeps turning as it fades, so it does not jump back first.
 *
 * Once faded out the arc stops turning. Every step draws one, and every plan in
 * the transcript keeps its steps: a spinning SVG circle is not composited, so
 * each invisible arc cost a style update and a repaint on every frame.
 */
function StepMark({ status, live }: { status: PlanStepStatus; live: boolean }) {
	const shown = (mark: PlanStepStatus) =>
		cn("transition-opacity duration-moderate ease-out motion-reduce:transition-none", status === mark ? "opacity-100" : "opacity-0");
	const turning = useTrailing(status === "in_progress" && live, ARC_FADE_MS);
	return (
		<span aria-hidden="true" className="flex h-5 w-4 shrink-0 items-center justify-center">
			<svg viewBox="0 0 16 16" className="size-icon-sm overflow-visible">
				{/* Not started: a thin ring, present but quiet. */}
				<circle
					cx="8"
					cy="8"
					r="6.75"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.25"
					className={cn("text-passive", shown("pending"))}
				/>
				{/* In progress: a faint ring with an arc turning round it, neutral like the
				    chat's own Working spinner. Unfinished once the turn settles: the ring alone. */}
				<g className={cn("text-foreground", shown("in_progress"))}>
					<circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="1.5" />
					<circle
						cx="8"
						cy="8"
						r="6.75"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.5"
						strokeLinecap="round"
						strokeDasharray="12 43"
						className={cn(
							"origin-center animate-spin transition-opacity duration-moderate [transform-box:fill-box] motion-reduce:animate-none motion-reduce:transition-none",
							!live && "opacity-0",
							!turning && "[animation-play-state:paused]",
						)}
						data-turning={turning ? "" : undefined}
					/>
				</g>
				{/* Done: a soft filled disc whose tick draws itself in as the step finishes.
				    The tick is the light end in both themes: the page colour on light's
				    mid-grey disc (the near-black text colour vanished into it), the text
				    colour on dark's. */}
				<g className={shown("completed")}>
					<circle cx="8" cy="8" r="7.5" fill="currentColor" className="text-passive" />
					<path
						d="M5 8.2 7.1 10.3 11 6.1"
						pathLength={1}
						fill="none"
						stroke="currentColor"
						strokeWidth="1.75"
						strokeLinecap="round"
						strokeLinejoin="round"
						strokeDasharray={1}
						strokeDashoffset={status === "completed" ? 0 : 1}
						className="text-background dark:text-foreground transition-[stroke-dashoffset] delay-75 duration-slow ease-out motion-reduce:transition-none"
					/>
				</g>
			</svg>
		</span>
	);
}

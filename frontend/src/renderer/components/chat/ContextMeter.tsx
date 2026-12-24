/**
 * How full the conversation is.
 *
 * This replaces a bare token total in the chat composer. A total on its own is a
 * number with no scale: it cannot answer the question a user actually has, which
 * is "when will this conversation stop working". That failure is otherwise
 * undiagnosable from the UI, which is what makes it worth a permanent readout
 * rather than an error message after the fact.
 *
 * State is encoded in form as well as in number: a fill that grows, and a colour
 * that shifts at thresholds. Reading the digits is then optional rather than
 * required, which matters for something glanced at rather than studied.
 */

import { useCallback, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { formatTokenCount } from "../../lib/format-token-count";
import { ScrollText } from "../app-icons";
import { Button } from "../ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger, useHoverCardDismiss } from "../ui/hover-card";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import type { ConversationUsage } from "../../types/conversation";

/**
 * Where the fill changes colour.
 *
 * Chosen for what a user can still do at each point rather than for round
 * numbers. Below 70% a long conversation is unremarkable. From 70% it is worth
 * knowing before starting a large task, since the remaining room is no longer
 * most of the window. From 90% the next turn is genuinely at risk, which is a
 * different message from "getting full" and gets the alarm colour.
 */
const CONTEXT_WARN = 0.7;
const CONTEXT_CRITICAL = 0.9;

type Severity = "normal" | "warn" | "critical";

function contextSeverity(fraction: number): Severity {
	if (fraction >= CONTEXT_CRITICAL) return "critical";
	if (fraction >= CONTEXT_WARN) return "warn";
	return "normal";
}

/**
 * Normal usage is informational rather than session activity, so it uses AO's
 * logo blue. Warning is the caution amber, distinct from the red that means the
 * next turn is at risk.
 */
const RING: Record<Severity, string> = {
	normal: "text-logo-accent",
	warn: "text-status-in-review",
	critical: "text-status-exited",
};

/** The card's percentage: plain at normal fullness, in the ring's colour once it warns. */
const PERCENT: Record<Severity, string> = {
	normal: "text-foreground",
	warn: "text-status-in-review",
	critical: "text-status-exited",
};

/* -------------------------------------------------------------------------- */

/** Compacting from the meter: the action, and why it cannot run right now, if it cannot. */
type CompactControl = {
	onCompact: () => void | Promise<unknown>;
	blockedReason?: string;
	/** What compacting does, when it differs from the agent's own compaction. */
	note?: string;
};

export function ContextMeter({
	usage,
	compactsAt,
	onCompact,
	compactBlockedReason,
	compactNote,
	className,
}: {
	usage?: ConversationUsage;
	/** The size at which the agent compacts on its own, such as Claude Code's "200k". */
	compactsAt?: string;
	/** Compacts the conversation now. Set, the readout opens a card with a button for it. */
	onCompact?: () => void | Promise<unknown>;
	/** Why compacting cannot run right now (a turn is running, one is already compacting). */
	compactBlockedReason?: string;
	/** What compacting does here, when it is not the agent's own compaction. */
	compactNote?: string;
	className?: string;
}) {
	if (usage === undefined || (usage.contextUsed <= 0 && usage.contextWindow <= 0)) return null;

	return (
		// Scoped provider, as IntakeFields does: this component is rendered in surfaces
		// that do not all sit under the route-level one, and a tooltip with no provider
		// throws rather than degrading.
		<TooltipProvider>
			<div className={cn("flex shrink-0 items-center gap-2", className)}>
				<ContextReadout
					usage={usage}
					compactsAt={compactsAt}
					compact={onCompact ? { onCompact, blockedReason: compactBlockedReason, note: compactNote } : undefined}
				/>
			</div>
		</TooltipProvider>
	);
}

/** A token count without formatTokenCount's unit, since the card says "tokens" once. */
function tokens(count: number): string {
	return formatTokenCount(count).replace(/ tok$/, "");
}

function ContextReadout({ usage, compactsAt, compact }: { usage: ConversationUsage; compactsAt?: string; compact?: CompactControl }) {
	const { t } = useTranslation();
	const compactsAtLabel = compactsAt ? t("contextMeter.compactsAt", { size: compactsAt.toUpperCase() }) : null;
	const { contextUsed, contextWindow } = usage;

	// Failed turns can report 0 used with a valid model limit. That draws as an
	// empty 0% ring until the next turn reports a real reading. Without a window
	// there is no fraction to draw, so only the used count is shown.
	if (contextWindow <= 0) {
		return (
			<ReadoutCard
				compact={compact}
				headline={<Headline value={tokens(contextUsed)} rest={t("contextMeter.tokensUsed")} />}
				trigger={
					<span
						role="img"
						aria-label={`Context ${contextUsed.toLocaleString()} / unknown`}
						className="relative inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
						data-context-meter=""
						tabIndex={0}
					>
						<svg aria-hidden="true" className="size-5" viewBox="0 0 24 24">
							<circle cx="12" cy="12" fill="none" r="9" stroke="currentColor" strokeWidth="3" />
						</svg>
						<span aria-hidden="true" className="absolute text-caption">?</span>
					</span>
				}
			>
				<p className="text-muted-foreground">The provider has not reported a context window, so how full this conversation is cannot be measured.</p>
				{compactsAtLabel ? <p className="text-muted-foreground">{compactsAtLabel}</p> : null}
			</ReadoutCard>
		);
	}

	// Clamped because a provider that reports slightly over its own window should
	// render as full rather than overflow the track.
	const fraction = Math.min(1, Math.max(0, contextUsed / contextWindow));
	const percent = Math.round(fraction * 100);
	const severity = contextSeverity(fraction);
	const exactUsage = `${contextUsed.toLocaleString()} / ${contextWindow.toLocaleString()}`;

	return (
		<ReadoutCard
			compact={compact}
			headline={<Headline value={tokens(contextUsed)} rest={t("contextMeter.ofWindow", { window: tokens(contextWindow) })} />}
			notes={
				severity !== "normal" ? (
					<p key="warning" className={PERCENT[severity]}>
						{severity === "critical"
							? "The next turn may not fit. Compacting or starting a new conversation will reclaim room."
							: "Room is running low. A long task may not fit."}
					</p>
				) : null
			}
			trigger={
				<div
					className={cn("inline-flex size-7 shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring", RING[severity])}
					data-context-meter=""
					// A progressbar rather than a bare span: the fill is the primary
					// encoding, so a screen reader has to get the same value sighted
					// users get from its length.
					role="progressbar"
					tabIndex={0}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={percent}
					aria-label="Context window used"
					aria-valuetext={`${exactUsage} tokens (${percent}%)`}
				>
					<svg aria-hidden="true" className="size-5 -rotate-90" viewBox="0 0 24 24">
						{/* The whole track in a faint tint of the fill, so a partial ring reads as a gauge, not a spinner. */}
						<circle cx="12" cy="12" fill="none" r="9" stroke="currentColor" strokeWidth="3" strokeOpacity="0.22" />
						<circle
							cx="12" cy="12" fill="none" r="9" stroke="currentColor" strokeWidth="3"
							strokeLinecap="round" pathLength="100"
							// A nearly-empty conversation keeps a visible sliver; a zero reading
							// stays an empty track so it does not look like measured usage.
							strokeDasharray={`${fraction > 0 ? Math.max(fraction * 100, 8) : 0} 100`}
							className="transition-[stroke-dasharray] duration-slow"
						/>
					</svg>
				</div>
			}
		>
			{/* The ring's gauge, laid flat: same colour, so the card reads as the meter opened up. */}
			<div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-foreground/10">
				<div
					className={cn("h-full origin-left rounded-full bg-current transition-transform duration-slow ease-out", RING[severity])}
					style={{ transform: `scaleX(${fraction})` }}
				/>
			</div>
			<div className="flex items-center justify-between gap-3 tabular-nums">
				<span className={PERCENT[severity]}>{t("contextMeter.percentUsed", { percent })}</span>
				{compactsAtLabel ? <span className="text-muted-foreground">{compactsAtLabel}</span> : null}
			</div>
		</ReadoutCard>
	);
}

/** The card's lead: how many tokens the conversation holds, large, and its scale after it. */
function Headline({ value, rest }: { value: string; rest: string }) {
	return (
		<p className="min-w-0 tabular-nums">
			<span className="text-subtitle font-semibold text-foreground">{value}</span>
			<span className="text-muted-foreground">{rest}</span>
		</p>
	);
}

/**
 * The card's layout: the headline with the compact action at its far end, the reading under it, and any notes
 * (a warning, why compacting cannot run) under a hairline.
 */
function ReadoutBody({ headline, action, notes, children }: { headline: ReactNode; action?: ReactNode; notes: ReactNode[]; children: ReactNode }) {
	const shown = notes.filter(Boolean);
	return (
		<div className="flex flex-col gap-2.5 p-3">
			<div className="flex items-center justify-between gap-3">
				{headline}
				{action}
			</div>
			{children}
			{shown.length > 0 ? <div className="flex flex-col gap-1 border-t border-(--color-border-overlay) pt-2.5">{shown}</div> : null}
		</div>
	);
}

/**
 * The details on hover. A tooltip when there is nothing to do; a card when the conversation can be
 * compacted from here, since a tooltip cannot hold a button. The card opens on hover or focus, as
 * the tooltip does, and stays open while the pointer is on it.
 */
function ReadoutCard({
	trigger,
	compact,
	headline,
	notes,
	children,
}: {
	trigger: ReactElement;
	compact?: CompactControl;
	headline: ReactNode;
	notes?: ReactNode;
	children: ReactNode;
}) {
	// Controlled, so a key on the meter can open it without waiting out the hover delay.
	const [open, setOpen] = useState(false);
	if (!compact) {
		return (
			<Tooltip>
				<TooltipTrigger asChild>{trigger}</TooltipTrigger>
				<TooltipContent hideArrow className={READOUT_SURFACE}>
					<ReadoutBody headline={headline} notes={[notes]}>{children}</ReadoutBody>
				</TooltipContent>
			</Tooltip>
		);
	}
	return (
		<HoverCard openDelay={150} open={open} onOpenChange={setOpen}>
			<CompactCard trigger={trigger} compact={compact} headline={headline} notes={notes} onShow={() => setOpen(true)}>
				{children}
			</CompactCard>
		</HoverCard>
	);
}

// A border separates it without the layered shadow's hover halos, in the overlay family's corner.
const READOUT_SURFACE = "w-64 rounded-[var(--radius-overlay,var(--radius-lg))] border border-(--color-border-overlay) bg-overlay p-0 text-label text-popover-foreground shadow-none";
const ENTER_CARD_KEYS = new Set(["Enter", " ", "ArrowDown"]);

/**
 * Radix keeps a hover card's content out of the tab order, so the keyboard reaches the compact
 * button from the meter: Enter, Space or Down moves focus onto it, and Escape or Tab closes the
 * card back to the meter.
 */
function CompactCard({
	trigger,
	compact,
	headline,
	notes,
	onShow,
	children,
}: {
	trigger: ReactElement;
	compact: CompactControl;
	headline: ReactNode;
	notes?: ReactNode;
	onShow: () => void;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const close = useHoverCardDismiss();
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const triggerRef = useRef<HTMLElement | null>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const buttonRef = useRef<HTMLButtonElement | null>(null);
	// Set when a key asks for the button before the card shows: the button takes focus as it mounts.
	const focusOnMount = useRef(false);
	// Whether the keyboard brought focus into the card, so it goes back to the meter when the card closes.
	const enteredByKey = useRef(false);
	const setTrigger = useCallback((node: HTMLElement | null) => {
		triggerRef.current = node;
	}, []);
	const setButton = useCallback((node: HTMLButtonElement | null) => {
		buttonRef.current = node;
		if (!node || !focusOnMount.current) return;
		focusOnMount.current = false;
		node.focus();
	}, []);
	const leave = () => {
		close();
		if (enteredByKey.current) triggerRef.current?.focus();
		enteredByKey.current = false;
	};
	const runCompact = async () => {
		setPending(true);
		setFailed(false);
		try {
			await compact.onCompact();
			leave();
		} catch {
			setFailed(true);
		} finally {
			setPending(false);
		}
	};
	const label = pending ? t("contextMeter.compacting") : t("contextMeter.compactNow");
	const blocked = Boolean(compact.blockedReason);
	// A failure has to be seen without hovering anything, so it sits with the card's notes.
	const failure = failed ? (
		<p key="failed" role="alert" className="text-destructive">{t("contextMeter.compactFailed")}</p>
	) : null;
	return (
		<>
			<HoverCardTrigger
				asChild
				ref={setTrigger}
				onKeyDown={(event) => {
					if (!ENTER_CARD_KEYS.has(event.key)) return;
					event.preventDefault();
					enteredByKey.current = true;
					if (buttonRef.current) return buttonRef.current.focus();
					focusOnMount.current = true;
					onShow();
				}}
				// Focus moving onto the card's button leaves the card open.
				onBlur={(event) => {
					if (event.relatedTarget instanceof Node && contentRef.current?.contains(event.relatedTarget)) event.preventDefault();
				}}
			>
				{trigger}
			</HoverCardTrigger>
			<HoverCardContent
				ref={contentRef}
				side="top"
				align="center"
				animation="enter"
				className={READOUT_SURFACE}
				onEscapeKeyDown={(event) => {
					event.preventDefault();
					leave();
				}}
				// Handled here rather than only in onEscapeKeyDown: with focus on the button its tooltip is the
				// top layer, and would take Escape for itself, leaving the card open.
				onKeyDown={(event) => {
					if (event.key !== "Tab" && event.key !== "Escape") return;
					event.preventDefault();
					leave();
				}}
			>
				<ReadoutBody
					headline={headline}
					notes={[notes, compact.note ? <p key="note">{compact.note}</p> : null, failure]}
					action={
						<Tooltip>
							<TooltipTrigger asChild>
								<Button
									ref={setButton}
									size="none"
									variant="ghost"
									aria-label={label}
									// aria-disabled rather than disabled while blocked: a disabled button gets no pointer
									// events, and its tooltip is where the reason it cannot run is shown.
									aria-disabled={blocked || undefined}
									// Pulled out by its padding so the glyph, not the hover fill, lines up with the card's edge.
									// While blocked, hover and press show no fill, but keyboard focus keeps it as its only cue.
									className="-my-1 -mr-1 size-6 shrink-0 rounded-(--radius-overlay-row,var(--radius-md)) text-muted-foreground hover:text-foreground aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:not-focus-visible:before:opacity-0 aria-disabled:hover:text-muted-foreground"
									disabled={pending}
									onClick={() => {
										if (!blocked) void runCompact();
									}}
								>
									<ScrollText aria-hidden="true" className="size-icon-sm" />
								</Button>
							</TooltipTrigger>
							<TooltipContent side="top" className="max-w-56">{compact.blockedReason ?? label}</TooltipContent>
						</Tooltip>
					}
				>
					{children}
				</ReadoutBody>
			</HoverCardContent>
		</>
	);
}

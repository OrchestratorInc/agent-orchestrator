import { ArrowUp, Bell, Clock, Ellipsis, Folder, PanelLeft, PanelRight, Plus, Search, X } from "@/components/app-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRestoreFocusOnClose } from "../../hooks/useRestoreFocusOnClose";
import { EASE_OUT, MOTION_S } from "../../lib/motion";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { AOMascot } from "../AOMascot";
import { BotMascot } from "../bots/BotMascot";
import { BotWorkingBubble } from "../chat/BotWorkingBubble";
import { REPLY_BUBBLE_CLASS } from "../chat/chatBubble";
import { DEFAULT_CHAT_PLACEHOLDER } from "../chat/ChatComposer";
import { humanBubbleClass } from "../chat/ChatTimelineItems";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogContentClass,
} from "../ui/dialog";

// Two columns: on the left an orchestrator's page in V2, drawn at its real
// size and scaled down as a whole (sidebar, the bot's chat in bubbles, its
// panel); on the right what changes and the choice. A narrow window keeps
// only the words. The bot, its chat and its session are sample data.

/** The product's name, as the sidebar writes it: not translated. */
const PRODUCT = "Orchestrator";
const SAMPLE = { name: "Juno", look: "red", repo: "web-app" } as const;
/** The sidebar's orchestrators: the sample bot first, as the one open. */
const OTHER_BOTS = [SAMPLE, { name: "Pico", look: "teal" }, { name: "docs-site", look: "blue" }] as const;
/** The sample bot's routines, as its panel lists them. */
const ROUTINES = [
	{ name: "projectBots.intro.demo.routine1", schedule: "projectBots.intro.demo.routine1Schedule" },
	{ name: "projectBots.intro.demo.routine2", schedule: "projectBots.intro.demo.routine2Schedule" },
] as const;

// The chat plays in beats: the ask typed into the composer, the ask sent, the
// bot thinking (its face beside the dots, as the chat draws it), its first
// message, then its second, held before it starts over.
const BEAT_MS = [2000, 900, 1600, 1000, 3600] as const;
/** How long the ask takes to type, whatever its length; the rest of the first beat holds it before Send. */
const TYPE_MS = 1400;
const LAST_BEAT = BEAT_MS.length - 1;

function useBeat(reduce: boolean): number {
	const [beat, setBeat] = useState(reduce ? LAST_BEAT : 0);
	useEffect(() => {
		if (reduce) {
			setBeat(LAST_BEAT);
			return;
		}
		const timer = window.setTimeout(() => setBeat((current) => (current === LAST_BEAT ? 0 : current + 1)), BEAT_MS[beat]);
		return () => window.clearTimeout(timer);
	}, [beat, reduce]);
	return beat;
}

/** How much of the ask the composer holds: it fills in during the first beat and empties on Send. */
function useTyped(ask: string, typing: boolean): string {
	const [length, setLength] = useState(0);
	useEffect(() => {
		setLength(0);
		if (!typing) return;
		const timer = window.setInterval(() => setLength((current) => Math.min(ask.length, current + 1)), TYPE_MS / ask.length);
		return () => window.clearInterval(timer);
	}, [ask, typing]);
	return typing ? ask.slice(0, length) : "";
}

function Appear({ show, reduce, className, children }: { show: boolean; reduce: boolean; className?: string; children: ReactNode }) {
	return (
		<AnimatePresence initial={false}>
			{show ? (
				<motion.div
					className={className}
					initial={{ opacity: 0, y: reduce ? 0 : 6 }}
					animate={{ opacity: 1, y: 0 }}
					exit={{ opacity: 0, transition: { duration: reduce ? 0 : MOTION_S.quick, ease: EASE_OUT } }}
					transition={{ duration: reduce ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
				>
					{children}
				</motion.div>
			) : null}
		</AnimatePresence>
	);
}

/** A section of the bot's panel, headed as BotPanel heads its own. */
function PanelSection({ title, children }: { title: string; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-2">
			<div className="flex min-h-7 items-center text-xs font-medium text-muted-foreground">{title}</div>
			{children}
		</div>
	);
}

function BotPagePreview() {
	const { t } = useTranslation();
	const reduce = useReducedMotion() ?? false;
	const beat = useBeat(reduce);
	const typed = useTyped(t("projectBots.intro.demo.ask"), beat === 0 && !reduce);
	const head = "flex h-9 items-center gap-3 px-1.5 text-sm font-medium text-foreground";
	const card = "overflow-hidden rounded-xl bg-card";
	return (
		<div
			role="img"
			aria-label={t("projectBots.intro.previewLabel")}
			className="relative hidden h-[470px] min-w-0 select-none overflow-hidden border-r border-(--color-border-settings-dialog) bg-sidebar md:block"
		>
			{/* The page at its real size, scaled as a whole. */}
			<div aria-hidden="true" className="pointer-events-none absolute top-0 left-0 h-[871px] w-[1130px] origin-top-left scale-[0.54] bg-sidebar">
				{/* Sidebar */}
				<div className="absolute inset-y-0 left-0 flex w-[241px] flex-col px-2.5">
					{/* The panel toggle and search share one right edge, as in the sidebar. */}
					<div className="flex h-[50px] items-center justify-end pr-1.5">
						<PanelLeft className="size-icon-md text-muted-foreground" />
					</div>
					<div className="flex h-8 items-center gap-2 pr-1.5 pl-2">
						<AOMascot className="h-5.5 w-5.5 shrink-0" />
						<span className="flex-1 text-base font-semibold text-foreground">{PRODUCT}</span>
						<Search className="size-icon-md text-muted-foreground" />
					</div>
					<div className={cn(head, "mt-2.5")}>
						<span className="flex-1">{t("shell.orchestrators")}</span>
						<Plus className="size-icon-md text-muted-foreground" />
						<Ellipsis className="size-icon-md text-muted-foreground" />
					</div>
					{OTHER_BOTS.map((bot, index) => (
						<div key={bot.name} className={cn("flex h-8 items-center gap-2.5 rounded-lg pr-2.5 pl-2 text-sm text-foreground", index === 0 && "bg-interactive-active")}>
							<BotMascot color={bot.look} size="sm" />
							<span className="flex-1 truncate">{bot.name}</span>
							{index === 0 ? <span className="text-xs text-muted-foreground">{t("inspector.workersTime.now")}</span> : null}
						</div>
					))}
					<div className={cn(head, "mt-2.5")}>
						<span className="flex-1">{t("inspector.workers")}</span>
						<Plus className="size-icon-md text-muted-foreground" />
						<Ellipsis className="size-icon-md text-muted-foreground" />
					</div>
					<div className="flex items-center gap-2 px-1.5 py-1 text-sm text-foreground">
						<span className="flex min-w-0 flex-1 flex-col gap-0.5">
							<span className="flex items-center gap-2">
								<span className="min-w-0 flex-1 truncate">{t("projectBots.intro.demo.session")}</span>
								<span className="text-xs text-muted-foreground">{t("inspector.workersTime.now")}</span>
							</span>
							<span className="flex items-center gap-1.5 text-xs text-muted-foreground">
								<span className="min-w-0 flex-1 truncate">{SAMPLE.name}</span>
								<AgentAvatar className="size-icon-sm shrink-0" decorative provider="claude-code" />
							</span>
						</span>
					</div>
				</div>

				{/* Top bar: the bot's face and name, then the panel's tab and its toggle */}
				<div className="absolute top-0 right-0 left-[241px] flex h-[50px] items-center gap-2 pr-3 pl-4">
					<BotMascot color={SAMPLE.look} size="sm" />
					<span className="w-[500px] truncate text-sm font-medium text-foreground">{SAMPLE.name}</span>
					<span className="flex h-8 items-center gap-1.5 rounded-lg bg-interactive-active px-2.5 text-sm text-foreground">
						<BotMascot color={SAMPLE.look} size="xs" />
						{SAMPLE.name}
						<X className="size-icon-xs text-muted-foreground" />
					</span>
					<Plus className="size-icon-sm text-muted-foreground" />
					<span className="ml-auto inline-flex size-8 items-center justify-center rounded-lg bg-interactive-active text-foreground">
						<PanelRight className="size-icon-md" />
					</span>
					<Bell className="size-icon-md text-muted-foreground" />
				</div>

				{/* Chat, in bubbles */}
				<div className="absolute top-[50px] bottom-0 left-[241px] flex w-[548px] flex-col gap-5 rounded-t-xl bg-background px-7 pt-5">
					<Appear show={beat >= 1} reduce={reduce} className="flex justify-end">
						<div className={humanBubbleClass()}>{t("projectBots.intro.demo.ask")}</div>
					</Appear>
					<Appear show={beat === 2} reduce={reduce}>
						<BotWorkingBubble face={<BotMascot color={SAMPLE.look} size="sm" />} phrase="thinking" />
					</Appear>
					<Appear show={beat >= 3} reduce={reduce} className="flex min-w-0 flex-col gap-1">
						<div className={REPLY_BUBBLE_CLASS}>{t("projectBots.intro.demo.reply1")}</div>
						<Appear show={beat >= 4} reduce={reduce} className="flex">
							<div className={REPLY_BUBBLE_CLASS}>{t("projectBots.intro.demo.reply2")}</div>
						</Appear>
					</Appear>
					{/* The composer, as the chat draws it: its box, the + and Send */}
					<div className="cursor-chat-composer mt-auto mb-3 flex flex-col gap-3 px-3 py-3">
						<span className={cn("px-1 text-sm", typed ? "text-foreground" : "text-muted-foreground")}>{typed || DEFAULT_CHAT_PLACEHOLDER}</span>
						<span className="flex items-center">
							<Plus className="size-icon-md text-muted-foreground" />
							<span className={cn("ml-auto inline-flex size-7 items-center justify-center rounded-lg", typed ? "bg-foreground text-background" : "bg-interactive-active text-muted-foreground")}>
								<ArrowUp className="size-icon-sm" />
							</span>
						</span>
					</div>
				</div>

				{/* The bot's panel, as BotPanel draws it: its face and name, then routines, sessions and repos */}
				<div className="absolute top-[50px] right-2 bottom-0 flex w-[325px] flex-col gap-6 rounded-t-lg bg-background px-3 pt-5">
					<div className="flex flex-col items-center gap-2">
						<BotMascot color={SAMPLE.look} size="lg" />
						<span className="text-lg font-semibold text-foreground">{SAMPLE.name}</span>
					</div>
					<PanelSection title={t("projectBots.routines.title")}>
						<div className={cn(card, "flex flex-col divide-y divide-border")}>
							{ROUTINES.map((routine) => (
								<div key={routine.name} className="flex items-center gap-3 px-3 py-2.5">
									<span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
										<Clock className="size-icon-sm" />
									</span>
									<span className="flex min-w-0 flex-1 flex-col gap-0.5">
										<span className="truncate text-sm font-medium text-foreground">{t(routine.name)}</span>
										<span className="truncate text-xs text-muted-foreground">{t(routine.schedule)}</span>
									</span>
									{/* A switch, on: drawn, since the preview is a picture. */}
									<span className="flex h-5 w-9 shrink-0 items-center justify-end rounded-full bg-foreground p-0.5">
										<span className="size-4 rounded-full bg-background" />
									</span>
								</div>
							))}
						</div>
					</PanelSection>
					<PanelSection title={t("bots.sessions.title")}>
						<div className={cn(card, "flex h-10 items-center gap-2.5 px-3 text-sm text-foreground")}>
							<span className="size-2 shrink-0 rounded-full bg-status-working" />
							<span className="min-w-0 flex-1 truncate">{t("projectBots.intro.demo.session")}</span>
							<span className="text-xs text-muted-foreground">{t("status.working")}</span>
							<span className="text-xs text-muted-foreground">{t("inspector.workersTime.now")}</span>
						</div>
					</PanelSection>
					<PanelSection title={t("bots.repos.title")}>
						<div className={cn(card, "flex flex-col divide-y divide-border text-sm")}>
							<span className="flex h-10 items-center gap-2.5 px-3 text-foreground">
								<Folder className="size-icon-sm text-muted-foreground" />
								{SAMPLE.repo}
							</span>
							<span className="flex h-10 items-center gap-2.5 px-3 text-muted-foreground">
								<Plus className="size-icon-sm" />
								{t("bots.repos.add")}
							</span>
						</div>
					</PanelSection>
				</div>
			</div>
		</div>
	);
}

const CHANGES = [
	{ title: "projectBots.intro.bubbles.title", body: "projectBots.intro.bubbles.body" },
	{ title: "projectBots.routines.title", body: "projectBots.intro.routines.body" },
	{ title: "projectBots.intro.proactive.title", body: "projectBots.intro.proactive.body" },
] as const;

/**
 * Shown when the Orchestrator V2 switch turns on: a preview of an
 * orchestrator's page in V2 and what changes. Got it keeps V2; Not now turns
 * it back off. Escape only closes it, leaving V2 on.
 */
export function OrchestratorV2Intro({ open, onOpenChange, onContinue, onNotNow }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Got it. Without it, Got it only closes. */
	onContinue?: () => void;
	/** Not now: back to V1. Without it, the button is left out. */
	onNotNow?: () => void;
}) {
	const { t } = useTranslation();
	const gotIt = useRef<HTMLButtonElement>(null);
	// The switch opens it from code, with no trigger for Radix to return focus to.
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className={settingsDialogContentClass}
				data-dialog-layout="confirm"
				data-dialog-size="split"
				data-orchestrator-v2-intro=""
				showCloseButton={false}
				// It opens on Got it, so Enter keeps what the switch just turned on.
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					gotIt.current?.focus();
				}}
				onCloseAutoFocus={restoreFocusOnClose}
			>
				<div className="grid min-h-0 md:grid-cols-[minmax(0,1fr)_330px]">
					<BotPagePreview />
					<div className="flex min-w-0 flex-col">
						<div className="flex flex-col gap-1 px-5 pt-5">
							<DialogTitle>{t("projectBots.intro.title")}</DialogTitle>
							<DialogDescription className="text-settings-muted">{t("projectBots.intro.description")}</DialogDescription>
							<ul className="mt-2.5 flex flex-col gap-2">
								{CHANGES.map((change) => (
									<li key={change.title} className="flex items-start gap-2.5 text-sm">
										<BotMascot color={SAMPLE.look} size="xs" className="mt-0.5" />
										<div className="flex min-w-0 flex-col">
											<span className="font-medium text-foreground">{t(change.title)}</span>
											<span className="text-muted-foreground">{t(change.body)}</span>
										</div>
									</li>
								))}
							</ul>
						</div>
						<div data-slot="dialog-footer" className="mt-auto flex shrink-0 flex-wrap items-center justify-end gap-2 px-3 pt-4 pb-3">
							{onNotNow ? (
								<Button type="button" variant="secondary" onClick={onNotNow}>
									{t("projectBots.intro.notNow")}
								</Button>
							) : null}
							<Button ref={gotIt} type="button" variant="primary" onClick={() => (onContinue ? onContinue() : onOpenChange(false))}>
								{t("projectBots.intro.gotIt")}
							</Button>
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}

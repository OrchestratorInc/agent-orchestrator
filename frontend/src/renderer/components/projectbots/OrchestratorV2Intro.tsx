import { Copy, PanelLeft, PanelRight } from "@/components/app-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRestoreFocusOnClose } from "../../hooks/useRestoreFocusOnClose";
import { EASE_OUT, MOTION_S } from "../../lib/motion";
import { cn } from "../../lib/utils";
import { BotMascot } from "../bots/BotMascot";
import { REPLY_BUBBLE_CLASS } from "../chat/chatBubble";
import { humanBubbleClass } from "../chat/ChatTimelineItems";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "../ui/dialog";

// Laid out like ProjectClickOrchestratorNotice: a page drawn at 1:1 scale and
// cropped by a 312px frame on top, the text and the choice below. The page
// here is an orchestrator's page in V2 at the dialog's width, sidebar
// collapsed: the bot's face and name in the top bar, its chat in bubbles with
// Copy beside the last one, and its panel on the right when there is room for
// both. The bot and the chat are sample data.

const SAMPLE = { name: "Juno", look: "red" } as const;

// The chat plays in beats: empty, the ask, the bot's first message, then its
// second with Copy, held before it starts over.
const BEAT_MS = [400, 900, 1000, 3600] as const;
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
	return (
		<div
			role="img"
			aria-label={t("projectBots.intro.previewLabel")}
			className="@container relative h-[312px] w-full select-none overflow-hidden border-b border-(--color-border-settings-dialog) bg-sidebar"
		>
			<div className="pointer-events-none flex h-[680px] w-full flex-col bg-sidebar">
				{/* macOS title bar band, with the page's top bar: the bot's face and name, and the panel toggle on */}
				<div aria-hidden="true" className="flex h-11 shrink-0 items-center gap-2.5 px-3.5">
					<div className="flex items-center gap-1.5">
						<span className="size-2.5 rounded-full bg-[#ff5f57]/90" />
						<span className="size-2.5 rounded-full bg-[#febc2e]/90" />
						<span className="size-2.5 rounded-full bg-[#28c840]/90" />
					</div>
					<PanelLeft className="size-icon-sm text-passive" />
					<div className="ml-1 flex min-w-0 items-center gap-2">
						<BotMascot color={SAMPLE.look} size="sm" />
						<span className="truncate text-sm font-semibold text-foreground">{SAMPLE.name}</span>
					</div>
					<span className="ml-auto inline-flex size-7 items-center justify-center rounded-md bg-interactive-active text-foreground">
						<PanelRight className="size-icon-md" />
					</span>
				</div>

				<div className="flex min-h-0 flex-1 gap-1 px-2 pb-2">
					{/* Chat, in bubbles */}
					<div className="relative min-w-0 flex-1 overflow-hidden rounded-lg border border-(--color-border-settings-dialog) bg-background">
						<div className="flex flex-col gap-4 px-6 pt-5">
							<Appear show={beat >= 1} reduce={reduce} className="flex justify-end">
								<div className={humanBubbleClass()}>{t("projectBots.intro.demo.ask")}</div>
							</Appear>
							<Appear show={beat >= 2} reduce={reduce} className="flex items-start gap-2">
								<span className="flex w-5 shrink-0 justify-center pt-2.5">
									<BotMascot color={SAMPLE.look} size="sm" />
								</span>
								<div className="flex min-w-0 flex-1 flex-col gap-2">
									<div className={REPLY_BUBBLE_CLASS}>{t("projectBots.intro.demo.reply1")}</div>
									<Appear show={beat >= 3} reduce={reduce} className="flex items-center gap-1">
										<div className={REPLY_BUBBLE_CLASS}>{t("projectBots.intro.demo.reply2")}</div>
										<span className="inline-flex size-7 shrink-0 items-center justify-center text-passive">
											<Copy className="size-icon-sm" />
										</span>
									</Appear>
								</div>
							</Appear>
						</div>
					</div>

					{/* The bot's panel, as BotPanel draws it, cropped at the frame's bottom edge. In a
					    narrow dialog the chat keeps the room, so its last bubble stays above the crop. */}
					<div className="hidden w-[248px] shrink-0 flex-col gap-6 overflow-hidden rounded-lg border border-(--color-border-settings-dialog) bg-background p-4 @2xl:flex">
						<div className="flex flex-col items-center gap-1">
							<BotMascot color={SAMPLE.look} size="lg" className="size-16" />
							<span className="flex h-8 items-center text-heading-sm font-semibold text-foreground">{SAMPLE.name}</span>
						</div>
						<PanelSection title={t("projectBots.objective.title")}>
							<p className="rounded-md border border-input px-3 py-2 text-sm text-foreground">{t("projectBots.intro.demo.objective")}</p>
						</PanelSection>
					</div>
				</div>
			</div>
		</div>
	);
}

const CHANGES = [
	{ title: "projectBots.intro.bubbles.title", body: "projectBots.intro.bubbles.body" },
	{ title: "projectBots.intro.panel.title", body: "projectBots.intro.panel.body" },
	{ title: "projectBots.intro.look.title", body: "projectBots.intro.look.body" },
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
				className={cn(settingsDialogContentClass, "bg-popover")}
				data-dialog-layout="confirm"
				data-dialog-size="wide"
				data-orchestrator-v2-intro=""
				showCloseButton={false}
				// It opens on Got it, so Enter keeps what the switch just turned on.
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					gotIt.current?.focus();
				}}
				onCloseAutoFocus={restoreFocusOnClose}
			>
				<BotPagePreview />
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0")}>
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
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "border-t-0")}>
					{onNotNow ? (
						<Button type="button" variant="secondary" onClick={onNotNow}>
							{t("projectBots.intro.notNow")}
						</Button>
					) : null}
					<Button ref={gotIt} type="button" variant="primary" onClick={() => (onContinue ? onContinue() : onOpenChange(false))}>
						{t("projectBots.intro.gotIt")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

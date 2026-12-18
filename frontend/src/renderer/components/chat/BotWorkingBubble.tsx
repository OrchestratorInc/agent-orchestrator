import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import type { ActivityKind } from "../../types/conversation";
import type { StepIcon } from "./activity-step";
import { REPLY_BUBBLE_CLASS } from "./chatBubble";

export type WorkingPhrase =
	| "thinking" | "reading" | "searching" | "editing" | "checking" | "installing"
	| "saving" | "openingPr" | "web" | "waiting" | "working";

const BY_ICON: Partial<Record<StepIcon, WorkingPhrase>> = {
	read: "reading", list: "reading",
	search: "searching", find: "searching",
	write: "editing", "file-new": "editing", "folder-new": "editing", move: "editing", copy: "editing", delete: "editing", format: "editing",
	test: "checking", build: "checking", check: "checking",
	install: "installing",
	commit: "saving",
	web: "web",
	wait: "waiting",
};

/**
 * What a bot says it is doing, in place of the step itself: a few plain words
 * for the kind of work, never the command or the file. Nothing to say (the turn
 * has started, or the reply is being written) is undefined: the bubble shows only its dots.
 */
export function workingPhrase(step: { kind: ActivityKind; icon?: StepIcon; verb?: string } | undefined, task: string | undefined): WorkingPhrase | undefined {
	if (!step) return task === undefined ? undefined : task === "Thinking" ? "thinking" : "working";
	if (step.kind === "reasoning") return "thinking";
	if (step.kind === "file_change") return "editing";
	// The pull-request mark also covers reading and listing them.
	if (step.icon === "pr") return step.verb?.startsWith("Opening") ? "openingPr" : "working";
	return (step.icon && BY_ICON[step.icon]) ?? "working";
}

/**
 * The live edge of a bot's turn in a bubbles chat: its face and one small bubble
 * with three moving dots and, beside them, what it is doing. No timer, command
 * or output; the dots never restart, the bubble's width follows the words and
 * the words fade in as they change.
 */
export function BotWorkingBubble({ face, phrase, label, away }: {
	face: ReactNode;
	phrase?: WorkingPhrase;
	/** Said as given in place of the phrase: setup, or a compaction. */
	label?: string;
	/** The bubble is fading out or hidden: it keeps the words it left with, so it does not resize as it goes. */
	away?: boolean;
}) {
	const { t } = useTranslation();
	const current = label ?? (phrase ? t(`bots.working.${phrase}`) : undefined);
	const left = useRef(current);
	if (!away) left.current = current;
	const text = away ? left.current : current;
	const words = useRef<HTMLSpanElement>(null);
	const wasAway = useRef(Boolean(away));
	// Coming back, the bubble is already the size of its new words: only words that change in view ease the width.
	const [size, setSize] = useState<{ width?: number; snap: boolean }>({ snap: true });
	useLayoutEffect(() => {
		if (words.current) setSize({ width: words.current.offsetWidth, snap: wasAway.current });
		wasAway.current = Boolean(away);
	}, [text, away]);
	return (
		<div className="bot-typing-enter flex min-w-0 items-center gap-2" role="status" aria-label={text ?? t("bots.working.working")} data-testid="bot-working-bubble" data-working={phrase ?? (label ? "label" : "quiet")}>
			<span aria-hidden="true" className="flex w-5 shrink-0 justify-center">{face}</span>
			<div className={cn(REPLY_BUBBLE_CLASS, "select-none text-muted-foreground")}>
				{/* Flex, not block: an inline-flex line in a block box keeps room for a
				    descender under it, which stood the bubble 1.5px taller than a line of
				    reply, so the turn shifted when the reply took its place. */}
				<div className={cn("flex overflow-hidden", !size.snap && "transition-[width] duration-200 ease-out motion-reduce:transition-none")} style={{ width: size.width }}>
					<span ref={words} className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap">
						<span aria-hidden="true" data-testid="bot-working-dots" className="inline-flex h-5 items-center gap-1.5 px-0.5">
							<span className="bot-typing-dot" />
							<span className="bot-typing-dot" />
							<span className="bot-typing-dot" />
						</span>
						{text ? <span key={text} className="chat-live-label inline-block">{text}</span> : null}
					</span>
				</div>
			</div>
		</div>
	);
}

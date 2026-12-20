import { useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ActivityKind } from "../../types/conversation";
import type { StepIcon } from "./activity-step";
import { WorkingMascot } from "../bots/useMascotPose";
import { WorkingSweep } from "./WorkingSweep";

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
 * has started, or the reply is being written) is undefined: the row shows only the face.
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
 * The live edge of a bot's turn in a bubbles chat: its face, moving while it
 * works, and beside it, outside any bubble, what
 * it is doing, with the light sweep the live row has in every chat. No timer,
 * command or output; the words fade in as they change. The line is as tall as a
 * line of reply, so the reply takes its place without moving the turn.
 */
export function BotWorkingBubble({ face, phrase, label, away }: {
	face: ReactNode;
	phrase?: WorkingPhrase;
	/** Said as given in place of the phrase: setup, or a compaction. */
	label?: string;
	/** The row is fading out or hidden: it keeps the words it left with, so they do not change as it goes. */
	away?: boolean;
}) {
	const { t } = useTranslation();
	const current = label ?? (phrase ? t(`bots.working.${phrase}`) : undefined);
	const left = useRef(current);
	if (!away) left.current = current;
	const text = away ? left.current : current;
	return (
		<div className="bot-typing-enter flex min-w-0 items-center gap-3" role="status" aria-label={text ?? t("bots.working.working")} data-testid="bot-working-bubble" data-working={phrase ?? (label ? "label" : "quiet")}>
			<span aria-hidden="true" className="flex w-5 shrink-0 justify-center" data-testid="bot-working-face">
				<WorkingMascot.Provider value={away ? "paused" : "working"}>{face}</WorkingMascot.Provider>
			</span>
			{/* The reply bubble's type and vertical padding (styles.css), so this line and a
			    line of reply stand the same height; the line is kept with nothing to say. */}
			<div className="bot-working-label chat-bubble flex min-w-0 select-none text-sm leading-body-md">
				{text ? (
					<span key={text} className="chat-live-label chat-working-sweep-host min-w-0 truncate">
						<span className="text-muted-foreground">{text}</span>
						<WorkingSweep text={text} />
					</span>
				) : <span className="min-h-lh" />}
			</div>
		</div>
	);
}

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ActivityKind } from "../../types/conversation";
import type { StepIcon } from "./activity-step";
import { WorkingMascot } from "../bots/useMascotPose";
import { WorkingSweep } from "./WorkingSweep";

export type WorkingPhrase =
	| "thinking" | "reading" | "searching" | "editing" | "checking" | "installing"
	| "saving" | "openingPr" | "web" | "waiting" | "working"
	/** The turn waits on the reader: a question or an approval. */
	| "you";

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
 * works, and beside it, outside any bubble, what it is doing, with the light
 * sweep the live row has in every chat. No timer, command or output. The row is
 * one line, as tall as a line of reply, for the whole turn, and always has words:
 * with nothing more specific to say it is "Working on it". New words replace the
 * old ones in place, at once, cut to the line, with no fade and nothing growing
 * or shrinking, so neither the face nor the chat around it moves.
 */
export function BotWorkingBubble({ face, phrase, label, resting }: {
	face: ReactNode;
	phrase?: WorkingPhrase;
	/** Said as given in place of the phrase: setup, or a compaction. */
	label?: string;
	/** The bot only waits (on something, or on the reader): the face rests. */
	resting?: boolean;
}) {
	const { t } = useTranslation();
	const text = label ?? t(`bots.working.${phrase ?? "working"}`);
	return (
		<div className="flex min-w-0 items-center gap-3" role="status" aria-label={text} data-testid="bot-working-bubble" data-working={label ? "label" : (phrase ?? "working")}>
			<span aria-hidden="true" className="flex w-5 shrink-0 justify-center" data-testid="bot-working-face">
				<WorkingMascot.Provider value={resting ? "paused" : "working"}>{face}</WorkingMascot.Provider>
			</span>
			{/* The reply bubble's type and vertical padding (styles.css), so this line and a
			    line of reply stand the same height. */}
			<div className="bot-working-label chat-bubble flex min-w-0 select-none text-sm leading-body-md">
				<span className="chat-working-sweep-host min-w-0 truncate">
					<span className="text-muted-foreground">{text}</span>
					<WorkingSweep text={text} />
				</span>
			</div>
		</div>
	);
}

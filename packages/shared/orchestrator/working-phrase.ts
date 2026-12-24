import type { StepIcon } from "../chat/activity-step";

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
export function workingPhrase(step: { kind: string; icon?: StepIcon; verb?: string } | undefined, task: string | undefined): WorkingPhrase | undefined {
	if (!step) return task === undefined ? undefined : task === "Thinking" ? "thinking" : "working";
	if (step.kind === "reasoning") return "thinking";
	if (step.kind === "file_change") return "editing";
	// The pull-request mark also covers reading and listing them.
	if (step.icon === "pr") return /^Open(?:ing|ed) /.test(step.verb ?? "") ? "openingPr" : "working";
	if (step.icon === "commit" && step.verb?.startsWith("View")) return "reading";
	return (step.icon && BY_ICON[step.icon]) ?? "working";
}

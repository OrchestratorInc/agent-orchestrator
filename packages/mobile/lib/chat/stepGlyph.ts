import type { StepIcon } from "../../../shared/chat/activity-step";
import type { RunKind } from "../../../shared/chat/activity-summary";
import type { FeatherIconName } from "../icons";

/** The mark beside a step, by what the step did: the desktop's Lucide set. */
const STEP_GLYPHS: Record<StepIcon, FeatherIconName> = {
	list: "folder-open",
	read: "file-text",
	search: "search",
	find: "file-search",
	git: "git-branch",
	commit: "git-commit",
	pr: "git-pull-request",
	issue: "circle-dot",
	release: "tag",
	web: "globe",
	"folder-new": "folder-plus",
	"file-new": "file-plus",
	write: "file-pen",
	move: "arrow-right-left",
	copy: "copy",
	delete: "trash-2",
	test: "flask-conical",
	install: "package",
	build: "hammer",
	check: "check-circle",
	format: "paintbrush",
	wait: "clock",
	container: "box",
	database: "database",
	cloud: "cloud",
	tool: "tool",
	run: "square-terminal",
};

export function stepGlyph(icon: StepIcon | undefined): FeatherIconName {
	return icon ? STEP_GLYPHS[icon] : "square-terminal";
}

/** The mark a run of steps leads with: the kind of step it holds most of. */
const RUN_GLYPHS: Record<RunKind, FeatherIconName> = {
	edit: "file-pen",
	execute: "square-terminal",
	read: "file-text",
	search: "search",
	fetch: "globe",
	other: "tool",
};

export function runGlyph(kind: RunKind): FeatherIconName {
	return RUN_GLYPHS[kind];
}

/** Targets that are code or a pattern read in the code face; file names read as words. */
export function stepTargetIsCode(icon: StepIcon | undefined): boolean {
	return icon === "search" || icon === "find" || icon === "git" || icon === "commit" || icon === "pr" || icon === "issue" || icon === "release" || icon === "run";
}

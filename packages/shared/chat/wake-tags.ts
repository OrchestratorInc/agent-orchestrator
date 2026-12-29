const TAGS = ["[now]", "[ask]", "[digest]", "[silent]"];
const HIDDEN_TAGS = ["[digest]", "[silent]"];
const LEADING_MARKS = /^[\s*_>#~`-]+/;
const LEADING_TAG = /^[\s*_>#~`-]*\[(?:now|ask|digest|silent)\](?!\()[*_~`]*\s*/i;
const ONLY_DOTS = /^[\s*_]*(?:\.{3}|…)[.…]*[\s*_]*$/;
/** Paragraphs of only an ellipsis before what a reply says: an agent can write one as a block of its own first. */
const LEADING_DOTS = /^(?:\s*[*_]*(?:\.{3}|…)[.…]*[*_]*[ \t]*\r?\n(?:[ \t]*\r?\n)+)+(?=\s*\S)/;
const MAY_BECOME_DOTS = /^\s*\.{1,2}$/;
/** What ask_user returns when the user has not answered in time (backend/pkg/askuser). */
const UNANSWERED = "The user has not answered yet.";

type Item = { kind: string; sequence: number; activityKind?: string; status?: string; summary?: string; detail?: unknown };

/** Whether the chat hides a reply for its tag. While it streams, a start that may still become a tag counts too. */
export function opensWithHiddenTag(text: string, streaming = false): boolean {
	const said = text.replace(LEADING_DOTS, "").replace(LEADING_MARKS, "");
	const lead = said.slice(0, HIDDEN_TAGS[0]!.length).toLowerCase();
	return said[lead.length] !== "(" && (HIDDEN_TAGS.includes(lead) || (streaming && lead !== "" && TAGS.some((tag) => tag.startsWith(lead))));
}

/** What a reply says: without its tag, and without an ellipsis standing alone before or after it. */
export function withoutWakeTag(text: string): string {
	return text.replace(LEADING_DOTS, "").replace(LEADING_TAG, "").replace(LEADING_DOTS, "");
}

/** Whether a reply is only an ellipsis, which an agent writes to end a turn it has nothing to say in. While it streams, a start that may still become one counts too. */
export function isPlaceholderText(text: string, streaming = false): boolean {
	const said = withoutWakeTag(text);
	return ONLY_DOTS.test(said) || (streaming && MAY_BECOME_DOTS.test(said));
}

/** Whether a recorded tell has nothing for the user: only an ellipsis, or one that kept AO from reading the silent tag after it. */
export function isEmptyTell(text: string): boolean {
	const said = text.replace(LEADING_DOTS, "");
	return isPlaceholderText(said) || (said !== text && said.replace(LEADING_MARKS, "").toLowerCase().startsWith("[silent]"));
}

/** Where a turn left a question card unanswered; what the orchestrator writes after it only repeats the question. */
export function openQuestionAt(items: readonly Item[]): number | undefined {
	return items.findLast((item) => item.kind === "activity" && (
		(item.activityKind === "user_input" && item.status === "pending") ||
		(item.activityKind === "mcp_tool" && /\bask_user\b/.test(item.summary ?? "") && JSON.stringify(item.detail ?? "").includes(UNANSWERED))
	))?.sequence;
}

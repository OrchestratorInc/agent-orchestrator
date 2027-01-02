const TAGS = ["[now]", "[ask]", "[digest]", "[silent]"];
/** The digest and silent tags, with misspellings that are no real word, such as [silit], as SplitReplyTag in backend/pkg/orchestratorv2 reads them. */
const HIDDEN_TAG = /^\[(?:dig[a-z]{0,2}st|sil[a-z]{1,4}t)\](?!\()/i;
const MAY_BECOME_HIDDEN = /^\[(?:dig|sil)[a-z]{0,5}$/i;
const LEADING_MARKS = /^[\s*_>#~`-]+/;
const LEADING_TAG = /^[\s*_>#~`-]*\[(?:now|ask|dig[a-z]{0,2}st|sil[a-z]{1,4}t)\](?!\()[*_~`]*\s*/i;
const ONLY_DOTS = /^(?:[ \t]*\r?\n)* {0,3}[*_]*(?:\.{3}|…)[.…]*[\s*_]*$/;
const DOTS_PARAGRAPH = /^(?:[ \t]*\r?\n)* {0,3}[*_]*(?:\.{3}|…)[.…]*[*_]*[ \t]*\r?\n(?:[ \t]*\r?\n)+/;
const MAY_BECOME_DOTS = /^\s*\.{1,2}$/;
/** What ask_user returns when the user has not answered in time (backend/pkg/askuser). */
const UNANSWERED = "The user has not answered yet.";

type Item = { kind: string; sequence: number; activityKind?: string; status?: string; summary?: string; detail?: unknown };

/** What a reply says after paragraphs of only an ellipsis, which an agent can write as a block of its own first. */
function withoutLeadingDots(text: string): string {
	let said = text;
	for (;;) {
		const rest = said.replace(DOTS_PARAGRAPH, "");
		if (rest === said || rest.trim() === "") return said;
		said = rest;
	}
}

/** Whether the chat hides a reply for its tag. While it streams, a start that may still become a tag counts too. */
export function opensWithHiddenTag(text: string, streaming = false): boolean {
	const said = withoutLeadingDots(text).replace(LEADING_MARKS, "");
	return HIDDEN_TAG.test(said) || (streaming && said !== "" && (TAGS.some((tag) => tag.startsWith(said.toLowerCase())) || MAY_BECOME_HIDDEN.test(said)));
}

/** What a reply says: without its tag, and without an ellipsis standing alone before either. */
export function withoutWakeTag(text: string): string {
	return withoutLeadingDots(withoutLeadingDots(text).replace(LEADING_TAG, ""));
}

/** Whether a reply is only an ellipsis, which an agent writes to end a turn it has nothing to say in. While it streams, a start that may still become one counts too. */
export function isPlaceholderText(text: string, streaming = false): boolean {
	const said = withoutWakeTag(text);
	return ONLY_DOTS.test(said) || (streaming && MAY_BECOME_DOTS.test(said));
}

/** Whether a reply still streaming draws nothing: it is blank, or may yet turn out to be only an ellipsis or hidden for its tag. */
export function drawsNothingYet(text: string): boolean {
	return withoutWakeTag(text).trim() === "" || isPlaceholderText(text, true) || opensWithHiddenTag(text, true);
}

/** Whether a recorded tell has nothing for the user: only an ellipsis, or a silent tag AO did not read, for an ellipsis before it or a misspelling. */
export function isEmptyTell(text: string): boolean {
	const said = withoutLeadingDots(text);
	return isPlaceholderText(said) || /^\[sil[a-z]{1,4}t\](?!\()/i.test(said.replace(LEADING_MARKS, ""));
}

/** A digest's lines, without the ones that are only an ellipsis. */
export function digestLines(items: readonly string[]): string[] {
	return items.map(withoutWakeTag).filter((line) => !isPlaceholderText(line));
}

/** Where a turn left a question card unanswered; what the orchestrator writes after it only repeats the question. */
export function openQuestionAt(items: readonly Item[]): number | undefined {
	return items.findLast((item) => item.kind === "activity" && (
		(item.activityKind === "user_input" && item.status === "pending") ||
		(item.activityKind === "mcp_tool" && /\bask_user\b/.test(item.summary ?? "") && JSON.stringify(item.detail ?? "").includes(UNANSWERED))
	))?.sequence;
}

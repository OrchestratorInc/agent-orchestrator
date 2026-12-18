/**
 * The answers given so far to a question still open, by its request: the card a
 * bot's chat asks it in and the dock a full chat asks it in both start from here,
 * so switching between them, or a card scrolled out and back, keeps them.
 */
export type QuestionDraft = {
	values: Record<string, unknown>;
	/** The question on screen, for a form of several. */
	step: number;
	/** "Something else" being written on the card, not yet sent. */
	written?: string;
};

const drafts = new Map<string, QuestionDraft>();
/** Only open questions are kept, and only a few are ever open at once. */
const KEPT = 20;

export function questionDraft(requestId: string | undefined): QuestionDraft | undefined {
	return requestId ? drafts.get(requestId) : undefined;
}

export function keepQuestionDraft(requestId: string | undefined, draft: QuestionDraft) {
	if (!requestId) return;
	drafts.delete(requestId);
	drafts.set(requestId, draft);
	if (drafts.size > KEPT) drafts.delete(drafts.keys().next().value!);
}

export function forgetQuestionDraftsForTest() {
	drafts.clear();
}

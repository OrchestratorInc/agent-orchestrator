/** Answers given so far to an open question, by its activity id, shared by the bot card and the dock. */
export type QuestionDraft = {
	values: Record<string, unknown>;
	/** The question on screen, for a form of several. */
	step: number;
	/** "Something else" being written on the card, not yet sent, with the field it answers. */
	written?: { field: string; text: string };
};

const drafts = new Map<string, QuestionDraft>();
/** Only open questions are kept, and only a few are ever open at once. */
const KEPT = 20;

export function questionDraft(activityId: string): QuestionDraft | undefined {
	return drafts.get(activityId);
}

export function keepQuestionDraft(activityId: string, draft: QuestionDraft) {
	drafts.delete(activityId);
	drafts.set(activityId, draft);
	if (drafts.size > KEPT) drafts.delete(drafts.keys().next().value!);
}

export function forgetQuestionDraft(activityId: string) {
	drafts.delete(activityId);
}

export function forgetQuestionDraftsForTest() {
	drafts.clear();
}

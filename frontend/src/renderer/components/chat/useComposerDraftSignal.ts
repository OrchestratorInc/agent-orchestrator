import { useEffect } from "react";
import { apiClient } from "../../lib/api-client";

/** The daemon forgets a draft report after 60 s, so it is repeated well inside that. */
export const COMPOSER_DRAFT_REPEAT_MS = 30_000;

function reportComposerDraft(sessionId: string, hasDraft: boolean) {
	void apiClient
		.PUT("/api/v1/sessions/{sessionId}/conversation/composer-draft", {
			params: { path: { sessionId } },
			body: { hasDraft },
		})
		.catch(() => undefined);
}

/**
 * Tells the daemon while this chat's composer holds unsent text, so PR feedback
 * (CI failures, review comments) waits and goes with the user's message instead
 * of starting a turn under them. Sending or clearing the text ends it.
 */
export function useComposerDraftSignal(sessionId: string | undefined, hasDraft: boolean) {
	useEffect(() => {
		if (!sessionId || !hasDraft) return;
		reportComposerDraft(sessionId, true);
		const timer = window.setInterval(() => reportComposerDraft(sessionId, true), COMPOSER_DRAFT_REPEAT_MS);
		return () => {
			window.clearInterval(timer);
			reportComposerDraft(sessionId, false);
		};
	}, [sessionId, hasDraft]);
}

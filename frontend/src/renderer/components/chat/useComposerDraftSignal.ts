import { useEffect } from "react";
import { apiClient } from "../../lib/api-client";

/** The daemon forgets a draft report after 60 s, so it is repeated well inside that. */
export const COMPOSER_DRAFT_REPEAT_MS = 30_000;

// Reports for one session go one after another, so a clear sent just before
// the user types again cannot land after the new report and lift its hold. A
// failed report does not hold up the next.
const reports = new Map<string, Promise<unknown>>();

/** A report that has not settled by then is dropped, so it cannot hold up the next. */
export const COMPOSER_DRAFT_REPORT_TIMEOUT_MS = 10_000;

// A hint only: a report that cannot be made must never disturb the composer.
function reportComposerDraft(sessionId: string, hasDraft: boolean) {
	const send = async () => {
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(), COMPOSER_DRAFT_REPORT_TIMEOUT_MS);
		try {
			await apiClient.PUT("/api/v1/sessions/{sessionId}/conversation/composer-draft", {
				params: { path: { sessionId } },
				body: { hasDraft },
				signal: abort.signal,
			});
		} catch {
			// No report this time; the daemon's 60 s expiry covers a lost one.
		} finally {
			clearTimeout(timer);
		}
	};
	const next = (reports.get(sessionId) ?? Promise.resolve()).then(send);
	reports.set(sessionId, next);
	void next.finally(() => {
		if (reports.get(sessionId) === next) reports.delete(sessionId);
	});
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

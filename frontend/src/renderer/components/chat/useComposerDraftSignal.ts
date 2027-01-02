import { useEffect, useState } from "react";
import { clientForSessionHost } from "../../lib/host-clients";
import type { HostId } from "../../lib/hosts";

/** The daemon forgets a draft report after 60 s, so it is repeated well inside that. */
export const COMPOSER_DRAFT_REPEAT_MS = 30_000;

// Reports for one session go one after another, so a clear sent just before
// the user types again cannot land after the new report and lift its hold. A
// failed report does not hold up the next.
const reports = new Map<string, Promise<unknown>>();

export const COMPOSER_DRAFT_REPORT_TIMEOUT_MS = 10_000;

// A hint only: a report that cannot be made must never disturb the composer.
function reportComposerDraft(sessionId: string, composerId: string, hasDraft: boolean, hostId?: HostId) {
	const key = `${hostId ?? ""}:${sessionId}`;
	const send = async () => {
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(), COMPOSER_DRAFT_REPORT_TIMEOUT_MS);
		try {
			await clientForSessionHost(hostId).PUT("/api/v1/sessions/{sessionId}/conversation/composer-draft", {
				params: { path: { sessionId } },
				body: { hasDraft, composerId },
				signal: abort.signal,
			});
		} catch {
			// No report this time; the daemon's 60 s expiry covers a lost one.
		} finally {
			clearTimeout(timer);
		}
	};
	const next = (reports.get(key) ?? Promise.resolve()).then(send);
	reports.set(key, next);
	void next.finally(() => {
		if (reports.get(key) === next) reports.delete(key);
	});
}

/**
 * Tells the daemon that owns the session (hostId, or this computer) while this chat's composer holds unsent text, so PR feedback
 * (CI failures, review comments) waits and goes with the user's message instead
 * of starting a turn under them. Sending or clearing the text ends it.
 */
export function useComposerDraftSignal(sessionId: string | undefined, hasDraft: boolean, hostId?: HostId) {
	const [composerId] = useState(() => crypto.randomUUID());
	useEffect(() => {
		if (!sessionId || !hasDraft) return;
		reportComposerDraft(sessionId, composerId, true, hostId);
		const timer = window.setInterval(() => reportComposerDraft(sessionId, composerId, true, hostId), COMPOSER_DRAFT_REPEAT_MS);
		return () => {
			window.clearInterval(timer);
			reportComposerDraft(sessionId, composerId, false, hostId);
		};
	}, [sessionId, composerId, hasDraft, hostId]);
}

import { useEffect, useState } from "react";
import type { CloudClient } from "./client";
import type { CloudShareCandidate } from "./types";

/** How long typing pauses before the people field asks Cloud who matches. */
export const CANDIDATE_SEARCH_DELAY_MS = 200;

/**
 * The workspace's teams and the people it knows that match what was typed,
 * as the desktop's people field reads them. The last answer stays while the
 * next loads, so the list doesn't blink between keystrokes; an empty field
 * asks for nothing.
 */
export function useShareCandidates(client: Pick<CloudClient, "listShareCandidates">, orgId: string, query: string, enabled: boolean) {
	const [state, setState] = useState<{ query: string; candidates: CloudShareCandidate[]; loading: boolean; error?: unknown }>({ query: "", candidates: [], loading: false });
	const trimmed = query.trim();
	useEffect(() => {
		if (!enabled || !trimmed) {
			setState({ query: "", candidates: [], loading: false });
			return;
		}
		const controller = new AbortController();
		setState((current) => ({ ...current, loading: true }));
		const timer = setTimeout(() => {
			client.listShareCandidates(orgId, trimmed, controller.signal).then(
				({ candidates }) => { if (!controller.signal.aborted) setState({ query: trimmed, candidates, loading: false }); },
				(error: unknown) => { if (!controller.signal.aborted) setState((current) => ({ ...current, loading: false, error })); },
			);
		}, CANDIDATE_SEARCH_DELAY_MS);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [client, enabled, orgId, trimmed]);
	return state;
}

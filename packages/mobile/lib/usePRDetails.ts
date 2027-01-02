import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { SessionPRSummary } from "./api";
import type { ReviewBackend } from "./reviewBackend";

/** Where the one read of a PR's details stands; idle also once they are in. */
export type PRDetailsRead = "idle" | "loading" | "failed";

/**
 * Asks once for a PR's details (checks, threads, description) when its summary
 * came without them: the SCM observer reads them only for the open PRs it
 * follows. Kept by the page, so both its sections say how the read went and
 * can try it again.
 */
export function usePRDetails(pr: Pick<SessionPRSummary, "number" | "url" | "detailsObservedAt"> | undefined, loadDetails: ReviewBackend["loadDetails"], onLoaded: () => Promise<void>): [PRDetailsRead, () => void] {
	const [read, setRead] = useState<{ url: string; status: PRDetailsRead }>();
	const [attempt, again] = useReducer((count: number) => count + 1, 0);
	const asked = useRef(new Set<string>());
	// Keyed on the PR, not its summary object: every quiet reload (the page polls
	// while a review runs) hands over a new object for the same PR, and a re-run
	// for that must not throw away the read already out.
	const url = pr?.url;
	const number = pr?.number;
	const loaded = Boolean(pr?.detailsObservedAt);
	// The PR on screen, and whether the page still is: the only reasons to drop a read's answer.
	const shownUrl = useRef(url);
	shownUrl.current = url;
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);
	useEffect(() => {
		if (!url || number === undefined || loaded || !loadDetails || asked.current.has(url)) return;
		asked.current.add(url);
		const stillShown = () => mounted.current && shownUrl.current === url;
		setRead({ url, status: "loading" });
		void loadDetails({ number, url }).then(
			async () => { if (stillShown()) { setRead({ url, status: "idle" }); await onLoaded(); } },
			() => { if (stillShown()) setRead({ url, status: "failed" }); },
		);
	}, [attempt, loadDetails, loaded, number, onLoaded, url]);
	const retry = useCallback(() => {
		asked.current.clear();
		setRead(undefined);
		again();
	}, []);
	return [!loaded && read && read.url === url ? read.status : "idle", retry];
}

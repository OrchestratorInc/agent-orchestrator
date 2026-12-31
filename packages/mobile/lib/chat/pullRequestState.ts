import { createContext, useContext, useEffect } from "react";
import type { PRLifecycle } from "../prView";

export type PullRequestStatesValue = { of(url: string): PRLifecycle | undefined; want(url: string): void };

export const PullRequestStates = createContext<PullRequestStatesValue | null>(null);

/** A linked pull request's state, asked for once when the chat does not know it. Undefined until then. */
export function usePullRequestState(url: string | undefined): PRLifecycle | undefined {
	const states = useContext(PullRequestStates);
	useEffect(() => {
		if (url) states?.want(url);
	}, [states, url]);
	return url ? states?.of(url) : undefined;
}

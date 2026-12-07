// Who started a Browser panel tab's navigations, for the usage counts. One
// small state machine per tab, kept free of Electron so every ordering of its
// events can be tested.
//
//   person intent ──(main-frame start)──▶ in flight, owned by the person
//   no intent     ──(main-frame start)──▶ in flight, owned by the agent (an
//                                          agent command is active on this
//                                          tab) or by the page (a frame
//                                          started it), else by no one
//   in flight ──(its commit)──▶ counted once, by its owner
//   in flight ──(its failure, or another main-frame start)──▶ dropped
//
// A person's own loads are never counted here (the address bar is counted in
// the renderer); an agent command starting clears only a person's intent that
// has not started yet, on the tab the command targets.

export type NavigationUsageKind = "agent_navigation" | "link_navigation";

type Owner = "person" | "agent" | "page" | "none";

export type NavigationUsageState = {
	/** A person asked the panel for a load that has not started yet. */
	personIntent: boolean;
	/** The main-frame navigation under way, and who owns it. */
	inFlight?: Owner;
};

export const newNavigationUsage = (): NavigationUsageState => ({ personIntent: false });

/** The panel is about to load something the person asked for. */
export function personIntent(state: NavigationUsageState): void {
	state.personIntent = true;
}

/** An agent command started on this tab: a person's unstarted intent is stale. */
export function agentCommandStarted(state: NavigationUsageState): void {
	state.personIntent = false;
}

/**
 * A main-frame navigation started. It replaces any navigation still in flight.
 * `agentActive` is whether an agent command is running on this tab;
 * `frameInitiated` is whether a page frame (a link, a script) started it.
 */
export function navigationStarted(
	state: NavigationUsageState,
	{ agentActive, frameInitiated }: { agentActive: boolean; frameInitiated: boolean },
): void {
	if (state.personIntent) {
		state.personIntent = false;
		state.inFlight = "person";
	} else if (agentActive) {
		state.inFlight = "agent";
	} else {
		state.inFlight = frameInitiated ? "page" : "none";
	}
}

/**
 * The navigation in flight committed. Returns what to count, if anything. A
 * commit with nothing in flight (a same-document change Chromium did not
 * announce) is judged as if it had just started.
 */
export function navigationCommitted(
	state: NavigationUsageState,
	unannounced: { agentActive: boolean; frameInitiated: boolean },
): NavigationUsageKind | undefined {
	if (state.inFlight === undefined) navigationStarted(state, unannounced);
	const owner = state.inFlight;
	state.inFlight = undefined;
	if (owner === "agent") return "agent_navigation";
	if (owner === "page") return "link_navigation";
	return undefined;
}

/** The navigation in flight failed or was abandoned: nothing is counted. */
export function navigationFailed(state: NavigationUsageState): void {
	state.inFlight = undefined;
}

/**
 * A remote agent tab reported its page moved. There is no start event, so
 * the move is judged here: a person's load is theirs, otherwise it is the
 * agent's only while an agent command runs.
 */
export function remotePageMoved(
	state: NavigationUsageState,
	{ agentActive }: { agentActive: boolean },
): NavigationUsageKind | undefined {
	if (state.personIntent) {
		state.personIntent = false;
		return undefined;
	}
	return agentActive ? "agent_navigation" : undefined;
}

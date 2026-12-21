/** The root stack's state, as far as a reset needs it. */
type RootState = { key: string; routes: readonly { key?: string; name: string }[] };

/**
 * Replace the entire root stack so a back gesture cannot reveal onboarding.
 *
 * The reset carries the stack's whole state, with only the routes changed:
 * React Navigation 8 ignores a partial one with a warning, which left a newly
 * paired phone on the welcome screens until the app was restarted.
 */
export function completeOnboarding<State extends RootState>(navigation: {
	getState(): State | undefined;
	dispatch(action: { type: "RESET"; payload: object }): void;
}): void {
	const state = navigation.getState();
	if (!state) return;
	navigation.dispatch({ type: "RESET", payload: { ...state, stale: false, index: 0, routes: [{ name: "(tabs)" }] } });
}

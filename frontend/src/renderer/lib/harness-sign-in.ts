// When a harness counts as signed in, shared by Settings > Harness and
// onboarding's Your tools so the two never disagree about the same harness.
//
// The daemon reports "authorized" only when it could verify a credential.
// Some harnesses can never get there: their probe can only find stored
// credentials ("configured"), because the token is checked by the harness
// itself or kept in an OS keychain. For those, "configured" after a sign-in is
// as good as it gets, so it counts.

/** Harnesses whose auth probe reports stored credentials as "configured", never "authorized". */
export const LOCALLY_CONFIRMED_AUTH_AGENTS: ReadonlySet<string> = new Set([
	"claude-code",
	// The CLI keeps its OAuth token in the OS keychain (Windows Credential Manager).
	"copilot",
	"mimo-code",
	"minimax-code",
]);

/**
 * Whether a harness is signed in, from its authentication state and its sign-in
 * plan's action. A "setup" plan (Gemini, Hermes, ...) configures a provider,
 * which the harness checks itself, so stored credentials count for it too.
 */
export function harnessSignedIn(agentId: string, planAction: string | undefined, authState: string | undefined): boolean {
	if (authState === "authorized") return true;
	if (authState !== "configured") return false;
	return planAction === "setup" || LOCALLY_CONFIRMED_AUTH_AGENTS.has(agentId);
}

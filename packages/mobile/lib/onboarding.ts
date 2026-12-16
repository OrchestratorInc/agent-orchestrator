// Pure decision logic for first-run onboarding. Deliberately free of React
// Native / Expo imports so it can be unit-tested directly (mirroring
// `pushStatus.ts`); the AsyncStorage side lives in `onboardingStore.ts`.

import type { AccountState } from "./account";

/** Persisted flag: the user dismissed onboarding without pairing. */
export const ONBOARDING_SKIPPED_KEY = "ao.onboardingSkipped";

export type OnboardingInput = {
	// Whether a server is configured. `null` means "not loaded yet".
	configured: boolean | null;
	// Whether the user has dismissed onboarding. `null` means "not loaded yet".
	skipped: boolean | null;
	// Whether the phone holds an Orchestrator account. `null` means "not loaded yet".
	signedIn: boolean | null;
};

/**
 * Whether the account state holds a person. Signed in, expired, or signing in
 * again all do: their machines or Cloud come with the account, and a sign-out
 * leaves none of a previous account's machines behind. A first sign-in still
 * under way (Android, waiting on the browser) holds no one yet: onboarding is
 * where it continues.
 */
export function accountSignedIn(state: AccountState): boolean | null {
	if (state.kind === "loading") return null;
	return "account" in state && !!state.account;
}

/**
 * Should the app take the user to onboarding?
 *
 * Both inputs are read asynchronously (config from AsyncStorage + SecureStore,
 * the flag from AsyncStorage), so either can still be `null` on the first
 * render. Redirecting on incomplete state would yank a paired user onto the
 * welcome screen for a frame on every cold start, so unknown means "do nothing
 * yet" rather than "assume false".
 *
 * A signed-in account is not a first run, machine or not: signing out forgets
 * the account's machines, so signing in to another one left the phone looking
 * unpaired until that account's machines arrived (never, for Cloud alone).
 */
export function shouldOnboard({ configured, skipped, signedIn }: OnboardingInput): boolean {
	if (configured === null || skipped === null || signedIn === null) return false;
	return !configured && !skipped && !signedIn;
}

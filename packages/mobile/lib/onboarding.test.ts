import { describe, expect, it } from "vitest";
import type { AccountState } from "./account";
import { accountSignedIn, shouldOnboard } from "./onboarding";

describe("shouldOnboard", () => {
	it("onboards a fresh install", () => {
		expect(shouldOnboard({ configured: false, skipped: false, signedIn: false })).toBe(true);
	});

	it("does not onboard once a server is configured", () => {
		expect(shouldOnboard({ configured: true, skipped: false, signedIn: false })).toBe(false);
	});

	it("does not onboard after the user skipped", () => {
		expect(shouldOnboard({ configured: false, skipped: true, signedIn: false })).toBe(false);
	});

	it("does not onboard when configured and skipped", () => {
		expect(shouldOnboard({ configured: true, skipped: true, signedIn: false })).toBe(false);
	});

	// Signing out forgets the account's machines, so a phone signed in to
	// another account looks unpaired until that account's machines arrive, and
	// for good when the account only has Cloud.
	it("does not onboard a signed-in account without a machine", () => {
		expect(shouldOnboard({ configured: false, skipped: false, signedIn: true })).toBe(false);
	});

	// All three load asynchronously. Acting on half-loaded state would bounce a
	// paired user onto the welcome screen for a frame on every cold start.
	it("waits while the config is still loading", () => {
		expect(shouldOnboard({ configured: null, skipped: false, signedIn: false })).toBe(false);
	});

	it("waits while the skip flag is still loading", () => {
		expect(shouldOnboard({ configured: false, skipped: null, signedIn: false })).toBe(false);
	});

	it("waits while the account is still loading", () => {
		expect(shouldOnboard({ configured: false, skipped: false, signedIn: null })).toBe(false);
	});

	it("waits while all three are still loading", () => {
		expect(shouldOnboard({ configured: null, skipped: null, signedIn: null })).toBe(false);
	});
});

describe("accountSignedIn", () => {
	const person = { id: "u1", email: "me@example.com" };
	it.each<[AccountState, boolean | null]>([
		[{ kind: "loading" }, null],
		[{ kind: "signed-out" }, false],
		// A first sign-in still open in the browser: onboarding is where it continues.
		[{ kind: "signing-in", waitingForBrowser: true }, false],
		[{ kind: "sign-in-failed", message: "Try again." }, false],
		[{ kind: "signing-in", account: person }, true],
		[{ kind: "sign-in-failed", account: person, message: "Try again." }, true],
		[{ kind: "signed-in", account: person }, true],
		[{ kind: "refreshing", account: person }, true],
		[{ kind: "expired", account: person }, true],
	])("reads %o as %s", (state, expected) => {
		expect(accountSignedIn(state)).toBe(expected);
	});
});

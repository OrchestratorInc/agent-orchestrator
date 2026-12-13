import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { completeOnboarding } from "./onboardingNavigation";

describe("completeOnboarding", () => {
	it.each([
		["first pairing", ["onboarding", "pair"]],
		["skipping onboarding", ["onboarding"]],
	])("makes Workers the only root route after %s", (_flow, initialRoutes) => {
		let routes = initialRoutes;
		let actionType = "";
		completeOnboarding({
			dispatch: (action) => {
				actionType = action.type;
				routes = action.payload.routes.map((route) => route.name);
			},
		});
		expect(actionType).toBe("RESET");
		expect(routes).toEqual(["(tabs)"]);
	});

	// Onboarding has no skip: pairing or signing in are the ways on, and each completes it.
	it("is used after pairing from onboarding", () => {
		const pair = readFileSync(fileURLToPath(new URL("../app/pair.tsx", import.meta.url)), "utf8");
		expect(pair).toContain("if (fromOnboarding) completeOnboarding(navigation);");
		expect(pair).toContain("else backOr(router);");
	});

	// Both ways of pairing complete the funnel: the scan here, the manual page
	// itself (it reports even when the person left it while it connected).
	it("reports a completed onboarding for a scan and for a manual connection", () => {
		const pair = readFileSync(fileURLToPath(new URL("../app/pair.tsx", import.meta.url)), "utf8");
		expect(pair).toMatch(/method: "qr", from_onboarding: fromOnboarding \}\);[\s\S]*?if \(fromOnboarding\) mobileTelemetry\(\)\?\.capture\(MOBILE_EVENTS\.onboardingCompleted\);/);
		expect(pair).toContain("connectRoute(() => void finish(), repairHost?.id, fromOnboarding)");
		const connect = readFileSync(fileURLToPath(new URL("../app/connect.tsx", import.meta.url)), "utf8");
		const onConnected = connect.slice(connect.indexOf("onConnected={() => {"));
		const report = onConnected.indexOf("MOBILE_EVENTS.onboardingCompleted");
		expect(report).toBeGreaterThan(0);
		// Before the early return for a page the person already left.
		expect(report).toBeLessThan(onConnected.indexOf("if (!navigation.isFocused()) return;"));
	});

	it("is used after signing in from onboarding brings in a machine", () => {
		const onboarding = readFileSync(fileURLToPath(new URL("../app/onboarding.tsx", import.meta.url)), "utf8");
		// "Continue signing in" while a sign-in is still open in the browser (Android).
		expect(onboarding).toContain('title={waitingForBrowser ? "Continue signing in" : "Sign in"}');
		expect(onboarding).toMatch(/await syncAccountHosts\(account\);[\s\S]*completeOnboarding\(navigation\);/);
	});

	// One sign-in at a time, through to the board: a second press while it
	// loads the account or brings the machines in starts nothing. Back with the
	// sign-in still in the browser, the press only reopens it; the first
	// press's continuation finishes the onboarding.
	it("runs one onboarding sign-in at a time, and keeps Continue for the browser", () => {
		const onboarding = readFileSync(fileURLToPath(new URL("../app/onboarding.tsx", import.meta.url)), "utf8");
		expect(onboarding).toMatch(/if \(running\.current\) \{\s*if \(waitingForBrowser\) void signInToAccount\(\{ resume: true \}\)/);
		expect(onboarding).toMatch(/\.finally\(\(\) => \{ running\.current = false; setRunning\(false\); \}\)/);
		expect(onboarding).toContain("loading={signingIn || (isRunning && !waitingForBrowser)}");
	});
});

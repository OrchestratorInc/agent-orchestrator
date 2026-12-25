import { beforeEach, describe, expect, it, vi } from "vitest";

const openedBy = vi.hoisted(() => vi.fn());
const completeSignIn = vi.hoisted(() => vi.fn(async () => null));
vi.mock("./account", () => ({ completeSignInFromCallback: completeSignIn }));
const restarted = vi.hoisted(() => vi.fn((): { background: null; links: string[] } | null => null));
const newLink = vi.hoisted(() => vi.fn());
vi.mock("./updateRestartMark", () => ({ updateRestart: restarted, markOpenedByNewLink: newLink }));
vi.mock("./telemetry/uiUsageRegistry", async (importOriginal) => ({ ...(await importOriginal<object>()), reportOpenedBy: openedBy }));

import { contentHash } from "./contentHash";
import { redirectSystemPath } from "./auth-callback-intent";
import { holdNewTaskPage, onShareWaiting, takeSharesHere } from "./shareLink";

beforeEach(() => openedBy.mockClear());

describe("redirectSystemPath", () => {
	it("drops the Android sign-in redirect while the app is running", () => {
		for (const path of [
			"ao-app://callback?code=01M6&state=4ed2",
			"aomobile://callback?code=01M6&state=4ed2",
			"ao-app:///callback?code=01M6",
			"ao-app://callback",
		]) {
			expect(redirectSystemPath({ path, initial: false })).toBeNull();
		}
	});

	it("opens the app normally when the redirect cold-starts it", () => {
		expect(redirectSystemPath({ path: "ao-app://callback?code=01M6&state=4ed2", initial: true })).toBe("/");
	});

	it("drops the old link the app comes back on after restarting into an update", () => {
		restarted.mockReturnValueOnce({ background: null, links: [contentHash("aomobile://session/abc")] });
		expect(redirectSystemPath({ path: "aomobile://session/abc", initial: true })).toBe("/");
		expect(openedBy).not.toHaveBeenCalled();
		expect(newLink).not.toHaveBeenCalled();
		// No link at all: the saved page is still reopened.
		restarted.mockReturnValueOnce({ background: null, links: [] });
		redirectSystemPath({ path: "aomobile:///", initial: true });
		expect(newLink).not.toHaveBeenCalled();
		// Not another link, opened when the restart never came back.
		restarted.mockReturnValueOnce({ background: null, links: [contentHash("aomobile://session/abc")] });
		expect(redirectSystemPath({ path: "aomobile://session/new", initial: true })).toBe("aomobile://session/new");
		expect(newLink).toHaveBeenCalledTimes(1);
		// Not a link that arrives while it runs.
		restarted.mockClear();
		expect(redirectSystemPath({ path: "aomobile://session/abc", initial: false })).toBe("aomobile://session/abc");
		expect(restarted).not.toHaveBeenCalled();
	});

	it("leaves every other link untouched", () => {
		for (const path of ["aomobile://session/abc", "aomobile://callbacks", "aomobile://pair?code=x", "/notifications"]) {
			expect(redirectSystemPath({ path, initial: false })).toBe(path);
			expect(redirectSystemPath({ path, initial: true })).toBe(path);
		}
	});

	// A session a link opens counts as opened from a link; a sign-in return opens nothing.
	it("marks a link the app opens, and not a sign-in return", () => {
		redirectSystemPath({ path: "ao-app://callback?code=01M6", initial: true });
		expect(openedBy).not.toHaveBeenCalled();
		redirectSystemPath({ path: "aomobile://session/abc", initial: true });
		expect(openedBy).toHaveBeenCalledWith("deep_link", { sessionId: "abc" });
	});

	// expo-router passes the root URL for a plain launch from the home screen.
	it("does not mark a launch from the home screen or a link to another screen", () => {
		for (const path of ["aomobile:///", "aomobile://", "/", "aomobile://pair?code=x", "/notifications"]) {
			redirectSystemPath({ path, initial: true });
		}
		expect(openedBy).not.toHaveBeenCalled();
		redirectSystemPath({ path: "aomobile:///session/abc?hostId=h", initial: false });
		redirectSystemPath({ path: "/session/abc", initial: false });
		expect(openedBy).toHaveBeenCalledTimes(2);
	});

	it("opens a share in the Share to sheet, or the one already open", () => {
		expect(redirectSystemPath({ path: "aomobile://expo-sharing", initial: true })).toBe("/share");
		// An open New task page no longer keeps the sheet from opening.
		const releasePage = holdNewTaskPage();
		expect(redirectSystemPath({ path: "aomobile://expo-sharing", initial: false })).toBe("/share");
		releasePage();
		const release = takeSharesHere();
		const waiting = vi.fn();
		const stop = onShareWaiting(waiting);
		expect(redirectSystemPath({ path: "aomobile://expo-sharing", initial: false })).toBeNull();
		expect(waiting).toHaveBeenCalledTimes(1);
		stop();
		release();
		expect(redirectSystemPath({ path: "aomobile://expo-sharing", initial: false })).toBe("/share");
	});

	it("drops a coding-agent sign-in's return link the same way", () => {
		expect(redirectSystemPath({ path: "ao-app://agent-login", initial: false })).toBeNull();
		expect(redirectSystemPath({ path: "ao-app://agent-login", initial: true })).toBe("/");
	});
});


describe("shared artifact intent", () => {
	it("preserves the published link on cold and warm launches", () => {
		const viewer = "https://orchestrator.inc/artifact/abcdefghijklmnopqrstuvwxyz";
		for (const initial of [true, false]) {
			expect(redirectSystemPath({ path: `ao-app://shared-artifact?url=${encodeURIComponent(viewer)}`, initial }))
				.toBe(`/shared-artifact?url=${encodeURIComponent(viewer)}`);
		}
	});

	it("opens a shared session's link on the page that redeems it", () => {
		const code = "Ab3dEf6hIj9kLm2nOp5qRs";
		const page = `/cloud/share?link=${encodeURIComponent(`ao-app://share/${code}`)}`;
		expect(redirectSystemPath({ path: `ao-app://share/${code}`, initial: false })).toBe(page);
		expect(redirectSystemPath({ path: `aomobile://share/${code}`, initial: true })).toBe(page);
		expect(redirectSystemPath({ path: `/share/${code}`, initial: false })).toBe(page);
		expect(redirectSystemPath({ path: "ao-app://share/nope", initial: false })).toBe("ao-app://share/nope");
	});
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CloudCpSessionLive } from "../../lib/cloud-cp/types";
import { hasLiveShare } from "../../lib/person-color";

function live(viewers: string[], waitlist: string[] = []): CloudCpSessionLive {
	return {
		you: "me",
		viewers: viewers.map((userId) => ({ userId, name: userId, role: "editor" })),
		composer: { waitlist: waitlist.map((userId) => ({ userId, name: userId })) },
	} as unknown as CloudCpSessionLive;
}

describe("shared composer notice", () => {
	it("requires someone else here even when a lease or waitlist remains", () => {
		const alone = live(["me"], ["ana"]);
		alone.composer.holder = { userId: "ana", name: "Ana" };
		expect(hasLiveShare(alone)).toBe(false);
		expect(hasLiveShare(live(["me", "ana"]))).toBe(true);
	});
});

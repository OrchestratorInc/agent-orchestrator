// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CloudCpSessionLive } from "../../lib/cloud-cp/types";
import { sharedComposerNoticeShows } from "./SharedComposerNotice";

function live(viewers: string[], waitlist: string[] = []): CloudCpSessionLive {
	return {
		viewers: viewers.map((userId) => ({ userId, name: userId, role: "editor" })),
		composer: { waitlist: waitlist.map((userId) => ({ userId, name: userId })) },
	} as unknown as CloudCpSessionLive;
}

describe("sharedComposerNoticeShows", () => {
	it("is false for someone alone in their live session, so the composer's notice slot is free", () => {
		expect(sharedComposerNoticeShows(live(["me"]), { holder: undefined }, "me")).toBe(false);
	});

	it("is true when someone else is here, writing or waiting", () => {
		expect(sharedComposerNoticeShows(live(["me", "ana"]), { holder: undefined }, "me")).toBe(true);
		expect(sharedComposerNoticeShows(live(["me"]), { holder: { userId: "ana", name: "Ana" } } as never, "me")).toBe(true);
		expect(sharedComposerNoticeShows(live(["me"], ["ana"]), { holder: undefined }, "me")).toBe(true);
	});
});

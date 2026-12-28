import { describe, expect, it } from "vitest";
import { controllerStoppedBanner, errorBanner, reauthBanner, rolledBackBanner, threadBanner } from "./conversationBanners";

describe("conversation banners", () => {
	it("brings a closed banner back only when what it reports changes", () => {
		expect(rolledBackBanner(1)?.key).toBe(rolledBackBanner(1)?.key);
		expect(rolledBackBanner(1)?.key).not.toBe(rolledBackBanner(2)?.key);
	});

	it("uses the desktop's short headlines", () => {
		expect(reauthBanner("t", "codex login")).toMatchObject({ title: "Sign in again to keep going", body: "Run “codex login” on the Orchestrator host, then send again." });
		expect(threadBanner("system_error")?.title).toBe("The agent's thread hit an internal error");
		expect(threadBanner("closed")?.title).toBe("The agent closed this thread");
		expect(threadBanner("active")).toBeUndefined();
		expect(controllerStoppedBanner(true).title).toBe("This session is terminated");
		// No workspace was ever recorded: nothing is preserved to promise.
		expect(controllerStoppedBanner(true, undefined, false)).toEqual({ key: "stopped:unrestorable", title: "This session is terminated" });
		expect(rolledBackBanner(2)?.title).toBe("2 turns were rolled back");
		expect(rolledBackBanner(0)).toBeUndefined();
		expect(errorBanner("action", "boom")).toMatchObject({ title: "That didn't work", body: "boom" });
	});
});

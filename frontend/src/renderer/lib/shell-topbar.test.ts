// @vitest-environment node
import { describe, expect, it } from "vitest";
import { pageHasTopbar } from "./shell-topbar";

const route = { isNewChatRoute: false, startingOrchestrator: false };

describe("pageHasTopbar", () => {
	it("is true for pages that draw a bar", () => {
		expect(pageHasTopbar(route)).toBe(true);
	});

	it("is false for new chat (and Home), whose panel reclaims the band", () => {
		expect(pageHasTopbar({ ...route, isNewChatRoute: true })).toBe(false);
	});

	it("is true again while an orchestrator is starting", () => {
		expect(pageHasTopbar({ ...route, isNewChatRoute: true, startingOrchestrator: true })).toBe(true);
	});
});

import { expect, it } from "vitest";
import { leftSidebarV2Enabled } from "./left-sidebar-v2";

it("is on only with Developer mode and its own switch", () => {
	expect(leftSidebarV2Enabled({ developerMode: true, leftSidebarV2: true })).toBe(true);
	expect(leftSidebarV2Enabled({ developerMode: false, leftSidebarV2: true })).toBe(false);
	expect(leftSidebarV2Enabled({ developerMode: true, leftSidebarV2: false })).toBe(false);
});

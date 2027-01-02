// @vitest-environment node
import { describe, expect, it } from "vitest";
import { pickCloudApproval, savedCloudApproval, settleCloudApproval, type CloudApproval, type CloudApprovalPick } from "../../../packages/shared/chat/cloud-approval";

const pick = (previous: CloudApprovalPick, mode: CloudApproval, cloud: CloudApproval) => pickCloudApproval(previous, mode, true, cloud);
const settle = (pick: CloudApprovalPick, cloud: CloudApproval, saving?: CloudApproval) => settleCloudApproval("claude-code", pick, cloud, undefined, saving);

describe("two picks before Cloud has either", () => {
	const both = pick(pick({ mode: "default" }, "accept-edits", "default"), "bypass-permissions", "default");

	it("ends on the stricter mode when nothing says the first one was saved from here", () => {
		expect(settle(both, "accept-edits")).toEqual({ mode: "accept-edits" });
		expect(settle(JSON.parse(JSON.stringify(both)), "accept-edits")).toEqual({ mode: "accept-edits" });
	});

	it("keeps the second while the first is still being saved, and once that save worked", () => {
		expect(settle(both, "accept-edits", "accept-edits")).toEqual(both);
		expect(settle(savedCloudApproval(both, "accept-edits"), "default").mode).toBe("bypass-permissions");
		expect(settle(savedCloudApproval(both, "accept-edits"), "accept-edits")).toEqual({ mode: "bypass-permissions", unsaved: { replaces: ["accept-edits"] } });
	});

	it("is saved once Cloud shows it, also when Cloud's mode changed during its save", () => {
		expect(settle(savedCloudApproval(both, "bypass-permissions"), "bypass-permissions")).toEqual({ mode: "bypass-permissions" });
	});

	it("gives way to a mode Cloud held earlier once another device picked it again", () => {
		const second = settle(savedCloudApproval(both, "accept-edits"), "accept-edits");
		expect(settle(second, "default")).toEqual({ mode: "default" });
	});
});

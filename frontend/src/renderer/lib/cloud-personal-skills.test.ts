import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestBinary, cancelBinary } = vi.hoisted(() => ({ requestBinary: vi.fn(), cancelBinary: vi.fn() }));
vi.mock("./bridge", () => ({ aoBridge: { cloudCp: { requestBinary, cancelBinary } } }));
const { uploadCloudPersonalSkill } = await import("./cloud-personal-skills");

describe("uploadCloudPersonalSkill", () => {
	beforeEach(() => requestBinary.mockReset());

	it("refuses even a cached endpoint without transferring the skill", async () => {
		const bundle = new Uint8Array([31, 139, 8, 0]);
		await expect(uploadCloudPersonalSkill("https://cp.invalid", "deploy", { source: "laptop", device: "a".repeat(32) }, bundle, "f".repeat(64))).rejects.toThrow("Online services are unavailable");
		expect(requestBinary).not.toHaveBeenCalled();
		expect(cancelBinary).not.toHaveBeenCalled();
	});
});

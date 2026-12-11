// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	stage: vi.fn(async () => ["/work/.ao/attachments/a.png"]),
	send: vi.fn(async (..._args: unknown[]) => undefined),
}));
vi.mock("../chat/api", () => ({ stageConversationAttachments: api.stage, sendConversationMessage: api.send }));

import { sendShare } from "./sendShare";

describe("sendShare", () => {
	it("retries as the same message, with the paths it already staged", async () => {
		api.send.mockRejectedValueOnce(new Error("timeout"));
		const memo = {};
		const share = { sessionId: "s1", text: "look", files: [{ name: "a.png", mimeType: "image/png", readData: async () => "AQID" }], takesImages: false, clientMessageId: "m1" };
		await expect(sendShare({} as never, share, memo)).rejects.toThrow("timeout");
		await sendShare({} as never, share, memo);
		expect(api.stage).toHaveBeenCalledTimes(1);
		expect(api.send.mock.calls[0]).toEqual(api.send.mock.calls[1]);
		expect(api.send.mock.calls[1]?.[2]).toMatchObject({ clientMessageId: "m1" });
	});

	it("types an image by its bytes, not the picker's label", async () => {
		api.stage.mockClear();
		const jpeg = "/9j/4AAQSkZJRgABAQ==";
		await sendShare({} as never, { sessionId: "s1", text: "", files: [{ name: "a.png", mimeType: "image/png", readData: async () => jpeg }], takesImages: false, clientMessageId: "m2" });
		expect(api.stage).toHaveBeenCalledWith({}, "s1", [{ mimeType: "image/jpeg", data: jpeg }]);
	});
});

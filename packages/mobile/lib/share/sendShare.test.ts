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

	it("reports the staged paths before the message goes, so a retry can reuse them", async () => {
		api.send.mockClear();
		const onStaged = vi.fn(async () => { expect(api.send).not.toHaveBeenCalled(); });
		await sendShare({} as never, { sessionId: "s1", text: "look", files: [{ name: "a.png", mimeType: "image/png", readData: async () => "AQID" }], takesImages: false, clientMessageId: "m3" }, {}, onStaged);
		expect(onStaged).toHaveBeenCalledExactlyOnceWith(["/work/.ao/attachments/a.png"]);
		expect(api.send).toHaveBeenCalledOnce();
	});

	it("types an image by its bytes, not the picker's label", async () => {
		api.stage.mockClear();
		const jpeg = "/9j/4AAQSkZJRgABAQ==";
		await sendShare({} as never, { sessionId: "s1", text: "", files: [{ name: "a.png", mimeType: "image/png", readData: async () => jpeg }], takesImages: false, clientMessageId: "m2" });
		expect(api.stage).toHaveBeenCalledWith({}, "s1", [{ mimeType: "image/jpeg", data: jpeg }]);
	});

	it("stages a HEIC photo for an image-reading worker without sending it inline", async () => {
		api.stage.mockClear();
		api.send.mockClear();
		const heic = Buffer.from("\0\0\0\x18ftypheic").toString("base64");
		await sendShare({} as never, { sessionId: "s1", text: "see", files: [{ name: "IMG_1.heic", mimeType: "image/heic", readData: async () => heic }], takesImages: true, clientMessageId: "m3" });
		expect(api.stage).toHaveBeenCalledWith({}, "s1", [{ mimeType: "image/heic", data: heic }]);
		expect(api.send.mock.calls[0]?.[2]).not.toHaveProperty("attachments");
	});
});

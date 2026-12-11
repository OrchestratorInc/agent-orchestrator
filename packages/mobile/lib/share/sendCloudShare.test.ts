import { describe, expect, it, vi } from "vitest";
import type { PickedSpawnAttachment } from "../spawn-attachments";
import { sendCloudShare } from "./sendCloudShare";

function file(name: string, extra: Partial<PickedSpawnAttachment> = {}): PickedSpawnAttachment {
	return { name, mimeType: "image/png", bytes: 3, readData: async () => "AQID", ...extra };
}

function client() {
	let next = 0;
	return {
		uploadAttachment: vi.fn(async (_org: string, _session: string, input: { name: string; bytes: Uint8Array }) => ({ id: `att-${++next}`, name: input.name, bytes: input.bytes })),
		sendMessage: vi.fn(async () => ({ event: {} })),
	};
}

const deps = { readBytes: vi.fn(async () => new Uint8Array([9, 9])), sha256: vi.fn(async () => "hash") };

describe("sendCloudShare", () => {
	it("uploads each file to the session and sends the message once, keyed by its id", async () => {
		const cloud = client();
		await sendCloudShare(cloud as never, { orgId: "org", sessionId: "s1", text: "  look  ", files: [file("a.png", { previewUri: "file:///kept/a.png" }), file("b.png")], maxBytes: 1024, clientMessageId: "m1" }, deps);
		expect(deps.readBytes).toHaveBeenCalledWith("file:///kept/a.png");
		expect(cloud.uploadAttachment).toHaveBeenCalledTimes(2);
		expect(cloud.uploadAttachment.mock.calls[1][2].bytes).toEqual(new Uint8Array([1, 2, 3]));
		expect(cloud.sendMessage).toHaveBeenCalledWith("org", "s1", { text: "look", attachmentIds: ["att-1", "att-2"] }, "m1");
	});

	it("retries as the same message, reusing the uploads a lost answer already made", async () => {
		const cloud = client();
		cloud.sendMessage.mockRejectedValueOnce(new Error("timeout"));
		const memo = {};
		const share = { orgId: "org", sessionId: "s1", text: "look", files: [file("a.png")], maxBytes: 1024, clientMessageId: "m5" };
		await expect(sendCloudShare(cloud as never, share, deps, memo)).rejects.toThrow("timeout");
		await sendCloudShare(cloud as never, share, deps, memo);
		expect(cloud.uploadAttachment).toHaveBeenCalledTimes(1);
		expect(cloud.sendMessage).toHaveBeenLastCalledWith("org", "s1", { text: "look", attachmentIds: ["att-1"] }, "m5");
	});

	it("uploads an image typed by its bytes", async () => {
		const cloud = client();
		const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
		await sendCloudShare(cloud as never, { orgId: "org", sessionId: "s1", text: "", files: [file("a.png", { previewUri: "file:///kept/a.png" })], maxBytes: 1024, clientMessageId: "m6" }, { ...deps, readBytes: vi.fn(async () => jpeg) });
		expect(cloud.uploadAttachment.mock.calls[0][2]).toMatchObject({ contentType: "image/jpeg" });
	});

	it("sends text alone without uploading", async () => {
		const cloud = client();
		await sendCloudShare(cloud as never, { orgId: "org", sessionId: "s1", text: "hi", files: [], maxBytes: undefined, clientMessageId: "m2" }, deps);
		expect(cloud.uploadAttachment).not.toHaveBeenCalled();
		expect(cloud.sendMessage).toHaveBeenCalledWith("org", "s1", { text: "hi" }, "m2");
	});

	it("refuses files on a plan that takes none, before sending anything", async () => {
		const cloud = client();
		await expect(sendCloudShare(cloud as never, { orgId: "org", sessionId: "s1", text: "", files: [file("a.png")], maxBytes: undefined, clientMessageId: "m3" }, deps))
			.rejects.toThrow("This organization's plan doesn't take attachments.");
		expect(cloud.sendMessage).not.toHaveBeenCalled();
	});

	it("refuses more files than a Cloud message carries", async () => {
		const cloud = client();
		const files = Array.from({ length: 11 }, (_, index) => file(`f${index}.png`));
		await expect(sendCloudShare(cloud as never, { orgId: "org", sessionId: "s1", text: "", files, maxBytes: 1024, clientMessageId: "m4" }, deps))
			.rejects.toThrow("A message can carry up to 10 files.");
		expect(cloud.uploadAttachment).not.toHaveBeenCalled();
	});
});

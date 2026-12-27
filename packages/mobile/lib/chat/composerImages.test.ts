import { expect, it, vi } from "vitest";
import { attachmentScope, composerTrayItems, forgetMachineComposerAttachments, removeComposerAttachment, readComposerAttachments } from "./composerAttachments";
import { acceptImageAssets, attachComposerImages, MAX_IMAGE_BYTES } from "./composerImages";

const png = (id: string, fileSize = 5) => ({ uri: id, fileName: id, mimeType: "image/png", fileSize, base64: "aGVsbG8=" });

it("admits supported images and explains each kind of rejection once", () => {
	const result = acceptImageAssets([], [
		png("ok"),
		{ uri: "big", mimeType: "image/png", fileSize: MAX_IMAGE_BYTES + 1 },
		{ uri: "unreadable", mimeType: "image/png" },
		{ ...png("heic"), mimeType: "image/heic" },
		{ ...png("heic-2"), mimeType: "image/heic" },
	], 1);
	expect(result.added).toEqual([{ id: "ok-1", kind: "image", name: "ok", bytes: 5, image: { mimeType: "image/png", data: "aGVsbG8=" } }]);
	expect(result.error).toBe("Each image must be under 10 MB. Some images couldn't be read and were skipped. Only PNG, JPEG, GIF, WebP, and BMP images are supported.");
});

it("stops at the attachment count and the total image size, counting what is already attached", () => {
	const seven = Array.from({ length: 7 }, () => ({ kind: "resource" }));
	expect(acceptImageAssets(seven, [png("a"), png("b")])).toMatchObject({ added: [{ name: "a" }], error: "You can attach up to 8 items." });
	const twenty = [{ kind: "image", bytes: 20 * 1024 * 1024 }];
	expect(acceptImageAssets(twenty, [png("a", 4 * 1024 * 1024), png("b", 2 * 1024 * 1024)])).toMatchObject({ added: [{ name: "a" }], error: "Images must total under 25 MB." });
});

it("adds to the stored attachments, keeping what was there, and records why any were skipped", () => {
	expect(attachComposerImages("images-test", [png("a")])).toBe(true);
	expect(attachComposerImages("images-test", [png("b"), { uri: "big", mimeType: "image/png", fileSize: MAX_IMAGE_BYTES + 1 }])).toBe(true);
	expect(readComposerAttachments("images-test")).toMatchObject({ items: [{ name: "a" }, { name: "b" }], notice: "Each image must be under 10 MB." });
	expect(attachComposerImages("images-test", [{ uri: "unreadable", mimeType: "image/png" }])).toBe(false);
	expect(readComposerAttachments("images-test")).toMatchObject({ items: [{ name: "a" }, { name: "b" }], notice: "Some images couldn't be read and were skipped." });
});

it("adds the native paste's overflow to the notice once, beside the composer's own reasons", () => {
	expect(attachComposerImages("overflow-count", [png("a")], "count")).toBe(true);
	expect(readComposerAttachments("overflow-count")).toMatchObject({ items: [{ name: "a" }], notice: "You can attach up to 8 items." });
	attachComposerImages("overflow-size", [png("a"), { uri: "big", mimeType: "image/png", fileSize: MAX_IMAGE_BYTES + 1 }], "size");
	expect(readComposerAttachments("overflow-size").notice).toBe("Each image must be under 10 MB. Images must total under 25 MB.");
	const nine = 9 * 1024 * 1024;
	attachComposerImages("overflow-dup", [png("a", nine), png("b", nine), png("c", nine)], "size");
	expect(readComposerAttachments("overflow-dup")).toMatchObject({ items: [{ name: "a" }, { name: "b" }], notice: "Images must total under 25 MB." });
});

it("shows every local image while the first preparation is offline and ignores removed results", async () => {
	const key = "test.offline";
	let finish!: (value: ReturnType<typeof png>) => void;
	const first = new Promise<ReturnType<typeof png>>((resolve) => { finish = resolve; });
	attachComposerImages(key, [
		{ uri: "content://photos/a", mimeType: "image/png", prepare: () => first },
		{ uri: "file:///b.png", mimeType: "image/png", prepare: async () => png("b") },
	]);
	const tray = () => composerTrayItems(readComposerAttachments(key).items);
	const [a, b] = tray();
	expect(tray()).toMatchObject([{ previewUri: "content://photos/a", pending: true }, { previewUri: "file:///b.png", pending: true }]);
	removeComposerAttachment(key, a.key);
	finish(png("a"));
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(tray()).toMatchObject([{ key: b.key, name: "b" }]);
	expect(readComposerAttachments(key).items).toMatchObject([{ kind: "image", image: { data: "aGVsbG8=" } }]);
});

it("drops rejected preparations, reports size and read errors and never previews remote or active content", async () => {
	const key = "test.failure";
	attachComposerImages(key, [
		{ uri: "https://example.invalid/a", mimeType: "image/png", prepare: async () => { throw Error("offline"); } },
		{ uri: "file:///b.svg", mimeType: "image/svg+xml", prepare: async () => png("b", MAX_IMAGE_BYTES + 1) },
	]);
	expect(composerTrayItems(readComposerAttachments(key).items).map((item) => item.previewUri)).toEqual([undefined, undefined]);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(readComposerAttachments(key)).toMatchObject({ items: [], notice: expect.stringMatching(/read.*10 MB/) });
});

it("doesn't restore a previous account's preview or payload when the same reviewer key returns", async () => {
	const key = "reviewer.departed.thread";
	const current = attachmentScope(key);
	attachComposerImages(key, [{ uri: "", preview: Promise.resolve("file:///old.png"), prepare: async () => png("old") }]);
	forgetMachineComposerAttachments("departed");
	attachComposerImages(key, [png("new")]);
	await Promise.resolve();
	expect(current()).toBe(false);
	expect(readComposerAttachments(key).items.map((item) => item.name)).toEqual(["new"]);
});

it("revokes picks still in the system dialog for only the forgotten machine, including dotted identities", () => {
	const chat = attachmentScope("host.one.thread");
	const reviewer = attachmentScope("reviewer.host.one.thread");
	const other = attachmentScope("host.two.thread");
	forgetMachineComposerAttachments("host.one");
	expect([chat(), reviewer(), other()]).toEqual([false, false, true]);
	expect(attachmentScope("host.one.thread")()).toBe(true);
});

it.each(["remove", "account", "success", "failure"])("retains a slow iOS preview until %s", async (outcome) => {
	vi.useFakeTimers();
	const discard = vi.fn();
	vi.doMock("react-native", () => ({ NativeModules: { AOImagePaste: { discardPreview: discard } } }));
	const key = "slow." + outcome;
	const id = "315AC423-AFE6-4D8A-A42A-E3E079BB822A";
	const uri = "file:///tmp/ao-input-preview-" + id;
	const ready = Promise.withResolvers<ReturnType<typeof png>>();
	try {
		attachComposerImages(key, [{ uri: "", preview: Promise.resolve(uri), prepare: () => ready.promise }]);
		await vi.advanceTimersByTimeAsync(45000);
		const [slot] = readComposerAttachments(key).items;
		expect(slot).toMatchObject({ kind: "preparing", previewUri: uri });
		expect(discard).not.toHaveBeenCalled();
		if (outcome === "remove") removeComposerAttachment(key, slot.id);
		if (outcome === "account") forgetMachineComposerAttachments("slow");
		await vi.dynamicImportSettled();
		expect(discard.mock.calls).toEqual(outcome === "remove" || outcome === "account" ? [[id]] : []);
		if (outcome === "failure") ready.reject(Error("offline"));
		else ready.resolve(png("file:///ready.png"));
		await vi.advanceTimersByTimeAsync(0);
		expect(readComposerAttachments(key).items).toMatchObject(outcome === "success" ? [{ id: slot.id, previewUri: "file:///ready.png" }] : []);
	} finally {
		vi.doUnmock("react-native");
		vi.useRealTimers();
		forgetMachineComposerAttachments("slow");
	}
});

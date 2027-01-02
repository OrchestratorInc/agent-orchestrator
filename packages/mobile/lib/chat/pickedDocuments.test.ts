import { afterEach, expect, it, vi } from "vitest";
import { composerTrayItems, forgetMachineComposerAttachments, readComposerAttachments, removeComposerAttachment } from "./composerAttachments";
import { attachUploadFiles } from "./pickedDocuments";

vi.mock("expo-document-picker", () => ({}));
afterEach(() => { vi.unstubAllGlobals(); });

function holdCopy(key: string, prefix = "content://photos/") {
	let preview!: (event: object) => void;
	let finish!: (value: unknown) => void;
	let fail!: (cause: Error) => void;
	const remove = vi.fn();
	const files = ["a", "b"].map((name) => ({ name, uri: prefix + name, size: 12, mimeType: "image/png" }));
	vi.stubGlobal("expo", { modules: { ExpoDocumentPicker: {
		addListener: (_: string, handler: typeof preview) => { preview = handler; return { remove }; },
		getDocumentAsync: ({ localSelectionToken: token }: { localSelectionToken: string }) => {
			preview({ token: "old", files });
			expect(readComposerAttachments(key).items).toHaveLength(0);
			preview({ token, files });
			return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
		},
	} } });
	const done = attachUploadFiles(key, 1024 * 1024);
	return {
		done, remove, fail,
		finish: (firstSize = 12) => finish({ canceled: false, assets: files.map((file, index) => ({ ...file, size: index ? file.size : firstSize, uri: "file:///cache/" + file.name })) }),
	};
}

it.each(["file:///private/", "content://photos/"])("hides %s until copied and keeps the surviving slot", async (prefix) => {
	const key = "test.documents." + prefix;
	const copy = holdCopy(key, prefix);
	const [a, b] = composerTrayItems(readComposerAttachments(key).items);
	expect(a).toMatchObject({ previewUri: undefined, pending: true });
	expect(b).toMatchObject({ previewUri: undefined, pending: true });
	removeComposerAttachment(key, a.key);
	copy.finish(2 * 1024 * 1024);
	await copy.done;
	expect(copy.remove).toHaveBeenCalledOnce();
	expect(readComposerAttachments(key).items).toMatchObject([{ id: b.key, kind: "resource", resource: { uri: "file:///cache/b" } }]);
});

it("rolls back a failed copy and ignores a copy completed after logout", async () => {
	const key = "gone.documents";
	const failed = holdCopy(key);
	failed.fail(Error("cannot copy"));
	await expect(failed.done).rejects.toThrow("cannot copy");
	expect(readComposerAttachments(key).items).toEqual([]);
	expect(failed.remove).toHaveBeenCalledOnce();
	const stale = holdCopy(key);
	forgetMachineComposerAttachments("gone");
	stale.finish();
	await stale.done;
	expect(readComposerAttachments(key).items).toEqual([]);
});

it("still rejects a selected oversized document", async () => {
	const copy = holdCopy("large.documents");
	copy.finish(2 * 1024 * 1024);
	await expect(copy.done).rejects.toThrow("a is larger");
	expect(readComposerAttachments("large.documents").items).toEqual([]);
});

it("reads small text for an agent that embeds it, and leaves everything else to upload", async () => {
	const key = "embed.documents";
	const pick = (name: string, mimeType: string, size: number) => ({ name, uri: `file:///cache/${name}`, mimeType, size });
	const assets = [pick("notes.txt", "text/plain", 5), pick("plan.pdf", "application/pdf", 5), pick("clip.mp4", "video/mp4", 5), pick("big.log", "text/plain", 500_001)];
	vi.stubGlobal("expo", { modules: { ExpoDocumentPicker: { addListener: () => ({ remove() {} }), getDocumentAsync: async () => ({ canceled: false, assets }) } } });
	const read = vi.fn(async () => new Response("hello"));
	vi.stubGlobal("fetch", read);
	await attachUploadFiles(key, 1024 * 1024, true);
	expect(read.mock.calls).toEqual([["file:///cache/notes.txt"]]);
	expect(readComposerAttachments(key).items.map((item) => item.kind === "resource" && item.resource)).toEqual([
		{ uri: "mobile-attachment://notes.txt", name: "notes.txt", mimeType: "text/plain", text: "hello" },
		...assets.slice(1).map(({ name, uri, mimeType }) => ({ uri, name, mimeType })),
	]);
	assets.splice(0, assets.length, pick("empty.txt", "text/plain", 0));
	await attachUploadFiles("empty.documents", 1024 * 1024, true);
	expect(readComposerAttachments("empty.documents").items).toMatchObject([{ resource: { uri: "mobile-attachment://empty.txt" } }]);
	read.mockClear();
	assets.splice(0, assets.length, ...Array.from({ length: 80 }, (_, index) => pick(`${index}.txt`, "text/plain", 5)));
	await attachUploadFiles(key, 1024 * 1024, true);
	expect(read).not.toHaveBeenCalled();
	expect(readComposerAttachments(key)).toMatchObject({ items: { length: 4 }, notice: expect.stringContaining("You can attach up to") });
});

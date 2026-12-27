import { afterEach, expect, it, vi } from "vitest";
import { composerTrayItems, forgetMachineComposerAttachments, readComposerAttachments, removeComposerAttachment } from "./composerAttachments";
import { attachUploadFiles } from "./pickedDocuments";

vi.mock("expo-document-picker", () => ({}));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
afterEach(() => { vi.unstubAllGlobals(); });

function holdCopy(key: string) {
	let preview!: (event: object) => void;
	let finish!: (value: unknown) => void;
	let fail!: (cause: Error) => void;
	const remove = vi.fn();
	const files = ["a", "b"].map((name) => ({ name, uri: "content://photos/" + name, size: 12, mimeType: "image/png" }));
	vi.stubGlobal("expo", { modules: { ExpoDocumentPicker: {
		addListener: (_: string, handler: typeof preview) => { preview = handler; return { remove }; },
		getDocumentAsync: ({ localSelectionToken: token }: { localSelectionToken: string }) => {
			preview({ token: "old", files });
			expect(readComposerAttachments(key).items).toHaveLength(0);
			preview({ token, files });
			return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
		},
	} } });
	const done = attachUploadFiles(key, 1024);
	return {
		done, remove, fail,
		finish: () => finish({ canceled: false, assets: files.map((file) => ({ ...file, uri: "file:///cache/" + file.name })) }),
	};
}

it("shows both provider previews while staging but sends only the retained cache file", async () => {
	const key = "test.documents";
	const copy = holdCopy(key);
	const [a, b] = composerTrayItems(readComposerAttachments(key).items);
	expect(a).toMatchObject({ previewUri: "content://photos/a", pending: true });
	expect(b).toMatchObject({ previewUri: "content://photos/b", pending: true });
	removeComposerAttachment(key, a.key);
	copy.finish();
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

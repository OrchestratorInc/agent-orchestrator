import { describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => new Map<string, string>());
const reads = vi.hoisted(() => ({ failing: 0 }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => {
		if (reads.failing > 0) { reads.failing -= 1; throw new Error("storage busy"); }
		return stored.get(key) ?? null;
	},
	setItem: async (key: string, value: string) => { stored.set(key, value); },
	removeItem: async (key: string) => { stored.delete(key); },
} }));
import { composerTrayItems, forgetComposerAttachments, readComposerAttachments, removeComposerAttachment, updateComposerAttachments, type ComposerAttachment } from "./composerAttachments";
import { longPasteIn, pastedTextAttachment } from "./longPaste";

const photo = (id: string): ComposerAttachment => ({ id, kind: "image", name: `${id}.jpg`, bytes: 3, image: { mimeType: "image/jpeg", data: "/9j/" } });

describe("composer attachments", () => {
	it("keeps each session's attachments apart and updates from the stored value", () => {
		updateComposerAttachments("mac.a", (current) => ({ items: [...current.items, photo("one")] }));
		updateComposerAttachments("mac.a", (current) => ({ items: [...current.items, photo("two")] }));
		updateComposerAttachments("mac.b", () => ({ items: [], notice: "Each image must be under 10 MB." }));

		expect(readComposerAttachments("mac.a").items.map((item) => item.id)).toEqual(["one", "two"]);
		expect(readComposerAttachments("mac.b")).toEqual({ items: [], notice: "Each image must be under 10 MB." });
		expect(readComposerAttachments("other-mac.a").items).toEqual([]);

		updateComposerAttachments("mac.a", () => ({ items: [] }));
		updateComposerAttachments("mac.b", () => ({ items: [] }));
	});

	it("returns one stable empty value once a session has nothing left", () => {
		updateComposerAttachments("mac.c", () => ({ items: [photo("one")] }));
		updateComposerAttachments("mac.c", () => ({ items: [] }));
		expect(readComposerAttachments("mac.c")).toBe(readComposerAttachments("never-used"));
	});

	it("forgets only the attachments a send delivered", () => {
		updateComposerAttachments("mac.d", () => ({ items: [photo("sent"), photo("added-later")], notice: "kept" }));
		forgetComposerAttachments("mac.d", new Set(["sent"]));
		expect(readComposerAttachments("mac.d")).toEqual({ items: [photo("added-later")], notice: "kept" });
		updateComposerAttachments("mac.d", () => ({ items: [] }));
	});

	it("removes the one attachment the user took out and keeps the notice", () => {
		updateComposerAttachments("mac.e", () => ({ items: [photo("keep"), photo("drop")], notice: "kept" }));
		removeComposerAttachment("mac.e", "drop");
		expect(readComposerAttachments("mac.e")).toEqual({ items: [photo("keep")], notice: "kept" });
		updateComposerAttachments("mac.e", () => ({ items: [] }));
	});

	it("shows photos from their own bytes and files by name in the tray", () => {
		const notes: ComposerAttachment = { id: "notes", kind: "resource", name: "notes.md", bytes: 2, resource: { uri: "mobile-attachment://notes.md", name: "notes.md", mimeType: "text/markdown", text: "hi" } };
		expect(composerTrayItems([photo("one"), notes])).toEqual([
			{ key: "one", name: "one.jpg", previewUri: "data:image/jpeg;base64,/9j/" },
			{ key: "notes", name: "notes.md" },
		]);
	});
});

describe("a long paste", () => {
	it("moves only the pasted text into a file, keeping what was typed around it", () => {
		const log = "error: build failed\n".repeat(400);
		const typed = "Why does this fail?  Thanks";
		const paste = longPasteIn(typed, `Why does this fail? ${log} Thanks`);
		expect(paste).toEqual({ pasted: log, rest: typed });
		expect(pastedTextAttachment(log, [], 500_000)).toMatchObject({ name: "error: build failed.txt", resource: { text: log } });
		expect(pastedTextAttachment(log, [], 100)).toBeUndefined();
		expect(longPasteIn("a", "a".repeat(4_000))).toBeUndefined();
	});
	it("takes exactly what was pasted when it starts or ends like the draft", () => {
		const code = `const ${"x".repeat(5_000)}`;
		const caret = (at: number, end = at) => ({ start: at, end });
		expect(longPasteIn("const ", `${code}const `, caret(0))).toEqual({ pasted: code, rest: "const " });
		expect(longPasteIn("const", code, caret(0, 5))).toEqual({ pasted: code, rest: "" });
		expect(longPasteIn("log:\n", `log:\n${code}\n`, caret(5))).toEqual({ pasted: `${code}\n`, rest: "log:\n" });
		expect(longPasteIn("const ", `${code}const `)).toBeUndefined();
	});
	it("comes back with the draft after the app was closed, until it is sent or removed", async () => {
		const file = pastedTextAttachment("log line\n".repeat(700), [], 500_000)!;
		updateComposerAttachments("m.s9", () => ({ items: [file] }));
		await vi.waitFor(() => expect(stored.has("ao.chat.draft.m.s9.pasted")).toBe(true));
		vi.resetModules();
		const relaunched = await import("./composerAttachments");
		await relaunched.restorePastedText("m.s9");
		expect(relaunched.readComposerAttachments("m.s9").items).toEqual([file]);
		relaunched.forgetComposerAttachments("m.s9", new Set([file.id]));
		await vi.waitFor(() => expect(stored.size).toBe(0));
	});
	it("keeps the saved paste when another is added before it was read back, or when a read fails", async () => {
		const [before, after] = ["first line\n", "other line\n"].map((line, at) => ({ ...pastedTextAttachment(line.repeat(700), [], 500_000)!, id: `pasted-text-${at}` }));
		const at = "ao.chat.draft.m.s10.pasted";
		stored.set(at, JSON.stringify([before]));
		vi.resetModules();
		const relaunched = await import("./composerAttachments");
		const names = () => (JSON.parse(stored.get(at)!) as ComposerAttachment[]).map((item) => item.name);
		reads.failing = 2;
		await expect(relaunched.restorePastedText("m.s10")).rejects.toThrow("storage busy");
		relaunched.updateComposerAttachments("m.s10", () => ({ items: [after] }));
		await vi.waitFor(() => expect(reads.failing).toBe(0));
		await new Promise((resolve) => setTimeout(resolve));
		expect(names()).toEqual([before.name]);
		await Promise.all([relaunched.restorePastedText("m.s10"), relaunched.restorePastedText("m.s10")]);
		expect(relaunched.readComposerAttachments("m.s10").items).toEqual([before, after]);
		await vi.waitFor(() => expect(names()).toEqual([before.name, after.name]));
	});
});

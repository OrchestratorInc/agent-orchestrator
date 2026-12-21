import { describe, expect, it } from "vitest";
import { chosenLocalFiles, defaultLocalFileSelection, localFileFits, localFileSelectionTotals, withLocalFilesNote, type MoveLocalFile } from "./move-local-files";

const file = (path: string, size: number, excluded?: MoveLocalFile["excluded"]): MoveLocalFile => ({
	path,
	displayPath: path,
	artifactPath: `local-files/root${path}`,
	size,
	use: "read",
	...(excluded ? { excluded } : {}),
});

const limits = { fileBytes: 10, totalBytes: 20, files: 2 };

describe("move local files", () => {
	it("ticks every copyable file that fits, in order, and never a secret", () => {
		const files = [file("/a", 8), file("/key", 1, "secret"), file("/b", 15), file("/c", 4), file("/d", 1)];
		const selected = defaultLocalFileSelection(files, limits);
		expect([...selected]).toEqual(["/a", "/c"]);
		expect(localFileSelectionTotals(files, selected)).toEqual({ count: 2, bytes: 12 });
		expect(localFileFits(file("/d", 1), { count: 2, bytes: 12 }, limits)).toBe(false);
		// A secret is never copied, even if something marks it as chosen.
		expect(chosenLocalFiles(files, new Set(["/key", "/a"])).map((f) => f.path)).toEqual(["/a"]);
	});

	it("leaves the note alone with nothing copied, and maps each copied path otherwise", () => {
		expect(withLocalFilesNote("note", [])).toBe("note");
		const text = withLocalFilesNote("note", [{ displayPath: "~/x.md", artifactPath: "local-files/home/x.md" }]);
		expect(text.startsWith("note\n\nFiles from outside the repository")).toBe(true);
		expect(text).toContain("- ~/x.md -> $AO_SESSION_ARTIFACTS_DIR/local-files/home/x.md");
	});

	it("keeps the prompt within Cloud's limit and sums up the rest", () => {
		const many = Array.from({ length: 2000 }, (_, i) => ({ displayPath: `~/notes/${"n".repeat(40)}-${i}.md`, artifactPath: `local-files/home/notes/${"n".repeat(40)}-${i}.md` }));
		const text = withLocalFilesNote("note", many);
		expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(65_536);
		expect(text).toMatch(/- and \d+ more in \$AO_SESSION_ARTIFACTS_DIR\/local-files\/$/);
	});
});

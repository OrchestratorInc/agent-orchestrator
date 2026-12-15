import { describe, expect, it } from "vitest";
import { filePatch, splitOf, splitPatchByFile } from "./cloud-diff-patch";
import { parseUnifiedDiff } from "./diff-parser";

const rows = (raw: string) => parseUnifiedDiff(raw).filter((row) => row.kind !== "hunk").map((row) => [row.kind, row.text]);

describe("parseUnifiedDiff", () => {
	it("keeps a counted hunk's lines that start like a file header", () => {
		// A removed `-- comment` reads `--- comment`; an added `++ counter` reads `+++ counter`.
		const raw = [
			"diff --git a/q.sql b/q.sql",
			"index 1111111..2222222 100644",
			"--- a/q.sql",
			"+++ b/q.sql",
			"@@ -1,3 +1,3 @@",
			" select 1;",
			"--- old note",
			"+++ counter",
			" select 2;",
		].join("\n");
		expect(rows(raw)).toEqual([
			["context", "select 1;"],
			["del", "-- old note"],
			["add", "++ counter"],
			["context", "select 2;"],
		]);
	});

	it("keeps a header-like line in a hunk that states no size", () => {
		// An editor's old/new text arrives with no ranges; the card gives it a bare header.
		expect(rows("@@ @@\n--- a comment\n+select 1;\n index stays")).toEqual([
			["del", "-- a comment"],
			["add", "select 1;"],
			["context", "index stays"],
		]);
	});

	it("counts a one-line hunk whose header leaves its size out", () => {
		// Git writes `@@ -3 +3 @@` for a size of 1, so the header-like lines are still its own.
		expect(rows("@@ -3 +3,2 @@\n--- old note\n+++ new note\n++ more")).toEqual([
			["del", "-- old note"],
			["add", "++ new note"],
			["add", "+ more"],
		]);
		expect(rows("@@ -0,0 +1 @@\n+--- only line")).toEqual([["add", "--- only line"]]);
	});

	it("skips a no-newline note inside a counted hunk without ending it early", () => {
		expect(rows("@@ -1,2 +1,2 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n c")).toEqual([
			["del", "a"],
			["add", "b"],
			["context", "c"],
		]);
	});

	it("keeps a header-like pair inside an editor's single-file hunk", () => {
		// An edit from `keep\n-- x` to `++ y\nlater`: the pair is the hunk's own lines.
		expect(rows("@@ @@\n-keep\n--- x\n+++ y\n+later")).toEqual([
			["del", "keep"],
			["del", "-- x"],
			["add", "++ y"],
			["add", "later"],
		]);
	});

	it("still hides the next file's header in a diff of several files", () => {
		const raw = [
			"diff --git a/a.ts b/a.ts",
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -1 +1 @@",
			"-a",
			"+b",
			"diff --git a/c.ts b/c.ts",
			"index 3333333..4444444 100644",
			"--- a/c.ts",
			"+++ b/c.ts",
			"@@ -1,2 +1,2 @@",
			" keep",
			"-c",
			"+d",
		].join("\n");
		expect(rows(raw)).toEqual([
			["del", "a"],
			["add", "b"],
			["context", "keep"],
			["del", "c"],
			["add", "d"],
		]);
		expect(parseUnifiedDiff(raw).filter((row) => row.kind === "hunk")).toHaveLength(2);
	});
});

// A Cloud review batch's patch, split per file (cloud-diff-patch).
const modified = [
	"diff --git a/src/a.ts b/src/a.ts",
	"index 1111111..2222222 100644",
	"--- a/src/a.ts",
	"+++ b/src/a.ts",
	"@@ -1,2 +1,2 @@",
	" keep",
	"-old a",
	"+new a",
	"",
].join("\n");
// A hunk line that looks like a file header must stay in its file's part.
const added = [
	"diff --git a/src/b.ts b/src/b.ts",
	"new file mode 100644",
	"index 0000000..3333333",
	"--- /dev/null",
	"+++ b/src/b.ts",
	"@@ -0,0 +1,2 @@",
	"+diff --git a/fake b/fake",
	"+--- a/src/a.ts",
	"",
].join("\n");
const renamed = [
	"diff --git a/old name.ts b/new name.ts",
	"similarity index 90%",
	"rename from old name.ts",
	"rename to new name.ts",
	"index 4444444..5555555 100644",
	"--- a/old name.ts\t",
	"+++ b/new name.ts\t",
	"@@ -1 +1 @@",
	"-x",
	"+y",
	"",
].join("\n");
const deleted = [
	"diff --git a/gone.ts b/gone.ts",
	"deleted file mode 100644",
	"index 6666666..0000000",
	"--- a/gone.ts",
	"+++ /dev/null",
	"@@ -1 +0,0 @@",
	"-bye",
	"",
].join("\n");
const binary = [
	"diff --git a/logo.png b/logo.png",
	"index 7777777..8888888 100644",
	"Binary files a/logo.png and b/logo.png differ",
	"",
].join("\n");
const batch = modified + added + renamed + deleted + binary;

describe("splitPatchByFile", () => {
	it("gives each file of a batch patch only its own part", () => {
		const parts = splitPatchByFile(batch);
		expect(parts.get("src/a.ts")).toBe(modified);
		expect(parts.get("src/b.ts")).toBe(added);
		expect(parts.get("new name.ts")).toBe(renamed);
		expect(parts.get("old name.ts")).toBe(renamed);
		expect(parts.get("gone.ts")).toBe(deleted);
		expect(parts.get("logo.png")).toBe(binary);
		expect(parts.has("fake")).toBe(false);
		expect(parts.has("old name.ts\t")).toBe(false);
		// Together the parts are the batch, each once.
		expect([...new Set(parts.values())].join("")).toBe(batch);
	});

	it("parses to that file's rows only", () => {
		const part = splitPatchByFile(batch).get("src/a.ts") ?? "";
		const rows = parseUnifiedDiff(part);
		expect(rows.filter((row) => row.kind !== "hunk").map((row) => row.text)).toEqual(["keep", "old a", "new a"]);
	});

	it("finds nothing in an empty patch, and leaves a quoted path to the whole patch", () => {
		expect(splitPatchByFile("").size).toBe(0);
		const quoted = "diff --git \"a/t\\303\\251.ts\" \"b/t\\303\\251.ts\"\n--- \"a/t\\303\\251.ts\"\n+++ \"b/t\\303\\251.ts\"\n@@ -1 +1 @@\n-a\n+b\n";
		expect(splitPatchByFile(quoted).size).toBe(0);
		expect(filePatch({ patch: quoted }, "té.ts")).toBe(quoted);
	});
});

describe("filePatch", () => {
	it("splits a batch once however many of its files ask", () => {
		const answer = { patch: batch };
		const split = splitOf(answer);
		for (const path of ["src/a.ts", "src/b.ts", "gone.ts"]) filePatch(answer, path);
		expect(splitOf(answer)).toBe(split);
		// Another answer (a new query's data) is split on its own.
		expect(splitOf({ patch: batch })).not.toBe(split);
	});

	it("falls back to the previous path, then the whole patch", () => {
		expect(filePatch({ patch: batch }, "renamed-again.ts", "old name.ts")).toBe(renamed);
		expect(filePatch({ patch: batch }, "unknown.ts")).toBe(batch);
	});
});

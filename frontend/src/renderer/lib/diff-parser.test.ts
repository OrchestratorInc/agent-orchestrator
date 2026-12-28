// @vitest-environment node
import { describe, expect, it } from "vitest";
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

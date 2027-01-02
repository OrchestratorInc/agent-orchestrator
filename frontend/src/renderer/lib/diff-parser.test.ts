// @vitest-environment node
import * as fc from "fast-check";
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

	it("never throws on arbitrary diffs and keeps row numbering and intra-line segments valid", async () => {
		const diffLine = fc.oneof(
			fc.constantFrom(
				"@@ -1,2 +1,2 @@",
				"@@ @@",
				"@@ -10 +20 @@ fn()",
				"diff --git a/f.ts b/f.ts",
				"--- a/f.ts",
				"+++ b/f.ts",
				"\\ No newline at end of file",
			),
			fc.tuple(fc.constantFrom(" ", "+", "-", ""), fc.string({ maxLength: 60, size: "max" }).map((s) => s.replace(/[\r\n]/g, ""))).map(
				([prefix, text]) => `${prefix}${text}`,
			),
		);
		const diffInput = fc.tuple(
			fc.array(diffLine, { minLength: 1, maxLength: 24 }),
			fc.constantFrom("\n", "\r\n"),
		).map(([lines, eol]) => lines.join(eol));
		let sawBodyRow = false;
		await fc.assert(
			fc.property(diffInput, (raw) => {
				const parsed = parseUnifiedDiff(raw);
				for (const row of parsed) {
					if (row.segments) {
						expect(row.segments.map((s) => s.text).join("")).toBe(row.text);
					}
					if (row.kind === "add") {
						sawBodyRow = true;
						expect(row.oldNo).toBeNull();
						expect(typeof row.newNo).toBe("number");
					} else if (row.kind === "del") {
						sawBodyRow = true;
						expect(row.newNo).toBeNull();
						expect(typeof row.oldNo).toBe("number");
					} else if (row.kind === "context") {
						sawBodyRow = true;
						expect(typeof row.oldNo).toBe("number");
						expect(typeof row.newNo).toBe("number");
					}
				}
			}),
			{ numRuns: 500 },
		);
		expect(sawBodyRow).toBe(true);
	});

	it("preserves exact line counts, numbering, and text in counted hunks even for header-like lines", async () => {
		const lineText = fc.oneof(
			fc.constantFrom("-- old", "++ new", "diff --git a/x b/x", "index 123..456", "plain line", "const a = 1;"),
			fc.string({ maxLength: 40, size: "max" }).map((s) => s.replace(/[\r\n]/g, "")),
		);
		const entry = fc.tuple(fc.constantFrom(" ", "+", "-"), lineText);
		await fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 50 }),
				fc.integer({ min: 1, max: 50 }),
				fc.array(entry, { minLength: 1, maxLength: 20 }),
				(oldStart, newStart, entries) => {
					const oldCount = entries.filter(([m]) => m !== "+").length;
					const newCount = entries.filter(([m]) => m !== "-").length;
					const diff = [
						"diff --git a/f.txt b/f.txt",
						"--- a/f.txt",
						"+++ b/f.txt",
						`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
						...entries.map(([m, text]) => `${m}${text}`),
					].join("\n");
					const parsed = parseUnifiedDiff(diff);
					const body = parsed.filter((r) => r.kind !== "hunk");
					expect(body).toHaveLength(entries.length);
					let expectedOld = oldStart;
					let expectedNew = newStart;
					for (let i = 0; i < entries.length; i += 1) {
						const [marker, text] = entries[i]!;
						const row = body[i]!;
						expect(row.kind).toBe(marker === "+" ? "add" : marker === "-" ? "del" : "context");
						expect(row.text).toBe(text);
						if (marker === "+") {
							expect(row.oldNo).toBeNull();
							expect(row.newNo).toBe(expectedNew);
							expectedNew += 1;
						} else if (marker === "-") {
							expect(row.oldNo).toBe(expectedOld);
							expect(row.newNo).toBeNull();
							expectedOld += 1;
						} else {
							expect(row.oldNo).toBe(expectedOld);
							expect(row.newNo).toBe(expectedNew);
							expectedOld += 1;
							expectedNew += 1;
						}
						if (row.segments) {
							expect(row.segments.map((s) => s.text).join("")).toBe(text);
						}
					}
				},
			),
			{ numRuns: 500 },
		);
	});
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ChatFileReference } from "../../shared/chat-file-reference";
import { cloudFileAnnotationOpen, fileAnnotationRange } from "./file-annotation-open";

const reference: ChatFileReference = {
	id: "ref-1", order: 1, sessionId: "session-1", path: "src/a.ts", source: { kind: "workspace" }, scope: "combined",
	side: "new", line: 2, endLine: 3, truncated: false,
	lines: [{ kind: "add", oldNo: null, newNo: 2, text: "two" }, { kind: "add", oldNo: null, newNo: 3, text: "three" }],
};

describe("fileAnnotationRange", () => {
	it("moves the captured rows by the resolution's offsets", () => {
		const range = fileAnnotationRange(reference, { state: "moved", line: 4, endLine: 5, newLineOffset: 2 });
		expect(range).toMatchObject({ line: 4, endLine: 5 });
		expect(range?.lines.map((row) => row.newNo)).toEqual([4, 5]);
	});

	it("keeps the captured span from the resolved start when the resolution names no end", () => {
		// An end taken from the capture (3) would sit before the moved start (4).
		const range = fileAnnotationRange(reference, { state: "moved", line: 4, newLineOffset: 2 });
		expect(range).toMatchObject({ line: 4, endLine: 5 });
		expect(fileAnnotationRange(reference, { state: "unchanged" })).toMatchObject({ line: 2, endLine: 3 });
	});

	it("opens a changed reference without lines", () => {
		expect(fileAnnotationRange(reference, { state: "changed", path: "src/a.ts" })).toBeUndefined();
	});
});

describe("cloudFileAnnotationOpen", () => {
	it("opens a pull request's reference as a view of that PR and its commit", () => {
		const sha = "c".repeat(40);
		const open = cloudFileAnnotationOpen({ ...reference, source: { kind: "pull_request", number: 7, url: "https://github.com/acme/app/pull/7" }, commitSha: sha }, { state: "unchanged" });
		expect(open?.options.source).toMatchObject({ kind: "snapshot", view: { prNumber: 7 }, commitShas: [sha] });
		expect(open?.options).toMatchObject({ scope: "committed", commitSha: undefined, mode: "diff" });
	});

	it("opens nothing for an unavailable reference or an artifact's", () => {
		expect(cloudFileAnnotationOpen(reference, { state: "unavailable" })).toBeUndefined();
		expect(cloudFileAnnotationOpen({ ...reference, source: { kind: "artifact" } }, { state: "unchanged" })).toBeUndefined();
	});
});

// @vitest-environment node
import { expect, it } from "vitest";
import { fileMediaKind } from "./file-media";
import { officeKind } from "./office-files";

it.each([["a.docx", "docx"], ["dir/B.XLSX", "xlsx"], ["deck.pptx", "pptx"]])("draws %s", (path, kind) => {
	expect(officeKind(path)).toBe(kind);
	// The mobile app shares fileMediaKind and has no Office viewer.
	expect(fileMediaKind(path)).toBeUndefined();
});

it.each(["a.doc", "a.xls", "a.ppt", "a.docm", "a.odt", "a.zip", "docx", "a.docx.txt"])("leaves %s to the file card", (path) => {
	expect(officeKind(path)).toBeUndefined();
});

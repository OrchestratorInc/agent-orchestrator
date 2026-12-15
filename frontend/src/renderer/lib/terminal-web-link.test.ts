// @vitest-environment node
import { describe, expect, it } from "vitest";
import { terminalUrlRegex } from "./terminal-web-link";

const link = (line: string) => line.match(terminalUrlRegex)?.[0];

describe("terminalUrlRegex", () => {
	it("keeps balanced parentheses inside a URL", () => {
		expect(link("see https://en.wikipedia.org/wiki/Rust_(programming_language) now")).toBe(
			"https://en.wikipedia.org/wiki/Rust_(programming_language)",
		);
		expect(link("https://learn.microsoft.com/en-us/previous-versions/ms123(v=vs.85)")).toBe(
			"https://learn.microsoft.com/en-us/previous-versions/ms123(v=vs.85)",
		);
		expect(link("https://example.com/a_(b)/c?q=(d)#e")).toBe("https://example.com/a_(b)/c?q=(d)#e");
	});

	it("ends before a parenthesis that wraps the URL", () => {
		expect(link("(see https://example.com/docs)")).toBe("https://example.com/docs");
	});

	it("drops a trailing ). after the URL", () => {
		expect(link("(https://en.wikipedia.org/wiki/Rust_(programming_language)).")).toBe(
			"https://en.wikipedia.org/wiki/Rust_(programming_language)",
		);
		expect(link("(https://example.com/a).")).toBe("https://example.com/a");
	});

	it("reads a markdown link target", () => {
		expect(link("[Rust](https://en.wikipedia.org/wiki/Rust_(programming_language))")).toBe(
			"https://en.wikipedia.org/wiki/Rust_(programming_language)",
		);
		expect(link("[docs](https://example.com/docs)")).toBe("https://example.com/docs");
	});
});

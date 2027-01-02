// @vitest-environment node
import { describe, expect, it } from "vitest";
import { browserPageURL } from "./browser-sanitize";

describe("browserPageURL", () => {
	it.each([
		["https://site.test/reset?r2=1&page=2#top", "https://site.test/reset?r2=1&page=2#top"],
		["https://name:secret@site.test/a?b=1", "https://site.test/a?b=1"],
		["about:blank", "about:blank"],
		["data:text/html,secret", "data:[redacted]"],
		["", ""],
	])("%s -> %s", (raw, shown) => expect(browserPageURL(raw)).toBe(shown));
});

// @vitest-environment node
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { browserPageURL, sanitizeBrowserTitle, sanitizeBrowserURL, sanitizeURLsInText } from "./browser-sanitize";

const alphaNum = (minLength: number, maxLength: number) =>
	fc.stringMatching(new RegExp(`^[a-zA-Z0-9]{${minLength},${maxLength}}$`));

describe("browserPageURL", () => {
	it.each([
		["https://site.test/reset?r2=1&page=2#top", "https://site.test/reset?r2=1&page=2#top"],
		["https://name:secret@site.test/a?b=1", "https://site.test/a?b=1"],
		["about:blank", "about:blank"],
		["data:text/html,secret", "data:[redacted]"],
		["", ""],
	])("%s -> %s", (raw, shown) => expect(browserPageURL(raw)).toBe(shown));
});

describe("browser-sanitize properties", () => {
	it("strips credentials, query values, and fragments from http/https URLs", async () => {
		await fc.assert(
			fc.property(
				fc.constantFrom("http", "https"),
				alphaNum(4, 12),
				alphaNum(6, 16),
				alphaNum(4, 10),
				alphaNum(6, 16),
				alphaNum(6, 16),
				(scheme, user, pass, paramKey, paramVal, hash) => {
					const raw = `${scheme}://${user}:${pass}@example.test/p?${paramKey}=${paramVal}#${hash}`;
					const safe = sanitizeBrowserURL(raw);
					expect(safe).not.toContain(pass);
					expect(safe).not.toContain(paramVal);
					expect(safe).not.toContain(`#${hash}`);
					expect(sanitizeBrowserURL(safe)).toBe(safe);
					const page = browserPageURL(raw);
					expect(page).not.toContain(pass);
					expect(page).not.toContain(`${user}:`);
				},
			),
			{ numRuns: 500 },
		);
	});

	it("strips credentials containing @ even when fallback parsing handles a malformed URL", async () => {
		await fc.assert(
			fc.property(
				alphaNum(4, 10),
				alphaNum(5, 10),
				alphaNum(5, 10),
				alphaNum(6, 12),
				(user, passHead, passTail, secret) => {
					const raw = `https://${user}:${passHead}@${passTail}@example.test:99999/path?token=${secret}#frag`;
					const safe = sanitizeBrowserURL(raw);
					expect(safe).not.toContain(passHead);
					expect(safe).not.toContain(passTail);
					expect(safe).not.toContain(secret);
					expect(safe).toBe("https://example.test:99999/path");
				},
			),
			{ numRuns: 200 },
		);
	});

	it("redacts non-web schemes and never throws on arbitrary inputs", async () => {
		await fc.assert(
			fc.property(fc.string(), (raw) => {
				expect(typeof sanitizeBrowserURL(raw)).toBe("string");
				expect(typeof browserPageURL(raw)).toBe("string");
				expect(typeof sanitizeBrowserTitle(raw)).toBe("string");
				expect(typeof sanitizeURLsInText(raw)).toBe("string");
			}),
			{ numRuns: 500 },
		);
		await fc.assert(
			fc.property(
				fc.constantFrom("javascript", "data", "blob", "mailto", "chrome"),
				fc.string({ minLength: 1, maxLength: 40 }),
				(scheme, payload) => {
					const safe = sanitizeBrowserURL(`${scheme}:${payload}`);
					expect(safe.startsWith(`${scheme}:`)).toBe(true);
					if (URL.canParse(`${scheme}:${payload}`)) {
						expect(safe).toBe(`${scheme}:[redacted]`);
					}
				},
			),
			{ numRuns: 300 },
		);
	});
});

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
					const u = `u_${user}`;
					const p = `p_${pass}`;
					const k = `k_${paramKey}`;
					const v = `v_${paramVal}`;
					const h = `h_${hash}`;
					const raw = `${scheme}://${u}:${p}@example.test/p?${k}=${v}#${h}`;
					const safe = sanitizeBrowserURL(raw);
					const parsedSafe = new URL(safe);
					expect(parsedSafe.username).toBe("");
					expect(parsedSafe.password).toBe("");
					expect(parsedSafe.hash).toBe("");
					expect(parsedSafe.searchParams.get(k)).toBe("[redacted]");
					expect(safe).not.toContain(p);
					expect(safe).not.toContain(v);
					expect(safe).not.toContain(h);
					expect(sanitizeBrowserURL(safe)).toBe(safe);

					const page = browserPageURL(raw);
					const parsedPage = new URL(page);
					expect(parsedPage.username).toBe("");
					expect(parsedPage.password).toBe("");
					expect(parsedPage.searchParams.get(k)).toBe(v);
					expect(parsedPage.hash).toBe(`#${h}`);
					expect(page).not.toContain(p);
					expect(page).not.toContain(`${u}:`);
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
					const raw = `https://u_${user}:p_${passHead}@t_${passTail}@example.test:99999/path?token=s_${secret}#frag`;
					expect(sanitizeBrowserURL(raw)).toBe("https://example.test:99999/path");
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

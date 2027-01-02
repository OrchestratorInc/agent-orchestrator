// @vitest-environment node
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isProjectDeepLink, isSessionDeepLink, isSlackDeepLink, normalizeProjectDeepLink, normalizeSessionDeepLink, OPEN_SESSION_DEEP_LINK_CHANNEL, parseSlackReturnLink } from "./deep-links";

describe("isSessionDeepLink", () => {
	it("accepts a valid session link", () => {
		expect(isSessionDeepLink("ao-app://sessions/proj-1/sess-9")).toBe(true);
	});

	it("accepts an artifact route (the shell resolves the file)", () => {
		expect(isSessionDeepLink("ao-app://sessions/proj-1/sess-9/artifacts/report%20one.md")).toBe(true);
	});

	it("accepts a trailing slash", () => {
		expect(isSessionDeepLink("ao-app://sessions/proj-1/sess-9/")).toBe(true);
	});

	it("accepts an uppercase scheme (URL parsing lowercases it; main forwards the normalized form)", () => {
		expect(isSessionDeepLink("AO-APP://sessions/proj-1/sess-9")).toBe(true);
	});

	it("rejects billing links (they keep their own handling)", () => {
		expect(isSessionDeepLink("ao-app://billing")).toBe(false);
	});

	it("rejects callback links (they keep their own handling)", () => {
		expect(isSessionDeepLink("ao-app://callback?code=abc&state=def")).toBe(false);
	});

	it("rejects unknown hosts", () => {
		expect(isSessionDeepLink("ao-app://settings/proj-1/sess-9")).toBe(false);
	});

	it("rejects non ao-app protocols", () => {
		expect(isSessionDeepLink("https://sessions/proj-1/sess-9")).toBe(false);
	});

	it("rejects malformed URLs", () => {
		expect(isSessionDeepLink("not a url")).toBe(false);
		expect(isSessionDeepLink("")).toBe(false);
	});

	it("rejects links without a target path", () => {
		expect(isSessionDeepLink("ao-app://sessions")).toBe(false);
		expect(isSessionDeepLink("ao-app://sessions/")).toBe(false);
		expect(isSessionDeepLink("ao-app://sessions/proj-1")).toBe(false);
		expect(isSessionDeepLink("ao-app://sessions//sess-9")).toBe(false);
	});

	it("exposes the dedicated IPC channel", () => {
		expect(OPEN_SESSION_DEEP_LINK_CHANNEL).toBe("app:open-session-deep-link");
	});
});

describe("normalizeSessionDeepLink", () => {
	it("passes a plain link through unchanged", () => {
		expect(normalizeSessionDeepLink("ao-app://sessions/proj-1/sess-9")).toBe("ao-app://sessions/proj-1/sess-9");
	});

	it("lowercases the scheme", () => {
		expect(normalizeSessionDeepLink("AO-APP://sessions/proj-1/sess-9")).toBe("ao-app://sessions/proj-1/sess-9");
	});

	it("strips a trailing slash", () => {
		expect(normalizeSessionDeepLink("ao-app://sessions/demo/demo-1/")).toBe("ao-app://sessions/demo/demo-1");
	});

	it("strips query and hash", () => {
		expect(normalizeSessionDeepLink("ao-app://sessions/demo/demo-1?src=dashboard")).toBe("ao-app://sessions/demo/demo-1");
		expect(normalizeSessionDeepLink("ao-app://sessions/demo/demo-1#frag")).toBe("ao-app://sessions/demo/demo-1");
	});

	it("keeps the artifact route (without trailing slash or query)", () => {
		expect(normalizeSessionDeepLink("ao-app://sessions/p/s/artifacts/report%20one.md")).toBe(
			"ao-app://sessions/p/s/artifacts/report%20one.md",
		);
	});

	it("returns null for non-links", () => {
		expect(normalizeSessionDeepLink("ao-app://billing")).toBeNull();
		expect(normalizeSessionDeepLink("not a url")).toBeNull();
	});
});

describe("normalizeProjectDeepLink", () => {
	it.each([
		["ao-app://projects/prj_1", "ao-app://projects/prj_1"],
		["AO-APP://projects/prj_1/?host=cloud&org=org_1#x", "ao-app://projects/prj_1"],
	])("hands %s to the shell as %s", (raw, normalized) => {
		expect(normalizeProjectDeepLink(raw)).toBe(normalized);
	});

	it.each(["ao-app://projects", "ao-app://projects/prj_1/settings", "ao-app://sessions/prj_1", "https://projects/prj_1", "not a url"])("leaves %s alone", (raw) => {
		expect(normalizeProjectDeepLink(raw)).toBeNull();
	});
});

describe("parseSlackReturnLink", () => {
	const state = "s".repeat(43);

	it("reads Slack's grant and Slack's refusal", () => {
		expect(parseSlackReturnLink(`ao-app://slack?state=${state}&code=12.34.ab`)).toEqual({ state, code: "12.34.ab" });
		expect(parseSlackReturnLink(`ao-app://slack?state=${state}&error=access_denied`)).toEqual({ state, error: "access_denied" });
	});

	it.each([
		"ao-app://slack",
		"ao-app://slack?code=12.34",
		`ao-app://slack?state=${"s".repeat(43)}`,
		"ao-app://slack?state=short&code=12.34",
		`ao-app://slack?state=${"s".repeat(43)}&state=${"t".repeat(43)}&code=12.34`,
		`ao-app://slack?state=${"s".repeat(43)}&code=1&code=2`,
		`ao-app://slack?state=${"s".repeat(43)}&code=%3Cscript%3E`,
		`ao-app://slack?state=${"s".repeat(43)}&code=12.34&error=access_denied`,
		`https://slack?state=${"s".repeat(43)}&code=12.34`,
	])("refuses %s", (raw) => {
		expect(parseSlackReturnLink(raw)).toBeNull();
	});

	it("claims a broken Slack link, so it never reads as a sign-in", () => {
		expect(isSlackDeepLink("ao-app://slack?code=12.34")).toBe(true);
		expect(isSlackDeepLink("ao-app://callback?code=12.34")).toBe(false);
	});
});

describe("deep-links properties", () => {
	it("normalizes iff the predicate accepts and is idempotent without query, hash, or trailing slash", async () => {
		const segment = fc.stringMatching(/^[a-zA-Z0-9._-]{1,20}$/);
		const urlArb = fc.oneof(
			fc.string(),
			fc.tuple(
				fc.constantFrom("ao-app", "AO-APP", "https"),
				fc.constantFrom("sessions", "projects", "slack", "billing"),
				fc.array(segment, { minLength: 0, maxLength: 4 }),
				fc.constantFrom("", "/", "//", "?a=1", "#top", "/?x=1#y"),
			).map(([scheme, host, parts, tail]) => `${scheme}://${host}${parts.length ? `/${parts.join("/")}` : ""}${tail}`),
		);
		await fc.assert(
			fc.property(urlArb, (raw) => {
				const sessionNorm = normalizeSessionDeepLink(raw);
				expect(sessionNorm !== null).toBe(isSessionDeepLink(raw));
				if (sessionNorm !== null) {
					expect(sessionNorm.startsWith("ao-app://sessions/")).toBe(true);
					expect(sessionNorm).not.toMatch(/[?#]|\/$/);
					expect(normalizeSessionDeepLink(sessionNorm)).toBe(sessionNorm);
				}

				const projectNorm = normalizeProjectDeepLink(raw);
				expect(projectNorm !== null).toBe(isProjectDeepLink(raw));
				if (projectNorm !== null) {
					expect(projectNorm.startsWith("ao-app://projects/")).toBe(true);
					expect(projectNorm).not.toMatch(/[?#]|\/$/);
					expect(normalizeProjectDeepLink(projectNorm)).toBe(projectNorm);
				}
			}),
			{ numRuns: 500 },
		);
	});

	it("parseSlackReturnLink enforces mutual exclusion and character allowlists", async () => {
		const validState = fc.stringMatching(/^[\w-]{20,200}$/, { size: "max" });
		const validCode = fc.stringMatching(/^[\w.-]{1,64}$/, { size: "max" });
		const validError = fc.stringMatching(/^\w{1,64}$/, { size: "max" });
		const invalidState = fc.oneof(
			fc.stringMatching(/^[\w-]{0,19}$/, { size: "max" }),
			fc.stringMatching(/^[\w-]{201,220}$/, { size: "max" }),
			fc.constant("bad state with spaces!"),
		);

		await fc.assert(
			fc.property(validState, validCode, (state, code) => {
				const params = new URLSearchParams({ state, code });
				expect(parseSlackReturnLink(`ao-app://slack?${params.toString()}`)).toEqual({ state, code });
			}),
			{ numRuns: 300 },
		);
		await fc.assert(
			fc.property(validState, validError, (state, error) => {
				const params = new URLSearchParams({ state, error });
				expect(parseSlackReturnLink(`ao-app://slack?${params.toString()}`)).toEqual({ state, error });
			}),
			{ numRuns: 300 },
		);
		await fc.assert(
			fc.property(validState, validCode, validError, (state, code, error) => {
				const both = new URLSearchParams({ state, code, error });
				expect(parseSlackReturnLink(`ao-app://slack?${both.toString()}`)).toBeNull();
			}),
			{ numRuns: 200 },
		);
		await fc.assert(
			fc.property(invalidState, validCode, (state, code) => {
				const params = new URLSearchParams({ state, code });
				expect(parseSlackReturnLink(`ao-app://slack?${params.toString()}`)).toBeNull();
			}),
			{ numRuns: 200 },
		);
	});
});

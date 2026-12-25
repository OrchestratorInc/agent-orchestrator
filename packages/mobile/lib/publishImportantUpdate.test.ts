import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const { raise } = createRequire(import.meta.url)("../scripts/publish-important-update.cjs") as {
	raise(text: string, nowMs: number): { text: string; next: number };
};
const appJson = readFileSync(new URL("../app.json", import.meta.url), "utf8");

describe("publish-important-update", () => {
	it("raises the number in the real app.json and changes nothing else", () => {
		const before = JSON.parse(appJson);
		const publishedAt = before.expo.extra.importantUpdate + 10;
		const { text, next } = raise(appJson, publishedAt * 1000 + 999);
		expect(next).toBe(publishedAt);
		expect(JSON.parse(text)).toEqual({
			expo: { ...before.expo, extra: { ...before.expo.extra, importantUpdate: next } },
		});
		expect(text.split("\n").filter((line, i) => line !== appJson.split("\n")[i])).toHaveLength(1);
	});

	it("always goes up, even on a clock that is behind", () => {
		expect(raise('{"importantUpdate": 500}', 1_000).next).toBe(501);
	});

	it("refuses an app.json without the number", () => {
		expect(() => raise("{}", 1_000)).toThrow(/importantUpdate/);
	});
});

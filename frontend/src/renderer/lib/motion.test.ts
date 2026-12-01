import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EASE_DRAWER, EASE_IN_OUT, EASE_OUT, MOTION_MS, cssEase } from "./motion";

const tokens = readFileSync(new URL("../../styles/tokens.css", import.meta.url), "utf8");
const styles = readFileSync(new URL("../styles.css", import.meta.url), "utf8");

function cssValue(source: string, name: string): string {
	const match = source.match(new RegExp(`${name}:\\s*([^;]+);`));
	if (!match) throw new Error(`${name} not found`);
	return match[1].trim();
}

describe("motion tokens", () => {
	it("mirrors the CSS duration scale", () => {
		for (const [step, ms] of Object.entries(MOTION_MS)) {
			expect(cssValue(tokens, `--duration-${step}`)).toBe(`${ms}ms`);
		}
	});

	it("mirrors the CSS easing curves", () => {
		expect(cssValue(styles, "--ease-out")).toBe(cssEase(EASE_OUT));
		expect(cssValue(styles, "--ease-in-out")).toBe(cssEase(EASE_IN_OUT));
		expect(cssValue(styles, "--ease-drawer")).toBe(cssEase(EASE_DRAWER));
	});

	it("exposes every duration step to Tailwind's duration-* utilities", () => {
		for (const step of Object.keys(MOTION_MS)) {
			expect(cssValue(styles, `--transition-duration-${step}`)).toBe(`var(--duration-${step})`);
		}
	});
});

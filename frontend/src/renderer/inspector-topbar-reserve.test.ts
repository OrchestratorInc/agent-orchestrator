// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The panel's trailing controls (sidebar toggle, notifications) are positioned
 * over the right end of the top bar. The modular sidebar's tab strip fills that
 * bar, so it must stop short of them on every frame. The reserve once existed
 * only for the floating macOS frame, and on any other frame the last tabs and
 * `+` ran under the controls. jsdom applies no stylesheet, so this pins the
 * rule at the source.
 */
const css = readFileSync(resolve(process.cwd(), "src/renderer/styles.css"), "utf8");

function rulesFor(selector: string): string[] {
	const bodies: string[] = [];
	for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const selectors = match[1].split(",").map((part) => part.trim());
		if (selectors.includes(selector)) bodies.push(match[2]);
	}
	return bodies;
}

describe("modular sidebar tab strip reserve", () => {
	it("stops short of the trailing controls on every frame, not only the floating one", () => {
		const bodies = rulesFor(".has-topbar-controls .session-inspector__topbar--modular");
		expect(bodies.length).toBeGreaterThan(0);
		expect(bodies.some((body) => /padding-right:\s*calc\(var\(--topbar-trailing-width/.test(body))).toBe(true);
	});
});

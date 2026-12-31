import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { RUTO_BATON, RUTO_BATON_ON_DARK, RUTO_BODY, RUTO_OUTLINE } from "./rutoArt";

const brand = (name: string) => readFileSync(new URL(`../../../assets/brand/${name}`, import.meta.url), "utf8").trim();

it("draws Ruto exactly as the brand source does", () => {
	// The brand script writes each colour mark as <svg>, then the baton and
	// body groups. The mobile copy must match them byte for byte, so a redrawn
	// mark reaches the update screen too.
	const light = brand("ruto.svg");
	const open = light.slice(0, light.indexOf(">") + 1);
	expect(open).toMatch(/^<svg [^>]*viewBox="(?:[\d.]+ ){3}[\d.]+">$/);
	expect(light).toBe(`${open}${RUTO_BATON}${RUTO_BODY}</svg>`);
	expect(brand("ruto-on-dark.svg")).toBe(`${open}${RUTO_BATON_ON_DARK}${RUTO_BODY}</svg>`);
});

it("exposes Ruto's outline for clipping", () => {
	expect(RUTO_OUTLINE).toMatch(/^M295 352a/);
	expect(RUTO_BODY).toContain(`d="${RUTO_OUTLINE}"`);
});

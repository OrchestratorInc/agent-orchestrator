import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RutoIllustration } from "./RutoIllustration";
import { RUTO_SCENES, type RutoScene } from "./ruto-scenes";

const scenes = Object.keys(RUTO_SCENES) as RutoScene[];

// Each drawing defines its own filter, hatch pattern and shapes by id. Two
// drawings on one screen (a page and the sidebar) must not share an id, or the
// second resolves url(#…) to the first one's defs.
describe("RutoIllustration", () => {
	it.each(scenes)("keeps the %s scene's ids to its own drawing", (scene) => {
		const { container } = render(
			<>
				<RutoIllustration scene={scene} />
				<RutoIllustration scene={scene} size="panel" />
			</>,
		);
		const drawings = [...container.querySelectorAll("svg.ruto-illustration")];
		expect(drawings).toHaveLength(2);
		const ids = drawings.map((svg) => new Set([...svg.querySelectorAll("[id]")].map((node) => node.id)));
		for (const id of ids[0]!) expect(ids[1]!.has(id)).toBe(false);
		drawings.forEach((svg, index) => {
			expect(svg.innerHTML).not.toContain("__ID__");
			const refs = [...svg.innerHTML.matchAll(/(?:url\(#|href="#)([^)"]+)/g)].map((match) => match[1]!);
			expect(refs.length).toBeGreaterThan(0);
			for (const ref of refs) expect(ids[index]!.has(ref)).toBe(true);
		});
	});

	it("is decorative and sized for where it sits", () => {
		const { container } = render(
			<>
				<RutoIllustration scene="board" />
				<RutoIllustration scene="board" size="panel" />
			</>,
		);
		const [page, panel] = [...container.querySelectorAll("svg")];
		expect(page).toHaveAttribute("aria-hidden", "true");
		expect(Number(panel!.getAttribute("width"))).toBeLessThan(Number(page!.getAttribute("width")));
	});
});

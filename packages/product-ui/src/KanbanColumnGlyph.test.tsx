import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { KanbanColumnGlyph, kanbanColumnGlyphLabel } from "./KanbanColumnGlyph";
import { getKanbanColumnView } from "./session-presentation";

const LANES = ["building", "validating", "needs_attention", "ready", "finished", "archive"] as const;

function glyphOf(node: HTMLElement): HTMLElement {
	return node.querySelector<HTMLElement>("[data-kanban-glyph]")!;
}

describe("KanbanColumnGlyph", () => {
	// One status language for the board and the sidebar: every lane its own
	// shape, so colour is never the only signal, in the lane's colour.
	it("draws a distinct glyph for every lane, in the lane's colour, named by the lane", () => {
		const shapes = new Set<string>();
		for (const lane of LANES) {
			const { container, unmount } = render(<KanbanColumnGlyph column={lane} />);
			const glyph = glyphOf(container);
			expect(glyph).toHaveAttribute("data-kanban-glyph", lane);
			expect(glyph).toHaveClass(getKanbanColumnView(lane).titleClassName);
			expect(glyph).toHaveAccessibleName(getKanbanColumnView(lane).label);
			expect(glyph).toHaveAttribute("title", getKanbanColumnView(lane).label);
			shapes.add(glyph.querySelector("svg")!.getAttribute("class")!.match(/icon-[a-z-]+/)![0]);
			unmount();
		}
		expect(shapes.size).toBe(LANES.length);
	});

	// Finished holds merged PRs, PRs closed without merge and tasks done with
	// no PR. Only a merged PR draws the merge; the lane itself is the check.
	it("draws a Finished session's glyph from how its work ended", () => {
		const shapeOf = (prs?: { state?: string }[]) => {
			const { container, unmount } = render(<KanbanColumnGlyph column="finished" prs={prs} />);
			const glyph = glyphOf(container);
			expect(glyph).toHaveAttribute("data-kanban-glyph", "finished");
			expect(glyph).toHaveAccessibleName("Finished");
			const shape = glyph.querySelector("svg")!.getAttribute("class")!.match(/icon-[a-z-]+/)![0];
			unmount();
			return shape;
		};
		expect(shapeOf([{ state: "merged" }, { state: "closed" }])).toBe("icon-git-merge");
		expect(shapeOf([{ state: "closed" }])).toBe("icon-git-pull-request-closed");
		expect(shapeOf([])).toBe("icon-circle-check");
		expect(shapeOf(undefined)).toBe("icon-circle-check");
		// A session's PRs change nothing outside Finished.
		const { container } = render(<KanbanColumnGlyph column="ready" prs={[{ state: "merged" }]} />);
		expect(glyphOf(container).querySelector("svg")!.getAttribute("class")).toContain("icon-git-pull-request");
	});

	it("spins only Working's glyph", () => {
		for (const lane of LANES) {
			const { container, unmount } = render(<KanbanColumnGlyph column={lane} />);
			// The span spins, not the SVG, so the spin runs on the compositor.
			expect(glyphOf(container).querySelector("span.animate-spin") !== null).toBe(lane === "building");
			expect(glyphOf(container).querySelector("svg")!.classList.contains("animate-spin")).toBe(false);
			unmount();
		}
	});

	// A lane this build does not know, from a newer or older daemon, gets a
	// quiet dot and no name it cannot give.
	it("gives an unknown lane a quiet, unlabelled dot", () => {
		const { container } = render(<KanbanColumnGlyph column="in_review_v0" />);
		const glyph = glyphOf(container);
		expect(glyph).toHaveAttribute("data-kanban-glyph", "unknown");
		expect(glyph).toHaveClass("text-muted-foreground");
		expect(glyph).toHaveAttribute("aria-hidden", "true");
		expect(glyph).not.toHaveAttribute("title");
		expect(glyph.querySelector("svg")!.getAttribute("class")).toContain("icon-circle-dot");
	});

	it("adds the daemon's next step to the name and tooltip", () => {
		const { container } = render(<KanbanColumnGlyph column="validating" nextStep="Follow-up due 11:16 (reminded 1 of 3)" />);
		expect(glyphOf(container)).toHaveAccessibleName("Validating · Follow-up due 11:16 (reminded 1 of 3)");
		expect(kanbanColumnGlyphLabel("ready", "  ")).toBe("Ready to merge");
	});

	it("leaves a glyph beside its lane's visible name unlabelled", () => {
		const { container } = render(<KanbanColumnGlyph column="ready" decorative />);
		const glyph = glyphOf(container);
		expect(glyph).toHaveAttribute("aria-hidden", "true");
		expect(glyph).not.toHaveAttribute("title");
	});
});

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LatticeLoader } from "./LatticeLoader";

// The lattice is decoration beside a label that says what the agent is doing, so
// the things worth pinning are that assistive tech skips it and that the trail
// runs round the edge in order rather than flashing the grid at random.
describe("LatticeLoader", () => {
	it("is hidden from assistive tech", () => {
		render(<LatticeLoader />);
		expect(screen.getByTestId("lattice-loader")).toHaveAttribute("aria-hidden", "true");
	});

	it("runs its trail clockwise round the outer twelve dots, leaving the inner four at rest", () => {
		render(<LatticeLoader />);
		const dots = [...screen.getByTestId("lattice-loader").children] as HTMLElement[];
		expect(dots).toHaveLength(16);

		// Row-major cells, read in the order the trail reaches them.
		const steps = dots.map((dot) => dot.dataset.trailStep);
		expect(steps).toEqual([
			"0", "1", "2", "3",
			"11", undefined, undefined, "4",
			"10", undefined, undefined, "5",
			"9", "8", "7", "6",
		]);

		// Each step's twelfth-of-a-lap offset is in its own keyframes, not a delay.
		for (const dot of dots) expect(dot.style.animationDelay).toBe("");
	});
});

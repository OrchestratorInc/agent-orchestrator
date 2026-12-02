import { describe, expect, it } from "vitest";
import { bottomAnchorOffset, bottomAnchorProbe, scrollTopForBottomAnchor } from "./chat-resize-anchor";

describe("chat resize bottom anchor", () => {
	it("probes the last pixel of the view, or its top when it has no height", () => {
		expect(bottomAnchorProbe(1000, 800)).toBe(1799);
		expect(bottomAnchorProbe(1000, 0)).toBe(1000);
	});

	it("keeps the anchored row's bottom edge at the same distance from the view's bottom", () => {
		// The row ends 200px below the view's bottom before the reflow.
		const offset = bottomAnchorOffset(2000, 1000, 800);
		expect(offset).toBe(200);
		// Narrower, the text wraps taller and the row now ends at 2600.
		const top = scrollTopForBottomAnchor(2600, offset, 800);
		expect(top).toBe(1600);
		expect(2600 - (top + 800)).toBe(offset);
		// A taller viewport (the composer shrank) keeps that bottom edge put too.
		const taller = scrollTopForBottomAnchor(2000, offset, 900);
		expect(2000 - (taller + 900)).toBe(offset);
	});

	it("restores the same position when nothing reflowed", () => {
		const offset = bottomAnchorOffset(2000, 1000, 800);
		expect(scrollTopForBottomAnchor(2000, offset, 800)).toBe(1000);
	});
});

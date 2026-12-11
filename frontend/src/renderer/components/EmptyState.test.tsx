import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EmptyState } from "./EmptyState";

describe("EmptyState", () => {
	it("stacks the drawing, a heading, one line and the buttons", () => {
		const { container } = render(
			<EmptyState
				actions={<button type="button">New automation</button>}
				description="Run an agent on a schedule."
				scene="automations"
				title="No automations yet"
			/>,
		);
		const drawing = container.querySelector('svg[data-ruto-scene="automations"]');
		const heading = screen.getByRole("heading", { name: "No automations yet" });
		const line = screen.getByText("Run an agent on a schedule.");
		const button = screen.getByRole("button", { name: "New automation" });
		expect(drawing).not.toBeNull();
		// Reading order is drawing, heading, line, buttons.
		for (const [before, after] of [[drawing!, heading], [heading, line], [line, button]] as const) {
			expect(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		}
	});

	it("leaves the drawing out when no scene is given", () => {
		const { container } = render(<EmptyState title="Set up an agent" />);
		expect(container.querySelector("svg[data-ruto-scene]")).toBeNull();
		expect(screen.getByRole("heading", { name: "Set up an agent" })).toBeInTheDocument();
	});
});

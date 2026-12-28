import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SessionOwnerCrumb } from "./SessionOwnerCrumb";

describe("SessionOwnerCrumb", () => {
	it("names the outside bot that owns the session", () => {
		render(<SessionOwnerCrumb ownerName="Grok Bot" />);
		expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Grok Bot");
	});

	it("shows nothing for a session no outside bot owns", () => {
		const { container } = render(<SessionOwnerCrumb />);
		expect(container).toBeEmptyDOMElement();
	});
});

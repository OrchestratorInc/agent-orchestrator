import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkingSweep } from "./WorkingSweep";

function renderInHost(text: string) {
	render(
		<span className="chat-working-sweep-host" data-testid="host">
			<span data-testid="label">{text}</span>
			<WorkingSweep text={text} />
		</span>,
	);
	return screen.getByTestId("host").querySelector<HTMLElement>(".chat-working-sweep")!;
}

afterEach(() => vi.restoreAllMocks());

describe("WorkingSweep", () => {
	it("draws the words from CSS only, hidden from assistive tech and the DOM text", () => {
		const sweep = renderInHost("Reading README.md");
		expect(sweep).toHaveAttribute("aria-hidden", "true");
		expect(sweep.querySelector("[data-text]")).toHaveAttribute("data-text", "Reading README.md");
		expect(screen.getByTestId("host")).toHaveTextContent(/^Reading README\.md$/);
	});

	it("sizes the band from the label's width and truncates the copy at the host's, both unrounded", () => {
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const width = this.dataset.testid === "label" ? 286.6 : this.dataset.testid === "host" ? 240.4 : 0;
			return { width, height: 20, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 20, toJSON: () => ({}) } as DOMRect;
		});
		const sweep = renderInHost("Running pnpm test --filter frontend");
		expect(sweep.style.getPropertyValue("--sweep-label-w")).toBe("286.6px");
		expect(sweep.style.getPropertyValue("--sweep-host-w")).toBe("240.4px");
	});
});

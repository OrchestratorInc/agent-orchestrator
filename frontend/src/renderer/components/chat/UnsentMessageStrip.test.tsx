import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { UnsentMessageStrip } from "./UnsentMessageStrip";

function strip(text: string, emptyText?: string) {
	render(<UnsentMessageStrip attachmentCount={0} emptyText={emptyText} onDiscard={vi.fn()} onRetry={vi.fn()} retryDisabled={false} sending={false} text={text} />);
}

describe("UnsentMessageStrip", () => {
	it("says what a message with nothing typed holds when opened, offering nothing to copy", async () => {
		strip("", "2 annotations");
		await userEvent.click(screen.getByRole("button", { name: "Show the full message" }));
		expect(screen.getAllByText("2 annotations")).not.toHaveLength(0);
		expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
	});

	it("shows and copies a typed message when opened", async () => {
		strip("Fix the header");
		await userEvent.click(screen.getByRole("button", { name: "Show the full message" }));
		expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
	});
});

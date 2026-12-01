import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorIdNote } from "./ErrorIdNote";
import { TooltipProvider } from "./ui/tooltip";

const { clipboardMock } = vi.hoisted(() => ({ clipboardMock: vi.fn() }));

vi.mock("../lib/bridge", () => ({ aoBridge: { clipboard: { writeText: clipboardMock } } }));

function show(errorId?: string | null, copyable?: boolean) {
	return render(<TooltipProvider><ErrorIdNote errorId={errorId} copyable={copyable} /></TooltipProvider>);
}

describe("ErrorIdNote", () => {
	beforeEach(() => {
		clipboardMock.mockReset().mockResolvedValue(undefined);
	});

	it("shows the ID grouped, with its label", () => {
		show("1418000121");
		expect(screen.getByTestId("error-id")).toHaveTextContent("Error ID");
		expect(screen.getByText("1-418-0001-21")).toHaveClass("select-text", "font-mono");
	});

	it("accepts an ID that is already grouped", () => {
		show("1-418-0001-21");
		expect(screen.getByText("1-418-0001-21")).toBeInTheDocument();
	});

	it.each([undefined, null, "", "WORKSPACE_CREATE_FAILED", "141800012", "0418000121"])("renders nothing for %j", (value) => {
		const { container } = show(value);
		expect(container).toBeEmptyDOMElement();
	});

	it("copies the grouped ID and says so", async () => {
		show("1418000121");
		await userEvent.click(screen.getByRole("button", { name: "Copy error ID" }));
		expect(clipboardMock).toHaveBeenCalledWith("1-418-0001-21");
		expect(await screen.findByRole("button", { name: "Error ID copied" })).toBeInTheDocument();
	});

	it("claims nothing when the copy fails", async () => {
		clipboardMock.mockRejectedValue(new Error("denied"));
		show("1418000121");
		await userEvent.click(screen.getByRole("button", { name: "Copy error ID" }));
		expect(screen.getByRole("button", { name: "Copy error ID" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Error ID copied" })).not.toBeInTheDocument();
	});

	it("has no copy button where the surface is itself a click target", () => {
		show("1418000121", false);
		expect(screen.getByText("1-418-0001-21")).toBeInTheDocument();
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});
});

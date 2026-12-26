import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as platform from "../lib/platform";
import { TableFileView } from "./TableFileView";

const column = (index: number) => Array.from(screen.getByRole("table").querySelectorAll("tbody tr")).map((row) => row.children[index]?.textContent);

describe("TableFileView", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		window.getSelection()?.removeAllRanges();
	});

	it("sorts a numeric column by value across negatives, thousands separators, decimals and empty cells", async () => {
		render(<TableFileView content={"name,delta\na,1.10\nb,-5\nc,\nd,\"1,000\"\ne,1.5\nf,999\ng,5\n"} path="deltas.csv" />);
		const sortButton = screen.getByRole("button", { name: "delta" });

		await userEvent.click(sortButton);
		expect(column(1)).toEqual(["-5", "1.10", "1.5", "5", "999", "1,000", ""]);
		await userEvent.click(sortButton);
		expect(column(1)).toEqual(["1,000", "999", "5", "1.5", "1.10", "-5", ""]);
	});

	it("does not read a comma decimal as a thousands-separated number", async () => {
		render(<TableFileView content={"name,ratio\na,\"1,5\"\nb,2\nc,\"1,25\"\n"} path="ratios.csv" />);
		expect(screen.getByRole("columnheader", { name: "ratio" })).not.toHaveClass("text-right");
		await userEvent.click(screen.getByRole("button", { name: "ratio" }));
		// Sorted as text, so `1,5` is not treated as 15 and placed after `2`.
		expect(column(1).indexOf("1,5")).toBeLessThan(column(1).indexOf("2"));
	});

	it("sorts a text column with natural ordering", async () => {
		render(<TableFileView content={"file\nitem10\nItem2\nitem1\n"} path="files.csv" />);
		await userEvent.click(screen.getByRole("button", { name: "file" }));
		expect(column(0)).toEqual(["item1", "Item2", "item10"]);
	});

	it("keeps empty cells last in a text column in both directions", async () => {
		render(<TableFileView content={"owner,id\nbeta,1\n,2\nalpha,3\n"} path="owners.csv" />);
		const sortButton = screen.getByRole("button", { name: "owner" });
		await userEvent.click(sortButton);
		expect(column(0)).toEqual(["alpha", "beta", ""]);
		await userEvent.click(sortButton);
		expect(column(0)).toEqual(["beta", "alpha", ""]);
	});

	it("selects only the active table on Ctrl+A (non-macOS) and Cmd+A (macOS)", async () => {
		const isMac = vi.spyOn(platform, "isMacPlatform").mockReturnValue(false);
		render(
			<div>
				<p>chat message</p>
				<TableFileView content={"name,count\nalpha,1\nbeta,2\n"} path="report.csv" />
			</div>,
		);
		const table = screen.getByRole("table");
		const cell = screen.getByRole("cell", { name: "alpha" });

		fireEvent.mouseDown(cell);
		const ctrlA = new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true });
		document.activeElement!.dispatchEvent(ctrlA);
		expect(ctrlA.defaultPrevented).toBe(true);
		const selection = window.getSelection()!;
		expect(selection.rangeCount).toBe(1);
		expect(selection.getRangeAt(0).commonAncestorContainer).toBe(table);
		expect(selection.toString()).not.toContain("chat message");

		selection.removeAllRanges();
		isMac.mockReturnValue(true);
		const cmdA = new KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true });
		document.activeElement!.dispatchEvent(cmdA);
		expect(cmdA.defaultPrevented).toBe(true);
		expect(selection.getRangeAt(0).commonAncestorContainer).toBe(table);
	});

	it("preserves normal Select All in an outside text input", () => {
		vi.spyOn(platform, "isMacPlatform").mockReturnValue(false);
		render(
			<div>
				<input aria-label="Chat input" defaultValue="hello" />
				<TableFileView content={"name,count\nalpha,1\n"} path="report.csv" />
			</div>,
		);
		const table = screen.getByRole("table");
		const input = screen.getByRole("textbox", { name: "Chat input" });
		input.focus();
		window.getSelection()?.removeAllRanges();
		const event = new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true });
		input.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0).commonAncestorContainer : null).not.toBe(table);
	});
});

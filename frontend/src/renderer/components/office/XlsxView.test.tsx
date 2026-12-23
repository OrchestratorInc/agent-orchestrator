import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readXlsxInWorker } from "../../lib/read-xlsx";
import type { XlsxSheet } from "../../lib/xlsx-model";
import { columnName, fittedNumber, XlsxView } from "./XlsxView";

vi.mock("../../lib/read-xlsx", () => ({ readXlsxInWorker: vi.fn() }));

const sheet = (name: string, cells: XlsxSheet["cells"], rest: Partial<XlsxSheet> = {}): XlsxSheet => ({
	cells, columnCount: 4, columnWidths: {}, defaultColumnWidth: 64, defaultRowHeight: 20, merges: [], name, rowCount: 4, rowHeights: {}, truncated: false, ...rest,
});
const bytes = new Uint8Array();

describe("XlsxView", () => {
	beforeEach(() => {
		vi.mocked(readXlsxInWorker).mockReset();
		// jsdom lays nothing out; the grid draws what fits its viewport.
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
		vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
	});
	afterEach(() => { vi.restoreAllMocks(); });

	it("draws a sheet and switches to another", async () => {
		vi.mocked(readXlsxInWorker).mockResolvedValue({
			sheets: [sheet("Sales", [{ row: 0, column: 0, text: "Revenue", style: 0 }]), sheet("Notes", [{ row: 0, column: 0, text: "Remember" }])],
			styles: [{ bold: true, background: "#1f4e79" }],
		});
		const onShown = vi.fn();
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={onShown} path="book.xlsx" />);
		const cell = (await screen.findByText("Revenue")).parentElement!;
		expect(cell).toHaveStyle({ backgroundColor: "#1f4e79", fontWeight: "600" });
		expect(onShown).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole("tab", { name: "Notes" }));
		expect(screen.getByText("Remember")).toBeInTheDocument();
		expect(screen.queryByText("Revenue")).not.toBeInTheDocument();
	});

	it("switches between two sheets that share a name", async () => {
		vi.mocked(readXlsxInWorker).mockResolvedValue({ sheets: [sheet("S", [{ row: 0, column: 0, text: "first" }]), sheet("S", [{ row: 0, column: 0, text: "second" }])], styles: [] });
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		expect(await screen.findByText("first")).toBeInTheDocument();
		fireEvent.click(screen.getAllByRole("tab", { name: "S" })[1]);
		expect(screen.getByText("second")).toBeInTheDocument();
		expect(screen.getAllByRole("tab", { name: "S" }).map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
	});

	it("draws cells beside many merges", async () => {
		const merges = Array.from({ length: 10_000 }, (_, index) => ({ top: 0, left: 0, bottom: 0, right: index + 1 }));
		vi.mocked(readXlsxInWorker).mockResolvedValue({ sheets: [sheet("S", [{ row: 0, column: 0, text: "Title" }, { row: 2, column: 0, text: "below" }], { merges })], styles: [] });
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		expect(await screen.findByText("below")).toBeInTheDocument();
	});

	it("draws a merged cell once, across its columns", async () => {
		vi.mocked(readXlsxInWorker).mockResolvedValue({ sheets: [sheet("S", [{ row: 0, column: 0, text: "Title" }], { merges: [{ top: 0, left: 0, bottom: 1, right: 2 }] })], styles: [] });
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		expect((await screen.findByText("Title")).parentElement).toHaveStyle({ width: "192px", height: "40px" });
	});

	it("runs long text over empty cells, up to the next cell with content", async () => {
		const text = "a long sentence in one cell";
		vi.mocked(readXlsxInWorker).mockResolvedValue({ sheets: [sheet("S", [{ row: 0, column: 0, text }, { row: 0, column: 2, text: "next" }, { row: 1, column: 0, text: `${text}!`, style: 0 }])], styles: [{ wrap: true }] });
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		expect((await screen.findByText(text)).parentElement).toHaveStyle({ width: "128px" });
		expect(screen.getByText(`${text}!`).parentElement).toHaveStyle({ width: "64px" });
	});

	it("keeps a cell's fill in its own cell when its text runs on", async () => {
		const text = "a long sentence in one cell";
		vi.mocked(readXlsxInWorker).mockResolvedValue({ sheets: [sheet("S", [{ row: 0, column: 0, text, style: 0 }])], styles: [{ background: "#ffeb9c" }] });
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		const cell = (await screen.findByText(text)).parentElement!;
		expect(cell.style.backgroundColor).toBe("white");
		expect(cell.style.backgroundImage).toContain("rgb(255, 235, 156)");
		expect(cell.style.backgroundSize).toBe("64px 100%");
	});

	it("never draws a number cut: it rounds a plain one, marks any other, and gives the whole value on hover", async () => {
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
		vi.mocked(readXlsxInWorker).mockResolvedValue({
			sheets: [sheet("S", [
				{ row: 0, column: 0, text: "$1,234,567.89", style: 0 }, { row: 1, column: 0, text: "12345678901", style: 1 },
				{ row: 2, column: 0, text: "2026-12", style: 0 }, { row: 3, column: 0, text: "12345678901" },
			])],
			styles: [{ align: "right", number: "formatted" }, { number: "general" }],
		});
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		// jsdom has no canvas, so each character counts as 7 px of the 54 a column has.
		expect(await screen.findByTitle("$1,234,567.89")).toHaveTextContent(/^#######$/);
		expect(screen.getByTitle("12345678901")).toHaveTextContent(/^1.2E\+10$/);
		expect(screen.getByText("2026-12").parentElement).not.toHaveAttribute("title");
		// Text still runs over the empty cells after it.
		expect(screen.getByText("12345678901").parentElement).toHaveStyle({ width: "128px" });
	});

	it("draws text that runs in from a column scrolled out of view", async () => {
		const text = "x".repeat(150);
		vi.mocked(readXlsxInWorker).mockResolvedValue({ sheets: [sheet("S", [{ row: 0, column: 20, text }, { row: 1, column: 0, text: "far left" }], { columnCount: 60 })], styles: [] });
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		const grid = await screen.findByRole("document");
		grid.scrollLeft = 2_000;
		fireEvent.scroll(grid);
		expect(await screen.findByText(text)).toBeInTheDocument();
		expect(screen.getByText(text).parentElement).toHaveStyle({ left: `${48 + 20 * 64}px` });
		expect(screen.queryByText("far left")).not.toBeInTheDocument();
		// Let the grid's 150 ms end-of-scroll timer run while the test page still exists.
		await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
	});

	it.each([
		["runs on", [], true],
		["stops at a merge scrolled out of view", [{ top: 0, left: 10, bottom: 2, right: 12 }], false],
	] as const)("text from a column out of view %s", async (_, merges, shown) => {
		const text = "y".repeat(150);
		vi.mocked(readXlsxInWorker).mockResolvedValue({ sheets: [sheet("S", [{ row: 1, column: 5, text }], { columnCount: 60, merges: [...merges] })], styles: [] });
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		const grid = await screen.findByRole("document");
		grid.scrollLeft = 1_400;
		fireEvent.scroll(grid);
		await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
		expect(screen.queryByText(text) !== null).toBe(shown);
	});

	it("says when a sheet is cut, and when it is empty", async () => {
		vi.mocked(readXlsxInWorker).mockResolvedValue({ sheets: [sheet("Big", [{ row: 0, column: 0, text: "a" }], { truncated: true }), sheet("Empty", [], { rowCount: 0, columnCount: 0 })], styles: [] });
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		expect(await screen.findByText("Showing the first 1 cells of this sheet.")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("tab", { name: "Empty" }));
		expect(screen.queryByText("Showing the first 1 cells of this sheet.")).not.toBeInTheDocument();
		expect(screen.getByText("This file has no rows.")).toBeInTheDocument();
	});

	it("says a sheet left no room was not read, not that it is empty", async () => {
		vi.mocked(readXlsxInWorker).mockResolvedValue({ sheets: [sheet("Late", [], { truncated: true })], styles: [] });
		render(<XlsxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="book.xlsx" />);
		expect(await screen.findByText("This workbook is too large to show this sheet too. Open it in Excel to see it.")).toBeInTheDocument();
		expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();
		expect(screen.queryByText("This file has no rows.")).not.toBeInTheDocument();
	});

	it("reports a workbook that cannot be read", async () => {
		vi.mocked(readXlsxInWorker).mockRejectedValue(new Error("bad"));
		const onError = vi.fn();
		render(<XlsxView bytes={bytes} onError={onError} onShown={vi.fn()} path="book.xlsx" />);
		await vi.waitFor(() => expect(onError).toHaveBeenCalled());
	});
});

it.each([[0, "A"], [25, "Z"], [26, "AA"], [701, "ZZ"], [702, "AAA"], [16_383, "XFD"]])("names column %i %s", (index, name) => {
	expect(columnName(index)).toBe(name);
});

it.each([
	["0.333333333", true, 6, "0.3333"],
	["-12.5", true, 4, "-13"],
	["0.000012345", true, 7, "1.2E-05"],
	["12345678901", true, 4, "####"],
	["1/2/2026", false, 5, "#####"],
	["42", true, 2, "42"],
	["7", false, 0, "#"],
])("fits %s (general: %s) in %i characters as %s", (text, general, room, shown) => {
	expect(fittedNumber(text, general, (value) => value.length <= room)).toBe(shown);
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import { fillCells, pasteRange, readTsv, writeTsv } from "./sheet-fill";
import { applySheetChange, cellKey, keepsPlaces, readSheetTabs, type SheetCell, type SheetChange } from "./sheet-file";
import { followMove, shiftFormula } from "./sheet-formulas";

const file = `<!doctype html>
<html><head><title>İstanbul</title></head>
<body>
  <h1>Costs</h1>
  <table data-sheet="Budget" class="wide">
    <tr><th>Item</th><th>Cost</th></tr>
    <tr><td>Rent &amp; bills</td><td data-format="$#,##0">1200</td></tr>
    <tr><td data-text>00123</td><td data-formula="=SUM(B2:B2)" class="sum">$1,200</td></tr>
  </table>
  <!-- <table data-sheet="Old"> -->
  <table data-sheet="Notes"><tr><td>Hi</td></tr></table>
</body></html>`;

const cellAt = (source: string, tab: number, row: number, column: number) => readSheetTabs(source)?.[tab]?.cells.get(cellKey(row, column));
const edit = (row: number, column: number, before: SheetCell | undefined, after: SheetCell | undefined): SheetChange =>
	({ cells: [{ tab: "Budget", edits: [{ row, column, before, after }] }], results: [] });

describe("sheet files", () => {
	it("reads each worksheet's cells by their place", () => {
		const tabs = readSheetTabs(file);
		expect(tabs?.map((tab) => [tab.name, tab.rowCount, tab.columnCount])).toEqual([["Budget", 3, 2], ["Notes", 1, 1]]);
		expect(cellAt(file, 0, 0, 0)).toEqual({ input: "Item", look: { bold: true } });
		expect(cellAt(file, 0, 1, 0)).toEqual({ input: "Rent & bills" });
		expect(cellAt(file, 0, 2, 0)).toEqual({ input: "'00123" });
		expect(cellAt(file, 0, 2, 1)).toEqual({ input: "=SUM(B2:B2)" });
		expect(tabs?.[0]?.results.get(cellKey(2, 1))).toBe("$1,200");
	});

	it("refuses tables whose cells it cannot place", () => {
		for (const cells of ['<td colspan="2">a</td>', "<td>a", "<td><table><tr><td>a</td></tr></table></td>"]) {
			expect(readSheetTabs(`<table data-sheet="A"><tr>${cells}</tr></table>`)).toBeNull();
		}
	});

	it("writes a cell and the results that follow, and keeps every other character", () => {
		const saved = applySheetChange(file, {
			...edit(1, 1, { input: "1200", format: "$#,##0" }, { input: "1300", format: "$#,##0" }),
			results: [{ tab: "Budget", cells: [{ row: 2, column: 1, text: "$1,300" }] }],
		});
		expect(saved).toBe(file.replace(">1200<", ">1300<").replace(">$1,200<", ">$1,300<"));
	});

	it("keeps a result's own spaces when its cell is changed with it", () => {
		const before: SheetCell = { input: "=SUM(B2:B2)" };
		const saved = applySheetChange(file, { ...edit(2, 1, before, { ...before, look: { bold: true } }), results: [{ tab: "Budget", cells: [{ row: 2, column: 1, text: "  x  " }] }] })!;
		expect(readSheetTabs(saved)?.[0]?.results.get(cellKey(2, 1))).toBe("  x  ");
	});

	it("refuses a cell that is no longer as the person saw it", () => {
		expect(applySheetChange(file, edit(1, 1, { input: "900", format: "$#,##0" }, { input: "1300" }))).toBeNull();
		expect(applySheetChange(file, edit(9, 9, { input: "x" }, { input: "y" }))).toBeNull();
	});

	it("knows when a newer file moved the cell being edited, also an empty one", () => {
		const sheet = (...rows: string[][]) => `<table data-sheet="Budget">${rows.map((row) => `<tr>${row.map((text) => `<td>${text}</td>`).join("")}</tr>`).join("")}</table>`;
		const [head, rent, gap, food] = [["Item", "Cost", ""], ["Rent", "1200", ""], ["", "", ""], ["Food", "450", ""]];
		const before = sheet(head, rent, gap, food);
		const keeps = (now: string, row: number, column: number) => keepsPlaces(before, now, edit(row, column, undefined, { input: "x" }).cells);
		expect(keeps(sheet(head, rent, gap, ["Groceries", "450", ""]), 1, 2)).toBe(true);
		expect(keeps(sheet(head, rent, gap, food, ["Bus", "90", ""]), 1, 2)).toBe(true);
		expect(keeps(sheet(head, ["New", "1", ""], rent, gap, food), 1, 2)).toBe(false);
		expect(keeps(sheet(head, ["New", "1", ""], rent, gap, food), 2, 2)).toBe(false);
		expect(keeps(sheet(head, ["New", "1", ""], gap, food), 2, 2)).toBe(false);
		expect(keeps(sheet(...[head, rent, gap, food].map(([item, ...rest]) => [item!, "", ...rest])), 1, 2)).toBe(false);
		expect(keeps(before.replace("Budget", "Plan"), 1, 2)).toBe(false);
		const twins = (now: string) => keepsPlaces(sheet(head, rent, rent, food), now, edit(2, 2, undefined, { input: "x" }).cells);
		expect(twins(sheet(head, rent, rent, rent, food))).toBe(false);
		expect(twins(sheet(head, rent, rent, food, rent))).toBe(true);
	});

	it("reads back whatever was typed, also past the last row", () => {
		for (const input of ["a <b> & \"c\"", " two  spaces ", "line\nbreak", "'=not a formula", "=IF(A1<2,\"a & b\",'My sheet'!B2)", "5%"]) {
			const after: SheetCell = { input, look: { bold: true, fill: "#ffeeaa" } };
			const saved = applySheetChange(file, edit(5, 3, undefined, after))!;
			expect(cellAt(saved, 0, 5, 3)).toEqual(after);
			expect(cellAt(saved, 0, 1, 1)?.input).toBe("1200");
			expect(applySheetChange(saved, edit(5, 3, after, undefined))).not.toBeNull();
		}
	});

	it("inserts and deletes rows, columns and sheets", () => {
		const step = (made: SheetChange["step"]) => applySheetChange(file, { step: made, cells: [], results: [] })!;
		expect(cellAt(step({ kind: "insertRows", tab: "Budget", at: 1, count: 2 }), 0, 3, 1)?.input).toBe("1200");
		expect(step({ kind: "deleteRows", tab: "Budget", at: 1, count: 1 })).toBe(file.replace(/\n.*Rent.*/, ""));
		expect(cellAt(step({ kind: "insertColumns", tab: "Budget", at: 1, count: 1 }), 0, 1, 2)?.input).toBe("1200");
		expect(cellAt(step({ kind: "deleteColumns", tab: "Budget", at: 0, count: 1 }), 0, 1, 0)?.input).toBe("1200");
		expect(readSheetTabs(step({ kind: "width", tab: "Budget", at: 1, count: 1, width: 90 }))?.[0]?.widths).toEqual(new Map([[1, 90]]));
		expect(readSheetTabs(step({ kind: "addTab", tab: "Q1 & Q2" }))?.map((tab) => tab.name)).toEqual(["Budget", "Notes", "Q1 & Q2"]);
		expect(step({ kind: "deleteTab", tab: "Notes" })).toBe(file.replace(/\n.*data-sheet="Notes".*/, ""));
	});
});

describe("sheet formulas", () => {
	it("moves only the relative parts of references", () => {
		expect(shiftFormula('=A1+$B$2+SUM(A:A,C$3:D4)&"A1"&LOG10(E5)+Data!B1', 1, 1)).toBe('=B2+$B$2+SUM(B:B,D$3:E5)&"A1"&LOG10(F6)+Data!C2');
		expect(shiftFormula("=A1*1E5+2.5e3-1.E5/3E-2", 1, 1)).toBe("=B2*1E5+2.5e3-1.E5/3E-2");
		expect(shiftFormula("=A1", -1, 0)).toBe("=#REF!");
	});

	it("follows cells that were cut and pasted", () => {
		const move = { sheet: "Budget", range: { top: 0, left: 0, bottom: 1, right: 0 }, toSheet: "My notes", to: { row: 4, column: 2 } };
		expect(followMove("=A1+B1+SUM(A1:A2)", "Budget", "Budget", move)).toBe("='My notes'!C5+B1+SUM('My notes'!C5:C6)");
		expect(followMove("=A2+B1", "Budget", "My notes", move)).toBe("=C6+Budget!B1");
	});

	it("fills series and copies the rest", () => {
		const tab = readSheetTabs('<table data-sheet="A"><tr><td>1</td><td>2026-12-31</td><td>=A1*2</td></tr><tr><td>3</td></tr></table>')![0]!;
		const inputs = (left: number, bottom: number) => fillCells(tab, { top: 0, left, bottom, right: left }, { top: 0, left, bottom: bottom + 2, right: left }).map((each) => each.after?.input);
		expect(inputs(0, 1)).toEqual(["5", "7"]);
		expect(inputs(1, 0)).toEqual(["2027-01-01", "2027-01-02"]);
		expect(inputs(2, 0)).toEqual(["=A2*2", "=A3*2"]);
	});

	it("keeps copied cells apart through the clipboard", () => {
		const rows = [["a\tb", "say \"hi\""], ["", "two\nlines"]];
		expect(readTsv(writeTsv(rows))).toEqual(rows);
		expect(readTsv(writeTsv([["keep"], [""]]))).toEqual([["keep"], [""]]);
		expect(pasteRange({ top: 0, left: 0, bottom: 3, right: 1 }, 2, 1)).toEqual({ top: 0, left: 0, bottom: 3, right: 1 });
	});
});

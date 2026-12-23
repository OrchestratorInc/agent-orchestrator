// @vitest-environment node
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { readXlsx } from "./xlsx-model";

async function read(build: (workbook: ExcelJS.Workbook) => void, options: { maxCells?: number; maxText?: number; maxSheetXml?: number; patch?: (zip: JSZip) => Promise<void> } = {}) {
	const workbook = new ExcelJS.Workbook();
	build(workbook);
	const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer() as unknown as ArrayBuffer);
	await options.patch?.(zip);
	return readXlsx(await zip.generateAsync({ type: "uint8array" }), options.maxCells, options.maxText, options.maxSheetXml);
}

describe("readXlsx", () => {
	it("shows values as Excel formats them", async () => {
		const { sheets: [sheet] } = await read((workbook) => {
			const ws = workbook.addWorksheet("S");
			const put = (address: string, value: ExcelJS.CellValue, numFmt?: string) => {
				ws.getCell(address).value = value;
				if (numFmt) ws.getCell(address).numFmt = numFmt;
			};
			put("A1", new Date(Date.UTC(2026, 0, 1)), "d mmm yyyy");
			put("B1", 0.05, "0.0%");
			put("C1", 1234.5, "#,##0.00");
			put("D1", true);
			put("E1", { error: "#DIV/0!" } as ExcelJS.CellErrorValue);
			put("F1", { richText: [{ text: "rich " }, { text: "text" }] });
			put("G1", { formula: "1+2", result: 3 } as ExcelJS.CellFormulaValue);
			put("H1", { formula: "SUM(A1:B1)" } as ExcelJS.CellFormulaValue);
			put("I1", "plain");
			put("J1", -5, "yyyy-mm-dd");
			put("K1", 10_000_000, "yyyy-mm-dd");
		});
		expect(sheet.cells.map((cell) => cell.text)).toEqual(["1 Jan 2026", "5.0%", "1,234.50", "TRUE", "#DIV/0!", "rich text", "3", "=SUM(A1:B1)", "plain", "########", "########"]);
	});

	it("keeps looks, sizes and merges", async () => {
		const { sheets: [sheet], styles } = await read((workbook) => {
			const ws = workbook.addWorksheet("S");
			ws.getCell("A1").value = "Title";
			ws.getCell("A1").style = { alignment: { horizontal: "center", wrapText: true }, fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E79" } }, font: { bold: true, color: { argb: "FFFFFFFF" } } };
			ws.mergeCells("A1:C2");
			ws.getCell("D4").value = 1;
			ws.getColumn(1).width = 20;
			ws.getColumn(2).hidden = true;
			ws.getRow(4).height = 30;
		});
		expect(styles[sheet.cells[0].style!]).toEqual({ align: "center", background: "#1f4e79", bold: true, color: "#ffffff", wrap: true });
		expect(sheet.merges).toEqual([{ top: 0, left: 0, bottom: 1, right: 2 }]);
		expect(sheet.columnWidths).toMatchObject({ 0: 145, 1: 0 });
		expect(sheet.rowHeights[3]).toBe(40);
	});

	it("marks numbers and dates, and whether they can be rounded to fit", async () => {
		const { sheets: [sheet], styles } = await read((workbook) => {
			const ws = workbook.addWorksheet("S");
			ws.addRow([1.5, new Date(Date.UTC(2026, 0, 1)), 2, "text", { formula: "1+2", result: 3 }, { formula: "A1" }, 7]);
			ws.getCell("C1").numFmt = "#,##0.00";
			ws.getCell("G1").numFmt = "@";
		});
		expect(sheet.cells.map((cell) => styles[cell.style ?? -1]?.number)).toEqual(["general", "formatted", "formatted", undefined, "general", undefined, undefined]);
	});

	it("fits a row to its wrapped text only where the file gives it no height", async () => {
		const note = "A note long enough to take several lines in a column of twenty characters, as reports often have.";
		const { sheets: [sheet] } = await read((workbook) => {
			const ws = workbook.addWorksheet("S");
			ws.getColumn(1).width = 20;
			for (const [row, text] of [[1, note], [2, note], [3, "one\ntwo\nthree"], [4, "short"], [6, "x".repeat(30_000)], [7, note], [8, note]] as const) {
				ws.getCell(row, 1).value = text;
				ws.getCell(row, 1).alignment = { wrapText: true };
			}
			ws.getRow(2).height = 30;
			ws.getCell("A5").value = note;
			// One merge has the room of two columns, the other that of two rows.
			ws.mergeCells("A7:B7");
			ws.mergeCells("A8:A9");
		});
		const { rowHeights } = sheet;
		expect(rowHeights[0]).toBeGreaterThanOrEqual(6 * 16);
		expect(rowHeights[1]).toBe(40);
		expect(rowHeights[2]).toBe(3 * 16 + 4);
		expect(rowHeights[3]).toBeUndefined();
		expect(rowHeights[4]).toBeUndefined();
		expect(rowHeights[5]).toBe(546);
		expect(rowHeights[6]).toBeLessThan(rowHeights[0]);
		expect(rowHeights[7]).toBeUndefined();
	});

	it("keeps a cell with only a fill, an empty row's size, and a merge past the last cell", async () => {
		const { sheets: [sheet] } = await read((workbook) => {
			const ws = workbook.addWorksheet("S");
			ws.getCell("A1").value = "Title";
			ws.mergeCells("A1:C3");
			ws.getCell("A4").value = "below";
			ws.getCell("B4").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFEB9C" } };
			ws.getRow(2).hidden = true;
		});
		expect(sheet.cells.map((cell) => [cell.row, cell.column, cell.text])).toEqual([[0, 0, "Title"], [3, 0, "below"], [3, 1, ""]]);
		expect(sheet).toMatchObject({ columnCount: 3, rowCount: 4, rowHeights: { 1: 0 } });
		expect(sheet.merges).toEqual([{ top: 0, left: 0, bottom: 2, right: 2 }]);
	});

	it("keeps the size of a row with no cells, as Excel writes one", async () => {
		const { sheets: [sheet] } = await read((workbook) => {
			workbook.addWorksheet("S").addRows([["a"], [], [], ["b"]]);
		}, {
			patch: async (zip) => {
				const part = "xl/worksheets/sheet1.xml";
				const xml = await zip.file(part)!.async("string");
				zip.file(part, xml.replace(/<row r="4"/, `<row r="2" hidden="1"/><row r="3" ht="45" customHeight="1"/><row r="4"`));
			},
		});
		expect(sheet).toMatchObject({ rowCount: 4, rowHeights: { 1: 0, 2: 60 } });
	});

	it("reads sheets whose names exceljs cannot hold, under their own names", async () => {
		const long = "A quarterly summary of every region";
		const { sheets } = await read((workbook) => {
			const first = workbook.addWorksheet("One");
			first.getCell("A1").value = "first";
			first.getColumn(1).width = 20;
			workbook.addWorksheet("Two").getCell("A1").value = "second";
			workbook.addWorksheet("Three").getCell("A1").value = "third";
		}, {
			patch: async (zip) => {
				const book = await zip.file("xl/workbook.xml")!.async("string");
				zip.file("xl/workbook.xml", book.replace('name="One"', `name="${long} &amp; more"`).replace('name="Two"', `name='${long} &#38; more, again'`).replace('name="Three"', 'name="History"'));
			},
		});
		expect(sheets.map((sheet) => [sheet.name, sheet.cells[0].text])).toEqual([[`${long} & more`, "first"], [`${long} & more, again`, "second"], ["History", "third"]]);
		expect(sheets[0].columnWidths).toEqual({ 0: 145 });
	});

	it("finds a sheet's widths and merges with single quotes and another relationships prefix", async () => {
		const { sheets: [sheet] } = await read((workbook) => {
			const only = workbook.addWorksheet("S");
			only.getCell("A1").value = "a";
			only.getColumn(1).width = 20;
			only.mergeCells("A1:B2");
		}, {
			patch: async (zip) => {
				const book = await zip.file("xl/workbook.xml")!.async("string");
				zip.file("xl/workbook.xml", book.replace("xmlns:r=", "xmlns:rel=").replace(/ r:id="([^"]*)"/g, " rel:id='$1'"));
				const rels = await zip.file("xl/_rels/workbook.xml.rels")!.async("string");
				zip.file("xl/_rels/workbook.xml.rels", rels.replace(/(Id|Target)="([^"]*)"/g, "$1='$2'"));
			},
		});
		expect(sheet.columnWidths).toEqual({ 0: 145 });
		expect(sheet.merges).toEqual([{ top: 0, left: 0, bottom: 1, right: 1 }]);
	});

	it("reads only the first rows of sheets past the room, keeping what follows them", async () => {
		const { sheets } = await read((workbook) => {
			const first = workbook.addWorksheet("First");
			for (let row = 1; row <= 200; row += 1) first.getCell(row, 1).value = `first ${row}`;
			first.getCell("C1").value = "merged";
			first.mergeCells("C1:D2");
			const second = workbook.addWorksheet("Second");
			for (let row = 1; row <= 200; row += 1) second.getCell(row, 1).value = row;
		}, {
			maxSheetXml: 6_000,
			patch: async (zip) => {
				// Inline strings, so each row's text is in the sheet itself.
				const sheet = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
				const strings = [...(await zip.file("xl/sharedStrings.xml")!.async("string")).matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map(([, text]) => text);
				zip.file("xl/worksheets/sheet1.xml", sheet.replace(/<c r="([A-Z]+\d+)"([^>]*?) t="s"([^>]*)><v>(\d+)<\/v><\/c>/g, (_, ref, before, after, index) => `<c r="${ref}"${before} t="inlineStr"${after}><is><t>${strings[Number(index)]}</t></is></c>`));
			},
		});
		const [first, second] = sheets;
		expect(first.truncated).toBe(true);
		expect(first.cells.length).toBeGreaterThan(10);
		expect(first.cells.length).toBeLessThan(200);
		expect(first.cells.filter((cell) => cell.column === 0).map((cell) => cell.text)).toEqual(Array.from({ length: first.cells.length - 1 }, (_, index) => `first ${index + 1}`));
		expect(first.merges).toEqual([{ top: 0, left: 2, bottom: 1, right: 3 }]);
		expect(second.truncated).toBe(true);
		expect(second.cells).toEqual([]);
	});

	it("gives the room to the sheets in tab order, however the archive stores them", async () => {
		const { sheets: [first, second] } = await read((workbook) => {
			for (const name of ["First", "Second"]) {
				const sheet = workbook.addWorksheet(name);
				for (let row = 1; row <= 200; row += 1) sheet.getCell(row, 1).value = row;
			}
		}, {
			maxSheetXml: 12_000,
			patch: async (zip) => {
				// Store the first tab's sheet last.
				const sheet = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
				zip.remove("xl/worksheets/sheet1.xml");
				zip.file("xl/worksheets/sheet1.xml", sheet);
			},
		});
		expect(first.cells.length).toBeGreaterThan(second.cells.length);
		expect(first.cells[0].text).toBe("1");
	});

	it("reads a workbook within the room whole", async () => {
		const { sheets: [sheet] } = await read((workbook) => {
			const only = workbook.addWorksheet("S");
			for (let row = 1; row <= 200; row += 1) only.getCell(row, 1).value = row;
		}, { maxSheetXml: 1_000_000 });
		expect(sheet.truncated).toBe(false);
		expect(sheet.cells).toHaveLength(200);
	});

	it("resolves theme colors with their tint", async () => {
		const { sheets: [sheet], styles } = await read((workbook) => {
			const cell = workbook.addWorksheet("S").getCell("A1");
			cell.value = "x";
			cell.fill = { type: "pattern", pattern: "solid", fgColor: { theme: 0, tint: -0.5 } as unknown as ExcelJS.Color };
		});
		expect(styles[sheet.cells[0].style!].background).toBe("#808080");
	});

	it.each([
		["Excel's palette", "", ["#ffff00", "#ff0000", "#000000", "#1f4e79", undefined]],
		["the workbook's own palette", `<colors><indexedColors>${'<rgbColor rgb="00123456"/>'.repeat(14)}<rgbColor rgb="ABCDEF"/></indexedColors></colors>`, ["#123456", "#123456", "#000000", "#1f4e79", undefined]],
	])("reads indexed colors from %s, and colors with no alpha", async (_, palette, expected) => {
		const { sheets: [sheet], styles } = await read((workbook) => {
			const ws = workbook.addWorksheet("S");
			[{ indexed: 13 }, { indexed: 2 }, { indexed: 64 }, { argb: "1F4E79" }, { indexed: 500 }].forEach((color, index) => {
				const cell = ws.getCell(1, index + 1);
				cell.value = "x";
				cell.fill = { type: "pattern", pattern: "solid", fgColor: color as unknown as ExcelJS.Color };
				cell.font = { color: color as unknown as ExcelJS.Color };
			});
		}, { patch: async (zip) => {
			zip.file("xl/styles.xml", (await zip.file("xl/styles.xml")!.async("string")).replace("</styleSheet>", `${palette}</styleSheet>`));
		} });
		const looks = sheet.cells.map((cell) => styles[cell.style ?? -1]);
		expect(looks.map((look) => look?.background)).toEqual(expected);
		expect(looks.map((look) => look?.color)).toEqual(expected);
	});

	it("leaves out hidden sheets and cuts a sheet at the cell limit", async () => {
		const { sheets } = await read((workbook) => {
			workbook.addWorksheet("Secret", { state: "hidden" }).getCell("A1").value = "no";
			workbook.addWorksheet("S").addRows([[1, 2], [3, 4], [5, 6]]);
		}, { maxCells: 3 });
		expect(sheets.map((sheet) => sheet.name)).toEqual(["S"]);
		expect(sheets[0]).toMatchObject({ rowCount: 2, truncated: true });
		expect(sheets[0].cells).toHaveLength(3);
	});

	it("is not slowed by ranges that cover a whole sheet", async () => {
		const { sheets: [sheet] } = await read((workbook) => {
			workbook.addWorksheet("S").addRow(["a"]);
		}, {
			patch: async (zip) => {
				const part = "xl/worksheets/sheet1.xml";
				const xml = await zip.file(part)!.async("string");
				zip.file(part, xml.replace("</sheetData>", `</sheetData><mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells><dataValidations count="1"><dataValidation type="list" sqref="A1:XFD1048576"><formula1>"x"</formula1></dataValidation></dataValidations>`));
				const book = await zip.file("xl/workbook.xml")!.async("string");
				zip.file("xl/workbook.xml", book.replace("</sheets>", `</sheets><definedNames><definedName name="n">S!$A$1:$XFD$1048576</definedName></definedNames>`));
			},
		});
		expect(sheet.cells.map((cell) => cell.text)).toEqual(["a"]);
		expect(sheet).toMatchObject({ rowCount: 1_001, columnCount: 1_001 });
		expect(sheet.merges).toEqual([{ top: 0, left: 0, bottom: 1_000, right: 1_000 }]);
	}, 5_000);

	it("is not slowed by a column range past Excel's limit, however it is quoted", async () => {
		const { sheets: [sheet] } = await read((workbook) => {
			workbook.addWorksheet("S").addRow(["a", "b"]);
		}, {
			patch: async (zip) => {
				const part = "xl/worksheets/sheet1.xml";
				const xml = await zip.file(part)!.async("string");
				zip.file(part, xml.replace("<sheetData>", "<cols><col min='1' max='2000000000' width='20'/></cols><sheetData>"));
			},
		});
		expect(sheet.columnWidths).toEqual({ 0: 145, 1: 145 });
	}, 5_000);

	it.each([
		`<row r="900000000"><c r="A900000000"><v>1</v></c></row>`,
		`<row r='900000000'><c r='A900000000'><v>1</v></c></row>`,
		`<row r="&#57;00000000"><c r="A1"><v>1</v></c></row>`,
		`<row spans=">" r = '900000000'/>`,
		`<row r="2"><c t="n" r='A900000000'/></row>`,
		`<row spans=' r="1"' r="900000000"/>`,
	])("refuses a place outside a sheet: %s", async (row) => {
		await expect(read((workbook) => {
			workbook.addWorksheet("S").addRow(["a"]);
		}, {
			patch: async (zip) => {
				const part = "xl/worksheets/sheet1.xml";
				const xml = await zip.file(part)!.async("string");
				zip.file(part, xml.replace("</sheetData>", `${row}</sheetData>`));
			},
		})).rejects.toThrow("Unsupported row number");
	}, 5_000);

	it("reads past a place written in a comment", async () => {
		const { sheets: [sheet] } = await read((workbook) => {
			workbook.addWorksheet("S").addRow(["a"]);
		}, {
			patch: async (zip) => {
				const part = "xl/worksheets/sheet1.xml";
				const xml = await zip.file(part)!.async("string");
				zip.file(part, xml.replace("</sheetData>", `<!-- <row r="900000000"/> --></sheetData>`));
			},
		});
		expect(sheet).toMatchObject({ rowCount: 1, truncated: false });
	});

	it("stops keeping cells once a workbook's text runs out, across sheets", async () => {
		const { sheets } = await read((workbook) => {
			workbook.addWorksheet("A").addRows([["aaaa"], ["bbbb"]]);
			workbook.addWorksheet("B").addRows([["cccc"]]);
		}, { maxText: 6 });
		expect(sheets.map((sheet) => [sheet.cells.map((cell) => cell.text), sheet.truncated])).toEqual([[["aaaa"], true], [[], true]]);
	});

	it("shows a formula's saved result of 0, FALSE or empty text, and the formula only when none was saved", async () => {
		const { sheets: [sheet] } = await read((workbook) => {
			workbook.addWorksheet("S").getCell("A1").value = 1;
		}, {
			patch: async (zip) => {
				zip.file("xl/worksheets/sheet1.xml", `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">`
					+ `<c r="A1"><f>B1-C1</f><v>0</v></c><c r="B1" t="b"><f>1=2</f><v>0</v></c><c r="C1" t="str"><f>IF(Z1="","",Z1)</f><v></v></c>`
					+ `<c r="D1" t="str"><f>IF(Z1="","",Z1)</f><v/></c><c r="E1"><f>SUM(X1)</f></c><c r="F1" t="str"><f>"a"</f><v>a</v></c>`
					+ `</row></sheetData></worksheet>`);
			},
		});
		expect(sheet.cells.map(({ column, text }) => [column, text])).toEqual([[0, "0"], [1, "FALSE"], [4, "=SUM(X1)"], [5, "a"]]);
	});

	it("shows a formula's saved text, error or TRUE/FALSE as saved in a date-formatted cell", async () => {
		const { sheets: [sheet], styles } = await read((workbook) => {
			const ws = workbook.addWorksheet("S");
			ws.getCell("A1").value = 1;
			ws.getCell("A1").numFmt = "yyyy-mm-dd";
		}, {
			patch: async (zip) => {
				const saved = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
				const style = /<c r="A1" s="(\d+)"/.exec(saved)![1];
				const cell = (place: string, type: string, formula: string, value: string) => `<c r="${place}" s="${style}"${type ? ` t="${type}"` : ""}><f>${formula}</f><v>${value}</v></c>`;
				zip.file("xl/worksheets/sheet1.xml", `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">`
					+ cell("A1", "str", "IF(Z1=\"\",\"TBD\",Z1+30)", "TBD")
					+ cell("B1", "e", "VLOOKUP(Z1,Y:Y,1,0)", "#N/A")
					+ cell("C1", "b", "Z1=Z1", "1")
					+ cell("D1", "str", "\"a &amp; &lt;b&gt;\"", "a &amp;amp; &lt;b&gt;")
					+ cell("E1", "", "DATE(2026,1,1)", "46023")
					+ `</row></sheetData></worksheet>`);
			},
		});
		expect(sheet.cells.map((cell) => cell.text)).toEqual(["TBD", "#N/A", "TRUE", "a &amp; <b>", "2026-01-01"]);
		expect(sheet.cells.map((cell) => styles[cell.style ?? -1]?.number)).toEqual([undefined, undefined, undefined, undefined, "formatted"]);
		expect(sheet.cells.map((cell) => styles[cell.style ?? -1]?.align)).toEqual([undefined, undefined, "center", undefined, "right"]);
	});

	it("reads bold, italic and strikethrough written off as off", async () => {
		const looks = async (on: string, off: string) => {
			const { sheets: [sheet], styles } = await read((workbook) => {
				const ws = workbook.addWorksheet("S");
				ws.getCell("A1").value = "x";
				ws.getCell("A1").font = { bold: true, italic: true, strike: true };
			}, {
				patch: async (zip) => {
					const xml = await zip.file("xl/styles.xml")!.async("string");
					expect(xml).toContain("<b/>");
					zip.file("xl/styles.xml", xml.replace("<b/>", `<b val="${on}"/>`).replace("<i/>", `<i val='${off}'/>`).replace("<strike/>", `<strike val="${off}"></strike>`));
				},
			});
			const { bold, italic, strike } = styles[sheet.cells[0].style ?? -1] ?? {};
			return [bold, italic, strike];
		};
		expect(await looks("0", "false")).toEqual([undefined, undefined, undefined]);
		expect(await looks("1", "true")).toEqual([true, true, true]);
	});

	it("shows elapsed time in a workbook that counts days from 1904, however it says so", async () => {
		for (const written of ["1", "true"]) {
			const { sheets: [sheet] } = await read((workbook) => {
				workbook.properties.date1904 = true;
				const ws = workbook.addWorksheet("S");
				ws.getCell("A1").value = 1.5;
				ws.getCell("A1").numFmt = "[h]:mm";
				ws.getCell("B1").value = 0.75;
				ws.getCell("B1").numFmt = "[mm]:ss";
				ws.getCell("C1").value = 1.25;
				ws.getCell("C1").numFmt = "h:mm";
				ws.getCell("D1").value = new Date(Date.UTC(2026, 0, 1));
				ws.getCell("D1").numFmt = "d mmm yyyy";
			}, {
				patch: async (zip) => {
					const xml = await zip.file("xl/workbook.xml")!.async("string");
					expect(xml).toContain('date1904="1"');
					zip.file("xl/workbook.xml", xml.replace('date1904="1"', `date1904="${written}"`));
				},
			});
			expect(sheet.cells.map((cell) => cell.text)).toEqual(["36:00", "1080:00", "6:00", "1 Jan 2026"]);
		}
	});

	it("finds a sheet whose relationship names it relative to the workbook", async () => {
		for (const target of ["./worksheets/sheet1.xml", "../xl/worksheets/sheet1.xml", "/xl/worksheets/sheet1.xml"]) {
			const { sheets: [sheet] } = await read((workbook) => {
				const ws = workbook.addWorksheet("S");
				ws.getCell("A1").value = "merged";
				ws.mergeCells("A1:B1");
				ws.getColumn(1).width = 20;
			}, {
				patch: async (zip) => {
					const rels = await zip.file("xl/_rels/workbook.xml.rels")!.async("string");
					zip.file("xl/_rels/workbook.xml.rels", rels.replace(/Target="worksheets\/sheet1\.xml"/, `Target="${target}"`));
				},
			});
			expect(sheet?.cells.map((cell) => cell.text), target).toEqual(["merged"]);
			expect(sheet.merges, target).toEqual([{ top: 0, left: 0, bottom: 0, right: 1 }]);
			expect(sheet.columnWidths[0], target).toBe(145);
		}
	});

	it("rejects an archive that is not a workbook", async () => {
		const zip = new JSZip();
		zip.file("hello.txt", "hi");
		await expect(readXlsx(await zip.generateAsync({ type: "uint8array" }))).rejects.toThrow();
	});
});

import { describe, expect, it } from "vitest";
import { CHANGE_REPORT_LIMITS, describeSnapshotChange, maskTypedValues } from "./browser-action-change";

const page = (...lines: string[]) => lines.join("\n");

describe("describeSnapshotChange", () => {
	it("reports nothing for identical snapshots", () => {
		const text = page('- button "Select seat 1" [ref=e3]', '- button "Close picker" [ref=e5]');
		expect(describeSnapshotChange(text, text)).toBeUndefined();
	});

	it("pairs a ref whose line changed and lists added and removed elements", () => {
		const before = page(
			"- generic",
			'  - button "Select seat 1" [ref=e3]',
			'  - button "Close picker" [ref=e5]',
			'- button "Pay ₹600" [ref=e8]',
			'- link "Go to index" [ref=e2]',
		);
		const after = page(
			"- generic",
			'  - button "Seat 1 selected" [ref=e3]',
			'  - button "Close picker" [ref=e5]',
			'- button "Pay ₹300" [ref=e9]',
			'- link "Go to index" [ref=e2]',
		);

		expect(describeSnapshotChange(before, after)).toEqual({
			changed: 1,
			added: 1,
			removed: 1,
			lines: [
				'~ button "Seat 1 selected" [ref=e3] (was: button "Select seat 1")',
				'+ button "Pay ₹300" [ref=e9]',
				'- button "Pay ₹600" [ref=e8]',
			],
		});
	});

	it("pairs changed text lines without refs by role, in order", () => {
		const before = page("- paragraph", '  - StaticText "Please wait, while we load the seats"');
		const after = page("- paragraph", '  - StaticText "Confirming your seats!"');

		expect(describeSnapshotChange(before, after)?.lines).toEqual([
			'~ StaticText "Confirming your seats!" (was: StaticText "Please wait, while we load the seats")',
		]);
	});

	it("keeps other attributes when it drops the ref from the earlier line", () => {
		const before = page('- heading "Seats" [level=2, ref=e7]');
		const after = page('- heading "Seats (2 left)" [level=2, ref=e7]');

		expect(describeSnapshotChange(before, after)?.lines).toEqual([
			'~ heading "Seats (2 left)" [level=2, ref=e7] (was: heading "Seats" [level=2])',
		]);
	});

	it("ignores elements that only moved under a new wrapper and structure lines that name nothing", () => {
		const before = page(
			"- generic",
			'  - combobox "Tickets" [ref=e4]: 2 Tickets',
			'  - option "1 Ticket" [ref=e5]',
			'  - option "2 Tickets" [selected, ref=e6]',
		);
		const after = page(
			"- generic",
			"  - generic",
			'    - combobox "Tickets" [ref=e4]: 2 Tickets',
			"    - MenuListPopup",
			'      - option "1 Ticket" [ref=e5]',
			'      - option "2 Tickets" [selected, ref=e6]',
			"- main",
			'  - button "Pay ₹ 398" [ref=e8]',
		);

		expect(describeSnapshotChange(before, after)).toEqual({
			changed: 0,
			added: 1,
			removed: 0,
			lines: ['+ button "Pay ₹ 398" [ref=e8]'],
		});
		expect(describeSnapshotChange(before, page("- main", ...before.split("\n").map((line) => `  ${line}`)))).toBeUndefined();
	});

	it("reports a page that mostly changed as replaced, with counts only", () => {
		const before = page(...Array.from({ length: 30 }, (_, index) => `- link "Movie ${index}" [ref=e${index + 1}]`));
		const after = page(
			'- heading "Ramayana" [level=1, ref=e500]',
			...Array.from({ length: 40 }, (_, index) => `- button "Show ${index}" [ref=e${index + 600}]`),
		);

		expect(describeSnapshotChange(before, after)).toEqual({
			changed: 0,
			added: 41,
			removed: 30,
			lines: [],
			replaced: true,
		});
	});

	it("caps the report and counts the lines it left out", () => {
		const after = page(...Array.from({ length: 60 }, (_, index) => `- button "Seat ${index}" [ref=e${index + 10}]`));
		const change = describeSnapshotChange("", after)!;

		expect(change.added).toBe(60);
		expect(change.lines).toHaveLength(CHANGE_REPORT_LIMITS.maxLines);
		expect(change.omitted).toBe(60 - CHANGE_REPORT_LIMITS.maxLines);
	});

	it("shortens very long lines", () => {
		const change = describeSnapshotChange("", `- StaticText "${"x".repeat(500)}"`)!;

		expect(change.lines[0].length).toBeLessThanOrEqual(CHANGE_REPORT_LIMITS.maxLineChars + 2);
		expect(change.lines[0].endsWith("…")).toBe(true);
	});

	it("reports a replaced middle wholesale when it is too large to align", () => {
		const before = page("- heading \"Top\" [ref=e1]", '- button "Old A" [ref=e2]', '- button "Old B" [ref=e3]');
		const after = page("- heading \"Top\" [ref=e1]", '- button "New C" [ref=e4]', '- button "New D" [ref=e5]');
		const change = describeSnapshotChange(before, after, { ...CHANGE_REPORT_LIMITS, maxDiffCells: 1 })!;

		expect(change).toMatchObject({ added: 2, removed: 2, changed: 0 });
	});

	it("never echoes typed text, in its field or elsewhere on the page", () => {
		const before = page('- textbox "Password" [ref=e6]', '- StaticText "Hello"');
		const after = page('- textbox "Password" [ref=e6]: s3cret-pw', '- StaticText "Hello s3cret-pw"');

		const change = describeSnapshotChange(before, after, undefined, [{ ref: "e6", text: "s3cret-pw" }])!;

		expect(JSON.stringify(change)).not.toContain("s3cret-pw");
		expect(change.lines).toEqual([
			'~ textbox "Password" [ref=e6]: <typed value 1> (was: textbox "Password")',
			'~ StaticText "Hello <typed value 1>" (was: StaticText "Hello")',
		]);
	});

	it("shows filling a different value as a change without revealing either value", () => {
		const typed = [
			{ ref: "e6", text: "first@example.test" },
			{ ref: "e6", text: "second@example.test" },
		];
		const change = describeSnapshotChange(
			'- textbox "Email" [ref=e6]: first@example.test',
			'- textbox "Email" [ref=e6]: second@example.test',
			undefined,
			typed,
		)!;

		expect(JSON.stringify(change)).not.toContain("example.test");
		expect(change.lines).toEqual(['~ textbox "Email" [ref=e6]: <typed value 2> (was: textbox "Email": <typed value 1>)']);
	});

	it("masks a short typed value only in its own field, and any other value there", () => {
		expect(maskTypedValues('- textbox "Code" [ref=e4]: 42', [{ ref: "@e4", text: "42" }])).toBe(
			'- textbox "Code" [ref=e4]: <typed value 1>',
		);
		expect(maskTypedValues('- StaticText "Gate 42"', [{ ref: "e4", text: "42" }])).toBe('- StaticText "Gate 42"');
		expect(maskTypedValues('- textbox "Code" [ref=e4]: 4 2', [{ ref: "e4", text: "42" }])).toBe(
			'- textbox "Code" [ref=e4]: <redacted>',
		);
	});
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./elicitation-native-controls.ios.tsx", import.meta.url), "utf8");

describe("iOS elicitation controls", () => {
	it("keeps choices visually subordinate to the question, at the reader's text size", () => {
		expect(source).not.toMatch(/font\(\{ size:/);
		expect(source).toContain("size={iconSize.md}");
		expect(source).toContain("minHeight: 56");
	});

	it("announces the chosen answer as selected rather than by its glyph", () => {
		expect(source).toContain('...(checked ? [accessibilityAddTraits(["isSelected"])] : [])');
		expect(source).toContain("accessibilityHidden(true)");
	});

	it("uses the same native glass material as the worker controls", () => {
		// The recipe module is the single place the glass material, shape and
		// interactivity are decided, so this asserts the shared call and not a
		// literal that every control would otherwise have to repeat.
		expect(source).toContain("glassPanel()");
		expect(source).not.toContain("glassEffect(");
		expect(source).not.toContain("background(t.bgSubtle)");
	});

	it("grows the answer field with its text instead of clipping it", () => {
		expect(source).toContain('<InlineHost matchContents={{ vertical: true }} style={{ width: "100%" }} colorScheme={scheme}>\n\t\t<TextField');
	});

	// A width guessed from the label's length cut long decisions short. The
	// button sizes itself, and is held to the row only when its label is wider.
	it("sizes each action to its label, within its row", () => {
		expect(source).toContain("...(cap !== undefined ? [frame({ width: cap })] : [])");
		expect(source).not.toContain("label.length");
	});

	// A large bordered button is at least the 44pt target, as the prominent one is,
	// and reads as a button: a plain one was a bare label beside it.
	it("gives every action a button's shape and at least the 44pt target", () => {
		const action = source.slice(source.indexOf("export function ElicitationAction"));
		expect(action).toContain('buttonStyle(primary ? "borderedProminent" : "bordered")');
		expect(action).toContain('controlSize("large")');
		expect(action).not.toContain('"plain"');
	});
});

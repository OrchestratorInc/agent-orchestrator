import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTerminalThemes } from "./terminal-themes";

function rootVars(vars: Record<string, string>) {
	vi.spyOn(window, "getComputedStyle").mockReturnValue({
		getPropertyValue: (name: string) => vars[name] ?? "",
	} as CSSStyleDeclaration);
}

afterEach(() => {
	vi.restoreAllMocks();
	delete document.documentElement.dataset.styleTheme;
});

describe("buildTerminalThemes", () => {
	it("paints the centre panel's plate, not the frame's background, in opaque dark Interface v2", () => {
		document.documentElement.dataset.styleTheme = "nord";
		rootVars({ "--background": "#2e3440", "--ao-opaque-center": "#272c36" });

		const { dark } = buildTerminalThemes();

		expect(dark.background).toBe("#272c36");
		expect(dark.cursorAccent).toBe("#272c36");
	});

	it("uses a named palette's background elsewhere", () => {
		document.documentElement.dataset.styleTheme = "nord";
		rootVars({ "--background": "#2e3440", "--color-bg-terminal-opaque": "#101317" });

		expect(buildTerminalThemes().dark.background).toBe("#2e3440");
	});

	it("uses the default terminal plate without a named palette", () => {
		rootVars({ "--background": "#2e3440", "--color-bg-terminal-opaque": "#101317" });

		expect(buildTerminalThemes().dark.background).toBe("#101317");
	});

	it("keeps the canvas clear when the window is translucent", () => {
		rootVars({ "--ao-opaque-center": "#272c36" });

		expect(buildTerminalThemes(true).dark.background).toBe("#00000000");
	});
});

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
	it("paints the terminal plate token, not the frame's background, under a named theme", () => {
		// Opaque dark Interface v2: the frame keeps the theme's background and the
		// centre panel, where terminals sit, takes the darker plate.
		document.documentElement.dataset.styleTheme = "nord";
		rootVars({ "--background": "#2e3440", "--color-bg-terminal-opaque": "#272c36" });

		const { dark } = buildTerminalThemes();

		expect(dark.background).toBe("#272c36");
		expect(dark.cursorAccent).toBe("#272c36");
	});

	it("falls back to the background when no plate token is set", () => {
		document.documentElement.dataset.styleTheme = "nord";
		rootVars({ "--background": "#2e3440" });

		expect(buildTerminalThemes().dark.background).toBe("#2e3440");
	});

	it("keeps the canvas clear when the window is translucent", () => {
		rootVars({ "--color-bg-terminal-opaque": "#272c36" });

		expect(buildTerminalThemes(true).dark.background).toBe("#00000000");
	});
});

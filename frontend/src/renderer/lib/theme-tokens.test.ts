// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { contrastRatio, overlay, withAlpha } from "./theme-color";
import { THEMES } from "./theme-palettes";
import { buildThemeStylesheet, deriveThemeTokens } from "./theme-tokens";

const tokensCss = readFileSync(resolve(__dirname, "../../styles/tokens.css"), "utf8");

describe("theme tokens", () => {
	it.each([
		["#0078d4", "#ffffff"],
		["#4493f8", "#ffffff"],
		["#cba6f7", "#000000"],
		["#ffdf60", "#000000"],
		["#000000", "#ffffff"],
		["#ffffff", "#000000"],
	])("uses the selected lighter label preference on %s", (fill, label) => {
		for (const mode of ["dark", "light"] as const) {
			const tokens = deriveThemeTokens({ ...THEMES[0][mode], primary: fill, accent: fill }, mode);
			expect(tokens["--primary-foreground"]).toBe(label);
			expect(tokens["--color-brand-logo-foreground"]).toBe(label);
		}
	});

	it("gives each theme its own user bubble, readable in both modes", () => {
		const css = buildThemeStylesheet();
		const bubble = (selector: string) => {
			const block = css.slice(css.indexOf(`${selector} {`));
			return [/--color-chat-user-bubble: (#\w+);/, /--color-chat-user-bubble-foreground: (#\w+);/].map((line) => block.match(line)![1]);
		};
		for (const theme of THEMES.slice(1)) {
			for (const selector of [`:root[data-style-theme="${theme.id}"]`, `:root[data-style-theme="${theme.id}"][data-theme="light"]`]) {
				const [fill, text] = bubble(selector);
				expect(contrastRatio(fill, text), selector).toBeGreaterThanOrEqual(4.5);
			}
		}
		// Dark themes take their accent, but for the two picked as inverted text.
		expect(bubble(':root[data-style-theme="one"]')[0]).toBe(THEMES[3].dark.accent);
		// GitHub dark alone also moves the agent's bubble onto its card colour.
		expect(css.match(/--color-chat-reply-bubble: #/g)).toHaveLength(1);
		expect(css.slice(css.indexOf(':root[data-style-theme="github"] {'))).toContain(`--color-chat-reply-bubble: ${THEMES[2].dark.panel};`);
		expect(bubble(':root[data-style-theme="vercel"]')[1]).toBe(THEMES[1].dark.bg);
		expect(bubble(':root[data-style-theme="catppuccin"][data-theme="light"]')[1]).toBe(THEMES[4].light.text);
	});

	it("keeps muted text at AA on the canvas, the sidebar and cards in every theme", () => {
		const failing = THEMES.slice(1).flatMap((theme) => (["dark", "light"] as const).flatMap((mode) => {
			const muted = deriveThemeTokens(theme[mode], mode)["--muted-foreground"];
			return (["bg", "sidebar", "panel"] as const)
				.filter((surface) => contrastRatio(muted, theme[mode][surface]) < 4.5)
				.map((surface) => `${theme.id} ${mode} on ${surface}`);
		}));
		expect(failing).toEqual([]);
		expect(deriveThemeTokens(THEMES[1].dark, "dark")["--muted-foreground"]).toBe(THEMES[1].dark.muted);
	});

	it("only derives tokens that tokens.css defines", () => {
		const unknown = Object.keys(deriveThemeTokens(THEMES[1].dark, "dark")).filter(
			(name) => !tokensCss.includes(`${name}:`),
		);
		expect(unknown).toEqual([]);
	});

	it("emits a dark and a light block for every named theme, never for Orchestrate", () => {
		const css = buildThemeStylesheet();
		for (const theme of THEMES.slice(1)) {
			expect(css).toContain(`:root[data-style-theme="${theme.id}"] {`);
			expect(css).toContain(`:root[data-style-theme="${theme.id}"][data-theme="light"] {`);
		}
		expect(css).not.toContain('"orchestrate"');
	});

	it("keeps the Validating lane off the yellow that In review already uses", () => {
		for (const theme of THEMES.slice(1)) {
			for (const mode of ["dark", "light"] as const) {
				const tokens = deriveThemeTokens(theme[mode], mode);
				const validating = tokens["--color-status-validating"];
				expect(validating, `${theme.id}/${mode}`).not.toBe(theme[mode].yellow);
				expect(validating, `${theme.id}/${mode}`).not.toBe(tokens["--color-status-in-review"]);
				expect(validating, `${theme.id}/${mode}`).not.toBe(tokens["--color-status-working"]);
				expect(validating, `${theme.id}/${mode}`).not.toBe(tokens["--color-status-ready"]);
			}
		}
	});

	// Add project, Clone repository and their pickers paint fields with the
	// import-card surface on the import-modal surface. Dark lifts the field
	// above the dialog; light must not paint both the same white, or the
	// fields (folder, owner, repository URL) have no visible edge.
	it("keeps light-theme import fields off the dialog surface", () => {
		const block = tokensCss.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
		const declared = new Map([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
		const resolve = (value: string, seen = new Set<string>()): string => {
			const reference = value.match(/^var\((--[\w-]+)\)$/)?.[1];
			if (!reference || seen.has(reference) || !declared.has(reference)) return value;
			return resolve(declared.get(reference)!, new Set(seen).add(reference));
		};
		const field = resolve("var(--color-bg-import-card)");
		const dialog = resolve("var(--color-bg-import-modal)");
		expect(field).not.toBe("var(--color-bg-import-card)");
		expect(field).not.toBe(dialog);
	});

	it("keeps merged readable as text on every surface that carries it, and leaves passing purples alone", () => {
		for (const theme of THEMES) {
			for (const mode of ["dark", "light"] as const) {
				const p = theme[mode];
				const tokens = deriveThemeTokens(p, mode);
				const merged = tokens["--color-status-merged"];
				const [row, panel] = mode === "dark" ? [p.bg, p.sidebar] : [p.sidebar, p.bg];
				const worst = (color: string) => Math.min(...[
					p.panel, p.element, tokens["--popover"], row,
					overlay(withAlpha(p.text, mode === "dark" ? 0.11 : 0.07), row),
					overlay(withAlpha(color, 0.15), panel),
				].map((surface) => contrastRatio(color, surface)));
				expect(worst(merged), `${theme.id}/${mode}`).toBeGreaterThanOrEqual(4.5);
				if (worst(p.purple) >= 4.5) expect(merged, `${theme.id}/${mode}`).toBe(p.purple);
			}
		}
		// Orchestrate's own values are written out in tokens.css.
		expect([...tokensCss.matchAll(/--color-status-merged: (#\w+);/g)].map((match) => match[1])).toEqual(
			(["dark", "light"] as const).map((mode) => deriveThemeTokens(THEMES[0][mode], mode)["--color-status-merged"]),
		);
	});

	it("resolves every derived value to a concrete hex color for xterm", () => {
		for (const theme of THEMES) {
			for (const mode of ["dark", "light"] as const) {
				for (const value of Object.values(deriveThemeTokens(theme[mode], mode))) {
					expect(value).toMatch(/^#[0-9a-f]{6}([0-9a-f]{2})?$/);
				}
			}
		}
	});
});

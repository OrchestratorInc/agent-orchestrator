// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { cn } from "./utils";

// Paths from the frontend root, where vitest runs.
const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
/** The font-size keys a cn() source teaches tailwind-merge. */
function mergeTextKeys(source: string): string[] {
	const list = source.match(/text:\s*\[([^\]]*)\]/)?.[1] ?? "";
	return [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort();
}

describe("cn", () => {
	it("keeps a custom font size next to a text colour", () => {
		expect(cn("text-caption", "text-muted-foreground")).toBe("text-caption text-muted-foreground");
		expect(cn("text-control text-foreground")).toBe("text-control text-foreground");
		expect(cn("text-label", "text-muted-foreground")).toBe("text-label text-muted-foreground");
		expect(cn("text-glyph text-foreground")).toBe("text-glyph text-foreground");
	});

	it("lets a later custom font size replace an earlier one", () => {
		expect(cn("text-xs", "text-caption")).toBe("text-caption");
		expect(cn("text-caption", "text-subtitle")).toBe("text-subtitle");
		expect(cn("text-body", "text-label")).toBe("text-label");
	});

	it("knows every custom font size in the theme, in the renderer and product-ui alike", () => {
		const styles = read("src/renderer/styles.css");
		const theme = styles.match(/@theme inline \{([\s\S]*?)\n\}/)?.[1] ?? "";
		// Tailwind's own xs/sm/base are already font sizes to tailwind-merge.
		const custom = [...theme.matchAll(/^\s*--text-([a-z0-9-]+):/gm)]
			.map((match) => match[1])
			.filter((key) => !["xs", "sm", "base"].includes(key))
			.sort();
		expect(custom.length).toBeGreaterThan(0);
		expect(mergeTextKeys(read("src/renderer/lib/utils.ts"))).toEqual(custom);
		expect(mergeTextKeys(read("../packages/product-ui/src/utils.ts"))).toEqual(custom);
	});
});

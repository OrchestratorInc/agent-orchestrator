// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isRenderableDiagram, MAX_DIAGRAM_CHARS, mayLoadOutsideContent, renderMermaidDiagram } from "./mermaid-diagram";

describe("mermaid-diagram validation", () => {
	it("accepts ordinary diagram source", () => {
		expect(isRenderableDiagram("flowchart TD\n    A --> B")).toBe(true);
	});

	it("rejects empty and whitespace-only blocks without touching the engine", async () => {
		expect(isRenderableDiagram("")).toBe(false);
		expect(isRenderableDiagram("   \n  ")).toBe(false);
		await expect(renderMermaidDiagram("", "dark")).rejects.toThrow(/empty/);
	});

	it("rejects oversized blocks that would hang layout on the render thread", async () => {
		const oversized = `flowchart TD\n${"    A --> B\n".repeat(2_000)}`;
		expect(oversized.length).toBeGreaterThan(MAX_DIAGRAM_CHARS);
		expect(isRenderableDiagram(oversized)).toBe(false);
		await expect(renderMermaidDiagram(oversized, "dark")).rejects.toThrow(/too large/);
	});

	it("accepts a block exactly at the limit", () => {
		expect(isRenderableDiagram(`x${"y".repeat(MAX_DIAGRAM_CHARS - 1)}`)).toBe(true);
	});
});

// Every source in the first list made the real engine fetch the address.
describe("mayLoadOutsideContent", () => {
	it.each([
		`flowchart TD\n A@{ img: "//example.com/a.png" }`,
		`flowchart TD\n A@{ [img]: "//example.com/a.png" }`,
		`flowchart TD\n A@{ label: &k img, *k : "//example.com/a.png" }`,
		`flowchart TD\n A@{\n  ? img\n  : "//example.com/a.png"\n }`,
		`flowchart TD\n A@{ "im\\x67": "//example.com/a.png" }`,
		`flowchart TD\n A@%%{wrap}%%{ img: "//example.com/a.png" }`,
		`%%{init: {"themeCSS": ".node{background:url(//example.com/a.png)}"}}%%\nflowchart TD\n A --> B`,
		`---\nconfig:\n  fontFamily: "x;background:url(//example.com/a.png)"\n---\nflowchart TD\n A --> B`,
		"stateDiagram-v2\n classDef x background-image:url(//example.com/a.png)\n a:::x --> b",
		`flowchart TD\n A["<img\nsrc='//example.com/a.png'>"]`,
		`flowchart TD\n A["<b style='background:url(//example.com/a.png)'>x</b>"]`,
		`sequenceDiagram\n participant A\n properties A: {"class": "x", "icon": "//example.com/a.png"}`,
		`sequenceDiagram\n participant A\n A->>A: hi; properties\n%% c\nA: {"class": "x", "icon": "//example.com/a.png"}`,
		"sequenceDiagram\n participant A\n details A: user-content-note",
	])("keeps source that fetches from another host as text: %s", (code) => {
		expect(mayLoadOutsideContent(code)).toBe(true);
	});

	it.each([
		`flowchart TD\n A["#lt;img src='//example.com/a.png'#gt;"]`,
		"flowchart TD\n A --> B\n style A background-image:u#114;l(//example.com/a.png)",
		"someNewDiagram\n A --> B",
	])("keeps unfamiliar syntax as text: %s", (code) => {
		expect(mayLoadOutsideContent(code)).toBe(true);
	});

	it.each([
		`%% a note\nflowchart TB\n A["POST https://example.com<br/>fast\\nreply"]:::e <--> B["App icon"]\n classDef e fill:#333,color:#fff;`,
		"classDiagram\n class Shape{\n <<interface>>\n +draw() void\n }\n Shape <|-- Circle",
		"sequenceDiagram\n A->>B: Get order details\n B-->>A: ok",
		`flowchart TD\n A --> B\n click A "https://example.com"`,
	])("draws ordinary diagrams: %s", (code) => {
		expect(mayLoadOutsideContent(code)).toBe(false);
	});
});

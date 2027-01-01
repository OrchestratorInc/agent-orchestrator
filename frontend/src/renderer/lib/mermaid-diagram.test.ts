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

describe("mayLoadOutsideContent", () => {
	it.each([
		`%%{init: {"themeCSS": ".node{background:red}"}}%%\nflowchart TD\n A --> B`,
		"flowchart TD\n A --> B\n style A background-image:url(//example.com/a.png)",
		"flowchart TD\n A --> B\n style A background-image:u#114;l(//example.com/a.png)",
		"flowchart TD\n A --> B\n style A background-image:u\\72l(//example.com/a.png)",
		`flowchart TD\n A["<img src='https://example.com/a.png'>"] --> B`,
		`flowchart TD\n A@{ img: "https://example.com/a.png" }`,
		`flowchart TD\n A@{ [img]: "https://example.com/a.png" }`,
		`flowchart TD\n A@{ ? img\n : "https://example.com/a.png" }`,
		`flowchart TD\n A@{ label: &k icon, *k : "fa:user" }`,
		`flowchart TD\n A --> B\n style A background-image:u%%{wrap}%%rl(//example.com/a.png)`,
	])("flags source that could fetch from another host: %s", (code) => {
		expect(mayLoadOutsideContent(code)).toBe(true);
	});

	it.each([
		`flowchart TB\n A["POST https://example.com<br/>fast\\nreply"]:::e <--> B\n classDef e fill:#333,color:#fff;`,
		"classDiagram\n class Shape{\n <<interface>>\n +draw() void\n }\n Shape <|-- Circle",
		`flowchart TD\n A --> B\n click A "https://example.com"`,
		`%%{init: {"theme": "dark"}}%%\nflowchart TD\n A["App icon"] --> B["img folder"]`,
		"flowchart TD\n A@{ shape: cyl, label: Orders }",
	])("leaves ordinary diagrams alone: %s", (code) => {
		expect(mayLoadOutsideContent(code)).toBe(false);
	});
});

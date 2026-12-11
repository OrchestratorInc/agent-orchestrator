// @vitest-environment node
import { describe, expect, it } from "vitest";
import { renderToHtml } from "@pierre/words";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { createDollarDelimiters, remarkMath } from "./remark-math";

describe("createDollarDelimiters", () => {
	const text = "a \\(x\\) b\n\n    \\(indented\\)\n\n> ~~~\n> \\(quoted\\)\n> ~~~\n\n- `\\(inline\\)` and \\[ y \\]\n\n\\[\nz\n\\]\n\n```ts\n\\(fenced\\)\n```\n\nc \\( w \\)";
	const expected = "a $x$ b\n\n    \\(indented\\)\n\n> ~~~\n> \\(quoted\\)\n> ~~~\n\n- `\\(inline\\)` and $$y$$\n\n$$\nz\n$$\n\n```ts\n\\(fenced\\)\n```\n\nc $w$";

	it("rewrites backslash formulas as dollars, leaving every kind of code alone", () => {
		expect(createDollarDelimiters()(text)).toBe(expected);
	});

	it("gives the same text streamed one character at a time", () => {
		const convert = createDollarDelimiters();
		let out = "";
		for (let end = 1; end <= text.length; end++) out = convert(text.slice(0, end));
		expect(out).toBe(expected);
	});

	it("keeps a one-line display formula a block, inside its container", () => {
		expect(createDollarDelimiters()("\\[w\\]\n\n> - \\[v\\]")).toBe("$$\nw\n$$\n\n> - $$\n>   v\n>   $$");
	});

	it("leaves dollar formulas alone, as Words already reads them the same way", () => {
		const convert = createDollarDelimiters();
		const prose = "The result is $x^2$. Costs $5 and $10, $ w $ or $$ z $$. Cap $20 at https://example.com Budget $15.";
		let out = "";
		for (let end = 1; end <= prose.length; end++) out = convert(prose.slice(0, end));
		expect(out).toBe(prose);
		expect(createDollarDelimiters()(prose)).toBe(prose);
		expect(createDollarDelimiters()("speed 3\\(\\times\\)10 m")).toBe("speed 3$$\\times$$10 m");
		expect(createDollarDelimiters()("`$ x $` and\n\n```sh\necho $ HOME $\n```")).toBe("`$ x $` and\n\n```sh\necho $ HOME $\n```");
	});

	it("keeps an open display formula open", () => {
		expect(createDollarDelimiters()("\\[\nE = m")).toBe("$$\nE = m");
	});

	it("fences a display formula with a blank line, since Words ends a $$ block there", () => {
		const text = "$$\n\nx^2\n$$\n\n> $$\n>\n> y\n> $$\n\n\\[\na\n\nb\n\\]\n\n$$\nz\n\n";
		const expected = "```math\n\nx^2\n```\n\n> ```math\n> \n> y\n> ```\n\n```math\na\n\nb\n```\n\n```math\nz\n";
		const convert = createDollarDelimiters();
		let out = "";
		for (let end = 1; end <= text.length; end++) out = convert(text.slice(0, end));
		expect(out).toBe(expected);
		expect(createDollarDelimiters()(text)).toBe(expected);
	});
});

const parser = unified().use(remarkParse).use(remarkMath);

function formulas(markdown: string): string[] {
	const out: string[] = [];
	const walk = (node: Nodes) => {
		if (node.type === "inlineMath" || node.type === "math") out.push(node.value);
		if ("children" in node) for (const child of node.children) walk(child);
	};
	walk(parser.parse(markdown));
	return out;
}

function wordsFormulas(markdown: string): string[] {
	const html = new TextDecoder().decode(renderToHtml(markdown, { math: true }));
	return [...html.matchAll(/<svg[^>]*aria-label="([^"]*)"/g)].map((match) =>
		match[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&"),
	);
}

describe("remarkMath single-dollar rule", () => {
	const reported = "LIVE on server (12:00, cap $20) at https://example.com. Tester gate running → W1 sets MAX_PODS=8 + CREATE_WAIT_MIN=30 → tell USER (clips at /tmp/user_test_clips/). Budget $15 (2.42 spent)";

	const cases: [string, string[]][] = [
		[reported, []],
		["cap $20 at https://example.com ... Budget $15", []],
		["$5 and $10", []],
		["costs $3.50", []],
		["between $5-$10, $5/$10 or $5,$10", []],
		["Prices: $1,000 vs $2,000.", []],
		["$ 5 and $ 10", []],
		["5 $ et 10 $", []],
		["$ x^2 $", []],
		["$\u00a0x$ and $x\u3000$", []],
		["$x$5", []],
		["$x\\$", []],
		["$a\n$", []],
		["\\$5 and \\$10", []],
		["`$x$` and `$5 and $10`", []],
		["```sh\necho $HOME $PATH\n```", []],
		["US$5 and $y$", ["y"]],
		["$x $y$", ["y"]],
		["\\$5 and $x$", ["x"]],
		["$\\$5$", ["\\$5"]],
		["$x\\\\$", ["x\\\\"]],
		["$x^2$", ["x^2"]],
		["$a_b$ and $a_{ij}$", ["a_b", "a_{ij}"]],
		["$2^{10}$ and $3x+1$", ["2^{10}", "3x+1"]],
		["the $n$th and $n$-th, ($x$), $x$. and a$x$b", ["n", "n", "x", "x", "x"]],
		["$a\nb$", ["a\nb"]],
		["$x$$", ["x"]],
		["$a$$b$", ["a", "b"]],
		["$a$$$b$", ["a"]],
		["a$$b$", []],
		["$$E=mc^2$$", ["E=mc^2"]],
		["$$\nE=mc^2\n$$", ["E=mc^2"]],
		["\\(x^2\\) and \\[y\\]", ["x^2", "y"]],
	];

	it.each(cases)("reads %j as %j", (markdown, expected) => {
		expect(formulas(markdown)).toEqual(expected);
	});

	it.each(cases.filter(([markdown]) => !markdown.includes("\\(")))("agrees with the streaming renderer on %j", (markdown) => {
		expect(formulas(markdown).map((tex) => tex.trimEnd())).toEqual(wordsFormulas(markdown).map((tex) => tex.trimEnd()));
	});

	it("keeps the reported plan item's link and underscores as text", () => {
		const tree = parser.parse(reported);
		const kinds: string[] = [];
		const walk = (node: Nodes) => {
			kinds.push(node.type);
			if ("children" in node) for (const child of node.children) walk(child);
		};
		walk(tree);
		expect(kinds).not.toContain("inlineMath");
		expect(JSON.stringify(tree)).toContain("MAX_PODS=8 + CREATE_WAIT_MIN=30");
	});
});

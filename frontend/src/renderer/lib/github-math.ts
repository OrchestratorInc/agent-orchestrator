import type { Parent, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);
const LITERAL = new Set(["code", "inlineCode", "html", "link", "image", "definition"]);

/** The source with its code, HTML and links blanked out, at the same offsets. */
function prose(source: string): string {
	let text = source;
	const blank = (node: Parent | Root["children"][number]) => {
		if (LITERAL.has(node.type)) {
			const start = node.position!.start.offset!;
			const end = node.position!.end.offset!;
			text = text.slice(0, start) + "\0".repeat(end - start) + text.slice(end);
		} else if ("children" in node) node.children.forEach(blank);
	};
	blank(parser.parse(source));
	return text;
}

const FORMULA = /^([ \t>]*)\$\$(?!\$)([^\0$]*(?:\$(?!\$)[^\0$]*)*)\$\$[ \t]*$|\$\$([^$\n\0`]+)\$\$|(?<![\w$\\])\$(?![\s$])((?:[^$\n\0\\`]|\\[^\n\0`])+)(?<!\s)\$(?![\w$])/gm;

/**
 * GitHub's dollar formulas, rewritten as the code forms it also accepts (a math
 * fence and $`…`$), so Markdown leaves their TeX alone. By GitHub's rule a
 * formula touches its dollars and no word touches them from outside, so
 * "$5 and $10" stays money. That rule is why this does not use `remarkMath`.
 */
export function githubMath(source: string): string {
	if (!source.includes("$")) return source;
	let out = "";
	let at = 0;
	for (const match of prose(source).matchAll(FORMULA)) {
		const [raw, indent, block, double, single] = match;
		out += source.slice(at, match.index) + (block === undefined
			? `$\`${double ?? single}\`$`
			: `${indent}\`\`\`math\n${/^\r?\n/.test(block) ? "" : indent}${block.replace(/^\r?\n|\r?\n[ \t>]*$/g, "")}\n${indent}\`\`\``);
		at = match.index + raw.length;
	}
	return out + source.slice(at);
}

/** Marks $`…`$ as a formula, with the class a math fence has. */
export function remarkGitHubMath() {
	const mark = (parent: Parent) => parent.children.forEach((child, index) => {
		if ("children" in child) mark(child);
		const before = parent.children[index - 1];
		const after = parent.children[index + 1];
		if (child.type !== "inlineCode" || before?.type !== "text" || after?.type !== "text") return;
		if (!before.value.endsWith("$") || !after.value.startsWith("$")) return;
		before.value = before.value.slice(0, -1);
		after.value = after.value.slice(1);
		child.data = { hProperties: { className: ["language-math"] } };
	});
	return (tree: Root) => mark(tree);
}

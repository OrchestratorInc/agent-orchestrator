/**
 * Turns a literal `<br>` tag into a markdown line break.
 *
 * Agents write `<br>` inside table cells because GFM tables have no other way to
 * break a line within a cell. Chat markdown escapes raw HTML (no `rehype-raw`), so
 * without this the tag showed as literal text. Only the exact void tag — `<br>`,
 * `<br/>`, `<br />`, any case — is converted, and it becomes an mdast `break`
 * node rather than HTML, so the no-raw-HTML property is unchanged: every other
 * HTML node is still escaped.
 */

interface MdNode {
	type: string;
	value?: string;
	children?: MdNode[];
}

const BR_TAG = /^<br\s*\/?>$/i;

function convert(node: MdNode): void {
	if (!node.children) return;
	node.children = node.children.map((child) => {
		if (child.type === "html" && typeof child.value === "string" && BR_TAG.test(child.value.trim())) {
			return { type: "break" };
		}
		convert(child);
		return child;
	});
}

export function remarkHtmlBreaks() {
	return (tree: MdNode) => {
		convert(tree);
	};
}

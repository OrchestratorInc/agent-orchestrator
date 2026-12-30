/**
 * Turns a literal `<br>` tag into a markdown line break.
 *
 * Agents write `<br>` inside table cells because GFM tables have no other way to
 * break a line within a cell. Chat markdown escapes raw HTML (no `rehype-raw`), so
 * without this the tag showed as literal text. Only the exact void tag — `<br>`,
 * `<br/>`, `<br />`, any case — is converted, and it becomes an mdast `break`
 * node rather than HTML, so the no-raw-HTML property is unchanged: every other
 * HTML node is still escaped.
 *
 * Only inline tags are converted. A `<br>` alone on its line is an HTML block and
 * stays literal, like every other HTML block.
 *
 * Chat find (`findBlocks` in lib/chat-find.ts, and the daemon's find_text.go)
 * and the daemon's excerpt check (excerpt_selection.go) count the converted tag
 * as the break it renders as; change them together.
 */

interface MdNode {
	type: string;
	value?: string;
	children?: MdNode[];
}

const BR_TAG = /^<br\s*\/?>$/i;

/** Whether an inline `html` node's value is a bare `<br>` this plugin turns into a line break. */
export const isBareBreakTag = (value: string): boolean => BR_TAG.test(value);

/** Parents whose children are flow content, where an `html` node is an HTML block. */
const FLOW_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

/** Whether an `html` child of this node type is an HTML block, which stays literal. */
export const isFlowParent = (type: string): boolean => FLOW_PARENTS.has(type);

function convert(node: MdNode): void {
	if (!node.children) return;
	const inline = !isFlowParent(node.type);
	node.children = node.children.map((child) => {
		if (inline && child.type === "html" && typeof child.value === "string" && isBareBreakTag(child.value)) {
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

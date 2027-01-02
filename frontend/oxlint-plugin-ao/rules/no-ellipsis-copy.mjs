/** DESIGN.md "Copy": loading, working and menu labels are said plainly, without "…" or "...". */
export const ELLIPSIS = /…|\.\.\./u;

export const ELLIPSIS_MESSAGE =
	"Copy has an ellipsis (… or ...). Say it plainly: \"Loading pull request\", not \"Loading pull request…\" (DESIGN.md, Copy). Cut text with CSS `truncate`; a real exception takes `oxlint-disable-next-line ao/no-ellipsis-copy -- <why>`.";

const NOT_COPY = new Set(["className", "class", "style", "key", "ref", "id", "href", "src", "srcSet", "type", "role", "htmlFor", "name", "rel", "target", "d", "viewBox", "xmlns", "pattern", "accept", "lang", "dir", "form"]);

export function isCopyAttribute(name) {
	return !NOT_COPY.has(name) && !name.startsWith("data-");
}

/** The string pieces of an expression that reach the screen as they are. */
export function copyStrings(node, out = []) {
	if (!node) return out;
	switch (node.type) {
		case "Literal":
			if (typeof node.value === "string") out.push({ node, text: node.value });
			break;
		case "TemplateLiteral":
			for (const quasi of node.quasis) out.push({ node: quasi, text: quasi.value.cooked ?? quasi.value.raw });
			for (const expression of node.expressions) copyStrings(expression, out);
			break;
		case "ConditionalExpression":
			copyStrings(node.consequent, out);
			copyStrings(node.alternate, out);
			break;
		case "LogicalExpression":
			copyStrings(node.left, out);
			copyStrings(node.right, out);
			break;
		case "BinaryExpression":
			if (node.operator === "+") {
				copyStrings(node.left, out);
				copyStrings(node.right, out);
			}
			break;
		case "JSXExpressionContainer":
		case "ParenthesizedExpression":
		case "TSAsExpression":
			copyStrings(node.expression, out);
			break;
	}
	return out;
}

const isTranslate = (callee) =>
	(callee.type === "Identifier" && callee.name === "t") ||
	(callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier" && callee.property.name === "t");

export default {
	meta: { type: "problem", docs: { description: "Disallow ellipses in user-facing JSX copy." } },
	create(context) {
		const check = (pieces) => {
			for (const { node, text } of pieces) if (ELLIPSIS.test(text)) context.report({ node, message: ELLIPSIS_MESSAGE });
		};
		return {
			JSXText(node) {
				if (ELLIPSIS.test(node.value)) context.report({ node, message: ELLIPSIS_MESSAGE });
			},
			JSXAttribute(node) {
				const name = node.name.type === "JSXNamespacedName" ? `${node.name.namespace.name}:${node.name.name.name}` : node.name.name;
				if (isCopyAttribute(name)) check(copyStrings(node.value));
			},
			JSXExpressionContainer(node) {
				if (node.parent?.type === "JSXElement" || node.parent?.type === "JSXFragment") check(copyStrings(node.expression));
			},
			CallExpression(node) {
				if (!isTranslate(node.callee)) return;
				const options = node.arguments[1];
				if (options?.type !== "ObjectExpression") return check(copyStrings(options));
				for (const property of options.properties) {
					if (property.type === "Property" && !property.computed && property.key.type === "Identifier" && property.key.name === "defaultValue") check(copyStrings(property.value));
				}
			},
		};
	},
};

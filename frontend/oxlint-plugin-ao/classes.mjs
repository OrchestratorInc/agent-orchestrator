// Class lists reach the DOM through className, cn(), cva() and plain constants,
// so the class rules read every string literal and template chunk and split it
// on whitespace. A token is a Tailwind class: variants, then the utility.

/** Split a token into its variants and its utility, ignoring ":" inside [...] and (...). */
export function parseClass(token) {
	const parts = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < token.length; index++) {
		const char = token[index];
		if (char === "[" || char === "(") depth++;
		else if ((char === "]" || char === ")") && depth > 0) depth--;
		else if (char === ":" && depth === 0) {
			parts.push(token.slice(start, index));
			start = index + 1;
		}
	}
	const utility = token.slice(start).replace(/^!|!$/g, "");
	return { variants: parts, utility };
}

export function classTokens(text) {
	return text.split(/\s+/u).filter(Boolean);
}

/**
 * Build a rule that reports each class token for which `check` returns a message.
 * `check` receives `{ token, variants, utility }`.
 */
export function classRule(description, check) {
	return {
		meta: { type: "problem", docs: { description } },
		create(context) {
			const scan = (node, text) => {
				if (typeof text !== "string" || text.length === 0) return;
				for (const token of classTokens(text)) {
					const message = check({ token, ...parseClass(token) });
					if (message) context.report({ node, message });
				}
			};
			return {
				Literal(node) {
					scan(node, node.value);
				},
				TemplateElement(node) {
					scan(node, node.value.cooked ?? node.value.raw);
				},
			};
		},
	};
}

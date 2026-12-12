// Only suppressions a tool here honours: Oxlint's and TypeScript's. ESLint does not
// run in this repo, so an eslint-disable comment suppresses nothing.
const LINT_DISABLE = /^\s*oxlint-disable(?:-next-line|-line)?(?:\s|$)/u;
const TS_DIRECTIVE = /^\s*@ts-(?:expect-error|ignore|nocheck)\b(.*)$/su;

/** Every lint or type-checker suppression says why, so the next reader can judge it. */
export function suppressionMessage(text) {
	if (LINT_DISABLE.test(text)) {
		const reason = text.split(/\s--\s/u)[1];
		if (!reason || reason.trim().length === 0) {
			return "Say why after the rule list: `oxlint-disable-next-line <rule> -- <why>`. A suppression without a reason cannot be reviewed.";
		}
		return null;
	}
	const directive = TS_DIRECTIVE.exec(text);
	if (directive && directive[1].replace(/^[\s:-]+/u, "").trim().length === 0) {
		return "Say why after the directive: `@ts-expect-error <why>`. A suppression without a reason cannot be reviewed.";
	}
	return null;
}

export default {
	meta: { type: "problem", docs: { description: "Require a reason on every lint or type-checker suppression." } },
	create(context) {
		return {
			Program(node) {
				for (const comment of context.sourceCode.getAllComments()) {
					const message = suppressionMessage(comment.value);
					if (message) context.report({ node: comment, message });
				}
			},
		};
	},
};

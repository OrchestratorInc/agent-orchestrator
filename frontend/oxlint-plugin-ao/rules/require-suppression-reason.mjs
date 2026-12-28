// Oxlint honours eslint-disable as well as oxlint-disable. An eslint-disable
// naming only rules Oxlint does not run here (react-hooks/...) suppresses nothing.
const LINT_DISABLE = /^\s*(oxlint|eslint)-disable(?:-next-line|-line)?(?:\s|$)(.*)$/su;
const DESIGN_RULE = /^(?:eslint\/)?(?:(?:ao|shadcn)\/|no-restricted-imports$)/u;
const TS_DIRECTIVE = /^\s*@ts-(?:expect-error|ignore|nocheck)\b(.*)$/su;

/** Every lint or type-checker suppression says why, so the next reader can judge it. */
export function suppressionMessage(text) {
	const disable = LINT_DISABLE.exec(text);
	if (disable) {
		const [ruleList, reason] = disable[2].split(/(?:^|\s)--(?:\s|$)/u);
		const rules = ruleList.split(/[\s,]+/u).filter(Boolean);
		if (disable[1] === "eslint" && rules.length > 0 && !rules.some((rule) => DESIGN_RULE.test(rule))) return null;
		if (!reason || reason.trim().length === 0) {
			return "Say why after the rule list: `oxlint-disable-next-line <rule> -- <why>` (or eslint-disable…). A suppression without a reason cannot be reviewed.";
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

// Orchestrator's design rules for the renderer, run by Oxlint beside @shadcn/lint
// (see frontend/.oxlintrc.json and DESIGN.md "Hard rules, checked by CI").
// Every rule is an error or off; a legacy file is listed in .oxlintrc.json
// until its follow-up fixes it.
import motionTokens from "./rules/motion-tokens.mjs";
import noDecorativeGradient from "./rules/no-decorative-gradient.mjs";
import noEllipsisCopy from "./rules/no-ellipsis-copy.mjs";
import noHoverMotion from "./rules/no-hover-motion.mjs";
import noMisalignedInlineChip from "./rules/no-misaligned-inline-chip.mjs";
import noRawButton from "./rules/no-raw-button.mjs";
import noUndeclaredPackage from "./rules/no-undeclared-package.mjs";
import noUnscopedHas from "./rules/no-unscoped-has.mjs";
import noUppercaseLabels from "./rules/no-uppercase-labels.mjs";
import requireConcentricRowAction from "./rules/require-concentric-row-action.mjs";
import requireSuppressionReason from "./rules/require-suppression-reason.mjs";

export default {
	meta: { name: "ao" },
	rules: {
		"motion-tokens": motionTokens,
		"no-decorative-gradient": noDecorativeGradient,
		"no-ellipsis-copy": noEllipsisCopy,
		"no-hover-motion": noHoverMotion,
		"no-misaligned-inline-chip": noMisalignedInlineChip,
		"no-raw-button": noRawButton,
		"no-undeclared-package": noUndeclaredPackage,
		"no-unscoped-has": noUnscopedHas,
		"no-uppercase-labels": noUppercaseLabels,
		"require-concentric-row-action": requireConcentricRowAction,
		"require-suppression-reason": requireSuppressionReason,
	},
};

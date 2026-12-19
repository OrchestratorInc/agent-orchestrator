import { classTokens, parseClass } from "../classes.mjs";

const CHIP_COMPONENTS = new Set(["ComposerChip", "MentionChip"]);
const CHIP_CLASS_CONSTANTS = new Set(["COMPOSER_CHIP_CLASS", "PULL_REQUEST_CHIP_CLASS"]);
const NON_BASELINE_ALIGN = new Set([
	"align-middle",
	"align-top",
	"align-bottom",
	"align-text-top",
	"align-text-bottom",
	"align-sub",
	"align-super",
]);

const MESSAGE =
	"Inline baseline-aligned chips must use vertical-align: baseline (the default), not align-middle or another align-* override: align-middle aligns to baseline + half x-height and shifts the chip below the text ink center.";

function isNonBaselineAlign(utility) {
	return NON_BASELINE_ALIGN.has(utility) || /^align-\[.+\]$/u.test(utility);
}

function utilitiesOf(text) {
	if (typeof text !== "string" || text.length === 0) return [];
	return classTokens(text).map((token) => parseClass(token).utility);
}

export function inlineBaselineAlignMessage(text) {
	const utilities = utilitiesOf(text);
	if (utilities.includes("items-baseline") && utilities.includes("align-middle")) {
		return MESSAGE;
	}
	return null;
}

export function chipAlignOverrideMessage(text) {
	const utilities = utilitiesOf(text);
	if (utilities.some(isNonBaselineAlign)) {
		return MESSAGE;
	}
	return null;
}

function isChipClassRef(node) {
	if (!node) return false;
	if (node.type === "Identifier") return CHIP_CLASS_CONSTANTS.has(node.name);
	if (node.type === "CallExpression" && node.callee.type === "Identifier") {
		return node.callee.name === "composerChipClass";
	}
	return false;
}

function collectStrings(node, out = []) {
	if (!node) return out;
	switch (node.type) {
		case "Literal":
			if (typeof node.value === "string") out.push({ node, text: node.value });
			break;
		case "TemplateLiteral":
			for (const quasi of node.quasis) {
				out.push({ node: quasi, text: quasi.value.cooked ?? quasi.value.raw });
			}
			for (const expr of node.expressions) collectStrings(expr, out);
			break;
		case "JSXExpressionContainer":
			collectStrings(node.expression, out);
			break;
		case "LogicalExpression":
			collectStrings(node.left, out);
			collectStrings(node.right, out);
			break;
		case "ConditionalExpression":
			collectStrings(node.consequent, out);
			collectStrings(node.alternate, out);
			break;
		case "ArrayExpression":
			for (const element of node.elements) collectStrings(element, out);
			break;
		case "CallExpression":
			if (node.callee.type === "Identifier" && node.callee.name === "cn") {
				for (const arg of node.arguments) collectStrings(arg, out);
			}
			break;
	}
	return out;
}

export default {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow align-middle on items-baseline inline elements and non-baseline align-* overrides on composer/PR/mention chips.",
		},
	},
	create(context) {
		const reported = new WeakSet();
		const reportOnce = (node, message) => {
			if (!message || reported.has(node)) return;
			reported.add(node);
			context.report({ node, message });
		};

		return {
			Literal(node) {
				if (typeof node.value !== "string") return;
				reportOnce(node, inlineBaselineAlignMessage(node.value));
			},
			TemplateLiteral(node) {
				const quasis = node.quasis.map((quasi) => ({ node: quasi, text: quasi.value.cooked ?? quasi.value.raw }));
				const hasItemsBaseline = quasis.some((entry) => utilitiesOf(entry.text).includes("items-baseline"));
				if (!hasItemsBaseline) return;
				for (const entry of quasis) {
					if (utilitiesOf(entry.text).includes("align-middle")) {
						reportOnce(entry.node, MESSAGE);
					}
				}
			},
			JSXOpeningElement(node) {
				if (node.name.type !== "JSXIdentifier" || !CHIP_COMPONENTS.has(node.name.name)) return;
				const classAttr = node.attributes.find(
					(attr) => attr.type === "JSXAttribute" && attr.name.type === "JSXIdentifier" && attr.name.name === "className",
				);
				if (!classAttr?.value) return;
				for (const entry of collectStrings(classAttr.value)) {
					reportOnce(entry.node, chipAlignOverrideMessage(entry.text));
				}
			},
			CallExpression(node) {
				if (node.callee.type !== "Identifier" || node.callee.name !== "cn") return;
				if (node.arguments.some(isChipClassRef)) {
					for (const arg of node.arguments) {
						for (const entry of collectStrings(arg)) {
							reportOnce(entry.node, chipAlignOverrideMessage(entry.text));
						}
					}
					return;
				}
				const perArg = node.arguments.map((arg) => collectStrings(arg));
				const baselineArgIndexes = new Set();
				perArg.forEach((entries, index) => {
					if (entries.some((entry) => utilitiesOf(entry.text).includes("items-baseline"))) {
						baselineArgIndexes.add(index);
					}
				});
				if (baselineArgIndexes.size === 0) return;
				perArg.forEach((entries, index) => {
					const otherHasBaseline = baselineArgIndexes.size > (baselineArgIndexes.has(index) ? 1 : 0);
					if (!otherHasBaseline) return;
					for (const entry of entries) {
						if (utilitiesOf(entry.text).includes("align-middle")) {
							reportOnce(entry.node, MESSAGE);
						}
					}
				});
			},
		};
	},
};

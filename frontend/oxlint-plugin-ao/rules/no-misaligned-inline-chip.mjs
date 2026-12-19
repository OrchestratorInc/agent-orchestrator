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
	return NON_BASELINE_ALIGN.has(utility) || /^align-(?:\[.+\]|\(.+\))$/u.test(utility);
}

function targetsDescendant(variants) {
	return variants.some((variant) => variant === "*" || variant === "**" || /^\[&[\s_>+~]/u.test(variant));
}

function selfUtilitiesOf(text) {
	if (typeof text !== "string" || text.length === 0) return [];
	const utilities = [];
	for (const token of classTokens(text)) {
		const { variants, utility } = parseClass(token);
		if (!targetsDescendant(variants)) utilities.push(utility);
	}
	return utilities;
}

export function inlineBaselineAlignMessage(text) {
	const utilities = selfUtilitiesOf(text);
	if (utilities.includes("items-baseline") && utilities.includes("align-middle")) {
		return MESSAGE;
	}
	return null;
}

export function chipAlignOverrideMessage(text) {
	const utilities = selfUtilitiesOf(text);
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

/** Collects strings reachable from `node`, split into unconditional (`always`) and guarded (`maybe`). */
function collectStrings(node) {
	const result = { always: [], maybe: [] };
	if (!node) return result;
	const merge = (child, conditional) => {
		if (conditional) {
			result.maybe.push(...child.always, ...child.maybe);
		} else {
			result.always.push(...child.always);
			result.maybe.push(...child.maybe);
		}
	};
	switch (node.type) {
		case "Literal":
			if (typeof node.value === "string") result.always.push({ node, text: node.value });
			break;
		case "TemplateLiteral":
			for (const quasi of node.quasis) {
				result.always.push({ node: quasi, text: quasi.value.cooked ?? quasi.value.raw });
			}
			for (const expr of node.expressions) merge(collectStrings(expr), false);
			break;
		case "JSXExpressionContainer":
			merge(collectStrings(node.expression), false);
			break;
		case "LogicalExpression":
			merge(collectStrings(node.left), true);
			merge(collectStrings(node.right), true);
			break;
		case "ConditionalExpression":
			merge(collectStrings(node.consequent), true);
			merge(collectStrings(node.alternate), true);
			break;
		case "ArrayExpression":
			for (const element of node.elements) merge(collectStrings(element), false);
			break;
		case "CallExpression":
			if (node.callee.type === "Identifier" && node.callee.name === "cn") {
				for (const arg of node.arguments) merge(collectStrings(arg), false);
			}
			break;
	}
	return result;
}

function checkCoexisting(collected, reportOnce) {
	const all = [...collected.always, ...collected.maybe];
	const alwaysHasBaseline = collected.always.some((entry) => selfUtilitiesOf(entry.text).includes("items-baseline"));
	const alwaysHasMiddle = collected.always.some((entry) => selfUtilitiesOf(entry.text).includes("align-middle"));
	if (!alwaysHasBaseline && !alwaysHasMiddle) return;
	const anyHasBaseline = alwaysHasBaseline || collected.maybe.some((entry) => selfUtilitiesOf(entry.text).includes("items-baseline"));
	if (!anyHasBaseline) return;
	for (const entry of all) {
		if (selfUtilitiesOf(entry.text).includes("align-middle")) {
			reportOnce(entry.node, MESSAGE);
		}
	}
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
				checkCoexisting(collectStrings(node), reportOnce);
			},
			ArrayExpression(node) {
				checkCoexisting(collectStrings(node), reportOnce);
			},
			JSXOpeningElement(node) {
				if (node.name.type !== "JSXIdentifier" || !CHIP_COMPONENTS.has(node.name.name)) return;
				const classAttr = node.attributes.find(
					(attr) => attr.type === "JSXAttribute" && attr.name.type === "JSXIdentifier" && attr.name.name === "className",
				);
				if (!classAttr?.value) return;
				const collected = collectStrings(classAttr.value);
				for (const entry of [...collected.always, ...collected.maybe]) {
					reportOnce(entry.node, chipAlignOverrideMessage(entry.text));
				}
			},
			CallExpression(node) {
				if (node.callee.type !== "Identifier" || node.callee.name !== "cn") return;
				const collected = collectStrings(node);
				if (node.arguments.some(isChipClassRef)) {
					for (const entry of [...collected.always, ...collected.maybe]) {
						reportOnce(entry.node, chipAlignOverrideMessage(entry.text));
					}
					return;
				}
				checkCoexisting(collected, reportOnce);
			},
		};
	},
};

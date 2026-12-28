import { classTokens, parseClass } from "../classes.mjs";

const COMPACT_ICON_BOX_UTILITIES = new Set(["size-5", "size-6", "size-control-xs", "size-control-sm"]);
const CONCENTRIC_ROW_ACTION_CLASSES = new Set(["sidebar-icon-action", "notification-row-clear"]);
const NESTED_RADIUS_UTILITIES = new Set(["rounded-xs", "rounded-sm", "rounded-md", "rounded-(--radius-control-nested)"]);
const SIDEBAR_FILE_PATTERN = /(?:^|[\\/])Sidebar[^\\/]*\.tsx$/u;

export const SIDEBAR_ICON_ACTION_MESSAGE =
	"Compact sidebar icon actions must include `sidebar-icon-action` so their border radius stays concentric with their row (`calc(var(--radius-control) - var(--space-1))`, not a circle from `--radius-control`).";

export const NAV_ROW_BUTTON_MESSAGE =
	"A Button inside a NavRowHighlight row must use a concentric corner radius (`sidebar-icon-action` in the sidebar, or a nested radius smaller than the row's `rounded-lg`), not the default `--radius-control`.";

function isUnconditionalToken(token, predicate) {
	const { variants, utility } = parseClass(token);
	return variants.length === 0 && predicate(utility);
}

function isNestedRadiusUtility(utility) {
	return (
		CONCENTRIC_ROW_ACTION_CLASSES.has(utility) ||
		NESTED_RADIUS_UTILITIES.has(utility) ||
		/^rounded-\[calc\(.+\)\]$/u.test(utility)
	);
}

function hasSidebarIconAction(tokens) {
	for (const token of tokens) {
		if (isUnconditionalToken(token, (utility) => utility === "sidebar-icon-action")) return true;
	}
	return false;
}

function hasCompactIconBox(tokens) {
	for (const token of tokens) {
		if (isUnconditionalToken(token, (utility) => COMPACT_ICON_BOX_UTILITIES.has(utility))) return true;
	}
	return false;
}

function hasConcentricRadius(tokens) {
	for (const token of tokens) {
		if (isUnconditionalToken(token, isNestedRadiusUtility)) return true;
	}
	return false;
}

export function checkRowActionClasses({
	alwaysTokens,
	anyTokens = alwaysTokens,
	inNavRow = false,
	isSidebar = false,
	size = null,
	variant = null,
	shape = null,
}) {
	if (variant === "link" || shape === "pill" || shape === "pin") return null;
	const always = new Set(alwaysTokens);
	const any = new Set(anyTokens);
	const compactIconBox = size === "icon-xs" || (size === "none" && hasCompactIconBox(any));
	if (isSidebar && compactIconBox) {
		return hasSidebarIconAction(always) ? null : SIDEBAR_ICON_ACTION_MESSAGE;
	}
	if (inNavRow) {
		return hasConcentricRadius(always) ? null : NAV_ROW_BUTTON_MESSAGE;
	}
	return null;
}

function isBoundaryExpr(node, side) {
	if (!node) return false;
	if (node.type === "Literal" && typeof node.value === "string") {
		if (node.value === "") return true;
		return side === "start" ? /^\s/u.test(node.value) : /\s$/u.test(node.value);
	}
	if (node.type === "ConditionalExpression") {
		return isBoundaryExpr(node.consequent, side) && isBoundaryExpr(node.alternate, side);
	}
	return false;
}

function completeQuasiText(text, index, quasis, expressions) {
	let result = text;
	if (index > 0 && result.length > 0 && !/^\s/u.test(result) && !isBoundaryExpr(expressions[index - 1], "end")) {
		result = result.replace(/^\S+/u, "");
	}
	if (index < quasis.length - 1 && result.length > 0 && !/\s$/u.test(result) && !isBoundaryExpr(expressions[index], "start")) {
		result = result.replace(/\S+$/u, "");
	}
	return result;
}

function emptyCollected() {
	return { always: new Set(), any: new Set(), refs: new Set() };
}

function addTokens(target, text, unconditional) {
	for (const token of classTokens(text)) {
		target.any.add(token);
		if (unconditional) target.always.add(token);
	}
}

function mergeCollected(target, child, unconditional) {
	for (const token of child.any) target.any.add(token);
	for (const ref of child.refs) target.refs.add(ref);
	if (unconditional) {
		for (const token of child.always) target.always.add(token);
	}
}

function collectClasses(node, bindings, seen = new Set()) {
	const result = emptyCollected();
	if (!node) return result;
	switch (node.type) {
		case "Literal":
			if (typeof node.value === "string") addTokens(result, node.value, true);
			break;
		case "TemplateLiteral":
			for (let index = 0; index < node.quasis.length; index++) {
				const quasi = node.quasis[index];
				const raw = quasi.value.cooked ?? quasi.value.raw;
				const text = completeQuasiText(raw, index, node.quasis, node.expressions);
				if (text.length > 0) addTokens(result, text, true);
			}
			for (const expr of node.expressions) mergeCollected(result, collectClasses(expr, bindings, seen), true);
			break;
		case "JSXExpressionContainer":
			mergeCollected(result, collectClasses(node.expression, bindings, seen), true);
			break;
		case "Identifier":
			result.refs.add(node.name);
			if (bindings.has(node.name) && !seen.has(node.name)) {
				seen.add(node.name);
				mergeCollected(result, collectClasses(bindings.get(node.name), bindings, seen), true);
				seen.delete(node.name);
			}
			break;
		case "CallExpression":
			if (node.callee.type === "Identifier" && (node.callee.name === "cn" || node.callee.name === "clsx" || node.callee.name === "twMerge")) {
				for (const arg of node.arguments) mergeCollected(result, collectClasses(arg, bindings, seen), true);
			}
			break;
		case "ArrayExpression":
			for (const element of node.elements) mergeCollected(result, collectClasses(element, bindings, seen), true);
			break;
		case "LogicalExpression":
			mergeCollected(result, collectClasses(node.left, bindings, seen), false);
			mergeCollected(result, collectClasses(node.right, bindings, seen), false);
			break;
		case "ConditionalExpression": {
			const consequent = collectClasses(node.consequent, bindings, seen);
			const alternate = collectClasses(node.alternate, bindings, seen);
			mergeCollected(result, consequent, false);
			mergeCollected(result, alternate, false);
			for (const token of consequent.always) {
				if (alternate.always.has(token)) result.always.add(token);
			}
			break;
		}
		case "BinaryExpression":
			if (node.operator === "+") {
				mergeCollected(result, collectClasses(node.left, bindings, seen), true);
				mergeCollected(result, collectClasses(node.right, bindings, seen), true);
			}
			break;
	}
	return result;
}

function jsxAttr(openingElement, name) {
	return openingElement.attributes.find(
		(attr) => attr.type === "JSXAttribute" && attr.name.type === "JSXIdentifier" && attr.name.name === name,
	);
}

function stringAttrValue(openingElement, name) {
	const attr = jsxAttr(openingElement, name);
	if (!attr?.value) return null;
	if (attr.value.type === "Literal" && typeof attr.value.value === "string") return attr.value.value;
	if (
		attr.value.type === "JSXExpressionContainer" &&
		attr.value.expression.type === "Literal" &&
		typeof attr.value.expression.value === "string"
	) {
		return attr.value.expression.value;
	}
	return null;
}

function exprRendersNavRowHighlight(node) {
	if (!node) return false;
	if (node.type === "JSXElement") {
		return node.openingElement.name.type === "JSXIdentifier" && node.openingElement.name.name === "NavRowHighlight";
	}
	if (node.type === "JSXExpressionContainer") return exprRendersNavRowHighlight(node.expression);
	if (node.type === "ConditionalExpression") {
		return exprRendersNavRowHighlight(node.consequent) || exprRendersNavRowHighlight(node.alternate);
	}
	if (node.type === "LogicalExpression") {
		return exprRendersNavRowHighlight(node.left) || exprRendersNavRowHighlight(node.right);
	}
	return false;
}

function isNavRowHost(jsxElement, bindings) {
	if (jsxElement.children.some(exprRendersNavRowHighlight)) return true;
	const classAttr = jsxAttr(jsxElement.openingElement, "className");
	if (!classAttr?.value) return false;
	const collected = collectClasses(classAttr.value, bindings);
	if (collected.refs.has("NAV_ROW_HIGHLIGHT_HOST_CLASS")) return true;
	for (const token of collected.any) {
		if (parseClass(token).utility === "group/nav-row") return true;
	}
	return false;
}

export default {
	meta: {
		type: "problem",
		docs: {
			description: "Require compact sidebar icon actions and Buttons inside NavRowHighlight rows to use a concentric corner radius.",
		},
	},
	create(context) {
		const isSidebarFile = SIDEBAR_FILE_PATTERN.test(context.filename ?? "");
		const topLevelBindings = new Map();
		const allBindings = new Map();
		const bindingCounts = new Map();
		const jsxStack = [];
		const buttons = [];

		const recordTopLevel = (declaration) => {
			if (!declaration || declaration.type !== "VariableDeclaration") return;
			for (const declarator of declaration.declarations) {
				if (declarator.id.type === "Identifier" && declarator.init) {
					topLevelBindings.set(declarator.id.name, declarator.init);
				}
			}
		};

		return {
			Program(program) {
				for (const statement of program.body) {
					if (statement.type === "VariableDeclaration") recordTopLevel(statement);
					else if (statement.type === "ExportNamedDeclaration") recordTopLevel(statement.declaration);
				}
			},
			VariableDeclarator(node) {
				if (node.id.type !== "Identifier" || !node.init) return;
				const name = node.id.name;
				bindingCounts.set(name, (bindingCounts.get(name) ?? 0) + 1);
				allBindings.set(name, node.init);
			},
			JSXElement(node) {
				const opening = node.openingElement;
				if (opening.name.type === "JSXIdentifier" && opening.name.name === "Button") {
					buttons.push({ opening, ancestors: [...jsxStack] });
				}
				jsxStack.push(node);
			},
			"JSXElement:exit"() {
				jsxStack.pop();
			},
			"Program:exit"() {
				const bindings = new Map(topLevelBindings);
				for (const [name, init] of allBindings) {
					if (!bindings.has(name) && bindingCounts.get(name) === 1) bindings.set(name, init);
				}
				for (const { opening, ancestors } of buttons) {
					const classAttr = jsxAttr(opening, "className");
					const collected = classAttr?.value ? collectClasses(classAttr.value, bindings) : emptyCollected();
					const telemetryId = stringAttrValue(opening, "data-telemetry-id");
					const message = checkRowActionClasses({
						alwaysTokens: collected.always,
						anyTokens: collected.any,
						inNavRow: ancestors.some((ancestor) => isNavRowHost(ancestor, bindings)),
						isSidebar: isSidebarFile || Boolean(telemetryId?.startsWith("sidebar.")),
						size: stringAttrValue(opening, "size"),
						variant: stringAttrValue(opening, "variant"),
						shape: stringAttrValue(opening, "shape"),
					});
					if (message) context.report({ node: opening, message });
				}
			},
		};
	},
};

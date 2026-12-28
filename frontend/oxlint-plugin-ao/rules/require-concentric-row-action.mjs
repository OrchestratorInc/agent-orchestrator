import { classTokens, parseClass } from "../classes.mjs";

const COMPACT_ICON_BOX_UTILITIES = new Set(["size-5", "size-6", "size-control-xs", "size-control-sm"]);
const NESTED_RADIUS_UTILITIES = new Set(["rounded-xs", "rounded-sm", "rounded-md", "rounded-(--radius-control-nested)"]);
const SIDEBAR_FILE_PATTERN = /(?:^|[\\/])Sidebar[^\\/]*\.tsx$/u;
const ALL_CORNER_RADIUS_PATTERN = /^rounded(?:-(?:none|xs|sm|md|lg|xl|2xl|3xl|4xl|full|\([^)]+\)|\[[^\]]+\]))?$/u;
const SUBTRACT_NESTED_CALC_PATTERN =
	/^var\(--radius-(?:control|lg)\)\s*-\s*(var\(--[^)]+\)|(?:\d+(?:\.\d+)?)(?:px|rem|em))$/u;
const ZERO_LENGTH_PATTERN = /^0+(?:\.0+)?(?:px|rem|em)$/u;

export const SIDEBAR_ICON_ACTION_MESSAGE =
	"Compact sidebar icon actions must include `sidebar-icon-action` so their border radius stays concentric with their row (`calc(var(--radius-control) - var(--space-1))`, not a circle from `--radius-control`).";

export const NAV_ROW_BUTTON_MESSAGE =
	"A Button inside a NavRowHighlight row must use a concentric corner radius (`sidebar-icon-action` in the sidebar, or a nested radius smaller than the row's `rounded-lg`), not the default `--radius-control`.";

function isUnconditionalToken(token, predicate) {
	const { variants, utility } = parseClass(token);
	return variants.length === 0 && predicate(utility);
}

function isNestedCalcUtility(utility) {
	const match = /^rounded-\[calc\((.+)\)\]$/u.exec(utility);
	if (!match) return false;
	const inner = match[1].replaceAll("_", " ").trim();
	const calcMatch = SUBTRACT_NESTED_CALC_PATTERN.exec(inner);
	if (!calcMatch) return false;
	return !ZERO_LENGTH_PATTERN.test(calcMatch[1]);
}

function isNestedRadiusUtility(utility, { allowSidebarAction = false } = {}) {
	if (utility === "notification-row-clear") return true;
	if (allowSidebarAction && utility === "sidebar-icon-action") return true;
	return NESTED_RADIUS_UTILITIES.has(utility) || isNestedCalcUtility(utility);
}

function isAllCornerRadiusUtility(utility) {
	return ALL_CORNER_RADIUS_PATTERN.test(utility);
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

function hasConcentricRadius(tokens, options) {
	for (const token of tokens) {
		if (isUnconditionalToken(token, (utility) => isNestedRadiusUtility(utility, options))) return true;
	}
	return false;
}

function normalizeAttrValues(value) {
	if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
	return typeof value === "string" ? [value] : [];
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
	const variants = normalizeAttrValues(variant);
	const shapes = normalizeAttrValues(shape);
	const sizes = normalizeAttrValues(size);
	if (variants.length > 0 && variants.every((value) => value === "link")) return null;
	if (shapes.length > 0 && shapes.every((value) => value === "pill" || value === "pin")) return null;
	const always = new Set(alwaysTokens);
	const any = new Set(anyTokens);
	const compactIconBox =
		sizes.includes("icon-xs") || (sizes.includes("none") && hasCompactIconBox(any));
	if (isSidebar && compactIconBox) {
		return hasSidebarIconAction(always) ? null : SIDEBAR_ICON_ACTION_MESSAGE;
	}
	if (inNavRow) {
		return hasConcentricRadius(always, { allowSidebarAction: isSidebar }) ? null : NAV_ROW_BUTTON_MESSAGE;
	}
	return null;
}

function collectPatternNames(pattern, out) {
	if (!pattern) return;
	switch (pattern.type) {
		case "Identifier":
			out.push(pattern.name);
			break;
		case "ObjectPattern":
			for (const prop of pattern.properties) {
				collectPatternNames(prop.type === "RestElement" ? prop.argument : prop.value, out);
			}
			break;
		case "ArrayPattern":
			for (const element of pattern.elements) collectPatternNames(element, out);
			break;
		case "AssignmentPattern":
			collectPatternNames(pattern.left, out);
			break;
		case "RestElement":
			collectPatternNames(pattern.argument, out);
			break;
	}
}

function recordDeclarationInScope(declaration, scope) {
	if (!declaration || declaration.type !== "VariableDeclaration") return;
	for (const declarator of declaration.declarations) {
		if (declarator.id.type === "Identifier") {
			scope.bindings.set(declarator.id.name, declarator.init ?? null);
		} else {
			const names = [];
			collectPatternNames(declarator.id, names);
			for (const name of names) scope.bindings.set(name, null);
		}
	}
}

function lookupBinding(scope, name) {
	for (let current = scope; current; current = current.parent) {
		if (current.bindings.has(name)) {
			return { found: true, init: current.bindings.get(name), scope: current };
		}
	}
	return { found: false, init: null, scope: null };
}

function resolveStaticString(node, scope, seen = new Set()) {
	if (!node) return null;
	switch (node.type) {
		case "Literal":
			return typeof node.value === "string" ? node.value : null;
		case "JSXExpressionContainer":
			return resolveStaticString(node.expression, scope, seen);
		case "Identifier": {
			const bound = lookupBinding(scope, node.name);
			if (!bound.found || !bound.init) return null;
			const key = `${bound.scope.id}:${node.name}`;
			if (seen.has(key)) return null;
			seen.add(key);
			const resolved = resolveStaticString(bound.init, bound.scope, seen);
			seen.delete(key);
			return resolved;
		}
		case "BinaryExpression": {
			if (node.operator !== "+") return null;
			const left = resolveStaticString(node.left, scope, seen);
			const right = resolveStaticString(node.right, scope, seen);
			return left !== null && right !== null ? left + right : null;
		}
		case "TemplateLiteral": {
			let out = "";
			for (let index = 0; index < node.quasis.length; index++) {
				out += node.quasis[index].value.cooked ?? node.quasis[index].value.raw;
				if (index < node.expressions.length) {
					const exprValue = resolveStaticString(node.expressions[index], scope, seen);
					if (exprValue === null) return null;
					out += exprValue;
				}
			}
			return out;
		}
	}
	return null;
}

function resolveStaticBoolean(node) {
	if (!node) return null;
	if (node.type === "Literal") {
		if (typeof node.value === "boolean") return node.value;
		if (node.value === null || node.value === 0 || node.value === "") return false;
		return Boolean(node.value);
	}
	if (node.type === "Identifier" && node.name === "undefined") return false;
	if (node.type === "UnaryExpression" && node.operator === "!") {
		const inner = resolveStaticBoolean(node.argument);
		return inner === null ? null : !inner;
	}
	return null;
}

function emptyCollected() {
	return { always: new Set(), any: new Set(), refs: new Set(), hasConditionalNonNestedRadius: false, mayEmitNonNestedRadius: false };
}

function clearAllCornerRadiusTokens(tokenSet) {
	for (const existing of [...tokenSet]) {
		if (isUnconditionalToken(existing, isAllCornerRadiusUtility)) tokenSet.delete(existing);
	}
}

function addTokens(target, text, unconditional) {
	for (const token of classTokens(text)) {
		target.any.add(token);
		if (isUnconditionalToken(token, isAllCornerRadiusUtility)) {
			const isNested = isUnconditionalToken(token, (utility) => isNestedRadiusUtility(utility, { allowSidebarAction: false }));
			if (unconditional) {
				clearAllCornerRadiusTokens(target.always);
				target.always.add(token);
				target.hasConditionalNonNestedRadius = false;
				target.mayEmitNonNestedRadius = !isNested;
			} else if (!isNested) {
				clearAllCornerRadiusTokens(target.always);
				target.hasConditionalNonNestedRadius = true;
				target.mayEmitNonNestedRadius = true;
			}
		} else if (unconditional) {
			target.always.add(token);
		}
	}
}

function mergeCollected(target, child, unconditional) {
	for (const token of child.any) target.any.add(token);
	for (const ref of child.refs) target.refs.add(ref);
	if (unconditional) {
		for (const token of child.always) {
			if (isUnconditionalToken(token, isAllCornerRadiusUtility)) {
				const isNested = isUnconditionalToken(token, (utility) => isNestedRadiusUtility(utility, { allowSidebarAction: false }));
				clearAllCornerRadiusTokens(target.always);
				target.hasConditionalNonNestedRadius = false;
				target.mayEmitNonNestedRadius = !isNested;
			}
			target.always.add(token);
		}
		if (child.hasConditionalNonNestedRadius) {
			clearAllCornerRadiusTokens(target.always);
			target.hasConditionalNonNestedRadius = true;
			target.mayEmitNonNestedRadius = true;
		}
	} else if (child.mayEmitNonNestedRadius) {
		clearAllCornerRadiusTokens(target.always);
		target.hasConditionalNonNestedRadius = true;
		target.mayEmitNonNestedRadius = true;
	}
}

function stripBoundaryText(text, trimStart, trimEnd) {
	let result = text;
	if (trimStart && result.length > 0 && !/^\s/u.test(result)) result = result.replace(/^\S+/u, "");
	if (trimEnd && result.length > 0 && !/\s$/u.test(result)) result = result.replace(/\S+$/u, "");
	return result;
}

function flattenPlusParts(node) {
	if (node.type === "BinaryExpression" && node.operator === "+") {
		return [...flattenPlusParts(node.left), ...flattenPlusParts(node.right)];
	}
	return [node];
}

function collectPartsSequence(rawParts, scope, seen, { trimStart = false, trimEnd = false } = {}) {
	const merged = [];
	for (const part of rawParts) {
		if (part.kind === "text") {
			if (merged.length > 0 && merged[merged.length - 1].kind === "text") {
				merged[merged.length - 1].value += part.value;
			} else {
				merged.push({ kind: "text", value: part.value });
			}
			continue;
		}
		const staticText = resolveStaticString(part.node, scope, seen);
		if (staticText !== null) {
			if (merged.length > 0 && merged[merged.length - 1].kind === "text") {
				merged[merged.length - 1].value += staticText;
			} else {
				merged.push({ kind: "text", value: staticText });
			}
		} else {
			merged.push(part);
		}
	}

	const result = emptyCollected();
	for (let index = 0; index < merged.length; index++) {
		const part = merged[index];
		const prev = index > 0 ? merged[index - 1] : null;
		const next = index < merged.length - 1 ? merged[index + 1] : null;
		const abutLeft =
			(index === 0 && trimStart) ||
			(prev !== null && (prev.kind === "expr" || (prev.value.length > 0 && !/\s$/u.test(prev.value))));
		const abutRight =
			(index === merged.length - 1 && trimEnd) ||
			(next !== null && (next.kind === "expr" || (next.value.length > 0 && !/^\s/u.test(next.value))));
		if (part.kind === "text") {
			const clean = stripBoundaryText(part.value, abutLeft, abutRight);
			if (clean.length > 0) addTokens(result, clean, true);
		} else {
			const child = collectClasses(part.node, scope, seen, {
				allowObject: false,
				trimStart: abutLeft,
				trimEnd: abutRight,
			});
			mergeCollected(result, child, true);
		}
	}
	return result;
}

function propertyKeyString(prop, scope, seen) {
	if (!prop.computed && prop.key.type === "Identifier") return prop.key.name;
	if (!prop.computed && prop.key.type === "Literal" && typeof prop.key.value === "string") return prop.key.value;
	if (prop.computed) return resolveStaticString(prop.key, scope, seen);
	return null;
}

function collectClasses(node, scope, seen = new Set(), { allowObject = false, trimStart = false, trimEnd = false } = {}) {
	const result = emptyCollected();
	if (!node) return result;
	const staticText = resolveStaticString(node, scope, seen);
	if (staticText !== null) {
		const clean = stripBoundaryText(staticText, trimStart, trimEnd);
		if (clean.length > 0) addTokens(result, clean, true);
		return result;
	}
	switch (node.type) {
		case "Literal":
			if (typeof node.value === "string") {
				const clean = stripBoundaryText(node.value, trimStart, trimEnd);
				if (clean.length > 0) addTokens(result, clean, true);
			}
			break;
		case "TemplateLiteral": {
			const parts = [];
			for (let index = 0; index < node.quasis.length; index++) {
				parts.push({ kind: "text", value: node.quasis[index].value.cooked ?? node.quasis[index].value.raw });
				if (index < node.expressions.length) parts.push({ kind: "expr", node: node.expressions[index] });
			}
			mergeCollected(result, collectPartsSequence(parts, scope, seen, { trimStart, trimEnd }), true);
			break;
		}
		case "BinaryExpression":
			if (node.operator === "+") {
				const parts = flattenPlusParts(node).map((operand) => ({ kind: "expr", node: operand }));
				mergeCollected(result, collectPartsSequence(parts, scope, seen, { trimStart, trimEnd }), true);
			}
			break;
		case "JSXExpressionContainer":
			mergeCollected(result, collectClasses(node.expression, scope, seen, { allowObject, trimStart, trimEnd }), true);
			break;
		case "Identifier": {
			const bound = lookupBinding(scope, node.name);
			if (!bound.found) {
				result.refs.add(node.name);
				break;
			}
			if (bound.init) {
				const key = `${bound.scope.id}:${node.name}`;
				if (!seen.has(key)) {
					seen.add(key);
					mergeCollected(result, collectClasses(bound.init, bound.scope, seen, { allowObject, trimStart, trimEnd }), true);
					seen.delete(key);
				}
			}
			break;
		}
		case "CallExpression":
			if (node.callee.type === "Identifier" && (node.callee.name === "cn" || node.callee.name === "clsx" || node.callee.name === "twMerge")) {
				const supportsObject = node.callee.name === "cn" || node.callee.name === "clsx";
				for (const arg of node.arguments) {
					mergeCollected(result, collectClasses(arg, scope, seen, { allowObject: supportsObject }), true);
				}
			}
			break;
		case "ArrayExpression":
			for (const element of node.elements) {
				mergeCollected(result, collectClasses(element, scope, seen, { allowObject }), true);
			}
			break;
		case "ObjectExpression":
			if (!allowObject) break;
			for (const prop of node.properties) {
				if (prop.type !== "Property") continue;
				const keyText = propertyKeyString(prop, scope, seen);
				if (!keyText) continue;
				const enabled = resolveStaticBoolean(prop.value);
				if (enabled === false) continue;
				addTokens(result, keyText, enabled === true);
			}
			break;
		case "LogicalExpression":
			mergeCollected(result, collectClasses(node.left, scope, seen, { allowObject, trimStart, trimEnd }), false);
			mergeCollected(result, collectClasses(node.right, scope, seen, { allowObject, trimStart, trimEnd }), false);
			break;
		case "ConditionalExpression": {
			const consequent = collectClasses(node.consequent, scope, seen, { allowObject, trimStart, trimEnd });
			const alternate = collectClasses(node.alternate, scope, seen, { allowObject, trimStart, trimEnd });
			mergeCollected(result, consequent, false);
			mergeCollected(result, alternate, false);
			for (const token of consequent.always) {
				if (alternate.always.has(token)) result.always.add(token);
			}
			if (
				!hasConcentricRadius(result.always) &&
				hasConcentricRadius(consequent.always) &&
				hasConcentricRadius(alternate.always)
			) {
				result.always.add("rounded-sm");
			}
			break;
		}
	}
	return result;
}

function jsxAttr(openingElement, name) {
	return openingElement.attributes.find(
		(attr) => attr.type === "JSXAttribute" && attr.name.type === "JSXIdentifier" && attr.name.name === name,
	);
}

function collectStringValues(node, scope, out) {
	if (!node) return false;
	const staticText = resolveStaticString(node, scope);
	if (staticText !== null) {
		out.push(staticText);
		return true;
	}
	if (node.type === "JSXExpressionContainer") return collectStringValues(node.expression, scope, out);
	if (node.type === "ConditionalExpression") {
		const leftOk = collectStringValues(node.consequent, scope, out);
		const rightOk = collectStringValues(node.alternate, scope, out);
		return leftOk && rightOk;
	}
	return false;
}

function stringAttrValues(openingElement, name, scope) {
	const attr = jsxAttr(openingElement, name);
	if (!attr?.value) return { values: [], complete: false };
	const values = [];
	const complete = collectStringValues(attr.value, scope, values);
	return { values, complete };
}

function exprRendersNavRowHighlight(node) {
	if (!node) return false;
	if (node.type === "JSXElement") {
		return node.openingElement.name.type === "JSXIdentifier" && node.openingElement.name.name === "NavRowHighlight";
	}
	if (node.type === "JSXFragment") {
		return node.children.some(exprRendersNavRowHighlight);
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

function isNavRowHost(jsxElement, scope) {
	if (jsxElement.children.some(exprRendersNavRowHighlight)) return true;
	const classAttr = jsxAttr(jsxElement.openingElement, "className");
	if (!classAttr?.value) return false;
	const collected = collectClasses(classAttr.value, scope);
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
		let nextScopeId = 1;
		let currentScope = null;
		const jsxStack = [];
		const buttons = [];

		const pushScope = () => {
			currentScope = { id: nextScopeId++, bindings: new Map(), parent: currentScope };
			return currentScope;
		};
		const popScope = () => {
			if (currentScope) currentScope = currentScope.parent;
		};
		const enterFunction = (node) => {
			const scope = pushScope();
			const names = [];
			for (const param of node.params) collectPatternNames(param, names);
			for (const name of names) scope.bindings.set(name, null);
		};

		return {
			Program(program) {
				const scope = pushScope();
				for (const statement of program.body) {
					if (statement.type === "VariableDeclaration") recordDeclarationInScope(statement, scope);
					else if (statement.type === "ExportNamedDeclaration") recordDeclarationInScope(statement.declaration, scope);
				}
			},
			BlockStatement(node) {
				const scope = pushScope();
				for (const statement of node.body) {
					if (statement.type === "VariableDeclaration") recordDeclarationInScope(statement, scope);
				}
			},
			"BlockStatement:exit": popScope,
			FunctionDeclaration: enterFunction,
			"FunctionDeclaration:exit": popScope,
			FunctionExpression: enterFunction,
			"FunctionExpression:exit": popScope,
			ArrowFunctionExpression: enterFunction,
			"ArrowFunctionExpression:exit": popScope,
			ForStatement(node) {
				const scope = pushScope();
				if (node.init?.type === "VariableDeclaration") recordDeclarationInScope(node.init, scope);
			},
			"ForStatement:exit": popScope,
			ForInStatement(node) {
				const scope = pushScope();
				if (node.left?.type === "VariableDeclaration") recordDeclarationInScope(node.left, scope);
			},
			"ForInStatement:exit": popScope,
			ForOfStatement(node) {
				const scope = pushScope();
				if (node.left?.type === "VariableDeclaration") recordDeclarationInScope(node.left, scope);
			},
			"ForOfStatement:exit": popScope,
			CatchClause(node) {
				const scope = pushScope();
				const names = [];
				collectPatternNames(node.param, names);
				for (const name of names) scope.bindings.set(name, null);
			},
			"CatchClause:exit": popScope,
			SwitchStatement(node) {
				const scope = pushScope();
				for (const switchCase of node.cases) {
					for (const statement of switchCase.consequent) {
						if (statement.type === "VariableDeclaration") recordDeclarationInScope(statement, scope);
					}
				}
			},
			"SwitchStatement:exit": popScope,
			JSXElement(node) {
				const opening = node.openingElement;
				if (opening.name.type === "JSXIdentifier" && opening.name.name === "Button") {
					buttons.push({ opening, scope: currentScope, ancestors: jsxStack.map((entry) => ({ ...entry })) });
				}
				jsxStack.push({ element: node, scope: currentScope });
			},
			"JSXElement:exit"() {
				jsxStack.pop();
			},
			"Program:exit"() {
				for (const { opening, scope, ancestors } of buttons) {
					const classAttr = jsxAttr(opening, "className");
					const collected = classAttr?.value ? collectClasses(classAttr.value, scope) : emptyCollected();
					const telemetry = stringAttrValues(opening, "data-telemetry-id", scope);
					const sizeAttr = stringAttrValues(opening, "size", scope);
					const variantAttr = stringAttrValues(opening, "variant", scope);
					const shapeAttr = stringAttrValues(opening, "shape", scope);
					const message = checkRowActionClasses({
						alwaysTokens: collected.always,
						anyTokens: collected.any,
						inNavRow: ancestors.some(({ element, scope: ancestorScope }) => isNavRowHost(element, ancestorScope)),
						isSidebar: isSidebarFile || telemetry.values.some((id) => id.startsWith("sidebar.")),
						size: sizeAttr.values,
						variant: variantAttr.complete ? variantAttr.values : [],
						shape: shapeAttr.complete ? shapeAttr.values : [],
					});
					if (message) context.report({ node: opening, message });
				}
				popScope();
			},
		};
	},
};

import { classTokens, parseClass } from "../classes.mjs";

const COMPACT_ICON_BOX_UTILITIES = new Set(["size-5", "size-6", "size-control-xs", "size-control-sm"]);
const NESTED_RADIUS_UTILITIES = new Set(["rounded-xs", "rounded-sm", "rounded-md", "rounded-(--radius-control-nested)"]);
const CONTROL_RADIUS_UTILITIES = new Set(["rounded-(--radius-control)", "rounded-[var(--radius-control)]"]);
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

function isImportantToken(token) {
	let depth = 0;
	let start = 0;
	for (let index = 0; index < token.length; index++) {
		const char = token[index];
		if (char === "[" || char === "(") depth++;
		else if ((char === "]" || char === ")") && depth > 0) depth--;
		else if (char === ":" && depth === 0) start = index + 1;
	}
	const raw = token.slice(start);
	return raw.startsWith("!") || raw.endsWith("!");
}

function isNestedCalcUtility(utility) {
	const match = /^rounded-\[calc\((.+)\)\]$/u.exec(utility);
	if (!match) return false;
	const inner = match[1].replaceAll("_", " ").trim();
	const calcMatch = SUBTRACT_NESTED_CALC_PATTERN.exec(inner);
	if (!calcMatch) return false;
	return !ZERO_LENGTH_PATTERN.test(calcMatch[1]);
}

function classifyRadiusUtility(utility) {
	if (NESTED_RADIUS_UTILITIES.has(utility) || isNestedCalcUtility(utility)) return "nested";
	if (CONTROL_RADIUS_UTILITIES.has(utility)) return "control";
	return "non-nested";
}

function isCustomConcentricClass(utility, { allowSidebarAction = false } = {}) {
	if (utility === "notification-row-clear") return true;
	return allowSidebarAction && utility === "sidebar-icon-action";
}

function isAllCornerRadiusUtility(utility) {
	return ALL_CORNER_RADIUS_PATTERN.test(utility);
}

function hasUnconditionalClass(tokens, className) {
	for (const token of tokens) {
		if (isUnconditionalToken(token, (utility) => utility === className)) return true;
	}
	return false;
}

function hasSidebarIconAction(tokens) {
	return hasUnconditionalClass(tokens, "sidebar-icon-action");
}

function hasCompactIconBox(tokens) {
	for (const token of tokens) {
		if (isUnconditionalToken(token, (utility) => COMPACT_ICON_BOX_UTILITIES.has(utility))) return true;
	}
	return false;
}

function hasCustomConcentricClass(tokens, options) {
	for (const token of tokens) {
		if (isUnconditionalToken(token, (utility) => isCustomConcentricClass(utility, options))) return true;
	}
	return false;
}

function emptyRadiusChannel() {
	return { kind: "none", condNonNested: false, condControl: false };
}

function emptyCollected() {
	return {
		always: new Set(),
		any: new Set(),
		refs: new Set(),
		normalRadius: emptyRadiusChannel(),
		importantRadius: emptyRadiusChannel(),
	};
}

function addTokens(target, text, unconditional) {
	for (const token of classTokens(text)) {
		target.any.add(token);
		if (isUnconditionalToken(token, isAllCornerRadiusUtility)) {
			const radiusKind = classifyRadiusUtility(parseClass(token).utility);
			const channel = isImportantToken(token) ? target.importantRadius : target.normalRadius;
			if (unconditional) {
				channel.kind = radiusKind;
				channel.condNonNested = false;
				channel.condControl = false;
				target.always.add(token);
			} else if (radiusKind === "non-nested") {
				channel.condNonNested = true;
			} else if (radiusKind === "control") {
				channel.condControl = true;
			}
		} else if (unconditional) {
			target.always.add(token);
		}
	}
}

function mergeRadiusChannel(targetChannel, childChannel, unconditional) {
	if (unconditional) {
		if (childChannel.kind !== "none") {
			targetChannel.kind = childChannel.kind;
			targetChannel.condNonNested = false;
			targetChannel.condControl = false;
		}
		if (childChannel.condNonNested) targetChannel.condNonNested = true;
		if (childChannel.condControl) targetChannel.condControl = true;
	} else {
		if (childChannel.kind === "non-nested" || childChannel.condNonNested) {
			targetChannel.condNonNested = true;
		}
		if (childChannel.kind === "control" || childChannel.condControl) {
			targetChannel.condControl = true;
		}
	}
}

function mergeCollected(target, child, unconditional) {
	for (const token of child.any) target.any.add(token);
	for (const ref of child.refs) target.refs.add(ref);
	if (unconditional) {
		for (const token of child.always) target.always.add(token);
	}
	mergeRadiusChannel(target.normalRadius, child.normalRadius, unconditional);
	mergeRadiusChannel(target.importantRadius, child.importantRadius, unconditional);
}

function resolveChannelOutcome(channel, controlIsNested) {
	if (channel.condNonNested || (channel.condControl && !controlIsNested)) return "non-nested";
	if (channel.kind === "non-nested") return "non-nested";
	if (channel.kind === "nested") return "nested";
	if (channel.kind === "control") return controlIsNested ? "nested" : "non-nested";
	return "none";
}

function hasEffectiveConcentricRadius(always, normalRadius, importantRadius, options) {
	const controlIsNested = hasUnconditionalClass(always, "notification-row-clear");
	const importantOutcome = resolveChannelOutcome(importantRadius, controlIsNested);
	if (importantOutcome === "non-nested") return false;
	if (importantOutcome === "nested") return true;
	const normalOutcome = resolveChannelOutcome(normalRadius, controlIsNested);
	if (normalOutcome === "non-nested") return false;
	if (normalOutcome === "nested") return true;
	return hasCustomConcentricClass(always, options);
}

function normalizeAttrValues(value) {
	if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
	return typeof value === "string" ? [value] : [];
}

export function checkRowActionClasses({
	alwaysTokens,
	anyTokens = alwaysTokens,
	normalRadius = null,
	importantRadius = null,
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
	let effectiveNormal = normalRadius;
	let effectiveImportant = importantRadius;
	if (!effectiveNormal || !effectiveImportant) {
		const derived = emptyCollected();
		addTokens(derived, [...always].join(" "), true);
		effectiveNormal = derived.normalRadius;
		effectiveImportant = derived.importantRadius;
	}
	const compactIconBox =
		sizes.includes("icon-xs") || (sizes.includes("none") && hasCompactIconBox(any));
	if (isSidebar && compactIconBox) {
		return hasSidebarIconAction(always) ? null : SIDEBAR_ICON_ACTION_MESSAGE;
	}
	if (inNavRow) {
		return hasEffectiveConcentricRadius(always, effectiveNormal, effectiveImportant, { allowSidebarAction: isSidebar })
			? null
			: NAV_ROW_BUTTON_MESSAGE;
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

function nearestVarScope(scope) {
	for (let current = scope; current; current = current.parent) {
		if (current.isVarScope) return current;
	}
	return scope;
}

function recordDeclarationInScope(declaration, scope, conditional = false) {
	if (!declaration || declaration.type !== "VariableDeclaration") return;
	const isVar = declaration.kind === "var";
	const targetScope = isVar ? nearestVarScope(scope) : scope;
	const isConditionalVar = isVar && conditional;
	for (const declarator of declaration.declarations) {
		if (declarator.id.type === "Identifier") {
			const name = declarator.id.name;
			if (isVar && !declarator.init) {
				if (!targetScope.bindings.has(name)) targetScope.bindings.set(name, null);
				continue;
			}
			const nextInit = isConditionalVar ? null : (declarator.init ?? null);
			if (isVar && targetScope.bindings.has(name)) {
				const prevInit = targetScope.bindings.get(name);
				const sameStatic =
					!targetScope.reassigned.has(name) &&
					prevInit !== null &&
					nextInit !== null &&
					prevInit.type === "Literal" &&
					nextInit.type === "Literal" &&
					typeof prevInit.value === "string" &&
					prevInit.value === nextInit.value;
				if (!sameStatic) targetScope.bindings.set(name, null);
			} else if (!targetScope.reassigned.has(name)) {
				targetScope.bindings.set(name, nextInit);
			}
		} else {
			const names = [];
			collectPatternNames(declarator.id, names);
			for (const name of names) targetScope.bindings.set(name, null);
		}
	}
}

function invalidateWrittenNames(pattern, scope) {
	const names = [];
	collectPatternNames(pattern, names);
	for (const name of names) {
		const bound = lookupBinding(scope, name);
		if (bound.found) {
			bound.scope.bindings.set(name, null);
			bound.scope.reassigned.add(name);
		}
	}
}

function handleAssignment(node, scope, conditional) {
	if (node.operator === "=" && node.left.type === "Identifier") {
		const name = node.left.name;
		const bound = lookupBinding(scope, name);
		if (!bound.found) return;
		const assignedStatic = resolveStaticString(node.right, scope);
		if (!conditional) {
			bound.scope.bindings.set(name, assignedStatic !== null ? { type: "Literal", value: assignedStatic } : null);
			if (assignedStatic === null) bound.scope.reassigned.add(name);
			return;
		}
		const prevInit = bound.scope.bindings.get(name);
		const prevStatic = prevInit ? resolveStaticString(prevInit, bound.scope) : null;
		if (prevStatic !== null && assignedStatic !== null && prevStatic === assignedStatic) return;
		bound.scope.bindings.set(name, null);
		bound.scope.reassigned.add(name);
		return;
	}
	invalidateWrittenNames(node.left, scope);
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

function isBoundaryText(text, side) {
	if (text === "") return true;
	return side === "start" ? /^\s/u.test(text) : /\s$/u.test(text);
}

function isBoundaryExpr(node, side, scope, seen = new Set()) {
	if (!node) return false;
	const staticText = resolveStaticString(node, scope, seen);
	if (staticText !== null) return isBoundaryText(staticText, side);
	if (node.type === "JSXExpressionContainer") return isBoundaryExpr(node.expression, side, scope, seen);
	if (node.type === "ConditionalExpression") {
		return isBoundaryExpr(node.consequent, side, scope, seen) && isBoundaryExpr(node.alternate, side, scope, seen);
	}
	if (node.type === "Identifier") {
		const bound = lookupBinding(scope, node.name);
		if (!bound.found || !bound.init) return false;
		const key = `${bound.scope.id}:${node.name}`;
		if (seen.has(key)) return false;
		seen.add(key);
		const ok = isBoundaryExpr(bound.init, side, bound.scope, seen);
		seen.delete(key);
		return ok;
	}
	return false;
}

function partHasBoundary(part, side, scope, seen) {
	if (part.kind === "text") return isBoundaryText(part.value, side);
	return isBoundaryExpr(part.node, side, scope, seen);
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
		const abutLeft = (index === 0 && trimStart) || (prev !== null && !partHasBoundary(prev, "end", scope, seen));
		const abutRight =
			(index === merged.length - 1 && trimEnd) || (next !== null && !partHasBoundary(next, "start", scope, seen));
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

function collectArgList(items, scope, seen, { allowObject, trimStart, trimEnd }) {
	const result = emptyCollected();
	if (!trimStart && !trimEnd) {
		for (const item of items) {
			mergeCollected(result, collectClasses(item, scope, seen, { allowObject }), true);
		}
		return result;
	}
	const previews = items.map((item) => collectClasses(item, scope, seen, { allowObject }));
	const nonEmpty = previews.map((preview) => preview.always.size > 0);
	const firstGuaranteed = nonEmpty.indexOf(true);
	const lastGuaranteed = nonEmpty.lastIndexOf(true);
	const startCutoff = firstGuaranteed === -1 ? items.length - 1 : firstGuaranteed;
	const endCutoff = lastGuaranteed === -1 ? 0 : lastGuaranteed;
	for (let index = 0; index < items.length; index++) {
		const argTrimStart = trimStart && index <= startCutoff;
		const argTrimEnd = trimEnd && index >= endCutoff;
		const child =
			argTrimStart || argTrimEnd
				? collectClasses(items[index], scope, seen, { allowObject, trimStart: argTrimStart, trimEnd: argTrimEnd })
				: previews[index];
		mergeCollected(result, child, true);
	}
	return result;
}

function mergeConditionalRadiusChannel(targetChannel, consequentChannel, alternateChannel) {
	const consequentNested = consequentChannel.kind === "nested" && !consequentChannel.condNonNested && !consequentChannel.condControl;
	const alternateNested = alternateChannel.kind === "nested" && !alternateChannel.condNonNested && !alternateChannel.condControl;
	if (consequentNested && alternateNested) {
		targetChannel.kind = "nested";
		return;
	}
	if (consequentChannel.kind === "control" && alternateChannel.kind === "control" && !consequentChannel.condNonNested && !alternateChannel.condNonNested) {
		targetChannel.kind = "control";
		return;
	}
	if (consequentChannel.kind === "non-nested" && alternateChannel.kind === "non-nested") {
		targetChannel.kind = "non-nested";
		return;
	}
	if (
		consequentChannel.kind === "non-nested" ||
		consequentChannel.condNonNested ||
		alternateChannel.kind === "non-nested" ||
		alternateChannel.condNonNested
	) {
		targetChannel.condNonNested = true;
	}
	if (
		consequentChannel.kind === "control" ||
		consequentChannel.condControl ||
		alternateChannel.kind === "control" ||
		alternateChannel.condControl
	) {
		targetChannel.condControl = true;
	}
}

function effectiveNormalChannel(branch) {
	const imp = branch.importantRadius;
	if (imp.kind !== "none" && !imp.condNonNested && !imp.condControl) return emptyRadiusChannel();
	return branch.normalRadius;
}

function branchGuaranteesNestedRadius(branch) {
	const controlIsNested = hasUnconditionalClass(branch.always, "notification-row-clear");
	const importantOutcome = resolveChannelOutcome(branch.importantRadius, controlIsNested);
	if (importantOutcome === "non-nested") return false;
	if (importantOutcome === "nested") return true;
	return resolveChannelOutcome(branch.normalRadius, controlIsNested) === "nested";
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
				mergeCollected(
					result,
					collectArgList(node.arguments, scope, seen, { allowObject: supportsObject, trimStart, trimEnd }),
					true,
				);
			}
			break;
		case "ArrayExpression":
			mergeCollected(result, collectArgList(node.elements, scope, seen, { allowObject, trimStart, trimEnd }), true);
			break;
		case "ObjectExpression": {
			if (!allowObject) break;
			const entries = [];
			for (const prop of node.properties) {
				if (prop.type !== "Property") {
					entries.push({ keyText: null, enabled: null });
					continue;
				}
				const enabled = resolveStaticBoolean(prop.value);
				if (enabled === false) continue;
				const keyText = propertyKeyString(prop, scope, seen);
				entries.push({ keyText, enabled });
			}
			const guaranteed = entries.map(
				(entry) => entry.enabled === true && entry.keyText !== null && classTokens(entry.keyText).length > 0,
			);
			const firstGuaranteed = guaranteed.indexOf(true);
			const lastGuaranteed = guaranteed.lastIndexOf(true);
			const startCutoff = firstGuaranteed === -1 ? entries.length - 1 : firstGuaranteed;
			const endCutoff = lastGuaranteed === -1 ? 0 : lastGuaranteed;
			for (let index = 0; index < entries.length; index++) {
				const { keyText, enabled } = entries[index];
				if (!keyText) continue;
				const clean = stripBoundaryText(keyText, trimStart && index <= startCutoff, trimEnd && index >= endCutoff);
				if (clean.length > 0) addTokens(result, clean, enabled === true);
			}
			break;
		}
		case "LogicalExpression":
			mergeCollected(result, collectClasses(node.left, scope, seen, { allowObject, trimStart, trimEnd }), false);
			mergeCollected(result, collectClasses(node.right, scope, seen, { allowObject, trimStart, trimEnd }), false);
			break;
		case "ConditionalExpression": {
			const consequent = collectClasses(node.consequent, scope, seen, { allowObject, trimStart, trimEnd });
			const alternate = collectClasses(node.alternate, scope, seen, { allowObject, trimStart, trimEnd });
			for (const token of consequent.any) result.any.add(token);
			for (const token of alternate.any) result.any.add(token);
			for (const ref of consequent.refs) result.refs.add(ref);
			for (const ref of alternate.refs) result.refs.add(ref);
			for (const token of consequent.always) {
				if (alternate.always.has(token)) result.always.add(token);
			}
			mergeConditionalRadiusChannel(
				result.normalRadius,
				effectiveNormalChannel(consequent),
				effectiveNormalChannel(alternate),
			);
			mergeConditionalRadiusChannel(result.importantRadius, consequent.importantRadius, alternate.importantRadius);
			if (
				result.importantRadius.kind !== "nested" &&
				result.normalRadius.kind === "none" &&
				!result.normalRadius.condNonNested &&
				!result.normalRadius.condControl &&
				!result.importantRadius.condNonNested &&
				!result.importantRadius.condControl &&
				branchGuaranteesNestedRadius(consequent) &&
				branchGuaranteesNestedRadius(alternate)
			) {
				result.normalRadius.kind = "nested";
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

const PURE_UNARY_OPERATORS = new Set(["!", "+", "-", "~", "typeof", "void"]);

function stableConditionKey(node, scope) {
	if (!node) return null;
	switch (node.type) {
		case "Identifier": {
			const bound = lookupBinding(scope, node.name);
			return bound.found ? `id:${bound.scope.id}:${node.name}` : `id:free:${node.name}`;
		}
		case "Literal":
			return `lit:${typeof node.value}:${JSON.stringify(node.value)}`;
		case "ThisExpression":
			return "this";
		case "UnaryExpression": {
			if (!PURE_UNARY_OPERATORS.has(node.operator)) return null;
			const arg = stableConditionKey(node.argument, scope);
			return arg === null ? null : `un:${node.operator}(${arg})`;
		}
		case "BinaryExpression": {
			const left = stableConditionKey(node.left, scope);
			const right = stableConditionKey(node.right, scope);
			return left === null || right === null ? null : `bin:${node.operator}(${left},${right})`;
		}
		case "LogicalExpression": {
			const left = stableConditionKey(node.left, scope);
			const right = stableConditionKey(node.right, scope);
			return left === null || right === null ? null : `log:${node.operator}(${left},${right})`;
		}
	}
	return null;
}

function collectAttrBranches(node, scope, conditions = new Map(), out = [], seen = new Set()) {
	if (!node) {
		out.push({ value: null, conditions });
		return out;
	}
	const staticText = resolveStaticString(node, scope);
	if (staticText !== null) {
		out.push({ value: staticText, conditions });
		return out;
	}
	if (node.type === "JSXExpressionContainer") {
		return collectAttrBranches(node.expression, scope, conditions, out, seen);
	}
	if (node.type === "Identifier") {
		const bound = lookupBinding(scope, node.name);
		if (bound.found && bound.init) {
			const key = `${bound.scope.id}:${node.name}`;
			if (!seen.has(key)) {
				seen.add(key);
				collectAttrBranches(bound.init, bound.scope, conditions, out, seen);
				seen.delete(key);
				return out;
			}
		}
		out.push({ value: null, conditions });
		return out;
	}
	if (node.type === "ConditionalExpression") {
		const key = stableConditionKey(node.test, scope);
		const trueConds = new Map(conditions);
		const falseConds = new Map(conditions);
		if (key !== null) {
			trueConds.set(key, true);
			falseConds.set(key, false);
		}
		collectAttrBranches(node.consequent, scope, trueConds, out, seen);
		collectAttrBranches(node.alternate, scope, falseConds, out, seen);
		return out;
	}
	out.push({ value: null, conditions });
	return out;
}

function attrBranches(openingElement, name, scope) {
	const attr = jsxAttr(openingElement, name);
	if (!attr?.value) return [{ value: null, conditions: new Map() }];
	return collectAttrBranches(attr.value, scope);
}

function conditionsConsistent(maps) {
	const seen = new Map();
	for (const conds of maps) {
		for (const [key, expected] of conds) {
			if (seen.has(key) && seen.get(key) !== expected) return false;
			seen.set(key, expected);
		}
	}
	return true;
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
		const conditionalDepthStack = [0];
		const jsxStack = [];

		const isConditional = () => conditionalDepthStack[conditionalDepthStack.length - 1] > 0;
		const enterConditional = () => {
			conditionalDepthStack[conditionalDepthStack.length - 1] += 1;
		};
		const exitConditional = () => {
			conditionalDepthStack[conditionalDepthStack.length - 1] -= 1;
		};
		const pushScope = (isVarScope = false) => {
			currentScope = { id: nextScopeId++, bindings: new Map(), reassigned: new Set(), parent: currentScope, isVarScope };
			return currentScope;
		};
		const popScope = () => {
			if (currentScope) currentScope = currentScope.parent;
		};
		const enterFunction = (node) => {
			const scope = pushScope(true);
			conditionalDepthStack.push(0);
			const names = [];
			for (const param of node.params) collectPatternNames(param, names);
			for (const name of names) scope.bindings.set(name, null);
		};
		const exitFunction = () => {
			conditionalDepthStack.pop();
			popScope();
		};

		return {
			Program(program) {
				const scope = pushScope(true);
				for (const statement of program.body) {
					if (statement.type === "VariableDeclaration") recordDeclarationInScope(statement, scope, false);
					else if (statement.type === "ExportNamedDeclaration") recordDeclarationInScope(statement.declaration, scope, false);
				}
			},
			BlockStatement(node) {
				const scope = pushScope(false);
				const conditional = isConditional();
				for (const statement of node.body) {
					if (statement.type === "VariableDeclaration") recordDeclarationInScope(statement, scope, conditional);
				}
			},
			"BlockStatement:exit": popScope,
			FunctionDeclaration: enterFunction,
			"FunctionDeclaration:exit": exitFunction,
			FunctionExpression: enterFunction,
			"FunctionExpression:exit": exitFunction,
			ArrowFunctionExpression: enterFunction,
			"ArrowFunctionExpression:exit": exitFunction,
			IfStatement: enterConditional,
			"IfStatement:exit": exitConditional,
			WhileStatement: enterConditional,
			"WhileStatement:exit": exitConditional,
			DoWhileStatement: enterConditional,
			"DoWhileStatement:exit": exitConditional,
			ForStatement(node) {
				enterConditional();
				const scope = pushScope(false);
				if (node.init?.type === "VariableDeclaration") recordDeclarationInScope(node.init, scope, true);
			},
			"ForStatement:exit"() {
				popScope();
				exitConditional();
			},
			ForInStatement(node) {
				enterConditional();
				const scope = pushScope(false);
				if (node.left?.type === "VariableDeclaration") recordDeclarationInScope(node.left, scope, true);
			},
			"ForInStatement:exit"() {
				popScope();
				exitConditional();
			},
			ForOfStatement(node) {
				enterConditional();
				const scope = pushScope(false);
				if (node.left?.type === "VariableDeclaration") recordDeclarationInScope(node.left, scope, true);
			},
			"ForOfStatement:exit"() {
				popScope();
				exitConditional();
			},
			CatchClause(node) {
				enterConditional();
				const scope = pushScope(false);
				const names = [];
				collectPatternNames(node.param, names);
				for (const name of names) scope.bindings.set(name, null);
			},
			"CatchClause:exit"() {
				popScope();
				exitConditional();
			},
			SwitchStatement(node) {
				enterConditional();
				const scope = pushScope(false);
				for (const switchCase of node.cases) {
					for (const statement of switchCase.consequent) {
						if (statement.type === "VariableDeclaration") recordDeclarationInScope(statement, scope, true);
					}
				}
			},
			"SwitchStatement:exit"() {
				popScope();
				exitConditional();
			},
			AssignmentExpression(node) {
				handleAssignment(node, currentScope, isConditional());
			},
			UpdateExpression(node) {
				invalidateWrittenNames(node.argument, currentScope);
			},
			JSXElement(node) {
				const opening = node.openingElement;
				if (opening.name.type === "JSXIdentifier" && opening.name.name === "Button") {
					const scope = currentScope;
					const classAttr = jsxAttr(opening, "className");
					const collected = classAttr?.value ? collectClasses(classAttr.value, scope) : emptyCollected();
					const telemetryBranches = attrBranches(opening, "data-telemetry-id", scope);
					const sizeBranches = attrBranches(opening, "size", scope);
					const variantBranches = attrBranches(opening, "variant", scope);
					const shapeBranches = attrBranches(opening, "shape", scope);
					const inNavRow = jsxStack.some(({ element, scope: ancestorScope }) => isNavRowHost(element, ancestorScope));

					let reported = null;
					outer: for (const sizeBranch of sizeBranches) {
						for (const variantBranch of variantBranches) {
							for (const shapeBranch of shapeBranches) {
								for (const telemetryBranch of telemetryBranches) {
									if (
										!conditionsConsistent([
											sizeBranch.conditions,
											variantBranch.conditions,
											shapeBranch.conditions,
											telemetryBranch.conditions,
										])
									) {
										continue;
									}
									const isSidebar =
										isSidebarFile || Boolean(telemetryBranch.value?.startsWith("sidebar."));
									const message = checkRowActionClasses({
										alwaysTokens: collected.always,
										anyTokens: collected.any,
										normalRadius: collected.normalRadius,
										importantRadius: collected.importantRadius,
										inNavRow,
										isSidebar,
										size: sizeBranch.value,
										variant: variantBranch.value,
										shape: shapeBranch.value,
									});
									if (message) {
										reported = message;
										break outer;
									}
								}
							}
						}
					}
					if (reported) context.report({ node: opening, message: reported });
				}
				jsxStack.push({ element: node, scope: currentScope });
			},
			"JSXElement:exit"() {
				jsxStack.pop();
			},
			"Program:exit": popScope,
		};
	},
};

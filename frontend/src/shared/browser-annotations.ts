// The DOM-free types and the agent message format are shared with the mobile app.
export * from "../../../packages/shared/browser/browser-annotations";
import {
	compactAnnotationText as compactText,
	MAX_BROWSER_ANNOTATION_TEXT_LENGTH as MAX_TEXT_FIELD_LENGTH,
	type BrowserAnnotationContext,
} from "../../../packages/shared/browser/browser-annotations";

const MAX_SELECTOR_DEPTH = 6;

export function createBrowserAnnotationContext(element: Element): BrowserAnnotationContext {
	const doc = element.ownerDocument;
	const view = doc.defaultView;
	const rect = element.getBoundingClientRect();
	const visibleText = elementText(element, MAX_TEXT_FIELD_LENGTH);
	const selectedText = compactText(view?.getSelection?.()?.toString() ?? "", MAX_TEXT_FIELD_LENGTH);
	const style = view?.getComputedStyle ? view.getComputedStyle(element) : null;
	return {
		url: view?.location.href ?? "",
		title: doc.title || undefined,
		tag: element.tagName.toLowerCase(),
		id: element.id || undefined,
		testId: element.getAttribute("data-testid") || undefined,
		role: element.getAttribute("role") || undefined,
		classes: Array.from(element.classList).slice(0, 8),
		selector: selectorFor(element),
		size: { width: Math.round(rect.width), height: Math.round(rect.height) },
		rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
		visibleText: visibleText || undefined,
		selectedText: selectedText || undefined,
		ariaLabel: ariaName(element) || undefined,
		computedStyle: style
			? {
				display: style.display,
				position: style.position,
				color: style.color,
				backgroundColor: style.backgroundColor,
				fontFamily: style.fontFamily,
				fontSize: style.fontSize,
				fontWeight: style.fontWeight,
				opacity: style.opacity,
				borderColor: style.borderColor,
				borderWidth: style.borderWidth,
				borderRadius: style.borderRadius,
				padding: style.padding,
				margin: style.margin,
				width: style.width,
				height: style.height,
				flexDirection: style.flexDirection,
				alignItems: style.alignItems,
				justifyContent: style.justifyContent,
				columnGap: style.columnGap,
				rowGap: style.rowGap,
			}
			: {},
	};
}

function selectorFor(element: Element): string {
	if (element.id) return `${element.tagName.toLowerCase()}#${cssEscape(element.id)}`;
	const testId = element.getAttribute("data-testid");
	if (testId) return `${element.tagName.toLowerCase()}[data-testid="${cssEscape(testId)}"]`;
	const parts: string[] = [];
	let current: Element | null = element;
	while (current && current.nodeType === Node.ELEMENT_NODE && parts.length < MAX_SELECTOR_DEPTH) {
		const tag = current.tagName.toLowerCase();
		if (tag === "html") break;
		let part = tag;
		const classes = Array.from(current.classList).slice(0, 2);
		if (classes.length > 0) part += `.${classes.map(cssEscape).join(".")}`;
		const index = nthOfType(current);
		if (index > 1 || hasSameTagSibling(current)) part += `:nth-of-type(${index})`;
		parts.unshift(part);
		current = current.parentElement;
	}
	return parts.join(" > ") || element.tagName.toLowerCase();
}

function nthOfType(element: Element): number {
	let index = 1;
	let sibling = element.previousElementSibling;
	while (sibling) { if (sibling.tagName === element.tagName) index += 1; sibling = sibling.previousElementSibling; }
	return index;
}

function hasSameTagSibling(element: Element): boolean {
	let sibling = element.previousElementSibling;
	while (sibling) { if (sibling.tagName === element.tagName) return true; sibling = sibling.previousElementSibling; }
	sibling = element.nextElementSibling;
	while (sibling) { if (sibling.tagName === element.tagName) return true; sibling = sibling.nextElementSibling; }
	return false;
}

function ariaName(element: Element): string {
	const label = compactText(element.getAttribute("aria-label") ?? "", 180);
	if (label) return label;
	const labelledBy = element.getAttribute("aria-labelledby");
	if (!labelledBy) return "";
	return compactText(labelledBy.split(/\s+/).map((id) => element.ownerDocument.getElementById(id)?.textContent ?? "").join(" "), 180);
}

function elementText(element: Element, maxLength: number): string {
	return compactText((element as HTMLElement).innerText ?? element.textContent ?? "", maxLength);
}

function cssEscape(value: string): string {
	return globalThis.CSS?.escape ? globalThis.CSS.escape(value) : value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}

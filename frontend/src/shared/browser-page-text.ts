// Keep self-contained: the desktop wait predicate embeds this function as source.
export function pageText(document: Document, element?: Element): string {
	const MAX_TEXT = 50_000;
	const target = (element ?? document.body ?? document.documentElement) as HTMLElement | null;
	if (!target) return "";
	const text = typeof target.innerText === "string" ? target.innerText : (target.textContent ?? "");
	return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}

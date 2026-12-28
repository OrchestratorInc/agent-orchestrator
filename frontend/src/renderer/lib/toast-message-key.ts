import type { i18n } from "i18next";
import { appI18n } from "../i18n/instance";
import { DEFAULT_LOCALE } from "../i18n/locales";

// Names an error toast for telemetry without sending what it says. Toast
// titles are catalog messages (`t("shell.copyFailed")`), so the title is looked
// up in the catalog it came from and only the key leaves the machine. A title
// that is not a catalog message, such as raw error text, has no key. Neither
// has one that more than one message could have made: two keys with the same
// text, or two templates the title fits. A guessed key would name the wrong
// message and still pass every later check.

type Template = { key: string; parts: string[] };
/** `exact` holds null for text that more than one key has. */
type CatalogIndex = { size: number; exact: Map<string, string | null>; templates: Template[] };

const PLACEHOLDER = /\{\{[^{}]*\}\}/;
/** A template with fewer fixed characters than this could match almost any title. */
const MIN_TEMPLATE_LITERAL = 6;

const indexes = new WeakMap<i18n, Map<string, CatalogIndex>>();

function catalogIndex(instance: i18n, locale: string): CatalogIndex | undefined {
	const catalog = instance.getResourceBundle(locale, "translation") as Record<string, unknown> | undefined;
	if (!catalog) return undefined;
	const keys = Object.keys(catalog);
	// A locale's catalog arrives once, after start; rebuild if it has grown.
	let byLocale = indexes.get(instance);
	if (!byLocale) {
		byLocale = new Map();
		indexes.set(instance, byLocale);
	}
	const cached = byLocale.get(locale);
	if (cached?.size === keys.length) return cached;
	const index: CatalogIndex = { size: keys.length, exact: new Map(), templates: [] };
	for (const key of keys) {
		const message = catalog[key];
		if (typeof message !== "string" || !message) continue;
		const parts = message.split(PLACEHOLDER);
		if (parts.length === 1) {
			index.exact.set(message, index.exact.has(message) ? null : key);
			continue;
		}
		const literal = parts.reduce((total, part) => total + part.trim().length, 0);
		if (literal >= MIN_TEMPLATE_LITERAL) index.templates.push({ key, parts });
	}
	byLocale.set(locale, index);
	return index;
}

/** Whether `title` is `parts` with something filled into each gap, in order. */
function fillsTemplate(title: string, parts: string[]): boolean {
	const first = parts[0] ?? "";
	const last = parts.at(-1) ?? "";
	if (!title.startsWith(first)) return false;
	let at = first.length;
	for (const part of parts.slice(1, -1)) {
		const found = title.indexOf(part, at);
		if (found === -1) return false;
		at = found + part.length;
	}
	return title.length - last.length >= at && title.endsWith(last);
}

/**
 * The message-catalog key a toast title was made from, in the app's language
 * or the English it falls back to. Undefined when the title is not a catalog
 * message, or when more than one message could have made it.
 */
export function toastMessageKey(title: string, instance: i18n = appI18n): string | undefined {
	if (!title) return undefined;
	const locales = instance.language && instance.language !== DEFAULT_LOCALE ? [instance.language, DEFAULT_LOCALE] : [DEFAULT_LOCALE];
	for (const locale of locales) {
		const index = catalogIndex(instance, locale);
		if (!index) continue;
		const exact = index.exact.get(title);
		// Null: the text is in this catalog under more than one key.
		if (exact !== undefined) return exact ?? undefined;
		const fits = index.templates.filter((candidate) => fillsTemplate(title, candidate.parts));
		if (fits.length > 0) return fits.length === 1 ? fits[0]!.key : undefined;
	}
	return undefined;
}

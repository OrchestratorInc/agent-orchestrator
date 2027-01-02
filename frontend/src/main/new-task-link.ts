import type { NewTaskLink } from "../shared/deep-links";

type NewTaskLinkVerdict = { ok: true; link: NewTaskLink } | { ok: false };

const MAX_LINK = 32 * 1024;
const MAX_PROMPT_BYTES = 8 * 1024;
const MAX_ID = 200;
// Control characters except tab and newline, plus every character that shows nothing or changes direction.
const UNSAFE = /(?![\t\n])[\p{Cc}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\ufff9-\ufffc\u{13441}\u{13442}\u{16fe4}\u{1d159}]/u;
// Standard emoji may contain joiners and variation selectors; the list is fixed, so they cannot hide text.
const EMOJI = new RegExp("\\p{RGI_Emoji}", "gv");

/** Null when the URL is not a new-task link, so other handlers get it. */
export function classifyNewTaskLink(raw: string): NewTaskLinkVerdict | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "ao-app:" || url.hostname !== "new-task") return null;
	if (raw.length > MAX_LINK || !/^\/*$/.test(url.pathname)) return { ok: false };
	const prompt = (url.searchParams.get("prompt") ?? "").replace(/\r\n/g, "\n").trim();
	if (!prompt || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES || hasUnsafe(prompt)) return { ok: false };
	return { ok: true, link: { prompt, projectId: readId(url.searchParams, "project"), agent: readId(url.searchParams, "agent") } };
}

function readId(params: URLSearchParams, name: string): string | undefined {
	const id = params.get(name);
	return id && id.length <= MAX_ID && !hasUnsafe(id) ? id : undefined;
}

function hasUnsafe(text: string): boolean {
	return UNSAFE.test(text.replace(EMOJI, "x"));
}

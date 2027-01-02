import { useSyncExternalStore } from "react";
import {
	annotationElementKind,
	browserAnnotationMessageFits,
	createBrowserAnnotationSession,
	formatBrowserAnnotationMessage,
	type BrowserAnnotationContext,
	type BrowserSavedAnnotation,
} from "../../../shared/browser/browser-annotations";
import type { AnnotateMark } from "./annotatePicker";

export type PreviewComment = {
	id: string;
	context: BrowserAnnotationContext;
	body: string;
	pageURL: string;
	createdAt: string;
};

const EMPTY: readonly PreviewComment[] = [];
const queues = new Map<string, readonly PreviewComment[]>();
const listeners = new Set<() => void>();
let nextId = 0;

function emit(key: string, next: readonly PreviewComment[]) {
	if (next.length) queues.set(key, next);
	else queues.delete(key);
	for (const listener of listeners) listener();
}

export function previewComments(key: string): readonly PreviewComment[] {
	return queues.get(key) ?? EMPTY;
}

// The agent's address for the page is fixed when the comment is made: the preview may move before it is sent.
export function addPreviewComment(
	key: string,
	context: BrowserAnnotationContext,
	body: string,
	agentURL: (page: string) => string = (page) => page,
	now = new Date(),
): PreviewComment {
	nextId += 1;
	const comment: PreviewComment = { id: `preview-${now.getTime()}-${nextId}`, context, body, pageURL: agentURL(pageOf(context.url)), createdAt: now.toISOString() };
	emit(key, [...previewComments(key), comment]);
	return comment;
}

export function updatePreviewComment(key: string, id: string, body: string): boolean {
	const current = previewComments(key);
	if (!current.some((comment) => comment.id === id)) return false;
	emit(key, current.map((comment) => comment.id === id ? { ...comment, body } : comment));
	return true;
}

export function removePreviewComments(key: string, ids: readonly string[]) {
	const drop = new Set(ids);
	emit(key, previewComments(key).filter((comment) => !drop.has(comment.id)));
}

// Matches by identity: a comment edited during the send is a new object and stays queued.
export function removeSentPreviewComments(key: string, sent: readonly PreviewComment[]) {
	const drop = new Set(sent);
	emit(key, previewComments(key).filter((comment) => !drop.has(comment)));
}

export function usePreviewComments(key: string): readonly PreviewComment[] {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => previewComments(key),
	);
}

// A hash route ("#/settings") is its own page; a plain anchor ("#reviews") is not.
function pageOf(url: string): string {
	const hash = url.indexOf("#");
	return hash < 0 || /^#!?\//.test(url.slice(hash)) ? url : url.slice(0, hash);
}

function byPage(comments: readonly PreviewComment[], pageOfComment: (comment: PreviewComment) => string): Map<string, PreviewComment[]> {
	const pages = new Map<string, PreviewComment[]>();
	for (const comment of comments) {
		const page = pageOfComment(comment);
		const onPage = pages.get(page);
		if (onPage) onPage.push(comment);
		else pages.set(page, [comment]);
	}
	return pages;
}

const viewedPage = (comment: PreviewComment) => pageOf(comment.context.url);
// Grouped by both addresses so a message never repeats a marker's number.
const sentPage = (comment: PreviewComment) => `${comment.pageURL}\n${viewedPage(comment)}`;

function markerNumbers(comments: readonly PreviewComment[]): Map<PreviewComment, number> {
	return new Map([...byPage(comments, viewedPage).values()].flatMap((onPage) => onPage.map((comment, index) => [comment, index + 1] as const)));
}

// Only the shown page's marks: a page must not receive comments made on another.
export function previewCommentMarks(comments: readonly PreviewComment[], shownURL: string | undefined): AnnotateMark[] {
	if (!shownURL) return [];
	const onPage = byPage(comments, viewedPage).get(pageOf(shownURL)) ?? [];
	return onPage.map((comment, index) => ({
		id: comment.id,
		number: index + 1,
		url: comment.context.url,
		selector: comment.context.selector,
	}));
}

export function previewCommentLabel(context: BrowserAnnotationContext, maxName = 40): string {
	const kind = annotationElementKind(context);
	const name = (context.ariaLabel || context.visibleText || "").replace(/\s+/g, " ").trim();
	if (!name) return kind;
	return `${kind} · “${name.length > maxName ? `${name.slice(0, maxName - 1).trimEnd()}…` : name}”`;
}

// The review sheet's rows, numbered as the markers are; pages are named only when there is more than one.
export function previewCommentRows(comments: readonly PreviewComment[]): { id: string; label: string; feedback: string }[] {
	const numbers = markerNumbers(comments);
	const pages = [...byPage(comments, viewedPage).entries()].map(([url, onPage]) => ({ url, title: onPage.find((comment) => comment.context.title)?.context.title }));
	const names = new Map(pages.map(({ url, title }) => [url, title && pages.filter((page) => page.title === title).length === 1 ? title : url]));
	return comments.map((comment) => {
		const label = `${numbers.get(comment)} · ${previewCommentLabel(comment.context, 24)}`;
		return { id: comment.id, label: pages.length > 1 ? `${names.get(viewedPage(comment))} · ${label}` : label, feedback: comment.body };
	});
}

export type PreviewPageSource = { url: string; source: "file" | "artifact" | "url"; sourceUrl?: string };

export function agentPageURL(viewed: string, preview: PreviewPageSource | null | undefined): string {
	if (!preview) return viewed;
	let page: URL, phone: URL;
	try {
		page = new URL(viewed);
		phone = new URL(preview.url);
	} catch {
		return viewed;
	}
	if (page.origin !== phone.origin) return viewed;
	if (preview.source === "url") {
		if (!preview.sourceUrl) return viewed;
		try {
			const source = new URL(new URL(preview.sourceUrl).origin);
			source.pathname = page.pathname;
			source.search = page.search;
			source.hash = page.hash;
			return source.href;
		} catch {
			return viewed;
		}
	}
	const marker = preview.source === "artifact" ? "/preview/artifacts/" : "/preview/files/";
	const at = phone.pathname.indexOf(marker);
	const route = at < 0 ? "" : phone.pathname.slice(0, at + marker.length);
	if (!route || !page.pathname.startsWith(route)) return viewed;
	try {
		const path = page.pathname.slice(route.length).split("/").map(decodeURIComponent).join("/");
		const local = `${path}${page.search}${page.hash}`;
		return preview.source === "artifact" ? `${local} (session artifact)` : local;
	} catch {
		return viewed;
	}
}

export type PreviewCommentMessages = {
	messages: Array<{ message: string; comments: PreviewComment[] }>;
	tooLong: PreviewComment[];
};

// One page per message (the format names one), split so the length limit never cuts a comment.
export function previewCommentMessages(comments: readonly PreviewComment[]): PreviewCommentMessages {
	const tooLong: PreviewComment[] = [];
	const numbers = markerNumbers(comments);
	const messages = [...byPage(comments, sentPage).values()].flatMap((onPage) => {
		const url = onPage[0].pageURL;
		const title = onPage.find((comment) => comment.context.title)?.context.title;
		const numbered = onPage.map((comment) => ({ comment, number: numbers.get(comment)!, context: comment.context, body: comment.body }));
		const payload = (batch: typeof numbered) => {
			const session = createBrowserAnnotationSession(url, title);
			session.annotations = batch.map(({ comment, number, context, body }): BrowserSavedAnnotation => ({
				id: comment.id,
				number,
				kind: "comment",
				body,
				target: { context },
				adjustments: [],
				createdAt: comment.createdAt,
				updatedAt: comment.createdAt,
			}));
			return { session };
		};
		const batches: Array<typeof numbered> = [];
		for (const entry of numbered) {
			const last = batches.at(-1);
			if (last && browserAnnotationMessageFits(payload([...last, entry]))) {
				last.push(entry);
				continue;
			}
			const alone = withoutElementText(entry, (candidate) => browserAnnotationMessageFits(payload([candidate])));
			if (alone) batches.push([alone]);
			else tooLong.push(entry.comment);
		}
		return batches.map((batch) => ({
			message: formatBrowserAnnotationMessage(payload(batch)),
			comments: batch.map(({ comment }) => comment),
		}));
	});
	return { messages, tooLong };
}

// The element's text gives way so a comment can go alone; the comment itself is never cut.
function withoutElementText<T extends { context: BrowserAnnotationContext }>(entry: T, fits: (entry: T) => boolean): T | null {
	let next = entry;
	for (const field of ["selectedText", "visibleText", "ariaLabel"] as const) {
		while (!fits(next) && next.context[field]) {
			const value = next.context[field]!;
			next = { ...next, context: { ...next.context, [field]: value.length > 8 ? value.slice(0, Math.floor(value.length / 2)) : undefined } };
		}
	}
	return fits(next) ? next : null;
}

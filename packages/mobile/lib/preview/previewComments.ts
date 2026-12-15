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

export function addPreviewComment(key: string, context: BrowserAnnotationContext, body: string, now = new Date()): PreviewComment {
	nextId += 1;
	const comment: PreviewComment = { id: `preview-${now.getTime()}-${nextId}`, context, body, createdAt: now.toISOString() };
	emit(key, [...previewComments(key), comment]);
	return comment;
}

export function updatePreviewComment(key: string, id: string, body: string) {
	const current = previewComments(key);
	if (!current.some((comment) => comment.id === id)) return;
	emit(key, current.map((comment) => comment.id === id ? { ...comment, body } : comment));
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

function byPage(comments: readonly PreviewComment[]): Map<string, PreviewComment[]> {
	const pages = new Map<string, PreviewComment[]>();
	for (const comment of comments) {
		const page = pageOf(comment.context.url);
		const onPage = pages.get(page);
		if (onPage) onPage.push(comment);
		else pages.set(page, [comment]);
	}
	return pages;
}

export function previewCommentMarks(comments: readonly PreviewComment[]): AnnotateMark[] {
	return [...byPage(comments).values()].flatMap((onPage) => onPage.map((comment, index) => ({
		id: comment.id,
		number: index + 1,
		url: comment.context.url,
		selector: comment.context.selector,
		body: comment.body,
	})));
}

export function previewCommentLabel(context: BrowserAnnotationContext): string {
	const kind = annotationElementKind(context);
	const name = (context.ariaLabel || context.visibleText || "").replace(/\s+/g, " ").trim();
	if (!name) return kind;
	return `${kind} · “${name.length > 40 ? `${name.slice(0, 39).trimEnd()}…` : name}”`;
}

// Numbered as the markers are; pages are named only when there is more than one.
export function previewCommentSummary(comments: readonly PreviewComment[], pageName: (url: string) => string = (url) => url): string {
	const pages = [...byPage(comments)].map(([url, onPage]) => ({ url, onPage, title: onPage.find((comment) => comment.context.title)?.context.title }));
	const shared = (title: string) => pages.filter((page) => page.title === title).length > 1;
	return pages.map(({ url, onPage, title }) => {
		const lines = onPage.map((comment, index) => `${index + 1}. ${previewCommentLabel(comment.context)}: ${comment.body}`);
		if (pages.length === 1) return lines.join("\n");
		return [title && !shared(title) ? title : pageName(url), ...lines].join("\n");
	}).join("\n\n");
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

// One page per message (the format names one), split so the length limit never cuts a comment.
export function previewCommentMessages(
	comments: readonly PreviewComment[],
	pageURL: (viewed: string) => string = (viewed) => viewed,
): Array<{ message: string; comments: PreviewComment[] }> {
	return [...byPage(comments)].flatMap(([url, onPage]) => {
		const title = onPage.find((comment) => comment.context.title)?.context.title;
		const numbered = onPage.map((comment, index) => ({ comment, number: index + 1, context: comment.context, body: comment.body }));
		const payload = (batch: typeof numbered) => {
			const session = createBrowserAnnotationSession(pageURL(url), title);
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
			if (last && browserAnnotationMessageFits(payload([...last, entry]))) last.push(entry);
			else batches.push([shrinkToFit(entry, (alone) => browserAnnotationMessageFits(payload([alone])))]);
		}
		return batches.map((batch) => ({
			message: formatBrowserAnnotationMessage(payload(batch)),
			comments: batch.map(({ comment }) => comment),
		}));
	});
}

// A comment too large to go alone gives up its element's text before its own words.
function shrinkToFit<T extends { context: BrowserAnnotationContext; body: string }>(entry: T, fits: (entry: T) => boolean): T {
	let next = entry;
	for (const field of ["selectedText", "visibleText", "ariaLabel"] as const) {
		while (!fits(next) && next.context[field]) {
			const value = next.context[field]!;
			next = { ...next, context: { ...next.context, [field]: value.length > 8 ? value.slice(0, Math.floor(value.length / 2)) : undefined } };
		}
	}
	while (!fits(next) && next.body.length > 1) next = { ...next, body: next.body.slice(0, Math.floor(next.body.length * 0.9)) };
	return next;
}

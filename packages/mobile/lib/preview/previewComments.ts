import { useSyncExternalStore } from "react";
import {
	annotationElementKind,
	compactAnnotationText,
	createBrowserAnnotationSession,
	formatBrowserAnnotationMessage,
	type BrowserAnnotationContext,
	type BrowserSavedAnnotation,
} from "../../../shared/browser/browser-annotations";
import type { AnnotateMark } from "./annotatePicker";

/** A comment on one element of the app preview, waiting to go to the agent. */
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

/**
 * Queued comments are keyed by machine and session (see `reviewKey`), so
 * leaving the preview and coming back keeps them, as the desktop keeps its
 * browser annotations. They live only as long as the app does.
 */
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

export function usePreviewComments(key: string): readonly PreviewComment[] {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => previewComments(key),
	);
}

/** A page's address without its fragment: comments on `#a` and `#b` of one page go together. */
function pageOf(url: string): string {
	const hash = url.indexOf("#");
	return hash < 0 ? url : url.slice(0, hash);
}

/** Comments grouped by page, pages in the order they were first commented on. */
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

/** The markers the page overlay draws: each comment numbered within its page, as it will be sent. */
export function previewCommentMarks(comments: readonly PreviewComment[]): AnnotateMark[] {
	return [...byPage(comments).values()].flatMap((onPage) => onPage.map((comment, index) => ({
		id: comment.id,
		number: index + 1,
		url: comment.context.url,
		selector: comment.context.selector,
		body: comment.body,
	})));
}

/** "Button · “Save changes”": what a comment is on, for the composer and screen readers. */
export function previewCommentLabel(context: BrowserAnnotationContext): string {
	const kind = annotationElementKind(context);
	const name = compactAnnotationText(context.ariaLabel || context.visibleText || "", 40);
	return name ? `${kind} · “${name}”` : kind;
}

/**
 * The messages that carry `comments` to the agent, in the desktop browser's
 * `<browser_annotations>` format so the agent and both apps' transcripts read
 * them the same way. The format names one page, so comments on different pages
 * go as one message each, in the order their pages were first commented on.
 */
export function previewCommentMessages(comments: readonly PreviewComment[]): Array<{ message: string; ids: string[] }> {
	return [...byPage(comments)].map(([url, onPage]) => {
		const session = createBrowserAnnotationSession(url, onPage.find((comment) => comment.context.title)?.context.title);
		session.annotations = onPage.map((comment, index): BrowserSavedAnnotation => ({
			id: comment.id,
			number: index + 1,
			kind: "comment",
			body: comment.body,
			target: { context: comment.context },
			adjustments: [],
			createdAt: comment.createdAt,
			updatedAt: comment.createdAt,
		}));
		return { message: formatBrowserAnnotationMessage({ session }), ids: onPage.map((comment) => comment.id) };
	});
}

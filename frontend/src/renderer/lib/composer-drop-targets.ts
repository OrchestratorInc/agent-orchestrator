/**
 * Chat composers that can take files dropped anywhere in the window, not only
 * on the composer itself. The shell's window-level drop listener routes a file
 * drop that nothing else claimed (a terminal, a PR comment box) to the
 * composer nearest the drop point. A session, pull request or artifact dragged
 * onto a chat goes to that chat's composer (see reference-drag).
 */
import type { DraggedReference } from "./reference-drag";

export interface ComposerDropTarget {
	element: () => HTMLElement | null;
	/** Whether the composer takes files at all; one that does not is never a file drop's target. Default true. */
	takesFiles?: () => boolean;
	/** Whether the composer can take files right now (no send or staging in flight). */
	accepts: () => boolean;
	/** Attaches the files; false when the composer cannot take them right now. */
	attach: (files: File[]) => boolean;
	setDragging: (dragging: boolean) => void;
	/** Whether a dragged session, pull request or artifact can go in this composer now. */
	acceptsReference?: (reference: DraggedReference) => boolean;
	/** Puts a dropped session, pull request or artifact in the draft, as the `@` menu would. */
	addReference?: (reference: DraggedReference) => void;
	/** Shows what a drop of the reference held over this chat would add; undefined once it leaves or drops. */
	previewReference?: (reference: DraggedReference | undefined) => void;
}

/** A chat's whole surface: its messages and its composer. */
const CHAT_SURFACE_SELECTOR = ".cursor-chat-surface";

const targets = new Set<ComposerDropTarget>();
const lastFocused = new WeakMap<ComposerDropTarget, number>();
let focusCounter = 0;

export function registerComposerDropTarget(target: ComposerDropTarget): () => void {
	targets.add(target);
	return () => {
		targets.delete(target);
	};
}

export function noteComposerDropTargetFocus(target: ComposerDropTarget): void {
	lastFocused.set(target, ++focusCounter);
}

/**
 * The composer that owns a drop on `node`: walking up from the drop point, the
 * first ancestor holding a visible composer decides, so a drop in a split pane
 * or a side chat goes to that pane's composer. Ties go to the composer the user
 * last focused.
 */
export function composerDropTargetFor(node: EventTarget | null): ComposerDropTarget | undefined {
	const visible: Array<{ target: ComposerDropTarget; element: HTMLElement }> = [];
	for (const target of targets) {
		const element = target.element();
		if (element && isShown(element) && target.takesFiles?.() !== false) visible.push({ target, element });
	}
	if (visible.length === 0) return undefined;
	let ancestor: Node | null = node instanceof Node ? node : null;
	while (ancestor) {
		const scope = ancestor;
		const inside = visible.filter(({ element }) => scope.contains(element));
		if (inside.length > 0) return mostRecentlyFocused(inside.map(({ target }) => target));
		ancestor = ancestor.parentNode;
	}
	return mostRecentlyFocused(visible.map(({ target }) => target));
}

/**
 * The composer a reference dragged over `node` goes to: the one whose chat (the
 * chat surface around it, or the composer itself where it has none) holds
 * `node`, the innermost when chats nest. Unlike a file, a reference has no
 * window-wide fallback: only the chat under the pointer takes it.
 */
export function composerReferenceTargetFor(node: EventTarget | null, reference: DraggedReference): ComposerDropTarget | undefined {
	if (!(node instanceof Node)) return undefined;
	let best: { target: ComposerDropTarget; scope: Element } | undefined;
	for (const target of targets) {
		const element = target.element();
		if (!element || !isShown(element) || !target.acceptsReference?.(reference)) continue;
		const scope = element.closest(CHAT_SURFACE_SELECTOR) ?? element;
		if (!scope.contains(node)) continue;
		const inner = !best || (best.scope !== scope && best.scope.contains(scope));
		const sameChatLaterFocus = best?.scope === scope && (lastFocused.get(target) ?? 0) > (lastFocused.get(best.target) ?? 0);
		if (inner || sameChatLaterFocus) best = { target, scope };
	}
	return best?.target;
}

// Hidden panes stay laid out (`invisible` plus `inert`), and a modal dialog
// marks the app behind it aria-hidden, so layout alone does not mean shown.
function isShown(element: HTMLElement): boolean {
	return element.isConnected && element.getClientRects().length > 0 && !element.closest('[inert], [aria-hidden="true"]');
}

function mostRecentlyFocused(candidates: ComposerDropTarget[]): ComposerDropTarget {
	return candidates.reduce((best, candidate) =>
		(lastFocused.get(candidate) ?? 0) > (lastFocused.get(best) ?? 0) ? candidate : best);
}

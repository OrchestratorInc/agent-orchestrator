import { setSessionPreviewDragSuppressed } from "../hooks/useSessionPreviewHover";
import { beginPaneTabDrag } from "./pane-drag";
import { sessionPaneKey } from "./pane-split";
import { prTabKey } from "./pr-tabs";
import { sessionLink } from "./session-links";

/**
 * Rows that stand for a session or a pull request elsewhere in the app (the
 * sidebar's sessions, a session's PR links) lift into the same drag as a tab:
 * dropped beside a pane a session is watched there, dropped on the tab strip
 * it opens as a tab, and dropped on a composer it becomes the same chip the
 * `@` menu puts there.
 *
 * The pane drag only carries a key. What a row's drop on a composer inserts is
 * kept here for as long as the row is held, so a tab or a pane's header with
 * the same key (a session already in a split) still moves as a tab and never
 * turns into a mention.
 */
export type DragReference =
	| { kind: "session"; sessionId: string; href: string; title: string; provider: string }
	| { kind: "link"; href: string };

let held: { key: string; reference: DragReference } | null = null;

/** What the row being dragged under `key` stands for, while it is held. */
export function dragReferenceFor(key: string): DragReference | undefined {
	return held?.key === key ? held.reference : undefined;
}

/** Whether `key` is a row lifted from outside the tab strips, not a tab. */
export function isRowDrag(key: string): boolean {
	return held?.key === key;
}

type RowPointerEvent = {
	pointerId: number;
	clientX: number;
	clientY: number;
	button: number;
	target: EventTarget | null;
	currentTarget: HTMLElement;
};

function liftRow(
	event: RowPointerEvent,
	key: string,
	reference: DragReference,
	options: { column?: Element; immediate?: boolean },
	hooks: { onDetach?: () => void; onRelease?: () => void } = {},
): void {
	if (event.button !== 0) return;
	const entry = { key, reference };
	held = entry;
	// Let go after the release: the drop commits while the pointer-up is still
	// being captured, so it reads the reference before it goes.
	const release = (releaseEvent: PointerEvent) => {
		if (releaseEvent.pointerId !== event.pointerId) return;
		window.removeEventListener("pointerup", release);
		window.removeEventListener("pointercancel", release);
		if (held === entry) held = null;
		hooks.onRelease?.();
	};
	window.addEventListener("pointerup", release);
	window.addEventListener("pointercancel", release);
	beginPaneTabDrag(event, key, event.currentTarget, hooks.onDetach, options);
}

/**
 * A sidebar session row pulled out of the sidebar's side. Up and down stays
 * the list's own reorder, and a press with nowhere to drop does nothing new.
 */
export function liftSessionRow(
	event: RowPointerEvent,
	session: { id: string; workspaceId: string; title: string; provider: string },
): void {
	let lifted = false;
	liftRow(
		event,
		sessionPaneKey(session.id),
		{ kind: "session", sessionId: session.id, href: sessionLink(session.workspaceId, session.id), title: session.title.trim() || session.id, provider: session.provider },
		{ column: event.currentTarget.closest('[data-sidebar="sidebar"]') ?? undefined },
		{
			// The list's reorder ends first (which lets previews back), then the
			// row's preview card stays away until the lifted row is let go.
			onDetach: () => {
				stopListReorder();
				lifted = true;
				setSessionPreviewDragSuppressed(true);
			},
			onRelease: () => {
				if (lifted) setSessionPreviewDragSuppressed(false);
				lifted = false;
			},
		},
	);
}

/**
 * A pull request's row (its card in the right sidebar). It sits in no list of
 * its own, so it lifts as soon as it moves; a press that stays put is a click.
 */
export function liftPullRequestRow(event: RowPointerEvent, url: string): void {
	liftRow(event, prTabKey(url), { kind: "link", href: url }, { immediate: true });
}

/**
 * dnd-kit's pointer sensor cancels a reorder on an Escape keydown, matched by
 * `code`. With no `key` the app's own Escape handlers (which read `key`) take
 * it for nothing, and the row's lift is not yet live when it fires.
 */
function stopListReorder(): void {
	document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape" }));
}

/**
 * Sessions, pull requests and artifacts dragged onto a chat. Dropped there they
 * go in its composer the way the `@` menu puts them: a session or a pull
 * request as its chip, an artifact as an attached file.
 *
 * Nothing follows the pointer: the cursor alone says a drag is on, and the
 * chat under it lights its composer (data-dragging) where the drop would land.
 * With split panes, a session held over the center outside a composer box
 * lights the side of the pane it would open on instead (see dropTargetAt).
 * Rows and chips start a native drag (startReferenceDrag). A sidebar session
 * row is a sortable list item whose pointer drag reorders the list, so it
 * lifts out of the list only once the pointer leaves the sidebar
 * (liftReferenceFromColumn). A link anywhere in the app (a pull request or
 * session chip in a message, a pull request in the sidebar) drags its
 * reference without any wiring of its own (see dragFromLink).
 */
import type { DragEvent as ReactDragEvent, PointerEvent as ReactPointerEvent } from "react";
import { setSessionPreviewDragSuppressed } from "../hooks/useSessionPreviewHover";
import type { ArtifactRow } from "./artifacts";
import { composerReferenceTargetFor, type ComposerDropTarget } from "./composer-drop-targets";
import { isPullRequestLink } from "./link-preload";
import { createDropPreview, type PaneDropResolution } from "./pane-drag";
import { sessionPaneTargetFor } from "./session-pane-target";
import { artifactLink, parseSessionLink, sessionLink } from "./session-links";

/** Marks a drag as a reference. Its payload stays here: a drag shows only its types until the drop. */
export const REFERENCE_DRAG_TYPE = "application/x-ao-reference";

export type DraggedReference =
	| { kind: "session"; href: string; title: string; provider: string }
	| { kind: "link"; href: string }
	| { kind: "artifact"; row: ArtifactRow }
	| { kind: "bot"; projectId: string; hostId?: string };

/** How far past the sidebar's edge a row has to go before it leaves the list. */
const LIFT_DISTANCE_PX = 14;

// The image under the cursor during a native drag: one transparent pixel, made
// ahead of the first drag because setDragImage needs it decoded.
const BLANK_PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const blankImage = typeof Image === "undefined" ? undefined : Object.assign(new Image(), { src: BLANK_PIXEL });

let highlighted: ComposerDropTarget | undefined;

function highlight(target: ComposerDropTarget | undefined, reference?: DraggedReference): void {
	if (highlighted === target) return;
	highlighted?.setDragging(false);
	highlighted?.previewReference?.(undefined);
	highlighted = target;
	target?.setDragging(true);
	if (reference) target?.previewReference?.(reference);
}

let splitPreview: ReturnType<typeof createDropPreview> | undefined;

function showSplit(resolution: PaneDropResolution | undefined): void {
	if (!resolution) {
		splitPreview?.show(null);
		return;
	}
	splitPreview ??= createDropPreview();
	splitPreview.show(resolution);
}

function endSplit(): void {
	splitPreview?.remove();
	splitPreview = undefined;
}

type DropTarget = { composer?: ComposerDropTarget; split?: PaneDropResolution };

/**
 * Where a reference held at this point lands. Over a composer box it goes in
 * the message; a session anywhere else in the center opens as a pane on the
 * side it points at, where the view on screen takes it; elsewhere in a chat
 * it goes in that chat's message.
 */
function dropTargetAt(node: EventTarget | null, x: number, y: number, reference: DraggedReference): DropTarget {
	const composer = composerReferenceTargetFor(node, reference);
	if (composer && node instanceof Node && composer.element()?.contains(node)) return { composer };
	const sessionId = reference.kind === "session" ? parseSessionLink(reference.href)?.sessionId : undefined;
	const split = sessionId ? sessionPaneTargetFor(sessionId)?.dropAt(sessionId, x, y) ?? undefined : undefined;
	return split ? { split } : { composer };
}

function showTarget(target: DropTarget, reference: DraggedReference): void {
	highlight(target.composer, reference);
	showSplit(target.split);
}

/** The link a reference is, for a drop outside a chat (a text field, another app). */
function referenceHref(reference: DraggedReference): string | undefined {
	if (reference.kind === "bot") return undefined;
	if (reference.kind !== "artifact") return reference.href;
	const { projectId, sessionId, path } = reference.row;
	return projectId ? artifactLink(projectId, sessionId, path) : undefined;
}

/**
 * Starts a native drag of `reference`, from a draggable row's or chip's
 * onDragStart. Until it ends, the window routes it: a chat under the pointer
 * takes it, and nothing else in the app sees it.
 */
export function startReferenceDrag(event: DragEvent | ReactDragEvent, reference: DraggedReference): void {
	const transfer = event.dataTransfer;
	if (!transfer) return;
	// A draggable around this one (a sortable card) keeps its own drag out of it.
	event.stopPropagation();
	transfer.effectAllowed = "copy";
	transfer.setData(REFERENCE_DRAG_TYPE, reference.kind);
	const href = referenceHref(reference);
	if (href) {
		transfer.setData("text/uri-list", href);
		transfer.setData("text/plain", href);
	}
	if (blankImage) transfer.setDragImage(blankImage, 0, 0);
	routeNativeDrag(reference);
}

// The drag being routed now. A source removed mid-drag (a card that closed) never
// gets its dragend to the window, so a drop, or the next drag, ends it instead.
let endRoutedDrag: (() => void) | undefined;

function routeNativeDrag(reference: DraggedReference): void {
	endRoutedDrag?.();
	const isReference = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes(REFERENCE_DRAG_TYPE);
	// Capture on the window, ahead of every other drag listener: the composer's
	// own editor would otherwise paste the link as text, and the shell's file
	// drop would see a drag that is not its.
	const over = (event: DragEvent) => {
		if (!isReference(event)) return;
		event.stopPropagation();
		const target = dropTargetAt(event.target, event.clientX, event.clientY, reference);
		showTarget(target, reference);
		if (!target.composer && !target.split) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
	};
	const leave = (event: DragEvent) => {
		if (!isReference(event)) return;
		event.stopPropagation();
		// Out of the window: the next dragover, if it comes back, lights the chat again.
		if (!event.relatedTarget) showTarget({}, reference);
	};
	const drop = (event: DragEvent) => {
		if (!isReference(event)) return;
		event.stopPropagation();
		const target = dropTargetAt(event.target, event.clientX, event.clientY, reference);
		end();
		if (!target.composer && !target.split) return;
		event.preventDefault();
		if (target.split) target.split.commit();
		else target.composer?.addReference?.(reference);
	};
	const end = () => {
		if (endRoutedDrag === end) endRoutedDrag = undefined;
		highlight(undefined);
		endSplit();
		window.removeEventListener("dragenter", over, true);
		window.removeEventListener("dragover", over, true);
		window.removeEventListener("dragleave", leave, true);
		window.removeEventListener("drop", drop, true);
		window.removeEventListener("dragend", end, true);
	};
	window.addEventListener("dragenter", over, true);
	window.addEventListener("dragover", over, true);
	window.addEventListener("dragleave", leave, true);
	window.addEventListener("drop", drop, true);
	window.addEventListener("dragend", end, true);
	endRoutedDrag = end;
}

/** What makes a card or row drag its artifact onto a chat; nothing while it is not known. */
export function artifactDragProps(row: ArtifactRow | undefined): { draggable?: true; onDragStart?: (event: ReactDragEvent) => void } {
	// A bundle reads as its entry file alone, so it is left out, as the attach picker leaves it out.
	if (!row || row.bundle) return {};
	return { draggable: true, onDragStart: (event) => startReferenceDrag(event, { kind: "artifact", row }) };
}

/** What makes an element that is not a link drag a pull request onto a chat. */
export function pullRequestDragProps(url: string): { draggable: true; onDragStart: (event: ReactDragEvent) => void } {
	return { draggable: true, onDragStart: (event) => startReferenceDrag(event, { kind: "link", href: url }) };
}

/** A local session as the chip a drop onto a chat puts in its message. */
export function sessionReference(projectId: string, session: { id: string; title?: string; provider?: string }): DraggedReference {
	return { kind: "session", href: sessionLink(projectId, session.id), title: session.title?.trim() || session.id, provider: session.provider ?? "" };
}

// A dragged link carries what it names: a pull request, or a session by its
// `ao://` link with the link's text as its title (`data-provider` names its
// agent where the link knows it). Bubble phase, after React's handlers, so an
// element that starts its own reference drag (stopping the event) wins.
function dragFromLink(event: DragEvent): void {
	const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
	const href = anchor?.getAttribute("href");
	if (!anchor || !href || event.defaultPrevented) return;
	if (isPullRequestLink(href)) {
		startReferenceDrag(event, { kind: "link", href });
		return;
	}
	if (!parseSessionLink(href)) return;
	const title = anchor.textContent?.replace(/\s+/g, " ").trim() ?? "";
	startReferenceDrag(event, { kind: "session", href, title, provider: anchor.getAttribute("data-provider") ?? "" });
}

if (typeof window !== "undefined") window.addEventListener("dragstart", dragFromLink);

/**
 * Lets a sortable row (a sidebar session) be dragged onto a chat: inside its
 * column the pointer drag stays the list's reorder; once it leaves the column
 * `onLift` stops the reorder and the row is a reference until the release.
 */
export function liftReferenceFromColumn(
	event: ReactPointerEvent<HTMLElement>,
	reference: DraggedReference,
	options: { column: Element | null; onLift?: () => void; onEnd?: () => void },
): void {
	const { column } = options;
	if (event.button !== 0 || !column) return;
	const { left, right } = column.getBoundingClientRect();
	let lifted = false;
	const targetAt = (x: number, y: number) => dropTargetAt(document.elementFromPoint(x, y), x, y, reference);
	const move = (moveEvent: PointerEvent) => {
		if (!lifted) {
			if (moveEvent.clientX >= left - LIFT_DISTANCE_PX && moveEvent.clientX <= right + LIFT_DISTANCE_PX) return;
			lifted = true;
			options.onLift?.();
		}
		const target = targetAt(moveEvent.clientX, moveEvent.clientY);
		showTarget(target, reference);
		document.documentElement.dataset.referenceDrag = target.composer || target.split ? "copy" : "lifted";
	};
	const finish = (release?: PointerEvent) => {
		window.removeEventListener("pointermove", move, true);
		window.removeEventListener("pointerup", up, true);
		window.removeEventListener("pointercancel", cancel, true);
		window.removeEventListener("keydown", key, true);
		if (!lifted) return;
		const target = release ? targetAt(release.clientX, release.clientY) : undefined;
		highlight(undefined);
		endSplit();
		delete document.documentElement.dataset.referenceDrag;
		// A release back over the row would click it open.
		window.addEventListener("click", swallowClick, { capture: true, once: true });
		setTimeout(() => window.removeEventListener("click", swallowClick, true), 0);
		if (target?.split) target.split.commit();
		else target?.composer?.addReference?.(reference);
		options.onEnd?.();
	};
	const up = (upEvent: PointerEvent) => finish(upEvent);
	const cancel = () => finish();
	const key = (keyEvent: KeyboardEvent) => {
		if (!lifted || keyEvent.key !== "Escape") return;
		keyEvent.preventDefault();
		keyEvent.stopPropagation();
		finish();
	};
	window.addEventListener("pointermove", move, true);
	window.addEventListener("pointerup", up, true);
	window.addEventListener("pointercancel", cancel, true);
	window.addEventListener("keydown", key, true);
}

/** A sidebar session row, pulled out past the sidebar's side onto a chat. */
export function liftSidebarSession(event: ReactPointerEvent<HTMLElement>, session: { id: string; workspaceId: string; title?: string; provider?: string }): void {
	liftReferenceFromColumn(event, sessionReference(session.workspaceId, session), {
		column: event.currentTarget.closest('[data-sidebar="sidebar"]'),
		// The list's reorder stops, and the row's preview card stays away until the row is let go.
		onLift: () => {
			cancelPointerReorder();
			setSessionPreviewDragSuppressed(true);
		},
		onEnd: () => setSessionPreviewDragSuppressed(false),
	});
}

/** A sidebar orchestrator row, pulled out past the sidebar's side onto a chat as its `@` chip. */
export function liftSidebarBot(event: ReactPointerEvent<HTMLElement>, bot: { projectId: string; hostId?: string }): void {
	liftReferenceFromColumn(event, { kind: "bot", ...bot }, {
		column: event.currentTarget.closest('[data-sidebar="sidebar"]'),
		onLift: () => {
			cancelPointerReorder();
			setSessionPreviewDragSuppressed(true);
		},
		onEnd: () => setSessionPreviewDragSuppressed(false),
	});
}

function swallowClick(event: MouseEvent): void {
	event.preventDefault();
	event.stopPropagation();
}

/**
 * Stops a dnd-kit pointer drag in progress, as Escape does. Only `code` is set,
 * so the app's own Escape handlers, which read `key`, leave it alone.
 */
export function cancelPointerReorder(): void {
	document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true }));
}

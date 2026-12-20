import { afterEach, describe, expect, it } from "vitest";
import { composerDropTargetFor, composerReferenceTargetFor, noteComposerDropTargetFocus, registerComposerDropTarget, type ComposerDropTarget } from "./composer-drop-targets";
import type { DraggedReference } from "./reference-drag";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	document.body.innerHTML = "";
});

function element(parent: HTMLElement, visible = true): HTMLElement {
	const node = document.createElement("div");
	parent.appendChild(node);
	// jsdom lays nothing out; a rendered element has at least one client rect.
	if (visible) node.getClientRects = () => [{}] as unknown as DOMRectList;
	return node;
}

function composer(form: HTMLElement): ComposerDropTarget {
	const target: ComposerDropTarget = { element: () => form, accepts: () => true, attach: () => true, setDragging: () => undefined };
	cleanups.push(registerComposerDropTarget(target));
	return target;
}

describe("composerDropTargetFor", () => {
	it("picks the composer in the pane the drop landed in", () => {
		const left = element(document.body);
		const right = element(document.body);
		const leftComposer = composer(element(left));
		const rightComposer = composer(element(right));
		expect(composerDropTargetFor(element(left))).toBe(leftComposer);
		expect(composerDropTargetFor(element(right))).toBe(rightComposer);
	});

	it("falls back to the last focused composer when the drop is outside every pane", () => {
		const sidebar = element(document.body);
		const first = composer(element(element(document.body)));
		const second = composer(element(element(document.body)));
		noteComposerDropTargetFocus(second);
		expect(composerDropTargetFor(sidebar)).toBe(second);
		noteComposerDropTargetFocus(first);
		expect(composerDropTargetFor(sidebar)).toBe(first);
	});

	it("skips composers in inert or aria-hidden panes", () => {
		const shown = composer(element(document.body));
		const hiddenPane = element(document.body);
		hiddenPane.setAttribute("inert", "");
		composer(element(hiddenPane));
		const behindModal = element(document.body);
		behindModal.setAttribute("aria-hidden", "true");
		composer(element(behindModal));
		expect(composerDropTargetFor(element(hiddenPane))).toBe(shown);
		expect(composerDropTargetFor(element(behindModal))).toBe(shown);
	});

	it("ignores hidden and unregistered composers", () => {
		const pane = element(document.body);
		composer(element(pane, false));
		expect(composerDropTargetFor(element(pane))).toBeUndefined();
		const visible = composer(element(document.body));
		expect(composerDropTargetFor(element(pane))).toBe(visible);
		cleanups.splice(0).forEach((cleanup) => cleanup());
		expect(composerDropTargetFor(element(pane))).toBeUndefined();
	});
});

describe("file drops and composers that take no files", () => {
	it("never sends a file to a composer that takes none", () => {
		const pane = element(document.body);
		const form = element(pane);
		cleanups.push(registerComposerDropTarget({ element: () => form, takesFiles: () => false, accepts: () => true, attach: () => true, setDragging: () => undefined }));
		expect(composerDropTargetFor(element(pane))).toBeUndefined();
	});
});

describe("composerReferenceTargetFor", () => {
	const pr: DraggedReference = { kind: "link", href: "https://github.com/o/r/pull/1" };

	function chat(parent: HTMLElement): HTMLElement {
		const surface = element(parent);
		surface.className = "cursor-chat-surface";
		return surface;
	}

	function referenceComposer(form: HTMLElement, accepts: (reference: DraggedReference) => boolean = () => true): ComposerDropTarget {
		const target: ComposerDropTarget = { element: () => form, accepts: () => true, attach: () => true, setDragging: () => undefined, acceptsReference: accepts };
		cleanups.push(registerComposerDropTarget(target));
		return target;
	}

	it("sends a reference anywhere over a chat to that chat's composer", () => {
		const left = chat(document.body);
		const right = chat(document.body);
		const leftMessages = element(left);
		const leftComposer = referenceComposer(element(left));
		const rightComposer = referenceComposer(element(right));
		expect(composerReferenceTargetFor(leftMessages, pr)).toBe(leftComposer);
		expect(composerReferenceTargetFor(right, pr)).toBe(rightComposer);
	});

	it("has no fallback outside every chat", () => {
		const sidebar = element(document.body);
		const focused = referenceComposer(element(chat(document.body)));
		noteComposerDropTargetFocus(focused);
		expect(composerReferenceTargetFor(sidebar, pr)).toBeUndefined();
	});

	it("takes the innermost chat when chats nest", () => {
		const outer = chat(document.body);
		referenceComposer(element(outer));
		const inner = chat(outer);
		const innerComposer = referenceComposer(element(inner));
		expect(composerReferenceTargetFor(element(inner), pr)).toBe(innerComposer);
	});

	it("is only the composer itself where it has no chat around it", () => {
		const page = element(document.body);
		const form = element(page);
		const target = referenceComposer(form);
		expect(composerReferenceTargetFor(element(form), pr)).toBe(target);
		expect(composerReferenceTargetFor(page, pr)).toBeUndefined();
	});

	it("skips a composer that does not take the reference", () => {
		const surface = chat(document.body);
		referenceComposer(element(surface), (reference) => reference.kind !== "link");
		expect(composerReferenceTargetFor(surface, pr)).toBeUndefined();
	});
});

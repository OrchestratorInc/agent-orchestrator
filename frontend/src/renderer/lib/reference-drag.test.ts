import { fireEvent } from "@testing-library/react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerComposerDropTarget, type ComposerDropTarget } from "./composer-drop-targets";
import { liftReferenceFromColumn, REFERENCE_DRAG_TYPE, startReferenceDrag, type DraggedReference } from "./reference-drag";
import { registerSessionPaneTarget } from "./session-pane-target";

const cleanups: Array<() => void> = [];
afterEach(() => {
	// Ends any drag a test left on, so its routing never reaches the next test.
	fireEvent.dragEnd(window);
	for (const cleanup of cleanups.splice(0)) cleanup();
	document.body.innerHTML = "";
	delete document.documentElement.dataset.referenceDrag;
});

/** A DataTransfer stand-in: jsdom has none. */
function transfer() {
	const data = new Map<string, string>();
	return {
		effectAllowed: "uninitialized",
		dropEffect: "none",
		get types() {
			return [...data.keys()];
		},
		setData: (type: string, value: string) => void data.set(type, value),
		getData: (type: string) => data.get(type) ?? "",
		setDragImage: vi.fn(),
	};
}

function shown(node: HTMLElement): HTMLElement {
	node.getClientRects = () => [{}] as unknown as DOMRectList;
	return node;
}

/** A chat: its messages, and a composer that takes every reference. */
function chat() {
	const surface = shown(document.createElement("section"));
	surface.className = "cursor-chat-surface";
	const messages = document.createElement("div");
	const form = shown(document.createElement("form"));
	surface.append(messages, form);
	document.body.appendChild(surface);
	const target = {
		element: () => form,
		accepts: () => true,
		attach: () => true,
		setDragging: vi.fn(),
		acceptsReference: () => true,
		addReference: vi.fn(),
		previewReference: vi.fn(),
	} satisfies ComposerDropTarget;
	cleanups.push(registerComposerDropTarget(target));
	return { messages, target };
}

function source(reference: DraggedReference): HTMLElement {
	const row = document.createElement("div");
	row.draggable = true;
	row.addEventListener("dragstart", (event) => startReferenceDrag(event, reference));
	document.body.appendChild(row);
	return row;
}

describe("startReferenceDrag", () => {
	const pr: DraggedReference = { kind: "link", href: "https://github.com/o/r/pull/7" };

	it("marks the drag and carries the link for a drop outside the app", () => {
		const dataTransfer = transfer();
		fireEvent.dragStart(source(pr), { dataTransfer });
		expect(dataTransfer.types).toContain(REFERENCE_DRAG_TYPE);
		expect(dataTransfer.getData("text/uri-list")).toBe(pr.href);
		expect(dataTransfer.effectAllowed).toBe("copy");
		// Nothing follows the pointer but the cursor.
		expect(dataTransfer.setDragImage).toHaveBeenCalled();
	});

	it("lights the chat under the pointer and drops the reference in its composer", () => {
		const { messages, target } = chat();
		const row = source(pr);
		const dataTransfer = transfer();
		fireEvent.dragStart(row, { dataTransfer });
		fireEvent.dragOver(messages, { dataTransfer });
		expect(target.setDragging).toHaveBeenLastCalledWith(true);
		fireEvent.drop(messages, { dataTransfer });
		expect(target.addReference).toHaveBeenCalledWith(pr);
		expect(target.setDragging).toHaveBeenLastCalledWith(false);
		fireEvent.dragEnd(row, { dataTransfer });
	});

	it("opens a session dragged over the center as a pane, and keeps the composer box its chip", () => {
		const { messages, target } = chat();
		const commit = vi.fn();
		cleanups.push(registerSessionPaneTarget({
			sessionId: "here",
			canOpen: () => true,
			open: vi.fn(),
			showing: () => false,
			focusedPaneSessionId: () => undefined,
			dropAt: (id) => (id === "worker" ? { area: { left: 400, top: 0, width: 400, height: 600 }, commit } : null),
		}));
		const worker: DraggedReference = { kind: "session", href: "ao://sessions/proj/worker", title: "Worker", provider: "codex" };
		const row = source(worker);
		const dataTransfer = transfer();
		fireEvent.dragStart(row, { dataTransfer });
		fireEvent.dragOver(messages, { dataTransfer });
		expect(target.setDragging).not.toHaveBeenLastCalledWith(true);
		expect(document.querySelector(".pane-drop-area")).not.toBeNull();
		fireEvent.dragOver(target.element(), { dataTransfer });
		expect(target.setDragging).toHaveBeenLastCalledWith(true);
		expect(document.querySelector(".pane-drop-area")).toBeNull();
		fireEvent.dragOver(messages, { dataTransfer });
		fireEvent.drop(messages, { dataTransfer });
		expect(commit).toHaveBeenCalledOnce();
		expect(target.addReference).not.toHaveBeenCalled();
		expect(document.querySelector(".pane-drop-area")).toBeNull();
	});

	it("previews what the chat under the pointer would get, until the drag leaves or drops", () => {
		const { messages, target } = chat();
		const artifact: DraggedReference = { kind: "artifact", row: { path: "report.html", name: "report.html", kind: "html", updatedAt: "", sessionId: "s1", sessionTitle: "" } };
		const row = source(artifact);
		const dataTransfer = transfer();
		fireEvent.dragStart(row, { dataTransfer });
		fireEvent.dragOver(messages, { dataTransfer });
		expect(target.previewReference).toHaveBeenLastCalledWith(artifact);
		// Out of the window: the preview goes until the drag comes back.
		fireEvent.dragLeave(messages, { dataTransfer, relatedTarget: null });
		expect(target.previewReference).toHaveBeenLastCalledWith(undefined);
		fireEvent.dragOver(messages, { dataTransfer });
		expect(target.previewReference).toHaveBeenLastCalledWith(artifact);
		fireEvent.drop(messages, { dataTransfer });
		expect(target.previewReference).toHaveBeenLastCalledWith(undefined);
		expect(target.addReference).toHaveBeenCalledWith(artifact);
		fireEvent.dragEnd(row, { dataTransfer });
	});

	it("drops nothing outside every chat", () => {
		const { target } = chat();
		const sidebar = document.body.appendChild(document.createElement("nav"));
		const row = source(pr);
		const dataTransfer = transfer();
		fireEvent.dragStart(row, { dataTransfer });
		fireEvent.dragOver(sidebar, { dataTransfer });
		fireEvent.drop(sidebar, { dataTransfer });
		expect(target.addReference).not.toHaveBeenCalled();
		expect(target.setDragging).not.toHaveBeenCalledWith(true);
		fireEvent.dragEnd(row, { dataTransfer });
	});

	it("routes only the newest drag when an earlier one never ended", () => {
		const { messages, target } = chat();
		const other: DraggedReference = { kind: "link", href: "https://github.com/o/r/pull/8" };
		const dataTransfer = transfer();
		// The first source went away mid-drag, so its dragend never reached the window.
		fireEvent.dragStart(source(pr), { dataTransfer });
		fireEvent.dragStart(source(other), { dataTransfer });
		fireEvent.drop(messages, { dataTransfer });
		expect(target.addReference).toHaveBeenCalledTimes(1);
		expect(target.addReference).toHaveBeenCalledWith(other);
	});

	it("stops routing once the drag ends", () => {
		const { messages, target } = chat();
		const row = source(pr);
		const dataTransfer = transfer();
		fireEvent.dragStart(row, { dataTransfer });
		fireEvent.dragEnd(row, { dataTransfer });
		fireEvent.drop(messages, { dataTransfer });
		expect(target.addReference).not.toHaveBeenCalled();
	});
});

describe("dragged links", () => {
	it("drags a pull request link as its chip", () => {
		const { messages, target } = chat();
		const link = document.body.appendChild(document.createElement("a"));
		link.href = "https://github.com/o/r/pull/12";
		const dataTransfer = transfer();
		fireEvent.dragStart(link, { dataTransfer });
		fireEvent.drop(messages, { dataTransfer });
		expect(target.addReference).toHaveBeenCalledWith({ kind: "link", href: "https://github.com/o/r/pull/12" });
		fireEvent.dragEnd(link, { dataTransfer });
	});

	it("drags a session link as its session, titled by its words", () => {
		const { messages, target } = chat();
		const link = document.body.appendChild(document.createElement("a"));
		link.setAttribute("href", "ao://sessions/proj/sess");
		link.textContent = " Fix   the login ";
		const dataTransfer = transfer();
		fireEvent.dragStart(link, { dataTransfer });
		fireEvent.drop(messages, { dataTransfer });
		expect(target.addReference).toHaveBeenCalledWith({ kind: "session", href: "ao://sessions/proj/sess", title: "Fix the login", provider: "" });
		fireEvent.dragEnd(link, { dataTransfer });
	});

	it("leaves any other link to the browser", () => {
		const link = document.body.appendChild(document.createElement("a"));
		link.href = "https://example.com/";
		const dataTransfer = transfer();
		fireEvent.dragStart(link, { dataTransfer });
		expect(dataTransfer.types).not.toContain(REFERENCE_DRAG_TYPE);
	});
});

describe("liftReferenceFromColumn", () => {
	const session: DraggedReference = { kind: "session", href: "ao://sessions/proj/sess", title: "Fix the login", provider: "codex" };

	function lift(column: HTMLElement, options: { onLift?: () => void; onEnd?: () => void } = {}) {
		column.getBoundingClientRect = () => ({ left: 0, right: 200, top: 0, bottom: 800, width: 200, height: 800 }) as DOMRect;
		liftReferenceFromColumn({ button: 0 } as ReactPointerEvent<HTMLElement>, session, { column, ...options });
	}

	function pointer(type: string, clientX: number) {
		window.dispatchEvent(new MouseEvent(type, { clientX, clientY: 10, bubbles: true }));
	}

	it("stays the list's drag inside the column, and lifts once out of it", () => {
		const { messages, target } = chat();
		const column = document.body.appendChild(document.createElement("aside"));
		const onLift = vi.fn();
		const onEnd = vi.fn();
		document.elementFromPoint = vi.fn(() => messages);
		lift(column, { onLift, onEnd });
		pointer("pointermove", 150);
		expect(onLift).not.toHaveBeenCalled();
		pointer("pointermove", 400);
		expect(onLift).toHaveBeenCalledTimes(1);
		expect(target.setDragging).toHaveBeenLastCalledWith(true);
		expect(document.documentElement.dataset.referenceDrag).toBe("copy");
		pointer("pointerup", 400);
		expect(target.addReference).toHaveBeenCalledWith(session);
		expect(onEnd).toHaveBeenCalled();
		expect(document.documentElement.dataset.referenceDrag).toBeUndefined();
	});

	it("drops nothing when released inside the column", () => {
		const { target } = chat();
		const column = document.body.appendChild(document.createElement("aside"));
		const onLift = vi.fn();
		lift(column, { onLift });
		pointer("pointermove", 120);
		pointer("pointerup", 120);
		expect(onLift).not.toHaveBeenCalled();
		expect(target.addReference).not.toHaveBeenCalled();
	});

	it("puts a lifted row back on Escape", () => {
		const { messages, target } = chat();
		const column = document.body.appendChild(document.createElement("aside"));
		document.elementFromPoint = vi.fn(() => messages);
		lift(column);
		pointer("pointermove", 400);
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		pointer("pointerup", 400);
		expect(target.addReference).not.toHaveBeenCalled();
		expect(target.setDragging).toHaveBeenLastCalledWith(false);
	});
});

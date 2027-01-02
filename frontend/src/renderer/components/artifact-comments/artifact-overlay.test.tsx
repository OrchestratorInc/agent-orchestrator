import { renderHook } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { overlayInside, placeBeside, useArtifactOverlay } from "./artifact-overlay";
import { useDismissShown } from "./LocalArtifactComments";

describe("placeBeside", () => {
	afterEach(() => vi.restoreAllMocks());

	it("places a box under its anchor in the window, or above it without room", () => {
		const { result } = renderHook(() => useArtifactOverlay());
		vi.spyOn(window, "innerWidth", "get").mockReturnValue(1000);
		vi.spyOn(window, "innerHeight", "get").mockReturnValue(800);
		expect(placeBeside(result.current, { top: 100, bottom: 120, left: 50 }, 300, 100, 4)).toEqual({ top: 124, left: 50, maxHeight: 792 });
		expect(placeBeside(result.current, { top: 700, bottom: 720, left: 900 }, 300, 100, 4)).toEqual({ top: 596, left: 696, maxHeight: 792 });
		// Wider than the window: it keeps its left edge.
		expect(placeBeside(result.current, { top: 100, bottom: 120, left: 500 }, 1200, 100, 4).left).toBe(4);
	});

	it("keeps a box inside a dialog, placed from the dialog's corner", () => {
		const dialog = document.createElement("div");
		const layer = document.createElement("div");
		dialog.append(layer);
		document.body.append(dialog);
		vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 100, 600, 500));
		vi.spyOn(dialog, "clientWidth", "get").mockReturnValue(600);
		vi.spyOn(dialog, "clientHeight", "get").mockReturnValue(500);
		const overlay = overlayInside(layer, dialog);
		// Near the dialog's right and bottom edges: kept inside them, in the dialog's own coordinates.
		expect(placeBeside(overlay, { top: 520, bottom: 540, left: 700 }, 300, 100, 4)).toEqual({ top: 316, left: 296, maxHeight: 492 });
		// Its text scrolled above the dialog: the box stays inside it, not cut off at its top.
		expect(placeBeside(overlay, { top: 60, bottom: 80, left: 300 }, 300, 100, 4).top).toBe(4);
		expect(overlay.container).toBe(layer);
		dialog.remove();
	});
});

describe("useDismissShown", () => {
	afterEach(() => useArtifactCommentsStore.setState({ shown: null }));

	it("closes a note shown inside a dialog on a press elsewhere in that dialog, but not in another dialog over it", () => {
		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		const card = document.createElement("div");
		const text = document.createElement("p");
		dialog.append(card, text);
		const other = document.createElement("div");
		other.setAttribute("role", "dialog");
		document.body.append(dialog, other);
		const ref = createRef<HTMLDivElement>() as { current: HTMLDivElement | null };
		ref.current = card;
		useArtifactCommentsStore.setState({ shown: { key: "k", id: "n1" } });
		renderHook(() => useDismissShown(ref, true));

		other.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		expect(useArtifactCommentsStore.getState().shown).not.toBeNull();
		text.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		expect(useArtifactCommentsStore.getState().shown).toBeNull();
		dialog.remove();
		other.remove();
	});
});

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DragButton, dropPlace, PaneDropZones, PilotDragProvider } from "./PilotDrag";

afterEach(cleanup);

const over = (id: string, data: object, left = 100, width = 100) => ({ id, data: { current: data }, rect: { left, width } });

it("drops on the left half of a tab before it and on the right half after it", () => {
	const tab = over("tab:p1:tasks:a", { pane: "p1", zone: "middle", index: 2 });
	expect(dropPlace(tab, 120)).toEqual({ pane: "p1", zone: "middle", index: 2 });
	expect(dropPlace(tab, 180)).toEqual({ pane: "p1", zone: "middle", index: 3 });
});

it("keeps the place of the end of a row and of a pane zone", () => {
	expect(dropPlace(over("strip:p1", { pane: "p1", zone: "middle", index: 4 }), 500)).toEqual({ pane: "p1", zone: "middle", index: 4 });
	expect(dropPlace(over("zone:p1:left", { pane: "p1", zone: "left" }), 500)).toEqual({ pane: "p1", zone: "left" });
	expect(dropPlace(null, 0)).toBeUndefined();
	expect(dropPlace(over("zone:p1:left", {}), 0)).toBeUndefined();
});

it("shows the five zones only while something is dragged, and a click is not a drag", () => {
	const click = vi.fn();
	render(<PilotDragProvider>
		<DragButton tab={{ kind: "tasks", project: "p1" }} label="Project one" onClick={click}>Project one</DragButton>
		<div id="body"><PaneDropZones paneId="p1" /></div>
	</PilotDragProvider>);
	expect(document.querySelectorAll(".pilot-dropzone")).toHaveLength(0);
	const button = screen.getByRole("button", { name: "Project one" });
	// A press and release without a move is a click.
	fireEvent.pointerDown(button, { button: 0, isPrimary: true, pointerId: 1, clientX: 10, clientY: 10 });
	fireEvent.pointerUp(document, { pointerId: 1, clientX: 10, clientY: 10 });
	fireEvent.click(button);
	expect(click).toHaveBeenCalledOnce();
	expect(document.querySelectorAll(".pilot-dropzone")).toHaveLength(0);
	// A move of more than 6 pixels starts the drag.
	fireEvent.pointerDown(button, { button: 0, isPrimary: true, pointerId: 2, clientX: 10, clientY: 10 });
	fireEvent.pointerMove(document, { pointerId: 2, clientX: 40, clientY: 10 });
	expect([...document.querySelectorAll(".pilot-dropzone")].map(zone => zone.getAttribute("data-zone")).sort())
		.toEqual(["bottom", "left", "middle", "right", "top"]);
	fireEvent.pointerUp(document, { pointerId: 2, clientX: 40, clientY: 10 });
	expect(document.querySelectorAll(".pilot-dropzone")).toHaveLength(0);
});

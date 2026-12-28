import { useDndContext, type Active, type Over } from "@dnd-kit/core";
import { useEffect, useRef } from "react";
import { dropSlot, endRowDrag, hideDropLine, setRowDragCursor, showDropLine, type DropAxis } from "@aoagents/product-ui";

/** The order the list's own drop would commit for `over`, or null where it does not take the drop. */
export type SortableDropOrder = (active: Active, over: Over) => { ids: readonly string[]; next: string[] | null } | null;

/** Draws the drop line and drag cursor for the dnd-kit list it is rendered in. `indented` starts it past the row's tree indent. */
export function SortableDropLine({ order, axis = "y", indented = false }: { order: SortableDropOrder; axis?: DropAxis; indented?: boolean }) {
	const { active, activatorEvent, droppableContainers, over } = useDndContext();
	const orderRef = useRef(order);
	orderRef.current = order;
	const containersRef = useRef(droppableContainers);
	containersRef.current = droppableContainers;
	const overSeenRef = useRef(false);
	const dragging = active !== null;
	const pointer = dragging && !(activatorEvent instanceof KeyboardEvent);

	useEffect(() => {
		if (!dragging) return;
		overSeenRef.current = false;
		return endRowDrag;
	}, [dragging]);

	useEffect(() => {
		if (!active) return;
		if (over) overSeenRef.current = true;
		const plan = over ? orderRef.current(active, over) : null;
		if (pointer) setRowDragCursor(plan || !overSeenRef.current ? "grabbing" : "none");
		const slot = plan ? dropSlot(plan.ids, plan.next, String(active.id)) : null;
		const node = slot ? containersRef.current.getNodeFor(slot.id) : undefined;
		if (slot && node) showDropLine(node, slot.edge, axis, indented ? Number.parseFloat(getComputedStyle(node).paddingLeft) || 0 : 0);
		else hideDropLine();
	}, [active, axis, indented, over, pointer]);

	return null;
}

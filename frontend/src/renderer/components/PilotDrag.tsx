import {
	DndContext, DragOverlay, PointerSensor, pointerWithin, useDndContext, useDraggable, useDroppable, useSensor, useSensors,
	type CollisionDetection, type DragEndEvent, type DragStartEvent,
} from "@dnd-kit/core";
import { useState, type ButtonHTMLAttributes, type ReactNode, type Ref } from "react";
import { tabKey, type DropZone, type PilotTab } from "../lib/pilot-layout";
import { usePilotLayoutStore } from "../stores/pilot-layout-store";

/** What a drag carries: the tab that a drop opens, and the words that the ghost shows. */
type Payload = { tab: PilotTab; label: string };
/** What a drop target tells the drop: a pane, a zone and, for a tab row, a place in the row. */
type Place = { pane: string; zone: DropZone; index?: number };

const ZONES: DropZone[] = ["left", "right", "top", "bottom", "middle"];
// A place on a tab row wins over a zone of the pane body. The edges win over the middle.
const priority = (id: string) => id.startsWith("tab:") ? 0 : id.startsWith("strip:") ? 1 : 2 + ZONES.indexOf(id.split(":").pop() as DropZone);

export const pilotCollision: CollisionDetection = args =>
	pointerWithin(args).sort((a, b) => priority(String(a.id)) - priority(String(b.id))).slice(0, 1);

/** The place that a drop names. A drop on the right half of a tab goes after that tab. */
export function dropPlace(over: { id: string | number; data: { current?: unknown }; rect: { left: number; width: number } } | null, pointerX: number): Place | undefined {
	const place = over?.data.current as Place | undefined;
	if (!over || !place?.pane) return undefined;
	const onTab = String(over.id).startsWith("tab:") && place.index !== undefined;
	return onTab && pointerX > over.rect.left + over.rect.width / 2 ? { ...place, index: place.index! + 1 } : place;
}

/** One drag context for the project list, the agent list and the panes. */
export function PilotDragProvider({ children }: { children: ReactNode }) {
	const [active, setActive] = useState<Payload>();
	// A press that does not move 6 pixels is a click, so every button keeps its click.
	const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
	const start = (event: DragStartEvent) => setActive(event.active.data.current as Payload);
	const end = (event: DragEndEvent) => {
		setActive(undefined);
		const payload = event.active.data.current as Payload | undefined;
		const origin = event.activatorEvent as PointerEvent;
		const place = dropPlace(event.over as never, origin.clientX + event.delta.x);
		if (payload && place) usePilotLayoutStore.getState().drop(payload.tab, place);
	};
	return <DndContext sensors={sensors} collisionDetection={pilotCollision} onDragStart={start} onDragEnd={end} onDragCancel={() => setActive(undefined)}>
		{children}
		<DragOverlay dropAnimation={null}>{active && <div className="pilot-drag-ghost">{active.label}</div>}</DragOverlay>
	</DndContext>;
}

/**
 * A button that the user can press and drag to a pane. A press without a move is a click.
 * A wrapper such as `TooltipTrigger asChild` gives this button a ref and handlers.
 * Both stay: the ref goes to the wrapper and to the drag, and a wrapper handler
 * runs before the drag handler of the same event.
 */
export function DragButton({ tab, label, ref, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { tab: PilotTab; label: string; ref?: Ref<HTMLButtonElement> }) {
	const { setNodeRef, listeners, isDragging } = useDraggable({ id: "drag:" + tabKey(tab), data: { tab, label } satisfies Payload });
	const handlers: Record<string, (event: unknown) => void> = { ...(props as Record<string, (event: unknown) => void>) };
	for (const [name, own] of Object.entries(listeners ?? {}) as [string, (event: unknown) => void][]) {
		const outer = handlers[name];
		handlers[name] = event => { outer?.(event); own(event); };
	}
	return <button type="button" {...handlers} ref={node => {
		setNodeRef(node);
		if (typeof ref === "function") ref(node);
		else if (ref) ref.current = node;
	}} data-dragging={isDragging || undefined} />;
}

/** The wrapper of one tab. It can be dragged, and it takes a drop before or after itself. */
export function DragTab({ paneId, tab, label, index, className, children, ...props }:
	{ paneId: string; tab: PilotTab; label: string; index: number; className?: string; children: ReactNode; "data-active"?: boolean }) {
	const drag = useDraggable({ id: "drag:" + tabKey(tab), data: { tab, label } satisfies Payload });
	const drop = useDroppable({ id: "tab:" + paneId + ":" + tabKey(tab), data: { pane: paneId, zone: "middle", index } satisfies Place });
	return <div {...props} className={className} ref={node => { drag.setNodeRef(node); drop.setNodeRef(node); }} {...drag.listeners}
		data-dragging={drag.isDragging || undefined} data-drop={(drop.isOver && !drag.isDragging) || undefined}>{children}</div>;
}

/** Makes the empty space of a tab row a place for a drop at the end of the row. */
export function useTabRowDrop(paneId: string, count: number) {
	return useDroppable({ id: "strip:" + paneId, data: { pane: paneId, zone: "middle", index: count } satisfies Place });
}

/** The five zones of a pane. They show only while something is dragged. */
export function PaneDropZones({ paneId }: { paneId: string }) {
	const { active } = useDndContext();
	if (!active) return null;
	return <div className="pilot-dropzones" aria-hidden="true">{ZONES.map(zone => <Zone key={zone} paneId={paneId} zone={zone} />)}</div>;
}

function Zone({ paneId, zone }: { paneId: string; zone: DropZone }) {
	const { setNodeRef, isOver } = useDroppable({ id: "zone:" + paneId + ":" + zone, data: { pane: paneId, zone } satisfies Place });
	return <div ref={setNodeRef} className="pilot-dropzone" data-zone={zone} data-over={isOver || undefined} />;
}

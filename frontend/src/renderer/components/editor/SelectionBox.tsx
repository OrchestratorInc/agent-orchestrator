import { useRef, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { cn } from "../../lib/utils";

export const CORNERS = ["nw", "ne", "sw", "se"] as const;
export const EDGES = ["n", "e", "s", "w"] as const;
export type Corner = (typeof CORNERS)[number];
export type Edge = (typeof EDGES)[number];
/** What is dragged: a corner resizes both ways, an edge only its own way. */
export type Handle = Corner | Edge;

/** Where each corner's grip sits: its centre on the corner, with room around the dot to grab it. */
const CORNER_GRIP: Record<Corner, string> = {
	nw: "-top-2 -left-2 cursor-nwse-resize",
	ne: "-top-2 -right-2 cursor-nesw-resize",
	sw: "-bottom-2 -left-2 cursor-nesw-resize",
	se: "-bottom-2 -right-2 cursor-nwse-resize",
};

/** Each edge is a strip along it, stopping short of the corners' grips. */
const EDGE_GRIP: Record<Edge, string> = {
	n: "-top-1 inset-x-2 h-2 cursor-ns-resize",
	s: "-bottom-1 inset-x-2 h-2 cursor-ns-resize",
	e: "-right-1 inset-y-2 w-2 cursor-ew-resize",
	w: "-left-1 inset-y-2 w-2 cursor-ew-resize",
};

/**
 * The outline of something selected, with a filled dot on each corner that
 * turns white under the pointer, and edges to drag on their own. Dragging
 * reports which handle moved and how far from where it was pressed, and
 * `done` once it is let go.
 */
export function SelectionBox({ children, className, edges = EDGES, onResize, style }: {
	children?: ReactNode;
	className?: string;
	/** The edges that can be dragged; text, whose height follows its lines, takes only its sides. */
	edges?: readonly Edge[];
	/** Without it the box has nothing to drag. */
	onResize?: (handle: Handle, dx: number, dy: number, done: boolean) => void;
	style: CSSProperties;
}) {
	const pressRef = useRef<{ handle: Handle; x: number; y: number } | null>(null);
	const drag = (event: PointerEvent, done: boolean) => {
		const press = pressRef.current;
		if (!press) return;
		if (done) pressRef.current = null;
		onResize?.(press.handle, event.clientX - press.x, event.clientY - press.y, done);
	};
	const grip = (handle: Handle) => ({
		onLostPointerCapture: (event: PointerEvent) => drag(event, true),
		onPointerDown: (event: PointerEvent<HTMLSpanElement>) => {
			if (event.button !== 0) return;
			event.preventDefault();
			event.currentTarget.setPointerCapture(event.pointerId);
			pressRef.current = { handle, x: event.clientX, y: event.clientY };
		},
		onPointerMove: (event: PointerEvent) => drag(event, false),
		onPointerUp: (event: PointerEvent) => drag(event, true),
	});
	return (
		<div aria-hidden="true" className={cn("pointer-events-none absolute ring-1 ring-logo-accent", className)} style={style}>
			{onResize ? (
				<>
					{edges.map((edge) => <span className={cn("pointer-events-auto absolute touch-none", EDGE_GRIP[edge])} key={edge} {...grip(edge)} />)}
					{CORNERS.map((corner) => (
						<span className={cn("group/grip pointer-events-auto absolute flex size-4 touch-none items-center justify-center", CORNER_GRIP[corner])} key={corner} {...grip(corner)}>
							<span className="size-2.5 rounded-full bg-logo-accent ring-1 ring-logo-accent group-hover/grip:bg-white" />
						</span>
					))}
				</>
			) : null}
			{children}
		</div>
	);
}

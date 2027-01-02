import { useReactFlow } from "@xyflow/react";
import { useRef, useState, type PointerEvent } from "react";
import type { Point } from "../../lib/board-file";
import { penPath } from "./BoardItems";
import type { DrawTool } from "./BoardTools";

const CLICK = 6;

/** Takes the presses while a tool that draws is in use, and shows what is being drawn. */
export function DrawLayer({ onDrawn, tool }: { onDrawn: (points: Point[], clicked: boolean) => void; tool: DrawTool }) {
	const { screenToFlowPosition } = useReactFlow();
	const layer = useRef<HTMLDivElement>(null);
	const points = useRef<Point[]>([]);
	const [drawn, setDrawn] = useState<Point[]>([]);
	const follow = (event: PointerEvent<HTMLDivElement>) => {
		const box = layer.current!.getBoundingClientRect();
		const at = { x: event.clientX - box.left, y: event.clientY - box.top };
		const last = points.current.at(-1);
		if (tool === "pen" && last && Math.hypot(at.x - last.x, at.y - last.y) < 2) return;
		points.current = tool === "pen" || !last ? [...points.current, at] : [points.current[0]!, at];
		setDrawn(points.current);
	};
	const finish = () => {
		const own = points.current;
		if (!own.length) return;
		points.current = [];
		setDrawn([]);
		const box = layer.current!.getBoundingClientRect();
		const [first] = own;
		const last = own.at(-1)!;
		onDrawn(own.map(({ x, y }) => screenToFlowPosition({ x: x + box.left, y: y + box.top })), own.every(({ x, y }) => Math.hypot(x - first!.x, y - first!.y) < CLICK) || (tool !== "pen" && Math.hypot(last.x - first!.x, last.y - first!.y) < CLICK));
	};
	const [first] = drawn;
	const last = drawn.at(-1);
	return (
		<div
			className="absolute inset-0 z-10 cursor-crosshair touch-none"
			data-board-draw={tool}
			onPointerDown={(event) => {
				if (event.button !== 0) return;
				event.currentTarget.setPointerCapture(event.pointerId);
				points.current = [];
				follow(event);
			}}
			onPointerMove={(event) => { if (points.current.length) follow(event); }}
			onPointerUp={finish}
			onPointerCancel={() => {
				points.current = [];
				setDrawn([]);
			}}
			onWheel={(event) => layer.current?.parentElement?.querySelector(".react-flow__pane")?.dispatchEvent(new WheelEvent("wheel", event.nativeEvent))}
			ref={layer}
		>
			{first && last ? (
				<svg aria-hidden="true" className="board-draft pointer-events-none absolute inset-0 size-full">
					{tool === "pen" ? <path className="board-draft__pen" d={penPath(drawn)} />
						: tool === "arrow" ? <line x1={first.x} x2={last.x} y1={first.y} y2={last.y} />
							: <rect height={Math.abs(last.y - first.y)} width={Math.abs(last.x - first.x)} x={Math.min(first.x, last.x)} y={Math.min(first.y, last.y)} />}
				</svg>
			) : null}
		</div>
	);
}

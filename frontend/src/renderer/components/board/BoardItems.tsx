import { EdgeLabelRenderer, Handle, NodeResizer, Position, type Edge, type EdgeProps, type Node, type NodeProps } from "@xyflow/react";
import { getStroke } from "perfect-freehand";
import { memo, useMemo, type PointerEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { BoardItem, BoardKind, Point } from "../../lib/board-file";
import type { Side } from "../../lib/board-layout";
import { routeMiddle, routePath } from "../../lib/board-routes";
import { cn } from "../../lib/utils";
import { useBoard } from "./board-context";
import { BoardText } from "./BoardText";

export type ItemNode = Node<{ item: BoardItem; key: string; alone: boolean }, "item">;
export type PointNode = Node<Record<string, never>, "point">;
export type BoardNode = ItemNode | PointNode;
export type ArrowEdge = Edge<{ item: BoardItem; points: Point[] }, "arrow">;

export const colorClass = (item: Pick<BoardItem, "color" | "kind">) => `board-color-${item.color ?? (item.kind === "note" ? "yellow" : "gray")}`;

const POSITION: Record<Side, Position> = { left: Position.Left, right: Position.Right, top: Position.Top, bottom: Position.Bottom };
const SIDES: readonly Side[] = ["top", "right", "bottom", "left"];

export function penPath(points: readonly Point[]): string {
	const outline = getStroke(points.map(({ x, y }) => [x, y]), { size: 5, smoothing: 0.5, streamline: 0.4, thinning: 0.45 });
	if (!outline.length) return "";
	const [first, ...rest] = outline as [number, number][];
	return `M${first![0].toFixed(1)} ${first![1].toFixed(1)}${rest.map(([x, y]) => `L${x.toFixed(1)} ${y.toFixed(1)}`).join("")}Z`;
}

/** The outline of a shape CSS has no corners for, stretched to the item. */
function Outline({ kind, width, height }: { kind: "diamond" | "database"; width: number; height: number }) {
	const cap = 9;
	const edge = 0.75;
	const d = kind === "diamond"
		? `M${width / 2} ${edge}L${width - edge} ${height / 2}L${width / 2} ${height - edge}L${edge} ${height / 2}Z`
		: `M${edge} ${cap}V${height - cap}A${width / 2 - edge} ${cap - edge} 0 0 0 ${width - edge} ${height - cap}V${cap}A${width / 2 - edge} ${cap - edge} 0 0 0 ${edge} ${cap}Z`;
	return (
		<svg aria-hidden="true" className="board-outline absolute inset-0 size-full overflow-visible">
			<path d={d} strokeLinejoin="round" />
			{kind === "database" ? <ellipse cx={width / 2} cy={cap} rx={width / 2 - edge} ry={cap - edge} /> : null}
		</svg>
	);
}

export const KIND_LABELS: Record<Exclude<BoardKind, "arrow">, string> = {
	box: "artifacts.board.box",
	ellipse: "artifacts.slides.tools.ellipse",
	diamond: "artifacts.board.diamond",
	database: "artifacts.board.database",
	note: "artifacts.board.note",
	text: "artifacts.slides.tools.text",
	frame: "artifacts.board.section",
	pen: "artifacts.board.pen",
	image: "artifacts.board.picture",
};

export const ItemView = memo(function ItemView({ data: { alone, item }, height = 0, selected, width = 0 }: NodeProps<ItemNode>) {
	const { t } = useTranslation();
	const { drawing, edit, readOnly, resized, sourceOf } = useBoard();
	const kind = item.kind as Exclude<BoardKind, "arrow">;
	const label = t(KIND_LABELS[kind]);
	const stroke = useMemo(() => item.points ? penPath(item.points) : "", [item.points]);
	const src = item.src ? sourceOf(item.src) : undefined;
	const text = <BoardText id={item.id} label={label} line={kind === "frame"} text={item.text} />;
	let body: ReactNode;
	if (kind === "pen") body = <svg aria-hidden="true" className="board-pen absolute inset-0 size-full overflow-visible"><path d={stroke} /></svg>;
	else if (kind === "image") body = src ? <img alt={item.text} className="size-full rounded-md object-contain" draggable={false} src={src} /> : <span className="board-box absolute inset-0 grid place-items-center rounded-lg p-3 text-center text-xs text-muted-foreground">{item.text || label}</span>;
	else if (kind === "frame") body = <div className="board-frame absolute inset-0 rounded-lg"><div className="flex h-10 items-center px-4 text-sm font-medium text-foreground">{text}</div></div>;
	else if (kind === "text") body = <div className="board-words size-full px-1 text-subtitle font-medium">{text}</div>;
	else if (kind === "note") body = <div className="board-note absolute inset-0 rounded-sm p-3 text-body">{text}</div>;
	else {
		body = (
			<div className={cn("absolute inset-0 flex items-center justify-center text-center text-body font-medium", (kind === "box" || kind === "ellipse") && "board-box", kind === "box" && "rounded-lg px-4", kind === "ellipse" && "rounded-[50%] px-6", kind === "diamond" && "px-10", kind === "database" && "px-4 pt-3")}>
				{kind === "diamond" || kind === "database" ? <Outline height={height} kind={kind} width={width} /> : null}
				<div className="relative min-w-0 max-w-full">{text}</div>
			</div>
		);
	}
	return (
		<div
			className={cn("board-item size-full", colorClass(item), selected && "board-item--selected")}
			data-board-item={item.id}
			data-kind={kind}
			onDoubleClick={readOnly || kind === "pen" || kind === "image" ? undefined : (event) => {
				event.stopPropagation();
				edit(item.id);
			}}
		>
			{body}
			{readOnly || drawing || kind === "pen" ? null : (
				<NodeResizer
					handleClassName="board-resize"
					isVisible={selected && alone}
					keepAspectRatio={kind === "image"}
					lineClassName="board-resize-line"
					minHeight={24}
					minWidth={40}
					onResizeEnd={(_event, rect) => resized(item.id, rect)}
				/>
			)}
			{SIDES.map((side) => <Handle className="board-handle" id={side} isConnectable={!readOnly && !drawing && kind !== "pen"} key={side} position={POSITION[side]} type="source" />)}
		</div>
	);
});

/** Where an arrow's end holds on to no item. The arrow draws it. */
export const PointView = memo(function PointView() {
	return <Handle className="board-handle board-handle--hidden" isConnectable={false} position={Position.Top} type="source" />;
});

const HEAD = 9;
function headPath({ x, y }: Point, angle: number): string {
	const wing = (turn: number) => `${(x + HEAD * Math.cos(angle + turn)).toFixed(1)} ${(y + HEAD * Math.sin(angle + turn)).toFixed(1)}`;
	return `M${wing(0.5)}L${x} ${y}L${wing(-0.5)}`;
}
const angleTo = (to: Point, from: Point) => Math.atan2(from.y - to.y, from.x - to.x);

/** An arrow's end, to pull to another item or place. */
function Grip({ at, end, id }: { at: Point; end: "from" | "to"; id: string }) {
	const { pull, pulled } = useBoard();
	const follow = (event: PointerEvent) => pull(id, end, { x: event.clientX, y: event.clientY });
	return (
		<div
			className="board-grip nodrag nopan pointer-events-auto absolute"
			data-board-grip={end}
			onPointerCancel={() => pull(id, end, null)}
			onPointerDown={(event) => {
				if (event.button !== 0) return;
				event.stopPropagation();
				event.currentTarget.setPointerCapture(event.pointerId);
			}}
			onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) follow(event); }}
			onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) pulled(); }}
			// oxlint-disable-next-line shadcn/no-inline-styles -- the grip sits on its arrow's end, which is worked out
			style={{ transform: `translate(-50%, -50%) translate(${at.x}px, ${at.y}px)` }}
		/>
	);
}

export const ArrowView = memo(function ArrowView({ data, selected }: EdgeProps<ArrowEdge>) {
	const { t } = useTranslation();
	const { edit, editing, readOnly } = useBoard();
	const { item, points } = data!;
	const path = useMemo(() => routePath(points), [points]);
	const label = routeMiddle(points);
	const from = points[0]!;
	const to = points.at(-1)!;
	return (
		<g className={cn("board-arrow", colorClass(item), selected && "board-arrow--selected")}>
			<path className="react-flow__edge-interaction" d={path} fill="none" strokeOpacity={0} strokeWidth={16} />
			<path className="board-arrow__line" d={path} strokeDasharray={item.dashed ? "6 5" : undefined} />
			{item.heads === "none" ? null : <path className="board-arrow__line" d={headPath(to, angleTo(to, points.at(-2)!))} />}
			{item.heads === "both" ? <path className="board-arrow__line" d={headPath(from, angleTo(from, points[1]!))} /> : null}
			{item.text || editing === item.id ? (
				<EdgeLabelRenderer>
					<div
						className={cn("board-arrow__label nodrag nopan pointer-events-auto absolute rounded-sm px-1.5 py-0.5 text-center text-xs", colorClass(item))}
						onDoubleClick={readOnly ? undefined : (event) => {
							event.stopPropagation();
							edit(item.id);
						}}
						// oxlint-disable-next-line shadcn/no-inline-styles -- the label sits on its arrow's middle, which is worked out
						style={{ transform: `translate(-50%, -50%) translate(${label.x}px, ${label.y}px)` }}
					>
						<BoardText id={item.id} label={t("artifacts.board.arrowLabel")} line text={item.text} />
					</div>
				</EdgeLabelRenderer>
			) : null}
			{selected && !readOnly && editing !== item.id ? (
				<EdgeLabelRenderer>
					<Grip at={from} end="from" id={item.id} />
					<Grip at={to} end="to" id={item.id} />
				</EdgeLabelRenderer>
			) : null}
		</g>
	);
});

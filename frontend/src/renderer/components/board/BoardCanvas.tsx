import "./board.css";
import { Background, ConnectionMode, EdgeToolbar, NodeToolbar, Position, ReactFlow, ReactFlowProvider, useReactFlow, useViewport, type Connection, type EdgeChangeset, type FinalConnectionState, type NodeChangeset, type Viewport } from "@xyflow/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Minus, Plus } from "@/components/app-icons";
import { BOARD_SHAPES, freshId, type Board, type BoardChange, type BoardEdit, type BoardFields, type BoardItem, type BoardShape, type Point } from "../../lib/board-file";
import { arrowEnds, DEFAULT_SIZE, layoutBoard, type Rect } from "../../lib/board-layout";
import { readPicture } from "../../lib/board-picture";
import { useUiStore } from "../../stores/ui-store";
import { EditorTool } from "../editor/EditorTool";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { BoardContext, type BoardActions } from "./board-context";
import { ArrowView, ItemView, PointView, type ArrowEdge, type BoardNode } from "./BoardItems";
import { BoardTools, SelectionTools, type BoardTool, type ToolsPlace } from "./BoardTools";
import { DrawLayer } from "./DrawLayer";

const nodeTypes = { item: ItemView, point: PointView };
const edgeTypes = { arrow: ArrowView };
const MARGIN = 40;
const TOOLS_ROOM = 72;
/** The whole board in view, clear of the floating tools. */
const fitFor = (picture: boolean, tools: ToolsPlace | null) => ({
	maxZoom: 1,
	padding: picture ? 16 : { top: MARGIN, right: MARGIN, bottom: tools === "left" ? MARGIN : TOOLS_ROOM, left: tools === "left" ? TOOLS_ROOM : MARGIN },
});
const GRID = 8;
const KEYS: Readonly<Record<string, BoardTool>> = { v: "select", h: "hand", n: "note", r: "box", o: "ellipse", d: "diamond", t: "text", a: "arrow", p: "pen", s: "frame" };
const cameras = new Map<string, Viewport>();

const isShape = (tool: string): tool is BoardShape => (BOARD_SHAPES as readonly string[]).includes(tool);
const round = ({ x, y }: Point) => ({ x: Math.round(x), y: Math.round(y) });
const pointId = (arrow: string, end: "from" | "to") => `${arrow}:${end}`;
const holds = (rect: Rect, { x, y }: Point) => x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;

type BoardCanvasProps = {
	board: Board;
	commit: (change: BoardChange) => void;
	/** Names the board, whose place and zoom are kept while the app runs. */
	cameraKey: string;
	label: string;
	onHandover: (handover: () => void) => () => void;
	onHistory: (redo: boolean) => void;
	/** Only the picture of it, for a card. */
	picture?: boolean;
	readOnly: boolean;
	sourceOf: (src: string) => string | undefined;
	toolsPlace?: ToolsPlace;
};

export function BoardCanvas(props: BoardCanvasProps) {
	return <ReactFlowProvider><Canvas {...props} /></ReactFlowProvider>;
}

function Canvas({ board, cameraKey, commit, label, onHandover, onHistory, picture = false, readOnly, sourceOf, toolsPlace = "bottom" }: BoardCanvasProps) {
	const { t } = useTranslation();
	const flow = useReactFlow<BoardNode, ArrowEdge>();
	const root = useRef<HTMLDivElement>(null);
	const [tool, setTool] = useState<BoardTool>("select");
	const [shape, setShape] = useState<BoardShape>("box");
	const [panning, setPanning] = useState(false);
	const [editing, setEditing] = useState<string | null>(null);
	const [nodes, setNodes] = useState<BoardNode[]>([]);
	const [pickedArrows, setPickedArrows] = useState<ReadonlySet<string>>(new Set());
	const layout = useMemo(() => layoutBoard(board), [board]);
	const fit = useMemo(() => fitFor(picture, readOnly ? null : toolsPlace), [picture, readOnly, toolsPlace]);
	const byId = useMemo(() => new Map(board.items.map((item) => [item.id, item])), [board]);
	const pickNext = useRef<ReadonlySet<string> | null>(null);

	useLayoutEffect(() => {
		const pick = pickNext.current;
		pickNext.current = null;
		if (pick) setPickedArrows(new Set([...pick].filter((id) => byId.get(id)?.kind === "arrow")));
		setNodes((current) => {
			const before = new Map(current.map((node) => [node.id, node]));
			const next: BoardNode[] = [];
			for (const item of board.items) {
				if (item.kind === "arrow") {
					for (const end of ["from", "to"] as const) {
						const at = item[end];
						if (typeof at !== "object") continue;
						const id = pointId(item.id, end);
						const own = before.get(id);
						next.push({ id, type: "point", data: { arrow: item.id, shown: false }, dragging: own?.dragging, position: own?.dragging ? own.position : at, width: 1, height: 1, measured: { width: 1, height: 1 }, selectable: false, zIndex: 3 });
					}
					continue;
				}
				const rect = layout.local.get(item.id);
				if (!rect) continue;
				const own = before.get(item.id);
				const held = own?.dragging || own?.resizing;
				const key = JSON.stringify(item);
				const selected = pick ? pick.has(item.id) : own?.selected ?? false;
				if (own?.type === "item" && own.data.key === key && own.selected === selected && own.parentId === item.parent && (held || (own.position.x === rect.x && own.position.y === rect.y && own.width === rect.w && own.height === rect.h))) {
					next.push(own);
					continue;
				}
				const size = held && own ? { width: own.width, height: own.height } : { width: rect.w, height: rect.h };
				next.push({
					...own,
					...size,
					id: item.id,
					type: "item",
					data: { item, key, alone: own?.type === "item" && own.data.alone },
					measured: size,
					parentId: item.parent,
					position: held && own ? own.position : { x: rect.x, y: rect.y },
					selected,
					zIndex: item.kind === "frame" ? 0 : 2,
				} as BoardNode);
			}
			return next;
		});
	}, [board, byId, layout]);

	const picked = useMemo(() => nodes.filter((node) => node.type === "item" && node.selected), [nodes]);
	const aloneId = picked.length === 1 && pickedArrows.size === 0 ? picked[0]!.id : null;
	const shownNodes = useMemo(() => nodes.map((node): BoardNode => {
		if (node.type === "point") {
			const shown = pickedArrows.has(node.data.arrow);
			return node.data.shown === shown ? node : { ...node, data: { ...node.data, shown } };
		}
		const alone = node.id === aloneId;
		return node.type !== "item" || node.data.alone === alone ? node : { ...node, data: { ...node.data, alone } };
	}), [aloneId, nodes, pickedArrows]);

	const lastEdges = useRef(new Map<string, { edge: ArrowEdge; key: string }>());
	const edges = useMemo(() => {
		const rects = new Map<string, Rect>();
		for (const { height = 0, id, parentId, position, width = 0 } of nodes) {
			const around = parentId ? rects.get(parentId) : undefined;
			rects.set(id, { x: position.x + (around?.x ?? 0), y: position.y + (around?.y ?? 0), w: width, h: height });
		}
		const endOf = (item: BoardItem, end: "from" | "to") => {
			const at = item[end];
			if (typeof at !== "object") return at !== undefined && rects.has(at) ? at : undefined;
			const live = rects.get(pointId(item.id, end));
			return live && { x: live.x, y: live.y };
		};
		const arrows = board.items.flatMap((item) => {
			const from = item.kind === "arrow" ? endOf(item, "from") : undefined;
			const to = item.kind === "arrow" ? endOf(item, "to") : undefined;
			return from && to ? [{ id: item.id, item, from, to, round: (id: string) => ["diamond", "ellipse"].includes(byId.get(id)?.kind ?? "") }] : [];
		});
		const ends = arrowEnds(arrows, rects);
		const next = new Map<string, { edge: ArrowEdge; key: string }>();
		for (const { from, id, item, to } of arrows) {
			const own = ends.get(id);
			if (!own) continue;
			const selected = pickedArrows.has(id);
			const key = JSON.stringify([item, own, selected]);
			const before = lastEdges.current.get(id);
			next.set(id, before?.key === key ? before : {
				key,
				edge: { id, type: "arrow", data: { item, ends: own, free: typeof from === "object" || typeof to === "object" }, source: typeof from === "object" ? pointId(id, "from") : from, target: typeof to === "object" ? pointId(id, "to") : to, selected, zIndex: 1 },
			});
		}
		lastEdges.current = next;
		return Array.from(next.values(), ({ edge }) => edge);
	}, [board, byId, nodes, pickedArrows]);

	/** Writes down where everything stands that the file left open, so an edit to one item moves no other. */
	const pins = useCallback((): BoardEdit[] => board.items.flatMap((item): BoardEdit[] => {
		const rect = layout.local.get(item.id);
		return rect && (item.x === undefined || item.y === undefined) ? [{ kind: "pin", id: item.id, fields: { x: rect.x, y: rect.y } }] : [];
	}), [board, layout]);

	const frameAt = useCallback((point: Point, without: ReadonlySet<string> = new Set()): string | null => {
		const inMoved = (id: string | undefined): boolean => id !== undefined && (without.has(id) || inMoved(byId.get(id)?.parent));
		return board.items.findLast((item) => item.kind === "frame" && !inMoved(item.id) && holds(layout.absolute.get(item.id)!, point))?.id ?? null;
	}, [board, byId, layout]);
	const itemAt = useCallback((point: Point): string | null => {
		const hit = (frames: boolean) => board.items.findLast((item) => item.kind !== "arrow" && item.kind !== "pen" && (item.kind === "frame") === frames && holds(layout.absolute.get(item.id)!, point))?.id;
		return hit(false) ?? hit(true) ?? null;
	}, [board, layout]);
	const inFrame = useCallback((point: Point, frame: string | null) => {
		const around = frame === null ? undefined : layout.absolute.get(frame);
		return round({ x: point.x - (around?.x ?? 0), y: point.y - (around?.y ?? 0) });
	}, [layout]);

	const focusBoard = useCallback(() => root.current?.focus({ preventScroll: true }), []);
	const add = useCallback((item: Omit<BoardItem, "id" | "text"> & { text?: string }, write = false) => {
		const made = { text: "", ...item, id: freshId(board, item.kind) };
		pickNext.current = new Set([made.id]);
		commit([...pins(), { kind: "add", item: made }]);
		if (write) setEditing(made.id);
	}, [board, commit, pins]);

	const moved = useCallback((dragged: readonly BoardNode[]) => {
		const ids = new Set(dragged.map(({ id }) => id));
		const edits: BoardEdit[] = [];
		for (const node of dragged) {
			if (node.parentId && ids.has(node.parentId)) continue;
			const own = flow.getInternalNode(node.id)?.internals.positionAbsolute ?? node.position;
			if (node.type === "point") {
				const end = node.id.endsWith(":from") ? "from" : "to";
				const onto = itemAt(own);
				edits.push({ kind: "set", id: node.data.arrow, fields: { [end]: onto ?? `${Math.round(own.x)},${Math.round(own.y)}` } });
				continue;
			}
			const item = byId.get(node.id);
			if (!item) continue;
			const parent = frameAt({ x: own.x + (node.width ?? 0) / 2, y: own.y + (node.height ?? 0) / 2 }, ids);
			const place = inFrame(own, parent);
			if (parent !== (item.parent ?? null)) edits.push({ kind: "reparent", id: node.id, parent, ...place });
			else {
				const before = layout.local.get(node.id);
				if (before?.x !== place.x || before.y !== place.y) edits.push({ kind: "set", id: node.id, fields: place });
			}
		}
		if (edits.length) commit([...pins(), ...edits]);
	}, [byId, commit, flow, frameAt, inFrame, itemAt, layout, pins]);

	const connect = useCallback((from: BoardItem["from"], to: BoardItem["to"]) => {
		if (from !== undefined && to !== undefined && from !== to) add({ kind: "arrow", from, to });
	}, [add]);

	const drawn = useCallback((points: Point[], clicked: boolean) => {
		const first = points[0]!;
		const last = points.at(-1)!;
		if (tool === "select" || tool === "hand") return;
		if (tool === "pen") {
			if (clicked) return;
			const kept = points.filter((point, index) => index === 0 || index === points.length - 1 || index % 2 === 0);
			const left = Math.min(...kept.map(({ x }) => x));
			const top = Math.min(...kept.map(({ y }) => y));
			const parent = frameAt(first);
			add({ kind: "pen", parent: parent ?? undefined, ...inFrame({ x: left, y: top }, parent), points: kept.map(({ x, y }) => round({ x: x - left, y: y - top })) });
			return;
		}
		setTool("select");
		focusBoard();
		if (tool === "arrow") return clicked ? undefined : connect(itemAt(first) ?? round(first), itemAt(last) ?? round(last));
		const size = DEFAULT_SIZE[tool];
		const snap = (value: number) => Math.round(value / GRID) * GRID;
		const box = clicked
			? { x: first.x - (tool === "text" ? 0 : size.w / 2), y: first.y - (tool === "text" ? size.h / 2 : size.h / 2), w: size.w, h: size.h }
			: { x: Math.min(first.x, last.x), y: Math.min(first.y, last.y), w: Math.max(40, Math.abs(last.x - first.x)), h: Math.max(24, Math.abs(last.y - first.y)) };
		const parent = tool === "frame" ? null : frameAt({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
		const place = inFrame({ x: snap(box.x), y: snap(box.y) }, parent);
		add({ kind: tool, parent: parent ?? undefined, ...place, ...clicked && tool !== "frame" ? {} : { w: snap(box.w), h: tool === "text" ? undefined : snap(box.h) } }, true);
	}, [add, connect, focusBoard, frameAt, inFrame, itemAt, tool]);

	const addPicture = useCallback(async (file: Blob, at?: Point) => {
		try {
			const { h, src, w } = await readPicture(file);
			const scale = Math.min(1, 360 / Math.max(w, h));
			const box = root.current!.getBoundingClientRect();
			const middle = at ?? flow.screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
			const size = { w: Math.round(w * scale), h: Math.round(h * scale) };
			add({ kind: "image", src, ...size, ...round({ x: middle.x - size.w / 2, y: middle.y - size.h / 2 }) });
		} catch {
			useUiStore.getState().showGlobalToast(t("artifacts.board.pictureFailed"), undefined, "error");
		}
	}, [add, flow, t]);

	const pickedIds = useMemo(() => [...picked.map(({ id }) => id), ...pickedArrows].filter((id) => byId.has(id)), [byId, picked, pickedArrows]);
	const pickedItems = useMemo(() => pickedIds.map((id) => byId.get(id)!), [byId, pickedIds]);

	const remove = useCallback(() => {
		const gone = new Set(pickedIds);
		for (const item of board.items) if (item.parent !== undefined && gone.has(item.parent)) gone.add(item.id);
		for (const item of board.items) if ([item.from, item.to].some((end) => typeof end === "string" && gone.has(end))) gone.add(item.id);
		if (!gone.size) return;
		setPickedArrows(new Set());
		commit([...pins().filter((edit) => edit.kind === "pin" && !gone.has(edit.id)), ...board.items.filter(({ id }) => gone.has(id)).reverse().map((item): BoardEdit => ({ kind: "remove", id: item.id, text: item.text }))]);
		focusBoard();
	}, [board, commit, focusBoard, pickedIds, pins]);

	const duplicate = useCallback(() => {
		const copies = new Map<string, string>();
		let grown = board;
		const all = new Set(pickedIds);
		for (const item of board.items) if (item.parent !== undefined && all.has(item.parent)) all.add(item.id);
		const edits: BoardEdit[] = [];
		for (const item of board.items) {
			const inside = item.kind === "arrow" && typeof item.from === "string" && typeof item.to === "string" && all.has(item.from) && all.has(item.to);
			if (item.kind === "arrow" ? !inside : !all.has(item.id)) continue;
			const id = freshId(grown, item.kind);
			copies.set(item.id, id);
			grown = { ...grown, items: [...grown.items, { ...item, id }] };
			const rect = layout.local.get(item.id);
			const along = item.parent !== undefined && copies.has(item.parent);
			const end = (at: BoardItem["from"]) => typeof at === "string" ? copies.get(at) ?? at : at;
			edits.push({ kind: "add", item: { ...item, id, near: undefined, parent: along ? copies.get(item.parent!) : item.parent, from: end(item.from), to: end(item.to), ...rect ? { x: rect.x + (along ? 0 : 24), y: rect.y + (along ? 0 : 24) } : {} } });
		}
		if (!edits.length) return;
		pickNext.current = new Set(pickedIds.flatMap((id) => copies.get(id) ?? []));
		commit([...pins(), ...edits]);
	}, [board, commit, layout, pickedIds, pins]);

	const setAll = useCallback((fields: BoardFields) => commit(pickedIds.map((id) => ({ kind: "set", id, fields }))), [commit, pickedIds]);

	const edit = useCallback((id: string | null) => {
		setEditing(id);
		if (id === null && !root.current?.contains(document.activeElement?.closest("[role=toolbar]") ?? null)) queueMicrotask(() => { if (document.activeElement === document.body) focusBoard(); });
	}, [focusBoard]);
	const latest = useRef({ commit, layout, byId, pins });
	useLayoutEffect(() => { latest.current = { commit, layout, byId, pins }; });
	const actions = useMemo<BoardActions>(() => ({
		drawing: tool !== "select",
		edit,
		editing,
		onHandover,
		readOnly,
		sourceOf,
		resized: (id, { height, width, x, y }) => {
			const inside = flow.getNodes().filter((node) => node.parentId === id);
			latest.current.commit([
				...latest.current.pins(),
				{ kind: "set", id, fields: { ...round({ x, y }), w: Math.round(width), h: Math.round(height) } },
				...inside.map((node): BoardEdit => ({ kind: "set", id: node.id, fields: round(node.position) })),
			]);
		},
		writeText: (id, before, after) => latest.current.commit([{ kind: "text", id, before, after }]),
	}), [edit, editing, flow, onHandover, readOnly, sourceOf, tool]);

	const onKeyDown = (event: KeyboardEvent) => {
		const target = event.target as HTMLElement;
		if (target.isContentEditable || /^(INPUT|TEXTAREA)$/.test(target.tagName) || event.nativeEvent.isComposing) return;
		const command = event.metaKey || event.ctrlKey;
		const key = event.key.toLowerCase();
		const handled = (() => {
			if (event.key === " ") return target.closest("button") ? false : (setPanning(true), true);
			if (event.shiftKey && !command && event.code === "Digit1") return void flow.fitView({ ...fit, duration: 200 }), true;
			if (command && (key === "=" || key === "+")) return void flow.zoomIn({ duration: 120 }), true;
			if (command && key === "-") return void flow.zoomOut({ duration: 120 }), true;
			if (readOnly) return false;
			if (command && (key === "z" || key === "y")) return onHistory(key === "y" || event.shiftKey), true;
			if (command && key === "d") return duplicate(), true;
			if (command && key === "a") return setNodes((all) => all.map((node) => node.type === "item" ? { ...node, selected: true } : node)), true;
			if (command || event.altKey) return false;
			if (key === "backspace" || key === "delete") return remove(), true;
			if (key === "escape") {
				if (tool === "select" && !pickedIds.length) return false;
				setTool("select");
				setPickedArrows(new Set());
				setNodes((all) => all.map((node) => node.selected ? { ...node, selected: false } : node));
				return true;
			}
			if (key === "enter" && pickedItems.length === 1 && !["pen", "image"].includes(pickedItems[0]!.kind) && !target.closest("button")) return setEditing(pickedIds[0]!), true;
			const next = KEYS[key];
			if (!next || event.shiftKey) return false;
			if (isShape(next)) setShape(next);
			setTool(next);
			return true;
		})();
		if (!handled) return;
		event.preventDefault();
		event.stopPropagation();
	};
	useEffect(() => {
		if (!panning) return;
		const release = (event: globalThis.KeyboardEvent | FocusEvent) => { if (!("key" in event) || event.key === " ") setPanning(false); };
		window.addEventListener("keyup", release);
		window.addEventListener("blur", release);
		return () => {
			window.removeEventListener("keyup", release);
			window.removeEventListener("blur", release);
		};
	}, [panning]);

	const stage = useRef<HTMLDivElement>(null);
	const steered = useRef(cameras.has(cameraKey));
	// Until the person moves the view, the whole board stays in it, also while a panel is still opening.
	useEffect(() => {
		const observer = new ResizeObserver(() => { if (!steered.current) void flow.fitView(fit); });
		observer.observe(stage.current!);
		return () => observer.disconnect();
	}, [fit, flow]);

	const pan = readOnly || tool === "hand" || panning;
	const moving = nodes.some(({ dragging, resizing }) => dragging || resizing);
	const remembered = cameras.get(cameraKey);
	const pickedArrow = pickedArrows.size === 1 && !picked.length ? edges.find(({ id }) => pickedArrows.has(id)) : undefined;
	const tools = readOnly ? null : (
		<BoardTools
			onHistory={onHistory}
			onPicture={(file) => void addPicture(file)}
			onTool={(next) => {
				if (isShape(next)) setShape(next);
				setTool(next);
			}}
			place={toolsPlace}
			shape={shape}
			tool={tool}
		/>
	);
	const selectionTools = <SelectionTools items={pickedItems} onDelete={remove} onDuplicate={duplicate} onSet={setAll} />;
	return (
		<BoardContext.Provider value={actions}>
			<div
				aria-label={label}
				className="board-view relative flex h-full min-h-0 flex-col bg-background outline-none"
				data-drawing={tool !== "select" && tool !== "hand" ? "" : undefined}
				data-no-swipe-nav=""
				data-tool={panning ? "hand" : tool}
				inert={picture}
				onDragOver={readOnly ? undefined : (event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
				onDrop={readOnly ? undefined : (event) => {
					const file = [...event.dataTransfer.files].find(({ type }) => type.startsWith("image/"));
					if (!file) return;
					event.preventDefault();
					event.stopPropagation();
					void addPicture(file, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
				}}
				onKeyDown={onKeyDown}
				onPaste={readOnly ? undefined : (event) => {
					const file = [...event.clipboardData.files].find(({ type }) => type.startsWith("image/"));
					if (!file || (event.target as HTMLElement).isContentEditable) return;
					event.preventDefault();
					void addPicture(file);
				}}
				ref={root}
				role="application"
				tabIndex={-1}
			>
				{toolsPlace === "top" ? tools : null}
				<div className="board-stage relative min-h-0 flex-1" ref={stage}>
					<ReactFlow<BoardNode, ArrowEdge>
						connectionMode={ConnectionMode.Loose}
						connectionRadius={24}
						defaultViewport={remembered}
						deleteKeyCode={null}
						disableKeyboardA11y={readOnly}
						edges={edges}
						edgeTypes={edgeTypes}
						elementsSelectable={!readOnly}
						elevateNodesOnSelect={false}
						fitView={!remembered}
						fitViewOptions={fit}
						maxZoom={4}
						minZoom={0.1}
						nodes={shownNodes}
						nodesConnectable={!readOnly}
						nodesDraggable={!readOnly && !pan}
						nodesFocusable={!readOnly}
						edgesFocusable={!readOnly}
						nodeTypes={nodeTypes}
						onConnect={({ source, target }: Connection) => connect(source, target)}
						onConnectEnd={(event, state: FinalConnectionState) => {
							if (state.isValid || !state.fromNode) return;
							const at = "changedTouches" in event ? event.changedTouches[0]! : event;
							const point = flow.screenToFlowPosition({ x: at.clientX, y: at.clientY }, { snapToGrid: false });
							const onto = itemAt(point);
							connect(state.fromNode.id, onto && byId.get(onto)?.kind !== "frame" ? onto : round(point));
						}}
						onEdgeDoubleClick={readOnly ? undefined : (_event, edge) => setEditing(edge.id)}
						onEdgesChange={(changes: EdgeChangeset<ArrowEdge>) => {
							const selects = changes.getByType("select");
							if (!selects.length) return;
							setPickedArrows((current) => {
								const next = new Set(current);
								for (const { id, selected } of selects) selected ? next.add(id) : next.delete(id);
								return next;
							});
						}}
						onMoveEnd={(_event, viewport) => { if (!picture && steered.current) cameras.set(cameraKey, viewport); }}
						onMoveStart={(event) => { if (event) steered.current = true; }}
						onNodeDragStop={(_event, _node, dragged) => moved(dragged)}
						onNodesChange={(changes: NodeChangeset<BoardNode>) => setNodes((current) => changes.applyTo(current))}
						onPaneClick={focusBoard}
						onSelectionDragStop={(_event, dragged) => moved(dragged)}
						panActivationKeyCode={null}
						panOnDrag={pan ? true : [1, 2]}
						panOnScroll={!picture}
						proOptions={{ hideAttribution: true }}
						selectionKeyCode={null}
						selectionOnDrag={!pan}
						snapGrid={[GRID, GRID]}
						snapToGrid
						zIndexMode="manual"
						zoomOnDoubleClick={false}
					>
						{picture ? null : <Background color="color-mix(in oklab, var(--foreground) 14%, transparent)" gap={24} size={1.5} />}
						{readOnly || !picked.length ? null : (
							<NodeToolbar isVisible={!moving && editing === null} nodeId={picked.map(({ id }) => id)} offset={28} position={Position.Top}>{selectionTools}</NodeToolbar>
						)}
						{readOnly || !pickedArrow || editing !== null ? null : (
							<EdgeToolbar alignY="bottom" edgeId={pickedArrow.id} isVisible x={(pickedArrow.data!.ends.from.x + pickedArrow.data!.ends.to.x) / 2} y={Math.min(pickedArrow.data!.ends.from.y, pickedArrow.data!.ends.to.y) - 16}>{selectionTools}</EdgeToolbar>
						)}
					</ReactFlow>
					{readOnly || tool === "select" || tool === "hand" ? null : <DrawLayer onDrawn={drawn} tool={tool} />}
					{toolsPlace === "top" ? null : tools}
					{picture ? null : <ZoomTools onFit={() => void flow.fitView({ ...fit, duration: 200 })} />}
				</div>
			</div>
		</BoardContext.Provider>
	);
}

function ZoomTools({ onFit }: { onFit: () => void }) {
	const { t } = useTranslation();
	const flow = useReactFlow();
	const { zoom } = useViewport();
	return (
		<div className="board-zoom editor-surface absolute right-3 bottom-3 z-20 flex items-center gap-px rounded-(--radius-overlay) border p-1 shadow-(--shadow-popover)">
			<EditorTool label={t("canvas.zoomOut")} onClick={() => void flow.zoomOut({ duration: 120 })}><Minus aria-hidden="true" className="size-icon-sm" /></EditorTool>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button aria-label={t("canvas.zoomMenu")} className="min-w-12 px-1.5 tabular-nums" size="sm" variant="ghost">{Math.round(zoom * 100)}%</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" side="top" sideOffset={6}>
					<DropdownMenuItem onSelect={() => void flow.zoomIn({ duration: 120 })}>{t("canvas.zoomIn")}</DropdownMenuItem>
					<DropdownMenuItem onSelect={() => void flow.zoomOut({ duration: 120 })}>{t("canvas.zoomOut")}</DropdownMenuItem>
					<DropdownMenuSeparator />
					<DropdownMenuItem onSelect={onFit}>{t("canvas.zoomToFit")}</DropdownMenuItem>
					<DropdownMenuItem onSelect={() => void flow.zoomTo(1, { duration: 200 })}>{t("canvas.zoomTo100")}</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<EditorTool label={t("canvas.zoomIn")} onClick={() => void flow.zoomIn({ duration: 120 })}><Plus aria-hidden="true" className="size-icon-sm" /></EditorTool>
		</div>
	);
}

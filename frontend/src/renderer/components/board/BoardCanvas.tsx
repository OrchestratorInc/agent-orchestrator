import "./board.css";
import { Background, ConnectionMode, ReactFlow, ReactFlowProvider, useReactFlow, useViewport, type Connection, type EdgeChangeset, type FinalConnectionState, type NodeChangeset, type Viewport } from "@xyflow/react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Minus, Plus } from "@/components/app-icons";
import { BOARD_SHAPES, freshId, readBoard, writeBoard, writeEnd, type Board, type BoardChange, type BoardEdit, type BoardEnd, type BoardFields, type BoardItem, type BoardShape, type Point } from "../../lib/board-file";
import { arrowEnds, DEFAULT_SIZE, FRAME_TITLE, layoutBoard, sizeOf, type Rect } from "../../lib/board-layout";
import { isOwnPicture, readPicture } from "../../lib/board-picture";
import { routeArrow, routeMiddle } from "../../lib/board-routes";
import { useUiStore } from "../../stores/ui-store";
import { EditorTool } from "../editor/EditorTool";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { BoardContext, type BoardActions } from "./board-context";
import { BoardComments, useBoardPicking, useEscapePicking } from "./BoardComments";
import { ArrowView, ItemView, KIND_LABELS, PointView, type ArrowEdge, type BoardNode } from "./BoardItems";
import { BoardTools, SelectionTools, type BoardTool } from "./BoardTools";
import { DrawLayer } from "./DrawLayer";

const nodeTypes = { item: ItemView, point: PointView };
const edgeTypes = { arrow: ArrowView };
const MARGIN = 40;
const TOOLS_ROOM = 72;
/** The whole board in view, clear of the floating tools. */
const fitFor = (picture: boolean, tools: boolean) => ({
	maxZoom: 1,
	padding: picture ? 16 : { top: MARGIN, right: MARGIN, bottom: tools ? TOOLS_ROOM : MARGIN, left: MARGIN },
});
const GRID = 8;
const KEYS: Readonly<Record<string, BoardTool>> = { v: "select", h: "hand", n: "note", r: "box", o: "ellipse", d: "diamond", t: "text", a: "arrow", p: "pen", s: "frame" };
const ARROW_KEYS: Readonly<Record<string, Point>> = { arrowleft: { x: -1, y: 0 }, arrowright: { x: 1, y: 0 }, arrowup: { x: 0, y: -1 }, arrowdown: { x: 0, y: 1 } };
const cameras = new Map<string, Viewport>();
/** The items last copied here, to find the pictures kept beside their board. */
let lastCopied: { mark: string; board: string; pastes: number; sourceOf: (src: string) => string | undefined } | null = null;

/** How long a move of the view takes: none for those who asked for less motion. */
const motion = (duration: number) => window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : duration;
const isTyping = (target: EventTarget) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA)$/.test(target.tagName));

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
};

export function BoardCanvas(props: BoardCanvasProps) {
	return <ReactFlowProvider><Canvas {...props} /></ReactFlowProvider>;
}

function Canvas({ board, cameraKey, commit, label, onHandover, onHistory, picture = false, readOnly: viewOnly, sourceOf }: BoardCanvasProps) {
	const { t } = useTranslation();
	const flow = useReactFlow<BoardNode, ArrowEdge>();
	const root = useRef<HTMLDivElement>(null);
	const stage = useRef<HTMLDivElement>(null);
	const [tool, setTool] = useState<BoardTool>("select");
	const [shape, setShape] = useState<BoardShape>("box");
	const [panning, setPanning] = useState(false);
	const [editing, setEditing] = useState<string | null>(null);
	const [nodes, setNodes] = useState<BoardNode[]>([]);
	const [pickedArrows, setPickedArrows] = useState<ReadonlySet<string>>(new Set());
	const layout = useMemo(() => layoutBoard(board), [board]);
	const fit = useMemo(() => fitFor(picture, !viewOnly), [picture, viewOnly]);
	const byId = useMemo(() => new Map(board.items.map((item) => [item.id, item])), [board]);
	const pickNext = useRef<ReadonlySet<string> | null>(null);
	const { page, pick, picking } = useBoardPicking(byId);
	// In comment mode a press picks what the comment is on, and changes nothing.
	const readOnly = viewOnly || picking;
	const hint = useId();
	const [pull, setPull] = useState<{ id: string; end: "from" | "to"; at: BoardEnd } | null>(null);
	const nameOf = useCallback((item: BoardItem) => {
		if (item.kind !== "arrow") return item.text ? `${t(KIND_LABELS[item.kind])}: ${item.text}` : t(KIND_LABELS[item.kind]);
		const [from, to] = [item.from, item.to].map((end) => typeof end === "string" ? byId.get(end)?.text : undefined);
		const between = from && to ? t("artifacts.board.arrowBetween", { from, to }) : t("artifacts.board.arrow");
		return item.text ? `${between}: ${item.text}` : between;
	}, [byId, t]);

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
						next.push({ id, type: "point", data: {}, position: at, width: 1, height: 1, measured: { width: 1, height: 1 }, draggable: false, focusable: false, selectable: false, zIndex: 3 });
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
					ariaLabel: nameOf(item),
					domAttributes: { "aria-roledescription": undefined, "aria-describedby": viewOnly ? undefined : hint },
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
	}, [board, byId, hint, layout, nameOf, viewOnly]);

	const picked = useMemo(() => nodes.filter((node) => node.type === "item" && node.selected), [nodes]);
	const aloneId = picked.length === 1 && pickedArrows.size === 0 ? picked[0]!.id : null;
	const shownNodes = useMemo(() => nodes.map((node): BoardNode => {
		const alone = node.id === aloneId;
		return node.type !== "item" || node.data.alone === alone ? node : { ...node, data: { ...node.data, alone } };
	}), [aloneId, nodes]);
	const rects = useMemo(() => {
		const all = new Map<string, Rect>();
		for (const { height = 0, id, parentId, position, width = 0 } of nodes) {
			const around = parentId ? all.get(parentId) : undefined;
			all.set(id, { x: position.x + (around?.x ?? 0), y: position.y + (around?.y ?? 0), w: width, h: height });
		}
		return all;
	}, [nodes]);

	const lastEdges = useRef(new Map<string, { edge: ArrowEdge; key: string }>());
	const edges = useMemo(() => {
		const endOf = (item: BoardItem, end: "from" | "to"): BoardEnd | undefined => {
			const at = pull?.id === item.id && pull.end === end ? pull.at : item[end];
			return typeof at !== "string" || rects.has(at) ? at : undefined;
		};
		const arrows = board.items.flatMap((item) => {
			const from = item.kind === "arrow" ? endOf(item, "from") : undefined;
			const to = item.kind === "arrow" ? endOf(item, "to") : undefined;
			return from && to ? [{ id: item.id, item, from, to, round: (id: string) => ["diamond", "ellipse"].includes(byId.get(id)?.kind ?? "") }] : [];
		});
		const ends = arrowEnds(arrows, rects);
		const inWay = board.items.flatMap(({ id, kind }) => {
			const rect = kind === "arrow" || kind === "pen" || kind === "frame" ? undefined : rects.get(id);
			return rect ? [{ id, rect }] : [];
		});
		const next = new Map<string, { edge: ArrowEdge; key: string }>();
		for (const { from, id, item, to } of arrows) {
			const own = ends.get(id);
			if (!own) continue;
			const selected = pickedArrows.has(id);
			const held = [from, to].flatMap((end) => typeof end === "string" ? [rects.get(end)!] : []);
			const { over, points } = routeArrow(own, typeof from === "object" || typeof to === "object", inWay.filter((each) => each.id !== from && each.id !== to).map(({ rect }) => rect), held);
			const key = JSON.stringify([item, points, over, selected]);
			const before = lastEdges.current.get(id);
			next.set(id, before?.key === key ? before : {
				key,
				edge: {
					id,
					type: "arrow",
					ariaLabel: nameOf(item),
					domAttributes: { "aria-roledescription": undefined, "aria-describedby": viewOnly ? undefined : hint },
					data: { item, points },
					source: typeof item.from === "string" ? item.from : pointId(id, "from"),
					target: typeof item.to === "string" ? item.to : pointId(id, "to"),
					selected,
					zIndex: over ? 3 : 1,
				},
			});
		}
		lastEdges.current = next;
		return Array.from(next.values(), ({ edge }) => edge);
	}, [board, byId, hint, nameOf, pickedArrows, pull, rects, viewOnly]);

	/** Writes down where everything stands that the file left open, so an edit to one item moves no other. */
	const pins = useCallback((): BoardEdit[] => board.items.flatMap((item): BoardEdit[] => {
		const rect = layout.local.get(item.id);
		return rect && (item.x === undefined || item.y === undefined) ? [{ kind: "pin", id: item.id, fields: { x: rect.x, y: rect.y } }] : [];
	}), [board, layout]);

	const frameAt = useCallback((point: Point, without: ReadonlySet<string> = new Set()): string | null => {
		const inMoved = (id: string | undefined): boolean => id !== undefined && (without.has(id) || inMoved(byId.get(id)?.parent));
		return board.items.findLast((item) => item.kind === "frame" && !inMoved(item.id) && holds(layout.absolute.get(item.id)!, point))?.id ?? null;
	}, [board, byId, layout]);
	/** What an arrow's end put there holds on to: an item, a section by its title, or the place itself. */
	const gripAt = useCallback((point: Point): BoardEnd => {
		const hit = board.items.findLast(({ id, kind }) => kind !== "arrow" && kind !== "pen" && kind !== "frame" && holds(layout.absolute.get(id)!, point));
		const title = hit ?? board.items.findLast(({ id, kind }) => kind === "frame" && holds({ ...layout.absolute.get(id)!, h: FRAME_TITLE }, point));
		return title?.id ?? round(point);
	}, [board, layout]);
	const inFrame = useCallback((point: Point, frame: string | null) => {
		const around = frame === null ? undefined : layout.absolute.get(frame);
		return round({ x: point.x - (around?.x ?? 0), y: point.y - (around?.y ?? 0) });
	}, [layout]);

	const focusBoard = useCallback(() => root.current?.focus({ preventScroll: true }), []);
	const add = useCallback((item: Omit<BoardItem, "id" | "text"> & { text?: string }, write = false) => {
		const made = { text: "", ...item, id: freshId(new Set(byId.keys()), item.kind) };
		pickNext.current = new Set([made.id]);
		commit([...pins(), { kind: "add", item: made }]);
		if (write) setEditing(made.id);
	}, [byId, commit, pins]);

	const moved = useCallback((dragged: readonly BoardNode[]) => {
		const ids = new Set(dragged.map(({ id }) => id));
		const edits: BoardEdit[] = [];
		for (const node of dragged) {
			if (node.parentId && ids.has(node.parentId)) continue;
			if (node.type === "point") continue;
			const around = node.parentId ? layout.absolute.get(node.parentId) : undefined;
			const own = { x: node.position.x + (around?.x ?? 0), y: node.position.y + (around?.y ?? 0) };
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
	}, [byId, commit, frameAt, inFrame, layout, pins]);

	const connect = useCallback((from: BoardItem["from"], to: BoardItem["to"]) => {
		if (from !== undefined && to !== undefined && from !== to) add({ kind: "arrow", from, to });
	}, [add]);

	const live = useRef({ moved, nodes });
	useLayoutEffect(() => { live.current = { moved, nodes }; });
	const nudging = useRef(false);
	const nudge = ({ x, y }: Point) => {
		nudging.current = true;
		const own = new Set(picked.map(({ id }) => id));
		setNodes((all) => all.map((node) => node.type !== "item" || !node.selected || (node.parentId && own.has(node.parentId)) ? node : { ...node, dragging: true, position: { x: node.position.x + x, y: node.position.y + y } }));
	};
	/** Saves where the arrow keys have moved the items to. */
	const endNudge = useCallback(() => {
		if (!nudging.current) return;
		nudging.current = false;
		const held = live.current.nodes.filter((node) => node.type === "item" && node.selected);
		setNodes((all) => all.map((node) => node.dragging ? { ...node, dragging: false } : node));
		live.current.moved(held);
	}, []);
	useEffect(() => readOnly ? undefined : onHandover(endNudge), [endNudge, onHandover, readOnly]);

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
		if (tool === "arrow") return clicked ? undefined : connect(gripAt(first), gripAt(last));
		const size = DEFAULT_SIZE[tool];
		const snap = (value: number) => Math.round(value / GRID) * GRID;
		const box = clicked
			? { x: first.x - (tool === "text" ? 0 : size.w / 2), y: first.y - (tool === "text" ? size.h / 2 : size.h / 2), w: size.w, h: size.h }
			: { x: Math.min(first.x, last.x), y: Math.min(first.y, last.y), w: Math.max(40, Math.abs(last.x - first.x)), h: Math.max(24, Math.abs(last.y - first.y)) };
		const parent = tool === "frame" ? null : frameAt({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
		const place = inFrame({ x: snap(box.x), y: snap(box.y) }, parent);
		add({ kind: tool, parent: parent ?? undefined, ...place, ...clicked && tool !== "frame" ? {} : { w: snap(box.w), h: tool === "text" ? undefined : snap(box.h) } }, true);
	}, [add, connect, focusBoard, frameAt, gripAt, inFrame, tool]);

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

	/** The items picked, with what is in them and the arrows between them, placed from the board's corner. */
	const copies = useCallback((): BoardItem[] => {
		const all = new Set(pickedIds);
		for (const item of board.items) if (item.parent !== undefined && all.has(item.parent)) all.add(item.id);
		const routed = new Map(edges.map(({ data, id }) => [id, data!.points]));
		return board.items.flatMap((item): BoardItem[] => {
			const parent = item.parent !== undefined && all.has(item.parent) ? item.parent : undefined;
			if (item.kind !== "arrow") {
				const rect = (parent === undefined ? layout.absolute : layout.local).get(item.id);
				return all.has(item.id) && rect ? [{ ...item, near: undefined, parent, x: rect.x, y: rect.y }] : [];
			}
			const inside = [item.from, item.to].every((end) => typeof end === "string" && all.has(end));
			const points = routed.get(item.id);
			if (!points || (!inside && !pickedArrows.has(item.id))) return [];
			const end = (at: BoardEnd | undefined, point: Point) => typeof at === "string" && all.has(at) ? at : round(point);
			return [{ ...item, near: undefined, parent: undefined, x: undefined, y: undefined, from: end(item.from, points[0]!), to: end(item.to, points.at(-1)!) }];
		});
	}, [board, edges, layout, pickedArrows, pickedIds]);

	const put = useCallback((items: readonly BoardItem[], by: Point) => {
		if (!items.length) return;
		const taken = new Set(byId.keys());
		const ids = new Map<string, string>();
		for (const { id, kind } of items) {
			const fresh = freshId(taken, kind);
			taken.add(fresh);
			ids.set(id, fresh);
		}
		const end = (at: BoardEnd | undefined) => typeof at === "string" ? ids.get(at) : at && round({ x: at.x + by.x, y: at.y + by.y });
		const edits = items.map((item): BoardEdit => {
			const id = ids.get(item.id)!;
			if (item.kind === "arrow") return { kind: "add", item: { ...item, id, parent: undefined, from: end(item.from), to: end(item.to) } };
			if (item.parent !== undefined) return { kind: "add", item: { ...item, id, parent: ids.get(item.parent) } };
			const at = { x: (item.x ?? 0) + by.x, y: (item.y ?? 0) + by.y };
			const { h, w } = sizeOf(item);
			const parent = item.kind === "frame" ? null : frameAt({ x: at.x + w / 2, y: at.y + h / 2 });
			return { kind: "add", item: { ...item, id, parent: parent ?? undefined, ...inFrame(at, parent) } };
		});
		pickNext.current = new Set(items.flatMap((item) => item.parent === undefined ? [ids.get(item.id)!] : []));
		commit([...pins(), ...edits]);
	}, [byId, commit, frameAt, inFrame, pins]);

	const duplicate = useCallback(() => put(copies(), { x: 24, y: 24 }), [copies, put]);

	const middle = useCallback(() => {
		const box = stage.current!.getBoundingClientRect();
		return flow.screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 }, { snapToGrid: false });
	}, [flow]);

	const addPicture = useCallback(async (file: Blob, at?: Point) => {
		try {
			const { h, src, w } = await readPicture(file);
			const scale = Math.min(1, 360 / Math.max(w, h));
			const center = at ?? middle();
			const size = { w: Math.round(w * scale), h: Math.round(h * scale) };
			add({ kind: "image", src, ...size, ...round({ x: center.x - size.w / 2, y: center.y - size.h / 2 }) });
		} catch {
			useUiStore.getState().showGlobalToast(t("artifacts.board.pictureFailed"), undefined, "error");
		}
	}, [add, middle, t]);

	const copy = (event: ClipboardEvent, away: boolean) => {
		if (isTyping(event.target) || !pickedIds.length) return;
		const items = copies();
		if (!items.length) return;
		const mark = crypto.randomUUID();
		lastCopied = { mark, board: cameraKey, pastes: 0, sourceOf };
		event.clipboardData.setData("text/html", writeBoard(items).replace("<main data-board", `<main data-copy="${mark}" data-board`));
		event.clipboardData.setData("text/plain", items.map(({ text }) => text).filter(Boolean).join("\n"));
		event.preventDefault();
		if (away) remove();
	};
	const paste = async (html: string, plain: string) => {
		const items = /data-board/.test(html) ? readBoard(html)?.items ?? [] : [];
		if (!items.length) {
			const text = plain.trim();
			const { h, w } = sizeOf({ id: "", kind: "text", text });
			if (text) add({ kind: "text", text, ...round({ x: middle().x - w / 2, y: middle().y - h / 2 }) });
			return;
		}
		const copied = lastCopied && html.includes(lastCopied.mark) ? lastCopied : null;
		const tops = items.filter(({ kind, parent }) => kind !== "arrow" && parent === undefined).map((item) => ({ x: item.x ?? 0, y: item.y ?? 0, ...sizeOf(item) }));
		const ends = items.flatMap(({ from, to }) => [from, to]).flatMap((end) => typeof end === "object" ? [{ ...end, w: 0, h: 0 }] : []);
		const all = tops.length ? tops : ends;
		const center = { x: (Math.min(...all.map(({ x }) => x)) + Math.max(...all.map(({ x, w }) => x + w))) / 2, y: (Math.min(...all.map(({ y }) => y)) + Math.max(...all.map(({ y, h }) => y + h))) / 2 };
		const box = stage.current!.getBoundingClientRect();
		const at = flow.flowToScreenPosition(center);
		const inView = at.x > box.left && at.x < box.right && at.y > box.top && at.y < box.bottom;
		let by: Point;
		if (copied?.board === cameraKey && inView) {
			copied.pastes += 1;
			by = { x: 24 * copied.pastes, y: 24 * copied.pastes };
		} else by = round({ x: middle().x - center.x, y: middle().y - center.y });
		// A picture kept beside the other board comes along in the file.
		const own = copied && copied.board !== cameraKey ? await Promise.all(items.map(async (item) => {
			const url = item.src && !isOwnPicture(item.src) ? copied.sourceOf(item.src) : undefined;
			if (!url) return item;
			try {
				return { ...item, src: (await readPicture(await (await fetch(url)).blob())).src };
			} catch {
				return item;
			}
		})) : items;
		put(own, by);
	};
	const onPaste = (event: ClipboardEvent) => {
		if (isTyping(event.target)) return;
		event.preventDefault();
		const file = [...event.clipboardData.files].find(({ type }) => type.startsWith("image/"));
		if (file) return void addPicture(file);
		void paste(event.clipboardData.getData("text/html"), event.clipboardData.getData("text/plain"));
	};

	const setAll = useCallback((fields: BoardFields) => commit(pickedIds.map((id) => ({ kind: "set", id, fields }))), [commit, pickedIds]);

	const edit = useCallback((id: string | null) => {
		setEditing(id);
		if (id === null && !root.current?.contains(document.activeElement?.closest("[role=toolbar]") ?? null)) queueMicrotask(() => { if (document.activeElement === document.body) focusBoard(); });
	}, [focusBoard]);
	// The agent may remove the item whose words are being typed.
	useEffect(() => { if (editing !== null && !byId.has(editing)) edit(null); }, [byId, edit, editing]);
	const latest = useRef({ byId, commit, gripAt, pins, pull });
	useLayoutEffect(() => { latest.current = { byId, commit, gripAt, pins, pull }; });
	const actions = useMemo<BoardActions>(() => ({
		drawing: tool !== "select",
		edit,
		editing,
		onHandover,
		pull: (id, end, at) => {
			const { byId: items, gripAt: grip } = latest.current;
			const other = items.get(id)?.[end === "from" ? "to" : "from"];
			const onto = at && grip(flow.screenToFlowPosition(at, { snapToGrid: false }));
			setPull(onto && onto !== other ? { id, end, at: onto } : null);
		},
		pulled: () => {
			const { byId: items, commit: write, pins: pinned, pull: own } = latest.current;
			setPull(null);
			const was = own && items.get(own.id)?.[own.end];
			if (own && was !== undefined && writeEnd(was!) !== writeEnd(own.at)) write([...pinned(), { kind: "set", id: own.id, fields: { [own.end]: writeEnd(own.at) } }]);
		},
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

	const selectOnly = (id: string, more: boolean) => {
		const arrow = byId.get(id)?.kind === "arrow";
		setPickedArrows((current) => new Set([...more ? current : [], ...arrow ? [id] : []]));
		setNodes((all) => all.map((node) => node.type !== "item" ? node : { ...node, selected: node.id === id || (more && Boolean(node.selected)) }));
	};
	const onKeyDown = (event: KeyboardEvent) => {
		const target = event.target as HTMLElement;
		if (isTyping(target) || event.nativeEvent.isComposing) return;
		const command = event.metaKey || event.ctrlKey;
		const key = event.key.toLowerCase();
		const onButton = Boolean(target.closest("button"));
		const focused = target.closest(".react-flow__node, .react-flow__edge") === target ? target.dataset.id : undefined;
		const handled = (() => {
			if ((event.key === " " || key === "enter") && focused !== undefined && !command) {
				if (picking) return pick(focused), true;
				if (!readOnly && (event.key === " " || !pickedIds.includes(focused))) return selectOnly(focused, event.shiftKey), true;
			}
			if (event.key === " ") return onButton ? false : (setPanning(true), true);
			if (event.shiftKey && !command && event.code === "Digit1") return void flow.fitView({ ...fit, duration: motion(200) }), true;
			if (command && (key === "=" || key === "+")) return void flow.zoomIn({ duration: motion(120) }), true;
			if (command && key === "-") return void flow.zoomOut({ duration: motion(120) }), true;
			if (readOnly) return false;
			if (command && (key === "z" || key === "y")) return onHistory(key === "y" || event.shiftKey), true;
			if (command && key === "d") return duplicate(), true;
			if (command && key === "a") {
				setPickedArrows(new Set(board.items.flatMap(({ id, kind }) => kind === "arrow" ? [id] : [])));
				setNodes((all) => all.map((node) => node.type === "item" ? { ...node, selected: true } : node));
				return true;
			}
			if (command || event.altKey) return false;
			const toward = ARROW_KEYS[key];
			if (toward) {
				if (!picked.length || target.closest("[role=toolbar]")) return false;
				const step = event.shiftKey ? GRID * 5 : GRID;
				return nudge({ x: toward.x * step, y: toward.y * step }), true;
			}
			if (key === "backspace" || key === "delete") return remove(), true;
			if (key === "escape") {
				if (tool === "select" && !pickedIds.length) return false;
				setTool("select");
				setPickedArrows(new Set());
				setNodes((all) => all.map((node) => node.selected ? { ...node, selected: false } : node));
				return true;
			}
			if (key === "enter" && !onButton && tool !== "select" && tool !== "hand" && tool !== "pen") {
				// The keyboard's way to draw: in the middle of the view, or from the first item picked to the second.
				if (tool !== "arrow") return drawn([middle()], true), true;
				if (picked.length !== 2) return false;
				setTool("select");
				return connect(picked[0]!.id, picked[1]!.id), true;
			}
			if (key === "enter" && pickedItems.length === 1 && !["pen", "image"].includes(pickedItems[0]!.kind) && !onButton) return setEditing(pickedIds[0]!), true;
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

	const steered = useRef(cameras.has(cameraKey));
	// Until the person moves the view, the whole board stays in it, also while a panel is still opening.
	useEffect(() => {
		const observer = new ResizeObserver(() => { if (!steered.current) void flow.fitView(fit); });
		observer.observe(stage.current!);
		return () => observer.disconnect();
	}, [fit, flow]);

	const pan = readOnly || tool === "hand" || panning;
	useEscapePicking(page, picking);
	useEffect(() => { if (picking) setEditing(null); }, [picking]);
	const moving = nodes.some(({ dragging, resizing }) => dragging || resizing);
	const remembered = cameras.get(cameraKey);
	const pickedArrow = pickedArrows.size === 1 && !picked.length ? edges.find(({ id }) => pickedArrows.has(id)) : undefined;
	const places = useMemo(() => {
		const all = new Map(rects);
		for (const { data, id } of edges) all.set(id, { ...routeMiddle(data!.points), w: 0, h: 0 });
		return all;
	}, [edges, rects]);
	const toolsAt = useMemo(() => {
		const around = pickedArrow
			? pickedArrow.data!.points.map(({ x, y }) => ({ x, y, w: 0, h: 0 }))
			: picked.flatMap(({ id }) => rects.get(id) ?? []);
		if (!around.length) return null;
		const x = Math.min(...around.map((rect) => rect.x));
		const y = Math.min(...around.map((rect) => rect.y));
		return { x, y, w: Math.max(...around.map((rect) => rect.x + rect.w)) - x, h: Math.max(...around.map((rect) => rect.y + rect.h)) - y };
	}, [picked, pickedArrow, rects]);
	const selectionTools = <SelectionTools items={pickedItems} onDelete={remove} onDuplicate={duplicate} onSet={setAll} />;
	return (
		<BoardContext.Provider value={actions}>
			<div
				aria-label={label}
				className="board-view relative flex h-full min-h-0 flex-col bg-background outline-none"
				data-drawing={tool !== "select" && tool !== "hand" ? "" : undefined}
				data-no-swipe-nav=""
				data-picking={picking ? "" : undefined}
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
				onBlur={endNudge}
				onCopy={(event) => copy(event, false)}
				onCut={readOnly ? undefined : (event) => copy(event, true)}
				onKeyUp={(event) => { if (event.key.toLowerCase() in ARROW_KEYS) endNudge(); }}
				onPaste={readOnly ? undefined : onPaste}
				ref={root}
				role="application"
				tabIndex={-1}
			>
				<span className="sr-only" id={hint}>{t("artifacts.board.itemHint")}</span>
				<div className="board-stage relative min-h-0 flex-1" ref={stage}>
					<ReactFlow<BoardNode, ArrowEdge>
						ariaLabelConfig={{ "edge.a11yDescription.default": "", "handle.ariaLabel": t("artifacts.board.arrow"), "node.a11yDescription.default": "", "node.a11yDescription.keyboardDisabled": "" }}
						attributionPosition="bottom-left"
						connectionMode={ConnectionMode.Loose}
						connectionRadius={24}
						defaultViewport={remembered}
						deleteKeyCode={null}
						disableKeyboardA11y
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
						nodesFocusable={!picture}
						edgesFocusable={!picture}
						nodeTypes={nodeTypes}
						onConnect={({ source, target }: Connection) => connect(source, target)}
						onConnectEnd={(event, state: FinalConnectionState) => {
							if (state.isValid || !state.fromNode) return;
							const at = "changedTouches" in event ? event.changedTouches[0]! : event;
							const point = flow.screenToFlowPosition({ x: at.clientX, y: at.clientY }, { snapToGrid: false });
							connect(state.fromNode.id, gripAt(point));
						}}
						onEdgeClick={picking ? (_event, edge) => pick(edge.id) : undefined}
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
						onNodeClick={picking ? (_event, node) => pick(node.id) : undefined}
						onNodeDragStop={(_event, _node, dragged) => moved(dragged)}
						onNodesChange={(changes: NodeChangeset<BoardNode>) => setNodes((current) => changes.applyTo(current))}
						onPaneClick={focusBoard}
						onSelectionDragStop={(_event, dragged) => moved(dragged)}
						panActivationKeyCode={null}
						panOnDrag={pan ? true : [1, 2]}
						panOnScroll={!picture}
						proOptions={{ hideAttribution: picture }}
						selectionKeyCode={null}
						selectionOnDrag={!pan}
						snapGrid={[GRID, GRID]}
						snapToGrid
						zIndexMode="manual"
						zoomOnDoubleClick={false}
					>
						{picture ? null : <Background color="color-mix(in oklab, var(--foreground) 14%, transparent)" gap={24} size={1.5} />}
					</ReactFlow>
					{readOnly || moving || pull || editing !== null || !toolsAt ? null : <ItemToolsPlace at={toolsAt} gap={pickedArrow ? 16 : 28}>{selectionTools}</ItemToolsPlace>}
					{readOnly || tool === "select" || tool === "hand" ? null : <DrawLayer onDrawn={drawn} tool={tool} />}
					{page && !picture ? <BoardComments page={page} rects={places} /> : null}
					{readOnly ? null : (
						<BoardTools
							onHistory={onHistory}
							onPicture={(file) => void addPicture(file)}
							onTool={(next) => {
								if (isShape(next)) setShape(next);
								setTool(next);
							}}
							shape={shape}
							tool={tool}
						/>
					)}
					{picture ? null : <ZoomTools onFit={() => void flow.fitView({ ...fit, duration: motion(200) })} />}
				</div>
			</div>
		</BoardContext.Provider>
	);
}

const TOOLS_EDGE = 8;

/** The picked items' tools: above them, under them where the top has no room, and always inside the board. */
function ItemToolsPlace({ at, children, gap }: { at: Rect; children: ReactNode; gap: number }) {
	const box = useRef<HTMLDivElement>(null);
	const { x, y, zoom } = useViewport();
	useLayoutEffect(() => {
		const element = box.current!;
		const stage = element.parentElement!;
		const place = () => {
			const { clientWidth: width, clientHeight: height } = stage;
			const end = (stage.querySelector<HTMLElement>("[data-board-tools]")?.offsetTop ?? height) - TOOLS_EDGE;
			const [left, top, right, bottom] = [x + at.x * zoom, y + at.y * zoom, x + (at.x + at.w) * zoom, y + (at.y + at.h) * zoom];
			element.style.visibility = right < 0 || left > width || bottom < 0 || top > height ? "hidden" : "visible";
			const over = top - gap - element.offsetHeight;
			const under = bottom + gap;
			const wanted = over >= TOOLS_EDGE || under + element.offsetHeight > end ? over : under;
			element.style.left = `${Math.max(TOOLS_EDGE, Math.min((left + right - element.offsetWidth) / 2, width - element.offsetWidth - TOOLS_EDGE))}px`;
			element.style.top = `${Math.max(TOOLS_EDGE, Math.min(wanted, end - element.offsetHeight))}px`;
		};
		place();
		const observer = new ResizeObserver(place);
		observer.observe(element);
		observer.observe(stage);
		return () => observer.disconnect();
	}, [at, gap, x, y, zoom]);
	return <div className="absolute z-10 w-max" ref={box}>{children}</div>;
}

function ZoomTools({ onFit }: { onFit: () => void }) {
	const { t } = useTranslation();
	const flow = useReactFlow();
	const { zoom } = useViewport();
	return (
		<div className="board-zoom editor-surface absolute right-3 bottom-3 z-20 flex items-center gap-px rounded-(--radius-overlay) border p-1 shadow-(--shadow-popover)">
			<EditorTool label={t("canvas.zoomOut")} onClick={() => void flow.zoomOut({ duration: motion(120) })}><Minus aria-hidden="true" className="size-icon-sm" /></EditorTool>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button aria-label={t("canvas.zoomMenu")} className="min-w-12 px-1.5 tabular-nums" size="sm" variant="ghost">{Math.round(zoom * 100)}%</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" side="top" sideOffset={6}>
					<DropdownMenuItem onSelect={() => void flow.zoomIn({ duration: motion(120) })}>{t("canvas.zoomIn")}</DropdownMenuItem>
					<DropdownMenuItem onSelect={() => void flow.zoomOut({ duration: motion(120) })}>{t("canvas.zoomOut")}</DropdownMenuItem>
					<DropdownMenuSeparator />
					<DropdownMenuItem onSelect={onFit}>{t("canvas.zoomToFit")}</DropdownMenuItem>
					<DropdownMenuItem onSelect={() => void flow.zoomTo(1, { duration: motion(200) })}>{t("canvas.zoomTo100")}</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<EditorTool label={t("canvas.zoomIn")} onClick={() => void flow.zoomIn({ duration: motion(120) })}><Plus aria-hidden="true" className="size-icon-sm" /></EditorTool>
		</div>
	);
}

import { Graph, layout as layered } from "@dagrejs/dagre";
import type { Board, BoardEnd, BoardFlow, BoardItem, BoardSide, Point } from "./board-file";

export type Rect = { x: number; y: number; w: number; h: number };
export type Side = "left" | "right" | "top" | "bottom";
export type ArrowEnds = { from: Point & { side: Side }; to: Point & { side: Side } };
/** Places counted from each item's own frame, and from the board. */
export type BoardLayout = { local: Map<string, Rect>; absolute: Map<string, Rect> };

export const FRAME_TITLE = 40;
export const FRAME_PAD = 20;
const GAP = 24;
const NEARLY_LEVEL = 14;
const FRAME_GAP = 48;
const ROW_LENGTH = 6;
export const DEFAULT_SIZE = { box: { w: 168, h: 64 }, ellipse: { w: 168, h: 88 }, diamond: { w: 184, h: 112 }, database: { w: 152, h: 88 }, note: { w: 176, h: 112 }, text: { w: 200, h: 24 }, frame: { w: 320, h: 240 }, image: { w: 240, h: 160 } } as const;

const LINE = { note: 20, text: 24, other: 20 };
let ruler: CanvasRenderingContext2D | null | undefined;
const FONT_SIZE = { note: 14, text: 16, other: 14 };

function textWidth(text: string, size: number): number {
	ruler ??= document.createElement("canvas").getContext("2d");
	if (!ruler) return text.length * size * 0.56;
	ruler.font = `500 ${size}px ${getComputedStyle(document.body).fontFamily || "sans-serif"}`;
	return ruler.measureText(text).width;
}

function linesIn(text: string, width: number, size: number): number {
	let lines = 0;
	for (const line of text.split("\n")) {
		lines += 1;
		let used = 0;
		for (const word of line.split(" ")) {
			const own = textWidth(`${word} `, size);
			if (used > 0 && used + own > width) {
				lines += 1;
				used = 0;
			}
			used += own;
			while (used > width && own > width) {
				lines += 1;
				used -= width;
			}
		}
	}
	return lines;
}

/** How large an item is drawn: at least what its text needs, so none is ever cut off. */
export function sizeOf(item: BoardItem): { w: number; h: number } {
	if (item.kind === "pen") {
		const points = item.points ?? [];
		return { w: Math.max(8, ...points.map(({ x }) => x)), h: Math.max(8, ...points.map(({ y }) => y)) };
	}
	if (item.kind === "arrow") return { w: 0, h: 0 };
	const own = DEFAULT_SIZE[item.kind];
	if (item.kind === "image" || item.kind === "frame") return { w: item.w ?? own.w, h: item.h ?? own.h };
	const type = item.kind === "note" || item.kind === "text" ? item.kind : "other";
	const widest = Math.max(0, ...item.text.split("\n").map((line) => textWidth(line, FONT_SIZE[type])));
	if (item.kind === "text") {
		const w = item.w ?? Math.min(420, Math.max(40, Math.ceil(widest) + 12));
		return { w, h: Math.max(item.h ?? 0, linesIn(item.text, w - 8, FONT_SIZE.text) * LINE.text) };
	}
	const inset = item.kind === "diamond" ? 2 : item.kind === "ellipse" ? 1.35 : 1;
	const w = item.w ?? (item.kind === "note" ? own.w : Math.round(Math.min(own.w * 1.5, Math.max(own.w, (widest + 34) * inset)) / 8) * 8);
	const text = linesIn(item.text, w / inset - 30, FONT_SIZE[type]) * LINE[type] + 24;
	return { w, h: Math.max(item.h ?? own.h, Math.ceil(text * inset + (item.kind === "database" ? 20 : 0))) };
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w + GAP / 2 && b.x < a.x + a.w + GAP / 2 && a.y < b.y + b.h + GAP / 2 && b.y < a.y + a.h + GAP / 2;

/** The first free place from `rect` on, going along one axis. */
function settle(rect: Rect, taken: Iterable<Rect>, along: "x" | "y"): Rect {
	const others = [...taken];
	const next = { ...rect };
	for (let tries = 0; tries <= others.length; tries += 1) {
		const hit = others.find((each) => overlaps(next, each));
		if (!hit) break;
		next[along] = along === "x" ? hit.x + hit.w + GAP : hit.y + hit.h + GAP;
	}
	return next;
}

function beside(anchor: Rect, size: { w: number; h: number }, side: BoardSide, gap: number): Rect {
	const middleX = anchor.x + (anchor.w - size.w) / 2;
	const middleY = anchor.y + (anchor.h - size.h) / 2;
	if (side === "right-of") return { ...size, x: anchor.x + anchor.w + gap, y: middleY };
	if (side === "left-of") return { ...size, x: anchor.x - gap - size.w, y: middleY };
	return { ...size, x: middleX, y: side === "below" ? anchor.y + anchor.h + gap : anchor.y - gap - size.h };
}

type Sized = { item: BoardItem; size: { w: number; h: number } };
type Link = { from: string; to: string; label: string };

function inLayers(items: readonly Sized[], links: readonly Link[], flow: BoardFlow): Map<string, Rect> {
	const graph = new Graph({ multigraph: true });
	graph.setGraph({ rankdir: flow === "down" ? "TB" : "LR", nodesep: 40, edgesep: 24, ranksep: 88 });
	graph.setDefaultEdgeLabel(() => ({}));
	for (const { item, size } of items) graph.setNode(item.id, { width: size.w, height: size.h });
	links.forEach(({ from, to, label }, index) => graph.setEdge(from, to, label ? { width: textWidth(label, 12) + 16, height: 24, labelpos: "c" } : {}, String(index)));
	layered(graph);
	return new Map(items.map(({ item, size }) => {
		const { x = 0, y = 0 } = graph.node(item.id) as { x?: number; y?: number };
		return [item.id, { ...size, x: Math.round(x - size.w / 2), y: Math.round(y - size.h / 2) }];
	}));
}

function inLines(items: readonly Sized[], flow: BoardFlow, at: Point, frame: boolean): Map<string, Rect> {
	const placed = new Map<string, Rect>();
	let { x, y } = at;
	let deepest = 0;
	let inRow = 0;
	for (const { item, size } of items) {
		if (flow === "right" && !frame && inRow === ROW_LENGTH) {
			x = at.x;
			y += deepest + GAP;
			inRow = 0;
			deepest = 0;
		}
		placed.set(item.id, { ...size, x, y });
		const gap = item.kind === "frame" ? FRAME_GAP : frame ? 12 : GAP;
		if (flow === "down") y += size.h + gap;
		else x += size.w + gap;
		deepest = Math.max(deepest, size.h);
		inRow += 1;
	}
	return placed;
}

const boundsOf = (rects: Iterable<Rect>) => {
	const all = [...rects];
	return { left: Math.min(...all.map(({ x }) => x)), top: Math.min(...all.map(({ y }) => y)), right: Math.max(...all.map(({ x, w }) => x + w)), bottom: Math.max(...all.map(({ y, h }) => y + h)) };
};

function placeAll(items: readonly Sized[], links: readonly Link[], flow: BoardFlow, listFlow: BoardFlow, at: Point, frame: boolean): Map<string, Rect> {
	const placed = new Map<string, Rect>();
	let waiting: Sized[] = [];
	for (const each of items) {
		const { x, y } = each.item;
		if (x !== undefined && y !== undefined) placed.set(each.item.id, { ...each.size, x, y });
		else waiting.push(each);
	}
	const known = new Set(items.map(({ item }) => item.id));
	const hinted = waiting.filter(({ item }) => item.near && item.near.of !== item.id && known.has(item.near.of));
	waiting = waiting.filter((each) => !hinted.includes(each));
	if (placed.size === 0) {
		const linked = new Set(links.flatMap(({ from, to }) => [from, to]));
		const flowing = waiting.filter(({ item }) => linked.has(item.id));
		const ids = new Set(flowing.map(({ item }) => item.id));
		for (const [id, rect] of inLayers(flowing, links.filter(({ from, to }) => ids.has(from) && ids.has(to)), flow)) placed.set(id, { ...rect, x: rect.x + at.x, y: rect.y + at.y });
		const below = placed.size ? { x: at.x, y: boundsOf(placed.values()).bottom + FRAME_GAP } : at;
		for (const [id, rect] of inLines(waiting.filter(({ item }) => !ids.has(item.id)), listFlow, below, frame)) placed.set(id, rect);
	} else {
		for (let left = waiting.length + 1; left > 0 && waiting.length; left -= 1) {
			const next = waiting.find(({ item }) => links.some(({ from, to }) => (from === item.id && placed.has(to)) || (to === item.id && placed.has(from)))) ?? waiting[0]!;
			waiting = waiting.filter((each) => each !== next);
			const { item, size } = next;
			const into = links.find(({ from, to }) => to === item.id && placed.has(from));
			const out = links.find(({ from, to }) => from === item.id && placed.has(to));
			const anchor = placed.get(into?.from ?? out?.to ?? "");
			if (anchor) {
				placed.set(item.id, settle(beside(anchor, size, into ? flow === "down" ? "below" : "right-of" : flow === "down" ? "above" : "left-of", 88), placed.values(), flow === "down" ? "x" : "y"));
				continue;
			}
			const all = boundsOf(placed.values());
			placed.set(item.id, settle({ ...size, ...listFlow === "down" ? { x: all.left, y: all.bottom + (frame ? 12 : GAP) } : { x: all.right + (item.kind === "frame" ? FRAME_GAP : GAP), y: all.top } }, placed.values(), listFlow === "down" ? "y" : "x"));
		}
	}
	for (let left = hinted.length; left > 0; left -= 1) {
		for (const { item, size } of hinted) {
			const anchor = placed.get(item.near!.of);
			if (placed.has(item.id) || !anchor) continue;
			const { side } = item.near!;
			const gap = links.some(({ from, to }) => [from, to].includes(item.id) && [from, to].includes(item.near!.of)) ? 88 : GAP;
			placed.set(item.id, settle(beside(anchor, size, side, gap), placed.values(), side === "below" || side === "above" ? "x" : "y"));
		}
	}
	for (const { item, size } of hinted) if (!placed.has(item.id)) placed.set(item.id, settle({ ...size, ...at }, placed.values(), "y"));
	return placed;
}

/** Where everything on the board is drawn. What the file leaves open is worked out the same way each time. */
export function layoutBoard(board: Board): BoardLayout {
	const byId = new Map(board.items.map((item) => [item.id, item]));
	const inside = new Map<string | undefined, BoardItem[]>();
	for (const item of board.items) if (item.kind !== "arrow") inside.set(item.parent, [...inside.get(item.parent) ?? [], item]);
	const arrows = board.items.filter((item) => item.kind === "arrow" && typeof item.from === "string" && typeof item.to === "string");
	const childIn = (id: string, container: string | undefined): string | undefined => {
		let item = byId.get(id);
		while (item && item.parent !== container) item = item.parent === undefined ? undefined : byId.get(item.parent);
		return item?.id;
	};
	const local = new Map<string, Rect>();
	const sizes = new Map<string, { w: number; h: number }>();
	const arrange = (container: BoardItem | undefined, flow: BoardFlow) => {
		const items = inside.get(container?.id) ?? [];
		for (const item of items) if (item.kind === "frame") arrange(item, item.flow ?? flow);
		const sized = items.map((item) => ({ item, size: sizes.get(item.id) ?? sizeOf(item) }));
		const links = arrows.flatMap(({ from, text, to }) => {
			const ends = [childIn(from as string, container?.id), childIn(to as string, container?.id)] as const;
			return ends[0] && ends[1] && ends[0] !== ends[1] ? [{ from: ends[0], to: ends[1], label: text }] : [];
		});
		const at = container ? { x: FRAME_PAD, y: FRAME_TITLE + 4 } : { x: 0, y: 0 };
		const placed = placeAll(sized, links, flow, container ? container.flow ?? "down" : flow, at, Boolean(container));
		for (const [id, rect] of placed) local.set(id, { x: Math.round(rect.x), y: Math.round(rect.y), w: rect.w, h: rect.h });
		if (!container) return;
		const own = sizeOf(container);
		if (!placed.size) return void sizes.set(container.id, own);
		const { bottom, right } = boundsOf(placed.values());
		sizes.set(container.id, { w: Math.max(container.w ?? Math.min(200, own.w), Math.ceil(right + FRAME_PAD)), h: Math.max(container.h ?? 0, Math.ceil(bottom + FRAME_PAD)) });
	};
	arrange(undefined, board.flow);
	const absolute = new Map<string, Rect>();
	for (const item of board.items) {
		const own = local.get(item.id);
		if (!own) continue;
		const around = item.parent === undefined ? undefined : absolute.get(item.parent);
		absolute.set(item.id, { ...own, x: own.x + (around?.x ?? 0), y: own.y + (around?.y ?? 0) });
	}
	return { local, absolute };
}

const centerOf = ({ x, y, w, h }: Rect) => ({ x: x + w / 2, y: y + h / 2 });

function sideToward(rect: Rect, other: Rect): Side {
	const apartX = Math.max(other.x - (rect.x + rect.w), rect.x - (other.x + other.w));
	const apartY = Math.max(other.y - (rect.y + rect.h), rect.y - (other.y + other.h));
	const from = centerOf(rect);
	const to = centerOf(other);
	if (apartX >= apartY) return to.x >= from.x ? "right" : "left";
	return to.y >= from.y ? "bottom" : "top";
}

/** Where each arrow leaves and arrives: the sides that face each other, with arrows sharing a side spread along it. */
export function arrowEnds(arrows: readonly { id: string; from: BoardEnd; to: BoardEnd; round: (id: string) => boolean }[], rects: ReadonlyMap<string, Rect>): Map<string, ArrowEnds> {
	const ends = new Map<string, ArrowEnds>();
	const shared = new Map<string, { arrow: string; end: "from" | "to"; toward: Point; rect: Rect; side: Side; round: boolean }[]>();
	const rectOf = (end: BoardEnd): Rect | undefined => typeof end === "string" ? rects.get(end) : { ...end, w: 0, h: 0 };
	for (const { from, id, round, to } of arrows) {
		const a = rectOf(from);
		const b = rectOf(to);
		if (!a || !b || (typeof from === "string" && from === to)) continue;
		const sides = { from: sideToward(a, b), to: sideToward(b, a) };
		ends.set(id, { from: { ...centerOf(a), side: sides.from }, to: { ...centerOf(b), side: sides.to } });
		for (const [end, rect, other, held] of [["from", a, b, from], ["to", b, a, to]] as const) {
			if (typeof held !== "string") continue;
			const key = `${held} ${sides[end]}`;
			shared.set(key, [...shared.get(key) ?? [], { arrow: id, end, rect, round: round(held), side: sides[end], toward: centerOf(other) }]);
		}
	}
	for (const list of shared.values()) {
		const { rect, round, side } = list[0]!;
		const upright = side === "left" || side === "right";
		list.sort((a, b) => upright ? a.toward.y - b.toward.y : a.toward.x - b.toward.x);
		const length = upright ? rect.h : rect.w;
		const step = Math.min(28, length / (list.length + 1));
		list.forEach(({ arrow, end }, index) => {
			const along = round ? 0 : (index - (list.length - 1) / 2) * step;
			const middle = centerOf(rect);
			ends.get(arrow)![end] = {
				side,
				x: side === "left" ? rect.x : side === "right" ? rect.x + rect.w : middle.x + along,
				y: side === "top" ? rect.y : side === "bottom" ? rect.y + rect.h : middle.y + along,
			};
		});
	}
	for (const { from, id, round, to } of arrows) {
		const own = ends.get(id);
		if (!own) continue;
		const sideways = [own.from.side, own.to.side].every((side) => side === "left" || side === "right");
		const upright = [own.from.side, own.to.side].every((side) => side === "top" || side === "bottom");
		const axis = sideways ? "y" : upright ? "x" : null;
		if (!axis || Math.abs(own.from[axis] - own.to[axis]) > NEARLY_LEVEL) continue;
		const loose = ([["from", from, "to"], ["to", to, "from"]] as const).find(([end, held]) => typeof held === "string" && !round(held) && shared.get(`${held} ${own[end].side}`)?.length === 1);
		if (loose) own[loose[0]][axis] = own[loose[2]][axis];
	}
	return ends;
}

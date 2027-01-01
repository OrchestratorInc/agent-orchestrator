import type { Point } from "./board-file";
import type { ArrowEnds, Rect, Side } from "./board-layout";

const AWAY: Record<Side, Point> = { left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 } };
/** How far an arrow keeps from what it passes, and how far it leaves straight: less where there is less room. */
const ROOM = [{ away: 12, out: 20 }, { away: 6, out: 12 }, { away: 3, out: 6 }] as const;
const REACH = 240;
const MOST = 48;
const TURN = 60;
const SAME = 0.5;

const level = (side: Side) => side === "left" || side === "right";
const along = ({ side, x, y }: Point & { side: Side }, by: number): Point => ({ x: x + AWAY[side].x * by, y: y + AWAY[side].y * by });
const grown = ({ x, y, w, h }: Rect, by: number) => ({ left: x - by, top: y - by, right: x + w + by, bottom: y + h + by });
type Box = ReturnType<typeof grown>;

/** Whether the line from one point to the other passes through the box. */
function passes(a: Point, b: Point, box: Box): boolean {
	let from = 0;
	let to = 1;
	for (const [start, step, low, high] of [[a.x, b.x - a.x, box.left, box.right], [a.y, b.y - a.y, box.top, box.bottom]] as const) {
		if (Math.abs(step) < 1e-6) {
			if (start <= low || start >= high) return false;
			continue;
		}
		const one = (low - start) / step;
		const two = (high - start) / step;
		from = Math.max(from, Math.min(one, two));
		to = Math.min(to, Math.max(one, two));
	}
	return to - from > 1e-6;
}

const crosses = (points: readonly Point[], boxes: readonly Box[]) => points.some((point, index) => index > 0 && boxes.some((box) => passes(points[index - 1]!, point, box)));

/** Without points in a row on one line, or twice in one place. */
function tidy(points: readonly Point[]): Point[] {
	const kept: Point[] = [];
	for (const point of points) {
		const last = kept.at(-1);
		if (last && Math.abs(last.x - point.x) < SAME && Math.abs(last.y - point.y) < SAME) continue;
		const before = kept.at(-2);
		if (last && before && ((Math.abs(before.x - last.x) < SAME && Math.abs(last.x - point.x) < SAME) || (Math.abs(before.y - last.y) < SAME && Math.abs(last.y - point.y) < SAME))) kept.pop();
		kept.push(point);
	}
	return kept;
}

/** The plain way between sides that face each other, or null where they do not. */
function plain({ from, to }: ArrowEnds): Point[] | null {
	const faces = (end: Point & { side: Side }, other: Point) => level(end.side) ? (other.x - end.x) * AWAY[end.side].x >= 0 : (other.y - end.y) * AWAY[end.side].y >= 0;
	if (!faces(from, to) || !faces(to, from)) return null;
	if (level(from.side) && level(to.side)) {
		const middle = (from.x + to.x) / 2;
		return [from, { x: middle, y: from.y }, { x: middle, y: to.y }, to];
	}
	if (!level(from.side) && !level(to.side)) {
		const middle = (from.y + to.y) / 2;
		return [from, { x: from.x, y: middle }, { x: to.x, y: middle }, to];
	}
	return [from, level(from.side) ? { x: to.x, y: from.y } : { x: from.x, y: to.y }, to];
}

const sorted = (values: number[]) => [...new Set(values.map((value) => Math.round(value * 2) / 2))].sort((a, b) => a - b);

/** The shortest way with few turns past the boxes, or null when there is no room for one. */
function around(ends: ArrowEnds, near: readonly Rect[], own: readonly Rect[]): Point[] | null {
	for (const { away, out } of ROOM) {
		const start = along(ends.from, out);
		const goal = along(ends.to, out);
		const boxes = [...near.map((rect) => grown(rect, away - 1)), ...own.map((rect) => grown(rect, Math.min(away, out) - 1))];
		if (crosses([ends.from, start], near.map((rect) => grown(rect, 1))) || crosses([goal, ends.to], near.map((rect) => grown(rect, 1)))) continue;
		const inside = ({ x, y }: Point) => boxes.some((box) => x > box.left && x < box.right && y > box.top && y < box.bottom);
		if (inside(start) || inside(goal)) continue;
		const lanes = [...near, ...own].map((rect) => grown(rect, away));
		const xs = sorted([start.x, goal.x, (start.x + goal.x) / 2, ...lanes.flatMap(({ left, right }) => [left, right])]);
		const ys = sorted([start.y, goal.y, (start.y + goal.y) / 2, ...lanes.flatMap(({ bottom, top }) => [top, bottom])]);
		const nearest = (values: readonly number[], value: number) => values.reduce((best, each, index) => Math.abs(each - value) < Math.abs(values[best]! - value) ? index : best, 0);
		const wide = xs.length;
		// For each place, whether the step to the right (1) or down (2) is through a box.
		const closed = new Uint8Array(wide * ys.length);
		for (const box of boxes) {
			for (let row = 0; row < ys.length; row += 1) {
				for (let column = 0; column < wide; column += 1) {
					const x = xs[column]!;
					const y = ys[row]!;
					if (y > box.top && y < box.bottom && x < box.right && (xs[column + 1] ?? x) > box.left) closed[row * wide + column]! |= 1;
					if (x > box.left && x < box.right && y < box.bottom && (ys[row + 1] ?? y) > box.top) closed[row * wide + column]! |= 2;
				}
			}
		}
		const last = nearest(ys, goal.y) * wide + nearest(xs, goal.x);
		const first = nearest(ys, start.y) * wide + nearest(xs, start.x);
		const goalAt = { x: xs[last % wide]!, y: ys[Math.floor(last / wide)]! };
		// A state is a place and the way it was come to: 0 along a row, 1 along a column.
		const cost = new Float64Array(closed.length * 2).fill(Number.POSITIVE_INFINITY);
		const came = new Int32Array(closed.length * 2).fill(-1);
		const done = new Uint8Array(closed.length * 2);
		const heap: { at: number; rank: number }[] = [];
		const push = (at: number, rank: number) => {
			let index = heap.push({ at, rank }) - 1;
			while (index > 0) {
				const up = (index - 1) >> 1;
				if (heap[up]!.rank <= heap[index]!.rank) break;
				[heap[up], heap[index]] = [heap[index]!, heap[up]!];
				index = up;
			}
		};
		const pop = () => {
			const top = heap[0]!;
			const end = heap.pop()!;
			if (heap.length) {
				heap[0] = end;
				for (let index = 0; ;) {
					const left = index * 2 + 1;
					const right = left + 1;
					let least = index;
					if (left < heap.length && heap[left]!.rank < heap[least]!.rank) least = left;
					if (right < heap.length && heap[right]!.rank < heap[least]!.rank) least = right;
					if (least === index) break;
					[heap[least], heap[index]] = [heap[index]!, heap[least]!];
					index = least;
				}
			}
			return top.at;
		};
		const begin = first * 2 + (level(ends.from.side) ? 0 : 1);
		const end = level(ends.to.side) ? 0 : 1;
		cost[begin] = 0;
		push(begin, 0);
		let found = -1;
		while (heap.length) {
			const state = pop();
			if (done[state]) continue;
			done[state] = 1;
			const place = state >> 1;
			const way = state & 1;
			if (place === last && way === end) {
				found = state;
				break;
			}
			const column = place % wide;
			const row = Math.floor(place / wide);
			const reach = (to: number, turned: number, length: number) => {
				const total = cost[state]! + length + (turned === way ? 0 : TURN);
				const next = to * 2 + turned;
				if (total >= cost[next]!) return;
				cost[next] = total;
				came[next] = state;
				push(next, total + Math.abs(xs[to % wide]! - goalAt.x) + Math.abs(ys[Math.floor(to / wide)]! - goalAt.y));
			};
			reach(place, 1 - way, 0);
			if (column + 1 < wide && !(closed[place]! & 1)) reach(place + 1, 0, xs[column + 1]! - xs[column]!);
			if (column > 0 && !(closed[place - 1]! & 1)) reach(place - 1, 0, xs[column]! - xs[column - 1]!);
			if (row + 1 < ys.length && !(closed[place]! & 2)) reach(place + wide, 1, ys[row + 1]! - ys[row]!);
			if (row > 0 && !(closed[place - wide]! & 2)) reach(place - wide, 1, ys[row]! - ys[row - 1]!);
		}
		if (found < 0) continue;
		const way: Point[] = [];
		for (let state = found; state >= 0; state = came[state]!) way.push({ x: xs[(state >> 1) % wide]!, y: ys[Math.floor((state >> 1) / wide)]! });
		way.reverse();
		// The lanes are rounded: the ends keep their own line.
		const own0 = level(ends.from.side) ? "y" : "x";
		const own1 = level(ends.to.side) ? "y" : "x";
		const path = tidy(way);
		const firstLine = path[0]![own0];
		for (const point of path) {
			if (Math.abs(point[own0] - firstLine) >= SAME) break;
			point[own0] = ends.from[own0];
		}
		const lastLine = path.at(-1)![own1];
		for (const point of path.toReversed()) {
			if (Math.abs(point[own1] - lastLine) >= SAME) break;
			point[own1] = ends.to[own1];
		}
		return tidy([ends.from, ...path, ends.to]);
	}
	return null;
}

export type Route = {
	points: Point[];
	/** It had no room to go round what it passes, so it is drawn over it. */
	over: boolean;
};

const routes = new Map<string, Point[] | null>();

/** The way an arrow takes. `free`: one end holds on to nothing, so it goes straight. `own`: what its ends hold on to. */
export function routeArrow(ends: ArrowEnds, free: boolean, others: readonly Rect[], own: readonly Rect[]): Route {
	if (free) return { points: [ends.from, ends.to], over: crosses([ends.from, ends.to], others.map((rect) => grown(rect, -1))) };
	const simple = plain(ends);
	const points = simple && tidy(simple);
	if (points && !crosses(points, others.map((rect) => grown(rect, 2)))) return { points, over: false };
	const left = Math.min(ends.from.x, ends.to.x) - REACH;
	const right = Math.max(ends.from.x, ends.to.x) + REACH;
	const top = Math.min(ends.from.y, ends.to.y) - REACH;
	const bottom = Math.max(ends.from.y, ends.to.y) + REACH;
	const near = others.filter(({ x, y, w, h }) => x < right && x + w > left && y < bottom && y + h > top);
	let way: Point[] | null = null;
	if (near.length <= MOST) {
		const key = JSON.stringify([ends, near, own]);
		const known = routes.get(key);
		if (known === undefined) {
			way = around(ends, near, own);
			// What lies farther out was not looked at.
			if (way && crosses(way, others.map((rect) => grown(rect, 1)))) way = null;
			if (routes.size > 600) routes.clear();
			routes.set(key, way);
		} else way = known;
	}
	if (way) return { points: way, over: false };
	const straight = points ?? tidy([ends.from, along(ends.from, 20), { x: along(ends.to, 20).x, y: along(ends.from, 20).y }, along(ends.to, 20), ends.to]);
	return { points: straight, over: crosses(straight, others.map((rect) => grown(rect, 1))) };
}

/** The way as a line with rounded corners. */
export function routePath(points: readonly Point[], radius = 10): string {
	let path = `M${points[0]!.x} ${points[0]!.y}`;
	for (let index = 1; index < points.length - 1; index += 1) {
		const [before, corner, after] = [points[index - 1]!, points[index]!, points[index + 1]!];
		const into = Math.hypot(corner.x - before.x, corner.y - before.y);
		const out = Math.hypot(after.x - corner.x, after.y - corner.y);
		const r = Math.min(radius, into / 2, out / 2);
		if (r < 0.5) {
			path += `L${corner.x} ${corner.y}`;
			continue;
		}
		const a = { x: corner.x + (before.x - corner.x) * r / into, y: corner.y + (before.y - corner.y) * r / into };
		const b = { x: corner.x + (after.x - corner.x) * r / out, y: corner.y + (after.y - corner.y) * r / out };
		path += `L${a.x} ${a.y}Q${corner.x} ${corner.y} ${b.x} ${b.y}`;
	}
	return `${path}L${points.at(-1)!.x} ${points.at(-1)!.y}`;
}

/** The point half way along. */
export function routeMiddle(points: readonly Point[]): Point {
	const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y));
	let left = lengths.reduce((sum, length) => sum + length, 0) / 2;
	for (const [index, length] of lengths.entries()) {
		if (left <= length && length > 0) {
			const [a, b] = [points[index]!, points[index + 1]!];
			return { x: a.x + (b.x - a.x) * left / length, y: a.y + (b.y - a.y) * left / length };
		}
		left -= length;
	}
	return points[0]!;
}

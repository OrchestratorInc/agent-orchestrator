import { attributesOf, encode } from "./artifact-source-edits";
import { escapeText, sourceTags } from "./artifact-text-edits";

export const BOARD_SHAPES = ["box", "ellipse", "diamond", "database"] as const;
export const BOARD_COLORS = ["gray", "blue", "green", "yellow", "red", "purple", "pink"] as const;
export const BOARD_SIDES = ["right-of", "left-of", "below", "above"] as const;
const KINDS = [...BOARD_SHAPES, "note", "text", "frame", "arrow", "pen", "image"] as const;

export type BoardShape = (typeof BOARD_SHAPES)[number];
export type BoardColor = (typeof BOARD_COLORS)[number];
export type BoardSide = (typeof BOARD_SIDES)[number];
export type BoardKind = (typeof KINDS)[number];
export type BoardFlow = "right" | "down";
export type Point = { x: number; y: number };
/** What an arrow's end holds on to: an item, or a place on the board. */
export type BoardEnd = string | Point;

/** A place is counted from the frame an item is in, or from the board. */
export type BoardItem = {
	id: string;
	kind: BoardKind;
	text: string;
	parent?: string;
	x?: number;
	y?: number;
	w?: number;
	h?: number;
	color?: BoardColor;
	near?: { side: BoardSide; of: string };
	flow?: BoardFlow;
	from?: BoardEnd;
	to?: BoardEnd;
	dashed?: boolean;
	heads?: "none" | "both";
	points?: Point[];
	src?: string;
};
export type Board = { items: BoardItem[]; flow: BoardFlow };

/** Attributes to set by name without `data-`; null removes one. */
export type BoardFields = Readonly<Partial<Record<"x" | "y" | "w" | "h" | "color" | "type" | "from" | "to" | "line" | "heads" | "title" | BoardSide, string | number | null>>>;
export type BoardEdit =
	/** `was`: what the fields held where the edit was made. One that holds something else by now is left alone. */
	| { kind: "set"; id: string; fields: BoardFields; was?: BoardFields }
	/** Where an item was drawn, written only while the file leaves the place open. */
	| { kind: "pin"; id: string; fields: BoardFields }
	| { kind: "text"; id: string; before: string; after: string }
	/** `markup`: the item as it stood in the file; `before`: the item it stood in front of. */
	| { kind: "add"; item: BoardItem; markup?: string; before?: string }
	/** `unused`: only while no arrow holds on to it. */
	| { kind: "remove"; id: string; text: string; unused?: boolean }
	| { kind: "reparent"; id: string; parent: string | null; x: number; y: number; was?: BoardFields & { parent: string | null } };
export type BoardChange = readonly BoardEdit[];

type Tag = { start: number; end: number; name: string; closing: boolean };
type Place = { item: BoardItem; tag: Tag; end: number; inner: number; named: boolean; holds: string[] };
type Container = { close: number; id: string | null; indent: string };
type Splice = { start: number; end: number; text: string };
type Parsed = { board: Board; places: Map<string, Place>; containers: Map<string | null, Container> };

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

const oneOf = <T extends string>(values: readonly T[], value: string | undefined) => values.find((each) => each === value);
const numberOf = (value: string | undefined) => {
	const number = value === undefined || !value.trim() ? Number.NaN : Number(value.trim().replace(/px$/, ""));
	return Number.isFinite(number) ? Math.round(number) : undefined;
};
const FARTHEST = 1_000_000;
const LARGEST = 20_000;
const placeOf = (value: string | undefined) => {
	const number = numberOf(value);
	return number === undefined ? undefined : Math.max(-FARTHEST, Math.min(FARTHEST, number));
};
const lengthOf = (value: string | undefined) => {
	const number = numberOf(value);
	return number === undefined || number <= 0 ? undefined : Math.min(LARGEST, number);
};

function pointOf(value: string): Point | null {
	const match = /^\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*$/.exec(value);
	if (!match) return null;
	const x = placeOf(match[1]);
	const y = placeOf(match[2]);
	return x === undefined || y === undefined ? null : { x, y };
}
const endOf = (value: string | undefined): BoardEnd | undefined => value?.trim() ? pointOf(value) ?? value.trim().replace(/^#/, "") : undefined;
export const writeEnd = (end: BoardEnd) => typeof end === "string" ? end : `${Math.round(end.x)},${Math.round(end.y)}`;

function readText(html: string): string {
	const marked = html.replace(/<br\s*\/?>/gi, "\uE000");
	const plain = /[<&]/.test(marked) ? new DOMParser().parseFromString(`<body>${marked}`, "text/html").body.textContent ?? "" : marked;
	return plain.replace(/[ \t\n\f\r]+/g, " ").replace(/ ?\uE000 ?/g, "\uE000").trim().replaceAll("\uE000", "\n");
}
const writeText = (text: string) => escapeText(text.replace(/\r\n?/g, "\n").replace(/[\0\uE000]/g, "").trim()).replace(/\n/g, "<br>");

function hash(text: string): string {
	let value = 5381;
	for (let i = 0; i < text.length; i += 1) value = (value * 33 ^ text.charCodeAt(i)) >>> 0;
	return value.toString(36).padStart(5, "0").slice(-5);
}

function lineIndent(source: string, at: number): string {
	return /(?:^|\n)([ \t]*)$/.exec(source.slice(Math.max(0, source.lastIndexOf("\n", at - 1)), at))?.[1] ?? "";
}

function parse(source: string): Parsed | null {
	const tags = [...sourceTags(source)];
	const at = tags.findIndex((tag) => !tag.closing && tag.name && attributesOf(source, tag).some(({ name }) => name === "data-board"));
	if (at < 0) return null;
	const root = tags[at]!;
	const places = new Map<string, Place>();
	const containers = new Map<string | null, Container>();
	const open: { id: string | null; name: string; place?: Place }[] = [{ id: null, name: root.name }];
	const fresh = (base: string) => {
		let id = base;
		for (let n = 2; places.has(id); n += 1) id = `${base}-${n}`;
		return id;
	};
	const closingOf = (from: number): number => {
		const { name } = tags[from]!;
		let depth = 0;
		for (let i = from + 1; i < tags.length; i += 1) {
			if (tags[i]!.name !== name) continue;
			if (!tags[i]!.closing) depth += 1;
			else if (depth === 0) return i;
			else depth -= 1;
		}
		return -1;
	};
	for (let i = at + 1; i < tags.length; i += 1) {
		const tag = tags[i]!;
		const container = open.at(-1)!;
		if (!tag.name) continue;
		if (tag.closing) {
			if (tag.name !== container.name) return null;
			containers.set(container.id, { close: tag.start, id: container.id, indent: lineIndent(source, tag.start) });
			if (container.place) Object.assign(container.place, { end: tag.end, inner: tag.start });
			open.pop();
			if (open.length) continue;
			const flow = attributesOf(source, root).find(({ name }) => name === "data-flow")?.value === "down" ? "down" : "right";
			return { board: { flow, items: Array.from(places.values(), ({ item }) => item) }, containers, places };
		}
		const own = new Map(attributesOf(source, tag).map(({ name, value }) => [name, value]));
		const data = (name: string) => own.get(`data-${name}`);
		const kind = oneOf(KINDS, data("type"));
		const empty = VOID.has(tag.name);
		if (!kind) {
			if (empty) continue;
			const close = closingOf(i);
			if (close < 0) return null;
			i = close;
			continue;
		}
		const close = empty || kind === "frame" ? i : closingOf(i);
		if (close < 0) return null;
		const text = kind === "frame" ? data("title")?.trim() ?? "" : kind === "image" ? own.get("alt") ?? "" : empty ? "" : readText(source.slice(tag.end, tags[close]!.start));
		const given = own.get("id")?.trim() ?? "";
		const id = given && !places.has(given) ? given : fresh(`${kind}-${hash(`${kind}\n${text}\n${data("from") ?? ""}\n${data("to") ?? ""}\n${data("points") ?? ""}`)}`);
		const side = BOARD_SIDES.find((each) => data(each)?.trim());
		const line = data("line");
		const heads = data("heads");
		const points = data("points")?.trim().split(/\s+/).flatMap((each) => pointOf(each) ?? []);
		const item: BoardItem = {
			id,
			kind,
			text,
			parent: container.id ?? undefined,
			x: placeOf(data("x")),
			y: placeOf(data("y")),
			w: lengthOf(data("w")),
			h: lengthOf(data("h")),
			color: oneOf(BOARD_COLORS, data("color")),
			near: side ? { side, of: data(side)!.trim().replace(/^#/, "") } : undefined,
			flow: oneOf(["right", "down"], data("flow")),
			from: endOf(data("from")),
			to: endOf(data("to")),
			dashed: line === "dashed" || undefined,
			heads: heads === "none" || heads === "both" ? heads : undefined,
			points: points?.length ? points : undefined,
			src: own.get("src"),
		};
		const place: Place = { item, tag, end: tags[close]!.end, inner: empty ? tag.end : tags[close]!.start, named: id === given, holds: [] };
		places.set(id, place);
		if (container.place) container.place.holds.push(id);
		if (kind === "frame" && !empty) open.push({ id, name: tag.name, place });
		else i = close;
	}
	return null;
}

/** The board a page holds, or null when it is not one: no `data-board`, or an item left open. */
export const readBoard = (source: string): Board | null => parse(source)?.board ?? null;

function splice(source: string, splices: Splice[]): string {
	let next = source;
	for (const each of splices.sort((a, b) => b.start - a.start || b.end - a.end)) next = next.slice(0, each.start) + each.text + next.slice(each.end);
	return next;
}

/** The start tag with each attribute set, or removed when null. Everything else keeps its characters. */
function setAttributes(source: string, tag: Tag, wanted: ReadonlyMap<string, string | null>): string {
	const attributes = attributesOf(source, tag);
	const own = source.slice(tag.start, tag.end);
	const splices: Splice[] = [];
	let added = "";
	for (const [name, value] of wanted) {
		const found = attributes.find((each) => each.name === name);
		if (!found) {
			if (value !== null) added += ` ${name}="${encode(value)}"`;
			continue;
		}
		let start = found.start - tag.start;
		if (value === null) while (/\s/.test(own[start - 1] ?? "")) start -= 1;
		splices.push({ start, end: found.end - tag.start, text: value === null ? "" : `${name}="${encode(value)}"` });
	}
	if (added) {
		const close = own.lastIndexOf(">");
		const end = own[close - 1] === "/" ? close - 1 : close;
		splices.push({ start: end, end, text: added });
	}
	return splice(own, splices);
}

function lineOf(source: string, start: number, end: number): { start: number; end: number } {
	const before = /\n[ \t]*$/.exec(source.slice(0, start));
	return before && /^[ \t]*(?=\n)/.test(source.slice(end)) ? { start: start - before[0].length, end } : { start, end };
}

function writeItem(item: BoardItem): string {
	const fields: [string, string | number | undefined][] = [
		["id", item.id],
		["data-type", item.kind],
		["data-title", item.kind === "frame" ? item.text : undefined],
		["data-from", item.from === undefined ? undefined : writeEnd(item.from)],
		["data-to", item.to === undefined ? undefined : writeEnd(item.to)],
		["data-x", item.x],
		["data-y", item.y],
		["data-w", item.w],
		["data-h", item.h],
		["data-flow", item.kind === "frame" ? item.flow : undefined],
		[item.near ? `data-${item.near.side}` : "", item.near?.of],
		["data-color", item.color],
		["data-line", item.dashed ? "dashed" : undefined],
		["data-heads", item.heads],
		["data-points", item.points?.map(writeEnd).join(" ")],
		["src", item.src],
		["alt", item.kind === "image" ? item.text : undefined],
	];
	const attributes = fields.flatMap(([name, value]) => value === undefined ? [] : [`${name}="${encode(String(value))}"`]).join(" ");
	if (item.kind === "image") return `<img ${attributes}>`;
	if (item.kind === "frame") return `<section ${attributes}>\n</section>`;
	return `<div ${attributes}>${writeText(item.text)}</div>`;
}

function insert(source: string, parsed: Parsed, parent: string | null, text: string, before?: string): string {
	const next = before === undefined ? undefined : parsed.places.get(before);
	if (next && (next.item.parent ?? null) === parent) {
		const at = next.tag.start;
		const own = lineIndent(source, at);
		return `${source.slice(0, at)}${text.split("\n").join(`\n${own}`)}\n${own}${source.slice(at)}`;
	}
	const container = parsed.containers.get(parent) ?? parsed.containers.get(null)!;
	const { close, indent } = container;
	const alone = /\n[ \t]*$/.test(source.slice(0, close));
	const at = alone ? close - indent.length : close;
	const lines = text.split("\n").map((line) => `${indent}  ${line}`).join("\n");
	return `${source.slice(0, at)}${alone ? "" : "\n"}${lines}\n${alone ? "" : indent}${source.slice(at)}`;
}

const attributeName = (field: string) => `data-${field}`;
const isOpen = (item: BoardItem) => item.x === undefined || item.y === undefined;
const asText = (value: string | number | null | undefined) => value === null || value === undefined ? null : String(value);

const FIELDS = ["type", "x", "y", "w", "h", "color", "from", "to", "line", "heads", ...BOARD_SIDES] as const;
type Field = (typeof FIELDS)[number];
function fieldsOf(item: BoardItem): Record<Field, string | null> {
	const near = (side: BoardSide) => item.near?.side === side ? item.near.of : null;
	return {
		type: item.kind,
		x: asText(item.x),
		y: asText(item.y),
		w: asText(item.w),
		h: asText(item.h),
		color: item.color ?? null,
		from: item.from === undefined ? null : writeEnd(item.from),
		to: item.to === undefined ? null : writeEnd(item.to),
		line: item.dashed ? "dashed" : null,
		heads: item.heads ?? null,
		"right-of": near("right-of"),
		"left-of": near("left-of"),
		below: near("below"),
		above: near("above"),
	};
}

/** The change with what it was made on, so that it never takes the place of what the agent has written since. */
export function guarded(board: Board, change: BoardChange): BoardChange {
	const byId = new Map(board.items.map((item) => [item.id, item]));
	return change.map((edit) => {
		if (edit.kind !== "set" && edit.kind !== "reparent") return edit;
		const item = byId.get(edit.id);
		if (!item) return edit;
		const own = fieldsOf(item);
		if (edit.kind === "reparent") return { ...edit, was: { parent: item.parent ?? null, x: own.x, y: own.y } };
		return { ...edit, was: Object.fromEntries(Object.keys(edit.fields).filter((field) => field in own).map((field) => [field, own[field as Field]])) };
	});
}

const TOGETHER: readonly (readonly string[])[] = [["x", "y"], ["w", "h"]];

/** The fields of an edit that may be written: those that still hold what it was made on, or already what it sets. */
function allowed(item: BoardItem, fields: BoardFields, was: BoardFields | undefined): BoardFields {
	if (!was) return fields;
	const own = fieldsOf(item) as Record<string, string | null>;
	const wanted = fields as Record<string, string | number | null>;
	const taken = new Set(Object.keys(wanted).filter((field) => field in was && own[field] !== asText((was as Record<string, string | number | null>)[field]) && own[field] !== asText(wanted[field])));
	for (const pair of TOGETHER) if (pair.some((field) => taken.has(field))) pair.forEach((field) => taken.add(field));
	return Object.fromEntries(Object.entries(wanted).filter(([field]) => !taken.has(field)));
}

/** `lost`: texts that had nowhere to go; `refused`: some edit was left out, as the agent changed its item meanwhile. */
export type AppliedChange = { source: string; lost: string[]; refused: boolean };

/** The source with the person's edits in it, each on its own item, or null when it is no board. Made twice, a change is there once. */
export function applyBoardChange(source: string, change: BoardChange): AppliedChange | null {
	const first = parse(source);
	if (!first) return null;
	const lost: string[] = [];
	let refused = false;
	const wanted = new Map<string, Map<string, string | null>>();
	const texts = new Map<string, string>();
	const want = (id: string, fields: BoardFields) => {
		const own = wanted.get(id) ?? new Map<string, string | null>();
		for (const [field, value] of Object.entries(fields)) own.set(attributeName(field), asText(value));
		wanted.set(id, own);
	};
	for (const edit of change) {
		if (edit.kind === "add" || edit.kind === "remove" || edit.kind === "reparent") continue;
		const item = first.places.get(edit.id)?.item;
		if (edit.kind === "text") {
			if (item && (item.text === edit.before || item.text === edit.after)) {
				if (item.text === edit.after) continue;
				if (item.kind === "frame") want(edit.id, { title: edit.after });
				else if (item.kind === "image") wanted.set(edit.id, (wanted.get(edit.id) ?? new Map<string, string | null>()).set("alt", edit.after));
				else texts.set(edit.id, edit.after);
			} else {
				refused = true;
				if (edit.after.trim()) lost.push(edit.after);
			}
		} else if (!item) {
			if (edit.kind === "set") refused = true;
		} else if (edit.kind === "set") {
			const fields = allowed(item, edit.fields, edit.was);
			if (Object.keys(fields).length < Object.keys(edit.fields).length) refused = true;
			if (Object.keys(fields).length) want(edit.id, fields);
		} else if (isOpen(item)) {
			want(edit.id, Object.fromEntries(Object.entries(edit.fields).filter(([field]) => item[field as "x" | "y"] === undefined)));
		}
	}
	const splices: Splice[] = [];
	for (const id of new Set([...wanted.keys(), ...texts.keys()])) {
		const place = first.places.get(id)!;
		const attributes = new Map(wanted.get(id));
		if (!place.named) attributes.set("id", id);
		// A place by hand ends the hint it replaces.
		if (attributes.get("data-x") && place.item.near) attributes.set(attributeName(place.item.near.side), null);
		splices.push({ start: place.tag.start, end: place.tag.end, text: setAttributes(source, place.tag, attributes) });
		const text = texts.get(id);
		if (text !== undefined) splices.push({ start: place.tag.end, end: place.inner, text: writeText(text) });
	}
	let next = splice(source, splices);
	const cut = ({ end, tag }: Place) => {
		const line = lineOf(next, tag.start, end);
		return next.slice(0, line.start) + next.slice(line.end);
	};
	const removing = new Set(change.flatMap((edit) => edit.kind === "remove" ? [edit.id] : []));
	const structural = change.filter((edit) => edit.kind === "add" || edit.kind === "remove" || edit.kind === "reparent");
	for (let at = 0; at < structural.length; at += 1) {
		const edit = structural[at]!;
		const parsed = parse(next);
		if (!parsed) return null;
		if (edit.kind === "add") {
			const { item } = edit;
			const there = parsed.places.get(item.id)?.item;
			if (there) {
				if (item.text.trim() && there.text !== item.text) lost.push(item.text);
				continue;
			}
			const written = [edit.markup ?? writeItem(item)];
			// Those that go to the same place are written in one go.
			for (let more = structural[at + 1]; more?.kind === "add" && more.item.parent === item.parent && more.before === edit.before && !parsed.places.has(more.item.id); more = structural[at + 1]) {
				written.push(more.markup ?? writeItem(more.item));
				at += 1;
			}
			next = insert(next, parsed, item.parent ?? null, written.join("\n"), edit.before);
			continue;
		}
		const place = parsed.places.get(edit.id);
		if (!place) {
			if (edit.kind === "reparent") refused = true;
			continue;
		}
		if (edit.kind === "remove") {
			const holding = parsed.board.items.filter(({ from, id, to }) => !removing.has(id) && (from === edit.id || to === edit.id));
			if (place.item.text !== edit.text || place.holds.length || (edit.unused && holding.length)) {
				refused = true;
				continue;
			}
			next = cut(place);
			for (const { id } of holding) {
				const arrow = parse(next)?.places.get(id);
				if (arrow) next = cut(arrow);
			}
			continue;
		}
		if (edit.parent !== null && (!parsed.containers.has(edit.parent) || edit.parent === edit.id)) {
			refused = true;
			continue;
		}
		const parent = place.item.parent ?? null;
		const own = fieldsOf(place.item);
		if (parent === edit.parent && own.x === String(edit.x) && own.y === String(edit.y)) continue;
		if (edit.was && (parent !== edit.was.parent || own.x !== asText(edit.was.x) || own.y !== asText(edit.was.y))) {
			refused = true;
			continue;
		}
		const attributes = new Map<string, string | null>([["id", edit.id], ["data-x", String(edit.x)], ["data-y", String(edit.y)]]);
		if (place.item.near) attributes.set(attributeName(place.item.near.side), null);
		const moved = setAttributes(next, place.tag, attributes) + next.slice(place.tag.end, place.end);
		const without = cut(place);
		const left = parse(without);
		if (left && (edit.parent === null || left.containers.has(edit.parent))) next = insert(without, left, edit.parent, moved);
		else refused = true;
	}
	return { source: next, lost, refused };
}

/** The edits that lead from one state of a board's file to another, each made only where the first still stands. */
export function boardDifference(at: string, to: string): BoardChange | null {
	const from = parse(at);
	const into = parse(to);
	if (!from || !into) return null;
	const sets: BoardEdit[] = [];
	const adds: BoardEdit[] = [];
	const moves: BoardEdit[] = [];
	const items = into.board.items;
	items.forEach((item, index) => {
		const before = from.places.get(item.id)?.item;
		const place = into.places.get(item.id)!;
		if (!before) {
			const follows = items.slice(index + 1).find((each) => each.parent === item.parent && from.places.has(each.id))?.id;
			const markup = place.named ? item.kind === "frame" ? `${to.slice(place.tag.start, place.tag.end)}\n</${place.tag.name}>` : to.slice(place.tag.start, place.end) : undefined;
			adds.push({ kind: "add", item, before: follows, markup });
			return;
		}
		const parent = item.parent ?? null;
		const moved = parent !== (before.parent ?? null) && item.x !== undefined && item.y !== undefined;
		const own = fieldsOf(item);
		const old = fieldsOf(before);
		const changed = FIELDS.filter((field) => own[field] !== old[field] && !(moved && (field === "x" || field === "y")));
		if (changed.length) sets.push({ kind: "set", id: item.id, fields: Object.fromEntries(changed.map((field) => [field, own[field]])), was: Object.fromEntries(changed.map((field) => [field, old[field]])) });
		if (item.text !== before.text) sets.push({ kind: "text", id: item.id, before: before.text, after: item.text });
		if (moved) moves.push({ kind: "reparent", id: item.id, parent, x: item.x!, y: item.y!, was: { parent: before.parent ?? null, x: old.x, y: old.y } });
	});
	const removes = from.board.items.filter(({ id }) => !into.places.has(id)).reverse().map(({ id, text }): BoardEdit => ({ kind: "remove", id, text, unused: true }));
	return [...sets, ...adds, ...moves, ...removes];
}

/** The items as a board of their own, for the clipboard. */
export function writeBoard(items: readonly BoardItem[]): string {
	return applyBoardChange("<main data-board>\n</main>", items.map((item) => ({ kind: "add", item })))!.source;
}

/** What a change holds of the person's own words, for the message when it cannot be kept. */
export const typedIn = (change: BoardChange) => change.flatMap((edit) => edit.kind === "text" ? [edit.after] : edit.kind === "add" && edit.item.text ? [edit.item.text] : []).join("\n");

/** An id no item has, here or in what the agent is writing meanwhile: `note-k3f9`. */
export function freshId(taken: ReadonlySet<string>, kind: BoardKind): string {
	for (;;) {
		const id = `${kind}-${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`;
		if (!taken.has(id)) return id;
	}
}

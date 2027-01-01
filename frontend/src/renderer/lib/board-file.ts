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
export type BoardFields = Readonly<Partial<Record<"x" | "y" | "w" | "h" | "color" | "type" | "from" | "to" | "line" | "heads" | "title", string | number | null>>>;
export type BoardEdit =
	| { kind: "set"; id: string; fields: BoardFields }
	/** Where an item was drawn, written only while the file leaves the place open. */
	| { kind: "pin"; id: string; fields: BoardFields }
	| { kind: "text"; id: string; before: string; after: string }
	| { kind: "add"; item: BoardItem }
	| { kind: "remove"; id: string; text: string }
	| { kind: "reparent"; id: string; parent: string | null; x: number; y: number };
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

function pointOf(value: string): Point | null {
	const match = /^\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*$/.exec(value);
	return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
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
			x: numberOf(data("x")),
			y: numberOf(data("y")),
			w: numberOf(data("w")),
			h: numberOf(data("h")),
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

function insert(source: string, parsed: Parsed, parent: string | null, text: string): string {
	const container = parsed.containers.get(parent) ?? parsed.containers.get(null)!;
	const { close, indent } = container;
	const alone = /\n[ \t]*$/.test(source.slice(0, close));
	const at = alone ? close - indent.length : close;
	const lines = text.split("\n").map((line) => `${indent}  ${line}`).join("\n");
	return `${source.slice(0, at)}${alone ? "" : "\n"}${lines}\n${alone ? "" : indent}${source.slice(at)}`;
}

const attributeName = (field: string) => `data-${field}`;
const isOpen = (item: BoardItem) => item.x === undefined || item.y === undefined;

/**
 * The source with the person's edits in it, each on its own item, and the texts
 * that had nowhere to go: their item is gone, or its words changed meanwhile.
 * Null when the source is no board.
 */
export function applyBoardChange(source: string, change: BoardChange): { source: string; lost: string[] } | null {
	const first = parse(source);
	if (!first) return null;
	const lost: string[] = [];
	const wanted = new Map<string, Map<string, string | null>>();
	const texts = new Map<string, string>();
	const want = (id: string, fields: BoardFields) => {
		const own = wanted.get(id) ?? new Map<string, string | null>();
		for (const [field, value] of Object.entries(fields)) own.set(attributeName(field), value === null || value === undefined ? null : String(value));
		wanted.set(id, own);
	};
	for (const edit of change) {
		if (edit.kind === "add" || edit.kind === "remove" || edit.kind === "reparent") continue;
		const item = first.places.get(edit.id)?.item;
		if (edit.kind === "text") {
			if (item && (item.text === edit.before || item.text === edit.after)) {
				if (item.kind === "frame") want(edit.id, { title: edit.after });
				else if (item.kind === "image") wanted.set(edit.id, (wanted.get(edit.id) ?? new Map<string, string | null>()).set("alt", edit.after));
				else texts.set(edit.id, edit.after);
			} else if (edit.after.trim()) lost.push(edit.after);
		} else if (item && (edit.kind === "set" || isOpen(item) || (item.kind === "frame" && item.h === undefined && edit.fields.h !== undefined))) {
			if (edit.kind === "set") want(edit.id, edit.fields);
			else want(edit.id, Object.fromEntries(Object.entries(edit.fields).filter(([field]) => item[field as "x" | "y" | "w" | "h"] === undefined)));
		}
	}
	const splices: Splice[] = [];
	for (const id of new Set([...wanted.keys(), ...texts.keys()])) {
		const place = first.places.get(id)!;
		const attributes = new Map(wanted.get(id));
		if (!place.named) attributes.set("id", id);
		// A place by hand ends the hint it replaces.
		if (attributes.has("data-x") && place.item.near) attributes.set(attributeName(place.item.near.side), null);
		splices.push({ start: place.tag.start, end: place.tag.end, text: setAttributes(source, place.tag, attributes) });
		const text = texts.get(id);
		if (text !== undefined) splices.push({ start: place.tag.end, end: place.inner, text: writeText(text) });
	}
	let next = splice(source, splices);
	for (const edit of change) {
		if (edit.kind !== "add" && edit.kind !== "remove" && edit.kind !== "reparent") continue;
		const parsed = parse(next);
		if (!parsed) return null;
		if (edit.kind === "add") {
			let { id } = edit.item;
			for (let n = 2; parsed.places.has(id); n += 1) id = `${edit.item.id}-${n}`;
			next = insert(next, parsed, edit.item.parent ?? null, writeItem({ ...edit.item, id }));
			continue;
		}
		const place = parsed.places.get(edit.id);
		if (!place) continue;
		if (edit.kind === "remove") {
			if (place.item.text !== edit.text || place.holds.length) continue;
			const line = lineOf(next, place.tag.start, place.end);
			next = next.slice(0, line.start) + next.slice(line.end);
			continue;
		}
		if (edit.parent !== null && (!parsed.containers.has(edit.parent) || edit.parent === edit.id)) continue;
		const attributes = new Map<string, string | null>([["id", edit.id], ["data-x", String(edit.x)], ["data-y", String(edit.y)]]);
		if (place.item.near) attributes.set(attributeName(place.item.near.side), null);
		const moved = setAttributes(next, place.tag, attributes) + next.slice(place.tag.end, place.end);
		const line = lineOf(next, place.tag.start, place.end);
		const without = next.slice(0, line.start) + next.slice(line.end);
		const left = parse(without);
		if (left) next = insert(without, left, edit.parent, moved);
	}
	return { source: next, lost };
}

/** What a change holds of the person's own words, for the message when it cannot be kept. */
export const typedIn = (change: BoardChange) => change.flatMap((edit) => edit.kind === "text" ? [edit.after] : edit.kind === "add" && edit.item.text ? [edit.item.text] : []).join("\n");

/** An id no item has, in words a person reading the file follows: `note-3`. */
export function freshId(board: Board, kind: BoardKind): string {
	const taken = new Set(board.items.map(({ id }) => id));
	let n = 1;
	while (taken.has(`${kind}-${n}`)) n += 1;
	return `${kind}-${n}`;
}

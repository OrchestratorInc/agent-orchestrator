// A simulator's frame as Xcode draws it, from the device hub's catalog: the
// art (rendered from Xcode's own DeviceKit files) and where the screen sits in
// it, in Xcode's points. A model with more than one display (iPhone Duo's cover
// and inner screens) has a frame for each.

export type ChromeRect = { x: number; y: number; width: number; height: number };

export const SLICE_PARTS = ["topLeft", "top", "topRight", "right", "bottomRight", "bottom", "bottomLeft", "left"] as const;
export type SlicePart = (typeof SLICE_PARTS)[number];

export type DeviceChrome = {
	identifier: string;
	frame: { width: number; height: number };
	/** Where the composite image goes. */
	body: ChromeRect;
	screen: ChromeRect;
	screenCornerRadii: { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number };
	/** The body as one image, or (iPads) as corners and edges to stretch between them. */
	art: { image: string } | { slices: Record<SlicePart, string>; corner: { width: number; height: number } };
	/** Which of the device's displays this frame is for. */
	screenId?: number;
	/** Side buttons, drawn behind the body unless onTop. */
	buttons: { image: string; onTop: boolean; frame: ChromeRect }[];
};

/** How far the stream's shape may be from a frame's screen and still wear it. */
const ASPECT_TOLERANCE = 0.03;

const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const size = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const name = (value: unknown): string | undefined => (typeof value === "string" && /^[A-Za-z0-9_ -]{1,64}$/.test(value) ? value : undefined);

function rect(value: unknown): ChromeRect | undefined {
	const r = record(value);
	const x = size(r?.x);
	const y = size(r?.y);
	const width = size(r?.width);
	const height = size(r?.height);
	return x === undefined || y === undefined || !width || !height ? undefined : { x, y, width, height };
}

function bodyArt(c: Record<string, unknown> | undefined): DeviceChrome["art"] | undefined {
	const image = name(c?.compositeImage);
	if (image) return { image };
	const slice = record(c?.slice);
	const corner = record(c?.corner);
	const width = size(corner?.width);
	const height = size(corner?.height);
	const slices: Partial<Record<SlicePart, string>> = {};
	for (const part of SLICE_PARTS) slices[part] = name(slice?.[part]);
	return width && height && SLICE_PARTS.every((part) => slices[part]) ? { slices: slices as Record<SlicePart, string>, corner: { width, height } } : undefined;
}

function chrome(value: unknown): DeviceChrome | undefined {
	const c = record(value);
	const frame = record(c?.frame);
	const width = size(frame?.width);
	const height = size(frame?.height);
	const identifier = name(c?.identifier);
	const body = rect(c?.body);
	const screen = rect(c?.screen);
	const art = bodyArt(c);
	if (!c || !width || !height || !identifier || !art || !body || !screen) return undefined;
	const radii = record(c.screenCornerRadii);
	const radius = (corner: string) => size(radii?.[corner]) ?? size(c.screenRadius) ?? 0;
	const buttons = (Array.isArray(c.buttons) ? c.buttons : []).flatMap((value) => {
		const b = record(value);
		const image = name(b?.image);
		const at = rect(b?.frame);
		return image && at ? [{ image, onTop: b?.onTop === true, frame: at }] : [];
	});
	return {
		identifier,
		frame: { width, height },
		body,
		screen,
		screenCornerRadii: { topLeft: radius("topLeft"), topRight: radius("topRight"), bottomRight: radius("bottomRight"), bottomLeft: radius("bottomLeft") },
		art,
		screenId: size(c.screenId),
		buttons,
	};
}

/** How far an edge runs under the corners beside it, so no seam shows between them at any scale. */
const SLICE_OVERLAP = 1;

/**
 * Where each image of a frame's body goes, in drawing order: the one image
 * over the whole body, or the edges stretched between the corners, then the
 * corners at their size over the edges' ends.
 */
export function bodyParts(chrome: DeviceChrome): { at: ChromeRect; image: string }[] {
	const { art, body } = chrome;
	if ("image" in art) return [{ at: body, image: art.image }];
	const { width: cw, height: ch } = art.corner;
	const o = SLICE_OVERLAP;
	const midW = Math.max(0, body.width - 2 * cw) + 2 * o;
	const midH = Math.max(0, body.height - 2 * ch) + 2 * o;
	const left = body.x;
	const right = body.x + body.width - cw;
	const top = body.y;
	const bottom = body.y + body.height - ch;
	const at: Record<SlicePart, ChromeRect> = {
		top: { x: left + cw - o, y: top, width: midW, height: ch },
		right: { x: right, y: top + ch - o, width: cw, height: midH },
		bottom: { x: left + cw - o, y: bottom, width: midW, height: ch },
		left: { x: left, y: top + ch - o, width: cw, height: midH },
		topLeft: { x: left, y: top, width: cw, height: ch },
		topRight: { x: right, y: top, width: cw, height: ch },
		bottomRight: { x: right, y: bottom, width: cw, height: ch },
		bottomLeft: { x: left, y: bottom, width: cw, height: ch },
	};
	return (Object.keys(at) as SlicePart[]).map((part) => ({ at: at[part], image: art.slices[part] }));
}

/**
 * The frames a simulator can wear, from the hub's catalog: its own first, then
 * one per other display. Undefined when the catalog does not list it with a
 * frame (no Xcode art for the model, or not a simulator).
 */
export function chromeFromCatalog(catalog: unknown, deviceId: string): DeviceChrome[] | undefined {
	const devices = record(catalog)?.devices;
	const entry = (Array.isArray(devices) ? devices : []).map(record).find((d) => d?.device === deviceId);
	const own = chrome(entry?.chrome);
	if (!own) return undefined;
	const variants = Object.values(record(record(entry?.chrome)?.displayVariants) ?? {}).flatMap((value) => {
		const variant = chrome({ buttons: record(entry?.chrome)?.buttons, ...record(value) });
		return variant ? [variant] : [];
	});
	const others = variants.filter((v) => v.identifier !== own.identifier || v.screen.width !== own.screen.width || v.screen.height !== own.screen.height);
	return [own, ...others];
}

/**
 * The frame for the screen the stream shows: the lit display the hub names, or
 * else the one of the stream's shape (a Duo opened shows its inner display).
 * The hub's word wins: Duo's two screens differ in shape by only 2%.
 * None when no frame fits the shape (frames that arrive turned): the drawn
 * frame takes over.
 */
export function chromeForScreen(chromes: DeviceChrome[], screenAspect?: number, screenId?: number): DeviceChrome | undefined {
	const lit = screenId === undefined ? undefined : chromes.find((c) => c.screenId === screenId);
	if (lit) return lit;
	if (screenAspect === undefined) return chromes[0];
	let best: DeviceChrome | undefined;
	let bestOff = Infinity;
	for (const c of chromes) {
		const off = Math.abs(Math.log(c.screen.width / c.screen.height / screenAspect));
		if (off < bestOff) {
			best = c;
			bestOff = off;
		}
	}
	return best && fits(best, screenAspect) ? best : undefined;
}

function fits(chrome: DeviceChrome, screenAspect: number) {
	return Math.abs(Math.log(chrome.screen.width / chrome.screen.height / screenAspect)) <= Math.log(1 + ASPECT_TOLERANCE);
}

/** The hub routes, through the daemon, for a session's simulator frame. */
export function deviceChromeRoutes(hubUrl: string) {
	const p = "platform=ios";
	return {
		catalog: `${hubUrl}/vendor/serve-sim/grid/api/catalog?${p}`,
		image: (chromeId: string, image: string) => `${hubUrl}/vendor/serve-sim/grid/api/devicekit-chrome?chrome=${encodeURIComponent(chromeId)}&image=${encodeURIComponent(image)}&${p}`,
	};
}

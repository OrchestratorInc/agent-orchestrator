// A simulator's frame as Xcode draws it, from the device hub's catalog: the
// art (rendered from Xcode's own DeviceKit files) and where the screen sits in
// it, in Xcode's points. A model with more than one display (iPhone Duo's cover
// and inner screens) has a frame for each.

export type ChromeRect = { x: number; y: number; width: number; height: number };

export type DeviceChrome = {
	identifier: string;
	frame: { width: number; height: number };
	/** Where the composite image goes. */
	body: ChromeRect;
	screen: ChromeRect;
	screenCornerRadii: { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number };
	compositeImage: string;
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

function chrome(value: unknown): DeviceChrome | undefined {
	const c = record(value);
	const frame = record(c?.frame);
	const width = size(frame?.width);
	const height = size(frame?.height);
	const identifier = name(c?.identifier);
	const compositeImage = name(c?.compositeImage);
	const body = rect(c?.body);
	const screen = rect(c?.screen);
	if (!c || !width || !height || !identifier || !compositeImage || !body || !screen) return undefined;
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
		compositeImage,
		buttons,
	};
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
 * The frame for the screen the stream shows, by its shape: a Duo opened shows
 * its inner display. None when no frame fits (a rotated stream): the drawn
 * frame takes over.
 */
export function chromeForScreen(chromes: DeviceChrome[], screenAspect?: number): DeviceChrome | undefined {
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
	return bestOff <= Math.log(1 + ASPECT_TOLERANCE) ? best : undefined;
}

/** The hub routes, through the daemon, for a session's simulator frame. */
export function deviceChromeRoutes(hubUrl: string) {
	const p = "platform=ios";
	return {
		catalog: `${hubUrl}/vendor/serve-sim/grid/api/catalog?${p}`,
		image: (chromeId: string, image: string) => `${hubUrl}/vendor/serve-sim/grid/api/devicekit-chrome?chrome=${encodeURIComponent(chromeId)}&image=${encodeURIComponent(image)}&${p}`,
	};
}

export const RECENT_PLACES_READ_CHANNEL = "recentPlaces:read";
export const RECENT_PLACES_SAVE_CHANNEL = "recentPlaces:save";

const MAX_PLACES = 30;
const KEPT_BEHIND = 25;
const PANEL_VIEWS = ["summary", "reviews", "files", "artifacts"] as const;

export type RecentPlace = { at: number; href: string };
export type RecentPlacesPanel = (typeof PANEL_VIEWS)[number];
/** `at` is the router's history index; `panel` is the open side panel tab of the current session. */
export type RecentPlaces = { at: number; places: RecentPlace[]; panel?: RecentPlacesPanel };

const ID = "[^/?#\\s]{1,200}";
const PLACE_PATH = new RegExp(
	`^/(?:|new|artifacts|automations|pull-requests|sessions|threads|usage|sessions/${ID}|orchestrators/${ID}|projects/${ID}(?:/sessions/${ID})?|host/${ID}/(?:session/${ID}|project/${ID}(?:/session/${ID})?))$`,
);
const PLACE_PARAM = /^(?:project|host|panel|cloud|view|scope|report)=[\w.~:@%+"-]{1,200}$/;

function placeHref(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const [path = "", search = ""] = value.split("#")[0]!.split("?");
	if (!PLACE_PATH.test(path)) return null;
	const params = search.split("&").filter((param) => PLACE_PARAM.test(param));
	return params.length ? `${path}?${params.join("&")}` : path;
}

export function recentPlacesPanel(value: unknown): RecentPlacesPanel | undefined {
	return PANEL_VIEWS.find((view) => view === value);
}

/** Keeps ids of known pages only, near the current one; null when nothing can be reopened. */
export function parseRecentPlaces(value: unknown): RecentPlaces | null {
	if (!value || typeof value !== "object") return null;
	const { at, places: saved, panel: savedPanel } = value as Record<string, unknown>;
	if (!Number.isSafeInteger(at) || !Array.isArray(saved)) return null;
	const places: RecentPlace[] = [];
	for (const entry of saved as ({ at?: unknown; href?: unknown } | null)[]) {
		const href = placeHref(entry?.href);
		const index = entry?.at;
		if (href === null || typeof index !== "number" || !Number.isSafeInteger(index) || index <= (places.at(-1)?.at ?? -1)) continue;
		places.push({ at: index, href });
	}
	if (!places.length) return null;
	const current = Math.max(0, places.findLastIndex((place) => place.at <= (at as number)));
	const start = Math.max(0, Math.min(current - KEPT_BEHIND, places.length - MAX_PLACES));
	const panel = places[current]!.at === at ? recentPlacesPanel(savedPanel) : undefined;
	return { at: places[current]!.at, places: places.slice(start, start + MAX_PLACES), ...(panel ? { panel } : {}) };
}

import type { RouterHistory } from "@tanstack/react-router";
import { recentPlacesPanel, type RecentPlace, type RecentPlaces, type RecentPlacesPanel } from "../../shared/recent-places";
import { useUiStore } from "../stores/ui-store";
import { aoBridge } from "./bridge";
import { sessionUiKey } from "./hosts";

const RESTORE_TRAVEL_MS = 1_000;
const MAX_TRACKED = 50;

let places: RecentPlace[] = [];
let current = 0;
let restored = new Set<number>();
let heading: -1 | 1 = -1;
let cameFrom: number | undefined;
let leaving: string | undefined;
let skipped = new Set<number>();
let lastSaved = "";
let tracked: RouterHistory | undefined;
const placeListeners = new Set<() => void>();

function sessionKeyOf(href: string): string | undefined {
	const path = href.split("?")[0] ?? "";
	const session = /\/sessions?\/([^/]+)$/.exec(path)?.[1];
	if (!session) return undefined;
	const host = /^\/host\/([^/]+)\//.exec(path)?.[1];
	try {
		return sessionUiKey(decodeURIComponent(session), host && decodeURIComponent(host));
	} catch {
		return undefined;
	}
}

function hostOf(href: string): string | undefined {
	return /^\/host\/([^/?]+)|[?&]host=([^&]+)/.exec(href)?.slice(1).find(Boolean);
}

/** The page an address shows, without the parameters that only change how it looks. */
function pageOf(href: string): string {
	const [path = "", search] = href.split("?");
	const project = new URLSearchParams(search).get("project") ?? "";
	return [path, project, hostOf(href) ?? ""].join("?");
}

/** What a page looks up: a local session is the same one under any project, anything else is its whole address. */
function subjectOf(href: string): string {
	const session = hostOf(href) ? undefined : sessionKeyOf(href);
	return session ?? `${pageOf(href)}?${new URLSearchParams(href.split("?")[1]).get("cloud") ?? ""}`;
}

function isAbout(href: string, id: string): boolean {
	return href.split(/[/?&=]/).includes(encodeURIComponent(id));
}

function hrefAt(at: number): string | undefined {
	return places.find((place) => place.at === at)?.href;
}

function openPanel(): RecentPlacesPanel | undefined {
	const key = sessionKeyOf(hrefAt(current) ?? "");
	const inspector = key ? useUiStore.getState().inspectorSessions[key] : undefined;
	return inspector?.isOpen ? recentPlacesPanel(inspector.view) : undefined;
}

function save(): void {
	const panel = openPanel();
	const value = { at: current, places, ...(panel ? { panel } : {}) };
	const key = JSON.stringify(value);
	if (key === lastSaved) return;
	lastSaved = key;
	aoBridge.recentPlaces?.save(value);
}

function visit(at: number, href: string): void {
	const before = hrefAt(at);
	if (before === undefined || pageOf(before) !== pageOf(href)) restored.delete(at);
	places = [...places.filter((place) => place.at !== at), { at, href }].sort((a, b) => a.at - b.at);
}

function restorePanel({ panel }: RecentPlaces, href: string): void {
	const key = sessionKeyOf(href);
	if (!panel || !key) return;
	useUiStore.setState((state) => ({
		inspectorSessions: { ...state.inspectorSessions, [key]: { isOpen: true, view: panel, openTabs: [panel], restored: true } },
	}));
}

/** Rebuilds the last run's Back/Forward list before the router reads the URL, so the first page painted is the saved one. */
export async function restoreRecentPlaces(): Promise<void> {
	if (useUiStore.getState().firstRunLaunch) return;
	const saved = aoBridge.recentPlaces?.read();
	if (!saved) return;
	const native = window.history.state as { __TSR_key?: string; __TSR_index?: number } | null;
	if (native?.__TSR_key) {
		places = saved.places;
		restored = new Set(places.map((place) => place.at));
		if (native.__TSR_index === saved.at) restorePanel(saved, hrefAt(saved.at) ?? "");
		return;
	}
	if (window.location.hash.length > 2) return;
	const open = Math.max(0, saved.places.findIndex((place) => place.at === saved.at));
	places = saved.places.map(({ href }, at) => ({ at, href }));
	restored = new Set(places.keys());
	const base = `${window.location.pathname}${window.location.search}`;
	for (const { at, href } of places) {
		const key = crypto.randomUUID();
		const state = { __TSR_index: at, __TSR_key: key, key };
		if (at === 0) window.history.replaceState(state, "", `${base}#${href}`);
		else window.history.pushState(state, "", `${base}#${href}`);
	}
	restorePanel(saved, places[open]!.href);
	const ahead = places.length - 1 - open;
	if (!ahead) return;
	await new Promise<void>((resolve) => {
		const done = () => {
			window.clearTimeout(timer);
			window.removeEventListener("popstate", done);
			resolve();
		};
		const timer = window.setTimeout(done, RESTORE_TRAVEL_MS);
		window.addEventListener("popstate", done);
		window.history.go(-ahead);
	});
}

export function trackRecentPlaces(history: RouterHistory): () => void {
	tracked = history;
	const { state, href } = history.location;
	current = state.__TSR_index;
	visit(current, href);
	save();
	const stopHistory = history.subscribe(({ location, action }) => {
		const next = location.state.__TSR_index;
		const left = leaving;
		leaving = undefined;
		if (!left) skipped.clear();
		if (action.type === "PUSH" || action.type === "REPLACE") {
			if (action.type === "PUSH") {
				places = places.filter((place) => place.at < next).slice(1 - MAX_TRACKED);
				restored.delete(next);
			}
		} else if (!left && next !== current) {
			heading = next < current ? -1 : 1;
			cameFrom = current;
		}
		const from = hrefAt(current) ?? "";
		visit(next, location.href);
		current = next;
		save();
		// The next place can be the same missing page under another address, which mounts nothing new to notice it.
		if (left && onRestoredPlace(left) && subjectOf(from) === subjectOf(location.href)) queueMicrotask(() => leaveMissingPlace(left));
		for (const listener of placeListeners) listener();
	});
	const stopPanel = useUiStore.subscribe((now, before) => {
		if (now.inspectorSessions !== before.inspectorSessions) save();
	});
	return () => {
		stopHistory();
		stopPanel();
		tracked = undefined;
		places = [];
		restored = new Set();
		heading = -1;
		cameFrom = undefined;
		leaving = undefined;
		skipped = new Set();
		lastSaved = "";
	};
}

export function lastPlaceIndex(): number {
	return places.at(-1)?.at ?? 0;
}

/** Whether the open page came from the last run and is the one for this session, project or host id. */
export function onRestoredPlace(id: string): boolean {
	return restored.has(current) && isAbout(hrefAt(current) ?? "", id);
}

export function subscribeToPlace(listener: () => void): () => void {
	placeListeners.add(listener);
	return () => placeListeners.delete(listener);
}

/** Whether the open page is this id's and came from the last run, is this id's and was opened in this one, or is another page. */
export function placeOf(id: string): "restored" | "opened" | "elsewhere" {
	if (!isAbout(hrefAt(current) ?? "", id)) return "elsewhere";
	return restored.has(current) ? "restored" : "opened";
}

/** Whether the app, not the person, chose the open page by stepping off a missing one. */
export function steppedOffMissingPlace(): boolean {
	return skipped.size > 0;
}

/**
 * Steps off a restored page that cannot be shown: on in the same direction, else back to where the person was,
 * else to the nearest page the other way, else Home. A page already stepped off on this trip is not tried again.
 * It stays in the list, since it may only be out of reach for now.
 */
export function leaveMissingPlace(id: string): boolean {
	if (!tracked || !onRestoredPlace(id)) return false;
	if (leaving) return true;
	skipped.add(current);
	const untried = places.filter((place) => !skipped.has(place.at));
	const behind = untried.findLast((place) => place.at < current)?.at;
	const ahead = untried.find((place) => place.at > current)?.at;
	const target = (heading < 0 ? behind : ahead) ?? untried.find((place) => place.at === cameFrom)?.at ?? behind ?? ahead;
	leaving = id;
	if (target === undefined) {
		tracked.push("/");
		return true;
	}
	heading = target < current ? -1 : 1;
	tracked.go(target - current);
	return true;
}

import type { RouterHistory } from "@tanstack/react-router";
import { recentPlacesPanel, type RecentPlace, type RecentPlacesPanel } from "../../shared/recent-places";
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
let leaving = false;
let lastSaved = "";
let tracked: RouterHistory | undefined;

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
	const samePage = hrefAt(at)?.split("?")[0] === href.split("?")[0];
	if (!samePage) restored.delete(at);
	places = [...places.filter((place) => place.at !== at), { at, href }].sort((a, b) => a.at - b.at);
}

/** Rebuilds the last run's Back/Forward list before the router reads the URL, so the first page painted is the saved one. */
export async function restoreRecentPlaces(): Promise<void> {
	if (useUiStore.getState().firstRunLaunch) return;
	const saved = aoBridge.recentPlaces?.read();
	if (!saved) return;
	const reloaded = Boolean((window.history.state as { __TSR_key?: string } | null)?.__TSR_key);
	if (reloaded) {
		places = saved.places;
		restored = new Set(places.map((place) => place.at));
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
	const sessionKey = sessionKeyOf(places[open]!.href);
	if (saved.panel && sessionKey) {
		const view = saved.panel;
		useUiStore.setState((state) => ({
			inspectorSessions: { ...state.inspectorSessions, [sessionKey]: { isOpen: true, view, openTabs: [view] } },
		}));
	}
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
		if (action.type === "PUSH" || action.type === "REPLACE") {
			if (action.type === "PUSH") {
				places = places.filter((place) => place.at < next).slice(1 - MAX_TRACKED);
				restored.delete(next);
			}
			leaving = false;
			visit(next, location.href);
		} else if (leaving) {
			leaving = false;
		} else if (next !== current) {
			heading = next < current ? -1 : 1;
			cameFrom = current;
		}
		current = next;
		save();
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
		leaving = false;
		lastSaved = "";
	};
}

export function lastPlaceIndex(): number {
	return places.at(-1)?.at ?? 0;
}

/** Whether the open page came from the last run and is the one for this session, project or host id. */
export function onRestoredPlace(id: string): boolean {
	return restored.has(current) && (hrefAt(current) ?? "").split(/[/?&=]/).includes(encodeURIComponent(id));
}

/** Steps off a restored page that no longer exists: on in the same direction, else back to where the person was, else Home. */
export function leaveMissingPlace(id: string): boolean {
	if (!tracked || !onRestoredPlace(id)) return false;
	if (leaving) return true;
	let target = heading < 0
		? places.findLast((place) => place.at < current)?.at
		: places.find((place) => place.at > current)?.at;
	if (target === undefined && cameFrom !== undefined && cameFrom !== current) {
		target = cameFrom;
		cameFrom = undefined;
		heading = heading < 0 ? 1 : -1;
	}
	if (target === undefined) {
		tracked.replace("/");
		return true;
	}
	leaving = true;
	tracked.go(target - current);
	return true;
}

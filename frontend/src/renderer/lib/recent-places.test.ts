import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHashHistory, type RouterHistory } from "@tanstack/react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readRecentPlaces, writeRecentPlaces } from "../../main/recent-places";
import { useUiStore } from "../stores/ui-store";
import { aoBridge } from "./bridge";
import { lastPlaceIndex, leaveMissingPlace, onRestoredPlace, restoreRecentPlaces, stayOnPlace, steppedOffMissingPlace, trackRecentPlaces } from "./recent-places";

const ONE = "/projects/shop/sessions/one";
const TWO = "/projects/shop/sessions/two";
const REMOTE = "/host/h1/project/docs/session/three";

let dir: string;
let history: RouterHistory;
let stop: (() => void) | undefined;

async function relaunch() {
	await Promise.resolve();
	stop?.();
	history?.destroy();
	window.history.pushState(null, "", "/");
	await restoreRecentPlaces();
	history = createHashHistory();
	stop = trackRecentPlaces(history);
}

async function visit(...hrefs: string[]) {
	for (const href of hrefs) {
		history.push(href);
		await Promise.resolve();
	}
}

async function travel(step: () => void) {
	const landed = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
	step();
	await landed;
	return history.location.href;
}

beforeEach(async () => {
	dir = mkdtempSync(path.join(tmpdir(), "ao-places-"));
	vi.spyOn(aoBridge.recentPlaces, "read").mockImplementation(() => readRecentPlaces(dir));
	vi.spyOn(aoBridge.recentPlaces, "save").mockImplementation((places) => writeRecentPlaces(dir, places));
	await relaunch();
});

afterEach(async () => {
	await Promise.resolve();
	stop?.();
	stop = undefined;
	history.destroy();
	useUiStore.setState({ firstRunLaunch: false });
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

it("reopens the open page with the same places behind and ahead of it", async () => {
	await visit(ONE, REMOTE, "/usage?view=spend", TWO);
	await travel(() => history.back());
	await travel(() => history.back());

	await relaunch();

	expect(history.location.href).toBe(REMOTE);
	expect(lastPlaceIndex()).toBe(4);
	expect(await travel(() => history.forward())).toBe("/usage?view=spend");
	expect(await travel(() => history.forward())).toBe(TWO);
	expect(await travel(() => history.go(-3))).toBe(ONE);
	expect(await travel(() => history.back())).toBe("/");
	expect(history.canGoBack()).toBe(false);
});

it("saves a short list of ids, never other text, and ignores a damaged file", async () => {
	await visit(...Array.from({ length: 60 }, (_, i) => `/sessions/s${i}`), "/new?project=shop&report=true&prompt=secret", "/unknown/secret");
	const file = path.join(dir, "recent-places.json");
	expect(readFileSync(file, "utf8")).not.toContain("secret");
	expect(readRecentPlaces(dir)?.places).toHaveLength(30);

	await relaunch();
	expect(history.location.href).toBe("/new?project=shop&report=true");
	expect(onRestoredPlace("shop")).toBe(true);
	history.replace("/new?project=other");
	expect(onRestoredPlace("other")).toBe(false);

	writeFileSync(file, '{"at":0,"places":[{"at":0,"href":"//evil"}');
	await relaunch();
	expect(history.location.href).toBe("/");
});

it("skips restored pages that are gone, and goes Home when none is left", async () => {
	await visit(ONE, "/projects/gone", TWO, "/sessions/gone");
	await relaunch();

	expect(await travel(() => leaveMissingPlace("gone"))).toBe(TWO);
	expect(leaveMissingPlace("gone")).toBe(false);
	expect(steppedOffMissingPlace()).toBe(true);
	await travel(() => history.forward());
	expect(steppedOffMissingPlace()).toBe(false);
	expect(await travel(() => leaveMissingPlace("gone"))).toBe(TWO);
	await travel(() => history.back());
	expect(await travel(() => leaveMissingPlace("gone"))).toBe(ONE);

	await travel(() => history.back());
	await visit("/sessions/gone");
	expect(leaveMissingPlace("gone")).toBe(false);

	writeRecentPlaces(dir, { at: 0, places: [{ at: 0, href: "/sessions/gone" }] });
	await relaunch();
	expect(leaveMissingPlace("gone")).toBe(true);
	expect(history.location.href).toBe("/");
	expect(steppedOffMissingPlace()).toBe(true);
	await visit(ONE);
	expect(steppedOffMissingPlace()).toBe(false);
});

it("reopens a page reached by going back past the kept list", async () => {
	await visit(...Array.from({ length: 60 }, (_, i) => `/sessions/s${i}`));
	await travel(() => history.go(-55));
	await relaunch();
	expect(history.location.href).toBe("/sessions/s4");
});

it("skips the same missing page under several addresses, and keeps an unreachable one", async () => {
	await visit(ONE, "/projects/shop/sessions/gone", "/sessions/gone");
	await relaunch();
	await travel(() => leaveMissingPlace("gone"));
	await vi.waitFor(() => expect(history.location.href).toBe(ONE));

	const elsewhere = "/host/h1/project/other/session/three";
	await visit(REMOTE, elsewhere);
	await relaunch();
	expect(await travel(() => leaveMissingPlace("three"))).toBe(REMOTE);
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(history.location.href).toBe(REMOTE);

	writeRecentPlaces(dir, { at: 0, places: [{ at: 0, href: REMOTE }] });
	await relaunch();
	expect(leaveMissingPlace("three")).toBe(true);
	expect(history.location.href).toBe("/");
	expect(readRecentPlaces(dir)?.places.map((place) => place.href)).toEqual([REMOTE, "/"]);
});

it("goes to the nearest page ahead before Home, keeping the list", async () => {
	writeRecentPlaces(dir, { at: 1, places: [REMOTE, "/sessions/gone", "/projects/gone", TWO].map((href, at) => ({ at, href })) });
	await relaunch();
	expect(await travel(() => leaveMissingPlace("gone"))).toBe(REMOTE);
	expect(await travel(() => leaveMissingPlace("three"))).toBe("/projects/gone");
	expect(await travel(() => leaveMissingPlace("gone"))).toBe(TWO);
	expect(readRecentPlaces(dir)?.places).toHaveLength(4);
});

it("keeps every unreachable page when it falls back to Home", async () => {
	const places = [REMOTE, "/host/h1/project/docs/session/four", "/host/h1/project/docs/session/five"];
	writeRecentPlaces(dir, { at: 2, places: places.map((href, at) => ({ at, href })) });
	await relaunch();
	const leaveUntilHome = () => {
		leaveMissingPlace("h1");
		return history.location.href;
	};
	await vi.waitFor(() => expect(leaveUntilHome()).toBe("/"));
	expect(readRecentPlaces(dir)).toEqual({ at: 3, places: [...places, "/"].map((href, at) => ({ at, href })) });
});

it.each([
	{ step: "to another page", places: [ONE, REMOTE] },
	{ step: "to Home", places: [REMOTE] },
])("asks once per attempt when the person cancels a step $step", async ({ places }) => {
	writeRecentPlaces(dir, { at: places.length - 1, places: places.map((href, at) => ({ at, href })) });
	await relaunch();
	const ask = vi.fn(async () => {
		stayOnPlace();
		return true;
	});
	const unblock = history.block({ blockerFn: ask, enableBeforeUnload: false });
	for (const asked of [1, 2]) {
		expect(leaveMissingPlace("h1")).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(ask).toHaveBeenCalledTimes(asked);
		expect(history.location.href).toBe(REMOTE);
		expect(steppedOffMissingPlace()).toBe(false);
	}
	unblock();
});

it("leaves a first run on its own start page", async () => {
	await visit(ONE);
	useUiStore.setState({ firstRunLaunch: true });
	await relaunch();
	expect(history.location.href).toBe("/");
});

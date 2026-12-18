import type { WindowRect } from "./attachPanelStore";

/** Where a photo lands: its tile in a composer's tray, and the tile's corner. */
export type PhotoLandingSpot = WindowRect & { corner: number };

type Landing = {
	/** The tray tile the photo becomes, once a tray has claimed it. */
	key: string | null;
	/** Settles the camera panel's wait; null once it has. */
	arrive: ((spot: PhotoLandingSpot | null) => void) | null;
	/** Tiles whose picture is on screen, so the panel leaves no empty tile behind. */
	shown: Set<string>;
	onShown: (() => void) | null;
};

let landing: Landing | null = null;
const listeners = new Set<() => void>();

function emit() {
	for (const listener of listeners) listener();
}

/**
 * The camera panel flies the photo it took into the composer tile it becomes.
 * Just before it hands the photo over it starts a landing and waits here for
 * the tile: the first tray to show a new photo meanwhile claims it, hides the
 * tile, and reports where it is. The wait ends with null when no tile turns up
 * in time (the composer turned the photo down) or the tile can't be placed.
 * The tile stays hidden until endPhotoLanding, as the photo reaches it.
 */
export function expectPhotoLanding(timeoutMs: number): Promise<PhotoLandingSpot | null> {
	endPhotoLanding();
	return new Promise((resolve) => {
		const entry: Landing = { key: null, arrive: null, shown: new Set(), onShown: null };
		const timer = setTimeout(() => {
			if (!entry.arrive) return;
			entry.arrive = null;
			if (landing === entry) {
				landing = null;
				emit();
			}
			resolve(null);
		}, timeoutMs);
		entry.arrive = (spot) => {
			clearTimeout(timer);
			entry.arrive = null;
			resolve(spot);
		};
		landing = entry;
		emit();
	});
}

/** Whether a photo is on its way and no tile has claimed it yet. */
export function isExpectingPhoto(): boolean {
	return landing !== null && landing.key === null && landing.arrive !== null;
}

/** A tray claims the landing for a tile it has just added; false when it is not wanted. */
export function claimPhotoLanding(key: string): boolean {
	if (!isExpectingPhoto()) return false;
	landing!.key = key;
	emit();
	return true;
}

/** The claiming tray says where its tile is, or null when it can't be seen. */
export function reportPhotoLanding(key: string, spot: PhotoLandingSpot | null) {
	if (landing?.key !== key) return;
	landing.arrive?.(spot);
}

/**
 * A tray tile's picture is on screen. It can be drawn before the tray claims
 * it, so every photo tile says so while a landing is open.
 */
export function photoTileShown(key: string) {
	if (!landing) return;
	landing.shown.add(key);
	if (landing.key === key) landing.onShown?.();
}

/**
 * Waits until the claimed tile's picture is on screen, or `timeoutMs` at most,
 * so the panel fades off a tile that already shows the photo.
 */
export function landingTileShown(timeoutMs: number): Promise<void> {
	const entry = landing;
	if (!entry?.key || entry.shown.has(entry.key)) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(done, timeoutMs);
		function done() {
			clearTimeout(timer);
			if (entry!.onShown === done) entry!.onShown = null;
			resolve();
		}
		entry.onShown = done;
	});
}

/** The photo is in place (or not coming): the tile shows again. */
export function endPhotoLanding() {
	if (!landing) return;
	const ended = landing;
	landing = null;
	ended.arrive?.(null);
	ended.onShown?.();
	emit();
}

/** The tile being landed on, which its tray keeps hidden until the photo arrives. */
export function landingPhotoKey(): string | null {
	return landing?.key ?? null;
}

export function subscribePhotoLanding(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

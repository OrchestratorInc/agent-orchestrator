/**
 * This install's bucket for the Add Project Cloud tile's copy experiment
 * (cloud-tile-experiment.ts): 0 to 99, drawn at random once and kept in local
 * storage, so the install sees the same copy across launches. Kept apart from
 * the experiment so the test setup can pin it without loading any hooks.
 */

export const TILE_COPY_BUCKET_KEY = "ao.experiments.cloudTileCopy.bucket";

type BucketStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): BucketStorage | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

/** Without storage, one bucket for this run of the app. */
let memoryBucket: number | undefined;
/** Tests only: a bucket every read returns. */
let pinnedBucket: number | undefined;

function validBucket(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 100;
}

export function installTileCopyBucket(storage: BucketStorage | undefined = defaultStorage(), random: () => number = Math.random): number {
	if (pinnedBucket !== undefined) return pinnedBucket;
	try {
		const stored = storage?.getItem(TILE_COPY_BUCKET_KEY);
		const parsed = stored == null ? undefined : Number(stored);
		if (validBucket(parsed)) return parsed;
	} catch {
		// Unreadable: draw one below.
	}
	const drawn = validBucket(memoryBucket) ? memoryBucket : Math.min(99, Math.floor(random() * 100));
	memoryBucket = drawn;
	try {
		storage?.setItem(TILE_COPY_BUCKET_KEY, String(drawn));
	} catch {
		// Best effort: the in-memory bucket keeps this run stable.
	}
	return drawn;
}

/** Test seam: forgets the in-memory bucket and pins one (undefined unpins). */
export function resetTileCopyBucketForTest(pinned?: number): void {
	memoryBucket = undefined;
	pinnedBucket = pinned;
}

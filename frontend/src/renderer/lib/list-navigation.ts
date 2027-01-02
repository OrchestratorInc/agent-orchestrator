/** The keys that move a selection through a list. Left and Right stay the search field's caret keys. */
export type ListNavigationKey = "ArrowUp" | "ArrowDown" | "Home" | "End" | "PageUp" | "PageDown";

const LIST_KEYS = new Set<string>(["ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

export function isListNavigationKey(key: string): key is ListNavigationKey {
	return LIST_KEYS.has(key);
}

/**
 * Where a key moves the selection in a list of `count` items in all (mounted
 * or not), stopping at its ends; PageUp and PageDown move `pageRows`. -1 when
 * empty.
 */
export function listNavigationTarget(key: ListNavigationKey, index: number, count: number, pageRows: number): number {
	if (count <= 0) return -1;
	const last = count - 1;
	const rows = Math.max(1, Math.floor(pageRows));
	const current = Math.min(Math.max(index, 0), last);
	switch (key) {
		case "ArrowUp":
			return Math.max(0, current - 1);
		case "ArrowDown":
			return Math.min(last, current + 1);
		case "Home":
			return 0;
		case "End":
			return last;
		case "PageUp":
			return Math.max(0, current - rows);
		case "PageDown":
			return Math.min(last, current + rows);
	}
}

/**
 * Whole rows of `list` that fit in `viewport`'s height, counted from row
 * `fromIndex` (included) downwards (`direction` 1, for PageDown) or upwards
 * (-1, for PageUp), by their laid-out positions (rows can differ in height).
 * At least 1; 1 when there is no layout to read.
 */
export function measureVisibleRows(viewport: HTMLElement | null, list: HTMLElement | null, fromIndex: number, direction: 1 | -1 = 1): number {
	const items = list?.children;
	if (!viewport || !items || items.length === 0) return 1;
	const height = viewport.clientHeight;
	const first = Math.min(Math.max(fromIndex, 0), items.length - 1);
	const anchor = items[first]!.getBoundingClientRect();
	let rows = 0;
	for (let row = first; row >= 0 && row < items.length; row += direction) {
		const bounds = items[row]!.getBoundingClientRect();
		if (!(bounds.bottom > bounds.top)) break;
		const span = direction > 0 ? bounds.bottom - anchor.top : anchor.bottom - bounds.top;
		if (span > height) break;
		rows += 1;
	}
	return Math.max(1, rows);
}

/**
 * Bounds a move in a windowed list: it may mount at most `maxMount` items past
 * the `mountedCount` already mounted, so End in a huge list cannot mount every
 * item in one update. Past that bound it stops on the furthest item it may
 * mount, and pressing again goes on from there.
 */
export function boundedListTarget(target: number, mountedCount: number, maxMount: number): number {
	if (target < 0) return target;
	return Math.min(target, Math.max(0, mountedCount) + Math.max(1, Math.floor(maxMount)) - 1);
}

/**
 * How many items to mount for a move onto `target`: the target, then a
 * `prefetch` of items past it, all within the same `maxMount` budget past the
 * `mountedCount` already mounted (the target itself always counts).
 */
export function mountLimitForTarget(target: number, mountedCount: number, prefetch: number, maxMount: number): number {
	const reach = target + 1;
	return Math.max(reach, Math.min(reach + Math.max(0, prefetch), Math.max(0, mountedCount) + Math.max(1, maxMount)));
}

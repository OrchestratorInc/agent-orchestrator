/**
 * What a screen read, and when, so that a connection that only came back
 * (after an app switch, or a route checked again) does not read it again.
 *
 * Leaving the app drops the verified connection, and every loader keyed on it
 * ran again on the return: for an open chat that was about twenty requests at
 * once, most for data that had not changed (the other agents' model lists,
 * accounts, fork options). On a slow link they held up what the screen needed.
 * A loader keeps what a read returned under its key and, while that read is
 * younger than REUSE_ON_RETURN_MS, shows it again instead of reading the same
 * key again. Anything that changes the key (another machine, session, agent or
 * turn) reads at once, and coming back to an earlier key within the window
 * shows what was read for that key, never what another key left on screen.
 *
 * Free of React Native imports so it can be unit-tested.
 */
export const REUSE_ON_RETURN_MS = 5 * 60_000;

export function createReadMemo<T = true>(now: () => number = Date.now, maxAgeMs = REUSE_ON_RETURN_MS) {
	const reads = new Map<string, { at: number; value: T }>();
	const recall = (key: string): { value: T } | undefined => {
		const read = reads.get(key);
		return read !== undefined && now() - read.at < maxAgeMs ? { value: read.value } : undefined;
	};
	return {
		/** What a recent enough read of `key` returned, to show without reading again. */
		recall,
		/** A successful read of `key` is recent enough to show without reading again. */
		fresh(key: string): boolean {
			return recall(key) !== undefined;
		},
		/** `key` was just read, and returned `value`. */
		mark(key: string, ...read: T extends true ? [value?: T] : [value: T]): void {
			const at = now();
			for (const [other, earlier] of reads) if (at - earlier.at >= maxAgeMs) reads.delete(other);
			reads.set(key, { at, value: (read.length > 0 ? read[0] : true) as T });
		},
	};
}

export type ReadMemo<T = true> = ReturnType<typeof createReadMemo<T>>;

/**
 * What a screen read, and when, so that a connection that only came back
 * (after an app switch, or a route checked again) does not read it again.
 *
 * Leaving the app drops the verified connection, and every loader keyed on it
 * ran again on the return: for an open chat that was about twenty requests at
 * once, most for data that had not changed (the other agents' model lists,
 * accounts, fork options). On a slow link they held up what the screen needed.
 * A loader marks a key once its read succeeds and skips the next read of the
 * same key while that read is younger than REUSE_ON_RETURN_MS; anything that
 * changes the key (another machine, session, agent or turn) reads at once.
 *
 * Free of React Native imports so it can be unit-tested.
 */
export const REUSE_ON_RETURN_MS = 5 * 60_000;

export function createReadMemo(now: () => number = Date.now, maxAgeMs = REUSE_ON_RETURN_MS) {
	const readAt = new Map<string, number>();
	return {
		/** A successful read of `key` is recent enough to show without reading again. */
		fresh(key: string): boolean {
			const at = readAt.get(key);
			return at !== undefined && now() - at < maxAgeMs;
		},
		/** `key` was just read. */
		mark(key: string): void {
			readAt.set(key, now());
		},
	};
}

export type ReadMemo = ReturnType<typeof createReadMemo>;

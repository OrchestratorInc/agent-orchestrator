const RELEASE_MS = 60;
const holds = new Set<symbol>();
const waiting = new Set<() => void>();

/** Keeps the open hover card up while a menu or dialog opened from it is in use. Returns the release. */
export function holdCards(): () => void {
	const hold = Symbol();
	holds.add(hold);
	return () => {
		if (!holds.delete(hold)) return;
		// A menu row that opens a dialog closes its menu first.
		setTimeout(() => {
			if (holds.size > 0) return;
			const closes = [...waiting];
			waiting.clear();
			for (const close of closes) close();
		}, RELEASE_MS);
	};
}

/** True while cards are held; `close` then runs at the release. */
export function closeWhenReleased(close: () => void): boolean {
	if (holds.size === 0) return false;
	waiting.add(close);
	return true;
}

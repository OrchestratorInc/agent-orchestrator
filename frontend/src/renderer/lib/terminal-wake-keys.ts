// Keys a person types into a cloud terminal pane while its session wakes.
//
// Typing into a pane waiting on its paused session wakes the session, and
// the keys typed meanwhile must reach the terminal once it takes input again:
// after every reconnect the wake takes (a "still starting" answer and its
// retries), and after the pane mounts again (a woken session's worker comes
// back under a new epoch, which remounts its pane). So they are held here,
// outside any one pane, by the terminal they were typed into, and taken once
// by the first attachment to that terminal that accepts input.
//
// Held keys are bounded: at most WAKE_KEYS_MAX_CHARS characters (more are
// dropped), and for WAKE_KEYS_MAX_AGE_MS from the first one (a wake that has
// not given a terminal by then has failed, and keys typed that long ago are no
// longer what the person means to send).

export const WAKE_KEYS_MAX_CHARS = 4096;
export const WAKE_KEYS_MAX_AGE_MS = 2 * 60_000;

/** The line a pane writes when keys it held for a wake are dropped. */
export const WAKE_KEYS_DROPPED_NOTICE = "\r\n\x1b[2m[keys typed while the session was waking were not sent]\x1b[0m";

type Held = { keys: string[]; chars: number; since: number };

const held = new Map<string, Held>();

/** The terminal keys are held for: a session's own terminal, or a shell by its handle. */
export function wakeKeysTerminal(sessionId: string | undefined, handle: string): string {
	return `${sessionId ?? ""}\n${handle}`;
}

function current(terminal: string, now: number): Held | undefined {
	const entry = held.get(terminal);
	return entry && now - entry.since <= WAKE_KEYS_MAX_AGE_MS ? entry : undefined;
}

/**
 * Holds data typed into the terminal while its session wakes. Returns false
 * when it is dropped because the held keys would pass the size bound.
 */
export function holdWakeKeys(terminal: string, data: string, now = Date.now()): boolean {
	let entry = current(terminal, now);
	if (!entry) {
		entry = { keys: [], chars: 0, since: now };
		held.set(terminal, entry);
	}
	if (entry.chars + data.length > WAKE_KEYS_MAX_CHARS) return false;
	entry.keys.push(data);
	entry.chars += data.length;
	return true;
}

/** Whether keys are held for the terminal (a wake is under way). */
export function hasWakeKeys(terminal: string, now = Date.now()): boolean {
	return current(terminal, now) !== undefined;
}

/**
 * Takes the keys held for the terminal, in the order typed, once: they are
 * forgotten here. expired reports keys held past the age bound, which are
 * dropped instead (keys is then empty).
 */
export function takeWakeKeys(terminal: string, now = Date.now()): { keys: string[]; expired: boolean } {
	const entry = held.get(terminal);
	held.delete(terminal);
	if (!entry) return { keys: [], expired: false };
	if (now - entry.since > WAKE_KEYS_MAX_AGE_MS) return { keys: [], expired: true };
	return { keys: entry.keys, expired: false };
}

/** Drops the keys held for the terminal (its wake failed), reporting whether there were any. */
export function dropWakeKeys(terminal: string): boolean {
	return held.delete(terminal);
}

/** Test hook: forgets every held key. */
export function resetWakeKeysForTests(): void {
	held.clear();
}

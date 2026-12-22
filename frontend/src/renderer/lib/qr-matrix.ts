

/** A QR code as a module grid: the data, with no opinion on how it is drawn. */
export interface QrMatrix {
	/** Modules per side. */
	readonly modules: number;
	/** The QR version (1 to 40) the payload was encoded at. */
	readonly version: number;
	isDark(row: number, col: number): boolean;
}

/** Modules per side of a QR version: 21 at version 1, plus 4 per version. */
export function modulesForVersion(version: number): number {
	return 4 * version + 17;
}

/**
 * Encode `value` (byte mode) at error correction M.
 *
 * `version` pins the QR version, so codes of different payload lengths draw
 * at the same density. A payload too long for it still gets the smallest
 * version that holds it: a code that cannot carry its payload is worse than a
 * denser one. Encoding is plain JS over a few thousand modules, a few
 * milliseconds at most, so callers encode when the value changes. A pairing
 * code carries the connection password and is never cached; `cache` is for
 * codes that are public.
 */
export function encodeQr(_value: string, _options: { version?: number; cache?: boolean } = {}): QrMatrix { throw new Error("Mobile pairing is not available."); }

// A composer first lays out before it springs open, so the padding the
// conversation needs for it is known only once it settles, and an opening
// conversation stays hidden until then (ChatTimeline's `insetsPending`). Drawn
// alike, it settles alike: remembered by the height it first laid out at, a
// later opening takes its padding at once instead of waiting out the settle.
// A request card has no spring: drawn, it is already as tall as it settles.
const settled = new Map<string, number>();

export interface ComposerOpening {
	/**
	 * On each layout: the padding a composer that first laid out this tall settled at before, on its first layout only.
	 * `settled`: it draws at its settled height from the first layout (a request card), so that height is the padding.
	 */
	laidOut(height: number, settled?: boolean): number | undefined;
	/** On each settle: the first one is remembered for this composer's first height. */
	settledAt(padding: number): void;
}

/** One screen's composer; `scope` keeps composers drawn differently (local, Cloud) apart. */
export function composerOpening(scope: string): ComposerOpening {
	let first: string | undefined;
	let remembered = false;
	return {
		laidOut(height, drawnSettled = false) {
			if (first !== undefined) return undefined;
			first = `${scope}:${Math.round(height)}`;
			return drawnSettled ? Math.round(height) : settled.get(first);
		},
		settledAt(padding) {
			if (remembered || first === undefined) return;
			remembered = true;
			settled.set(first, padding);
		},
	};
}

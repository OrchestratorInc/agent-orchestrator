/** The keys in their slots' order. */
export function slotOrder(positions: Record<string, number>): string[] {
	"worklet";
	return Object.keys(positions).sort((a, b) => positions[a] - positions[b]);
}

/** Moves one key to a slot, shifting the ones between along by one. */
export function moveSlot(positions: Record<string, number>, key: string, to: number): Record<string, number> {
	"worklet";
	const from = positions[key];
	const next: Record<string, number> = {};
	for (const other of Object.keys(positions)) {
		const at = positions[other];
		if (other === key) next[other] = to;
		else if (from < to && at > from && at <= to) next[other] = at - 1;
		else if (from > to && at >= to && at < from) next[other] = at + 1;
		else next[other] = at;
	}
	return next;
}

export type LookChange = { name: string } | { color: string };

const queues = new Map<string, { tail: Promise<unknown>; newest: { name?: LookChange; color?: LookChange } }>();

/**
 * Sends an orchestrator's look changes one at a time in the order they were made, also those of a sheet that closed.
 * Resolves to false for a change a newer one replaced, and rejects when the newest did not save.
 */
export function saveLookInOrder(orchestrator: string, change: LookChange, send: (change: LookChange) => Promise<void>): Promise<boolean> {
	const field = "name" in change ? "name" : "color";
	const queue = queues.get(orchestrator) ?? { tail: Promise.resolve(), newest: {} };
	queues.set(orchestrator, queue);
	queue.newest[field] = change;
	const replaced = () => queue.newest[field] !== change;
	const result = queue.tail.then(async () => {
		if (replaced()) return false;
		try {
			await send(change);
			return true;
		} catch (cause) {
			if (replaced()) return false;
			throw cause;
		}
	});
	queue.tail = result.catch(() => {});
	return result;
}

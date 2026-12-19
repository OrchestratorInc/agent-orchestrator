// Machines whose current event stream sends endpoints_changed, and who waits for it.
const pushers = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

/** Whether this machine's event stream tells the phone when its addresses change. */
export function pushesEndpointChanges(machine: string): boolean {
	return pushers.has(machine);
}

export function setPushesEndpointChanges(machine: string, pushes: boolean): void {
	if (pushes) pushers.add(machine);
	else pushers.delete(machine);
}

/** Calls `listener` each time the machine says its advertised endpoints changed. */
export function onEndpointsChanged(machine: string, listener: () => void): () => void {
	const set = listeners.get(machine) ?? new Set();
	set.add(listener);
	listeners.set(machine, set);
	return () => { set.delete(listener); };
}

export function endpointsChanged(machine: string): void {
	for (const listener of listeners.get(machine) ?? []) listener();
}

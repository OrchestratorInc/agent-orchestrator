/**
 * The address segment of a machine's page in Settings.
 *
 * A machine carried over from the single-server config, or connected by hand
 * when its identity probe failed, has no id until it first connects (see
 * adoptHostIdentity), and an offline one keeps it empty. An empty segment
 * resolves to /settings/machine/, which has no page, so that machine opened
 * expo-router's "Unmatched Route" instead. It is addressed by a stand-in that
 * no daemon issues: their ids are "h_" + a UUID.
 */
export const UNIDENTIFIED_MACHINE_ROUTE_ID = "unidentified";

export function machineRouteId(hostId: string): string {
	return hostId || UNIDENTIFIED_MACHINE_ROUTE_ID;
}

/**
 * A machine page's route params. A machine with no id also carries its
 * unidentified key: it may adopt an id before the page reads it, and the key
 * is what finds it then (followHostId).
 */
export function machineRouteParams(host: { id: string; unidentifiedKey?: string }): { id: string; key?: string } {
	return host.id === "" && host.unidentifiedKey ? { id: UNIDENTIFIED_MACHINE_ROUTE_ID, key: host.unidentifiedKey } : { id: machineRouteId(host.id) };
}

/** The saved machine id a page's segment names; null when it names none. */
export function hostIdFromMachineRoute(segment: string | undefined): string | null {
	if (!segment) return null;
	return segment === UNIDENTIFIED_MACHINE_ROUTE_ID ? "" : segment;
}

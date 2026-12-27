import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { leaveMissingPlace, placeOf, subscribeToPlace } from "../lib/recent-places";
import { useShellMaybe } from "../lib/shell-context";
import { useCloudWorkspacesLoading } from "./useWorkspaceQuery";

const LOOKUP_WAIT_MS = 5_000;

/**
 * Whether the saved hosts, or the Cloud lists, may still turn up a page not found yet. `gaveUp` once
 * that, or the page's own lookup (`lookingUp`), has gone unanswered too long with the daemon ready.
 */
export function usePlaceLookup(missing: boolean, id: string, hostId?: string, lookingUp = false): { pending: boolean; gaveUp: boolean } {
	const cloudLoading = useCloudWorkspacesLoading(missing && !hostId);
	const shell = useShellMaybe();
	const daemonReady = (shell?.daemonStatus?.state ?? "ready") === "ready";
	const [gaveUpOn, setGaveUpOn] = useState<string>();
	const hostLoading = missing && Boolean(hostId) && (shell?.remoteHostsSettled !== true
		|| shell.remoteHosts?.find((host) => host.hostId === hostId)?.status === "connecting");
	const waiting = lookingUp || (hostId ? hostLoading : cloudLoading);
	useEffect(() => {
		if (!waiting || !daemonReady) return;
		const timer = window.setTimeout(() => setGaveUpOn(id), LOOKUP_WAIT_MS);
		return () => {
			window.clearTimeout(timer);
			setGaveUpOn(undefined);
		};
	}, [daemonReady, id, waiting]);
	const gaveUp = waiting && gaveUpOn === id;
	return { pending: waiting && !gaveUp, gaveUp };
}

/**
 * Leaves a page restored from the last run once it is known to be gone, or its lookup (`lookingUp`)
 * never answers. True while that page should show nothing; a page opened in this run keeps its error.
 * `scope` is whatever else the lookup depends on: a new one is judged again.
 */
export function useLeaveMissingPlace(missing: boolean, id: string, hostId?: string, lookingUp = false, scope?: string | boolean): boolean {
	const { pending, gaveUp } = usePlaceLookup(missing, id, hostId, lookingUp);
	const place = useSyncExternalStore(subscribeToPlace, () => placeOf(id));
	const [left, setLeft] = useState<string>();
	const leave = gaveUp || (missing && !pending);
	const keep = gaveUp || Boolean(hostId);
	useLayoutEffect(() => {
		if (!leave || place === "elsewhere") return;
		setLeft(leaveMissingPlace(id, keep) ? id : undefined);
	}, [id, keep, leave, place, scope]);
	return missing && (place === "restored" || (place === "elsewhere" && left === id));
}

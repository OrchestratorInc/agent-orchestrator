import { useEffect, useLayoutEffect, useState } from "react";
import { leaveMissingPlace, onRestoredPlace } from "../lib/recent-places";
import { useShellMaybe } from "../lib/shell-context";
import { useCloudWorkspacesLoading } from "./useWorkspaceQuery";

const LOOKUP_WAIT_MS = 5_000;

/** Whether the saved hosts, or the Cloud lists, may still turn up a page not found yet; a lookup that never answers stops counting. */
export function usePlaceLookupPending(missing: boolean, hostId?: string): boolean {
	const cloudLoading = useCloudWorkspacesLoading(missing && !hostId);
	const shell = useShellMaybe();
	const [gaveUp, setGaveUp] = useState(false);
	const hostLoading = missing && Boolean(hostId) && (shell?.remoteHostsSettled !== true
		|| shell.remoteHosts?.find((host) => host.hostId === hostId)?.status === "connecting");
	const pending = hostId ? hostLoading : cloudLoading;
	useEffect(() => {
		if (!pending) return;
		const timer = window.setTimeout(() => setGaveUp(true), LOOKUP_WAIT_MS);
		return () => {
			window.clearTimeout(timer);
			setGaveUp(false);
		};
	}, [pending]);
	return pending && !gaveUp;
}

/**
 * Leaves a page restored from the last run once it is known to be gone. True
 * while that page should show nothing; a page opened in this run keeps its error.
 */
export function useLeaveMissingPlace(missing: boolean, id: string, hostId?: string): boolean {
	const pending = usePlaceLookupPending(missing, hostId);
	const [left, setLeft] = useState<string>();
	useLayoutEffect(() => {
		if (!missing || pending) return;
		setLeft(leaveMissingPlace(id) ? id : undefined);
	}, [id, missing, pending]);
	return missing && (left === id || onRestoredPlace(id));
}

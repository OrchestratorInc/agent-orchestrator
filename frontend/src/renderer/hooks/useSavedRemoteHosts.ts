import { useSyncExternalStore } from "react";
import { savedRemoteHosts, type SavedRemoteHost, subscribeSavedRemoteHosts } from "../lib/saved-remote-hosts";

/** The saved remote hosts as the shell last saw them. Reads only: useRemoteHosts connects to them, and runs once. */
export function useSavedRemoteHosts(): readonly SavedRemoteHost[] {
	return useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
}

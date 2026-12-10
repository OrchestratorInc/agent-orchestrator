import { AccountHostSyncError, deleteAccountRemoteHost } from "./account-remote-hosts";
import { aoBridge } from "./bridge";
import { disconnectHost } from "./host-clients";
import { requestRemoteHostsRefresh } from "../hooks/useRemoteHosts";

type RemovableHost = { hostId: string; url: string };

/**
 * Forgets a saved machine here and, when this desktop syncs with AO Cloud,
 * takes it off the account too: an account machine only removed here comes
 * back with the next account sync. A machine the account or this computer
 * no longer lists counts as removed, so a removal that raced a sync, or a
 * second click after a partial failure, still finishes.
 */
export async function removeRemoteHost(host: RemovableHost, cloudBaseUrl: string): Promise<void> {
	if (host.hostId && cloudBaseUrl) {
		try {
			await deleteAccountRemoteHost(cloudBaseUrl, host.hostId);
		} catch (error) {
			if (!(error instanceof AccountHostSyncError && error.status === 404)) throw error;
		}
	}
	try {
		await aoBridge.remotes.remove(host.url);
	} catch (error) {
		if (!(error instanceof Error && error.message.includes("Host does not belong to this account."))) throw error;
	}
	if (host.hostId) await disconnectHost(host.hostId);
	requestRemoteHostsRefresh();
}

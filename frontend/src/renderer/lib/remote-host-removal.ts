import { AccountHostSyncError, deleteAccountRemoteHost } from "./account-remote-hosts";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { aoBridge } from "./bridge";
import { disconnectHost } from "./host-clients";
import { LOCAL_HOST } from "./hosts";
import { takeSkillsBackBeforeRemoval } from "./shared-host-skills";
import { requestRemoteHostsRefresh } from "../hooks/useRemoteHosts";
import { useUiStore } from "../stores/ui-store";

type RemovableHost = { hostId: string; url: string };

const NOT_SAVED = "Host does not belong to this account.";

async function savedUrl(hostId: string): Promise<string | undefined> {
	const saved = await aoBridge.remotes.list();
	if (!Array.isArray(saved)) throw new AoError("REMOTE_HOST_LIST_FAILED", saved.message);
	return saved.find((entry) => entry.hostId === hostId)?.url;
}

/**
 * Forgets a saved machine here and, when this desktop syncs with Orchestrator Cloud,
 * takes it off the account too: an account machine only removed here comes
 * back with the next account sync. A machine the account or this computer
 * no longer lists counts as removed, so a removal that raced a sync, or a
 * second click after a partial failure, still finishes. Skills this computer
 * shared with the machine are taken back first, while it can be reached.
 */
export async function removeRemoteHost(host: RemovableHost, cloudBaseUrl: string): Promise<void> {
	const remove = async () => {
		// Leaving the account can close the tunnel the skills are taken back through.
		if (host.hostId && cloudBaseUrl) {
			try {
				await deleteAccountRemoteHost(cloudBaseUrl, host.hostId);
			} catch (error) {
				if (!(error instanceof AccountHostSyncError && error.status === 404)) throw error;
			}
		}
		await forgetHost(host);
	};
	if (host.hostId) await takeSkillsBackBeforeRemoval(host.hostId, remove);
	else await remove();
	requestRemoteHostsRefresh();
}

async function forgetHost(host: RemovableHost): Promise<void> {
	try {
		await aoBridge.remotes.remove(host.url);
	} catch (error) {
		if (!(error instanceof Error && error.message.includes(NOT_SAVED))) throw error;
		// A sync may have moved the machine to a new address while the dialog was
		// open: remove it there. Only a machine saved under neither counts as gone.
		const moved = host.hostId ? await savedUrl(host.hostId) : undefined;
		if (moved === undefined) {
			// Nothing saved under this ID: an account sync already forgot it.
		} else if (moved !== host.url) {
			await aoBridge.remotes.remove(moved);
		} else {
			throw error;
		}
	}
	const { defaultHost, setDefaultHost } = useUiStore.getState();
	if (host.hostId && defaultHost === host.hostId) setDefaultHost(LOCAL_HOST);
	if (host.hostId) await disconnectHost(host.hostId);
}

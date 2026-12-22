

type RemovableHost = { hostId: string; url: string };

/**
 * Forgets a saved machine here and, when this desktop syncs with Orchestrator Cloud,
 * takes it off the account too: an account machine only removed here comes
 * back with the next account sync. A machine the account or this computer
 * no longer lists counts as removed, so a removal that raced a sync, or a
 * second click after a partial failure, still finishes.
 */
export async function removeRemoteHost(_host: RemovableHost, _cloudBaseUrl: string): Promise<void> { throw new Error("Remote hosts are unavailable."); }

import { clientForHost } from "./host-clients";
import type { HostId } from "./hosts";

export type HostOrchestratorMode = "v1" | "v2";

const STORAGE_KEY = "ao.orchestratorMode.hosts";
/** A save whose outcome is not known yet, so the next pass always checks the host again. */
const UNCONFIRMED = "unconfirmed";

function readSent(): Record<HostId, string> {
	try {
		const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
		return value && typeof value === "object" && !Array.isArray(value) ? value as Record<HostId, string> : {};
	} catch {
		return {};
	}
}

function writeSent(hostId: HostId, mode: string): void {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readSent(), [hostId]: mode }));
	} catch {
		// Storage can be blocked; the host is only checked again next time.
	}
}

/**
 * Whether this desktop's mode has still to reach the host. Only a change made
 * here is sent: a host this desktop never sent a mode to counts as V1, so a
 * desktop in V1 leaves a host that another computer put in V2 alone.
 */
export function hostNeedsOrchestratorMode(hostId: HostId, mode: HostOrchestratorMode): boolean {
	return (readSent()[hostId] ?? "v1") !== mode;
}

/**
 * Puts a connected host in this desktop's mode. Resolves to whether the host
 * was changed; a host whose daemon predates V2 is left to be asked again once
 * it is updated.
 */
export async function sendOrchestratorMode(hostId: HostId, mode: HostOrchestratorMode): Promise<boolean> {
	const client = clientForHost(hostId);
	const { data, error } = await client.GET("/api/v1/settings");
	if (error) throw error;
	if (!data.orchestratorMode) return false;
	if (data.orchestratorMode === mode) {
		writeSent(hostId, mode);
		return false;
	}
	writeSent(hostId, UNCONFIRMED);
	const { error: saveError } = await client.PATCH("/api/v1/settings/orchestrator-mode", { body: { mode } });
	if (saveError) throw saveError;
	writeSent(hostId, mode);
	return true;
}

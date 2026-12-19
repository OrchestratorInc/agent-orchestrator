import { clientForHost } from "./host-clients";
import type { HostId } from "./hosts";
import { savedRemoteHosts } from "./saved-remote-hosts";

export type HostOrchestratorMode = "v1" | "v2";

const STORAGE_KEY = "ao.orchestratorMode.hosts";
/** A save whose outcome is not known yet, so the next pass always checks the host again. */
const UNCONFIRMED = "unconfirmed";
/** Bounds each request: one that never answered would hold the host, and every later switch with it. */
const REQUEST_TIMEOUT_MS = 15_000;

/** What storage refused to keep, so a switch can still be undone on that host in this run. */
const unsaved = new Map<HostId, string>();

function readSent(): Record<HostId, string> {
	let stored: Record<HostId, string> = {};
	try {
		const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
		if (value && typeof value === "object" && !Array.isArray(value)) stored = value as Record<HostId, string>;
	} catch {
		// Storage can be blocked or hold something else; only this run's record counts then.
	}
	return { ...stored, ...Object.fromEntries(unsaved) };
}

function writeSent(hostId: HostId, mode: string): void {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readSent(), [hostId]: mode }));
		unsaved.clear();
	} catch {
		unsaved.set(hostId, mode);
	}
}

/**
 * Notes that the switch was flipped here, so every saved host is asked again,
 * an offline one once it connects. Without it, flipping there and back while a
 * host is away would look like no change, and a mode another computer chose
 * meanwhile would win over the later choice made here.
 */
export function noteOrchestratorModeChanged(): void {
	for (const { hostId } of savedRemoteHosts()) writeSent(hostId, UNCONFIRMED);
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
	const { data, error } = await client.GET("/api/v1/settings", { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	if (error) throw error;
	if (!data.orchestratorMode) return false;
	if (data.orchestratorMode === mode) {
		writeSent(hostId, mode);
		return false;
	}
	writeSent(hostId, UNCONFIRMED);
	const { error: saveError } = await client.PATCH("/api/v1/settings/orchestrator-mode", { body: { mode }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	if (saveError) throw saveError;
	writeSent(hostId, mode);
	return true;
}

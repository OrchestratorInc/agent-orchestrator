// Stub owned by the cloud suggestions track until the free-hour UI track's
// file replaces it at merge (same signature). It reports no free allowance.

export type FreeCloudState = {
	enabled: boolean;
	eligible: boolean;
	minutesTotal: number;
	minutesUsed: number;
	minutesLeft: number;
	exhausted: boolean;
	idlePauseMinutes: number;
};

/** The org's free Orchestrator Cloud allowance; null while unknown or when billing has no freeCloud. */
export function useFreeCloud(_orgId?: string): FreeCloudState | null {
	return null;
}

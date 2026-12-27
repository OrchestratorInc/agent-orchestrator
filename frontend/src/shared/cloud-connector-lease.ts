// Both timestamps must come from the same Cloud response. A desktop's clock
// must never let it replace or revoke a different desktop's live sync.
export function connectorLeaseExpired(updatedAt: string | undefined, serverDate: string | null): boolean {
	return Date.parse(serverDate ?? "") > Date.parse(updatedAt ?? "") + 30 * 60_000;
}

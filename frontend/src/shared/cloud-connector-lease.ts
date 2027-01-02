// Both timestamps must come from the same Cloud response. A desktop's clock
// must never let it replace or revoke a different desktop's live sync.
export function connectorLeaseExpired(updatedAt: string | undefined, serverDate: string | null): boolean {
	if (typeof updatedAt !== "string" || !serverDate) return false;
	const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(updatedAt);
	if (!match) return false;
	const day = new Date(match[1]);
	if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== match[1]) return false;
	const now = new Date(serverDate);
	return now.toUTCString() === serverDate && now.getTime() > Date.parse(updatedAt) + 30 * 60_000;
}

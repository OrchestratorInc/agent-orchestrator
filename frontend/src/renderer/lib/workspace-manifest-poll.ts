const POLL_MS = 5_000;
const MAX_POLL_MS = 5 * 60_000;
export const MANIFEST_MAX_FAILED_POLLS = 6;

type ManifestQuery = { state: { status: string; errorUpdateCount: number } };

const errorsAtSuccess = new WeakMap<object, number>();

/** Failed polls since the manifest last answered. Keyed by the Query, so one that was collected starts again at 0. */
export function manifestFailedPolls(query: ManifestQuery): number {
	const { status, errorUpdateCount } = query.state;
	if (status === "success") {
		errorsAtSuccess.set(query, errorUpdateCount);
		return 0;
	}
	return Math.max(0, errorUpdateCount - (errorsAtSuccess.get(query) ?? 0));
}

/** Every 5 s while it answers, then doubling to 5 minutes, then not at all until it is asked again. */
export function manifestPollInterval(failedPolls: number): number | false {
	if (failedPolls >= MANIFEST_MAX_FAILED_POLLS) return false;
	return failedPolls <= 0 ? POLL_MS : Math.min(POLL_MS * 2 ** failedPolls, MAX_POLL_MS);
}

export function manifestPollingStopped(query: ManifestQuery | undefined): boolean {
	return query !== undefined && manifestPollInterval(manifestFailedPolls(query)) === false;
}

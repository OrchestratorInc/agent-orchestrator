import { readPRDetails, retryAtReset, useLivePRDetails } from "./pr-details-query";
import { apiErrorException } from "../lib/api-error-exception";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { clientForSessionHost } from "../lib/host-clients";
import { prDetailsStatus } from "../lib/pr-display";
import { usesPreviewWorkspaceData as usePreviewData } from "../lib/preview-mode";
import { sessionScmSummaryQueryKey, type SessionPRSummary } from "./useSessionScmSummary";

export const prDetailsLoadQueryKey = (url: string, hostId?: string) => ["pr-details-load", hostId ?? "local", url] as const;

/** Retries after the first failed read, before the view says the details are unavailable. */
export const PR_DETAILS_LOAD_RETRIES = 3;

/** Waits between reads: 2 s, 4 s, 8 s, never more than 30 s. */
export function prDetailsRetryDelay(failureCount: number): number {
	return Math.min(2_000 * 2 ** failureCount, 30_000);
}

// Daemon answers that another read cannot change: the request is malformed, the
// PR is not tracked or gone, or its provider has no details to give.
const permanentDetailsErrors = new Set(["INVALID_PR", "INVALID_JSON", "PR_NOT_FOUND", "SCM_UNSUPPORTED"]);

/**
 * Whether a failed details read is worth another try. A transient failure (the
 * daemon or the provider timing out, the network) is retried a
 * few times; an answer that will not change is not.
 */
export function shouldRetryPRDetailsLoad(failureCount: number, error: unknown): boolean {
	if (retryAtReset(error) || failureCount >= PR_DETAILS_LOAD_RETRIES) return false;
	const code = daemonErrorCode(error);
	return code === undefined || !permanentDetailsErrors.has(code);
}

// The daemon's error body ({ error, code, message }) rides as the thrown
// error's cause (see apiErrorException). A network failure has no code.
function daemonErrorCode(error: unknown): string | undefined {
	const body = error instanceof Error ? error.cause : error;
	if (typeof body !== "object" || body === null) return undefined;
	const { code } = body as { code?: unknown };
	return typeof code === "string" && code !== "" ? code : undefined;
}

/**
 * Asks the daemon to read a PR's details when none are stored. The SCM
 * observer reads them only for the open PRs it follows, so a PR that merged or
 * closed before then would otherwise show them loading for good. A failed read
 * is retried with backoff, and again when a view showing the PR mounts. Returns
 * true once the reads have failed, so the view can say so instead of waiting.
 */
export function usePRDetailsLoad(pr: SessionPRSummary | undefined, sessionId: string, hostId?: string, enabled = true): boolean {
	const queryClient = useQueryClient();
	const needsDetails = Boolean(pr?.url && prDetailsStatus(pr) === "pending");
	const query = useQuery({
		queryKey: [...prDetailsLoadQueryKey(pr?.url ?? "", hostId), sessionId],
		refetchInterval: (query) => query.state.fetchStatus === "idle" && retryAtReset(query.state.error),
		enabled: enabled && !usePreviewData && needsDetails,
		// A read that worked is not repeated: the observer keeps an open PR's
		// details current after it. A failed one is retried on the next mount.
		staleTime: Infinity,
		retry: shouldRetryPRDetailsLoad,
		retryDelay: prDetailsRetryDelay,
		retryOnMount: true,
		queryFn: () => readPRDetails(queryClient, hostId ?? "local", async () => {
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/prs/{id}/details", {
				params: { path: { id: String(pr!.number) } },
				body: { prUrl: pr!.url },
			});
			if (error) throw apiErrorException(error);
			// The details are stored apart from the PR's row, so no change event
			// follows: refresh every session on this host that shows the PR.
			const [scope, host] = sessionScmSummaryQueryKey(sessionId, hostId);
			await queryClient.invalidateQueries({
				predicate: ({ queryKey, state }) => queryKey[0] === scope && queryKey[1] === host && (queryKey[2] === sessionId || showsPR(state.data, pr!.url)),
			});
			return true;
		}),
	});
	return needsDetails && query.isError;
}

function showsPR(summary: unknown, url: string): boolean {
	const { prs = [], linkedPrs = [] } = (summary ?? {}) as { prs?: { url?: string }[]; linkedPrs?: { url?: string }[] };
	return [...prs, ...linkedPrs].some((pr) => pr.url === url);
}

export const localPRPanelKey = (sessionId: string, hostId?: string) => ["pr-panel", hostId ?? "local", sessionId] as const;

export function useLocalPRDetails(pr: SessionPRSummary | undefined, sessionId: string, hostId: string | undefined, active: boolean) {
	const client = useQueryClient();
	const query = useLivePRDetails([...localPRPanelKey(sessionId, hostId), pr?.url], hostId ?? "local", pr,
		active && !usePreviewData && Boolean(pr?.url && pr.provider === "github"), async () => {
			if (!pr) throw new Error("Missing pull request");
			const { data, error, response } = await clientForSessionHost(hostId).POST("/api/v1/prs/{id}/details", {
				params: { path: { id: String(pr.number) } },
				body: { prUrl: pr.url, refresh: true },
			});
			if (error) throw apiErrorException(error);
			if (response?.status === 204 || (!response && !data?.detailsObservedAt)) {
				await client.invalidateQueries({ queryKey: sessionScmSummaryQueryKey(sessionId, hostId) }, { throwOnError: true });
				return null;
			}
			if (!data?.detailsObservedAt || data.url !== pr.url || data.number !== pr.number || !data.headSha) throw new Error("Inconsistent pull request details");
			return data;
		});
	const fresh = query.data;
	return { ...query, pr: fresh && pr ? { ...fresh, ci: { ...fresh.ci, autoInjectCI: pr.ci.autoInjectCI } } : pr };
}

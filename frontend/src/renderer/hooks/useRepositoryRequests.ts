import { useMutation, useQuery, useQueryClient, type QueryClient, type RefetchOptions } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { CloudCpError, type CloudCpNotificationListResponse, type CloudCpProject, type CloudCpRepositoryRequest } from "../lib/cloud-cp";
import { cloudInboxQueryKey, subscribeLiveCloudNotificationEvents } from "../lib/cloud-notifications";
import { useCloudCp } from "./useCloudCp";
import { useCachedQueryData } from "./useCloudScriptRuns";
import { projectReposQueryKey } from "./useProjectBot";
import { cloudProjectsQueryKey } from "./useWorkspaceQuery";

const REPOSITORY_REQUESTED = "repository_requested";

export function repositoryRequestsQueryKey(baseUrl: string, userId: string, orgId: string, projectId: string) {
	return ["cloud-repository-requests", baseUrl, userId, orgId, projectId] as const;
}

// An invalidation alone joins a first read already in flight, whose answer may predate the change.
async function readAgain(queryClient: QueryClient, queryKey: readonly unknown[]) {
	await queryClient.cancelQueries({ queryKey });
	await queryClient.invalidateQueries({ queryKey });
}

// A session's requests follow its live stream's version; a project's follow the decider's notifications.
export function useRepositoryRequests({ orgId, projectId, sessionId, enabled, version: sessionVersion }: {
	orgId: string;
	projectId: string;
	sessionId?: string;
	enabled: boolean;
	version?: string;
}) {
	const { client, baseUrl, ready, userId } = useCloudCp(enabled);
	const queryClient = useQueryClient();
	const queryKey = useMemo(
		() => [...repositoryRequestsQueryKey(baseUrl, userId, orgId, projectId), sessionId ?? ""],
		[baseUrl, userId, orgId, projectId, sessionId],
	);
	const projectWide = sessionId === undefined;
	const inbox = useCachedQueryData<CloudCpNotificationListResponse>(cloudInboxQueryKey(baseUrl, userId), enabled && projectWide);
	// The inbox is read again when its stream reconnects, so it also shows what the stream missed.
	const inboxVersion = (inbox?.items ?? [])
		.filter((row) => row.type === REPOSITORY_REQUESTED && row.projectId === projectId)
		.map((row) => `${row.id}:${Boolean(row.resolvedAt)}`)
		.join();
	const version = projectWide ? inboxVersion : sessionVersion;
	const readVersion = useRef<string>(undefined);
	useEffect(() => {
		if (version === undefined) return;
		if (readVersion.current !== undefined && readVersion.current !== version) void readAgain(queryClient, queryKey);
		readVersion.current = version;
	}, [queryClient, queryKey, version]);
	useEffect(() => {
		if (!enabled || !projectWide) return;
		return subscribeLiveCloudNotificationEvents(({ notification }) => {
			if (notification.type === REPOSITORY_REQUESTED && notification.projectId === projectId) void readAgain(queryClient, queryKey);
		});
	}, [enabled, projectId, projectWide, queryClient, queryKey]);
	const query = useQuery({
		queryKey,
		enabled: enabled && ready && version !== undefined,
		staleTime: 0,
		refetchOnWindowFocus: projectWide,
		retry: (failures, error) => failures < 1 && !isRefused(error),
		queryFn: async ({ signal }) => (await client.listRepositoryRequests(orgId, projectId, sessionId ? { sessionId } : undefined, { signal })).repositoryRequests,
	});
	const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
	const data = query.data;
	useEffect(() => {
		const pending = (data ?? []).filter((request) => request.status === "pending").map((request) => request.id);
		setSeen((current) => pending.every((id) => current.has(id)) ? current : new Set([...current, ...pending]));
	}, [data]);
	const knownApproved = useRef<ReadonlySet<string>>(undefined);
	useEffect(() => {
		if (!data) return;
		const known = knownApproved.current;
		const approved = data.filter((request) => request.status === "approved").map((request) => request.id);
		knownApproved.current = new Set(approved);
		if (!known || approved.every((id) => known.has(id))) return;
		void queryClient.invalidateQueries({ queryKey: ["cloud-project-settings", baseUrl, orgId, projectId] });
		void queryClient.invalidateQueries({ queryKey: projectReposQueryKey(projectId, { cloudOrgId: orgId }) });
		void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
	}, [baseUrl, data, orgId, projectId, queryClient]);
	const requests = useMemo(
		() => (enabled ? data ?? [] : [])
			.filter((request) => request.status === "pending" ? request.canDecide || !dismissed.has(request.id) : seen.has(request.id) && !dismissed.has(request.id))
			.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
		[data, dismissed, enabled, seen],
	);
	const dismiss = (requestId: string) => setDismissed((current) => new Set([...current, requestId]));
	return {
		requests,
		dismiss,
		failed: query.isError && !isRefused(query.error),
		retrying: query.isFetching,
		refetch: query.refetch,
	};
}

function isRefused(error: unknown): boolean {
	return error instanceof CloudCpError && ((error.status >= 400 && error.status < 500 && error.status !== 429) || error.status === 501);
}

// refetch reads the list even while a dropped live stream has the query disabled.
export function useDecideRepositoryRequest(request: CloudCpRepositoryRequest, orgId: string, refetch: (options?: RefetchOptions) => Promise<unknown>) {
	const { client, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const listsKey = repositoryRequestsQueryKey(baseUrl, userId, orgId, request.projectId);
	return useMutation({
		mutationFn: async (decision: "approve" | "decline"): Promise<{ repositoryRequest: CloudCpRepositoryRequest; project?: CloudCpProject }> => decision === "approve"
			? client.approveRepositoryRequest(orgId, request.id)
			: client.declineRepositoryRequest(orgId, request.id),
		onSuccess: async ({ repositoryRequest, project }) => {
			if (project) queryClient.setQueryData<CloudCpProject>(["cloud-project-settings", baseUrl, orgId, request.projectId], (current) => current && project);
			await queryClient.cancelQueries({ queryKey: listsKey });
			queryClient.setQueriesData<CloudCpRepositoryRequest[]>(
				{ queryKey: listsKey },
				(rows) => rows?.map((row) => row.id === repositoryRequest.id ? repositoryRequest : row),
			);
		},
		onSettled: async () => {
			await queryClient.cancelQueries({ queryKey: listsKey });
			void queryClient.invalidateQueries({ queryKey: listsKey });
			return refetch({ cancelRefetch: false });
		},
	});
}

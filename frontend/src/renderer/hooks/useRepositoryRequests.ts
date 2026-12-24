import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { CloudCpError, type CloudCpProject, type CloudCpRepositoryRequest } from "../lib/cloud-cp";
import { subscribeLiveCloudNotificationEvents } from "../lib/cloud-notifications";
import { useCloudCp } from "./useCloudCp";
import { projectReposQueryKey } from "./useProjectBot";
import { cloudProjectsQueryKey } from "./useWorkspaceQuery";

const REPOSITORY_REQUESTED = "repository_requested";

export function repositoryRequestsQueryKey(baseUrl: string, userId: string, orgId: string, projectId: string) {
	return ["cloud-repository-requests", baseUrl, userId, orgId, projectId] as const;
}

// A session's requests follow its live stream's version; a project's follow the decider's notifications.
export function useRepositoryRequests({ orgId, projectId, sessionId, enabled, version }: {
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
	const readVersion = useRef<string>(undefined);
	useEffect(() => {
		if (version === undefined) return;
		if (readVersion.current !== undefined && readVersion.current !== version) void queryClient.invalidateQueries({ queryKey });
		readVersion.current = version;
	}, [queryClient, queryKey, version]);
	const projectWide = sessionId === undefined;
	useEffect(() => {
		if (!enabled || !projectWide) return;
		return subscribeLiveCloudNotificationEvents(({ notification }) => {
			if (notification.type === REPOSITORY_REQUESTED && notification.projectId === projectId) void queryClient.invalidateQueries({ queryKey });
		});
	}, [enabled, projectId, projectWide, queryClient, queryKey]);
	const query = useQuery({
		queryKey,
		enabled: enabled && ready && (projectWide || version !== undefined),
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
	const added = useRef<ReadonlySet<string>>(new Set());
	useEffect(() => {
		const approved = (data ?? []).filter((request) => request.status === "approved" && seen.has(request.id) && !added.current.has(request.id)).map((request) => request.id);
		if (approved.length === 0) return;
		added.current = new Set([...added.current, ...approved]);
		void queryClient.invalidateQueries({ queryKey: ["cloud-project-settings", baseUrl, orgId, projectId] });
		void queryClient.invalidateQueries({ queryKey: projectReposQueryKey(projectId, { cloudOrgId: orgId }) });
		void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
	}, [baseUrl, data, orgId, projectId, queryClient, seen]);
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
export function useDecideRepositoryRequest(request: CloudCpRepositoryRequest, orgId: string, refetch: () => Promise<unknown>) {
	const { client, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (decision: "approve" | "decline"): Promise<{ repositoryRequest: CloudCpRepositoryRequest; project?: CloudCpProject }> => decision === "approve"
			? client.approveRepositoryRequest(orgId, request.id)
			: client.declineRepositoryRequest(orgId, request.id),
		onSuccess: ({ repositoryRequest, project }) => {
			if (project) queryClient.setQueryData<CloudCpProject>(["cloud-project-settings", baseUrl, orgId, request.projectId], (current) => current && project);
			queryClient.setQueriesData<CloudCpRepositoryRequest[]>(
				{ queryKey: repositoryRequestsQueryKey(baseUrl, userId, orgId, request.projectId) },
				(rows) => rows?.map((row) => row.id === repositoryRequest.id ? repositoryRequest : row),
			);
		},
		onSettled: refetch,
	});
}

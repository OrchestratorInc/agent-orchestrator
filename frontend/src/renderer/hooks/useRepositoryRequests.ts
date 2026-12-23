import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { CloudCpError, type CloudCpRepositoryRequest } from "../lib/cloud-cp";
import { useCloudCp } from "./useCloudCp";
import { projectReposQueryKey } from "./useProjectBot";
import { cloudProjectsQueryKey } from "./useWorkspaceQuery";

export function repositoryRequestsQueryKey(baseUrl: string, userId: string, orgId: string, projectId: string) {
	return ["cloud-repository-requests", baseUrl, userId, orgId, projectId] as const;
}

// Pass the live stream's version where there is one; refetchInterval only where there is not.
export function useRepositoryRequests({ orgId, projectId, sessionId, enabled, version, refetchInterval }: {
	orgId: string;
	projectId: string;
	sessionId?: string;
	enabled: boolean;
	version?: string;
	refetchInterval?: number;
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
	const query = useQuery({
		queryKey,
		enabled: enabled && ready && (refetchInterval !== undefined || version !== undefined),
		staleTime: 0,
		refetchInterval,
		refetchOnWindowFocus: refetchInterval !== undefined,
		retry: (failures, error) => failures < 1 && !isRefused(error),
		queryFn: async ({ signal }) => (await client.listRepositoryRequests(orgId, projectId, sessionId ? { sessionId } : undefined, { signal })).repositoryRequests,
	});
	const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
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
			.filter((request) => request.status === "pending" || seen.has(request.id))
			.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
		[data, enabled, seen],
	);
	const dismiss = (requestId: string) => setSeen((current) => new Set([...current].filter((id) => id !== requestId)));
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

export function useDecideRepositoryRequest(request: CloudCpRepositoryRequest, orgId: string) {
	const { client, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const refresh = () => queryClient.invalidateQueries({ queryKey: repositoryRequestsQueryKey(baseUrl, userId, orgId, request.projectId) });
	const decide = useMutation({
		mutationFn: (decision: "approve" | "decline") => decision === "approve"
			? client.approveRepositoryRequest(orgId, request.id)
			: client.declineRepositoryRequest(orgId, request.id),
		onSettled: refresh,
	});
	return { decide, refresh };
}

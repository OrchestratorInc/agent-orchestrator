import { useQueryClient, type Query } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudSessionStartRequestInFlight, useCloudWorkspaceReady } from "../hooks/useCloudWorkspaceReady";
import { workspaceErrorCode } from "../hooks/useSessionWorkspaceFiles";
import { cloudLifecycleStage, resumeCloudSession } from "../lib/cloud-lifecycle";
import { planHoldsOpenWake } from "../lib/cloud-plan-pause";
import { cloudHostId } from "../lib/hosts";
import type { WorkspaceSession } from "../types/workspace";
import { RetryButton } from "./WorkspaceDiffView";

function refusedWhilePaused(query: Query): boolean {
	const error = query.state.error ?? query.state.fetchFailureReason;
	const cause = error?.cause as { code?: string } | undefined;
	return ["SESSION_PAUSED", "WORKER_UNAVAILABLE"].includes(workspaceErrorCode(error) ?? cause?.code ?? "");
}

/** The file list and a tree's root are not requested while paused, so they wait without an error. */
function heldBackWhilePaused({ queryKey, state }: Query): boolean {
	if (state.status !== "pending") return false;
	const [name, , , first, second] = queryKey;
	return name === "session-workspace-files" || (name === "session-workspace-tree" && first === "") || (name === "session-snapshot-tree" && second === "");
}

/** Shown reads with nothing cached wake a paused Cloud session, once per pause. `path` limits it to one open file. */
export function CloudFilesWake({ path, session, shown }: { path?: string; session: WorkspaceSession; shown: boolean }) {
	const { baseUrl, client, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const orgId = session.cloud?.orgId;
	const hostId = orgId ? cloudHostId(orgId) : undefined;
	const paused = cloudLifecycleStage(session) === "paused" && !planHoldsOpenWake(session.cloud);
	const workspaceReady = useCloudWorkspaceReady(session);
	const waking = useCloudSessionStartRequestInFlight(orgId, session.id);
	const wokeRef = useRef(false);
	const attemptRef = useRef(0);
	const [failure, setFailure] = useState<string>();
	const ownsQuery = useCallback(
		({ queryKey }: Query) => queryKey[1] === hostId && queryKey[2] === session.id && (path === undefined || queryKey.includes(path)),
		[hostId, path, session.id],
	);
	const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe(notify), [queryClient]);
	const needsFiles = useSyncExternalStore(subscribe, () => paused && shown && queryClient.getQueryCache().getAll().some((query) => {
		if (query.state.data !== undefined || query.getObserversCount() === 0 || !ownsQuery(query)) return false;
		return refusedWhilePaused(query) || heldBackWhilePaused(query);
	}));
	const wake = useCallback(() => {
		if (!orgId) return;
		wokeRef.current = true;
		setFailure(undefined);
		const attempt = ++attemptRef.current;
		void resumeCloudSession(client, orgId, session.id, { baseUrl, userId }).catch((error: unknown) => {
			if (attempt === attemptRef.current) setFailure(error instanceof Error ? error.message : String(error));
		});
	}, [baseUrl, client, orgId, session.id, userId]);
	useEffect(() => {
		if (needsFiles && !wokeRef.current) wake();
	}, [needsFiles, wake]);
	useEffect(() => {
		if (paused) return;
		wokeRef.current = false;
		attemptRef.current += 1;
		setFailure(undefined);
	}, [paused]);
	useEffect(() => {
		if (!workspaceReady) return;
		void queryClient.invalidateQueries({ predicate: (query) => ownsQuery(query) && refusedWhilePaused(query) }, { cancelRefetch: false });
	}, [ownsQuery, queryClient, workspaceReady]);

	if (!paused || !failure) return null;
	return (
		<div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5 text-xs text-muted-foreground" role="alert">
			<p className="min-w-0 flex-1">{failure}</p>
			<RetryButton disabled={waking} onClick={wake} />
		</div>
	);
}

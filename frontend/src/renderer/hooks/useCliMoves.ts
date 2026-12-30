import { useEffect, useRef } from "react";
import type { components } from "../../api/schema";
import { apiClient, getApiBaseUrl, hasTrustedApiBaseUrl, mediaBaseUrl, reportingFetch } from "../lib/api-client";
import { useCloudSuggestionsStore, type BatchMoveRequest } from "../lib/cloud-suggestions/store";
import { CLOUD_PROJECT_KIND, isOrchestratorSession, type WorkspaceSummary } from "../types/workspace";
import { useCloudOrg } from "./useCloudOrg";
import { useWorkspaceQuery } from "./useWorkspaceQuery";

type CliMove = components["schemas"]["CloudMoveRequest"];
export type CliMoveStatus = components["schemas"]["CloudMoveStatus"];

export const MOVE_CANCELLED = "MOVE_CANCELLED";
const RETRY_MS = 2_000;

export async function reportCliMove(cli: BatchMoveRequest["cli"], status: CliMoveStatus): Promise<void> {
	if (!cli) return;
	await apiClient.PUT("/api/v1/desktop/cloud-moves/{moveId}/status", { params: { path: { moveId: cli.id } }, body: status }).catch(() => undefined);
}

export function closeCliMove(id: string) {
	useCloudSuggestionsStore.setState((state) => (state.cliMove?.cli?.id === id ? { cliMove: undefined } : state));
}

function batchRequest(move: CliMove, workspaces: readonly WorkspaceSummary[]): BatchMoveRequest {
	const { cloudOrgId, subject } = move;
	const side = workspaces.filter((workspace) => !workspace.hostId && (workspace.kind === CLOUD_PROJECT_KIND) === Boolean(cloudOrgId));
	const orchestrator = subject.kind === "session" ? side.flatMap((workspace) => workspace.sessions).find((session) => session.id === subject.id && isOrchestratorSession(session)) : undefined;
	const projectId = subject.kind === "project" ? subject.id : orchestrator?.workspaceId;
	return {
		sessionIds: projectId ? [] : [subject.id],
		...(projectId ? { project: { id: projectId, name: side.find((workspace) => workspace.id === projectId)?.name ?? projectId, cloudOrgId } } : {}),
		cli: { id: move.id, cloudOrgId, projectId: move.projectId, waitForSessionId: move.waitForSessionId },
		surface: "session_header",
	};
}

/** Takes the moves `ao session move` and `ao project move` hand to this app, which is signed in to Orchestrator Cloud. */
export function useCliMoves() {
	const { org } = useCloudOrg();
	const signedIn = org !== undefined;
	const { data } = useWorkspaceQuery();
	const workspaces = useRef(data);
	useEffect(() => {
		workspaces.current = data;
	});
	useEffect(() => {
		const closed = new AbortController();
		const { signal } = closed;
		const poll = async () => {
			while (!signal.aborted) {
				const work = !hasTrustedApiBaseUrl() ? undefined : await apiClient.POST("/api/v1/desktop/cloud-moves/next", {
					// Waits on the daemon for up to 25 s, so it stays off the connections other requests share.
					baseUrl: mediaBaseUrl(getApiBaseUrl()),
					fetch: reportingFetch,
					body: { signedIn, running: useCloudSuggestionsStore.getState().cliMove?.cli?.id },
					signal,
				}).then((answer) => answer.data, () => undefined);
				if (signal.aborted) return;
				if (!work) {
					await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
				} else if (work.move) {
					useCloudSuggestionsStore.setState({ cliMove: batchRequest(work.move, workspaces.current ?? []) });
				} else if (work.cancel) {
					const { cliMove } = useCloudSuggestionsStore.getState();
					if (cliMove?.cli?.id === work.cancel) useCloudSuggestionsStore.setState({ cliMove: { ...cliMove, cli: { ...cliMove.cli, cancelled: true } } });
				}
			}
		};
		void poll();
		return () => closed.abort();
	}, [signedIn]);
}

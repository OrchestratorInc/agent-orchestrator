import { useEffect, useRef } from "react";
import type { components } from "../../api/schema";
import { apiClient, getApiBaseUrl, hasTrustedApiBaseUrl, mediaBaseUrl, reportingFetch } from "../lib/api-client";
import { useCloudSuggestionsStore, type BatchMoveRequest } from "../lib/cloud-suggestions/store";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../types/workspace";
import { useCloudOrg } from "./useCloudOrg";
import { useWorkspaceQuery } from "./useWorkspaceQuery";

type CliMove = components["schemas"]["CloudMoveRequest"];
export type CliMoveStatus = components["schemas"]["CloudMoveStatus"];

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
	const workspace = workspaces.find((candidate) => candidate.id === subject.id && !candidate.hostId && (candidate.kind === CLOUD_PROJECT_KIND) === Boolean(cloudOrgId));
	return {
		...(subject.kind === "session" ? { sessionIds: [subject.id] } : { sessionIds: [], project: { id: subject.id, name: workspace?.name ?? subject.id, cloudOrgId } }),
		cli: { id: move.id, cloudOrgId, projectId: move.projectId, waitForSessionId: move.waitForSessionId },
		surface: "session_header",
	};
}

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
					const cliMove = batchRequest(work.move, workspaces.current ?? []);
					if (useCloudSuggestionsStore.getState().batchMove || useUiStore.getState().moveSessionTarget) {
						await reportCliMove(cliMove.cli, { state: "failed", moved: 0, total: 0, code: "CLOUD_MOVE_RUNNING", error: "A move is open in the Orchestrator app. Finish or close it, then run this again." });
					} else useCloudSuggestionsStore.setState({ cliMove });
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

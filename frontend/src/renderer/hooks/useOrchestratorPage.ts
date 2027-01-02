import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { orchestratorModeSnapshot } from "../lib/orchestrator-mode-snapshot";
import { orchestratorPageOf } from "../lib/orchestrator-page";
import { useUiStore, type WorkspaceFileOpenRequest } from "../stores/ui-store";
import { useSettings } from "./useSettings";
import { useRemoteHostWorkspacesQuery, useWorkspaceQuery } from "./useWorkspaceQuery";

/**
 * On a session route: leaves for the orchestrator's V2 page when the session is
 * one, replacing the history entry so Back does not return here. It covers what
 * the route's beforeLoad could not know yet: a Cloud project, a link opened at
 * launch, a switch to V2, or an orchestrator that just left its terminal.
 * `hidden` while it is leaving a session page not drawn yet, so it never is.
 * One already drawn stays up until the navigation goes through: it holds the
 * prompts about unsaved edits and drafts. `heldFileRequest` is the file that was
 * asked for as it began to leave, which that page must leave for the V2 page;
 * later requests are its own, as its user may choose to stay.
 */
export function useOrchestratorPage({ projectId, sessionId, hostId }: { projectId?: string; sessionId?: string; hostId?: string }): { hidden: boolean; heldFileRequest: WorkspaceFileOpenRequest | null } {
	const navigate = useNavigate();
	const { settings, isLoading } = useSettings();
	const local = useWorkspaceQuery({ enabled: !hostId });
	const remote = useRemoteHostWorkspacesQuery(hostId ?? "", { enabled: Boolean(hostId) });
	const scope = useRouterState({
		select: (state) => {
			const linked = state.location.state?.linkedSession;
			return linked && linked.sessionId === sessionId && linked.projectId === projectId ? linked.scope : undefined;
		},
	});
	const terminal = useRouterState({ select: (state) => state.location.state?.orchestratorTerminal === true });
	// Before the settings are read, the mode last seen holds the page back; only the real one moves it.
	const mode = settings ? settings.orchestratorMode : isLoading ? orchestratorModeSnapshot() : undefined;
	const target = sessionId
		? orchestratorPageOf({ projectId, sessionId, hostId, scope, terminal }, hostId ? remote.data : local.data, mode === "v2" ? "v2" : "v1")
		: undefined;
	const orchestratorId = target?.params.orchestratorId;
	const ready = settings !== undefined;
	useEffect(() => {
		if (!orchestratorId || !ready) return;
		void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId }, search: hostId ? { host: hostId } : {}, replace: true });
	}, [hostId, navigate, orchestratorId, ready]);
	const page = sessionId ? `${hostId ?? ""}:${projectId ?? ""}:${sessionId}` : "";
	const [drawnPage, setDrawnPage] = useState("");
	if (!target && drawnPage !== page) setDrawnPage(page);
	const [leaving, setLeaving] = useState<{ page: string; fileRequest: WorkspaceFileOpenRequest | null }>();
	if (target && leaving?.page !== page) setLeaving({ page, fileRequest: useUiStore.getState().workspaceFileOpenRequest });
	else if (!target && leaving) setLeaving(undefined);
	return { hidden: target !== undefined && drawnPage !== page, heldFileRequest: leaving?.fileRequest ?? null };
}

import { createFileRoute, Navigate, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { KeepRecentAlive } from "../components/KeepRecentAlive";
import { PageTopbarTrailingScope } from "../components/PageTopbar";
import { ProjectBotView, useProjectWorkspace } from "../components/projectbots/ProjectBotView";
import { useOrchestratorHome } from "../hooks/useOrchestratorPlaces";
import { useSettings } from "../hooks/useSettings";
import { sessionUiKey } from "../lib/hosts";
import { recordProjectOpened } from "../lib/project-history";

type OrchestratorSearch = { panel?: boolean; host?: string };

export const Route = createFileRoute("/_shell/orchestrators/$orchestratorId")({
	// ?panel=true opens the page with its right panel; ?host= names the
	// self-hosted host the orchestrator's project lives on.
	validateSearch: (search: Record<string, unknown>): OrchestratorSearch => ({
		...(search.panel === true || search.panel === "true" ? { panel: true } : {}),
		...(typeof search.host === "string" && search.host ? { host: search.host } : {}),
	}),
	component: OrchestratorRoute,
});

/** An Orchestrator V2 orchestrator's page; orchestratorId is its project's id. */
function OrchestratorRoute() {
	const { orchestratorId } = Route.useParams();
	const { panel, host } = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const { settings } = useSettings();
	const onPanelOpenChange = (open: boolean) => void navigate({ search: { ...(open ? { panel: true } : {}), ...(host ? { host } : {}) }, replace: true });
	const { workspace, loading } = useProjectWorkspace(orchestratorId, host);
	const { key } = useOrchestratorHome(workspace);
	useEffect(() => {
		if (!host) recordProjectOpened(orchestratorId);
	}, [host, orchestratorId]);
	if (!settings) return null;
	// Back in V1, a link to an orchestrator opens its project, unless it is a
	// Cloud one its creator switched to V2 for everyone.
	if (settings.orchestratorMode !== "v2" && workspace?.cloudOrchestratorMode !== "v2") {
		if (loading) return null;
		return host
			? <Navigate to="/host/$hostId/project/$projectId" params={{ hostId: host, projectId: orchestratorId }} replace />
			: <Navigate to="/projects/$projectId" params={{ projectId: orchestratorId }} replace />;
	}
	// One view per orchestrator: kept one per place, the place it moved back to would first show the chat it left there.
	return (
		<KeepRecentAlive activeKey={key ?? sessionUiKey(orchestratorId, host)}>
			<PageTopbarTrailingScope>
				<ProjectBotView projectId={orchestratorId} hostId={host} panelOpen={Boolean(panel)} onPanelOpenChange={onPanelOpenChange} />
			</PageTopbarTrailingScope>
		</KeepRecentAlive>
	);
}

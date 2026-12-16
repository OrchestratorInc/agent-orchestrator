import { createFileRoute, Navigate, useNavigate } from "@tanstack/react-router";
import { ProjectBotView } from "../components/projectbots/ProjectBotView";
import { useSettings } from "../hooks/useSettings";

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
	if (!settings) return null;
	// Back in V1, a link to an orchestrator opens its project.
	if (settings.orchestratorMode !== "v2") {
		return host
			? <Navigate to="/host/$hostId/project/$projectId" params={{ hostId: host, projectId: orchestratorId }} replace />
			: <Navigate to="/projects/$projectId" params={{ projectId: orchestratorId }} replace />;
	}
	return <ProjectBotView projectId={orchestratorId} hostId={host} panelOpen={Boolean(panel)} onPanelOpenChange={onPanelOpenChange} />;
}

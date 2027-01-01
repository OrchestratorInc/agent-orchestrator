import { createFileRoute } from "@tanstack/react-router";
import { SessionView } from "../components/SessionView";
import { useOrchestratorPage } from "../hooks/useOrchestratorPage";
import { refKey } from "../lib/hosts";
import { redirectToOrchestratorPage } from "../lib/orchestrator-page";

export const Route = createFileRoute("/_shell/host/$hostId/project/$projectId_/session/$sessionId")({
	beforeLoad: ({ context, params, location }) => redirectToOrchestratorPage(context.queryClient, params, location.state),
	component: HostProjectSessionRoute,
});

function HostProjectSessionRoute() {
	const { hostId, projectId, sessionId } = Route.useParams();
	if (useOrchestratorPage({ hostId, projectId, sessionId })) return null;
	return <SessionView key={refKey({ host: hostId, id: sessionId })} hostId={hostId} projectId={projectId} sessionId={sessionId} />;
}

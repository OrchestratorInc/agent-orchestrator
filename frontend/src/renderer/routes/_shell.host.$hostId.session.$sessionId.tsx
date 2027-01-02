import { createFileRoute } from "@tanstack/react-router";
import { SessionView } from "../components/SessionView";
import { useOrchestratorPage } from "../hooks/useOrchestratorPage";
import { refKey } from "../lib/hosts";
import { redirectToOrchestratorPage } from "../lib/orchestrator-page";

export const Route = createFileRoute("/_shell/host/$hostId/session/$sessionId")({
	beforeLoad: ({ context, params, location }) => redirectToOrchestratorPage(context.queryClient, params, location.state),
	component: HostSessionRoute,
});

function HostSessionRoute() {
	const { hostId, sessionId } = Route.useParams();
	const { hidden, heldFileRequest } = useOrchestratorPage({ hostId, sessionId });
	if (hidden) return null;
	return <SessionView key={refKey({ host: hostId, id: sessionId })} hostId={hostId} sessionId={sessionId} heldFileRequest={heldFileRequest} />;
}

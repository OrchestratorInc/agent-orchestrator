import { createFileRoute, Navigate } from "@tanstack/react-router";
import { NewOrchestratorOnboarding } from "../components/projectbots/NewOrchestratorOnboarding";
import { useSettings } from "../hooks/useSettings";

export const Route = createFileRoute("/_shell/orchestrators/new")({
	component: NewOrchestratorRoute,
});

/** Orchestrator V2's New orchestrator onboarding; in V1 there are no orchestrators to add. */
function NewOrchestratorRoute() {
	const { settings } = useSettings();
	if (!settings) return null;
	if (settings.orchestratorMode !== "v2") return <Navigate to="/" replace />;
	return <NewOrchestratorOnboarding />;
}

import { createFileRoute, Navigate } from "@tanstack/react-router";
import { NewOrchestratorOnboarding, type NewOrchestratorReturn } from "../components/projectbots/NewOrchestratorOnboarding";
import { useSettings } from "../hooks/useSettings";

export const Route = createFileRoute("/_shell/orchestrators/new")({
	// Back from a new orchestrator's repos page returns to the placement step with its name and look.
	validateSearch: (search: Record<string, unknown>): NewOrchestratorReturn => ({
		...(search.step === "where" ? { step: "where" as const } : {}),
		...(typeof search.name === "string" ? { name: search.name } : {}),
		...(typeof search.look === "string" ? { look: search.look } : {}),
	}),
	component: NewOrchestratorRoute,
});

/** Orchestrator V2's New orchestrator onboarding; in V1 there are no orchestrators to add. */
function NewOrchestratorRoute() {
	const { settings } = useSettings();
	const back = Route.useSearch();
	if (!settings) return null;
	if (settings.orchestratorMode !== "v2") return <Navigate to="/" replace />;
	// Keyed so a second Back lands on a fresh page with that orchestrator's name and look.
	return <NewOrchestratorOnboarding key={JSON.stringify(back)} back={back} />;
}

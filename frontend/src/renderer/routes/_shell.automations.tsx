import { createFileRoute } from "@tanstack/react-router";
import { AutomationsView } from "../components/AutomationsView";

type AutomationsSearch = { automation?: string };

export const Route = createFileRoute("/_shell/automations")({
	validateSearch: (search: Record<string, unknown>): AutomationsSearch => ({
		automation: typeof search.automation === "string" && search.automation ? search.automation : undefined,
	}),
	component: AutomationsRoute,
});

function AutomationsRoute() {
	const { automation } = Route.useSearch();
	// Keyed by the requested automation: a link to another one while Automations is open opens it.
	return <AutomationsView key={automation ?? ""} initialAutomationId={automation} />;
}

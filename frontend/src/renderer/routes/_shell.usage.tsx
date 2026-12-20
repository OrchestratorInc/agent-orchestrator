import { createFileRoute } from "@tanstack/react-router";
import { UsageView, type UsageScope, type UsageTab } from "../components/usage/UsageView";

type UsageSearch = { scope?: UsageScope; view?: UsageTab };

export const Route = createFileRoute("/_shell/usage")({
	validateSearch: (search: Record<string, unknown>): UsageSearch => ({
		scope: search.scope === "local" || search.scope === "cloud" ? search.scope : undefined,
		view: search.view === "spend" || search.view === "limits" || search.view === "aoCloud" ? search.view : undefined,
	}),
	component: UsageRoute,
});

function UsageRoute() {
	const { scope, view } = Route.useSearch();
	// Keyed by the requested view: a link to another view while Usage is open reopens it there.
	return <UsageView key={`${scope ?? ""}:${view ?? ""}`} initialScope={scope} initialView={view} />;
}

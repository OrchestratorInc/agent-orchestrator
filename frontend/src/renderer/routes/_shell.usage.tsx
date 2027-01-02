import { createFileRoute, useRouterState } from "@tanstack/react-router";
import { UsageView, type UsageScope, type UsageTab } from "../components/usage/UsageView";

type UsageSearch = { host?: string; scope?: UsageScope; view?: UsageTab };

export const Route = createFileRoute("/_shell/usage")({
	validateSearch: (search: Record<string, unknown>): UsageSearch => ({
		host: typeof search.host === "string" && search.host ? search.host : undefined,
		scope: search.scope === "local" || search.scope === "cloud" ? search.scope : undefined,
		view: search.view === "spend" || search.view === "limits" || search.view === "aoCloud" ? search.view : undefined,
	}),
	component: UsageRoute,
});

function UsageRoute() {
	const { host, scope, view } = Route.useSearch();
	const entry = useRouterState({ select: (state) => state.location.state.__TSR_key });
	// Keyed by the requested view and history entry: each link to a view, even the one open, reopens it there.
	return <UsageView key={host || scope || view ? `${host ?? ""}:${scope ?? ""}:${view ?? ""}:${entry ?? ""}` : ""} initialHostId={host} initialScope={scope} initialView={view} />;
}

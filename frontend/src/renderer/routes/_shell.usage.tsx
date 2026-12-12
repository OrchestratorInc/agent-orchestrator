import { createFileRoute } from "@tanstack/react-router";
import { UsageView } from "../components/usage/UsageView";

type UsageSearch = { view?: "aoCloud" };

export const Route = createFileRoute("/_shell/usage")({
	validateSearch: (search: Record<string, unknown>): UsageSearch => (search.view === "aoCloud" ? { view: "aoCloud" } : {}),
	component: UsageRoute,
});

function UsageRoute() {
	const { view } = Route.useSearch();
	return <UsageView key={view ?? ""} initialView={view} />;
}

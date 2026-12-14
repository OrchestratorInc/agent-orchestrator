import { createFileRoute } from "@tanstack/react-router";
import { TeamView } from "../components/TeamView";

export type TeamsSearch = {
	project?: string;
	host?: string;
	tab?: "threads" | "missions" | "planning" | "agents" | "org";
	/** Focus the new-thread composer on arrival. */
	compose?: boolean;
};

const TABS = new Set(["threads", "missions", "planning", "agents", "org"]);

export const Route = createFileRoute("/_shell/teams")({
	component: TeamView,
	validateSearch: (search: Record<string, unknown>): TeamsSearch => ({
		...(typeof search.project === "string" && search.project ? { project: search.project } : {}),
		...(typeof search.host === "string" && search.host ? { host: search.host } : {}),
		...(typeof search.tab === "string" && TABS.has(search.tab) ? { tab: search.tab as TeamsSearch["tab"] } : {}),
		...(search.compose === true || search.compose === "true" ? { compose: true } : {}),
	}),
});

import { createFileRoute } from "@tanstack/react-router";
import { NewChatPage } from "../components/NewChatPage";
import { WebNewChatStart } from "../components/WebNewChatStart";
import { isWebApp } from "../lib/web-app";
import { useUiStore } from "../stores/ui-store";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";

type NewChatSearch = { project?: string; host?: string; report?: boolean };

export function validateNewChatSearch(search: Record<string, unknown>): NewChatSearch {
	return {
		project: typeof search.project === "string" && search.project ? search.project : undefined,
		host: typeof search.host === "string" && search.host ? search.host : undefined,
		report: search.report === true ? true : undefined,
	};
}

export const Route = createFileRoute("/_shell/new")({
	validateSearch: validateNewChatSearch,
	component: NewChatRoute,
});

function NewChatRoute() {
	const { project, host, report } = Route.useSearch();
	const pageKey = useUiStore((state) => state.newChatPageKey);
	if (isWebApp && !project && !host) return <WebNewChatStart to="/new" />;
	// Keyed by host: picks made for one machine never carry over to another.
	return <NewChatPage key={`${host ?? "local"}:${pageKey}`} projectId={project ?? STANDALONE_WORKSPACE_ID} hostId={host} report={report} />;
}

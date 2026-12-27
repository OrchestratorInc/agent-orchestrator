import { createFileRoute } from "@tanstack/react-router";
import { NewChatPage } from "../components/NewChatPage";
import { WebNewChatStart } from "../components/WebNewChatStart";
import { isWebApp } from "../lib/web-app";
import { useUiStore } from "../stores/ui-store";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { validateNewChatSearch } from "./_shell.new";

// Home is the New session page with the recent orchestrators under its composer.
export const Route = createFileRoute("/_shell/")({
	validateSearch: validateNewChatSearch,
	component: HomeRoute,
});

function HomeRoute() {
	const { project, host, report } = Route.useSearch();
	const pageKey = useUiStore((state) => state.newChatPageKey);
	if (isWebApp && !project && !host) return <WebNewChatStart to="/" />;
	return <NewChatPage key={`home:${host ?? "local"}:${pageKey}`} home projectId={project ?? STANDALONE_WORKSPACE_ID} hostId={host} report={report} />;
}

import { createFileRoute } from "@tanstack/react-router";
import { SessionsBoard } from "../components/SessionsBoard";

export const Route = createFileRoute("/_shell/projects/$projectId")({
	validateSearch: (search: Record<string, unknown>): { cloud?: boolean } =>
		typeof search.cloud === "boolean" ? { cloud: search.cloud } : {},
	component: ProjectBoardRoute,
});

function ProjectBoardRoute() {
	const { projectId } = Route.useParams();
	const { cloud } = Route.useSearch();
	return <SessionsBoard key={JSON.stringify([projectId, cloud])} projectId={projectId} cloudScope={cloud} />;
}

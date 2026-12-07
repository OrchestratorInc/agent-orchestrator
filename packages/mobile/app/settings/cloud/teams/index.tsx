import { TeamsScreen } from "../../../../lib/cloud/TeamsScreen";

export { RouteErrorBoundary as ErrorBoundary } from "../../../../lib/RouteErrorBoundary";

/** Orchestrator Cloud › Teams: the workspace's teams, opened from the Cloud page. */
export default function TeamsRoute() {
	return <TeamsScreen />;
}

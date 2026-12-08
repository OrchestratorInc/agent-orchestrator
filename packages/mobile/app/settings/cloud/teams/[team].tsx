import { useLocalSearchParams } from "expo-router";
import { TeamScreen } from "../../../../lib/cloud/TeamScreen";

export { RouteErrorBoundary as ErrorBoundary } from "../../../../lib/RouteErrorBoundary";

/** One team's page: its name, its people, what's shared with it, Leave and Delete team. `org` opens a team from another workspace. */
export default function TeamRoute() {
	const { team, org } = useLocalSearchParams<{ team: string; org?: string }>();
	return <TeamScreen teamId={String(team ?? "")} externalOrgId={org ? String(org) : undefined} />;
}

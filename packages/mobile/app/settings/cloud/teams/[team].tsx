import { useLocalSearchParams } from "expo-router";
import { TeamScreen } from "../../../../lib/cloud/TeamScreen";

export { RouteErrorBoundary as ErrorBoundary } from "../../../../lib/RouteErrorBoundary";

/** One team's page: its name, its people, and Delete team. */
export default function TeamRoute() {
	const { team } = useLocalSearchParams<{ team: string }>();
	return <TeamScreen teamId={String(team ?? "")} />;
}

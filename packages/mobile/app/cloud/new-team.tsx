import { useLocalSearchParams } from "expo-router";
import { NewTeamScreen } from "../../lib/cloud/NewTeamScreen";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/** A new team, from "New team…" under the Share page's people field. */
export default function NewTeamRoute() {
	const { orgId, request } = useLocalSearchParams<{ orgId: string; request?: string }>();
	return <NewTeamScreen orgId={String(orgId ?? "")} requestId={request ? String(request) : undefined} />;
}

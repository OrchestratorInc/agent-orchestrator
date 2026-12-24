import { useLocalSearchParams } from "expo-router";
import { ShareSessionScreen } from "../../lib/cloud/ShareSessionScreen";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/**
 * Share a Cloud session of one's own, from its ⋯ menu: people and teams, and
 * link access. The session's menu offers it only where it may be shared.
 */
export default function ShareSessionRoute() {
	const { sessionId, orgId, projectId, title } = useLocalSearchParams<{ sessionId: string; orgId: string; projectId: string; title?: string }>();
	return <ShareSessionScreen sessionId={String(sessionId ?? "")} orgId={String(orgId ?? "")} projectId={String(projectId ?? "")} sessionTitle={title} />;
}

import { useLocalSearchParams } from "expo-router";
import { saveLookInOrder } from "../../lib/orchestrator/lookSaves";
import { OrchestratorLookSheet } from "../../lib/orchestrator/OrchestratorLookSheet";
import { useOrchestratorTarget } from "../../lib/orchestrator/useOrchestratorTarget";
import { EmptyState } from "../../lib/ui";

/** An orchestrator's look and name, from its details. */
export default function OrchestratorLookRoute() {
	const { projectId, hostId } = useLocalSearchParams<{ projectId: string; hostId: string }>();
	const { backend, presentation, readOnly, refresh } = useOrchestratorTarget(projectId, hostId);
	if (!backend || !presentation || readOnly) return <EmptyState icon="unplug" title="This orchestrator isn't available" />;
	return (
		<OrchestratorLookSheet
			name={presentation.name}
			look={presentation.look}
			character={presentation.character}
			save={(change) => saveLookInOrder(`${hostId}/${projectId}`, change, async (due) => {
				await backend.saveIdentity(projectId, due);
				refresh();
			})}
		/>
	);
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

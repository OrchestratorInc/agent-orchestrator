import { useRouter } from "expo-router";
import { backOr } from "../../lib/backNavigation";
import { OrchestratorIntroSheet } from "../../lib/orchestrator/OrchestratorIntroSheet";

/** The one-time sheet saying what changed about the orchestrators (lib/orchestrator/intro). */
export default function OrchestratorIntroRoute() {
	const router = useRouter();
	return <OrchestratorIntroSheet onDone={() => backOr(router, "/")} />;
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

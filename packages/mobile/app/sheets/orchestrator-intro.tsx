import { useRouter } from "expo-router";
import { backOr } from "../../lib/backNavigation";
import { OrchestratorIntroSheet } from "../../lib/orchestrator/OrchestratorIntroSheet";
import { setOrchestratorV2 } from "../../lib/orchestrator/v2Setting";

/** Asks before Orchestrator V2 turns on, for the one-time offer and the Settings switch alike. */
export default function OrchestratorIntroRoute() {
	const router = useRouter();
	const close = () => backOr(router, "/");
	return (
		<OrchestratorIntroSheet
			onTurnOn={async () => {
				await setOrchestratorV2(true);
				close();
			}}
			onNotNow={close}
		/>
	);
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

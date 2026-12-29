import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { backOr } from "../../lib/backNavigation";
import { OrchestratorIntroSheet } from "../../lib/orchestrator/OrchestratorIntroSheet";
import { setOrchestratorV2 } from "../../lib/orchestrator/v2Setting";
import { trackOrchestratorV2Intro } from "../../lib/telemetry/runtime";

/** Asks before Orchestrator V2 turns on, for the one-time offer and the Settings switch alike. */
export default function OrchestratorIntroRoute() {
	const router = useRouter();
	const openedFrom = useLocalSearchParams<{ from?: string }>().from === "settings" ? "settings" : "offer";
	const answered = useRef(false);
	const close = () => {
		answered.current = true;
		backOr(router, "/");
	};
	useEffect(() => {
		trackOrchestratorV2Intro("shown", openedFrom);
		// Swiped away, or left with the back button.
		return () => { if (!answered.current) trackOrchestratorV2Intro("dismissed", openedFrom); };
	}, [openedFrom]);
	return (
		<OrchestratorIntroSheet
			onTurnOn={async () => {
				trackOrchestratorV2Intro("turn_on", openedFrom);
				await setOrchestratorV2(true);
				close();
			}}
			onNotNow={() => {
				trackOrchestratorV2Intro("not_now", openedFrom);
				close();
			}}
		/>
	);
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

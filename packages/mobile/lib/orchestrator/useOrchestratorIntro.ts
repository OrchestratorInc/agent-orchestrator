import { usePathname, useRouter } from "expo-router";
import { useEffect } from "react";
import { boardTabs } from "../board-tabs";
import { useExperiment } from "../experiments/store";
import { useOrchestratorModes } from "../orchestratorMode";
import { useAppSelector } from "../store";
import { claimOrchestratorIntro } from "./intro";
import { ORCHESTRATOR_V2_EXPERIMENT } from "./useOrchestratorPresentation";

/** Long enough for the board to settle after launch, so the sheet never lands mid-transition. */
const INTRO_DELAY_MS = 800;

/**
 * Opens the one-time intro sheet over the board the first time a connected
 * machine or Cloud runs Orchestrator V2 with the experiment on. Only from a tab's own
 * page, never over a session or a sheet opened by a link.
 */
export function useOrchestratorIntro(): void {
	const router = useRouter();
	const pathname = usePathname();
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const modeOf = useOrchestratorModes();
	const openHosts = useAppSelector((state) => (state.hostStates ?? []).filter((host) => host.connection === "open").map((host) => host.hostId).join("\n"));
	const onBoard = boardTabs.some((tab) => tab.href === pathname);
	const inCloud = useAppSelector((state) => (state.cloud?.projects ?? []).some((project) => project.identity));
	const onMachine = openHosts !== "" && openHosts.split("\n").some((hostId) => modeOf(hostId) === "v2");
	const eligible = on && onBoard && (onMachine || inCloud);

	useEffect(() => {
		if (!eligible) return;
		let live = true;
		const timer = setTimeout(() => {
			// Claimed only once the sheet is about to open, so leaving first keeps it for later.
			if (!live) return;
			void claimOrchestratorIntro(() => live).then((first) => {
				if (first && live) router.push("/sheets/orchestrator-intro");
			});
		}, INTRO_DELAY_MS);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [eligible, router]);
}

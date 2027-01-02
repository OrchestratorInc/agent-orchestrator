import { usePathname, useRouter } from "expo-router";
import { useEffect } from "react";
import { boardTabs } from "../board-tabs";
import { useOrchestratorModes } from "../orchestratorMode";
import { useAppSelector } from "../store";
import { claimOrchestratorIntro, markOrchestratorIntroSeen } from "./intro";
import { useOrchestratorV2Choice } from "./v2Setting";

/** Long enough for the board to settle after launch, so the sheet never lands mid-transition. */
const INTRO_DELAY_MS = 800;

/**
 * Offers Orchestrator V2 once, over the board, the first time a connected
 * machine or Cloud runs it: before that, turning it on would change nothing
 * here. Only from a tab's own page, never over a session or a sheet opened by a
 * link. Someone already on V2 is never offered it, nor after turning it off.
 */
export function useOrchestratorIntro(): void {
	const router = useRouter();
	const pathname = usePathname();
	const on = useOrchestratorV2Choice();
	const modeOf = useOrchestratorModes();
	const openHosts = useAppSelector((state) => (state.hostStates ?? []).filter((host) => host.connection === "open").map((host) => host.hostId).join("\n"));
	const onBoard = boardTabs.some((tab) => tab.href === pathname);
	const inCloud = useAppSelector((state) => (state.cloud?.projects ?? []).some((project) => project.identity));
	const onMachine = openHosts !== "" && openHosts.split("\n").some((hostId) => modeOf(hostId) === "v2");
	const eligible = on === false && onBoard && (onMachine || inCloud);

	useEffect(() => {
		if (on) markOrchestratorIntroSeen();
	}, [on]);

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

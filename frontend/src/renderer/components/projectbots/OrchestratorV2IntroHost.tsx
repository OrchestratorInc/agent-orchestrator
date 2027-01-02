import { useEffect } from "react";
import { useSwitchMyCloudProjects } from "../../hooks/useCloudOrchestratorMode";
import { useUpdateOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { useSettings } from "../../hooks/useSettings";
import { OPEN_DIALOG_OR_MENU_SELECTOR } from "../../lib/dom-selectors";
import { usesPreviewWorkspaceData } from "../../lib/preview-mode";
import { skipIntroScreens } from "../../lib/skip-intro-screens";
import { captureRendererEvent } from "../../lib/telemetry";
import { useUiStore } from "../../stores/ui-store";
import { OrchestratorV2Intro } from "./OrchestratorV2Intro";
import { useLeaveSettingsForOrchestrator } from "./ProjectBotsSidebar";

/** How often the offer looks for a clear screen: the first look lets the page settle after launch or setup. */
const OFFER_CHECK_MS = 1_000;

function trackIntro(action: "shown" | "turn_on" | "not_now" | "dismissed", openedFrom: "offer" | "settings") {
	void captureRendererEvent("ao.orchestrators.v2_intro_action", { action, opened_from: openedFrom });
}

/**
 * The one Try Orchestrator V2 pop-up, mounted once by the shell. The switch in
 * Settings opens it every time V2 is turned on there, and it offers itself once
 * to an existing install on V1; a new one starts on V2. V2, the connected hosts
 * and the person's Cloud projects change only once Turn on V2 has saved.
 */
export function OrchestratorV2IntroHost() {
	const openedFrom = useUiStore((state) => state.orchestratorV2Intro);
	const open = useUiStore((state) => state.openOrchestratorV2Intro);
	const close = useUiStore((state) => state.closeOrchestratorV2Intro);
	const seen = useUiStore((state) => state.orchestratorV2OfferSeen);
	const markSeen = useUiStore((state) => state.markOrchestratorV2OfferSeen);
	const mode = useSettings().settings?.orchestratorMode;
	const { save, saving, error, reset } = useUpdateOrchestratorMode();
	// The Cloud projects this person made follow, for everyone in them.
	const switchMine = useSwitchMyCloudProjects();
	const leaveSettings = useLeaveSettingsForOrchestrator();

	const offerDue = useUiStore((state) =>
		state.firstRunOnboardingSettled && !state.firstRunOnboardingOpen && state.archiveOnMergeNoticeSeen && state.settingsModal === null)
		&& mode === "v1" && !seen && openedFrom === null && !usesPreviewWorkspaceData && !skipIntroScreens;
	useEffect(() => {
		if (!offerDue) return;
		const timer = setInterval(() => {
			if (!document.querySelector(OPEN_DIALOG_OR_MENU_SELECTOR)) open("offer");
		}, OFFER_CHECK_MS);
		return () => clearInterval(timer);
	}, [offerDue, open]);

	// Already on, here or from another client: nothing to offer, now or if it is turned off later.
	useEffect(() => {
		if (mode !== "v2" || saving) return;
		if (!seen) markSeen();
		if (openedFrom) close();
	}, [close, markSeen, mode, openedFrom, saving, seen]);

	useEffect(() => {
		if (openedFrom) trackIntro("shown", openedFrom);
	}, [openedFrom]);

	const turnOn = async () => {
		if (!openedFrom) return;
		trackIntro("turn_on", openedFrom);
		if (!(await save("v2"))) return;
		markSeen();
		close();
		switchMine("v2");
		void captureRendererEvent("ao.orchestrators.mode_changed", { from: "v1", to: "v2", source: openedFrom === "offer" ? "intro_offer" : "settings" });
		leaveSettings();
	};
	const leaveOff = (action: "not_now" | "dismissed") => {
		if (openedFrom) trackIntro(action, openedFrom);
		markSeen();
		close();
		reset();
		void captureRendererEvent("ao.orchestrators.mode_changed", { from: "v1", to: "v1", source: "intro_not_now" });
	};

	return <OrchestratorV2Intro open={openedFrom !== null} saving={saving} failed={Boolean(error)} onTurnOn={() => void turnOn()} onNotNow={() => leaveOff("not_now")} onDismiss={() => leaveOff("dismissed")} />;
}

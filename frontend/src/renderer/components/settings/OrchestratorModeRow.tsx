import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type OrchestratorMode, useOrchestratorMode, useOrchestratorModeSupported, useUpdateOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { useSwitchMyCloudProjects } from "../../hooks/useCloudOrchestratorMode";
import { captureRendererEvent, type OrchestratorModeChangeSource } from "../../lib/telemetry";
import { cn } from "../../lib/utils";
import { useLeaveSettingsForOrchestrator } from "../projectbots/ProjectBotsSidebar";
import { OrchestratorV2Intro } from "../projectbots/OrchestratorV2Intro";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";

/**
 * The experimental switch between Orchestrator V1 (projects) and V2 (bots).
 * It only changes what this app shows; every project, repo and session stays
 * as it is, so it can be flipped back at any time. Hidden on a daemon that
 * predates the setting.
 */
export function OrchestratorModeRow() {
	const { t } = useTranslation();
	const supported = useOrchestratorModeSupported();
	const mode = useOrchestratorMode();
	const { save: saveMode, saving, error } = useUpdateOrchestratorMode();
	// The Cloud projects this person made follow the switch, for everyone in them.
	const switchMine = useSwitchMyCloudProjects();
	const save = async (next: OrchestratorMode) => {
		const saved = await saveMode(next);
		if (saved) switchMine(next);
		return saved;
	};
	const reportChange = (from: OrchestratorMode, to: OrchestratorMode, source: OrchestratorModeChangeSource) => {
		void captureRendererEvent("ao.orchestrators.mode_changed", { from, to, source });
	};
	// Turning V2 on changes only this app until the pop-up is answered: the Cloud
	// projects this person made, which everyone in them sees, move only once V2
	// is kept (Got it, or closing the pop-up). Not now never touches them.
	const turnedOn = useRef<Promise<boolean>>(Promise.resolve(false));
	const keepV2 = (source: OrchestratorModeChangeSource) => turnedOn.current.then((saved) => {
		if (saved) {
			switchMine("v2");
			reportChange("v1", "v2", source);
		}
		return saved;
	});
	const toggle = useRef<HTMLButtonElement>(null);
	// Not now saves V1 while the pop-up closes, and the switch is disabled while it saves, so
	// focus cannot come back to it then. It comes back once the save is done.
	const refocus = useRef(false);
	useEffect(() => {
		if (saving || !refocus.current) return;
		refocus.current = false;
		if (document.activeElement === document.body) toggle.current?.focus();
	}, [saving]);
	const [introOpen, setIntroOpen] = useState(false);
	const leaveSettings = useLeaveSettingsForOrchestrator();
	if (!supported) return null;
	return (
		<>
		<SettingsRow
			label={t("settings.orchestratorMode")}
			description={
				<span className={cn(error && "text-error")} role={error ? "alert" : undefined}>
					{error ? t("settings.orchestratorModeSaveFailed") : t("settings.orchestratorModeHint")}
				</span>
			}
		>
			<Switch
				ref={toggle}
				aria-label={t("settings.orchestratorMode")}
				checked={mode === "v2"}
				disabled={saving}
				onCheckedChange={(on) => {
					if (!on) {
						void save("v1").then((saved) => {
							if (saved) reportChange("v2", "v1", "settings");
						});
						return;
					}
					// Turning V2 on shows once what changes.
					turnedOn.current = saveMode("v2");
					setIntroOpen(true);
				}}
			/>
		</SettingsRow>
		<OrchestratorV2Intro
			open={introOpen}
			onOpenChange={(open) => {
				setIntroOpen(open);
				// Escape only closes it, leaving V2 on.
				if (!open) void keepV2("intro_dismissed");
			}}
			// Got it leaves Settings for the orchestrators once V2 is saved; if it did not save, Settings stays to show why.
			onContinue={() => {
				setIntroOpen(false);
				void keepV2("intro_got_it").then((saved) => {
					if (saved) leaveSettings();
				});
			}}
			// Not now turns this app back off once the V2 save settles, so V1 is the one that lands.
			onNotNow={() => {
				setIntroOpen(false);
				void turnedOn.current.then((saved) => {
					if (!saved) return;
					refocus.current = true;
					void saveMode("v1").then((reverted) => {
						if (reverted) reportChange("v1", "v1", "intro_not_now");
					});
				});
			}}
		/>
		</>
	);
}

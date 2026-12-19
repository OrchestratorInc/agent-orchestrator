import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type OrchestratorMode, useOrchestratorMode, useOrchestratorModeSupported, useUpdateOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { useSwitchMyCloudProjects } from "../../hooks/useCloudOrchestratorMode";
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
	const { switchMine, failed: cloudFailed } = useSwitchMyCloudProjects();
	const save = async (next: OrchestratorMode) => {
		const saved = await saveMode(next);
		if (saved) void switchMine(next);
		return saved;
	};
	const update = (next: OrchestratorMode) => void save(next);
	const turnedOn = useRef<Promise<boolean>>(Promise.resolve(false));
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
				<span className={cn((error || cloudFailed) && "text-error")} role={error || cloudFailed ? "alert" : undefined}>
					{error ? t("settings.orchestratorModeSaveFailed") : cloudFailed ? t("settings.orchestratorModeCloudFailed") : t("settings.orchestratorModeHint")}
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
						update("v1");
						return;
					}
					// Turning V2 on shows once what changes.
					turnedOn.current = save("v2");
					setIntroOpen(true);
				}}
			/>
		</SettingsRow>
		<OrchestratorV2Intro
			open={introOpen}
			onOpenChange={setIntroOpen}
			// Got it leaves Settings for the orchestrators once V2 is saved; if it did not save, Settings stays to show why.
			onContinue={() => {
				setIntroOpen(false);
				void turnedOn.current.then((saved) => {
					if (saved) leaveSettings();
				});
			}}
			// Not now turns it back off once the V2 save settles, so V1 is the one that lands.
			onNotNow={() => {
				setIntroOpen(false);
				void turnedOn.current.then((saved) => {
					if (!saved) return;
					refocus.current = true;
					update("v1");
				});
			}}
		/>
		</>
	);
}

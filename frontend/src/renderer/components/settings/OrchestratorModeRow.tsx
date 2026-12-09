import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrchestratorMode, useOrchestratorModeSupported, useUpdateOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { cn } from "../../lib/utils";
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
	const { update, saving, error } = useUpdateOrchestratorMode();
	const [introOpen, setIntroOpen] = useState(false);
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
				aria-label={t("settings.orchestratorMode")}
				checked={mode === "v2"}
				disabled={saving}
				onCheckedChange={(on) => {
					update(on ? "v2" : "v1");
					// Turning V2 on shows once what changes.
					if (on) setIntroOpen(true);
				}}
			/>
		</SettingsRow>
		<OrchestratorV2Intro open={introOpen} onOpenChange={setIntroOpen} />
		</>
	);
}

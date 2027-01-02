import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useOrchestratorMode, useOrchestratorModeSupported, useUpdateOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { useSwitchMyCloudProjects } from "../../hooks/useCloudOrchestratorMode";
import { captureRendererEvent } from "../../lib/telemetry";
import { useUiStore } from "../../stores/ui-store";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/**
 * The switch between Orchestrator V1 (projects) and V2 (bots). New installs start on V2.
 * Turning it on only opens the Try Orchestrator V2 pop-up, which does the rest;
 * turning it off saves at once. Hidden on a daemon that predates the setting.
 */
export function OrchestratorModeSection() {
	const { t } = useTranslation();
	const supported = useOrchestratorModeSupported();
	const mode = useOrchestratorMode();
	const { save, saving, error } = useUpdateOrchestratorMode();
	const openIntro = useUiStore((state) => state.openOrchestratorV2Intro);
	// The Cloud projects this person made follow the switch, for everyone in them.
	const switchMine = useSwitchMyCloudProjects();
	const toggle = useRef<HTMLButtonElement>(null);
	// The switch is disabled while it saves, which drops its focus; it comes back once the save is done.
	const refocus = useRef(false);
	useEffect(() => {
		if (saving || !refocus.current) return;
		refocus.current = false;
		if (document.activeElement === document.body) toggle.current?.focus();
	}, [saving]);
	if (!supported) return null;
	const turnOff = async () => {
		refocus.current = true;
		if (!(await save("v1"))) return;
		switchMine("v1");
		void captureRendererEvent("ao.orchestrators.mode_changed", { from: "v2", to: "v1", source: "settings" });
	};
	return (
		<SettingsSection title={t("settings.orchestratorMode")} titleHidden grouped>
			<SettingsRow
				label={t("settings.orchestratorMode")}
				description={error ? <span className="text-error" role="alert">{t("settings.orchestratorModeSaveFailed")}</span> : undefined}
			>
				<Switch
					ref={toggle}
					aria-label={t("settings.orchestratorMode")}
					checked={mode === "v2"}
					disabled={saving}
					onCheckedChange={(on) => (on ? openIntro("settings") : void turnOff())}
				/>
			</SettingsRow>
		</SettingsSection>
	);
}

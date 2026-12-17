import { useId } from "react";
import { useTranslation } from "react-i18next";
import { useUpdateBotsExperience } from "../../hooks/useBotsExperience";
import { useSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";

/**
 * Developer Mode-only switch for bots, off by default. Daemon-owned so every
 * window agrees. Off hides every bot surface; bots and their data are kept.
 */
export function BotsExperienceRow() {
	const { t } = useTranslation();
	const { settings } = useSettings();
	const { update, saving, error } = useUpdateBotsExperience();
	const deprecationId = useId();
	const enabled = settings?.botsExperience ?? false;
	return (
		<SettingsRow
			label={t("settings.botsExperience")}
			description={
				<>
					<span className={cn("block", error && "text-error")} role={error ? "alert" : undefined}>
						{error ? t("settings.botsExperienceSaveFailed") : t("settings.botsExperienceHint")}
					</span>
					<span id={deprecationId} className="mt-1 block text-xs text-warning">{t("settings.botsExperienceDeprecated")}</span>
				</>
			}
		>
			<Switch
				aria-label={t("settings.botsExperience")}
				aria-describedby={deprecationId}
				checked={enabled}
				disabled={saving || !settings || !enabled}
				onCheckedChange={(next) => {
					if (!next) update(false);
				}}
			/>
		</SettingsRow>
	);
}

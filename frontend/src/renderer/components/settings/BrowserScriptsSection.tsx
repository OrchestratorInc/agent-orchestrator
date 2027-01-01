import { useTranslation } from "react-i18next";
import { useSettings, useUpdateBrowserScripts } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

export function BrowserScriptsSection() {
	const { t } = useTranslation();
	const { settings } = useSettings();
	const { update, pending, saving, error } = useUpdateBrowserScripts();
	if (settings?.browserScripts === undefined) return null;
	return (
		<SettingsSection title={t("settings.browserScripts.label")} sectionId="browserScripts" titleHidden grouped>
			<SettingsRow
				label={t("settings.browserScripts.label")}
				description={
					<span className={cn(error && "text-error")} role={error ? "alert" : undefined}>
						{error ? t("settings.skillSharing.saveFailed") : t("settings.browserScripts.description")}
					</span>
				}
			>
				<Switch
					aria-label={t("settings.browserScripts.label")}
					checked={pending ?? settings.browserScripts}
					disabled={saving}
					onCheckedChange={update}
				/>
			</SettingsRow>
		</SettingsSection>
	);
}

import { useTranslation } from "react-i18next";
import { useCloudSuggestionsEnabled } from "../../lib/cloud-suggestions/hooks";
import { isMacPlatform } from "../../lib/platform";
import { SettingsRow } from "../settings/SettingsRow";
import { Switch } from "../ui/switch";

/** The user's one switch for cloud suggestions, in Settings > General > Cloud. */
export function CloudSuggestionsSettingRow() {
	const { t } = useTranslation();
	const [enabled, setEnabled] = useCloudSuggestionsEnabled();
	const label = isMacPlatform() ? t("cloudSuggest.settings.label.mac") : t("cloudSuggest.settings.label.other");
	return (
		<SettingsRow label={label} description={t("cloudSuggest.settings.description")}>
			<Switch aria-label={label} checked={enabled} onCheckedChange={setEnabled} data-testid="cloud-suggestions-switch" />
		</SettingsRow>
	);
}

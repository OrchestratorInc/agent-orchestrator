import { useTranslation } from "react-i18next";
import { useCloudSuggestionsEnabled } from "../../lib/cloud-suggestions/hooks";
import { SettingsRow } from "../settings/SettingsRow";
import { Switch } from "../ui/switch";

/** The user's one switch for cloud suggestions, in Settings > General > Cloud. */
export function CloudSuggestionsSettingRow() {
	const { t } = useTranslation();
	const [enabled, setEnabled] = useCloudSuggestionsEnabled();
	return (
		<SettingsRow label={t("cloudSuggest.settings.label")} description={t("cloudSuggest.settings.description")}>
			<Switch aria-label={t("cloudSuggest.settings.label")} checked={enabled} onCheckedChange={setEnabled} data-testid="cloud-suggestions-switch" />
		</SettingsRow>
	);
}

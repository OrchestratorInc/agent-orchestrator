import { useTranslation } from "react-i18next";
import { useSettings, useUpdateCloudOffload } from "../../hooks/useSettings";
import { isMacPlatform } from "../../lib/platform";
import { SettingsOptionMenu, type SettingsOption } from "../settings/SettingsOptionMenu";
import { SettingsRow } from "../settings/SettingsRow";
import { Switch } from "../ui/switch";

/** The most cloud workers a person may let their orchestrators run at once; the daemon enforces the same bound. */
const MAX_CLOUD_WORKERS = 10;

const WORKER_OPTIONS: SettingsOption<string>[] = Array.from({ length: MAX_CLOUD_WORKERS }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }));

/** Daemon-owned, shared with `ao cloud offload`; hidden on a daemon that predates it. */
export function CloudOffloadSettingRows() {
	const { t } = useTranslation();
	const { settings } = useSettings();
	const { update, saving, error } = useUpdateCloudOffload();
	const offload = settings?.cloudOffload;
	if (!offload) return null;
	const label = isMacPlatform() ? t("cloudOffload.settings.label.mac") : t("cloudOffload.settings.label.other");
	return (
		<>
			<SettingsRow
				label={label}
				description={error ? <span role="alert" className="text-destructive">{t("cloudOffload.settings.saveFailed")}</span> : t("cloudOffload.settings.description")}
			>
				<Switch
					aria-label={label}
					checked={offload.enabled}
					disabled={saving}
					onCheckedChange={(enabled) => update({ enabled })}
					data-testid="cloud-offload-switch"
				/>
			</SettingsRow>
			{offload.enabled ? (
				<SettingsRow label={t("cloudOffload.settings.max.label")} description={t("cloudOffload.settings.max.description")}>
					<SettingsOptionMenu
						aria-label={t("cloudOffload.settings.max.label")}
						value={String(offload.maxCloudWorkers)}
						options={WORKER_OPTIONS}
						onChange={(next) => update({ maxCloudWorkers: Number(next) })}
						disabled={saving}
					/>
				</SettingsRow>
			) : null}
		</>
	);
}

import { useTranslation } from "react-i18next";
import { useSettings, useUpdateCloudOffload } from "../../hooks/useSettings";
import { useCloudSuggestionsEnabled } from "../../lib/cloud-suggestions/hooks";
import { isMacPlatform } from "../../lib/platform";
import { SettingsOptionMenu, type SettingsOption } from "../settings/SettingsOptionMenu";
import { SettingsRow } from "../settings/SettingsRow";

/** The most cloud workers a person may let their orchestrators run at once; the daemon enforces the same bound. */
const MAX_CLOUD_WORKERS = 10;

const WORKER_OPTIONS: SettingsOption<string>[] = Array.from({ length: MAX_CLOUD_WORKERS }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }));

export type CloudBusyChoice = "off" | "suggest" | "move";

/**
 * One choice for what happens when this computer is busy: nothing, a
 * suggestion card the person answers, or orchestrators moving work to
 * Orchestrator Cloud themselves. It sets the renderer's suggestion switch and
 * the daemon's cloud offload setting (shared with `ao cloud offload`) together;
 * "move" keeps suggestions on for the sessions orchestrators do not move. A
 * daemon that predates cloud offload offers only the first two.
 */
export function CloudBusySettingRows() {
	const { t } = useTranslation();
	const mac = isMacPlatform();
	const [suggest, setSuggest] = useCloudSuggestionsEnabled();
	const { settings } = useSettings();
	const { update, saving, error } = useUpdateCloudOffload();
	const offload = settings?.cloudOffload;
	const choice: CloudBusyChoice = offload?.enabled ? "move" : suggest ? "suggest" : "off";
	const options: SettingsOption<CloudBusyChoice>[] = [
		{ value: "off", label: t("cloudBusy.settings.option.off") },
		{ value: "suggest", label: t("cloudBusy.settings.option.suggest") },
		...(offload ? [{ value: "move" as const, label: t("cloudBusy.settings.option.move") }] : []),
	];
	const choose = (next: CloudBusyChoice) => {
		if (next === choice) return;
		const saveSuggest = () => setSuggest(next !== "off");
		if (offload && offload.enabled !== (next === "move")) update({ enabled: next === "move" }, saveSuggest);
		else saveSuggest();
	};
	const label = mac ? t("cloudBusy.settings.label.mac") : t("cloudBusy.settings.label.other");
	const description =
		choice === "off"
			? mac
				? t("cloudBusy.settings.description.off.mac")
				: t("cloudBusy.settings.description.off.other")
			: choice === "suggest"
				? t("cloudBusy.settings.description.suggest")
				: t("cloudBusy.settings.description.move");
	return (
		<>
			<SettingsRow
				label={label}
				description={error ? <span role="alert" className="text-destructive">{t("cloudOffload.settings.saveFailed")}</span> : description}
			>
				<SettingsOptionMenu aria-label={label} value={choice} options={options} onChange={choose} disabled={saving} />
			</SettingsRow>
			{choice === "move" && offload ? (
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

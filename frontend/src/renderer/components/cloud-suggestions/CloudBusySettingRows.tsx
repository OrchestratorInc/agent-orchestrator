import { useTranslation } from "react-i18next";
import { useSettings, useUpdateCloudOffload } from "../../hooks/useSettings";
import { useCloudSuggestionsEnabled } from "../../lib/cloud-suggestions/hooks";
import { SettingsOptionMenu, type SettingsOption } from "../settings/SettingsOptionMenu";
import { SettingsRow } from "../settings/SettingsRow";

const PLAN_LIMIT = "plan";
/** The person's own limits the menu offers; the daemon takes any number from 1 to 20. */
const OWN_LIMITS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20];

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
	const ownLimit = offload?.maxCloudWorkers ?? null;
	const limits = ownLimit === null || OWN_LIMITS.includes(ownLimit) ? OWN_LIMITS : [...OWN_LIMITS, ownLimit].sort((a, b) => a - b);
	const limitOptions: SettingsOption<string>[] = [
		{ value: PLAN_LIMIT, label: t("cloudOffload.settings.max.plan") },
		...limits.map((n) => ({ value: String(n), label: String(n) })),
	];
	const label = t("cloudBusy.settings.label");
	const description =
		choice === "off"
			? t("cloudBusy.settings.description.off")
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
				<SettingsRow
					label={t("cloudOffload.settings.max.label")}
					description={ownLimit === null ? t("cloudOffload.settings.max.planDescription") : t("cloudOffload.settings.max.description")}
				>
					<SettingsOptionMenu
						aria-label={t("cloudOffload.settings.max.label")}
						value={ownLimit === null ? PLAN_LIMIT : String(ownLimit)}
						options={limitOptions}
						onChange={(next) => update({ maxCloudWorkers: next === PLAN_LIMIT ? null : Number(next) })}
						disabled={saving}
					/>
				</SettingsRow>
			) : null}
		</>
	);
}

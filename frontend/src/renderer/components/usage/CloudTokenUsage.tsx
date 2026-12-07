import { useTranslation } from "react-i18next";
import type { CloudUsage } from "../../hooks/useCloudTokenUsage";
import type { UsageUnit } from "../../lib/usage-report";
import { UsageSpend } from "./UsageSpend";

/**
 * The Usage page's Cloud view: the same report, chart and breakdowns as the
 * Local view, for the sessions the user's Cloud coding-agent accounts ran,
 * priced with the same prices.
 */
export function CloudTokenUsage({ usage, unit, onUnitChange }: { usage: CloudUsage; unit: UsageUnit; onUnitChange: (unit: UsageUnit) => void }) {
	const { t, i18n } = useTranslation();
	const notes = (
		<div className="flex flex-col gap-1 text-xs text-muted-foreground">
			{usage.requestsWithoutUsage > 0 ? (
				<p data-cloud-usage-unreported>{t("usage.cloud.withoutUsage", { value: new Intl.NumberFormat(i18n.language).format(usage.requestsWithoutUsage) })}</p>
			) : null}
			<p>{t("usage.cloud.cursorNote")}</p>
		</div>
	);

	if (usage.report.rows.length === 0) {
		return (
			<div className="flex flex-col items-center gap-1 py-16 text-center">
				<p className="text-control font-medium text-foreground">{t("usage.cloud.empty.title")}</p>
				<p className="max-w-sm text-xs text-muted-foreground">{t("usage.cloud.empty.body")}</p>
				<div className="mt-3 max-w-sm">{notes}</div>
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-8">
			<UsageSpend report={usage.report} unit={unit} onUnitChange={onUnitChange} projectNames={usage.projectNames} />
			{notes}
		</div>
	);
}

import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSettings } from "../../hooks/useSettings";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { aoBridge } from "../../lib/bridge";
import { ConfirmDialog } from "../ConfirmDialog";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";

export function LocalOnlyRow() {
	const { t } = useTranslation();
	const { settings } = useSettings();
	const [asking, setAsking] = useState(false);
	const change = useMutation({
		mutationFn: async (enabled: boolean) => {
			const { error } = await apiClient.PATCH("/api/v1/settings/local-only", { body: { enabled } });
			if (error) throw apiErrorException(error);
			await aoBridge.updates.relaunch();
		},
	});
	if (settings?.localOnly === undefined) return null;
	const on = settings.localOnly;
	return (
		<>
			<SettingsRow
				label={t("settings.localOnly.label")}
				description={
					<>
						{t("settings.localOnly.description")}
						{on && <span className="mt-1 block">{t(settings.localOnlyForced ? "settings.localOnly.forced" : "settings.localOnly.on")}</span>}
					</>
				}
			>
				<Switch aria-label={t("settings.localOnly.label")} checked={on} disabled={settings.localOnlyForced} onCheckedChange={() => setAsking(true)} />
			</SettingsRow>
			<ConfirmDialog
				open={asking}
				title={t(on ? "settings.localOnly.offTitle" : "settings.localOnly.onTitle")}
				description={on ? t("settings.localOnly.offBody") : (
					<ul className="list-disc space-y-1 pl-4">
						<li>{t("settings.localOnly.onCloud")}</li>
						<li>{t("settings.localOnly.onDevices")}</li>
						<li>{t("settings.localOnly.onStops")}</li>
					</ul>
				)}
				confirmLabel={t(on ? "settings.localOnly.offConfirm" : "settings.localOnly.onConfirm")}
				busy={change.isPending}
				error={change.error?.message}
				onConfirm={() => change.mutate(!on)}
				onOpenChange={(open) => {
					setAsking(open);
					if (!open) change.reset();
				}}
			/>
		</>
	);
}

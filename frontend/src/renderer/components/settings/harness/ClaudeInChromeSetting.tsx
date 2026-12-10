import { useTranslation } from "react-i18next";
import { type ClaudeInChromeMode, useSettings, useUpdateClaudeInChrome } from "../../../hooks/useSettings";
import { SettingsOptionMenu } from "../SettingsOptionMenu";
import { HarnessDetailGroup, HarnessDetailRow } from "./harness-ui";

/** Claude Code's Claude in Chrome for every Claude launch on this computer. */
export function ClaudeInChromeSetting() {
	const { t } = useTranslation();
	const { settings } = useSettings();
	const { update, saving, error } = useUpdateClaudeInChrome();
	const label = t("settings.harness.claudeInChrome.label");
	return <>
		<HarnessDetailGroup title={t("settings.harness.claudeInChrome.title")}>
			<HarnessDetailRow label={label} description={t("settings.harness.claudeInChrome.description")}>
				<SettingsOptionMenu<ClaudeInChromeMode>
					aria-label={label}
					value={settings?.claudeInChrome ?? "follow"}
					options={[
						{ value: "follow", label: t("settings.harness.claudeInChrome.follow") },
						{ value: "on", label: t("settings.harness.claudeInChrome.on") },
						{ value: "off", label: t("settings.harness.claudeInChrome.off") },
					]}
					onChange={update}
					disabled={!settings || saving}
					triggerClassName="h-8 w-fit"
				/>
			</HarnessDetailRow>
		</HarnessDetailGroup>
		{error ? <p role="alert" className="-mt-3 text-xs text-error">{error}</p> : null}
	</>;
}

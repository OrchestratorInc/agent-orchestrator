import { useTranslation } from "react-i18next";
import { useUiStore } from "../../../stores/ui-store";
import { Button } from "../../ui/button";
import { HarnessDetailGroup, HarnessDetailRow } from "./harness-ui";

/** Points from the Claude Code page to Settings › Claude in Chrome. */
export function ClaudeInChromeSetting() {
	const { t } = useTranslation();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	return <HarnessDetailGroup title={t("settings.claudeInChrome.title")}>
		<HarnessDetailRow label={t("settings.claudeInChrome.use.label")} description={t("settings.harness.claudeInChrome.moved")}>
			<Button type="button" variant="secondary" size="sm" onClick={() => openGlobalSettings("claudeInChrome")}>
				{t("settings.harness.claudeInChrome.open")}
			</Button>
		</HarnessDetailRow>
	</HarnessDetailGroup>;
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../../lib/bridge";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const queryKey = ["browser-scripts"] as const;

export function BrowserAgentsSection() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { data: state } = useQuery({ queryKey, queryFn: () => aoBridge.browserScripts.get() });
	const save = useMutation({
		mutationFn: aoBridge.browserScripts.set,
		onSuccess: (next) => queryClient.setQueryData(queryKey, next),
	});
	if (!state?.available) return null;
	return (
		<SettingsSection title={t("settings.browserAgents.title")} sectionId="browserAgents" grouped>
			<SettingsRow label={t("settings.browserAgents.scripts")} description={t("settings.browserAgents.scriptsDescription")}>
				<Switch
					aria-label={t("settings.browserAgents.scripts")}
					checked={state.enabled}
					disabled={save.isPending}
					onCheckedChange={(browserScripts) => save.mutate({ browserScripts })}
				/>
			</SettingsRow>
			<SettingsRow label={t("settings.browserAgents.cookies")} description={t("settings.browserAgents.cookiesDescription")}>
				<Switch
					aria-label={t("settings.browserAgents.cookies")}
					checked={state.cookieValues === "ask"}
					disabled={save.isPending || !state.enabled}
					onCheckedChange={(ask) => save.mutate({ browserCookieValues: ask ? "ask" : "never" })}
				/>
			</SettingsRow>
		</SettingsSection>
	);
}

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { THIS_COMPUTER, useComputerUseTargets } from "../../hooks/useComputerUseTargets";
import { useSettings } from "../../hooks/useSettings";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { computerUseRemoteQueryKey } from "../../lib/computer-use-remote";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/**
 * Computer use across the user's machines, over the remote-host connections
 * they already have:
 *
 * - "Run computer use on" lists this computer and every connected machine that
 *   currently offers computer use. Choosing one hands the local daemon that
 *   machine's address and the credential this desktop holds for it (main
 *   process to daemon; the renderer never sees it), and from then on this
 *   computer's agents see and operate that machine's screen.
 * - "Let agents on your other computers use this computer" is the other side:
 *   it lets machines that can reach this one as a remote host run computer use
 *   here. It needs Cua Driver, and calls also need "Let agents use this
 *   computer" on.
 */
export function RemoteComputerUseSection({ installed, titleHidden }: { installed: boolean; titleHidden?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { settings: appSettings } = useSettings();
	const { remote, saved, options, target, targetLabel, targetAvailable, targetChecked, choose, choosing, error: targetError } = useComputerUseTargets();
	const [allowBusy, setAllowBusy] = useState(false);
	const [allowError, setAllowError] = useState<string | null>(null);
	const busy = choosing || allowBusy;

	const setAllow = async (enabled: boolean) => {
		setAllowBusy(true);
		setAllowError(null);
		try {
			const { data, error: apiError } = await apiClient.PUT("/api/v1/computer-use/remote/allow", { body: { enabled } });
			if (apiError || !data) throw apiErrorException(apiError);
			queryClient.setQueryData(computerUseRemoteQueryKey, data);
		} catch (cause) {
			setAllowError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setAllowBusy(false);
			void queryClient.invalidateQueries({ queryKey: computerUseRemoteQueryKey });
		}
	};

	const allowed = remote.data?.allowRemote ?? false;
	const activity = allowed ? remote.data?.activity ?? [] : [];
	const runOnDescription = target && targetChecked && !targetAvailable
		? <span className="text-error">{t("settings.computerUse.runOnUnavailable", { name: targetLabel })}</span>
		: saved.length === 0 && !target ? t("settings.computerUse.runOnNoHosts")
		: t("settings.computerUse.runOnDescription");
	// Without Cua Driver the switch stays off; the driver row above says to install it.
	const allowDescription = allowed && appSettings && !appSettings.computerUse
		? <span className="text-error">{t("settings.computerUse.allowRemoteNeedsAccess")}</span>
		: t("settings.computerUse.allowRemoteDescription");

	return (
		<SettingsSection title={t("settings.computerUse.remote")} description={t("settings.computerUse.remoteDescription")} sectionId="remoteComputerUse" titleHidden={titleHidden} grouped>
			<div className="flex w-full flex-col">
				<SettingsRow label={t("settings.computerUse.runOn")} description={runOnDescription}>
					<SettingsOptionMenu
						aria-label={t("settings.computerUse.runOn")}
						value={target?.hostId ?? THIS_COMPUTER}
						options={options}
						onChange={(hostId) => void choose(hostId)}
						disabled={!remote.data || busy}
					/>
				</SettingsRow>
				{targetError ? <p role="alert" className="px-3 pb-2 text-caption leading-4 text-error">{targetError}</p> : null}
			</div>
			<div className="flex w-full flex-col">
				<SettingsRow label={t("settings.computerUse.allowRemote")} description={allowDescription}>
					<Switch
						aria-label={t("settings.computerUse.allowRemote")}
						checked={allowed}
						disabled={!remote.data || busy || (!installed && !allowed)}
						onCheckedChange={(enabled) => void setAllow(enabled)}
					/>
				</SettingsRow>
				{allowError ? <p role="alert" className="px-3 pb-2 text-caption leading-4 text-error">{allowError}</p> : null}
			</div>
			{activity.map((run) => (
				<SettingsRow
					key={run.caller}
					label={t("settings.computerUse.remoteActive", { name: run.name || t("settings.computerUse.anotherComputer") })}
					description={t("settings.computerUse.remoteActiveStop")}
				>
					<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void setAllow(false)}>
						{t("settings.computerUse.stop")}
					</Button>
				</SettingsRow>
			))}
			{remote.isError ? (
				<div className="settings-content-row">
					<p role="alert" className="text-xs text-error">{remote.error instanceof Error ? remote.error.message : t("settings.computerUse.loadFailed")}</p>
				</div>
			) : null}
		</SettingsSection>
	);
}

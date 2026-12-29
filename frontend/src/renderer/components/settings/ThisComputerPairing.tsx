import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { usePairingCode } from "../../hooks/usePairingCode";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { CopyButton } from "../chat/CopyButton";
import { Switch } from "../ui/switch";
import { fetchMobileStatus, mobileStatusQueryKey, mobileStatusRefetchInterval, tailnetUrl } from "./ConnectMobileContent";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { UseTailscaleRow } from "./UseTailscaleSection";

export function ThisComputerPairing() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: mobileStatusQueryKey,
		queryFn: fetchMobileStatus,
		refetchInterval: (current) => mobileStatusRefetchInterval(current.state.data),
	});
	const status = query.data;
	const { pairing, pairingCode } = usePairingCode(true, status);
	const change = useMutation({
		mutationFn: async (enabled: boolean) => {
			const { error } = await apiClient.POST(enabled ? "/api/v1/mobile/enable" : "/api/v1/mobile/disable");
			if (error) throw apiErrorException(error);
		},
		onSettled: () => queryClient.invalidateQueries({ queryKey: mobileStatusQueryKey }),
	});

	const endpoint = status?.endpoints?.[0];
	let address = "";
	if (status?.useTailscale) address = tailnetUrl(status) ?? "";
	else if (endpoint) address = `${endpoint.secure ? "https" : "http"}://${endpoint.host}:${endpoint.port}`;
	const on = change.isPending ? change.variables : status?.enabled === true;
	const failure = change.error ?? query.error ?? (status?.enabled ? pairing.error : null);

	return (
		<SettingsSection title={t("remote.thisComputer")} grouped>
			<UseTailscaleRow />
			<SettingsRow
				label={t("remote.shareThisComputer")}
				description={
					<>
						<span className="block">{t("remote.pairThisComputerDescription")}</span>
						{status && !status.useTailscale ? <span className="mt-1 block">{t("remote.pairThisComputerTunnel")}</span> : null}
						{failure ? <span className="mt-1 block text-error" role="alert">{failure.message}</span> : null}
					</>
				}
			>
				<Switch
					aria-label={t("remote.shareThisComputer")}
					checked={on}
					disabled={!status || change.isPending}
					onCheckedChange={(next) => change.mutate(next)}
				/>
			</SettingsRow>
			{on && status?.enabled && address && pairingCode ? (
				<>
					<PairingValue label={t("mobile.address")} value={address} copyLabel={t("mobile.copyAddress")} copiedLabel={t("mobile.addressCopied")} />
					<PairingValue label={t("mobile.pairingCode")} value={pairingCode} copyLabel={t("mobile.copyPairingCode")} copiedLabel={t("mobile.pairingCodeCopied")} />
				</>
			) : null}
		</SettingsSection>
	);
}

function PairingValue({ label, value, copyLabel, copiedLabel }: { label: string; value: string; copyLabel: string; copiedLabel: string }) {
	return (
		<SettingsRow label={label}>
			<span className="flex min-w-0 items-center gap-1">
				<span className="min-w-0 truncate font-mono text-control text-settings-label">{value}</span>
				<CopyButton compact size="icon-xs" text={value} label={copyLabel} copiedLabel={copiedLabel} />
			</span>
		</SettingsRow>
	);
}

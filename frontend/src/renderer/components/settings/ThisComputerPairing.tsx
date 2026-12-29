import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { usePairingCode } from "../../hooks/usePairingCode";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { CopyButton } from "../chat/CopyButton";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { fetchMobileStatus, mobileStatusQueryKey, mobileStatusRefetchInterval, tailnetUrl, tunnelUrl } from "./ConnectMobileContent";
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

	const local = status?.endpoints?.[0];
	let address = "";
	if (status?.useTailscale) address = tailnetUrl(status) ?? "";
	else if (status) address = tunnelUrl(status) ?? (local ? `http://${local.host}:${local.port}` : "");
	const on = change.isPending ? change.variables : status?.enabled === true;
	const codeFailed = status?.enabled === true && pairing.isError && !pairingCode;
	const failure = change.error ?? query.error ?? (codeFailed ? pairing.error : null);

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
			{codeFailed ? (
				<SettingsRow label={t("mobile.pairingCode")}>
					<Button loading={pairing.isFetching} onClick={() => void pairing.refetch()} size="sm" type="button" variant="quiet">{t("notify.retry")}</Button>
				</SettingsRow>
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

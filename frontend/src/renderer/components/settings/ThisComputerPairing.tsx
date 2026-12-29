import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { usePairingCode } from "../../hooks/usePairingCode";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { aoBridge } from "../../lib/bridge";
import { buildPairingOffer, endpointUrl, PAIRING_LINK_BASE, pairingCodeUrl } from "../../lib/pairing-payload";
import { CopyButton } from "../chat/CopyButton";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { fetchMobileStatus, mobileStatusQueryKey, mobileStatusRefetchInterval, tunnelUrl } from "./ConnectMobileContent";
import { InstallCloudflared } from "./InstallCloudflared";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { setUseTailscale, TailscaleFailureNote, UseTailscaleRow } from "./UseTailscaleSection";

type MobileStatus = Awaited<ReturnType<typeof fetchMobileStatus>>;
const TUNNEL_POLL_MS = 2_000;
type AccessChange = { enabled: boolean; overInternet?: boolean };

export function ThisComputerPairing() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: mobileStatusQueryKey,
		queryFn: fetchMobileStatus,
		refetchInterval: (current) => {
			const data = current.state.data;
			const waiting = data?.enabled && (data.useTailscale ? data.securePairing?.reason === "checking" : !tunnelUrl(data));
			return waiting ? TUNNEL_POLL_MS : mobileStatusRefetchInterval(data);
		},
	});
	const status = query.data;
	const refresh = () => queryClient.invalidateQueries({ queryKey: mobileStatusQueryKey });
	const change = useMutation({
		mutationFn: async ({ enabled, overInternet }: AccessChange) => {
			if (enabled) {
				const failure = await setUseTailscale(!overInternet);
				if (failure && (failure.reason !== "not_installed" || status?.tailscaleHost || status?.useTailscale)) return failure;
				if (!failure) await refresh();
			}
			const { error } = await apiClient.POST(enabled ? "/api/v1/mobile/enable" : "/api/v1/mobile/disable");
			if (error) throw apiErrorException(error);
			return null;
		},
		onSettled: refresh,
	});

	const on = change.isPending ? change.variables.enabled : status?.enabled === true;
	const viaTailscale = status?.useTailscale || (!status?.enabled && status?.tailscaleHost);
	const failure = change.error ?? query.error;

	return (
		<SettingsSection title={t("remote.thisComputer")} grouped>
			<SettingsRow
				label={t("remote.shareThisComputer")}
				description={
					<>
						<span className="block">{t("remote.pairThisComputerDescription")}</span>
						{status && !viaTailscale ? <span className="mt-1 block">{t("remote.pairThisComputerTunnel")}</span> : null}
						{change.data ? (
							<span className="mt-1 block" role="alert">
								<TailscaleFailureNote failure={change.data} onRetry={() => change.mutate({ enabled: true })}>
									<Button type="button" variant="quiet" size="sm" onClick={() => change.mutate({ enabled: true, overInternet: true })}>
										{t("remote.pairOverInternet")}
									</Button>
								</TailscaleFailureNote>
							</span>
						) : null}
						{failure ? <span className="mt-1 block text-error" role="alert">{failure.message}</span> : null}
					</>
				}
			>
				<Switch
					aria-label={t("remote.shareThisComputer")}
					checked={on}
					disabled={!status || change.isPending}
					onCheckedChange={(enabled) => change.mutate({ enabled })}
				/>
			</SettingsRow>
			{on && status && (status.useTailscale || (status.enabled && status.tailscaleHost)) ? <UseTailscaleRow /> : null}
			{on && status?.enabled ? <PairingLinkRows status={status} description={t("remote.pairingLinkDescription")} /> : null}
		</SettingsSection>
	);
}

export function PairingLinkRows({ status, description }: { status: MobileStatus; description: string }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const startTunnel = useMutation({
		mutationFn: async () => {
			const { error } = await apiClient.POST("/api/v1/mobile/remote-access");
			if (error) throw apiErrorException(error);
		},
		onSettled: () => queryClient.invalidateQueries({ queryKey: mobileStatusQueryKey }),
	});
	const [showDetails, setShowDetails] = useState(false);
	const { pairing, pairingCode } = usePairingCode(true, status);
	const name = useQuery({ queryKey: ["computer-name"], queryFn: () => aoBridge.remotes.computerName().catch(() => "") }).data ?? "";
	const label = t("remote.pairingLink");
	const noTunnel = !status.useTailscale && !status.noPublicTunnel && !tunnelUrl(status);
	const tunnelError = noTunnel ? startTunnel.error?.message || status.tunnel?.lastError : "";
	const needsConnector = noTunnel && status.tunnel?.supported === false && !status.tunnel.installing;
	const endpoint = status.useTailscale
		? status.endpoints?.find((candidate) => candidate.kind === "tailscale" && candidate.secure)
		: status.endpoints?.find((candidate) => candidate.kind === "tunnel" && candidate.secure) ?? status.endpoints?.[0];

	if (pairing.isError && !pairingCode) {
		return (
			<SettingsRow label={label} description={<span className="text-error" role="alert">{pairing.error.message}</span>}>
				<Button loading={pairing.isFetching} onClick={() => void pairing.refetch()} size="sm" type="button" variant="quiet">{t("notify.retry")}</Button>
			</SettingsRow>
		);
	}
	if (!status.useTailscale && mobileStatusRefetchInterval(status) !== false) {
		return <SettingsRow label={label} description={<span role="status">{t("remote.shareThisComputerStarting")}</span>} />;
	}
	if (status.useTailscale && !endpoint) return <SettingsRow label={label} description={t("remote.pairingLinkWaitsForTailscale")} />;
	if (!endpoint || !pairingCode) return null;

	const link = pairingCodeUrl(
		buildPairingOffer({ endpoints: [endpoint], password: pairingCode, hostId: status.hostId ?? "", name, platform: "" }),
		PAIRING_LINK_BASE,
	);
	return (
		<>
			<SettingsRow
				label={label}
				description={
					<>
						<span className="block">{description}</span>
						{needsConnector ? (
							<>
								<span className="mt-1 block text-warning">{t("remote.pairingLinkSameNetwork")}</span>
								<InstallCloudflared onInstalled={() => startTunnel.mutate()} />
							</>
						) : null}
						{tunnelError ? <span className="mt-1 block text-error" role="alert">{tunnelError}</span> : null}
					</>
				}
			>
				<div className="flex items-center gap-1">
					<Button aria-expanded={showDetails} onClick={() => setShowDetails(!showDetails)} size="sm" type="button" variant="quiet">
						{t(showDetails ? "remote.hidePairingDetails" : "remote.showPairingDetails")}
					</Button>
					<CopyButton text={link} label={t("remote.copyPairingLink")} copiedLabel={t("remote.pairingLinkCopied")} />
				</div>
			</SettingsRow>
			{showDetails ? (
				<>
					<PairingValue label={t("mobile.address")} value={endpointUrl(endpoint)} copyLabel={t("mobile.copyAddress")} copiedLabel={t("mobile.addressCopied")} />
					<PairingValue label={t("mobile.pairingCode")} value={pairingCode} copyLabel={t("mobile.copyPairingCode")} copiedLabel={t("mobile.pairingCodeCopied")} />
				</>
			) : null}
		</>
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

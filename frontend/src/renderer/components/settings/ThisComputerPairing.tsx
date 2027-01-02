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
import { RadioGroup, RadioGroupItem } from "../ui/radio-group";
import { fetchMobileStatus, MOBILE_STATUS_POLL_MS, mobileStatusQueryKey, mobileStatusRefetchInterval, tunnelUrl } from "./ConnectMobileContent";
import { InstallCloudflared } from "./InstallCloudflared";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { isLocalOnly } from "../../lib/local-only";
import { setUseTailscale, TailscaleFailureNote, UseTailscaleRow } from "./UseTailscaleSection";

type MobileStatus = Awaited<ReturnType<typeof fetchMobileStatus>>;
const DEVICE_ACCESS_LEVELS = ["off", "view", "full"] as const;
export type DeviceAccess = (typeof DEVICE_ACCESS_LEVELS)[number];
type AccessChange = { level: DeviceAccess; overInternet?: boolean };

export async function setViewOnly(enabled: boolean) {
	const { error } = await apiClient.POST("/api/v1/mobile/view-only", { body: { enabled } });
	if (error) throw apiErrorException(error);
}

export async function disableRemoteAccess() {
	const stopped = await apiClient.POST("/api/v1/mobile/disable");
	// Disable can report an error after the listener has already stopped.
	if (stopped.error && (await fetchMobileStatus()).enabled) throw apiErrorException(stopped.error);
}

export function DeviceAccessLevels({ value, disabled, warning, onChange }: { value: DeviceAccess; disabled: boolean; warning: string; onChange: (next: DeviceAccess) => void }) {
	const { t } = useTranslation();
	return (
		<RadioGroup aria-labelledby="device-access-label" className="mt-2" value={value} disabled={disabled} onValueChange={(next) => onChange(next as DeviceAccess)}>
			{DEVICE_ACCESS_LEVELS.map((option) => (
				<label key={option} className="flex items-start gap-2.5">
					<RadioGroupItem value={option} className="mt-0.5" />
					<span className="min-w-0">
						<span className="block text-sm leading-5 text-settings-label">{t(`remote.deviceAccess.${option}`)}</span>
						<span className="block">{t(`remote.deviceAccess.${option}Description`)}</span>
						{option === "full" ? <span className="mt-0.5 block text-warning">{warning}</span> : null}
					</span>
				</label>
			))}
		</RadioGroup>
	);
}

export function ThisComputerPairing() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: mobileStatusQueryKey,
		queryFn: fetchMobileStatus,
		refetchInterval: (current) => {
			const data = current.state.data;
			const waiting = data?.enabled && (data.useTailscale ? !data.securePairing?.active : !tunnelUrl(data));
			return waiting ? MOBILE_STATUS_POLL_MS : mobileStatusRefetchInterval(data);
		},
	});
	const status = query.data;
	const refresh = () => queryClient.invalidateQueries({ queryKey: mobileStatusQueryKey });
	const change = useMutation({
		mutationFn: async ({ level, overInternet }: AccessChange) => {
			if (level !== "off" && !status?.enabled) {
				const failure = await setUseTailscale(!overInternet);
				if (failure && (failure.reason !== "not_installed" || status?.tailscaleHost || status?.useTailscale)) return failure;
				if (!failure) await refresh();
			}
			if (level !== "off") {
				await setViewOnly(level === "view");
				if (status?.enabled) return null;
			}
			if (level === "off") {
				await disableRemoteAccess();
				return null;
			}
			const { error } = await apiClient.POST("/api/v1/mobile/enable");
			if (error) throw apiErrorException(error);
			return null;
		},
		onSettled: refresh,
	});

	const current: DeviceAccess = !status?.enabled ? "off" : status.viewOnly ? "view" : "full";
	const level = change.isPending ? change.variables.level : current;
	const on = level !== "off";
	const requested = change.variables?.level ?? "full";
	const movingAddress = Boolean(status?.enabled && !status.useTailscale && !status.tunnel?.fixed && tunnelUrl(status));
	const opensTunnel = status && !status.enabled && !status.useTailscale && !status.tailscaleHost && !change.data;
	const failure = change.error ?? query.error;

	return (
		<SettingsSection title={t("remote.thisComputer")} grouped>
			<SettingsRow
				label={<span id="device-access-label">{t("remote.shareThisComputer")}</span>}
				description={
					<>
						<span className="block">{t("remote.pairThisComputerDescription")}</span>
						{opensTunnel ? <span className="mt-1 block">{t("remote.pairThisComputerTunnel")}</span> : null}
						{movingAddress ? <span className="mt-1 block">{t("mobile.signInForFixedAddress")}</span> : null}
						<DeviceAccessLevels value={level} disabled={!status || change.isPending} warning={t("remote.deviceAccess.fullWarningPaired")} onChange={(next) => change.mutate({ level: next })} />
						{change.data ? (
							<span className="mt-3 block" role="alert">
								<TailscaleFailureNote failure={change.data} onRetry={() => change.mutate({ level: requested })}>
									{!isLocalOnly() && (
										<Button type="button" variant="quiet" size="sm" onClick={() => change.mutate({ level: requested, overInternet: true })}>
											{t("remote.pairOverInternet")}
										</Button>
									)}
								</TailscaleFailureNote>
							</span>
						) : null}
						{failure ? <span className="mt-1 block text-error" role="alert">{failure.message}</span> : null}
					</>
				}
			/>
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
	if (status.useTailscale && !endpoint) return <SettingsRow label={label} description={t(isLocalOnly() ? "settings.localOnly.pairingLinkWaits" : "remote.pairingLinkWaitsForTailscale")} />;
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
					<CopyButton text={link} label={t("share.copyLink")} copiedLabel={t("share.linkCopied")} />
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

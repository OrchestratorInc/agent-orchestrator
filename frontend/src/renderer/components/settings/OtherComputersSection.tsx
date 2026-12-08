import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import type { RemoteHostView } from "../../../main/remotes-ipc";
import { useLendHosts } from "../../hooks/useLendHosts";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { aoBridge } from "../../lib/bridge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

type Kind = "browser" | "screen";
type Device = components["schemas"]["ComputerUseRemoteDevice"];
type RemoteSettings = components["schemas"]["ComputerUseRemoteSettings"];
type Row = { key: string; label: string; on: boolean; host?: RemoteHostView; devices: Device[] };

const remoteQueryKey = ["computer-use", "remote"] as const;

async function fetchRemote(): Promise<RemoteSettings> {
	const { data, error } = await apiClient.GET("/api/v1/computer-use/remote");
	if (error || !data) throw apiErrorException(error);
	return data;
}

const shortTime = (at: string) => new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function OtherComputersSection({ kind, titleHidden }: { kind: Kind; titleHidden?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { hosts, reload } = useLendHosts();
	const remote = useQuery({ queryKey: remoteQueryKey, queryFn: fetchRemote, enabled: kind === "screen", retry: false });
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(
		() => (kind === "screen" ? aoBridge.remotes.onLendChanged(() => void queryClient.invalidateQueries({ queryKey: remoteQueryKey })) : undefined),
		[kind, queryClient],
	);

	const devicesReady = kind !== "screen" || remote.isSuccess;
	const devices = kind === "screen" ? remote.data?.devices ?? [] : [];
	const rows: Row[] = [
		...hosts.map((host) => {
			const matched = devices.filter((candidate) => candidate.hostId === host.hostId);
			return { key: host.hostId, label: host.label, on: Boolean(host.lend?.[kind] || matched.some((device) => device.on)), host, devices: matched };
		}),
		...devices
			.filter((device) => !hosts.some((host) => host.hostId === device.hostId))
			.map((device) => ({ key: device.deviceId, label: device.name, on: device.on, devices: [device] })),
	];

	const toggle = async (row: Row, on: boolean) => {
		setBusy(row.key);
		setError(null);
		try {
			if (row.host) await aoBridge.remotes.setLend(row.host.hostId, kind, on);
			for (const device of row.host && on ? [] : row.devices.filter((candidate) => candidate.on !== on)) {
				const { data, error: apiError } = await apiClient.PUT("/api/v1/computer-use/remote/devices/{deviceId}", {
					params: { path: { deviceId: device.deviceId } },
					body: { on },
				});
				if (apiError || !data) throw apiErrorException(apiError);
				queryClient.setQueryData(remoteQueryKey, data);
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(null);
			reload();
		}
	};

	const describe = (row: Row) => {
		const lend = row.host?.lend;
		if (!row.on && lend?.movedTo) return t("settings.otherComputers.moved", { name: lend.movedTo.name, time: shortTime(lend.movedTo.at) });
		if (!lend?.[kind]) return undefined;
		if (lend.state === "connected") return t("settings.otherComputers.connected");
		if (lend.state === "unreachable") return <span className="text-error">{t("settings.otherComputers.unreachable")}</span>;
		return undefined;
	};

	return (
		<SettingsSection
			title={t("settings.otherComputers.title")}
			description={t(`settings.otherComputers.${kind}Description`)}
			sectionId={`otherComputers-${kind}`}
			titleHidden={titleHidden}
			grouped
		>
			{rows.map((row) => (
				<SettingsRow key={row.key} label={row.label} description={describe(row)}>
					<Switch aria-label={row.label} checked={row.on} disabled={busy !== null || !devicesReady} onCheckedChange={(on) => void toggle(row, on)} />
				</SettingsRow>
			))}
			{rows.length === 0 ? (
				<div className="settings-content-row">
					<p className="text-xs text-settings-muted">{t("settings.otherComputers.empty")}</p>
				</div>
			) : null}
			{remote.isError ? (
				<SettingsRow label={t("settings.otherComputers.title")} description={<span className="text-error" role="alert">{remote.error.message}</span>}>
					<Button type="button" variant="quiet" size="sm" onClick={() => void remote.refetch()}>{t("settings.compute.retry")}</Button>
				</SettingsRow>
			) : null}
			{error ? <p role="alert" className="px-3 pb-2 text-caption leading-4 text-error">{error}</p> : null}
		</SettingsSection>
	);
}

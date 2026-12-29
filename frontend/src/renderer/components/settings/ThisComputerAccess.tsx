import { apiErrorException } from "../../lib/api-error-exception";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { useSettings } from "../../hooks/useSettings";
import { deleteAccountRemoteHost, listAccountRemoteHosts, setAccountHostCloudAccess, type CloudAccessLevel } from "../../lib/account-remote-hosts";
import { apiClient } from "../../lib/api-client";
import { useCloudSession, watchSignedInAccount } from "../../lib/cloud-session";
import { linkThisComputer, rememberComputerLabel } from "../../lib/link-this-computer";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group";
import { fetchMobileStatus, heldByAnotherAccount, mobileStatusQueryKey, mobileStatusRefetchInterval, tunnelUrl, waitForTunnel } from "./ConnectMobileContent";
import { InstallCloudflared } from "./InstallCloudflared";
import { SettingsInlineInput, SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { PairingLinkRows } from "./ThisComputerPairing";
import { UseTailscaleRow } from "./UseTailscaleSection";

type MobileStatus = Awaited<ReturnType<typeof fetchMobileStatus>>;

const CLOUD_ACCESS_LEVELS = ["off", "start", "full"] as const;
const DEVICE_ACCESS_LEVELS = ["off", "view", "full"] as const;
type DeviceAccess = (typeof DEVICE_ACCESS_LEVELS)[number];

async function setViewOnly(enabled: boolean) {
	const changed = await apiClient.POST("/api/v1/mobile/view-only", { body: { enabled } });
	if (changed.error) throw apiErrorException(changed.error);
}

async function disableRemoteAccess() {
	const stopped = await apiClient.POST("/api/v1/mobile/disable");
	// Disable can report an error after the listener has already stopped.
	if (stopped.error && (await fetchMobileStatus()).enabled) throw apiErrorException(stopped.error);
}

/** Puts remote access back the way it was before a turn-on that did not link this computer. */
async function restoreRemoteAccess(before: MobileStatus) {
	await setViewOnly(Boolean(before.viewOnly)).catch(async (cause: unknown) => {
		if (before.viewOnly) await disableRemoteAccess();
		throw cause;
	});
	if (!before.enabled) await disableRemoteAccess();
	// Remote access that was already on stays on. A LAN-only bridge loses the
	// tunnel again but keeps its password, so a paired phone stays paired.
	if (before.enabled ? !before.noPublicTunnel : !before.useTailscale) return;
	const restored = before.useTailscale
		? await apiClient.POST("/api/v1/mobile/tailscale", { body: { enabled: true } })
		: await apiClient.POST("/api/v1/mobile/enable-lan-only");
	if (restored.error) throw apiErrorException(restored.error);
}

/**
 * Lets the account's other devices open this computer: turns on the
 * authenticated remote listener with its tunnel and links this machine to the
 * signed-in AO account, so it appears on every device without a password.
 * On means both facts hold; neither is stored here.
 */
export function ThisComputerAccess() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { session } = useCloudSession();
	const accountId = session?.user.id ?? "";
	const { settings } = useSettings();
	const cloudBaseUrl = settings?.cloudControlPlaneUrl ?? "";
	const accountHostsKey = ["account-remote-hosts", cloudBaseUrl] as const;
	const [pending, setPending] = useState<DeviceAccess | null>(null);
	const [needsConnector, setNeedsConnector] = useState<DeviceAccess | null>(null);
	const [error, setError] = useState("");
	const [cloudAccessPending, setCloudAccessPending] = useState<CloudAccessLevel | null>(null);
	const [cloudAccessError, setCloudAccessError] = useState("");
	const [showLink, setShowLink] = useState(false);
	const [draftName, setDraftName] = useState<string | null>(null);
	const renames = useRef({ latest: "", done: Promise.resolve() });

	const usable = Boolean(cloudBaseUrl && accountId);
	const status = useQuery({
		queryKey: mobileStatusQueryKey,
		queryFn: fetchMobileStatus,
		enabled: usable,
		refetchInterval: (query) => mobileStatusRefetchInterval(query.state.data),
	});
	const accountHosts = useQuery({
		queryKey: accountHostsKey,
		// Only what this row shows: the cache never holds other hosts' tokens.
		queryFn: async () => (await listAccountRemoteHosts(cloudBaseUrl)).map(({ hostId, label, cloudAccess }) => ({ hostId, label, cloudAccess })),
		enabled: usable,
		refetchOnMount: "always",
		refetchInterval: 30_000,
	});

	if (!usable) return null;

	const current = status.data;
	const record = current ? accountHosts.data?.find((host) => host.hostId === current.hostId) : undefined;
	// Listed here while another account holds the token: this account's devices
	// hold a token the computer refuses, so it is not shared with them.
	const heldElsewhere = Boolean(current && record && heldByAnotherAccount(current, accountId));
	const on = Boolean(current?.enabled && (current.useTailscale || !current.noPublicTunnel) && record && !heldElsewhere);
	const loaded = current !== undefined && accountHosts.data !== undefined;
	const loadError = [status.error, accountHosts.error].find((cause) => cause instanceof Error)?.message ?? "";

	const turnOn = async (level: DeviceAccess) => {
		const before = await fetchMobileStatus();
		await setViewOnly(level === "view");
		// Only a listing this turn-on added is taken back when it fails: one Connect Mobile or an earlier turn-on made stays.
		let hostId = "";
		let added = false;
		let shared = false;
		try {
			// A running bridge keeps its password, so a phone paired over Connect Mobile stays paired.
			let password = before.password ?? "";
			// Started with its tunnel, as before fixed addresses: an app that quits
			// while the link runs leaves remote access on, not a LAN-only computer.
			if (!before.enabled) {
				const started = await apiClient.POST("/api/v1/mobile/enable");
				if (started.error || !started.data) throw apiErrorException(started.error);
				password = started.data.password ?? "";
			}
			if (before.useTailscale) {
				const tailnet = (await apiClient.POST("/api/v1/mobile/tailscale", { body: { enabled: true } })).data?.securePairing;
				if (!tailnet?.active) throw new AoError("TAILSCALE_NOT_RUNNING", t("mobile.useTailscale.stopped"));
				({ hostId, added } = await linkThisComputer(cloudBaseUrl, accountId, before.hostId ?? "", password, { url: `https://${tailnet.host}` }));
				shared = true;
				return;
			}
			// remote-access then moves the tunnel to the fixed address the link gave this computer. When
			// AO Cloud cannot give it one, it is listed at the quick tunnel's address below, as before.
			({ hostId, added } = await linkThisComputer(cloudBaseUrl, accountId, before.hostId ?? "", password).catch(
				() => ({ hostId: "", added: false }),
			));
			const access = await apiClient.POST("/api/v1/mobile/remote-access");
			if (access.error) throw apiErrorException(access.error);
			const ready = await waitForTunnel(t("remote.shareThisComputerTimeout"));
			if (!ready) {
				setNeedsConnector(level);
				return;
			}
			// No fixed address: listed at the quick tunnel's, as before fixed addresses.
			if (!hostId) ({ hostId, added } = await linkThisComputer(cloudBaseUrl, accountId, before.hostId ?? "", password, { url: ready.url }));
			shared = true;
		} finally {
			// Not shared, the switch shows off; leaving access on, or the account listing this computer, would contradict it.
			if (!shared) {
				if (hostId && added) await deleteAccountRemoteHost(cloudBaseUrl, hostId).catch(() => undefined);
				await restoreRemoteAccess(before);
			}
		}
	};

	const turnOff = async (hostId: string) => {
		// Cut access first: the account record only tells devices where to look.
		await disableRemoteAccess();
		const listed = await listAccountRemoteHosts(cloudBaseUrl).catch(() => []);
		const label = listed.find((host) => host.hostId === hostId)?.label ?? record?.label;
		if (label) rememberComputerLabel(cloudBaseUrl, accountId, hostId, label);
		await deleteAccountRemoteHost(cloudBaseUrl, hostId);
	};

	const change = (next: DeviceAccess) => {
		if (!current) return;
		setPending(next);
		setNeedsConnector(null);
		setError("");
		setCloudAccessError("");
		const apply = async () => {
			if (next === "off") return turnOff(current.hostId ?? "");
			if (on) return setViewOnly(next === "view");
			await turnOn(next);
		};
		void apply()
			.catch((cause: unknown) => setError(cause instanceof Error && cause.message ? cause.message : t("remote.shareThisComputerFailed")))
			.finally(async () => {
				// Hold the requested position until the refreshed facts land, so the switch does not flicker back.
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: mobileStatusQueryKey }),
					queryClient.invalidateQueries({ queryKey: accountHostsKey }),
				]);
				setPending(null);
			});
	};

	const rename = (typed: string) => {
		const label = typed.trim();
		const queue = renames.current;
		if (!current || !record || !label || (!queue.latest && label === record.label)) {
			setDraftName(null);
			return;
		}
		setDraftName(label);
		if (label === queue.latest) return;
		setError("");
		queue.latest = label;
		const account = watchSignedInAccount(accountId);
		const save = async () => {
			try {
				if (queue.latest !== label) return;
				await linkThisComputer(cloudBaseUrl, accountId, record.hostId, current.password ?? "", { label, ifListed: true, signal: account.signal });
			} catch {
				if (!account.signal.aborted && queue.latest === label) setError(t("remote.renameThisComputerFailed"));
			} finally {
				account.stop();
				await queryClient.invalidateQueries({ queryKey: accountHostsKey });
				if (queue.latest === label) queue.latest = "";
				setDraftName((draft) => draft === label ? null : draft);
			}
		};
		// One at a time, so an earlier name never lands over a later one.
		queue.done = queue.done.then(save);
	};

	const changeCloudAccess = (hostId: string, next: CloudAccessLevel) => {
		setCloudAccessPending(next);
		setCloudAccessError("");
		void setAccountHostCloudAccess(cloudBaseUrl, hostId, next)
			.catch(() => setCloudAccessError(t("remote.cloudAgentsFailed")))
			.finally(async () => {
				await queryClient.invalidateQueries({ queryKey: accountHostsKey });
				setCloudAccessPending(null);
			});
	};

	// Linked but not reachable: still starting, or the connector has failed.
	const unreachable = on && current !== undefined && !current.useTailscale && !tunnelUrl(current);
	const tunnelError = unreachable ? current?.tunnel?.lastError ?? "" : "";
	let description = t("remote.shareThisComputerDescription");
	if ((pending !== null && pending !== "off" && !on) || (unreachable && !tunnelError)) description = t("remote.shareThisComputerStarting");
	else if (heldElsewhere) description = t("remote.shareThisComputerHeldElsewhere");
	else if (on && record) description = t(current?.useTailscale ? "remote.shareThisComputerOnTailscale" : "remote.shareThisComputerOn", { name: record.label });
	else if (current?.useTailscale) description = t("remote.shareThisComputerDescriptionTailscale", "Devices signed in to your account can open this computer through Tailscale.");
	const shownError = error || tunnelError || loadError;
	const level: DeviceAccess = on ? (current?.viewOnly ? "view" : "full") : "off";
	const viewOnly = level === "view";

	return (
		<SettingsSection title={t("remote.thisComputer")} grouped>
			<SettingsRow
				label={<span id="device-access-label">{t("remote.shareThisComputer")}</span>}
				description={
					<>
						<span className="block" role="status">{description}</span>
						<RadioGroup
							aria-labelledby="device-access-label"
							className="mt-2"
							value={pending ?? level}
							disabled={!loaded || pending !== null}
							onValueChange={(next) => change(next as DeviceAccess)}
						>
							{DEVICE_ACCESS_LEVELS.map((option) => (
								<label key={option} className="flex items-start gap-2.5">
									<RadioGroupItem value={option} className="mt-0.5" />
									<span className="min-w-0">
										<span className="block text-sm leading-5 text-settings-label">{t(`remote.deviceAccess.${option}`)}</span>
										<span className="block">{t(`remote.deviceAccess.${option}Description`)}</span>
										{option === "full" ? <span className="mt-0.5 block text-warning">{t("remote.deviceAccess.fullWarning")}</span> : null}
									</span>
								</label>
							))}
						</RadioGroup>
						{needsConnector ? (
							<>
								<span className="mt-1 block">{t("remote.shareThisComputerNeedsCloudflared")}</span>
								<InstallCloudflared onInstalled={() => change(needsConnector)} />
							</>
						) : null}
						{shownError ? <span className="mt-1 block text-error" role="alert">{shownError}</span> : null}
					</>
				}
			/>
			{on && record ? (
				<SettingsRow label={t("remote.name")}>
					<SettingsInlineInput
						id="this-computer-name"
						label={t("remote.name")}
						value={draftName ?? record.label}
						onChange={setDraftName}
						onCommit={rename}
						onCancel={() => setDraftName(null)}
					/>
				</SettingsRow>
			) : null}
			{on && record?.cloudAccess ? (
				<SettingsRow
					label={<span id="cloud-agents-label">{t("remote.cloudAgents")}</span>}
					description={
						<>
							{viewOnly ? <span className="block">{t("remote.cloudAgents.needsFullAccess")}</span> : null}
							<RadioGroup
								aria-labelledby="cloud-agents-label"
								className="mt-2"
								value={cloudAccessPending ?? record.cloudAccess}
								disabled={cloudAccessPending !== null || pending !== null || viewOnly}
								onValueChange={(next) => changeCloudAccess(record.hostId, next as CloudAccessLevel)}
							>
								{CLOUD_ACCESS_LEVELS.map((level) => (
									<label key={level} className="flex items-start gap-2.5">
										<RadioGroupItem value={level} className="mt-0.5" />
										<span className="min-w-0">
											<span className="flex items-center gap-2 text-sm leading-5 text-settings-label">
												{t(`remote.cloudAgents.${level}`)}
												{level === "start" ? <Badge variant="outline">{t("remote.cloudAgents.recommended")}</Badge> : null}
											</span>
											<span className="block">{t(`remote.cloudAgents.${level}Description`)}</span>
											{level === "full" ? <span className="mt-0.5 block text-warning">{t("remote.cloudAgents.fullWarning")}</span> : null}
										</span>
									</label>
								))}
							</RadioGroup>
							{cloudAccessError ? <span className="mt-1 block text-error" role="alert">{cloudAccessError}</span> : null}
						</>
					}
				/>
			) : null}
			<UseTailscaleRow />
			{on && current && showLink ? <PairingLinkRows status={current} description={t("remote.pairingLinkDescriptionSignedIn")} /> : null}
			{on && current && !showLink ? (
				<SettingsRow label={t("remote.pairingLink")} description={t("remote.pairingLinkDescriptionSignedIn")}>
					<Button onClick={() => setShowLink(true)} size="sm" type="button" variant="quiet">{t("remote.showPairingLink")}</Button>
				</SettingsRow>
			) : null}
		</SettingsSection>
	);
}

import { listRemoteHosts } from "../../lib/remote-host-list";
import { LoaderCircle, Pencil, Server, Trash2 } from "@/components/app-icons";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { aoBridge } from "../../lib/bridge";
import { disconnectHost } from "../../lib/host-clients";
import { parsePairingLink } from "../../lib/pairing-payload";
import { hostConnectionState, hostStatusText } from "../../lib/remote-host-offline";
import { useShellMaybe } from "../../lib/shell-context";
import { STANDALONE_WORKSPACE_ID } from "../../types/workspace";
import { requestRemoteHostsRefresh } from "../../hooks/useRemoteHosts";
import { compareVersions, hostUpdateAction, hostUpdateError, startHostUpdate, useHostUpdateStore } from "../../hooks/useHostUpdates";
import { useCloudLocalAuth } from "../../hooks/useCloudLocalAuth";
import { useUpdateStatus } from "../../hooks/useUpdateStatus";
import { useCloudSession } from "../../lib/cloud-session";
import { removeRemoteHost } from "../../lib/remote-host-removal";
import type { HostSkillSkip } from "../../lib/shared-host-skills";
import { useSettings } from "../../hooks/useSettings";
import { useShareSkillsWithHosts, type HostSkillSharing } from "../../hooks/useShareSkillsWithHosts";
import { useLocalSignInDialogStore } from "../../stores/local-signin-dialog-store";
import { useUiStore } from "../../stores/ui-store";
import { isLoopbackHost } from "../../../shared/browser-site-block";
import { fitHostLabel } from "../../../../../packages/shared/hosts/host-label";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { fetchMobileStatus } from "./ConnectMobileContent";
import { MobileDevicesSection } from "./MobileDevicesSection";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { ThisComputerAccess } from "./ThisComputerAccess";
import { ThisComputerPairing } from "./ThisComputerPairing";

type SavedHost = { hostId: string; label: string; url: string };
type AddLink = { label: string; url: string; code: string };

// A link main handed over after this page had already closed, for its next mount.
let undeliveredLink: AddLink | null = null;

type Replacement = { label: string; url: string; lent: boolean; nextUrl: string };

function withScheme(address: string): string {
	if (!address || address.includes("://")) return address;
	return `${/:(?!443$)\d+$/.test(address) ? "http" : "https"}://${address}`;
}

function sendsCodeUnencrypted(address: string): boolean {
	const parsed = URL.parse(withScheme(address.trim()));
	return parsed?.protocol === "http:" && !isLoopbackHost(parsed.hostname);
}

async function tailscaleIsOff(url: string): Promise<boolean> {
	if (!URL.canParse(url) || !new URL(url).hostname.endsWith(".ts.net")) return false;
	return fetchMobileStatus().then((status) => !status.tailscaleHost, () => false);
}

function SkillSharingNote({ sharing }: { sharing: HostSkillSharing | undefined }) {
	const { t } = useTranslation();
	if (sharing?.failed) return <span className="mt-0.5 block text-error">{t("remote.shareSkills.failed")}</span>;
	if (sharing?.sync?.state === "outdated") return <span className="mt-0.5 block text-warning">{t("remote.shareSkills.outdated")}</span>;
	if (sharing?.sync?.state === "viewOnly") return <span className="mt-0.5 block text-warning">{t("remote.shareSkills.viewOnly")}</span>;
	return null;
}

function skillSkipReason(t: TFunction, skip: HostSkillSkip, host: string): string {
	switch (skip.reason) {
		case "folder": return t("settings.cloudSkills.skipReason.folder");
		case "unreadable": return skip.message ? t("remote.shareSkills.skip.unreadableBecause", { reason: skip.message }) : t("remote.shareSkills.skip.unreadable");
		case "refused": return t("remote.shareSkills.skip.refused", { host, reason: skip.message ?? "" });
		default: return t(`remote.shareSkills.skip.${skip.reason}`, { host });
	}
}

/** What each host was not sent or does not use. A skill that cannot leave this computer is listed once, not for every host. */
function leftOutSkills(sharing: HostSkillSharing[]): Array<{ key: string; hostId: string; skip: HostSkillSkip }> {
	const rows = new Map<string, { key: string; hostId: string; skip: HostSkillSkip }>();
	for (const { hostId, sync } of sharing) {
		for (const skip of sync?.skipped ?? []) {
			const key = skip.reason === "folder" || skip.reason === "unreadable" ? skip.folder : `${hostId}/${skip.folder}`;
			if (!rows.has(key)) rows.set(key, { key, hostId, skip });
		}
	}
	return [...rows.values()];
}

export function RemoteHostsSettings({ titleHidden }: { titleHidden?: boolean }) {
	const { status, session } = useCloudSession();
	return <RemoteHostsPage key={`${status}:${session?.user.id ?? ""}`} titleHidden={titleHidden} />;
}

function RemoteHostsPage({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const enabled = useUiStore((state) => state.remoteHosts);
	const setEnabled = useUiStore((state) => state.setRemoteHosts);
	const closeSettings = useUiStore((state) => state.closeSettings);
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const shell = useShellMaybe();
	const autoUpdate = useUiStore((state) => state.autoUpdateRemoteHosts);
	const setAutoUpdate = useUiStore((state) => state.setAutoUpdateRemoteHosts);
	const syncHarnessUpdates = useUiStore((state) => state.syncHarnessUpdates);
	const setSyncHarnessUpdates = useUiStore((state) => state.setSyncHarnessUpdates);
	const setPageOpen = useUiStore((state) => state.setRemoteHostsPageOpen);
	const shareSkills = useUiStore((state) => state.shareSkillsWithRemoteHosts);
	const setShareSkills = useUiStore((state) => state.setShareSkillsWithRemoteHosts);
	const skillSharing = useShareSkillsWithHosts();
	const leftOut = shareSkills ? leftOutSkills(skillSharing) : [];
	const { configured, status, signIn } = useCloudSession();
	const { settings } = useSettings();
	const signedIn = status === "authenticated";
	const cloudBaseUrl = signedIn ? settings?.cloudControlPlaneUrl ?? "" : "";
	const { available: localAuthAvailable } = useCloudLocalAuth();
	const openLocalSignIn = useLocalSignInDialogStore((state) => state.openDialog);
	const [saved, setSaved] = useState<SavedHost[]>([]);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState("");
	const [label, setLabel] = useState("");
	const [url, setUrl] = useState("");
	const [password, setPassword] = useState("");
	const [link, setLink] = useState("");
	const [byAddress, setByAddress] = useState(false);
	const [editing, setEditing] = useState<SavedHost | null>(null);
	const [busy, setBusy] = useState(false);
	const [formError, setFormError] = useState("");
	const [filledLink, setFilledLink] = useState<AddLink | null>(null);
	const [offeredLink, setOfferedLink] = useState<AddLink | null>(null);
	const [confirmingRemoval, setConfirmingRemoval] = useState<SavedHost | null>(null);
	const [confirmingUpdate, setConfirmingUpdate] = useState<(SavedHost & { version: string }) | null>(null);
	const [askingUpdate, setAskingUpdate] = useState("");
	const [replacing, setReplacing] = useState<Replacement | null>(null);
	const [removeBusy, setRemoveBusy] = useState(false);
	const [removeError, setRemoveError] = useState("");
	const formRef = useRef<HTMLFormElement>(null);
	const addressRef = useRef<HTMLInputElement>(null);
	const linkNoticeRef = useRef<HTMLDivElement>(null);
	const formInUseRef = useRef(false);
	const localVersion = useHostUpdateStore((state) => state.localVersion);
	const hostUpdates = useHostUpdateStore((state) => state.byUrl);
	const localUpdate = useUpdateStatus();
	const newest = (localUpdate.version && localVersion && ["available", "downloading", "preparing", "downloaded"].includes(localUpdate.state) && (compareVersions(localUpdate.version, localVersion) ?? 0) > 0 ? localUpdate.version : localVersion)?.replace(/^v/i, "");

	const load = async () => {
		setLoading(true);
		setLoadError("");
		try {
			setSaved(await listRemoteHosts());
		} catch (cause) {
			setLoadError(cause instanceof Error ? cause.message : t("remote.loadHostsFailed"));
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		if (status !== "loading") void load();
		// The bridge is fixed for the lifetime of this Settings page.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [status]);

	useEffect(() => {
		setPageOpen(true);
		return () => setPageOpen(false);
	}, [setPageOpen]);

	const formInUse = busy || editing !== null || link !== "" || label !== "" || url !== "" || password !== "";
	useEffect(() => {
		formInUseRef.current = formInUse;
	}, [formInUse]);

	const fillFromLink = (incoming: AddLink) => {
		formInUseRef.current = true;
		setEditing(null);
		setByAddress(true);
		setLink("");
		setLabel(incoming.label);
		setUrl(incoming.url);
		setPassword(incoming.code);
		setFormError("");
		setFilledLink(incoming);
		setOfferedLink(null);
	};

	useEffect(() => {
		if (status === "loading") return;
		let live = true;
		const take = async () => {
			const link = await aoBridge.remotes.takePendingAddLink() ?? undeliveredLink;
			undeliveredLink = null;
			if (!link) return;
			if (!live) {
				undeliveredLink = link;
				return;
			}
			if (formInUseRef.current) setOfferedLink(link);
			else fillFromLink(link);
		};
		void take();
		const off = aoBridge.remotes.onAddLink(() => void take());
		return () => {
			live = false;
			off();
		};
	}, [status]);

	useEffect(() => {
		if (offeredLink) formRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [offeredLink]);

	useEffect(() => {
		if (!filledLink) return;
		addressRef.current?.scrollIntoView?.({ block: "center" });
		// A long address makes the notice tall: show its start too, unless that hides the field.
		linkNoticeRef.current?.scrollIntoView?.({ block: "nearest" });
		addressRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [filledLink]);

	const askAppHost = async (host: SavedHost) => {
		if (askingUpdate) return;
		setAskingUpdate(host.url);
		useHostUpdateStore.getState().patch(host.url, { error: undefined, unconfirmed: undefined });
		try {
			const version = (await aoBridge.remotes.checkHostUpdate(host.url)).replace(/^v/i, "");
			setConfirmingUpdate((open) => open ?? { ...host, version });
		} catch (cause) {
			useHostUpdateStore.getState().patch(host.url, { error: hostUpdateError(cause) });
		} finally {
			setAskingUpdate("");
		}
	};

	const resetForm = () => {
		setEditing(null);
		setLabel("");
		setUrl("");
		setPassword("");
		setLink("");
		setFormError("");
		setFilledLink(null);
	};
	const pasting = !editing && !byAddress;
	const incomplete = pasting ? !link.trim() : !label.trim() || !url.trim() || (!editing?.hostId && !password);

	const save = async (replaceUrl?: string) => {
		if (incomplete) return;
		const pasted = pasting ? parsePairingLink(link) : null;
		if (pasting && !pasted) {
			setFormError(t("remote.pairingLinkInvalid"));
			return;
		}
		const known = pasted?.hostId ? saved.find((host) => host.hostId === pasted.hostId) : undefined;
		const nextLabel = pasted ? known?.label ?? fitHostLabel(pasted.name) : label.trim();
		const nextUrl = pasted?.url ?? withScheme(url.trim());
		const secret = pasted?.code ?? password;
		setBusy(true);
		setFormError("");
		try {
			const onlyRenamed = editing?.hostId && cloudBaseUrl && !secret && nextUrl === editing.url && nextLabel !== editing.label;
			if (onlyRenamed && await aoBridge.remotes.rename(editing.url, nextLabel)) {
				await load();
				resetForm();
				requestRemoteHostsRefresh();
				return;
			}
			// Old saved records have no identity, so re-pair them through add.
			const health = editing?.hostId
				? await aoBridge.remotes.update(editing.url, {
					label: nextLabel,
					url: nextUrl,
					...(secret ? { password: secret } : {}),
				})
				: await aoBridge.remotes.add({ label: nextLabel, url: nextUrl, password: secret }, ...(replaceUrl ? [replaceUrl] : []));
			if (typeof health === "object") {
				setReplacing({ ...health.savedElsewhere, nextUrl });
				return;
			}
			if (health === "offline") throw new Error(t(await tailscaleIsOff(nextUrl) ? "remote.tailscaleOffHere" : "remote.hostOffline"));
			if (health === "unauthorized") throw new Error(t("remote.hostUnauthorized"));
			if (health === "not-a-daemon") throw new Error(t("remote.hostNotDaemon"));
			if (health === "incompatible") throw new Error(t("remote.hostIncompatible"));
			if (editing?.hostId) await disconnectHost(editing.hostId);
			if (editing && !editing.hostId && editing.url !== nextUrl) await aoBridge.remotes.remove(editing.url);
			const current = (await listRemoteHosts()).find((item) => item.url === nextUrl);
			let linkFailure = "";
			if (current?.hostId && cloudBaseUrl) {
				await aoBridge.remotes.linkAccountHost(current.url).catch((cause: unknown) => {
					linkFailure = cause instanceof Error ? cause.message : t("remote.addHostFailed");
				});
			}
			await load();
			resetForm();
			setFormError(linkFailure);
			if (!enabled) setEnabled(true);
			requestRemoteHostsRefresh();
		} catch (cause) {
			setFormError(cause instanceof Error ? cause.message : t("remote.addHostFailed"));
		} finally {
			setBusy(false);
		}
	};

	const remove = async () => {
		if (!confirmingRemoval) return;
		setRemoveBusy(true);
		setRemoveError("");
		try {
			await removeRemoteHost(confirmingRemoval, cloudBaseUrl);
			await load();
			setConfirmingRemoval(null);
		} catch (cause) {
			setRemoveError(cause instanceof Error ? cause.message : t("remote.removeHostFailed"));
		} finally {
			setRemoveBusy(false);
		}
	};

	return <>
		<SettingsSection title={t("settings.remoteHosts")} sectionId="remoteHosts" titleHidden={titleHidden} grouped>
			<SettingsRow label={t("remote.enable")} description={t("remote.enableDescription")}>
				<Switch aria-label={t("remote.enable")} checked={enabled} onCheckedChange={setEnabled} />
			</SettingsRow>
			{configured && status === "unauthenticated" ? (
				<SettingsRow label={t("remote.aoCloud")} description={t("remote.signInDescription")}>
					<Button onClick={() => localAuthAvailable ? openLocalSignIn() : signIn()} size="sm" type="button" variant="quiet">
						{t("shell.signIn")}
					</Button>
				</SettingsRow>
			) : null}
		</SettingsSection>

		{signedIn ? <ThisComputerAccess /> : null}
		{status === "unauthenticated" ? <ThisComputerPairing /> : null}
		<MobileDevicesSection />

		<SettingsSection title={t("remote.savedHosts")} grouped>
			{loading && saved.length === 0 ? <div className="settings-row-bar text-sm text-settings-muted" role="status">{t("remote.loadingHosts")}</div> : null}
			{!loading && saved.length === 0 && !loadError ? <div className="settings-row-bar text-pretty text-sm text-settings-muted">{t("remote.emptyHosts")}</div> : null}
			{saved.length > 0 ? (
				<SettingsRow label={t("remote.autoUpdateHosts")} description={t("remote.autoUpdateHostsDescription")}>
					<Switch aria-label={t("remote.autoUpdateHosts")} checked={autoUpdate} onCheckedChange={setAutoUpdate} />
				</SettingsRow>
			) : null}
			{saved.length > 0 ? (
				<SettingsRow label={t("remote.syncHarnessUpdates")} description={t("remote.syncHarnessUpdatesDescription")}>
					<Switch aria-label={t("remote.syncHarnessUpdates")} checked={syncHarnessUpdates} onCheckedChange={setSyncHarnessUpdates} />
				</SettingsRow>
			) : null}
			{saved.length > 0 ? (
				<SettingsRow label={t("remote.shareSkills.label")} description={t("remote.shareSkills.description")}>
					<Switch aria-label={t("remote.shareSkills.label")} checked={shareSkills} onCheckedChange={setShareSkills} />
				</SettingsRow>
			) : null}
			{saved.map((host) => {
				const live = shell?.remoteHosts?.find((candidate) => candidate.url === host.url);
				const state = live && hostConnectionState(live, true);
				const version = hostUpdates[host.url]?.view?.version;
				const update = hostUpdateAction(hostUpdates[host.url], localVersion);
				const appHost = hostUpdates[host.url]?.view?.method === "app";
				const target = version && localVersion && (compareVersions(version, localVersion) ?? 0) < 0 ? newest : undefined;
				return (
				<SettingsRow
					key={host.url}
					icon={Server}
					label={host.label}
					description={host.hostId ? (
						<>
							{host.url}
							{state ? <span role="status">{` · ${state === "connected" ? t("devices.connected") : hostStatusText(state, "", t)}`}</span> : null}
							{version ? <span className="tabular-nums">{` · v${version.replace(/^v/i, "")}`}{target && appHost ? ` · ${t("remote.thisComputerVersion", { version: localVersion?.replace(/^v/i, "") })}` : null}{target && !appHost ? <>{" → "}<span className="text-foreground">{`v${target}`}</span></> : null}</span> : null}
							{update?.kind === "manual" ? <span className="mt-0.5 block text-warning">{t("shell.updateOnThatComputer")}</span> : null}
							{update?.kind === "failed" ? <span className="mt-0.5 block text-error" role="alert">{update.error || (update.unconfirmed ? t("remote.updateUnconfirmed") : t("shell.updateFailed"))}</span> : null}
							{shareSkills ? <SkillSharingNote sharing={skillSharing.find((entry) => entry.hostId === host.hostId)} /> : null}
						</>
					) : (
						<>
							{host.url}
							<span className="mt-0.5 block text-warning">{t("remote.repairRequired")}</span>
						</>
					)}
				>
					<div className="flex items-center gap-1">
						{update?.kind === "updating" ? <span className="flex items-center gap-1.5 px-2 text-xs text-settings-muted" role="status"><LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin" />{t("shell.updating")}</span> : null}
						{askingUpdate === host.url ? <span className="flex items-center gap-1.5 px-2 text-xs text-settings-muted" role="status"><LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin" />{t("session.statusChecking")}</span> : null}
						{askingUpdate !== host.url && (update?.kind === "update" || update?.kind === "failed") ? (
							<Button aria-label={t("shell.updateMachine", { name: host.label })} disabled={appHost && askingUpdate !== ""} onClick={() => { if (appHost) void askAppHost(host); else void startHostUpdate(host.url); }} size="sm" type="button" variant="quiet">
								{update.kind === "failed" ? t("notify.retry") : t("shell.update")}
							</Button>
						) : null}
						{state === "connected" ? (
							<Button aria-label={t("remote.newTaskOn", { label: host.label })} onClick={() => { closeSettings(); requestNewTask(STANDALONE_WORKSPACE_ID, host.hostId); }} size="sm" type="button" variant="quiet">
								{t("shell.newTask")}
							</Button>
						) : null}
						<Button aria-label={t("remote.editHost", { label: host.label })} disabled={busy || removeBusy} onClick={() => {
							setEditing(host);
							setLabel(host.label);
							setUrl(host.url);
							setPassword("");
							setFormError("");
							setFilledLink(null);
							formRef.current?.scrollIntoView?.({ block: "nearest" });
						}} size="icon-sm" type="button" variant="quiet"><Pencil aria-hidden="true" className="size-icon-md" /></Button>
						<Button aria-label={t("remote.removeHost", { label: host.label })} disabled={busy || removeBusy} onClick={() => {
							setConfirmingRemoval(host);
							setRemoveError("");
						}} size="icon-sm" type="button" variant="destructive-ghost"><Trash2 aria-hidden="true" className="size-icon-md" /></Button>
					</div>
				</SettingsRow>
				);
			})}
			{loadError ? (
				<SettingsRow label={t("remote.savedHosts")} description={<span className="text-error" role="alert">{loadError}</span>}>
					<Button onClick={() => void load()} size="sm" type="button" variant="quiet">{t("notify.retry")}</Button>
				</SettingsRow>
			) : null}
		</SettingsSection>

		{leftOut.length > 0 ? (
			<SettingsSection title={t("remote.shareSkills.leftOut")} description={t("settings.cloudSkills.skippedDescription")} grouped>
				{leftOut.map(({ key, hostId, skip }) => (
					<SettingsRow key={key} className="wrap-anywhere" label={skip.folder} description={skillSkipReason(t, skip, saved.find((host) => host.hostId === hostId)?.label ?? "")} />
				))}
			</SettingsSection>
		) : null}

		{/* The form wraps the whole section so its rows stay direct children of
		    the grouped card and pick up the card's dividers. */}
		<form className="flex w-full flex-col" onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); void save(); }} ref={formRef}>
			<SettingsSection title={editing ? t("remote.editHost", { label: editing.label }) : t("remote.addHost")} grouped>
				<p className="settings-content-row text-pretty text-control leading-4 text-settings-muted">{t(pasting ? "remote.setupHintLink" : "remote.setupHint")}{signedIn && !editing ? ` ${t("remote.addJoinsAccount")}` : ""}</p>
				{filledLink && !editing && !pasting ? (
					<div className="settings-content-row text-control leading-4" ref={linkNoticeRef}>
						<p className="text-pretty text-warning" role="status">{t("remote.filledFromLink")}{sendsCodeUnencrypted(url) ? <span className="mt-1 block">{t("remote.linkPlainHttp")}</span> : null}</p>
						{url.trim() ? <p className="mt-1 break-all text-foreground">{t("remote.linkConnectsTo", { address: withScheme(url.trim()) })}</p> : null}
					</div>
				) : null}
				{offeredLink ? (
					<SettingsRow label={t("remote.linkOffered")} description={<span className="wrap-anywhere" role="status">{t("remote.linkOfferedDescription", { name: offeredLink.label, address: offeredLink.url })}</span>}>
						<div className="flex items-center gap-1">
							<Button onClick={() => setOfferedLink(null)} size="sm" type="button" variant="quiet">{t("usage.plan.dismiss")}</Button>
							<Button disabled={busy} onClick={() => fillFromLink(offeredLink)} size="sm" type="button" variant="quiet">{t("remote.replace")}</Button>
						</div>
					</SettingsRow>
				) : null}
				{pasting ? (
					<SettingsRow label={t("remote.pairingLink")}><Input aria-label={t("remote.pairingLink")} autoComplete="off" className="w-80 max-w-full" disabled={busy} onChange={(event) => setLink(event.target.value)} required value={link} /></SettingsRow>
				) : (
					<>
						<SettingsRow label={t("remote.name")}><Input aria-label={t("remote.name")} className="w-80 max-w-full" disabled={busy} maxLength={64} onChange={(event) => setLabel(event.target.value)} required value={label} /></SettingsRow>
						<SettingsRow label={t("mobile.address")}><Input aria-label={t("mobile.address")} className="w-80 max-w-full" disabled={busy} inputMode="url" ref={addressRef} onChange={(event) => setUrl(event.target.value)} placeholder={t("remote.addressPlaceholder")} required value={url} /></SettingsRow>
						<SettingsRow label={t("remote.connectionPassword")}><Input aria-label={t("remote.connectionPassword")} autoComplete="off" className="w-80 max-w-full" disabled={busy} onChange={(event) => setPassword(event.target.value)} placeholder={editing?.hostId ? t("remote.keepPassword") : undefined} required={!editing?.hostId} type="password" value={password} /></SettingsRow>
					</>
				)}
				<div className="settings-content-row flex items-center justify-end gap-2">
					{formError ? <p className="mr-auto min-w-0 text-xs text-error" role="alert">{formError}</p> : null}
					{editing ? null : <Button disabled={busy} onClick={() => { setByAddress(!byAddress); setFormError(""); }} size="sm" type="button" variant="quiet">{t(byAddress ? "remote.usePairingLink" : "remote.useAddressAndCode")}</Button>}
					{editing ? <Button disabled={busy} onClick={resetForm} size="sm" type="button" variant="quiet">{t("confirm.cancel")}</Button> : null}
					<Button loading={busy} loadingLabel={t("remote.saving")} disabled={incomplete} size="sm" type="submit" variant="quiet">{editing ? t("remote.saveHost") : t("remote.addHost")}</Button>
				</div>
			</SettingsSection>
		</form>

		<ConfirmDialog
			confirmLabel={t("shell.update")}
			description={t("remote.updateAppDescription")}
			onConfirm={() => {
				if (confirmingUpdate) void startHostUpdate(confirmingUpdate.url, confirmingUpdate.version);
				setConfirmingUpdate(null);
			}}
			onOpenChange={(open) => { if (!open) setConfirmingUpdate(null); }}
			open={confirmingUpdate !== null}
			title={t("remote.updateAppTitle", { label: confirmingUpdate?.label, version: confirmingUpdate?.version })}
		/>
		<ConfirmDialog
			confirmLabel={t("remote.replace")}
			description={
				<>
					<span className="block break-all">{t("remote.replaceSaved", { url: replacing?.url })}</span>
					<span className="block break-all">{t("remote.replaceNew", { url: replacing?.nextUrl })}</span>
					<span className="mt-2 block">{t("remote.replaceHint", { label: replacing?.label })}{replacing?.lent ? ` ${t("remote.replaceStopsLend")}` : ""}</span>
				</>
			}
			initialFocus="cancel"
			onConfirm={() => {
				setReplacing(null);
				void save(replacing?.url);
			}}
			onOpenChange={(open) => { if (!open) setReplacing(null); }}
			open={replacing !== null}
			title={t("remote.replaceTitle", { label: replacing?.label })}
		/>
		<ConfirmDialog
			busy={removeBusy}
			confirmLabel={t("shell.remove")}
			description={confirmingRemoval?.hostId && cloudBaseUrl ? t("remote.removeAccountDescription", { label: confirmingRemoval.label }) : t("remote.removeDescription")}
			destructive
			error={removeError || null}
			onConfirm={() => void remove()}
			onOpenChange={(open) => { if (!open && !removeBusy) setConfirmingRemoval(null); }}
			open={confirmingRemoval !== null}
			title={t("remote.removeTitle", { label: confirmingRemoval?.label })}
		/>
	</>;
}

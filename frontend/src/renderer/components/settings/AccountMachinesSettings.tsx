import { useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Pencil, Server, Trash2 } from "@/components/app-icons";
import { requestRemoteHostsRefresh, type RemoteHost } from "../../hooks/useRemoteHosts";
import { useSettings } from "../../hooks/useSettings";
import { aoBridge } from "../../lib/bridge";
import { listRemoteHosts } from "../../lib/remote-host-list";
import { offlineReason } from "../../lib/remote-host-offline";
import { removeRemoteHost } from "../../lib/remote-host-removal";
import { savedRemoteHosts, subscribeSavedRemoteHosts, type SavedRemoteHost } from "../../lib/saved-remote-hosts";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

type Machine = Pick<RemoteHost, "hostId" | "label" | "url">;

/** The hosted web app's machines: the ones on the signed-in account, which is the only place it reads them from. */
export function AccountMachinesSettings({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const cloudBaseUrl = useSettings().settings?.cloudControlPlaneUrl ?? "";
	const live = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts);
	const machines = useQuery({ queryKey: ["account-machines", live], queryFn: listRemoteHosts, placeholderData: (previous) => previous });
	const [renaming, setRenaming] = useState<{ machine: Machine; label: string } | null>(null);
	const [removing, setRemoving] = useState<Machine | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const run = async (action: () => Promise<unknown>, fallback: string, done: () => void) => {
		setBusy(true);
		setError("");
		try {
			await action();
			requestRemoteHostsRefresh();
			await machines.refetch();
			done();
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : fallback);
		} finally {
			setBusy(false);
		}
	};

	const statusOf = (host: SavedRemoteHost | undefined): string => {
		if (!host || host.status === "connecting") return t("terminal.connecting");
		return host.status === "connected" ? t("devices.connected") : offlineReason(host as RemoteHost, t);
	};

	return (
		<>
			<SettingsSection title={t("settings.remoteHosts")} sectionId="remoteHosts" titleHidden={titleHidden} grouped>
				{machines.data?.map((machine) => (
					<SettingsRow
						key={machine.hostId}
						icon={Server}
						label={machine.label}
						description={statusOf(live.find((host) => host.hostId === machine.hostId))}
					>
						<div className="flex items-center gap-1">
							<Button
								aria-label={t("shell.renameSession", { title: machine.label })}
								onClick={() => {
									setError("");
									setRenaming({ machine, label: machine.label });
								}}
								size="icon-sm"
								type="button"
								variant="quiet"
							>
								<Pencil aria-hidden="true" className="size-icon-md" />
							</Button>
							<Button
								aria-label={t("remote.removeHost", { label: machine.label })}
								onClick={() => {
									setError("");
									setRemoving(machine);
								}}
								size="icon-sm"
								type="button"
								variant="destructive-ghost"
							>
								<Trash2 aria-hidden="true" className="size-icon-md" />
							</Button>
						</div>
					</SettingsRow>
				))}
				{machines.error ? (
					<SettingsRow label={t("settings.remoteHosts")} description={<span className="text-error" role="alert">{machines.error.message}</span>}>
						<Button onClick={() => void machines.refetch()} size="sm" type="button" variant="quiet">{t("notify.retry")}</Button>
					</SettingsRow>
				) : null}
				<p className="settings-content-row text-pretty text-control leading-4 text-settings-muted">
					{machines.data?.length === 0 ? `${t("webApp.noMachines")} ` : null}{t("webApp.machinesHint", { setting: t("remote.shareThisComputer") })}
				</p>
			</SettingsSection>

			<ConfirmDialog
				busy={busy}
				confirmDisabled={!renaming?.label.trim()}
				confirmLabel={t("shell.rename")}
				description={null}
				error={error || null}
				onConfirm={() => {
					if (renaming) void run(() => aoBridge.remotes.rename(renaming.machine.url, renaming.label.trim()), t("remote.renameThisComputerFailed"), () => setRenaming(null));
				}}
				onOpenChange={(open) => { if (!open) setRenaming(null); }}
				open={renaming !== null}
				title={t("shell.renameSession", { title: renaming?.machine.label })}
			>
				<Input
					aria-label={t("remote.name")}
					autoFocus
					disabled={busy}
					maxLength={64}
					onChange={(event) => setRenaming((current) => current && { ...current, label: event.target.value })}
					value={renaming?.label ?? ""}
				/>
			</ConfirmDialog>
			<ConfirmDialog
				busy={busy}
				confirmLabel={t("shell.remove")}
				description={t("remote.removeAccountDescription", { label: removing?.label })}
				destructive
				error={error || null}
				onConfirm={() => {
					if (removing) void run(() => removeRemoteHost(removing, cloudBaseUrl), t("remote.removeHostFailed"), () => setRemoving(null));
				}}
				onOpenChange={(open) => { if (!open) setRemoving(null); }}
				open={removing !== null}
				title={t("remote.removeTitle", { label: removing?.label })}
			/>
		</>
	);
}

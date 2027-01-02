import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Globe, Loader2, LogOut, MoreHorizontal, Pencil, Plus, RefreshCw, Search, Terminal, Trash2 } from "@/components/app-icons";
import { cloudUnavailableReason, useCloudConnectors } from "../../hooks/useCloudConnectors";
import { connectorKeyFrom, connectorsApi, connectorsQueryKey, useConnectors, type Connector } from "../../hooks/useConnectors";
import { ConfirmDialog } from "../ConfirmDialog";
import { EmptyState } from "../EmptyState";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Switch } from "../ui/switch";
import { connectorPresets, connectorShelves, type ConnectorPreset } from "./connectorCatalog";
import { ConnectorDialog } from "./ConnectorDialog";
import { ConnectorIcon } from "./ConnectorIcon";
import { ConnectorSignInDialog } from "./ConnectorSignInDialog";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const stepKeys = {
	reach: "settings.connectors.status.reach",
	start: "settings.connectors.status.start",
	"sign-in": "settings.connectors.status.signIn",
	initialize: "settings.connectors.status.initialize",
	"list tools": "settings.connectors.status.listTools",
} as const;

export function connectorTarget(connector: Pick<Connector, "transport" | "url" | "command" | "args">): string {
	if (connector.transport === "http") return (connector.url ?? "").replace(/^https?:\/\//, "");
	return [connector.command, ...connector.args].filter(Boolean).join(" ");
}

export function needsSignIn(connector: Pick<Connector, "auth" | "signedIn" | "status" | "transport">): boolean {
	return connector.transport === "http" && connector.auth === "oauth" && (connector.status === "needs_signin" || (!connector.signedIn && connector.status === "unchecked"));
}

export function ConnectorsSection({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const query = useConnectors();
	const [editing, setEditing] = useState<Connector | ConnectorPreset | "new" | null>(null);
	const [search, setSearch] = useState("");
	const [signingIn, setSigningIn] = useState<Connector | null>(null);
	const [removing, setRemoving] = useState<Connector | null>(null);
	const cloud = useCloudConnectors();
	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: connectorsQueryKey });
		cloud.resync();
	};

	const act = useMutation({
		mutationFn: async (action: { kind: "enable"; connector: Connector; enabled: boolean } | { kind: "test" | "signOut" | "remove"; connector: Connector }) => {
			const id = action.connector.id;
			if (action.kind === "enable") await connectorsApi.update(id, { enabled: action.enabled });
			else if (action.kind === "test") await connectorsApi.test(id);
			else if (action.kind === "signOut") await connectorsApi.signOut(id);
			else await connectorsApi.remove(id);
		},
		onSuccess: (_data, action) => {
			if (action.kind === "remove") setRemoving(null);
		},
		onSettled: refresh,
	});
	const busyId = act.isPending ? act.variables.connector.id : null;
	const all = query.data ?? [];
	const words = search.trim().toLowerCase();
	const matches = (...texts: (string | undefined)[]) => !words || texts.some((text) => text?.toLowerCase().includes(words));
	const connectors = all.filter((connector) => matches(connector.name, connector.key, connector.url, connector.command));
	const taken = new Set(all.flatMap((connector) => [connector.key, connector.presetId ?? ""]));
	const offered = query.data === undefined ? [] : connectorPresets.filter((preset) =>
		!taken.has(preset.id) && !taken.has(connectorKeyFrom(preset.name)) && matches(preset.name, preset.url, t(`settings.connectors.catalog.${preset.id}`)));
	const statusLine = (connector: Connector) => {
		if (!connector.enabled) return t("settings.connectors.status.off");
		if (needsSignIn(connector)) return t("settings.connectors.status.needsSignIn");
		if (connector.status === "needs_signin") return t("settings.connectors.status.signIn");
		if (connector.status === "connected") {
			return `${t("settings.connectors.status.connected")} · ${t("settings.connectors.status.tools", { count: connector.tools.length })}`;
		}
		if (connector.status === "unavailable") {
			const step = connector.statusDetail?.step as keyof typeof stepKeys | undefined;
			return step && stepKeys[step] ? t(stepKeys[step]) : t("settings.connectors.status.unavailable");
		}
		return t("settings.connectors.status.unchecked");
	};

	const cloudNote = (connector: Connector) => {
		if (!cloud.ready || !connector.enabled) return null;
		const reason = cloudUnavailableReason(connector, cloud.sending ? cloud.connectors : undefined);
		if (!reason) return null;
		return <span className="block text-warning" data-cloud-unavailable={reason}>{t([`settings.connectors.cloud.unavailable.${reason}`, "chat.connectors.cloudUnavailable"])}</span>;
	};

	return (
		<>
			<SettingsSection
				title={t("settings.connectors")}
				titleHidden={titleHidden}
				sectionId="connectors"
				grouped
				toolbar={(
					<div className="flex shrink-0 items-center gap-2 pb-3">
						<label className="flex h-9! min-w-0 flex-1 items-center gap-2 rounded-md border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-3">
							<Search aria-hidden="true" className="size-icon-md shrink-0 text-settings-muted" />
							<input
								aria-label={t("settings.connectors.search")}
								className="min-w-0 flex-1 bg-transparent text-sm text-settings-label outline-none placeholder:text-settings-muted"
								placeholder={t("settings.connectors.search")}
								value={search}
								onChange={(event) => setSearch(event.target.value)}
							/>
						</label>
					</div>
				)}
				action={(
					<Button type="button" variant="ghost" size="sm" onClick={() => setEditing("new")}>
						<Plus aria-hidden="true" />
						{t("settings.connectors.add")}
					</Button>
				)}
			>
				{query.isLoading ? (
					<div className="settings-row-bar text-caption text-settings-muted">
						<span className="flex items-center gap-2"><Loader2 className="size-icon-xs animate-spin" aria-hidden="true" /> {t("settings.connectors.loading")}</span>
					</div>
				) : query.error && query.data === undefined ? (
					<div className="settings-row-bar text-caption text-error" role="alert">{query.error.message}</div>
				) : connectors.length === 0 ? (
					all.length === 0 ? (
						<EmptyState className="px-6 py-8" scene="connectors" size="panel" title={t("settings.connectors.empty")} />
					) : (
						<div className="settings-row-bar text-caption text-settings-muted">{t("settings.connectors.noMatch")}</div>
					)
				) : (
					<div role="list" className="divide-y divide-border">
						{connectors.map((connector) => {
							const failed = connector.enabled && connector.status === "unavailable";
							const preset = connectorPresets.find((one) => one.id === connector.presetId || (connector.transport === "http" && one.url === connector.url));
							const tone = failed ? "text-error" : connector.enabled && (needsSignIn(connector) || connector.status === "needs_signin") ? "text-warning" : undefined;
							return (
								<SettingsRow
									key={connector.id}
									role="listitem"
									data-connector={connector.key}
									icon={preset ? undefined : connector.transport === "http" ? Globe : Terminal}
									leading={preset ? <ConnectorIcon presetId={preset.id} name={connector.name} /> : undefined}
									label={connector.name}
									description={(
										<>
											<span className="break-all font-mono text-xs">{connectorTarget(connector)}</span>
											<span className={tone} title={failed ? connector.statusDetail?.error : undefined}>{` · ${statusLine(connector)}`}</span>
											{cloudNote(connector)}
										</>
									)}
								>
									<div className="flex items-center gap-2">
									{needsSignIn(connector) && connector.enabled ? (
										<Button type="button" variant="secondary" size="sm" className="mr-1.5" onClick={() => setSigningIn(connector)}>
											{t("settings.connectors.signIn")}
										</Button>
									) : null}
									<Switch
										aria-label={t("settings.connectors.enabledAria", { name: connector.name })}
										checked={connector.enabled}
										disabled={busyId === connector.id}
										onCheckedChange={(enabled) => act.mutate({ kind: "enable", connector, enabled })}
									/>
									<DropdownMenu>
										<DropdownMenuTrigger asChild>
											<Button type="button" variant="quiet" size="icon" className="shrink-0" aria-label={t("settings.connectors.actions", { name: connector.name })}>
												{busyId === connector.id ? <Loader2 className="size-icon-md animate-spin" aria-hidden="true" /> : <MoreHorizontal className="size-icon-md" aria-hidden="true" />}
											</Button>
										</DropdownMenuTrigger>
										<DropdownMenuContent align="end" className="min-w-40">
											<DropdownMenuItem onSelect={() => act.mutate({ kind: "test", connector })}>
												<RefreshCw aria-hidden="true" />
												{t("settings.connectors.test")}
											</DropdownMenuItem>
											<DropdownMenuItem onSelect={() => setEditing(connector)}>
												<Pencil aria-hidden="true" />
												{t("settings.connectors.edit")}
											</DropdownMenuItem>
											{connector.signedIn ? (
												<DropdownMenuItem onSelect={() => act.mutate({ kind: "signOut", connector })}>
													<LogOut aria-hidden="true" />
													{t("settings.connectors.signOut")}
												</DropdownMenuItem>
											) : null}
											<DropdownMenuSeparator />
											<DropdownMenuItem
												className="text-destructive focus:text-destructive [&_svg]:text-destructive focus:[&_svg]:text-destructive"
												onSelect={() => setRemoving(connector)}
											>
												<Trash2 aria-hidden="true" />
												{t("settings.connectors.remove")}
											</DropdownMenuItem>
										</DropdownMenuContent>
									</DropdownMenu>
									</div>
								</SettingsRow>
							);
						})}
					</div>
				)}
				{act.error && !removing ? <div className="settings-row-bar text-caption text-error" role="alert">{act.error.message}</div> : null}
			</SettingsSection>
			<p className="px-(--settings-row-inset) text-control leading-4 text-settings-muted">{t("settings.connectors.note")}</p>
			{cloud.visible ? <CloudSyncSection cloud={cloud} /> : null}
			{connectorShelves.map((shelf) => {
				const presets = offered.filter((preset) => preset.shelf === shelf);
				if (presets.length === 0) return null;
				return (
					<SettingsSection key={shelf} title={t(`settings.connectors.shelf.${shelf}`)} grouped>
						<div role="list" aria-label={t(`settings.connectors.shelf.${shelf}`)} className="divide-y divide-border">
							{presets.map((preset) => (
								<SettingsRow
									key={preset.id}
									role="listitem"
									data-connector-preset={preset.id}
									leading={<ConnectorIcon presetId={preset.id} name={preset.name} />}
									label={preset.name}
									description={t(`settings.connectors.catalog.${preset.id}`)}
								>
									<Button type="button" variant="ghost" size="sm" aria-label={t("settings.connectors.catalogAddAria", { name: preset.name })} onClick={() => setEditing(preset)}>
										<Plus aria-hidden="true" />
										{t("settings.connectors.catalogAdd")}
									</Button>
								</SettingsRow>
							))}
						</div>
					</SettingsSection>
				);
			})}
			{editing ? (
				<ConnectorDialog
					connector={editing !== "new" && "key" in editing ? editing : undefined}
					preset={editing !== "new" && "shelf" in editing ? editing : undefined}
					onClose={() => setEditing(null)}
					onSaved={(saved) => {
						setEditing(null);
						void refresh();
						const first = saved[0];
						if (saved.length === 1 && first && needsSignIn(first)) setSigningIn(first);
						else void Promise.allSettled(saved.map((connector) => connectorsApi.test(connector.id))).then(refresh);
					}}
				/>
			) : null}
			{signingIn ? (
				<ConnectorSignInDialog
					connector={all.find((connector) => connector.id === signingIn.id) ?? signingIn}
					onClose={() => {
						setSigningIn(null);
						void refresh();
					}}
				/>
			) : null}
			<ConfirmDialog
				open={removing !== null}
				title={t("settings.connectors.removeTitle", { name: removing?.name ?? "" })}
				description={t("settings.connectors.removeBody")}
				confirmLabel={t("settings.connectors.remove")}
				destructive
				busy={act.isPending}
				error={removing && act.error ? act.error.message : null}
				onConfirm={() => {
					if (removing) act.mutate({ kind: "remove", connector: removing });
				}}
				onOpenChange={(open) => {
					if (!open) setRemoving(null);
				}}
			/>
		</>
	);
}

// Keep revocation available outside Developer mode without exposing local
// connector editing or enabling new uploads.
export function CloudConnectorStops() {
	const cloud = useCloudConnectors();
	return <CloudSyncSection cloud={cloud} stopOnly />;
}

function CloudSyncSection({ cloud, stopOnly = false }: { cloud: ReturnType<typeof useCloudConnectors>; stopOnly?: boolean }) {
	const { t } = useTranslation();
	const uploading = cloud.change.isPending && cloud.change.variables === true;
	const stoppingActive = cloud.change.isPending && cloud.change.variables === false;
	const canStop = uploading || cloud.sending || cloud.removalPending;
	return (
		<SettingsSection title={t("settings.connectors.cloud.title")} grouped>
			{cloud.hasActiveWorkspace ? (
				<>
					<SettingsRow activatesControl={false} label={t("settings.connectors.cloud.use", { workspace: cloud.workspace })} description={t("settings.connectors.cloud.useBody")}>
						<Switch
							aria-label={t("settings.connectors.cloud.use", { workspace: cloud.workspace })}
							checked={canStop && !stoppingActive}
							disabled={stoppingActive || (!canStop && (stopOnly || !cloud.ready || cloud.otherDesktop))}
							onCheckedChange={(on) => cloud.change.mutate(on)}
						/>
					</SettingsRow>
					{cloud.failed ? <div className="settings-row-bar text-caption text-error" role="alert">{t(cloud.stopNotSaved ? "settings.connectors.cloud.stopNotSaved" : "settings.connectors.cloud.failed")}</div> : null}
					{cloud.otherDesktop || cloud.unsupported || cloud.revoked || (!cloud.ready && !cloud.failed) ? (
						<div className="settings-row-bar text-caption text-settings-muted" role="status">
							{t(cloud.otherDesktop ? "settings.connectors.cloud.otherDesktop" : cloud.unsupported ? "settings.connectors.cloud.unsupported" : cloud.revoked ? "settings.connectors.cloud.unavailable.revoked" : "common.loading")}
						</div>
					) : null}
					{cloud.uploadPending && !cloud.change.isPending ? (
						<div className="settings-row-bar text-caption text-warning" role="status">{t("settings.connectors.cloud.uploadPending")}</div>
					) : null}
					{cloud.removalPending && !cloud.change.isPending ? (
						<div className="settings-row-bar text-caption text-warning" role="status" data-cloud-removal-pending>{t("settings.connectors.cloud.removalPending")}</div>
					) : null}
				</>
			) : null}
			{cloud.otherWorkspaces.map(workspace => {
				const label = t("settings.connectors.cloud.use", { workspace: workspace.name });
				const stopping = cloud.stopOther.variables === workspace.orgId;
				const failed = workspace.failed || (stopping && cloud.stopOther.isError);
				return (
					<div key={workspace.orgId}>
						<SettingsRow
							activatesControl={false}
							label={label}
							description={workspace.removalPending ? t("settings.connectors.cloud.removalPending") : undefined}
						>
							<Switch
								aria-label={label}
								checked
								disabled={stopping && cloud.stopOther.isPending}
								onCheckedChange={() => cloud.stopOther.mutate(workspace.orgId)}
							/>
						</SettingsRow>
						{failed ? <div className="settings-row-bar text-caption text-error" role="alert">{t(workspace.stopNotSaved ? "settings.connectors.cloud.stopNotSaved" : "settings.connectors.cloud.failed")}</div> : null}
					</div>
				);
			})}
		</SettingsSection>
	);
}

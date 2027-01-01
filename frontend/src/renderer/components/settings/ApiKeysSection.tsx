import { Plus, Trash2 } from "@/components/app-icons";
import { useId, useState, type ReactNode } from "react";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { CloudCpServiceKey, CloudCpServiceKeyComputer, CloudCpServiceKeyLevel } from "../../lib/cloud-cp";
import { formatRelativeTime } from "../../lib/usage-format";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { CopyButton } from "../chat/CopyButton";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const serviceKeysQueryKey = ["cloud-service-keys"] as const;
const LEVELS: CloudCpServiceKeyLevel[] = ["read", "operate", "manage"];
const EXPIRY = ["30", "90", "365", "Never"] as const;
const MAX_KEY_COMPUTERS = 10;

function computerLabels(linked: CloudCpServiceKeyComputer[]) {
	const withId = (computer: CloudCpServiceKeyComputer) => ({ ...computer, name: `${computer.name} (${computer.id})` });
	const labels = linked.map((computer) => linked.some((other) => other.id !== computer.id && other.name === computer.name)
		? withId(computer)
		: computer);
	return new Set(labels.map((computer) => computer.name)).size === linked.length ? labels : linked.map(withId);
}

export function ApiKeysSection({ titleHidden }: { titleHidden?: boolean }) {
	const { t, i18n } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const orgId = useCloudOrg().org?.id ?? "";
	const queryClient = useQueryClient();
	const keyList = queryOptions({
		queryKey: [...serviceKeysQueryKey, baseUrl, userId, orgId],
		enabled: ready && orgId !== "",
		queryFn: () => client.listServiceKeys(orgId),
	});
	const keys = useQuery(keyList);
	const identity = `${baseUrl}|${userId}|${orgId}`;
	const [editing, setEditing] = useState<{ key: CloudCpServiceKey; identity: string; trigger: HTMLButtonElement } | null>(null);
	const [creatingFor, setCreatingFor] = useState<string | null>(null);
	const [revoking, setRevoking] = useState<{ key: CloudCpServiceKey; identity: string } | null>(null);
	const [revokeBusy, setRevokeBusy] = useState(false);
	const [revokeError, setRevokeError] = useState("");
	const refresh = () => queryClient.invalidateQueries({ queryKey: serviceKeysQueryKey });

	const confirmRevoke = async () => {
		if (revoking?.identity !== identity) return;
		setRevokeBusy(true);
		setRevokeError("");
		try {
			await client.revokeServiceKey(orgId, revoking.key.id);
			setRevoking(null);
			await refresh();
		} catch (caught) {
			setRevokeError(caught instanceof Error ? caught.message : t("settings.apiKeys.revokeFailed"));
		} finally {
			setRevokeBusy(false);
		}
	};

	const now = new Date();
	const date = new Intl.DateTimeFormat(i18n.language, { day: "numeric", month: "short", year: "numeric" });
	const live = (keys.data?.keys ?? []).filter((key) => !key.revokedAt);
	const computers = keys.data?.computers && computerLabels(keys.data.computers);
	const listFormat = new Intl.ListFormat(i18n.language, { type: "unit" });
	const describe = (key: CloudCpServiceKey) => [
		t(`settings.apiKeys.level.${key.level}`),
		`…${key.last4}`,
		key.lastUsedAt ? t("settings.apiKeys.lastUsed", { when: formatRelativeTime(key.lastUsedAt, now, i18n.language) }) : t("settings.apiKeys.neverUsed"),
		!key.expiresAt
			? t("settings.apiKeys.neverExpires")
			: new Date(key.expiresAt) <= now
				? t("settings.apiKeys.expired", { date: date.format(new Date(key.expiresAt)) })
				: t("settings.apiKeys.expires", { date: date.format(new Date(key.expiresAt)) }),
		...(key.createdByName ? [t("settings.apiKeys.createdBy", { name: key.createdByName })] : []),
	].join(" · ");

	return (
		<>
			<SettingsSection
				title={t("settings.apiKeys.title")}
				sectionId="apiKeys"
				titleHidden={titleHidden}
				grouped
				action={
					<Button disabled={orgId === ""} onClick={() => setCreatingFor(identity)} size="sm" type="button" variant="quiet">
						<Plus aria-hidden="true" className="size-icon-md" />
						{t("settings.apiKeys.new")}
					</Button>
				}
			>
				{keys.isError ? (
					<div className="settings-row-bar text-xs text-error" role="alert">
						{keys.error instanceof Error ? keys.error.message : t("settings.apiKeys.loadFailed")}
					</div>
				) : keys.isPending ? (
					<div className="settings-row-bar text-sm text-settings-muted">{t("common.loading")}</div>
				) : live.length === 0 ? (
					<div className="settings-row-bar text-sm text-settings-muted">{t("settings.apiKeys.empty")}</div>
				) : (
					live.map((key) => (
						<SettingsRow key={key.id} data-testid="api-key" activatesControl={false} label={key.name} description={
								<>
									{describe(key)}
									{computers ? (
										<div className="mt-1">
											{t("settings.apiKeys.computers", {
												names: listFormat.format(computers.filter((computer) => computer.fixedAddress && key.computerIds?.includes(computer.id)).map((computer) => computer.name))
													|| t("settings.apiKeys.computersNone"),
											})}
											{" · "}
											<Button
												aria-label={t("settings.apiKeys.editComputersLabel", { name: key.name })}
												onClick={(event) => setEditing({ key, identity, trigger: event.currentTarget })}
												type="button"
												variant="link"
											>
												{t("settings.apiKeys.editComputers")}
											</Button>
										</div>
									) : null}
								</>
							}>
							<Button
								aria-label={t("settings.apiKeys.revokeLabel", { name: key.name })}
								className="size-control-sm"
								disabled={revokeBusy}
								onClick={() => setRevoking({ key, identity })}
								size="none"
								type="button"
								variant="quiet"
							>
								<Trash2 aria-hidden="true" className="size-icon-md" />
							</Button>
						</SettingsRow>
					))
				)}
			</SettingsSection>
			{editing?.identity === identity && computers ? (
				<EditKeyComputersDialog
					apiKey={editing.key}
					computers={computers}
					orgId={orgId}
					onClose={() => setEditing((current) => current === editing ? null : current)}
					onSaved={async (computerIds, form) => {
						const query = { queryKey: keyList.queryKey, exact: true };
						if (form.isConnected) {
							await queryClient.cancelQueries(query);
							if (form.isConnected) {
								queryClient.setQueryData(keyList.queryKey, (data) => data && {
									...data,
									keys: data.keys.map((key) => key.id === editing.key.id ? { ...key, computerIds } : key),
								});
							}
						}
						void queryClient.invalidateQueries(query);
					}}
					trigger={editing.trigger}
				/>
			) : null}
			{creatingFor === identity ? <NewApiKeyDialog orgId={orgId} onClose={() => setCreatingFor(null)} onCreated={() => void refresh()} /> : null}
			<ConfirmDialog
				open={revoking?.identity === identity}
				onOpenChange={(open) => {
					if (open || revokeBusy) return;
					setRevoking(null);
					setRevokeError("");
				}}
				title={revoking ? t("settings.apiKeys.revokeTitle", { name: revoking.key.name }) : ""}
				description={t("settings.apiKeys.revokeDescription")}
				confirmLabel={t("settings.apiKeys.revoke")}
				destructive
				busy={revokeBusy}
				error={revokeError || null}
				onConfirm={() => void confirmRevoke()}
			/>
		</>
	);
}

function EditKeyComputersDialog({
	apiKey, computers, orgId, onClose, onSaved, trigger,
}: {
	apiKey: CloudCpServiceKey;
	computers: CloudCpServiceKeyComputer[];
	orgId: string;
	onClose: () => void;
	onSaved: (computerIds: string[], form: HTMLFormElement) => Promise<void>;
	trigger: HTMLButtonElement;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const listId = useId();
	const [selected, setSelected] = useState(() => new Set(apiKey.computerIds));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const fixedComputers = computers.filter((computer) => computer.fixedAddress);
	const selectedIds = fixedComputers.filter((computer) => selected.has(computer.id)).map((computer) => computer.id);
	const atLimit = selectedIds.length >= MAX_KEY_COMPUTERS;
	const canSave = !busy && selectedIds.length <= MAX_KEY_COMPUTERS;
	const limitHintId = `${listId}-limit`;
	const save = async (form: HTMLFormElement) => {
		setBusy(true);
		setError("");
		try {
			await client.setServiceKeyComputers(orgId, apiKey.id, { computerIds: selectedIds });
			await onSaved(selectedIds, form);
			onClose();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : t("settings.apiKeys.computersSaveFailed"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent
				className={settingsDialogContentClass}
				showCloseButton={false}
				onCloseAutoFocus={(event) => {
					if (!trigger.isConnected) return;
					event.preventDefault();
					trigger.focus();
				}}
			>
				<div className={settingsDialogHeaderClass}>
					<DialogTitle className="settings-dialog-title">{t("settings.apiKeys.computersTitle", { name: apiKey.name })}</DialogTitle>
					<DialogDescription className="text-sm text-settings-muted">{t("settings.apiKeys.computersDescription")}</DialogDescription>
				</div>
				<form
					className={settingsDialogBodyClass}
					id={listId}
					onSubmit={(event) => {
						event.preventDefault();
						if (canSave) void save(event.currentTarget);
					}}
				>
					{computers.length === 0 ? <p className="text-sm text-settings-muted">{t("settings.apiKeys.computersEmpty")}</p> : null}
					{computers.map((computer) => {
						const id = `${listId}-${computer.id}`;
						const checked = computer.fixedAddress && selected.has(computer.id);
						const limited = computer.fixedAddress && !checked && atLimit;
						const descriptionId = computer.fixedAddress ? (limited ? limitHintId : undefined) : `${id}-hint`;
						return (
							<div className="flex min-h-control-sm items-center gap-2" key={computer.id}>
								<Checkbox
									aria-describedby={descriptionId}
									checked={checked}
									disabled={busy || !computer.fixedAddress || limited}
									id={id}
									onCheckedChange={(value) => {
										setError("");
										setSelected((previous) => {
											const next = new Set(previous);
											if (value === true) next.add(computer.id);
											else next.delete(computer.id);
											return next;
										});
									}}
								/>
								<Label className={computer.fixedAddress ? "min-w-0 break-words" : "min-w-0 break-words text-settings-muted"} htmlFor={id}>{computer.name}</Label>
								{!computer.fixedAddress ? <span className="text-xs text-settings-muted" id={`${id}-hint`}>{t("settings.apiKeys.needsFixedAddress")}</span> : null}
							</div>
						);
					})}
					{atLimit && fixedComputers.length > MAX_KEY_COMPUTERS
						? <p className="text-xs text-settings-muted" id={limitHintId}>{t("settings.apiKeys.computersLimit", { limit: MAX_KEY_COMPUTERS })}</p>
						: null}
					{error ? <p className="text-xs text-error" role="alert">{error}</p> : null}
				</form>
				<div className={settingsDialogFooterClass}>
					<DialogClose asChild>
						<Button disabled={busy} type="button" variant="secondary">{t("confirm.cancel")}</Button>
					</DialogClose>
					<Button disabled={!canSave} form={listId} type="submit" variant="primary">{t("settings.apiKeys.computersSave")}</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

function NewApiKeyDialog({ orgId, onClose, onCreated }: { orgId: string; onClose: () => void; onCreated: () => void }) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const [name, setName] = useState("");
	const [level, setLevel] = useState<CloudCpServiceKeyLevel>("operate");
	const [expiry, setExpiry] = useState<(typeof EXPIRY)[number]>("30");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [secret, setSecret] = useState("");
	const canCreate = !busy && name.trim() !== "";

	const create = async () => {
		setBusy(true);
		setError("");
		try {
			const created = await client.createServiceKey(orgId, { name: name.trim(), level, expiresInDays: expiry === "Never" ? null : Number(expiry) });
			setSecret(created.secret);
			onCreated();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : t("settings.apiKeys.createFailed"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent className={settingsDialogContentClass} showCloseButton={false}>
				<div className={settingsDialogHeaderClass}>
					<DialogTitle className="settings-dialog-title">{t(secret ? "settings.apiKeys.copyTitle" : "settings.apiKeys.newTitle")}</DialogTitle>
					{secret ? <DialogDescription className="text-sm text-settings-muted">{t("settings.apiKeys.copyDescription")}</DialogDescription> : null}
				</div>
				{secret ? (
					<div className={settingsDialogBodyClass}>
						<div className="flex items-center gap-2">
							<Input aria-label={t("settings.apiKeys.secret")} className="font-mono" readOnly value={secret} onFocus={(event) => event.currentTarget.select()} />
							<CopyButton text={secret} label={t("settings.apiKeys.copy")} copiedLabel={t("settings.apiKeys.copied")} compact />
						</div>
					</div>
				) : (
					<form
						className={settingsDialogBodyClass}
						id="api-key-form"
						onSubmit={(event) => {
							event.preventDefault();
							if (canCreate) void create();
						}}
					>
						<Field label={t("settings.apiKeys.name")}>
							{(id) => <Input id={id} autoFocus maxLength={100} placeholder={t("settings.apiKeys.namePlaceholder")} value={name} onChange={(event) => setName(event.target.value)} />}
						</Field>
						<Field label={t("settings.apiKeys.access")} hint={t(`settings.apiKeys.levelHint.${level}`)}>
							{() => (
								<SettingsOptionMenu
									aria-label={t("settings.apiKeys.access")}
									menuAlign="start"
									value={level}
									onChange={setLevel}
									options={LEVELS.map((value) => ({ value, label: t(`settings.apiKeys.level.${value}`) }))}
								/>
							)}
						</Field>
						<Field label={t("settings.apiKeys.expiry")}>
							{() => (
								<SettingsOptionMenu
									aria-label={t("settings.apiKeys.expiry")}
									menuAlign="start"
									value={expiry}
									onChange={setExpiry}
									options={EXPIRY.map((value) => ({ value, label: t(`settings.apiKeys.expiry${value}`) }))}
								/>
							)}
						</Field>
						{error ? <p className="text-xs text-error" role="alert">{error}</p> : null}
					</form>
				)}
				<div className={settingsDialogFooterClass}>
					{secret ? (
						<DialogClose asChild>
							<Button type="button" variant="primary">{t("settings.apiKeys.done")}</Button>
						</DialogClose>
					) : (
						<>
							<DialogClose asChild>
								<Button disabled={busy} type="button" variant="secondary">{t("confirm.cancel")}</Button>
							</DialogClose>
							<Button disabled={!canCreate} form="api-key-form" type="submit" variant="primary">
								{t("settings.apiKeys.create")}
							</Button>
						</>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
	const id = useId();
	return (
		<div className="grid gap-1.5">
			<Label className="text-xs font-normal text-muted-foreground" htmlFor={id}>
				{label}
			</Label>
			{children(id)}
			{hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
		</div>
	);
}

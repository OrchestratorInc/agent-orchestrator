import { Pencil, Plus, Trash2 } from "@/components/app-icons";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useConnectedHosts } from "../../hooks/useHostConnection";
import { useInvalidateProviderKeys, useProviderKeys } from "../../hooks/useProviderKeys";
import {
	removeSecretAccount,
	saveSecretAccount,
	useInvalidateSecretAccounts,
	useSecretAccounts,
	type SecretAccount,
} from "../../hooks/useSecretAccounts";
import { labelForHost } from "../../lib/host-clients";
import { LOCAL_HOST } from "../../lib/hosts";
import { ConfirmDialog } from "../ConfirmDialog";
import { SECRET_PROVIDER_NAME } from "../SecretFields";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const ACCOUNT_PLACEHOLDER = "my.1password.com";

/** The 1Password accounts secrets and API keys can be read from, on one computer. */
export function OnePasswordSection() {
	const { t } = useTranslation();
	const connected = useConnectedHosts();
	const [pickedHostId, setPickedHostId] = useState(LOCAL_HOST);
	const hostId = connected.includes(pickedHostId) ? pickedHostId : LOCAL_HOST;
	const accounts = useSecretAccounts(hostId);
	const invalidate = useInvalidateSecretAccounts(hostId);
	const [editing, setEditing] = useState<{ hostId: string; account?: SecretAccount }>();
	const [removing, setRemoving] = useState<{ hostId: string; account: SecretAccount }>();

	return (
		<SettingsSection
			title={SECRET_PROVIDER_NAME}
			sectionId="onePassword"
			description={t("settings.onePassword.description")}
			grouped
			toolbar={connected.length > 0 ? (
				<div className="flex justify-end pb-3">
					<SettingsOptionMenu
						aria-label={t("settings.harness.runsOn")}
						value={hostId}
						onChange={setPickedHostId}
						options={[
							{ value: LOCAL_HOST, label: t("settings.harness.thisComputer") },
							...connected.map((id) => ({ value: id, label: labelForHost(id) ?? id, group: t("remote.hosts") })),
						]}
					/>
				</div>
			) : undefined}
			action={(
				<Button onClick={() => setEditing({ hostId })} size="sm" type="button" variant="quiet">
					<Plus aria-hidden="true" className="size-icon-md" />
					{t("settings.onePassword.add")}
				</Button>
			)}
		>
			{accounts.isError ? (
				<div className="settings-row-bar text-xs text-destructive" role="alert">{accounts.error.message}</div>
			) : accounts.isPending ? (
				<div className="settings-row-bar text-sm text-muted-foreground">{t("common.loading")}</div>
			) : accounts.data.length === 0 ? (
				<div className="settings-row-bar text-sm text-muted-foreground">{t("settings.onePassword.empty")}</div>
			) : accounts.data.map((account) => (
				<SettingsRow key={account.id} label={account.name} description={account.account}>
					<div className="flex items-center gap-1">
						<Button aria-label={t("settings.secrets.editLabel", { name: account.name })} onClick={() => setEditing({ hostId, account })} size="icon-sm" title={t("settings.secrets.editLabel", { name: account.name })} type="button" variant="quiet">
							<Pencil aria-hidden="true" className="size-icon-sm" />
						</Button>
						<Button aria-label={t("settings.secrets.removeLabel", { name: account.name })} onClick={() => setRemoving({ hostId, account })} size="icon-sm" title={t("settings.secrets.removeLabel", { name: account.name })} type="button" variant="destructive-ghost">
							<Trash2 aria-hidden="true" className="size-icon-sm" />
						</Button>
					</div>
				</SettingsRow>
			))}
			{editing ? <AccountDialog {...editing} onClose={() => setEditing(undefined)} onSaved={invalidate} /> : null}
			{removing ? <RemoveAccountDialog {...removing} onClose={() => setRemoving(undefined)} onRemoved={invalidate} /> : null}
		</SettingsSection>
	);
}

function AccountDialog({ hostId, account, onClose, onSaved }: {
	hostId: string;
	account?: SecretAccount;
	onClose: () => void;
	onSaved: () => Promise<void>;
}) {
	const { t } = useTranslation();
	const id = useId();
	const [name, setName] = useState(account?.name ?? "");
	const [address, setAddress] = useState(account?.account ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const save = async () => {
		setBusy(true);
		setError("");
		try {
			await saveSecretAccount({ id: account?.id, name: name.trim(), account: address.trim() }, hostId);
			await onSaved();
			onClose();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : String(reason));
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent showCloseButton={false}>
				<DialogHeader>
					<DialogTitle>{account ? t("settings.secrets.editTitle", { name: account.name }) : t("settings.onePassword.add")}</DialogTitle>
					<DialogDescription>{t("settings.onePassword.readWith")}</DialogDescription>
				</DialogHeader>
				<form
					id={id}
					className="flex min-h-0 flex-col gap-4 overflow-y-auto"
					onSubmit={(event) => {
						event.preventDefault();
						if (!busy) void save();
					}}
				>
					<div className="grid gap-1.5">
						<label className="text-xs text-muted-foreground" htmlFor={`${id}-name`}>{t("settings.secrets.name")}</label>
						<Input id={`${id}-name`} autoFocus autoComplete="off" disabled={busy} placeholder={t("settings.onePassword.namePlaceholder")} value={name} onChange={(event) => setName(event.target.value)} />
					</div>
					<div className="grid gap-1.5">
						<label className="text-xs text-muted-foreground" htmlFor={`${id}-account`}>{t("settings.onePassword.account")}</label>
						<Input id={`${id}-account`} aria-describedby={`${id}-hint`} autoComplete="off" disabled={busy} placeholder={ACCOUNT_PLACEHOLDER} spellCheck={false} value={address} onChange={(event) => setAddress(event.target.value)} />
						<span id={`${id}-hint`} className="text-xs text-muted-foreground">{t("settings.onePassword.accountHint")}</span>
					</div>
					{error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
				</form>
				<DialogFooter className="flex-row justify-end">
					<Button type="button" variant="secondary" disabled={busy} onClick={onClose}>{t("confirm.cancel")}</Button>
					<Button type="submit" form={id} variant="primary" disabled={!name.trim() || !address.trim()} loading={busy} loadingLabel={t("settings.agentAccounts.saving")}>{account ? t("settings.secrets.save") : t("settings.secrets.create")}</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function RemoveAccountDialog({ hostId, account, onClose, onRemoved }: {
	hostId: string;
	account: SecretAccount;
	onClose: () => void;
	onRemoved: () => Promise<void>;
}) {
	const { t } = useTranslation();
	const providerKeys = useProviderKeys(hostId === LOCAL_HOST ? undefined : hostId);
	const invalidateKeys = useInvalidateProviderKeys(hostId === LOCAL_HOST ? undefined : hostId);
	const used = (providerKeys.data ?? []).filter((key) => key.reference?.accountId === account.id).map((key) => key.label);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const remove = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await removeSecretAccount(account.id, hostId);
			await Promise.all([onRemoved(), invalidateKeys()]);
			onClose();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : String(reason));
			setBusy(false);
		}
	};

	return (
		<ConfirmDialog
			open
			title={t("settings.secrets.removeTitle", { name: account.name })}
			description={!providerKeys.data ? "" : used.length > 0 ? t("settings.onePassword.removeUsed", { keys: used.join(", ") }) : t("settings.onePassword.removeUnused")}
			confirmLabel={t("settings.secrets.remove")}
			destructive
			busy={busy}
			error={error ?? providerKeys.error?.message}
			confirmDisabled={!providerKeys.data}
			onConfirm={() => void remove()}
			onOpenChange={(open) => !open && !busy && onClose()}
		/>
	);
}

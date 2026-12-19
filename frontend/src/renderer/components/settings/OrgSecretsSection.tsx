import { Plus, Trash2 } from "@/components/app-icons";
import { useState, type ComponentProps } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { formatRelativeTime } from "../../lib/usage-format";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { cn } from "../../lib/utils";
import { Label } from "../ui/label";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

export const orgSecretsQueryKey = ["cloud-org-secrets"] as const;

/**
 * A secret's value, masked, keeping line breaks: a password input drops them,
 * which breaks a pasted PEM key. Chromium masks a textarea with text-security.
 */
export function SecretValueField({ value, onChange, revealed = false, className, ...props }: Omit<ComponentProps<typeof Textarea>, "value" | "onChange"> & {
	value: string;
	onChange: (value: string) => void;
	revealed?: boolean;
}) {
	return (
		<div className={cn("min-w-0 flex-1", !revealed && "secret-masked")} data-masked={revealed ? undefined : "true"}>
			<Textarea
				{...props}
				autoComplete="off"
				spellCheck={false}
				rows={1}
				className={cn("field-sizing-content min-h-0 max-h-40 resize-none", className)}
				value={value}
				onChange={(event) => onChange(event.target.value)}
			/>
		</div>
	);
}

/** A name a project's Environment would take: a shell name, not an AO_ one. */
export function validSecretName(name: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !name.toUpperCase().startsWith("AO_");
}

/**
 * The organization's secrets, every new cloud session's environment. Values
 * are write-only: the control plane returns names alone, so a secret is
 * replaced, never shown. Only owners and admins (editable) change them.
 */
export function OrgSecretsSection({ titleHidden }: { titleHidden?: boolean }) {
	const { t, i18n } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const orgId = useCloudOrg().org?.id ?? "";
	const queryClient = useQueryClient();
	const queryKey = [...orgSecretsQueryKey, baseUrl, userId, orgId];
	const secrets = useQuery({
		queryKey,
		enabled: ready && orgId !== "",
		queryFn: ({ signal }) => client.listOrgSecrets(orgId, { signal }),
	});
	// A dialog belongs to the org it opened in: after a switch it closes, so it
	// never saves to or removes from another org.
	const identity = `${baseUrl}|${userId}|${orgId}`;
	// "" names a new secret; any other name replaces that one.
	const [editingState, setEditing] = useState<{ name: string; identity: string } | null>(null);
	const [removingState, setRemoving] = useState<{ name: string; identity: string } | null>(null);
	const editing = editingState?.identity === identity ? editingState.name : null;
	const removing = removingState?.identity === identity ? removingState.name : null;
	const [name, setName] = useState("");
	const [value, setValue] = useState("");
	// Another server, person or org closes both dialogs and drops what was typed.
	const [seenIdentity, setSeenIdentity] = useState(identity);
	if (seenIdentity !== identity) {
		setSeenIdentity(identity);
		setEditing(null);
		setRemoving(null);
		setName("");
		setValue("");
	}
	// A save or removal belongs to the org it started in: its busy state, error
	// and cleanup never touch a dialog opened since in another org.
	const [busyFor, setBusyFor] = useState<string | null>(null);
	const [errorState, setErrorState] = useState<{ identity: string; message: string } | null>(null);
	const busy = busyFor === identity;
	const error = errorState?.identity === identity ? errorState.message : "";
	const editable = secrets.data?.editable === true;
	const refresh = () => queryClient.invalidateQueries({ queryKey: orgSecretsQueryKey });
	const open = (secret: string) => { if (busyFor) return; setEditing({ name: secret, identity }); setName(secret); setValue(""); setErrorState(null); };
	const close = () => { if (!busy) { setEditing(null); setRemoving(null); setValue(""); setErrorState(null); } };
	const run = async (action: () => Promise<unknown>) => {
		const scope = identity;
		setBusyFor(scope);
		setErrorState(null);
		try {
			await action();
			await refresh();
			// Its own dialog closes even if another org is active now; no newer
			// dialog exists, since none opens while an operation runs.
			setEditing((current) => current?.identity === scope ? null : current);
			setRemoving((current) => current?.identity === scope ? null : current);
			setValue("");
		} catch (caught) {
			setErrorState({ identity: scope, message: caught instanceof Error ? caught.message : t("settings.orgSecrets.saveFailed") });
		} finally {
			setBusyFor(null);
		}
	};
	const trimmed = name.trim();
	// Adding a name that exists (any case) would quietly replace it, or near-duplicate it.
	const taken = editing === "" && (secrets.data?.secrets ?? []).some((secret) => secret.name.toUpperCase() === trimmed.toUpperCase());
	const nameError = trimmed === "" ? "" : !validSecretName(trimmed) ? t("settings.orgSecrets.invalidName") : taken ? t("settings.orgSecrets.nameTaken", { name: trimmed }) : "";
	const valueError = value.includes("\0") ? t("settings.orgSecrets.invalidValue") : "";
	const now = new Date();

	return (
		<>
			<SettingsSection
				title={t("settings.orgSecrets.title")}
				sectionId="orgSecrets"
				titleHidden={titleHidden}
				description={`${t("settings.orgSecrets.description")} ${editable ? t("settings.orgSecrets.writeOnly") : t("settings.orgSecrets.readOnly")}`}
				grouped
				action={editable ? (
					<Button onClick={() => open("")} size="sm" type="button" variant="quiet">
						<Plus aria-hidden="true" className="size-icon-md" />
						{t("settings.orgSecrets.add")}
					</Button>
				) : undefined}
			>
				{secrets.isError ? (
					<div className="settings-row-bar text-xs text-error" role="alert">
						{secrets.error instanceof Error ? secrets.error.message : t("settings.orgSecrets.loadFailed")}
					</div>
				) : secrets.isPending ? (
					<div className="settings-row-bar text-sm text-settings-muted">{t("common.loading")}</div>
				) : secrets.data.secrets.length === 0 ? (
					<div className="settings-row-bar text-sm text-settings-muted">{t("settings.orgSecrets.empty")}</div>
				) : (
					secrets.data.secrets.map((secret) => (
						<SettingsRow
							key={secret.name}
							data-testid="org-secret"
							label={<span className="font-mono">{secret.name}</span>}
							description={secret.updatedAt ? t("settings.orgSecrets.updated", { when: formatRelativeTime(secret.updatedAt, now, i18n.language) }) : undefined}
						>
							{editable ? (
								<>
									<Button aria-label={t("settings.orgSecrets.replaceLabel", { name: secret.name })} onClick={() => open(secret.name)} size="sm" type="button" variant="quiet">
										{t("settings.orgSecrets.replace")}
									</Button>
									<Button
										aria-label={t("settings.orgSecrets.removeLabel", { name: secret.name })}
										className="size-control-sm"
										onClick={() => { if (!busyFor) { setRemoving({ name: secret.name, identity }); setErrorState(null); } }}
										size="none"
										type="button"
										variant="quiet"
									>
										<Trash2 aria-hidden="true" className="size-icon-md" />
									</Button>
								</>
							) : null}
						</SettingsRow>
					))
				)}
			</SettingsSection>
			<ConfirmDialog
				open={editing !== null}
				onOpenChange={(next) => { if (!next) close(); }}
				title={editing ? t("settings.orgSecrets.replaceTitle", { name: editing }) : t("settings.orgSecrets.addTitle")}
				description={t("settings.orgSecrets.dialogDescription")}
				confirmLabel={t("settings.orgSecrets.save")}
				busy={busy}
				error={error || nameError || valueError || null}
				confirmDisabled={!validSecretName(trimmed) || taken || value === "" || valueError !== ""}
				onConfirm={() => void run(() => client.setOrgSecret(orgId, trimmed, value))}
			>
				<div className="flex flex-col gap-3">
					{editing === "" ? (
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="org-secret-name">{t("settings.orgSecrets.name")}</Label>
							<Input id="org-secret-name" autoComplete="off" spellCheck={false} value={name} onChange={(event) => setName(event.target.value)} />
						</div>
					) : null}
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="org-secret-value">{t("settings.orgSecrets.value")}</Label>
						<SecretValueField id="org-secret-value" value={value} onChange={setValue} />
					</div>
				</div>
			</ConfirmDialog>
			<ConfirmDialog
				open={removing !== null}
				onOpenChange={(next) => { if (!next) close(); }}
				title={removing ? t("settings.orgSecrets.removeTitle", { name: removing }) : ""}
				description={t("settings.orgSecrets.removeDescription")}
				confirmLabel={t("settings.orgSecrets.remove")}
				destructive
				busy={busy}
				error={error || null}
				onConfirm={() => { if (removing) void run(() => client.deleteOrgSecret(orgId, removing)); }}
			/>
		</>
	);
}

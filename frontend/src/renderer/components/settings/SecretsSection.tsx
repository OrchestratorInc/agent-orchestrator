import { Pencil, Plus, Trash2 } from "@/components/app-icons";
import { useId, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { CloudCpSecret, CloudCpSecretInjection, CloudCpSecretMode, CloudCpSecretScope, CloudCpUpdateSecretRequest } from "../../lib/cloud-cp";
import { CloudCpError } from "../../lib/cloud-cp";
import { formatRelativeTime } from "../../lib/usage-format";
import { useCloudCp } from "../../hooks/useCloudCp";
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
import { Textarea } from "../ui/textarea";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const secretsQueryKey = ["cloud-secrets"] as const;
const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const MODES: CloudCpSecretMode[] = ["proxy", "machine"];
const INJECTIONS: CloudCpSecretInjection["kind"][] = ["header", "query", "basic"];

type PendingSecret = { identity: string; orgId: string; scope: CloudCpSecretScope };

type Draft = {
	name: string;
	value: string;
	mode: CloudCpSecretMode;
	hosts: string;
	methods: string;
	injection: CloudCpSecretInjection["kind"];
	header: string;
	template: string;
	param: string;
	username: string;
	file: boolean;
	rateLimit: string;
};

const listOf = (text: string) => text.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
const MAX_RATE_LIMIT = 600;
type SecretMethod = NonNullable<CloudCpUpdateSecretRequest["methods"]>[number];
const METHODS: readonly SecretMethod[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const isMethod = (method: string): method is SecretMethod => (METHODS as readonly string[]).includes(method);
const methodsOf = (text: string) => listOf(text).map((method) => method.toUpperCase());

/** Whether host is one of hosts: exactly, or a subdomain of a *.domain entry (never the domain itself). */
function hostAllowed(hosts: string[], host: string) {
	return hosts.some((allowed) => allowed.startsWith("*.")
		? host.endsWith(allowed.slice(1)) && host.length > allowed.length - 1
		: host === allowed);
}

/**
 * Whether saving draft lets the stored value go somewhere it could not
 * before: into the machine, to a host the secret did not match, or into a
 * different header, query parameter or kind of injection. The control plane
 * refuses such a change without the value (SECRET_VALUE_REQUIRED).
 */
export function draftWidensSecret(secret: CloudCpSecret, draft: Draft) {
	if (draft.mode === "machine") return secret.mode !== "machine";
	if (secret.mode !== "proxy") return false;
	const hosts = listOf(draft.hosts).map((host) => host.toLowerCase());
	if (hosts.some((host) => !hostAllowed(secret.hosts, host))) return true;
	const before = secret.injection;
	if (!before) return true;
	if (before.kind !== draft.injection) return true;
	if (draft.injection === "header") return (before.header ?? "").toLowerCase() !== draft.header.trim().toLowerCase();
	if (draft.injection === "query") return (before.param ?? "") !== draft.param.trim();
	return false;
}

const rateLimitOf = (text: string) => /^\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN;

export function draftFromSecret(secret?: CloudCpSecret): Draft {
	return {
		name: secret?.name ?? "",
		value: "",
		mode: secret?.mode ?? "proxy",
		hosts: (secret?.hosts ?? []).join(", "),
		methods: (secret?.methods ?? []).join(", "),
		injection: secret?.injection?.kind ?? "header",
		header: secret?.injection?.header ?? "Authorization",
		template: secret?.injection?.template ?? "Bearer {value}",
		param: secret?.injection?.param ?? "",
		username: secret?.injection?.username ?? "",
		file: secret?.file ?? false,
		rateLimit: String(secret?.rateLimitPerMinute ?? 60),
	};
}

/** The request body a draft saves: the whole rule set, the value only when one was typed. */
export function secretInput(draft: Draft) {
	const proxy = draft.mode === "proxy";
	const injection: CloudCpSecretInjection | undefined = !proxy ? undefined
		: draft.injection === "header" ? { kind: "header", header: draft.header.trim(), template: draft.template }
		: draft.injection === "query" ? { kind: "query", param: draft.param.trim() }
		: { kind: "basic", username: draft.username };
	return {
		...(draft.value ? { value: draft.value } : {}),
		mode: draft.mode,
		hosts: proxy ? listOf(draft.hosts).map((host) => host.toLowerCase()) : [],
		methods: proxy ? methodsOf(draft.methods).filter(isMethod) : [],
		...(injection ? { injection } : {}),
		file: !proxy && draft.file,
		rateLimitPerMinute: Number.isFinite(rateLimitOf(draft.rateLimit)) ? rateLimitOf(draft.rateLimit) : 60,
	};
}

/**
 * Write-only secrets for Cloud sessions: a project's (scope is the project)
 * or the signed-in person's own ("me"). Values are typed here and never come
 * back; the list shows names, hosts and when they changed.
 */
export function SecretsSection({ orgId, scope, titleHidden }: { orgId: string; scope: CloudCpSecretScope; titleHidden?: boolean }) {
	const { t, i18n } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const scopeKey = scope === "me" ? "me" : scope.projectId;
	const queryKey = [...secretsQueryKey, baseUrl, userId, orgId, scopeKey];
	const secrets = useQuery({
		queryKey,
		enabled: ready && orgId !== "",
		retry: false,
		queryFn: ({ signal }) => client.listSecrets(orgId, scope, { signal }),
	});
	const identity = queryKey.join("\u0000");
	const [editing, setEditing] = useState<PendingSecret & { secret?: CloudCpSecret } | null>(null);
	const [removing, setRemoving] = useState<PendingSecret & { secret: CloudCpSecret } | null>(null);
	const [removeBusy, setRemoveBusy] = useState(false);
	const [removeError, setRemoveError] = useState("");
	const [openedFor, setOpenedFor] = useState(identity);
	if (openedFor !== identity) {
		setOpenedFor(identity);
		setEditing(null);
		setRemoving(null);
		setRemoveError("");
	}
	const pending = { identity, orgId, scope };
	const refreshFor = (orgIdFor: string, scopeFor: CloudCpSecretScope) => queryClient.invalidateQueries({
		queryKey: [...secretsQueryKey, baseUrl, userId, orgIdFor, scopeFor === "me" ? "me" : scopeFor.projectId],
	});
	const editable = secrets.data?.editable === true;
	const now = new Date();

	const confirmRemove = async () => {
		if (!removing || removing.identity !== identity) return;
		setRemoveBusy(true);
		setRemoveError("");
		try {
			await client.deleteSecret(removing.orgId, removing.scope, removing.secret.name, removing.secret.updatedAt);
			setRemoving((current) => current === removing ? null : current);
			await refreshFor(removing.orgId, removing.scope);
		} catch (caught) {
			if (caught instanceof CloudCpError && caught.status === 412) void refreshFor(removing.orgId, removing.scope);
			setRemoveError(caught instanceof CloudCpError && caught.status === 412 ? t("settings.secrets.stale")
				: caught instanceof Error ? caught.message : t("settings.secrets.removeFailed"));
		} finally {
			setRemoveBusy(false);
		}
	};

	const describe = (secret: CloudCpSecret) => [
		secret.mode === "machine" ? t("settings.secrets.modeMachineShort") : secret.hosts.join(", "),
		...(secret.hint ? [`…${secret.hint}`] : []),
		t("settings.secrets.updated", { when: formatRelativeTime(secret.valueUpdatedAt, now, i18n.language) }),
	].join(" · ");

	return (
		<>
			<SettingsSection
				title={t("settings.secrets.title")}
				sectionId="secrets"
				titleHidden={titleHidden}
				description={t(scope === "me" ? "settings.secrets.personalDescription" : "settings.secrets.projectDescription")}
				grouped
				action={editable ? (
					<Button onClick={() => setEditing(pending)} size="sm" type="button" variant="quiet">
						<Plus aria-hidden="true" className="size-icon-md" />
						{t("settings.secrets.add")}
					</Button>
				) : undefined}
			>
				{!ready ? (
					<div className="settings-row-bar text-sm text-muted-foreground">{t("settings.cloudProject.signIn")}</div>
				) : secrets.isError ? (
					<div className="settings-row-bar text-xs text-destructive" role="alert">
						{secrets.error instanceof Error ? secrets.error.message : t("settings.secrets.loadFailed")}
					</div>
				) : secrets.isPending ? (
					<div className="settings-row-bar text-sm text-muted-foreground">{t("common.loading")}</div>
				) : secrets.data.secrets.length === 0 ? (
					<div className="settings-row-bar text-sm text-muted-foreground">{t("settings.secrets.empty")}</div>
				) : (
					secrets.data.secrets.map((secret) => (
						<SettingsRow key={secret.name} data-testid="secret" label={<span className="font-mono">{secret.name}</span>} description={describe(secret)}>
							{editable ? (
								<div className="flex items-center gap-1">
									<Button aria-label={t("settings.secrets.editLabel", { name: secret.name })} onClick={() => setEditing({ ...pending, secret })} size="icon-sm" title={t("settings.secrets.editLabel", { name: secret.name })} type="button" variant="quiet">
										<Pencil aria-hidden="true" className="size-icon-sm" />
									</Button>
									<Button aria-label={t("settings.secrets.removeLabel", { name: secret.name })} disabled={removeBusy} onClick={() => setRemoving({ ...pending, secret })} size="icon-sm" title={t("settings.secrets.removeLabel", { name: secret.name })} type="button" variant="destructive-ghost">
										<Trash2 aria-hidden="true" className="size-icon-sm" />
									</Button>
								</div>
							) : null}
						</SettingsRow>
					))
				)}
			</SettingsSection>
			{editing?.identity === identity ? (
				<SecretDialog
					orgId={editing.orgId}
					scope={editing.scope}
					secret={editing.secret}
					onClose={() => setEditing((current) => current === editing ? null : current)}
					onSaved={() => void refreshFor(editing.orgId, editing.scope)}
				/>
			) : null}
			<ConfirmDialog
				open={removing?.identity === identity}
				onOpenChange={(open) => {
					if (open || removeBusy) return;
					setRemoving(null);
					setRemoveError("");
				}}
				title={removing ? t("settings.secrets.removeTitle", { name: removing.secret.name }) : ""}
				description={t(removing?.secret.mode === "machine" ? "settings.secrets.removeDescriptionMachine" : "settings.secrets.removeDescription")}
				confirmLabel={t("settings.secrets.remove")}
				destructive
				busy={removeBusy}
				error={removeError || null}
				onConfirm={() => void confirmRemove()}
			/>
		</>
	);
}

function SecretDialog({ orgId, scope, secret, onClose, onSaved }: {
	orgId: string;
	scope: CloudCpSecretScope;
	secret?: CloudCpSecret;
	onClose: () => void;
	onSaved: () => void;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const formId = useId();
	const [draft, setDraft] = useState(() => draftFromSecret(secret));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const creating = secret === undefined;
	const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
		setError("");
		setDraft((current) => ({ ...current, [key]: value }));
	};
	const problem = (() => {
		if (creating && !SECRET_NAME.test(draft.name)) return t("settings.secrets.nameInvalid");
		if (creating && draft.value === "") return t("settings.secrets.valueRequired");
		if (draft.mode === "proxy" && listOf(draft.hosts).length === 0) return t("settings.secrets.hostsRequired");
		if (draft.mode === "proxy" && draft.injection === "header" && (draft.header.trim() === "" || draft.template.split("{value}").length !== 2)) return t("settings.secrets.templateInvalid");
		if (draft.mode === "proxy" && draft.injection === "query" && draft.param.trim() === "") return t("settings.secrets.paramRequired");
		if (draft.mode === "proxy" && !methodsOf(draft.methods).every(isMethod)) return t("settings.secrets.methodsInvalid", { methods: METHODS.join(", ") });
		const rateLimit = rateLimitOf(draft.rateLimit);
		if (draft.mode === "proxy" && !(rateLimit >= 1 && rateLimit <= MAX_RATE_LIMIT)) return t("settings.secrets.rateLimitInvalid", { max: MAX_RATE_LIMIT });
		if (!creating && draft.value === "" && draftWidensSecret(secret, draft)) return t("settings.secrets.valueRequiredToWiden");
		return "";
	})();

	const save = async () => {
		if (problem) {
			setError(problem);
			return;
		}
		setBusy(true);
		setError("");
		try {
			const input = secretInput(draft);
			if (creating) await client.createSecret(orgId, scope, { name: draft.name, value: draft.value, ...input });
			else await client.updateSecret(orgId, scope, secret.name, secret.updatedAt, input);
			onSaved();
			onClose();
		} catch (caught) {
			if (caught instanceof CloudCpError && caught.status === 412) onSaved();
			setError(caught instanceof CloudCpError && caught.status === 412 ? t("settings.secrets.stale")
				: caught instanceof Error ? caught.message : t("settings.secrets.saveFailed"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent className={settingsDialogContentClass} showCloseButton={false}>
				<div className={settingsDialogHeaderClass}>
					<DialogTitle className="settings-dialog-title">{creating ? t("settings.secrets.addTitle") : t("settings.secrets.editTitle", { name: secret.name })}</DialogTitle>
					<DialogDescription className="text-sm text-muted-foreground">{t("settings.secrets.writeOnly")}</DialogDescription>
				</div>
				<form
					className={settingsDialogBodyClass}
					id={formId}
					onSubmit={(event) => {
						event.preventDefault();
						if (!busy) void save();
					}}
				>
					{creating ? (
						<Field label={t("settings.secrets.name")} hint={t(draft.mode === "machine" ? "settings.secrets.nameHintMachine" : "settings.secrets.nameHint", { name: draft.name || "NAME" })}>
							{(id) => <Input id={id} autoFocus autoComplete="off" className="font-mono" maxLength={128} spellCheck={false} value={draft.name} onChange={(event) => set("name", event.target.value.toUpperCase())} />}
						</Field>
					) : null}
					<Field label={creating ? t("settings.secrets.value") : t("settings.secrets.newValue")} hint={creating ? undefined : t("settings.secrets.keepValue")}>
						{(id) => draft.mode === "machine" ? (
							<Textarea id={id} autoComplete="off" className="font-mono [-webkit-text-security:disc]" rows={3} spellCheck={false} value={draft.value} onChange={(event) => set("value", event.target.value)} />
						) : (
							<Input id={id} autoComplete="new-password" className="font-mono" spellCheck={false} type="password" value={draft.value} onChange={(event) => set("value", event.target.value)} />
						)}
					</Field>
					<Field label={t("settings.secrets.mode")} hint={t(draft.mode === "machine" ? "settings.secrets.modeMachineHint" : "settings.secrets.modeProxyHint")}>
						{() => (
							<SettingsOptionMenu
								aria-label={t("settings.secrets.mode")}
								menuAlign="start"
								value={draft.mode}
								onChange={(mode) => set("mode", mode)}
								options={MODES.map((value) => ({ value, label: t(`settings.secrets.modes.${value}`) }))}
							/>
						)}
					</Field>
					{draft.mode === "proxy" ? (
						<>
							<Field label={t("settings.secrets.hosts")} hint={t("settings.secrets.hostsHint")}>
								{(id) => <Input id={id} autoComplete="off" className="font-mono" spellCheck={false} value={draft.hosts} onChange={(event) => set("hosts", event.target.value)} />}
							</Field>
							<Field label={t("settings.secrets.injection")}>
								{() => (
									<SettingsOptionMenu
										aria-label={t("settings.secrets.injection")}
										menuAlign="start"
										value={draft.injection}
										onChange={(kind) => set("injection", kind)}
										options={INJECTIONS.map((value) => ({ value, label: t(`settings.secrets.injections.${value}`) }))}
									/>
								)}
							</Field>
							{draft.injection === "header" ? (
								<div className="grid grid-cols-2 gap-2">
									<Field label={t("settings.secrets.header")}>
										{(id) => <Input id={id} autoComplete="off" className="font-mono" spellCheck={false} value={draft.header} onChange={(event) => set("header", event.target.value)} />}
									</Field>
									<Field label={t("settings.secrets.template")}>
										{(id) => <Input id={id} autoComplete="off" className="font-mono" spellCheck={false} value={draft.template} onChange={(event) => set("template", event.target.value)} />}
									</Field>
								</div>
							) : draft.injection === "query" ? (
								<Field label={t("settings.secrets.param")}>
									{(id) => <Input id={id} autoComplete="off" className="font-mono" spellCheck={false} value={draft.param} onChange={(event) => set("param", event.target.value)} />}
								</Field>
							) : (
								<Field label={t("settings.secrets.username")}>
									{(id) => <Input id={id} autoComplete="off" spellCheck={false} value={draft.username} onChange={(event) => set("username", event.target.value)} />}
								</Field>
							)}
							<div className="grid grid-cols-2 gap-2">
								<Field label={t("settings.secrets.methods")} hint={t("settings.secrets.methodsHint")}>
									{(id) => <Input id={id} autoComplete="off" className="font-mono" spellCheck={false} value={draft.methods} onChange={(event) => set("methods", event.target.value)} />}
								</Field>
								<Field label={t("settings.secrets.rateLimit")}>
									{(id) => <Input id={id} inputMode="numeric" type="number" value={draft.rateLimit} onChange={(event) => set("rateLimit", event.target.value)} />}
								</Field>
							</div>
						</>
					) : (
						<>
							<p className="text-xs text-warning" role="note">{t("settings.secrets.machineWarning")}</p>
							<div className="flex min-h-control-sm items-center gap-2">
								<Checkbox checked={draft.file} id={`${formId}-file`} onCheckedChange={(value) => set("file", value === true)} />
								<Label className="min-w-0 break-words" htmlFor={`${formId}-file`}>{t("settings.secrets.asFile", { name: draft.name || secret?.name || "NAME" })}</Label>
							</div>
						</>
					)}
					{error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
				</form>
				<div className={settingsDialogFooterClass}>
					<DialogClose asChild>
						<Button disabled={busy} type="button" variant="secondary">{t("confirm.cancel")}</Button>
					</DialogClose>
					<Button disabled={busy} form={formId} type="submit" variant="primary">{creating ? t("settings.secrets.create") : t("settings.secrets.save")}</Button>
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

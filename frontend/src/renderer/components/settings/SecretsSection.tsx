import { Pencil, Plus, Trash2 } from "@/components/app-icons";
import { useId, useRef, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { CloudCpSecret, CloudCpSecretInjection, CloudCpSecretMode, CloudCpSecretScope, CloudCpUpdateSecretRequest } from "../../lib/cloud-cp";
import { CloudCpError } from "../../lib/cloud-cp";
import { describeCloudError } from "../../lib/cloud-error-copy";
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
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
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

const hostSet = (hosts: string[]) => [...new Set(hosts.map((host) => host.toLowerCase()))].sort().join(" ");

/**
 * Whether saving draft changes where the stored value goes: its mode, its
 * hosts or its injection, in either direction. The control plane refuses such
 * a change without the value (SECRET_VALUE_REQUIRED).
 */
export function draftMovesSecret(secret: CloudCpSecret, draft: Draft) {
	if (draft.mode !== secret.mode) return true;
	if (draft.mode !== "proxy") return false;
	if (hostSet(listOf(draft.hosts)) !== hostSet(secret.hosts)) return true;
	const before = secret.injection;
	const after = secretInput(draft).injection;
	if (!before || !after) return before !== after;
	return before.kind !== after.kind || (before.header ?? "").toLowerCase() !== (after.header ?? "").toLowerCase()
		|| (before.template ?? "") !== (after.template ?? "") || (before.param ?? "") !== (after.param ?? "")
		|| (before.username ?? "") !== (after.username ?? "");
}

const lineCount = (value: string) => value.split(/\r\n|\r|\n/).length;
const headerUnsafe = (value: string) => [...value].some((character) => {
	const code = character.charCodeAt(0);
	return (code < 0x20 && code !== 0x09) || code === 0x7f;
});

/** What to say when a change or removal fails: the secret moved on, it is gone, or Cloud could not be reached. */
function secretErrorMessage(caught: unknown, t: TFunction, fallback: string) {
	if (caught instanceof CloudCpError && caught.status === 412) return t("settings.secrets.stale");
	if (caught instanceof CloudCpError && caught.status === 404) return t("settings.secrets.gone");
	if (!(caught instanceof CloudCpError)) return t("cloudError.unreachable");
	return describeCloudError(caught, t, fallback).summary;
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
		...(proxy && Number.isFinite(rateLimitOf(draft.rateLimit)) ? { rateLimitPerMinute: rateLimitOf(draft.rateLimit) } : {}),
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
			if (caught instanceof CloudCpError && caught.status === 404) {
				setRemoving((current) => current === removing ? null : current);
				await refreshFor(removing.orgId, removing.scope);
				return;
			}
			if (caught instanceof CloudCpError && caught.status === 412) void refreshFor(removing.orgId, removing.scope);
			setRemoveError(secretErrorMessage(caught, t, t("settings.secrets.removeFailed")));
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
				toolbar={(
					<p className="px-(--settings-row-inset) pb-3 text-pretty text-control leading-4 text-settings-muted">
						{t(scope === "me" ? "settings.secrets.personalDescription" : "settings.secrets.projectDescription")}
					</p>
				)}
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
						{secrets.error instanceof CloudCpError ? describeCloudError(secrets.error, t, t("settings.secrets.loadFailed")).summary : t("cloudError.unreachable")}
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
									<Tooltip>
										<TooltipTrigger asChild>
											<Button aria-label={t("settings.secrets.editLabel", { name: secret.name })} onClick={() => setEditing({ ...pending, secret })} size="icon-sm" type="button" variant="quiet">
												<Pencil aria-hidden="true" className="size-icon-sm" />
											</Button>
										</TooltipTrigger>
										<TooltipContent>{t("settings.secrets.editLabel", { name: secret.name })}</TooltipContent>
									</Tooltip>
									<Tooltip>
										<TooltipTrigger asChild>
											<Button aria-label={t("settings.secrets.removeLabel", { name: secret.name })} disabled={removeBusy} onClick={() => setRemoving({ ...pending, secret })} size="icon-sm" type="button" variant="destructive-ghost">
												<Trash2 aria-hidden="true" className="size-icon-sm" />
											</Button>
										</TooltipTrigger>
										<TooltipContent>{t("settings.secrets.removeLabel", { name: secret.name })}</TooltipContent>
									</Tooltip>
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
	const fileRef = useRef<HTMLInputElement>(null);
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
		if (draft.mode === "proxy" && draft.injection === "header" && headerUnsafe(draft.value)) return t("settings.secrets.valueOneLine");
		if (draft.mode === "proxy" && listOf(draft.hosts).length === 0) return t("settings.secrets.hostsRequired");
		if (draft.mode === "proxy" && draft.injection === "header" && (draft.header.trim() === "" || draft.template.split("{value}").length !== 2)) return t("settings.secrets.templateInvalid");
		if (draft.mode === "proxy" && draft.injection === "query" && draft.param.trim() === "") return t("settings.secrets.paramRequired");
		if (draft.mode === "proxy" && !methodsOf(draft.methods).every(isMethod)) return t("settings.secrets.methodsInvalid", { methods: METHODS.join(", ") });
		const rateLimit = rateLimitOf(draft.rateLimit);
		if (draft.mode === "proxy" && !(rateLimit >= 1 && rateLimit <= MAX_RATE_LIMIT)) return t("settings.secrets.rateLimitInvalid", { max: MAX_RATE_LIMIT });
		if (!creating && draft.value === "" && draftMovesSecret(secret, draft)) return t("settings.secrets.valueRequiredToWiden");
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
			if (caught instanceof CloudCpError && (caught.status === 412 || caught.status === 404)) onSaved();
			setError(secretErrorMessage(caught, t, t("settings.secrets.saveFailed")));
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
						{(id) => lineCount(draft.value) > 1 ? (
							<div className="flex min-h-control-sm items-center justify-between gap-2" id={id}>
								<span className="text-sm text-muted-foreground" role="status">{t("settings.secrets.multilineValue", { lines: lineCount(draft.value) })}</span>
								<Button onClick={() => set("value", "")} size="sm" type="button" variant="quiet">{t("settings.secrets.clearValue")}</Button>
							</div>
						) : (
							<Input
								id={id}
								autoComplete="new-password"
								className="font-mono"
								spellCheck={false}
								type="password"
								value={draft.value}
								onChange={(event) => set("value", event.target.value)}
								onPaste={(event) => {
									const pasted = event.clipboardData.getData("text");
									if (lineCount(pasted.replace(/[\r\n]+$/, "")) < 2) return;
									event.preventDefault();
									set("value", pasted);
								}}
							/>
						)}
					</Field>
					{draft.mode === "machine" ? (
						<div>
							<Button onClick={() => fileRef.current?.click()} size="sm" type="button" variant="quiet">{t("settings.secrets.loadFromFile")}</Button>
							<input
								aria-hidden="true"
								className="hidden"
								data-testid="secret-value-file"
								onChange={(event) => {
									const file = event.target.files?.[0];
									event.target.value = "";
									if (file) void file.text().then((text) => set("value", text));
								}}
								ref={fileRef}
								tabIndex={-1}
								type="file"
							/>
						</div>
					) : null}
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

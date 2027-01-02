import { Cpu, LoaderCircle, MoreHorizontal, Plus, Server } from "@/components/app-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { computeConnectionsQueryKey, useComputeConnections, useComputeProviders } from "../../hooks/useCompute";
import { useOrgCoderConfig } from "../../hooks/useOrgCoderConfig";
import { CloudCpError, type CloudCpComputeConnection, type CloudCpComputeProvider, type CloudCpComputeProviderField } from "../../lib/cloud-cp";
import { cloudMeQueryKey } from "../../lib/cloud-offering";
import {
	reportComputeConnectionAdded,
	reportComputeConnectionFailed,
	reportComputeConnectionPrepared,
	reportComputeConnectionValidated,
	type ComputeConnectionStage,
} from "../../lib/cloud-telemetry";
import { computePrepareRequired, computeProviderLabel, computeReadiness, computeStatusText, type ComputeReadiness } from "../../lib/compute";
import { useCloudSession } from "../../lib/cloud-session";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/**
 * Settings > Compute: the org's own compute accounts that sessions can run on
 * (bring-your-own compute), for organization admins. Each connection shows its
 * provider, whether its key checked out, whether its account is prepared, and
 * how many sessions run on it; adding one takes the provider's own fields,
 * with keys masked and never shown again. A Coder connection keeps its own
 * page and shows here read-only. The catalog shows this page only while the
 * offering lists byo_compute; the outer component reads only the daemon cloud
 * gate, so a local-only app never mounts the cloud hooks.
 */
export function ComputeSettingsSection({ titleHidden }: { titleHidden?: boolean }) {
	const { cloudEnabled } = useCloudGate();
	if (!cloudEnabled) return null;
	return <ComputeSettingsSectionInner titleHidden={titleHidden} />;
}

type RowBusy = "validate" | "prepare";

function ComputeSettingsSectionInner({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const { status } = useCloudSession();
	const { client } = useCloudCp();
	const { org } = useCloudOrg();
	const offering = useCloudOffering();
	const queryClient = useQueryClient();
	const providers = useComputeProviders();
	const connections = useComputeConnections();
	const coder = useOrgCoderConfig();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const orgId = org?.id ?? "";
	const [adding, setAdding] = useState(false);
	const [rotating, setRotating] = useState<CloudCpComputeConnection | null>(null);
	const [deleting, setDeleting] = useState<CloudCpComputeConnection | null>(null);
	const [busy, setBusy] = useState<Record<string, RowBusy>>({});
	const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
	// Accounts this page started preparing, so their outcome is reported once.
	const preparing = useRef(new Set<string>());

	const providerOf = (connection: CloudCpComputeConnection) => providers.data?.find((provider) => provider.type === connection.provider);
	const refresh = () => queryClient.invalidateQueries({ queryKey: computeConnectionsQueryKey });
	const putConnection = (updated: CloudCpComputeConnection) => {
		queryClient.setQueriesData<CloudCpComputeConnection[]>({ queryKey: computeConnectionsQueryKey }, (current) =>
			current?.some((connection) => connection.id === updated.id)
				? current.map((connection) => (connection.id === updated.id ? updated : connection))
				: [updated, ...(current ?? [])]);
	};
	const failureText = (error: unknown, fallback: string) =>
		adminRefusal(error) ? t("settings.compute.adminOnly") : error instanceof Error && error.message ? error.message : fallback;
	const fail = (connection: CloudCpComputeConnection, stage: ComputeConnectionStage, error: unknown, fallback: string) => {
		reportComputeConnectionFailed(connection.provider, stage, error instanceof CloudCpError ? error.code : undefined);
		setRowErrors((errors) => ({ ...errors, [connection.id]: failureText(error, fallback) }));
	};
	const run = async (connection: CloudCpComputeConnection, kind: RowBusy) => {
		setBusy((current) => ({ ...current, [connection.id]: kind }));
		setRowErrors(({ [connection.id]: _cleared, ...rest }) => rest);
		try {
			if (kind === "validate") {
				const checked = await client.validateComputeConnection(orgId, connection.id);
				putConnection(checked);
				reportComputeConnectionValidated(checked.provider, checked.validation.state === "valid", checked.validation.errorCode);
			} else {
				const started = await client.prepareComputeConnection(orgId, connection.id);
				putConnection(started);
				if (started.prepare.state === "ready") reportComputeConnectionPrepared(started.provider);
				else preparing.current.add(started.id);
			}
		} catch (error) {
			fail(connection, kind, error, t(kind === "validate" ? "settings.compute.validateFailed" : "settings.compute.prepareStartFailed"));
		} finally {
			setBusy(({ [connection.id]: _done, ...rest }) => rest);
			void refresh();
		}
	};

	// A prepare this page started reports how it ended once the list shows it.
	useEffect(() => {
		for (const connection of connections.data ?? []) {
			if (!preparing.current.has(connection.id)) continue;
			if (connection.prepare.state === "ready") {
				preparing.current.delete(connection.id);
				reportComputeConnectionPrepared(connection.provider);
			} else if (connection.prepare.state === "failed") {
				preparing.current.delete(connection.id);
				reportComputeConnectionFailed(connection.provider, "prepare", connection.prepare.errorCode);
			}
		}
	}, [connections.data]);

	if (status !== "authenticated") {
		return (
			<SettingsSection title={t("settings.compute.title")} sectionId="compute" titleHidden={titleHidden} grouped>
				<p className="settings-row-bar text-sm text-settings-muted">{t("settings.compute.signIn")}</p>
			</SettingsSection>
		);
	}

	// The org's own Coder connection is listed read-only (managed on its own
	// page); a control plane that does not list it is read from coder-config.
	const list = (connections.data ?? []).filter((connection) => !connection.readOnly);
	const listedCoder = (connections.data ?? []).find((connection) => connection.readOnly);
	const coderConnected = Boolean(listedCoder) || (offering.customCoder && coder.data != null);
	// A section heading's action is a ghost button (SettingsSection). Its pill
	// overhangs by its own padding (px-2.5), so the label ends on the rows'
	// right content edge, over their "..." column.
	const addButton = (
		<Button type="button" variant="ghost" size="sm" className={ADD_BUTTON_CLASS} disabled={!providers.data?.length} onClick={() => setAdding(true)} data-compute-add="">
			<Plus className="size-icon-sm" aria-hidden="true" />
			{t("settings.compute.add")}
		</Button>
	);

	return (
		<>
			<SettingsSection title={t("settings.compute.connections")} sectionId="compute" titleHidden={titleHidden} grouped action={addButton}>
				{connections.isLoading ? (
					<div className="settings-row-bar justify-start gap-2 text-sm text-settings-muted" role="status">
						<LoaderCircle className="size-icon-sm animate-spin" aria-hidden="true" />
						<span>{t("settings.compute.loading")}</span>
					</div>
				) : connections.isError ? (
					<SettingsRow label={t("settings.compute.connections")} description={<span className="text-error" role="alert">{t("settings.compute.loadFailed")}</span>}>
						<Button type="button" variant="quiet" size="sm" onClick={() => void connections.refetch()}>{t("settings.compute.retry")}</Button>
					</SettingsRow>
				) : list.length === 0 && !coderConnected ? (
					<p className="settings-row-bar text-pretty text-sm text-settings-muted">{t("settings.compute.empty")}</p>
				) : null}
				{list.map((connection) => (
					<ComputeConnectionRow
						key={connection.id}
						connection={connection}
						provider={providerOf(connection)}
						providers={providers.data}
						busy={busy[connection.id]}
						error={rowErrors[connection.id]}
						onValidate={() => void run(connection, "validate")}
						onPrepare={() => void run(connection, "prepare")}
						onRotate={() => setRotating(connection)}
						onDelete={() => setDeleting(connection)}
					/>
				))}
				{coderConnected ? (
					<SettingsRow icon={Server} label={listedCoder?.label || t("settings.coder.navLabel")} description={t("settings.compute.coderDescription")} data-compute-coder="">
						<Button type="button" variant="quiet" size="sm" onClick={() => openGlobalSettings("coder")}>{t("settings.compute.coderOpen")}</Button>
					</SettingsRow>
				) : null}
			</SettingsSection>
			{adding && providers.data ? (
				<AddComputeConnectionDialog
					orgId={orgId}
					providers={providers.data}
					onClose={() => setAdding(false)}
					onAdded={(connection) => {
						setAdding(false);
						putConnection(connection);
						reportComputeConnectionAdded(connection.provider);
						// A new key is checked at once, as a connected integration is.
						void run(connection, "validate");
					}}
				/>
			) : null}
			{rotating ? (
				<RotateKeyDialog
					orgId={orgId}
					connection={rotating}
					provider={providerOf(rotating)}
					onClose={() => setRotating(null)}
					onSaved={(connection) => {
						setRotating(null);
						putConnection(connection);
						void run(connection, "validate");
					}}
				/>
			) : null}
			{deleting ? (
				<DeleteConnectionDialog
					orgId={orgId}
					connection={deleting}
					onClose={() => setDeleting(null)}
					onDeleted={() => {
						const removed = deleting;
						setDeleting(null);
						queryClient.setQueriesData<CloudCpComputeConnection[]>({ queryKey: computeConnectionsQueryKey }, (current) => current?.filter((connection) => connection.id !== removed.id));
						void refresh();
						// A connection that was the org's default cloud sandbox falls back to a built-in one.
						void queryClient.invalidateQueries({ queryKey: cloudMeQueryKey });
					}}
				/>
			) : null}
		</>
	);
}

/** Add connection's classes beside its ghost variant: the icon gap and the optical overhang. */
const ADD_BUTTON_CLASS = "gap-1.5 -mr-2.5";

/**
 * A refusal for the person's role: the contract's ORG_ADMIN_REQUIRED, or any
 * 403 on a compute route (a control plane may answer a member with a plain
 * "forbidden", whose message is about access to the org, not the role).
 */
function adminRefusal(error: unknown): boolean {
	return error instanceof CloudCpError && (error.code === "ORG_ADMIN_REQUIRED" || error.status === 403);
}

/** The next step a connection needs, as its row's one visible action. */
function nextStep(readiness: ComputeReadiness): "validate" | "rotate" | "prepare" | "prepareAgain" | undefined {
	switch (readiness) {
		case "unvalidated":
			return "validate";
		case "invalid":
			return "rotate";
		case "needs_prepare":
			return "prepare";
		case "prepare_failed":
			return "prepareAgain";
		default:
			return undefined;
	}
}

function ComputeConnectionRow({ connection, provider, providers, busy, error, onValidate, onPrepare, onRotate, onDelete }: {
	connection: CloudCpComputeConnection;
	provider: CloudCpComputeProvider | undefined;
	providers: CloudCpComputeProvider[] | undefined;
	busy: RowBusy | undefined;
	error: string | undefined;
	onValidate: () => void;
	onPrepare: () => void;
	onRotate: () => void;
	onDelete: () => void;
}) {
	const { t } = useTranslation();
	const readiness = computeReadiness(connection, provider);
	const working = busy !== undefined || readiness === "preparing";
	const status = busy === "validate" ? t("settings.compute.status.checking") : busy === "prepare" ? t("settings.compute.status.preparing") : computeStatusText(t, connection, readiness);
	const failed = !busy && (readiness === "invalid" || readiness === "prepare_failed");
	const step = busy ? undefined : nextStep(readiness);
	const canPrepare = connection.validation.state === "valid" && computePrepareRequired(provider, connection) && readiness !== "preparing";
	const stepAction = step === "validate" ? onValidate : step === "rotate" ? onRotate : onPrepare;
	const stepLabel = step === "validate"
		? t("settings.compute.validate")
		: step === "rotate"
			? t("settings.compute.rotate")
			: step === "prepare" ? t("settings.compute.prepare") : t("settings.compute.prepareAgain");
	const description = (
		<>
			<span>{computeProviderLabel(connection.provider, providers)}</span>
			<span aria-hidden="true">{" · "}</span>
			<span className={cn("inline-flex items-center gap-1", failed && "text-error")} role={failed ? "alert" : working ? "status" : undefined} data-compute-status={busy ? `${busy}ing` : readiness}>
				{working ? <LoaderCircle className="size-icon-xs animate-spin text-status-working" aria-hidden="true" /> : null}
				{status}
			</span>
			{connection.sessionsActive > 0 ? (
				<>
					<span aria-hidden="true">{" · "}</span>
					<span className="tabular-nums">{t("settings.compute.activeSessions", { count: connection.sessionsActive })}</span>
				</>
			) : null}
			{error ? <span className="mt-0.5 block text-error" role="alert">{error}</span> : null}
		</>
	);
	return (
		<SettingsRow icon={Cpu} label={connection.label} description={description} data-compute-connection={connection.id}>
			<div className="flex items-center gap-1">
				{step ? (
					<Button type="button" variant="quiet" size="sm" onClick={stepAction} data-compute-next={step}>{stepLabel}</Button>
				) : null}
				<DropdownMenu modal={false}>
					<DropdownMenuTrigger asChild>
						<Button type="button" variant="quiet" size="icon-sm" aria-label={t("settings.compute.moreActions", { label: connection.label })} disabled={busy !== undefined}>
							<MoreHorizontal className="size-icon-md" aria-hidden="true" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-44">
						<DropdownMenuItem onSelect={onValidate}>{t("settings.compute.validate")}</DropdownMenuItem>
						{canPrepare ? (
							<DropdownMenuItem onSelect={onPrepare}>
								{connection.prepare.state === "none" ? t("settings.compute.prepare") : t("settings.compute.prepareAgain")}
							</DropdownMenuItem>
						) : null}
						<DropdownMenuItem onSelect={onRotate} disabled={!provider}>{t("settings.compute.rotate")}</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem variant="destructive" onSelect={onDelete}>{t("settings.compute.delete")}</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
		</SettingsRow>
	);
}

/** One provider field in a connection form: secrets masked, examples as placeholders. */
function ComputeField({ id, field, value, placeholder, disabled, inputRef, onChange, onEnter }: {
	id: string;
	field: CloudCpComputeProviderField;
	/** The field's input, for a dialog that starts on it. */
	inputRef?: Ref<HTMLInputElement>;
	value: string;
	placeholder?: string;
	disabled: boolean;
	onChange: (value: string) => void;
	onEnter: () => void;
}) {
	const { t } = useTranslation();
	const hintId = `${id}-hint`;
	const enter = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
		event.preventDefault();
		onEnter();
	};
	if (field.kind === "select") {
		// A choice sits on its label's line, as the app's other dialog selects do.
		return (
			<div className="flex flex-col gap-1.5" data-compute-field={field.key}>
				<div className="flex items-center justify-between gap-3">
					<span className="flex items-baseline gap-2 text-control font-medium text-settings-label">
						{field.label}
						{field.required ? null : <span className="text-caption font-normal text-settings-muted">{t("settings.compute.optional")}</span>}
					</span>
					<SettingsOptionMenu<string>
						aria-label={field.label}
						aria-describedby={field.help ? hintId : undefined}
						value={value}
						placeholder={placeholder ?? t("settings.compute.choose")}
						disabled={disabled}
						options={(field.options ?? []).map((option) => ({ value: option.value, label: option.label }))}
						onChange={onChange}
					/>
				</div>
				{field.help ? <p id={hintId} className="text-caption leading-4 text-settings-muted">{field.help}</p> : null}
			</div>
		);
	}
	let control: ReactNode;
	if (field.kind === "text") {
		control = (
			<textarea
				id={id}
				rows={4}
				spellCheck={false}
				data-field="textarea"
				aria-describedby={field.help ? hintId : undefined}
				className="w-full min-w-0 resize-y rounded-(--radius-control) border border-transparent bg-input/50 px-3 py-2 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground"
				disabled={disabled}
				placeholder={placeholder}
				value={value}
				onChange={(event) => onChange(event.target.value)}
			/>
		);
	} else {
		control = (
			<Input
				ref={inputRef}
				id={id}
				type={field.kind === "secret" ? "password" : "text"}
				inputMode={field.kind === "url" ? "url" : undefined}
				autoComplete="off"
				spellCheck={false}
				aria-describedby={field.help ? hintId : undefined}
				className={cn(field.kind !== "string" && "font-mono text-xs")}
				disabled={disabled}
				placeholder={placeholder}
				value={value}
				onChange={(event) => onChange(event.target.value)}
				onKeyDown={enter}
			/>
		);
	}
	return (
		<div className="flex flex-col gap-1.5" data-compute-field={field.key}>
			<Label htmlFor={id} className="flex items-baseline justify-between gap-2 text-control font-medium text-settings-label">
				<span>{field.label}</span>
				{field.required ? null : <span className="text-caption font-normal text-settings-muted">{t("settings.compute.optional")}</span>}
			</Label>
			{control}
			{field.help ? <p id={hintId} className="text-caption leading-4 text-settings-muted">{field.help}</p> : null}
		</div>
	);
}

function splitFields(fields: readonly CloudCpComputeProviderField[], values: Record<string, string>) {
	const config: Record<string, string> = {};
	const secrets: Record<string, string> = {};
	for (const field of fields) {
		const value = field.kind === "secret" || field.kind === "text" ? values[field.key] ?? "" : (values[field.key] ?? "").trim();
		if (value === "") continue;
		if (field.kind === "secret") secrets[field.key] = value;
		else config[field.key] = value;
	}
	return { config, secrets };
}

function AddComputeConnectionDialog({ orgId, providers, onClose, onAdded }: {
	orgId: string;
	providers: CloudCpComputeProvider[];
	onClose: () => void;
	onAdded: (connection: CloudCpComputeConnection) => void;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const ids = useId();
	const nameRef = useRef<HTMLInputElement>(null);
	const [type, setType] = useState(providers[0]?.type ?? "");
	const [label, setLabel] = useState("");
	const [values, setValues] = useState<Record<string, string>>({});
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const provider = providers.find((candidate) => candidate.type === type);
	const fields = useMemo(() => provider?.fields ?? [], [provider]);
	const missing = fields.some((field) => field.required && (values[field.key] ?? "").trim() === "");
	const ready = Boolean(provider) && !missing && !pending;
	const submit = async () => {
		if (!provider || !ready) return;
		setPending(true);
		setError("");
		try {
			const { config, secrets } = splitFields(fields, values);
			const connection = await client.createComputeConnection(orgId, {
				provider: provider.type,
				label: label.trim() || provider.label,
				config,
				secrets,
			});
			onAdded(connection);
		} catch (failure) {
			reportComputeConnectionFailed(provider.type, "add", failure instanceof CloudCpError ? failure.code : undefined);
			setError(adminRefusal(failure)
				? t("settings.compute.adminOnly")
				: failure instanceof Error && failure.message ? failure.message : t("settings.compute.addFailed"));
			setPending(false);
		}
	};
	return (
		<ConfirmDialog
			open
			title={t("settings.compute.addTitle")}
			description={t("settings.compute.addDescription")}
			busyLabel={t("settings.compute.connecting")}
			confirmLabel={t("settings.compute.connect")}
			busy={pending}
			confirmDisabled={!ready}
			error={error || undefined}
			initialFocusRef={nameRef}
			onConfirm={() => void submit()}
			onOpenChange={(open) => { if (!open) onClose(); }}
		>
			<div className="flex flex-col gap-3" data-compute-add-dialog="">
				<div className="flex items-center justify-between gap-3">
					<span className="text-control font-medium text-settings-label">{t("settings.compute.provider")}</span>
					<SettingsOptionMenu<string>
						aria-label={t("settings.compute.provider")}
						value={type}
						disabled={pending}
						options={providers.map((candidate) => ({ value: candidate.type, label: candidate.label }))}
						onChange={(next) => {
							if (next === type) return;
							setType(next);
							setValues({});
							setError("");
						}}
						menuClassName="max-h-72"
					/>
				</div>
				<div className="flex flex-col gap-1.5">
					<Label htmlFor={`${ids}-name`} className="text-control font-medium text-settings-label">{t("settings.compute.name")}</Label>
					<Input
						ref={nameRef}
						id={`${ids}-name`}
						autoComplete="off"
						maxLength={80}
						disabled={pending}
						placeholder={provider?.label}
						value={label}
						onChange={(event) => setLabel(event.target.value)}
						onKeyDown={(event) => {
							if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
							event.preventDefault();
							void submit();
						}}
					/>
				</div>
				{fields.map((field) => (
					<ComputeField
						key={`${type}:${field.key}`}
						id={`${ids}-${field.key}`}
						field={field}
						value={values[field.key] ?? ""}
						placeholder={field.placeholder}
						disabled={pending}
						onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
						onEnter={() => void submit()}
					/>
				))}
			</div>
		</ConfirmDialog>
	);
}

/** Replaces a connection's keys; the stored ones are never shown, and the new one is checked at once. */
function RotateKeyDialog({ orgId, connection, provider, onClose, onSaved }: {
	orgId: string;
	connection: CloudCpComputeConnection;
	provider: CloudCpComputeProvider | undefined;
	onClose: () => void;
	onSaved: (connection: CloudCpComputeConnection) => void;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const ids = useId();
	// The dialog starts on the first key field.
	const firstRef = useRef<HTMLInputElement>(null);
	const fields = (provider?.fields ?? []).filter((field) => field.kind === "secret");
	const [values, setValues] = useState<Record<string, string>>({});
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const { secrets } = splitFields(fields, values);
	const ready = Object.keys(secrets).length > 0 && !pending;
	const submit = async () => {
		if (!ready) return;
		setPending(true);
		setError("");
		try {
			onSaved(await client.updateComputeConnection(orgId, connection.id, { secrets }));
		} catch (failure) {
			reportComputeConnectionFailed(connection.provider, "rotate", failure instanceof CloudCpError ? failure.code : undefined);
			setError(adminRefusal(failure)
				? t("settings.compute.adminOnly")
				: failure instanceof Error && failure.message ? failure.message : t("settings.compute.rotateFailed"));
			setPending(false);
		}
	};
	return (
		<ConfirmDialog
			open
			title={t("settings.compute.rotateTitle", { label: connection.label })}
			description={t("settings.compute.rotateDescription")}
			busyLabel={t("settings.compute.saving")}
			confirmLabel={t("settings.compute.rotateSave")}
			busy={pending}
			confirmDisabled={!ready}
			error={error || undefined}
			initialFocusRef={firstRef}
			onConfirm={() => void submit()}
			onOpenChange={(open) => { if (!open) onClose(); }}
		>
			<div className="flex flex-col gap-3" data-compute-rotate-dialog="">
				{fields.map((field, index) => (
					<ComputeField
						key={field.key}
						inputRef={index === 0 ? firstRef : undefined}
						id={`${ids}-${field.key}`}
						field={{ ...field, required: true }}
						value={values[field.key] ?? ""}
						placeholder={t("settings.compute.secretStored")}
						disabled={pending}
						onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
						onEnter={() => void submit()}
					/>
				))}
			</div>
		</ConfirmDialog>
	);
}

/**
 * Deletes a connection; refused while sessions still run on it. The control
 * plane also refuses while an ended session's sandbox in the account is not
 * deleted yet, which can last (a revoked key cannot delete it): then Delete
 * anyway removes the connection and leaves those sandboxes in the account,
 * as a CloudFormation stack deletion can retain resources it failed to delete.
 */
function DeleteConnectionDialog({ orgId, connection, onClose, onDeleted }: {
	orgId: string;
	connection: CloudCpComputeConnection;
	onClose: () => void;
	onDeleted: () => void;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	// Sessions found running on it after the list was read.
	const [running, setRunning] = useState(connection.sessionsActive);
	// No session runs on it, but ended sessions' sandboxes are still in the account.
	const [lingering, setLingering] = useState(false);
	// How many such sandboxes the control plane counted (COMPUTE_CONNECTION_CLEANING_UP), when it says.
	const [remaining, setRemaining] = useState<number>();
	const inUse = running > 0;
	const remove = async () => {
		if (inUse) return;
		setPending(true);
		setError("");
		try {
			await client.deleteComputeConnection(orgId, connection.id, lingering ? { force: true } : undefined);
			onDeleted();
		} catch (failure) {
			reportComputeConnectionFailed(connection.provider, "delete", failure instanceof CloudCpError ? failure.code : undefined);
			if (failure instanceof CloudCpError && failure.code === "COMPUTE_CONNECTION_CLEANING_UP") {
				// No session runs on it; ended sessions' sandboxes are still being removed.
				const count = failure.details?.sandboxesRemaining;
				setRemaining(typeof count === "number" && count > 0 ? count : undefined);
				setLingering(true);
			} else if (failure instanceof CloudCpError && (failure.code === "COMPUTE_CONNECTION_IN_USE" || failure.code === "connection_in_use") && !lingering) {
				// An older control plane answers IN_USE for both: read it again to tell
				// running sessions from sandboxes still being removed.
				const now = await client.listComputeConnections(orgId).then(
					({ connections }) => connections.find((candidate) => candidate.id === connection.id),
					() => undefined,
				);
				if (now && now.sessionsActive > 0) setRunning(now.sessionsActive);
				else if (now) setLingering(true);
				else setError(t("settings.compute.deleteInUseNow"));
			} else {
				setError(adminRefusal(failure)
					? t("settings.compute.adminOnly")
					: failure instanceof Error && failure.message ? failure.message : t("settings.compute.deleteFailed"));
			}
			setPending(false);
		}
	};
	return (
		<ConfirmDialog
			open
			title={t("settings.compute.deleteTitle", { label: connection.label })}
			description={inUse
				? t("settings.compute.deleteInUse", { count: running })
				: lingering
					? remaining !== undefined ? t("settings.compute.deleteCleaningUp", { count: remaining }) : t("settings.compute.deleteLingering")
					: t("settings.compute.deleteDescription")}
			busyLabel={t("settings.compute.deleting")}
			confirmLabel={lingering ? t("settings.compute.deleteAnyway") : t("settings.compute.delete")}
			destructive
			initialFocus="cancel"
			busy={pending}
			confirmDisabled={inUse}
			error={error || undefined}
			onConfirm={() => void remove()}
			onOpenChange={(open) => { if (!open) onClose(); }}
		/>
	);
}

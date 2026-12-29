import { ExternalLink, Loader2, Plus, RefreshCw } from "@/components/app-icons";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../../lib/bridge";
import { cn } from "../../lib/utils";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { CloudCpError, isCoderGatewayRefusal, type CloudCpOrgCoderConfig, type CloudCpPutOrgCoderConfigRequest } from "../../lib/cloud-cp";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { useCoderTemplates } from "../../hooks/useCoderTemplates";
import { orgCoderConfigQueryKey, useOrgCoderConfig } from "../../hooks/useOrgCoderConfig";
import { canManageBilling, CODER_REQUEST_HEADERS_FEATURE, cloudMeQueryKey, OWN_CODER_NEEDS_PLAN_FEATURE } from "../../lib/cloud-offering";
import { useCloudSession } from "../../lib/cloud-session";
import { openCloudUpgrade } from "../../lib/cloud-upgrade";
import {
	onboardingFieldErrorClass,
	onboardingFieldHintClass,
	onboardingFormLabelClass,
} from "../../lib/onboarding-ui";
import { CoderRequestHeaders, headerDraftsOf, headersChanged, headersComplete, headerValues, type HeaderDraft } from "./CoderRequestHeaders";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/**
 * Bring-your-own-Coder configuration: the connection the control plane uses to
 * drive the org's own Coder deployment. Connecting takes only the Coder **Base
 * URL** and an **API token** (and **Request headers** for a Coder behind a
 * gateway): the workspace owner is resolved from the token by
 * the control plane on save, and the template is chosen per project via the
 * creation picker. Once connected, the **Workspace setup** fields say how AO
 * works inside the template's workspaces (who the agent runs as, where it
 * works, and the scripts around each session). Only shown when the org may
 * connect one, or could on a paid plan (gated by the settings catalog), which
 * the page then says. Mirrors CloudCredentialsSection's shape: the
 * outer component reads only the daemon cloud gate (a query the settings page
 * already runs), so a local-only app renders nothing and never mounts the cloud
 * hooks.
 */
export function CoderSettingsSection({ titleHidden }: { titleHidden?: boolean }) {
	const { cloudEnabled } = useCloudGate();
	if (!cloudEnabled) return null;
	return <CoderSettingsSectionInner titleHidden={titleHidden} />;
}

function CoderSettingsSectionInner({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const { status } = useCloudSession();
	const { client } = useCloudCp();
	const { org } = useCloudOrg();
	const queryClient = useQueryClient();
	const config = useOrgCoderConfig();
	const { customCoder, features } = useCloudOffering();
	// An older control plane refuses request headers, so they are not offered there.
	const offersHeaders = features.includes(CODER_REQUEST_HEADERS_FEATURE);
	const needsPlan = features.includes(OWN_CODER_NEEDS_PLAN_FEATURE);
	const orgId = org?.id ?? "";

	const [baseUrl, setBaseUrl] = useState("");
	const [token, setToken] = useState("");
	const [headers, setHeaders] = useState<HeaderDraft[]>([]);
	const [devEnv, setDevEnv] = useState<DevEnvDraft>(EMPTY_DEV_ENV);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirmingRemove, setConfirmingRemove] = useState(false);
	const [removing, setRemoving] = useState(false);
	const [removeError, setRemoveError] = useState<string | null>(null);

	// Hydrate the editable non-secret fields from the loaded config. The token is
	// never returned by the control plane, so its field always starts empty, and so
	// are the values of the request headers.
	const loaded = config.data;
	useEffect(() => {
		if (!loaded) return;
		setBaseUrl(loaded.baseUrl ?? "");
		setHeaders(headerDraftsOf(loaded.headerNames));
		setDevEnv(devEnvDraftOf(loaded));
	}, [loaded]);

	// A connection must be saved before the control plane can reach the org's Coder
	// to list its templates, so only then do we enable the live template list.
	const tokenStored = Boolean(loaded?.tokenSet);
	const { templates, isLoading: templatesLoading, isError: templatesError, gatewayRefused, busy: coderBusy } = useCoderTemplates(orgId === "" ? undefined : orgId, tokenStored);
	// The coder-templates query is keyed by this prefix (see useCoderTemplates); a
	// prefix match re-runs it after the connection changes.
	const coderTemplatesQueryKey = ["cloud-coder-templates"] as const;

	// Saving the connection needs the signed-in org. This page is reachable while
	// signed out, so say why it is empty instead of rendering a blank pane.
	if (status !== "authenticated") {
		return (
			<SettingsSection title={t("settings.coder.title")} sectionId="coder" titleHidden={titleHidden} grouped>
				<p className="settings-row-bar text-sm text-settings-muted">{t("settings.coder.signIn")}</p>
			</SettingsSection>
		);
	}

	// Without a new token, Save needs a changed setup or header on the same server.
	// A control plane that reports protectSecretFiles knows every Workspace
	// setup field; an older one knows only the ones it had before.
	const currentControlPlane = loaded?.protectSecretFiles !== undefined;
	const devEnvFieldErrors = devEnvErrors(devEnv);
	const devEnvInvalid = Object.keys(devEnvFieldErrors).length > 0;
	const devEnvDirty = loaded != null && !sameDevEnv(devEnv, devEnvDraftOf(loaded));
	// Another server gets none of the stored header values, so there each needs one.
	const sameServer = loaded != null && trimmedUrl(baseUrl) === trimmedUrl(loaded.baseUrl);
	const storedHeaders = sameServer ? loaded.headerNames : undefined;
	const headersDirty = offersHeaders && headersChanged(headers, loaded?.headerNames);
	// The control plane lets only org owners and admins change the connection. A
	// role the renderer does not know yet leaves the decision to the server.
	const readOnly = org?.role !== undefined && !canManageBilling(org);
	// An org that may no longer connect a Coder can still read and remove its own.
	// One whose plan ended can also replace the token and headers of its server.
	const saveAllowed = loaded?.editable !== false;
	const canSave = !busy && !readOnly && saveAllowed && orgId !== "" && baseUrl.trim() !== "" && !devEnvInvalid
		&& (!offersHeaders || headersComplete(headers, storedHeaders))
		&& (token.trim() !== "" || (tokenStored && sameServer && (devEnvDirty || headersDirty)));
	const hasConnection = loaded != null && !readOnly && orgId !== "";
	const canRemove = hasConnection && !busy;
	const upgrade = readOnly ? null : (
		<Button type="button" variant="primary" size="sm" className="shrink-0" onClick={() => openCloudUpgrade("own_coder")}>
			{t("cloudFree.choosePlan")}
		</Button>
	);
	if (needsPlan && (!customCoder || loaded === null)) {
		return (
			<SettingsSection title={t("settings.coder.title")} sectionId="coder" titleHidden={titleHidden} grouped>
				<SettingsRow
					label={t("settings.coder.planTitle")}
					description={readOnly ? `${t("settings.coder.planBody")} ${t("settings.coder.planAskAdmin")}` : t("settings.coder.planBody")}
				>
					{upgrade}
				</SettingsRow>
			</SettingsSection>
		);
	}
	const save = async () => {
		if (!canSave) return;
		setBusy(true);
		setError(null);
		try {
			await client.putOrgCoderConfig(orgId, {
				...carriedCoderConfig(loaded),
				baseUrl: baseUrl.trim(),
				token: token.trim() === "" ? undefined : token.trim(),
				// Left out, the control plane keeps the stored ones on the same server.
				...(headersDirty ? { headers: headerValues(headers) } : {}),
				// A first connection has no Workspace setup yet (the form shows once
				// a connection is saved), so it sends none of those fields.
				...(loaded ? devEnvRequestFields(devEnv, currentControlPlane) : {}),
			});
			setToken("");
			setHeaders((current) => headerDraftsOf(Object.keys(headerValues(current))));
			// First the offering: templates load only once it lists Coder.
			await queryClient.invalidateQueries({ queryKey: cloudMeQueryKey });
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: orgCoderConfigQueryKey }),
				queryClient.invalidateQueries({ queryKey: coderTemplatesQueryKey }),
			]);
		} catch (caught) {
			if (isCoderGatewayRefusal(caught)) setError(t("settings.coder.gatewayRefused"));
			else setError(caught instanceof Error ? caught.message : t("settings.coder.errorSave"));
		} finally {
			setBusy(false);
		}
	};

	const refreshTemplates = async () => {
		await queryClient.invalidateQueries({ queryKey: cloudMeQueryKey });
		await queryClient.invalidateQueries({ queryKey: coderTemplatesQueryKey });
	};

	const remove = async () => {
		if (!canRemove) return;
		setRemoving(true);
		setRemoveError(null);
		try {
			await client.deleteOrgCoderConfig(orgId);
			setConfirmingRemove(false);
			setToken("");
			setBaseUrl("");
			setHeaders([]);
			setDevEnv(EMPTY_DEV_ENV);
			// The org's offering (whether this page shows) and its templates follow
			// the connection, so refresh them with the config.
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: orgCoderConfigQueryKey }),
				queryClient.invalidateQueries({ queryKey: coderTemplatesQueryKey }),
				queryClient.invalidateQueries({ queryKey: cloudMeQueryKey }),
			]);
		} catch (caught) {
			// The control plane keeps a connection that sessions still run on.
			if (caught instanceof CloudCpError && caught.code === "connection_in_use") {
				setRemoveError(t("settings.coder.removeInUse"));
			} else {
				setRemoveError(caught instanceof Error ? caught.message : t("settings.coder.errorRemove"));
			}
		} finally {
			setRemoving(false);
		}
	};

	return (
		<>
			<SettingsSection title={t("settings.coder.title")} sectionId="coder" titleHidden={titleHidden} grouped>
				<div className="settings-content-row flex w-full flex-col gap-4">
					<p className="text-pretty text-control leading-4 text-settings-muted">{t("settings.coder.description")}</p>
					{needsPlan && loaded ? (
						<div className="flex items-center justify-between gap-4">
							<p className={onboardingFieldHintClass}>{t("settings.coder.planEnded")}{readOnly ? ` ${t("settings.coder.planAskAdmin")}` : null}</p>
							{upgrade}
						</div>
					) : saveAllowed ? null : <p className={onboardingFieldHintClass}>{t("settings.coder.capabilityLost")}</p>}

					<div className="flex flex-col gap-1.5">
						<Label htmlFor="coder-base-url" className={onboardingFormLabelClass}>{t("settings.coder.urlLabel")}</Label>
						<p className={onboardingFieldHintClass}>{t("settings.coder.urlHint")}</p>
						<Input
							id="coder-base-url"
							type="text"
							autoComplete="off"
							spellCheck={false}
							className="font-mono text-control"
							placeholder={t("settings.coder.urlPlaceholder")}
							disabled={busy || !saveAllowed || needsPlan}
							value={baseUrl}
							onChange={(event) => setBaseUrl(event.target.value)}
						/>
					</div>

					<div className="flex flex-col gap-1.5">
						<Label htmlFor="coder-token" className={onboardingFormLabelClass}>{t("settings.coder.tokenLabel")}</Label>
						<p className={onboardingFieldHintClass}>{t("settings.coder.tokenHint")}</p>
						<Input
							id="coder-token"
							type="password"
							autoComplete="off"
							spellCheck={false}
							className="font-mono text-control"
							placeholder={tokenStored && sameServer ? t("settings.coder.tokenStored") : t("settings.coder.tokenPlaceholder")}
							disabled={busy || !saveAllowed}
							value={token}
							onChange={(event) => setToken(event.target.value)}
						/>
					</div>

					{offersHeaders ? (
						<CoderRequestHeaders headers={headers} stored={storedHeaders} disabled={busy || readOnly || !saveAllowed} onChange={setHeaders} />
					) : null}
				</div>
				{saveAllowed ? (
				<SettingsRow
					label={t("settings.coder.tokenHowToTitle", { defaultValue: "Need a token?" })}
					description={
						<>
							<ol className="list-decimal space-y-1 pl-4">
								<li>{t("settings.coder.tokenStep1", { defaultValue: "Use the button to open your Coder token page. If you are not signed in to Coder, you will be asked to log in first, then land on the token page." })}</li>
								<li>{t("settings.coder.tokenStep2", { defaultValue: "Give the token a name (for example \"Orchestrator\"), set a lifetime, and create it." })}</li>
								<li>{t("settings.coder.tokenStep3", { defaultValue: "Copy the token, paste it in the field above, then Save and fetch templates." })}</li>
							</ol>
							{baseUrl.trim() === "" ? (
								<p className="mt-1">{t("settings.coder.tokenCreateNeedsUrl", { defaultValue: "Enter your Coder URL above first." })}</p>
							) : null}
						</>
					}
				>
					<Button
						type="button"
						variant="quiet"
						size="sm"
						className="shrink-0"
						disabled={baseUrl.trim() === ""}
						onClick={() => void aoBridge.app.openExternal(`${baseUrl.trim().replace(/\/+$/, "")}/settings/tokens/new`)}
					>
						<ExternalLink className="size-icon-sm" aria-hidden="true" />
						{t("settings.coder.tokenCreate", { defaultValue: "Create a token in Coder" })}
					</Button>
				</SettingsRow>
				) : null}
			</SettingsSection>
			{tokenStored ? (
				<SettingsSection title={t("settings.coder.workspaceSetupTitle")} grouped>
					<div className="settings-content-row">
						<WorkspaceSetupFields
							draft={devEnv}
							errors={devEnvFieldErrors}
							disabled={busy || readOnly || !saveAllowed}
							readOnly={readOnly}
							currentControlPlane={currentControlPlane}
							onChange={(patch) => setDevEnv((current) => ({ ...current, ...patch }))}
						/>
					</div>
				</SettingsSection>
			) : null}
			{tokenStored && !needsPlan ? (
				// Read-only catalog of every template on the connected Coder — so the
				// whole Coder story lives inside AO. Same tidy name + one-line-spec
				// style as the session template picker; the template for a session is
				// chosen per project at creation time, not here.
				<SettingsSection title={t("settings.coder.templatesListLabel")} grouped>
					<div className="settings-row-bar">
						<p className="min-w-0 text-pretty text-control leading-4 text-settings-muted">{t("settings.coder.templatesListHint")}</p>
						<div className="flex shrink-0 items-center gap-1">
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="quiet"
										size="icon-sm"
										className="shrink-0"
										aria-label={t("settings.coder.templatesRefresh", { defaultValue: "Refresh templates" })}
										loading={templatesLoading}
										onClick={() => void refreshTemplates()}
									>
										<RefreshCw className="size-icon-sm" aria-hidden="true" />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{t("settings.coder.templatesRefresh", { defaultValue: "Refresh templates" })}</TooltipContent>
							</Tooltip>
							<Button
								type="button"
								variant="quiet"
								size="sm"
								className="shrink-0"
								disabled={baseUrl.trim() === ""}
								onClick={() => void aoBridge.app.openExternal(`${baseUrl.trim().replace(/\/+$/, "")}/templates/new`)}
							>
								<Plus className="size-icon-sm" aria-hidden="true" />
								{t("settings.coder.templateCreate", { defaultValue: "New template in Coder" })}
								<ExternalLink className="size-icon-xs" aria-hidden="true" />
							</Button>
						</div>
					</div>
					{templatesLoading ? (
						<div className="settings-row-bar justify-start gap-2 text-sm text-settings-muted">
							<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
							<span>{t("settings.coder.templatesLoading")}</span>
						</div>
					) : templatesError ? (
						<p className="settings-row-bar text-xs text-error" role="alert">{t(gatewayRefused ? "settings.coder.gatewayRefused" : coderBusy ? "settings.coder.templatesBusy" : "settings.coder.templatesError")}</p>
					) : templates.length === 0 ? (
						<p className="settings-row-bar text-sm text-settings-muted">{t("settings.coder.templatesEmpty")}</p>
					) : (
						templates.map((tpl) => (
							<SettingsRow
								key={tpl.id}
								label={tpl.displayName || tpl.name}
								description={tpl.description || undefined}
							>
								<Tooltip>
									<TooltipTrigger asChild>
										<Button
											type="button"
											variant="quiet"
											size="icon-sm"
											className="shrink-0"
											aria-label={t("settings.coder.templateDocs", { defaultValue: "Open template docs in Coder" })}
											disabled={baseUrl.trim() === ""}
											onClick={() => void aoBridge.app.openExternal(`${baseUrl.trim().replace(/\/+$/, "")}/templates/${encodeURIComponent(tpl.name)}/docs`)}
										>
											<ExternalLink className="size-icon-sm" aria-hidden="true" />
										</Button>
									</TooltipTrigger>
									<TooltipContent>{t("settings.coder.templateDocs", { defaultValue: "Open template docs in Coder" })}</TooltipContent>
								</Tooltip>
							</SettingsRow>
						))
					)}
				</SettingsSection>
			) : null}
			<div className="flex flex-col items-end gap-2 px-(--settings-row-inset)">
				{error ? <p className={cn(onboardingFieldErrorClass, "self-stretch")} role="alert">{error}</p> : null}
				<div className="flex items-center gap-2">
					{hasConnection ? (
						<Button type="button" variant="quiet" size="sm" disabled={!canRemove} onClick={() => { setRemoveError(null); setConfirmingRemove(true); }}>
							{t("settings.coder.removeConnection")}
						</Button>
					) : null}
					{saveAllowed ? (
						<Button
							loading={busy} loadingLabel={t("settings.coder.saving")}
							type="button"
							variant="quiet"
							size="sm"
							disabled={!canSave}
							onClick={() => void save()}
						>
							{t("settings.coder.save")}
						</Button>
					) : null}
				</div>
			</div>
			<ConfirmDialog
				open={confirmingRemove}
				title={t("settings.coder.removeTitle")}
				description={t("settings.coder.removeDescription")}
				busyLabel={t("settings.coder.removing")}
				confirmLabel={t("settings.coder.remove")}
				destructive
				busy={removing}
				error={removeError}
				onConfirm={() => void remove()}
				onOpenChange={setConfirmingRemove}
			/>
		</>
	);
}

const trimmedUrl = (url: string) => url.trim().replace(/\/+$/, "");

/** A path, not copy: the same in every language. */
const WORKING_DIRECTORY_EXAMPLE = "~/work/{repo}";

/**
 * How AO works inside the connected Coder's workspaces: who the worker and
 * agent run as, where the session works, and the ready check that waits for
 * the template's own setup. The values are org-wide and apply to sessions
 * started after a save. Per-session setup and cleanup commands are project
 * settings (Project settings > Scripts), as for a local project.
 */
function WorkspaceSetupFields({ draft, errors, disabled, readOnly, currentControlPlane, onChange }: {
	draft: DevEnvDraft;
	errors: Partial<Record<keyof DevEnvDraft, DevEnvErrorKey>>;
	disabled: boolean;
	readOnly: boolean;
	/** False on an older control plane, which rejects the newer fields. */
	currentControlPlane: boolean;
	onChange: (patch: Partial<DevEnvDraft>) => void;
}) {
	const { t } = useTranslation();
	const fieldError = (field: keyof DevEnvDraft) => {
		const key = errors[field];
		return key ? <p id={`coder-${field}-error`} className={onboardingFieldErrorClass} role="alert">{t(`settings.coder.${key}`)}</p> : null;
	};
	const describedBy = (field: keyof DevEnvDraft, hintId: string) => (errors[field] ? `${hintId} coder-${field}-error` : hintId);
	const secondsField = (field: "readyProbeTimeout", label: string, hint: string) => (
		<div className="flex flex-col gap-1.5">
			<Label htmlFor={`coder-${field}`} className={onboardingFormLabelClass}>{label}</Label>
			<p id={`coder-${field}-hint`} className={onboardingFieldHintClass}>{hint}</p>
			<Input
				id={`coder-${field}`}
				type="text"
				inputMode="numeric"
				autoComplete="off"
				className="w-32 font-mono text-control"
				disabled={disabled}
				aria-invalid={errors[field] ? true : undefined}
				aria-describedby={describedBy(field, `coder-${field}-hint`)}
				value={draft[field]}
				onChange={(event) => onChange({ [field]: event.target.value })}
			/>
			{fieldError(field)}
		</div>
	);
	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-col gap-1">
				<p className={onboardingFieldHintClass}>{t("settings.coder.workspaceSetupHint")}</p>
				{readOnly ? <p className={onboardingFieldHintClass}>{t("settings.coder.workspaceSetupReadOnly")}</p> : null}
			</div>

			<div className="flex items-start justify-between gap-4">
				<div className="flex min-w-0 flex-col gap-1">
					<Label htmlFor="coder-worker-user" className={onboardingFormLabelClass}>{t("settings.coder.workerUserLabel")}</Label>
					<p id="coder-worker-user-hint" className={onboardingFieldHintClass}>{t("settings.coder.workerUserHint")}</p>
				</div>
				<Switch
					id="coder-worker-user"
					className="mt-1"
					aria-describedby="coder-worker-user-hint"
					disabled={disabled}
					checked={draft.workspaceUser}
					onCheckedChange={(checked) => onChange({ workspaceUser: checked })}
				/>
			</div>

			<div className="flex items-start justify-between gap-4">
				<div className="flex min-w-0 flex-col gap-1">
					<Label htmlFor="coder-reuse-checkout" className={onboardingFormLabelClass}>{t("settings.coder.reuseCheckoutLabel")}</Label>
					<p id="coder-reuse-checkout-hint" className={onboardingFieldHintClass}>{t("settings.coder.reuseCheckoutHint")}</p>
				</div>
				<Switch
					id="coder-reuse-checkout"
					className="mt-1"
					aria-describedby="coder-reuse-checkout-hint"
					disabled={disabled || !draft.workspaceUser}
					checked={draft.workspaceUser && draft.reuseCheckout}
					onCheckedChange={(checked) => onChange({ reuseCheckout: checked })}
				/>
			</div>

			{currentControlPlane ? <div className="flex items-start justify-between gap-4">
				<div className="flex min-w-0 flex-col gap-1">
					<Label htmlFor="coder-protect-secret-files" className={onboardingFormLabelClass}>{t("settings.coder.protectSecretFilesLabel")}</Label>
					<p id="coder-protect-secret-files-hint" className={onboardingFieldHintClass}>{t("settings.coder.protectSecretFilesHint")}</p>
				</div>
				<Switch
					id="coder-protect-secret-files"
					className="mt-1"
					aria-describedby="coder-protect-secret-files-hint"
					disabled={disabled}
					checked={draft.protectSecretFiles}
					onCheckedChange={(checked) => onChange({ protectSecretFiles: checked })}
				/>
			</div> : null}

			{currentControlPlane ? <div className="flex flex-col gap-1.5">
				<Label htmlFor="coder-workingDirectory" className={onboardingFormLabelClass}>{t("settings.coder.workingDirectoryLabel")}</Label>
				<p id="coder-workingDirectory-hint" className={onboardingFieldHintClass}>{t("settings.coder.workingDirectoryHint")}</p>
				<Input
					id="coder-workingDirectory"
					type="text"
					autoComplete="off"
					spellCheck={false}
					className="font-mono text-control"
					placeholder={WORKING_DIRECTORY_EXAMPLE}
					disabled={disabled}
					aria-invalid={errors.workingDirectory ? true : undefined}
					aria-describedby={describedBy("workingDirectory", "coder-workingDirectory-hint")}
					value={draft.workingDirectory}
					onChange={(event) => onChange({ workingDirectory: event.target.value })}
				/>
				{fieldError("workingDirectory")}
			</div> : null}

			<div className="flex flex-col gap-1.5">
				<Label htmlFor="coder-readyProbe" className={onboardingFormLabelClass}>{t("settings.coder.readyProbeLabel")}</Label>
				<p id="coder-readyProbe-hint" className={onboardingFieldHintClass}>{t("settings.coder.readyProbeHint")}</p>
				<Input
					id="coder-readyProbe"
					type="text"
					autoComplete="off"
					spellCheck={false}
					className="font-mono text-control"
					placeholder="grep -q '^Ready' ~/.bootstrap-status"
					disabled={disabled}
					aria-invalid={errors.readyProbe ? true : undefined}
					aria-describedby={describedBy("readyProbe", "coder-readyProbe-hint")}
					value={draft.readyProbe}
					onChange={(event) => onChange({ readyProbe: event.target.value })}
				/>
				{fieldError("readyProbe")}
			</div>
			{draft.readyProbe.trim() !== "" ? secondsField("readyProbeTimeout", t("settings.coder.readyProbeTimeoutLabel"), t("settings.coder.readyProbeTimeoutHint")) : null}

			<p className={onboardingFieldHintClass}>{t("settings.coder.projectScriptsHint")}</p>
		</div>
	);
}

const READY_PROBE_MAX_LENGTH = 1000;
/** Seconds ranges the control plane accepts; a blank field uses its default. */
const READY_PROBE_TIMEOUT_RANGE = { min: 30, max: 3600 } as const;

/** The dev-environment fields as the form edits them. */
interface DevEnvDraft {
	workspaceUser: boolean;
	reuseCheckout: boolean;
	protectSecretFiles: boolean;
	workingDirectory: string;
	readyProbe: string;
	/** Seconds as typed; "" uses the default. */
	readyProbeTimeout: string;
}

const EMPTY_DEV_ENV: DevEnvDraft = {
	workspaceUser: false,
	reuseCheckout: true,
	protectSecretFiles: true,
	workingDirectory: "",
	readyProbe: "",
	readyProbeTimeout: "",
};

function devEnvDraftOf(config: CloudCpOrgCoderConfig): DevEnvDraft {
	return {
		workspaceUser: config.workerUser === "workspace",
		// Reusing the template's checkout defaults on for the workspace user.
		reuseCheckout: config.reuseExistingCheckout ?? true,
		// Keeping the agent out of .env files is on unless turned off.
		protectSecretFiles: config.protectSecretFiles ?? true,
		workingDirectory: config.workingDirectory ?? "",
		readyProbe: config.readyProbe ?? "",
		readyProbeTimeout: secondsDraft(config.readyProbeTimeoutSeconds),
	};
}

function secondsDraft(seconds: number | undefined): string {
	return seconds ? String(seconds) : "";
}

function sameDevEnv(a: DevEnvDraft, b: DevEnvDraft): boolean {
	return a.workspaceUser === b.workspaceUser
		&& (!a.workspaceUser || a.reuseCheckout === b.reuseCheckout)
		&& a.protectSecretFiles === b.protectSecretFiles
		&& a.workingDirectory.trim() === b.workingDirectory.trim()
		&& a.readyProbe.trim() === b.readyProbe.trim()
		&& (a.readyProbe.trim() === "" || a.readyProbeTimeout.trim() === b.readyProbeTimeout.trim());
}

/** Blank uses the default; otherwise a whole number of seconds in range. */
function isValidSeconds(value: string, range: { min: number; max: number }): boolean {
	const trimmed = value.trim();
	if (trimmed === "") return true;
	if (!/^\d+$/.test(trimmed)) return false;
	const seconds = Number(trimmed);
	return seconds >= range.min && seconds <= range.max;
}

const WORKING_DIRECTORY_MAX_LENGTH = 512;
const WORKING_DIRECTORY_REPO_PLACEHOLDER = "{repo}";

/**
 * The working directory the control plane accepts: absolute or under the
 * workspace user's home (`~/` or `$HOME/`), naming a directory below that
 * root, at most 512 characters, with no control characters, no `.` or `..`
 * segment, and no placeholder other than `{repo}`.
 */
function isValidWorkingDirectory(value: string): boolean {
	const trimmed = value.trim();
	if (trimmed === "") return true;
	if ([...trimmed].length > WORKING_DIRECTORY_MAX_LENGTH) return false;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
	const root = ["~/", "$HOME/", "/"].find((prefix) => trimmed.startsWith(prefix));
	if (root === undefined) return false;
	const rest = trimmed.slice(root.length);
	if (rest.replace(/^\/+|\/+$/g, "") === "") return false;
	if (rest.split("/").some((segment) => segment === "." || segment === "..")) return false;
	return !/[{}$`\\]/.test(rest.split(WORKING_DIRECTORY_REPO_PLACEHOLDER).join(""));
}

type DevEnvErrorKey =
	| "workingDirectoryNeedsWorkspaceUser"
	| "workingDirectoryInvalid"
	| "readyProbeTooLong"
	| "readyProbeTimeoutInvalid";

/** Field-level problems, mirroring the control plane's validation. */
function devEnvErrors(draft: DevEnvDraft): Partial<Record<keyof DevEnvDraft, DevEnvErrorKey>> {
	const errors: Partial<Record<keyof DevEnvDraft, DevEnvErrorKey>> = {};
	const workingDirectory = draft.workingDirectory.trim();
	if (workingDirectory !== "" && !draft.workspaceUser) errors.workingDirectory = "workingDirectoryNeedsWorkspaceUser";
	else if (!isValidWorkingDirectory(workingDirectory)) errors.workingDirectory = "workingDirectoryInvalid";
	const probe = draft.readyProbe.trim();
	if (probe.length > READY_PROBE_MAX_LENGTH) errors.readyProbe = "readyProbeTooLong";
	if (probe !== "" && !isValidSeconds(draft.readyProbeTimeout, READY_PROBE_TIMEOUT_RANGE)) errors.readyProbeTimeout = "readyProbeTimeoutInvalid";
	return errors;
}

/**
 * The dev-environment fields for the PUT body. The control plane keeps the
 * stored value of any field the request leaves out, so every field it knows is
 * sent, defaults included: that is how clearing the ready check or the
 * working directory, or turning the workspace user off, takes effect. An older
 * control plane (it does not report protectSecretFiles) rejects the newer
 * fields, so it gets only the ones it already had; the form hides the others.
 */
function devEnvRequestFields(draft: DevEnvDraft, currentControlPlane: boolean): Partial<CloudCpPutOrgCoderConfigRequest> {
	const probe = draft.readyProbe.trim();
	const timeout = draft.readyProbeTimeout.trim();
	const fields: Partial<CloudCpPutOrgCoderConfigRequest> = {
		workerUser: draft.workspaceUser ? "workspace" : "ao-worker",
		reuseExistingCheckout: draft.workspaceUser && draft.reuseCheckout,
		readyProbe: probe,
		readyProbeTimeoutSeconds: probe !== "" && timeout !== "" ? Number(timeout) : 0,
	};
	if (currentControlPlane) {
		fields.workingDirectory = draft.workspaceUser ? draft.workingDirectory.trim() : "";
		fields.protectSecretFiles = draft.protectSecretFiles;
	}
	return fields;
}

/**
 * Stored settings this form does not edit, carried through a save so it does
 * not drop them. The owner is left out on purpose: the control plane derives it
 * from the token, which may have changed.
 */
function carriedCoderConfig(config: CloudCpOrgCoderConfig | null | undefined): Partial<CloudCpPutOrgCoderConfigRequest> {
	if (!config) return {};
	const fields: Partial<CloudCpPutOrgCoderConfigRequest> = {};
	const templateId = config.templateId || config.defaultTemplateId;
	if (templateId) fields.templateId = templateId;
	if (config.agentName) fields.agentName = config.agentName;
	if (config.endpointServiceName) fields.endpointServiceName = config.endpointServiceName;
	if (config.region) fields.region = config.region;
	if (config.parameters && Object.keys(config.parameters).length > 0) fields.parameters = config.parameters;
	if (config.durableRoot) fields.durableRoot = config.durableRoot;
	if (config.requireMountedDurableRoot) fields.requireMountedDurableRoot = true;
	if (config.startupTimeoutSeconds) fields.startupTimeoutSeconds = config.startupTimeoutSeconds;
	return fields;
}

import { BookOpen, Check, ChevronDown, Copy, ExternalLink, LogOut } from "@/components/app-icons";
import { useEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { agentAccountProviderFor } from "../../../hooks/useAgentAccounts";
import { advisoryInUse, isWaitingForIdleJob, versionLabel, type HarnessInUse, type InstallJob } from "../../../hooks/useHarnessUpdates";
import { IdleUpdateStatus } from "./HarnessSessionsDialog";
import type { TerminalSessionState } from "../../../hooks/useTerminalSession";
import { stripAnsi } from "../../../lib/ansi";
import { aoBridge } from "../../../lib/bridge";
import { labelForHost } from "../../../lib/host-clients";
import { MiddleTruncatedText } from "../../MiddleTruncatedText";
import { Button } from "../../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../ui/dropdown-menu";
import { AgentAccountsPanel } from "../AgentAccountsSection";
import { KeyWarning } from "../providerKeyUi";
import { SettingsOptionMenu } from "../SettingsOptionMenu";
import { asksForInstallCheck, installStage, isFailedUpdate, isRetryableFailure, showsInstallProgress, type HarnessDetails } from "./describe-harness";
import { GrokPlanLimits } from "./GrokPlanLimits";
import { HarnessAuthTerminalPanel } from "./HarnessAuthTerminalPanel";
import { HarnessInstallProgress, useInstallJustFinished } from "./HarnessInstallProgress";
import { HarnessDetailGroup, HarnessDetailRow, HarnessStatusDot, HarnessTimestamp } from "./harness-ui";
import { PerplexityUsage } from "./PerplexityUsage";

/** Install, update and login each own one row. While a job or login runs,
	* the row that started it shows progress instead. */
export function HarnessAccountTab({ details, upgrade, operation = details, hostId, authWorkflowActive, signedIn, keyWarning, loginPanel, savedKeys, copied, updateError, diagnosticsExpanded, onToggleDiagnostics, onCopyDiagnostics, onInstall, onSelectMethod, onCopyCommand, onUpdate, onLogin, onConnect, onLogout, onVerify, onCloseAuth, onRetryAuth, onClearOverrideAndRecheck, onRecheckAuth, onTerminalState, onViewSessions, checkingAuth, onRefreshUsage }: {
	details: HarnessDetails;
	upgrade?: HarnessDetails;
	operation?: HarnessDetails;
	hostId?: string;
	/** A login or logout terminal is open for any harness. */
	authWorkflowActive: boolean;
	/** A verified sign-in just closed the login panel. */
	signedIn?: boolean;
	/** A removed override key that apps outside AO can still see. */
	keyWarning?: string;
	loginPanel?: ReactNode;
	/** Keys AO saved for this harness while it is not installed, so they can still be removed. */
	savedKeys?: ReactNode;
	copied: boolean;
	/** The update failure a notice shortcut opened this page for, when no job here describes it. */
	updateError?: string;
	diagnosticsExpanded: boolean;
	onToggleDiagnostics: () => void;
	onCopyDiagnostics: (job: InstallJob | undefined) => void;
	onInstall: (methodId: string) => void;
	onSelectMethod: (methodId: string) => void;
	onCopyCommand: (command: string) => void;
	onUpdate: () => void;
	onLogin: () => void;
	onConnect: () => void;
	onLogout: () => void;
	onVerify: () => void;
	onCloseAuth: () => void;
	onRetryAuth: () => void;
	onClearOverrideAndRecheck?: () => Promise<void>;
	onRecheckAuth?: () => Promise<void>;
	onTerminalState: (state: TerminalSessionState) => void;
	/** Lists sessions an update waits for. */
	onViewSessions?: (inUse: HarnessInUse) => void;
	/** A sign-in check, which also reads the account usage, is running. */
	checkingAuth?: boolean;
	onRefreshUsage?: () => void;
}) {
	const { t } = useTranslation();
	const { plan, isInstalled, authPlan, rowAuthWorkflow, authBusy } = details;
	const { job, failed } = operation;
	const canVerify = operation.jobFailed || (operation === upgrade && failed && job?.status === "succeeded");
	const { installMethod, availableMethods, failed: installFailed } = upgrade ?? details;
	const availableVersion = upgrade ? "v2" : details.updateAvailable ? versionLabel(details.advisory!.latestVersion!) : undefined;
	// Plain-text projection of the captured output; Copy diagnostics keeps the raw capture.
	const diagnosticOutput = job?.output ? stripAnsi(job.output).trim() : "";
	// The login panel held focus and its status line. Once it closes on a
	// verified sign-in, say so here and hand focus to the account's login
	// action, unless the user has already moved focus somewhere else.
	const rootRef = useRef<HTMLDivElement>(null);
	const showSignedIn = Boolean(signedIn && !loginPanel);
	useEffect(() => {
		if (!showSignedIn || (document.activeElement && document.activeElement !== document.body)) return;
		rootRef.current?.querySelector<HTMLElement>("[data-terminal-focus-handoff]:not(:disabled)")?.focus();
	}, [showSignedIn]);
	// Sessions that must end first turn Update into a way to find them.
	const blockedBy = advisoryInUse(details.advisory);
	const updateBlocked = Boolean(blockedBy);
	// Subscription accounts are for local Claude Code, Codex and agy.
	const accountProvider = isInstalled ? agentAccountProviderFor(details.agentId) : null;
	// The running job's steps stay in the Installation card until it finishes on
	// Done. Done needs readiness to confirm the harness is installed, not just the job.
	const justFinished = useInstallJustFinished(job) && operation.isInstalled && !failed;
	const stage = justFinished ? "done" : installStage(job);
	// Progress reads as a solid state, not a greyed-out action.
	const progress = (label: string) => <span role="status"><Button type="button" size="default" variant="secondary" className="min-w-20 disabled:opacity-100" loading>{label}</Button></span>;
	const progressAction = progress(operation.progressLabel);
	const showUpdate = details.showUpdate && !details.needsLogin;
	const localUpdate = showUpdate && details.canUpdate;
	const manualUpdate = showUpdate && !localUpdate && plan?.documentationUrl ? () => void aoBridge.app.openExternal(plan.documentationUrl) : undefined;
	const updateButton = <Button type="button" data-harness-primary-action="" size="default" variant={updateBlocked ? "secondary" : undefined} className="min-w-20" onClick={onUpdate}>
		{blockedBy ? t("settings.harness.viewSessions", { count: blockedBy.count })
			: t(failed && (details.currentOperation === "update" || (!details.currentOperation && isFailedUpdate(job))) ? "settings.harness.retryUpdate" : "settings.harness.update")}
	</Button>;

	const authBusyAction = <Button type="button" size="default" className="min-w-20" disabled
		loading={!rowAuthWorkflow || ["running", "verifying", "closing"].includes(rowAuthWorkflow.phase)}>
		{rowAuthWorkflow?.phase === "verifying" ? t(rowAuthWorkflow.action === "logout" ? "settings.harness.checkingLogout" : "settings.harness.checkingLogin") : rowAuthWorkflow?.action === "logout" ? t("settings.harness.logout") : rowAuthWorkflow?.action === "connect" ? t("settings.harness.perplexityConnect") : details.isSetupAction ? t("settings.harness.setup") : t("settings.harness.login")}
	</Button>;
	const patchLabel = localUpdate ? t("settings.updates.updateTo", { version: versionLabel(details.advisory!.latestVersion!) })
		: manualUpdate ? t("settings.harness.manualUpdate") : undefined;
	const installationAction = operation.busy ? progressAction
		: authBusy ? null
		: !isInstalled || upgrade ? (
			!details.installationPending && installMethod ? <span className="flex items-center gap-2">
				{/* One click installs the recommended method; after a failure the
				    user can retry through another available method. */}
				{installFailed && availableMethods.length > 1 ? <SettingsOptionMenu
					aria-label={t("settings.harness.installMethod")}
					value={installMethod.id}
					options={availableMethods.map((method) => ({ value: method.id, label: method.label }))}
					onChange={onSelectMethod}
					triggerClassName="h-8 w-fit"
				/> : null}
				<Button type="button" data-harness-primary-action="" size="default" className="min-w-20" onClick={() => onInstall(installMethod.id)}>
					{installFailed ? t("settings.harness.retryInstall") : t(upgrade ? "settings.harness.upgrade" : "settings.harness.install")}
				</Button>
				{upgrade && patchLabel ? <DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button type="button" size="icon" variant="secondary" aria-label={patchLabel}><ChevronDown aria-hidden="true" /></Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						<DropdownMenuItem onSelect={manualUpdate ?? onUpdate}>{patchLabel}</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu> : null}
			</span> : !details.installationPending && plan?.command ? <Button type="button" size="default" variant="secondary" className="min-w-20" onClick={() => onCopyCommand(plan.command!)}>
				{copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}{t(copied ? "settings.harness.copied" : "settings.harness.copyCommand")}
			</Button> : !details.installationPending && plan?.documentationUrl ? <Button type="button" data-harness-primary-action="" size="default" variant="secondary" className="min-w-20" onClick={() => void aoBridge.app.openExternal(plan.documentationUrl)}>
				<ExternalLink aria-hidden="true" />{t("settings.harness.installGuide")}
			</Button> : null
		) : localUpdate ? updateButton
		: manualUpdate ? <Button type="button" data-harness-primary-action="" size="default" variant="secondary" className="min-w-20" onClick={manualUpdate}>{t("settings.harness.manualUpdate")}</Button>
		: null;
	const canRetry = operation.isInstalled ? localUpdate && !updateBlocked : !operation.installationPending && Boolean(installMethod);
	const updateFailed = isFailedUpdate(job) || (operation.currentOperation === "update" && job?.status === "failed" && !asksForInstallCheck(job));
	const updateStillNeeded = operation.isInstalled && operation.updateAvailable && updateFailed;
	const canCheckInstall = canVerify && !authBusy && !updateStillNeeded && !(canRetry && isRetryableFailure(job));
	const hasDetails = operation.hasDiagnostics || Boolean(updateError);
	const canStartUnknownLogin = Boolean(authPlan?.available && authPlan.action !== "instructions" && details.authStatus === "unknown");
	const accountAction = authBusy ? authBusyAction
		: operation.busy ? null
		: details.needsLogin || details.showSetup ? <Button type="button" data-harness-primary-action="" data-terminal-focus-handoff="true" size="default" variant={details.cannotStart ? "secondary" : undefined} className="min-w-20" disabled={!authPlan?.available || authWorkflowActive} onClick={onLogin}>
			{t(details.isDocumentationAction ? "settings.harness.viewDocumentation" : details.isSetupAction ? "settings.harness.setup" : details.authState?.error ? "settings.harness.retryLogin" : "settings.harness.login")}
		</Button>
		: details.canConnect ? <Button type="button" data-harness-primary-action="" data-terminal-focus-handoff="true" size="default" className="min-w-20" disabled={authWorkflowActive} onClick={onConnect}>{t("settings.harness.perplexityConnect")}</Button>
		: details.canRelogin || canStartUnknownLogin ? <Button type="button" data-terminal-focus-handoff="true" size="default" variant="secondary" className="min-w-20" disabled={authWorkflowActive} onClick={onLogin}>
			{t(details.isDocumentationAction ? "settings.harness.viewDocumentation" : details.isSetupAction ? details.canRelogin ? "settings.harness.openSetup" : "settings.harness.setup" : details.canRelogin ? "settings.harness.loginAgain" : "settings.harness.login")}
		</Button> : null;
	const authTerminal = rowAuthWorkflow ? <HarnessAuthTerminalPanel
		workflow={rowAuthWorkflow}
		hostId={hostId}
		onClose={onCloseAuth}
		onRetry={onRetryAuth}
		onClearOverrideAndRecheck={onClearOverrideAndRecheck}
		onRecheckAuth={onRecheckAuth}
		onTerminalState={onTerminalState}
	/> : null;
	return <div ref={rootRef} className="flex flex-col gap-6">
		{/* Always mounted, so the change is announced. A bare live region, not
		    role="status": the tab's own progress statuses stay the only ones. */}
		<p aria-live="polite" data-signed-in-announcer="" className="sr-only">{showSignedIn ? t("settings.harness.loginUi.connected") : ""}</p>
		{details.cannotStart ? <HarnessDetailGroup title={t("settings.harness.health.status")}>
			<HarnessDetailRow label={details.cannotStart.label} description={details.cannotStart.description} />
		</HarnessDetailGroup> : null}
		<HarnessDetailGroup title={t("settings.harness.installation")}>
			<HarnessDetailRow
				label={details.isBuiltIn ? t("settings.harness.builtIn") : isInstalled ? t(details.versionUnverified ? "settings.harness.lastObservedVersion" : "settings.harness.installedVersion")
					: details.installationPending ? t("settings.harness.installationUnknown") : t("settings.harness.notInstalled")}
				description={isInstalled ? (details.maintenanceMethod?.label ? t("settings.harness.installedWith", { method: details.maintenanceMethod.label }) : undefined) : details.installNote}
			>
				{isInstalled && !details.isBuiltIn ? <span className="break-all font-mono text-xs text-settings-label">{details.currentVersion ? <MiddleTruncatedText className="whitespace-nowrap" text={details.versionText} /> : details.versionText}{details.versionUnverified && details.currentVersion ? ` · ${t("settings.harness.unverified")}` : ""}</span> : null}
				{isInstalled && availableVersion ? <MiddleTruncatedText className="whitespace-nowrap text-xs font-medium text-settings-accent" text={availableVersion} format={(version) => t("settings.harness.versionAvailable", { version })} /> : null}
				{isInstalled && !details.updateUnknown && !availableVersion && !details.busy ? <span className="text-xs text-settings-muted">{t(details.advisory?.status === "ahead_of_latest" ? "settings.harness.aheadOfLatest" : "settings.harness.latest")}</span> : null}
				{installationAction}
			</HarnessDetailRow>
			{job && (justFinished || showsInstallProgress(job)) ? <HarnessInstallProgress job={job} stage={stage} label={justFinished ? t("settings.harness.progress.done") : operation.progressLabel} /> : null}
			{isInstalled && details.updatedAt ? <HarnessDetailRow label={t("settings.harness.lastUpdated")}>
				<span className="text-xs text-settings-label"><HarnessTimestamp value={details.updatedAt} /></span>
			</HarnessDetailRow> : null}
		</HarnessDetailGroup>
		{job && isWaitingForIdleJob(job) ? <div className="-mt-3"><IdleUpdateStatus agentId={details.agentId} job={job} hostId={hostId} onViewSessions={(waiting) => onViewSessions?.(waiting)} /></div> : null}
		{isInstalled && details.showUpdate && !details.canUpdate ? <p className="-mt-3 text-xs text-settings-muted">{details.updateReason}</p> : null}
		{isInstalled && details.updateUnknown && !details.advisoryQuery?.isPending && !details.manualOnly ? <p className="-mt-3 text-xs text-settings-muted">{t("settings.harness.updateCheckUnavailable")}</p> : null}
		{/* A harness with no installable method explains how it is maintained instead. */}
		{isInstalled && details.manualOnly && plan?.reason && !(details.showUpdate && !details.canUpdate) ? <p className="-mt-3 text-xs text-settings-muted">{plan.reason}</p> : null}

		{operation.installError || details.installWarning || hasDetails ? <div data-harness-install-result="" className="-mt-3 space-y-2">
			{operation.installError ? <p role="alert" className="text-xs text-error">{operation.installError}</p> : null}
			{details.installWarning ? <p role="status" className="text-xs text-settings-label">{details.installWarning}</p> : null}
			{canCheckInstall || hasDetails ? <div className="flex flex-wrap items-center gap-2">
				{canCheckInstall ? <Button type="button" size="sm" variant="secondary" disabled={operation.busy} onClick={onVerify}>{t("settings.harness.verifyAgain")}</Button> : null}
				{hasDetails ? <Button type="button" aria-expanded={diagnosticsExpanded} size="sm" variant="ghost" onClick={onToggleDiagnostics}>
					{t(diagnosticsExpanded ? "settings.harness.hideDiagnostics" : "settings.harness.showDiagnostics")}
				</Button> : null}
			</div> : null}
			{hasDetails && diagnosticsExpanded ? <div data-harness-diagnostics="" className="rounded-md border border-(--color-border-settings-input) bg-(--color-bg-settings-input) p-3 text-xs text-settings-muted">
				{/* The notice's failure is a later attempt than any job here, so it replaces that job's output. */}
				{updateError ? <p className="whitespace-pre-wrap break-words text-error">{updateError}</p> : <>
					{job?.method ? <p><span className="font-medium text-settings-label">{t("settings.harness.method")}:</span> {job.method}</p> : null}
					{job?.expectedDestination ? <p className="break-all"><span className="font-medium text-settings-label">{t("settings.harness.expectedDestination")}:</span> {job.expectedDestination}</p> : null}
					{job?.error ? <p className="mt-2 whitespace-pre-wrap text-error">{job.error}</p> : null}
					{diagnosticOutput ? <pre className="settings-thin-scrollbar mt-2 max-h-40 overflow-auto overscroll-contain whitespace-pre-wrap break-words font-mono">{diagnosticOutput}</pre> : null}
				</>}
				<Button type="button" data-harness-copy-diagnostics="" className="mt-2" size="sm" variant="secondary" onClick={() => onCopyDiagnostics(job)}>
					{copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}{t(copied ? "settings.harness.copied" : "settings.harness.copyDiagnostics")}
				</Button>
			</div> : null}
		</div> : null}

		{/* With accounts listed, the CLI's own login is a row there, not a card of its own. */}
		{(isInstalled || rowAuthWorkflow) && !accountProvider ? <HarnessDetailGroup title={t("settings.harness.account")}>
			{!loginPanel && <HarnessDetailRow
				label={authBusy && rowAuthWorkflow ? t(rowAuthWorkflow.action === "logout" ? "settings.harness.logoutInProgress" : rowAuthWorkflow.action === "connect" ? "settings.harness.perplexityConnecting" : "settings.harness.loginInProgress")
					: !authBusy && details.authTone === "ok" ? <span className="inline-flex items-center gap-2"><HarnessStatusDot tone="ok" />{details.authSummary}</span>
					: details.authSummary}
				description={authBusy ? undefined : details.accountDescription}
			>
				{accountAction}
				{isInstalled && authPlan?.logoutCommand && authPlan.available && (details.authStatus === "authorized" || details.authStatus === "configured") ? <Button type="button" size="sm" variant="secondary" disabled={details.busy || authWorkflowActive} onClick={onLogout}><LogOut aria-hidden="true" />{t("settings.harness.logout")}</Button> : null}
			</HarnessDetailRow>}
			{loginPanel}
			{isInstalled && details.agentId === "grok" ? <GrokPlanLimits hostId={hostId} /> : null}
		</HarnessDetailGroup> : null}
		{isInstalled && details.perplexityUsage && !loginPanel && !authBusy ? <PerplexityUsage reading={details.perplexityUsage} checking={checkingAuth} onRefresh={onRefreshUsage} /> : null}
		{savedKeys}
		{accountProvider ? <AgentAccountsPanel provider={accountProvider} hostId={hostId} loginMethods={authPlan?.methods} customEndpoint={isInstalled ? authPlan?.customEndpoint : undefined} signInBlocked={Boolean(loginPanel || rowAuthWorkflow)} cliLoginPanel={loginPanel || rowAuthWorkflow ? <>{loginPanel}{rowAuthWorkflow ? <div className="px-3 py-2.5">{authTerminal}</div> : null}</> : undefined} cliLogin={{
			disabled: authBusy || authWorkflowActive || details.busy || !authPlan?.available || authPlan.action === "instructions",
			canLogout: Boolean(authPlan?.logoutCommand),
			onSignIn: onLogin,
			onLogout,
		}} /> : null}
		{details.loginUnconfirmed && !authBusy ? <p className="-mt-3 text-xs text-settings-muted">{t("settings.harness.loginUnconfirmedHint")}</p> : null}
		{details.perplexityNotConnected && !authBusy ? <p className="-mt-3 text-xs text-settings-muted">{hostId ? t(details.canConnect ? "settings.harness.perplexityConnectHintRemote" : "settings.harness.perplexityNotConnectedHintRemote", { host: labelForHost(hostId) ?? hostId }) : t(details.canConnect ? "settings.harness.perplexityConnectHint" : "settings.harness.perplexityNotConnectedHint")}</p> : null}
		{details.perplexityFolderMissing && !authBusy ? <p className="-mt-3 text-xs text-muted-foreground">{t("settings.harness.perplexityFolderMissingHint")}</p> : null}
		{authPlan?.connectCommand && (loginPanel || rowAuthWorkflow?.action === "login" || (details.needsLogin && !authBusy)) ? <p className="-mt-3 text-xs text-muted-foreground">{hostId ? t("settings.harness.perplexityConnectAccessRemote", { host: labelForHost(hostId) ?? hostId }) : t("settings.harness.perplexityConnectAccess")}</p> : null}
		{authPlan?.action === "instructions" && authPlan.documentationUrl ? <div><Button type="button" size="sm" variant="secondary" onClick={() => void aoBridge.app.openExternal(authPlan.documentationUrl)}><BookOpen aria-hidden="true" />{t("settings.harness.instructions")}</Button></div> : null}
		{rowAuthWorkflow && !accountProvider ? authTerminal : null}
		{keyWarning ? <div role="status"><KeyWarning>{keyWarning}</KeyWarning></div> : null}

		{details.authError ? <p role="alert" className="text-xs text-error">{details.authError}</p> : null}
	</div>;
}

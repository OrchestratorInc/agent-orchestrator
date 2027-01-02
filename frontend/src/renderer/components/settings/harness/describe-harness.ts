import type { UseQueryResult } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { canStartSessions } from "../../../../../../packages/shared/session/session-unavailable-agents";
import type { components } from "../../../../api/schema";
import type { AgentAuthPlan } from "../../../hooks/useAgentAuth";
import type { AgentReadinessSnapshot } from "../../../hooks/useAgentReadinessQuery";
import {
	hasConfirmedHarnessUpdate,
	hasDefinitiveUpdateStatus,
	isActiveInstallJob,
	isFailedInstallJob,
	maintenanceMethodId,
	needsHarnessLogin,
	versionLabel,
	type AgentUpdateAdvisory,
	type InstallJob,
} from "../../../hooks/useHarnessUpdates";
import { agentLabel, type AgentId } from "../../../lib/agent-options";
import { isBuiltInAgent, isUnusedBuiltInAgent } from "../../../lib/agent-select-options";
import type { AuthTerminalWorkflow } from "./HarnessAuthTerminalPanel";
import type { HarnessTone } from "./harness-ui";

type AgentInstallPlan = components["schemas"]["AgentInstallPlan"];
export type AgentInstallMethod = AgentInstallPlan["methods"][number];
export type AgentOperation = "install" | "reinstall" | "update";
export type OperationAttempt = { operation: AgentOperation; startedAt?: string };
export type AgentAuthState = { pending: boolean; error: string | null };

export function supportsUpdate(method: AgentInstallMethod | undefined): boolean {
	return Boolean(method?.available && method.updateAvailable);
}

export type HarnessDescribeInput = {
	agentId: AgentId;
	t: TFunction;
	language: string;
	plan?: AgentInstallPlan;
	job?: InstallJob;
	installed: boolean;
	/** The install method the user picked after a failure, if any. */
	selectedMethodId?: string;
	advisoryQuery?: Pick<UseQueryResult<AgentUpdateAdvisory>, "data" | "isError" | "isPending" | "isFetching">;
	pending: boolean;
	actionError?: string;
	attempt?: OperationAttempt;
	readinessAgent?: AgentReadinessSnapshot;
	readinessPending: boolean;
	readinessFailed: boolean;
	authPlan?: AgentAuthPlan;
	authPlansPending: boolean;
	authPlansFailed: boolean;
	authState?: AgentAuthState;
	/** The login or logout terminal, when it belongs to this harness. */
	authWorkflow: AuthTerminalWorkflow | null;
	/** The last login check for this harness failed. */
	authCheckFailed?: boolean;
	updatedAt?: string;
};

/** Everything the list row and the harness page show for one harness. */
export function describeHarness(input: HarnessDescribeInput) {
	const { agentId, t, plan, job, readinessAgent, authPlan, authState, attempt, actionError, pending } = input;
	const cannotStart = canStartSessions(agentId) ? undefined
		: { label: t("agentSwitch.cannotStart"), description: t("settings.harness.cannotStartHint", { agent: agentLabel(agentId) }) };
	const isInstalled = input.installed;
	const isBuiltIn = isInstalled && isBuiltInAgent(readinessAgent);
	const isUnusedBuiltIn = isInstalled && isUnusedBuiltInAgent(readinessAgent);
	const availableMethods = plan?.methods.filter((method) => method.available) ?? [];
	// The recommended method unless the user picked another, so an install
	// that fails one way can be retried through another available method.
	const installMethod = availableMethods.find((method) => method.id === input.selectedMethodId)
		?? availableMethods.find((method) => method.recommended) ?? availableMethods[0];
	const advisoryQuery = input.advisoryQuery;
	const advisory = advisoryQuery?.data;
	const methodId = maintenanceMethodId(advisory);
	const maintenanceMethod = plan?.methods.find((method) => method.id === methodId);
	const canUpdate = supportsUpdate(maintenanceMethod);
	// A harness with no installable method (built into AO, or an installer
	// that must run interactively here) explains itself; ownership is not the question.
	const manualOnly = Boolean(plan?.methods.length) && plan!.methods.every((method) => method.id === "manual");
	const ownershipReason = !methodId ? (manualOnly && plan?.reason ? plan.reason : t("settings.harness.ownershipUnknown")) : undefined;
	const updateReason = ownershipReason || maintenanceMethod?.updateReason || maintenanceMethod?.reason || t("settings.harness.updateUnsupported");
	const updateUnknown = advisoryQuery?.isError || !hasDefinitiveUpdateStatus(advisory);
	// A failed background fetch is not a new observation. Keep the last
	// action; the click-time probe still verifies target and ownership.
	const updateAvailable = hasConfirmedHarnessUpdate(advisory);
	const currentVersion = advisory?.currentVersion?.trim();
	const busy = pending || isActiveInstallJob(job);
	const currentOperation = attempt && (pending || actionError || attempt.startedAt === job?.startedAt) ? attempt.operation : undefined;
	const jobFailed = isFailedInstallJob(job);
	const failed = jobFailed || Boolean(actionError);
	const availableMethodsLabel = availableMethods.length > 0
		? new Intl.ListFormat(input.language, { style: "short", type: "conjunction" }).format(availableMethods.map((method) => method.label))
		: undefined;
	// Unknown inventory is not proof that installing is safe. Preserve the
	// existing cached-readiness fallback when fetching the snapshot fails.
	const installationPending = !input.readinessFailed && (input.readinessPending || readinessAgent?.installation.state === "unknown");
	const isSetupAction = authPlan?.action === "setup";
	// Inline key methods replace the documentation card: the button opens the
	// Account login panel instead of the setup docs.
	const isDocumentationAction = isSetupAction && authPlan?.launchMode === "documentation" && !authPlan?.methods?.length;
	const authStatus = readinessAgent?.authentication.state;
	// Who the harness is signed in as, when its own login check names it.
	const account = authStatus === "authorized" || authStatus === "configured" ? readinessAgent?.authentication.account : undefined;
	const accountWho = account?.email || account?.name;
	// Who and how the harness is signed in. Where the credential was found
	// stays in the readiness data for diagnostics; the row does not show it.
	const accountDescription = account ? [
		accountWho ? t("settings.harness.signedInAs", { account: accountWho })
			: account.method === "api_key" ? t("settings.harness.usingApiKey")
			: account.method === "token" ? t("settings.harness.usingToken")
			: account.method === "account" ? t("settings.harness.signedInWithAccount") : undefined,
		account.plan ? account.plan.charAt(0).toUpperCase() + account.plan.slice(1) : undefined,
		account.organization,
		account.provider,
	].filter(Boolean).join(" · ") || undefined : undefined;
	// Shown even when empty, so a balance Perplexity did not report is not mistaken for none used.
	const perplexityUsage = agentId === "perplexity" && authStatus === "authorized"
		? { details: account?.usageDetails, text: account?.usage, plan: account?.plan, checkedAt: readinessAgent?.authentication.checkedAt } : undefined;
	const rowAuthWorkflow = input.authWorkflow;
	const authBusy = Boolean((rowAuthWorkflow && rowAuthWorkflow.phase !== "finished") || authState?.pending);
	const needsLogin = needsHarnessLogin(authPlan, authStatus);
	const showSetup = isSetupAction && authStatus === "unknown";
	const showUpdate = updateAvailable && !input.authPlansPending && !input.authPlansFailed;
	// The daemon retains this component-repair instruction in persisted output,
	// including after CLI verification succeeds or AO restarts.
	const autohandRepair = "Computer control needs a separate repair: autohand computer install";
	const installWarning = agentId === "autohand" && job?.status === "succeeded" && job.output?.includes(autohandRepair) ? autohandRepair : undefined;
	const hasDiagnostics = Boolean(job && (jobFailed || installWarning) && (job.error || job.output || job.method || job.expectedDestination));
	const unverifiedProvider = readinessAgent?.authentication.diagnostics?.some((step) => step.method === "provider_validation"
		&& ["provider_unsupported", "provider_inconclusive", "provider_unreachable", "provider_rate_limited", "provider_quota_exhausted", "probe_timeout", "probe_cancelled"].includes(step.code))
		|| readinessAgent?.authentication.diagnostics?.some((step) => step.code === "model_selection_unresolved");
	const renewsOnRun = authStatus === "configured" && Boolean(readinessAgent?.authentication.diagnostics?.some((step) => step.code === "token_renewal_pending"));
	// The CLI reports a saved login it could not confirm with its provider
	// (rejected, or the provider was unreachable). It stays signed in, with
	// a caveat instead of a plain "Connected".
	const loginUnconfirmed = authStatus === "authorized" && Boolean(readinessAgent?.authentication.diagnostics?.some((step) => step.code === "account_unconfirmed"));
	const perplexityNotConnected = authStatus === "authorized" && reportsAuthDiagnostic(readinessAgent, "perplexity_not_connected");
	const perplexityFolderMissing = perplexityNotConnected && reportsAuthDiagnostic(readinessAgent, "perplexity_folder_missing");
	const canConnect = perplexityNotConnected && Boolean(authPlan?.available && authPlan.connectCommand);
	// One sign-in tone for the Account and Health tabs: green only for a fresh,
	// successful check. An expired login token the harness renews by itself is
	// signed in, not a problem to fix; a login the CLI could not confirm is not
	// a successful check.
	const authTone: HarnessTone = input.authCheckFailed || readinessAgent?.authentication.freshness !== "fresh" || loginUnconfirmed || perplexityNotConnected ? "off"
		: renewsOnRun || authStatus === "authorized" || authStatus === "not_applicable" ? "ok"
		: authStatus === "unauthorized" && !isUnusedBuiltIn ? "error" : "off";
	const authSummary = renewsOnRun ? t("settings.harness.loggedIn")
		: loginUnconfirmed ? t("settings.harness.loginUnconfirmed")
		: perplexityNotConnected ? t("settings.harness.perplexityNotConnected")
		: authStatus === "configured" ? t(unverifiedProvider ? "settings.harness.health.authUnverified" : isSetupAction ? "settings.harness.configured" : "settings.harness.installed")
		: authStatus === "authorized" ? t("settings.harness.loggedIn")
		: authStatus === "not_applicable" || (!input.authPlansPending && (!authPlan || authPlan.action === "instructions")) ? t("settings.harness.installed")
		: authPlan && !authPlan.available ? (authPlan.reason ?? t("settings.harness.authFailed"))
		: authStatus === "unauthorized" ? t(isSetupAction ? "settings.harness.notConfigured" : "settings.harness.loginRequired")
		: t(isSetupAction ? "settings.harness.configurationUnknown" : "settings.harness.loginUnknown");
	// Once the installer reports progress, the label names its step, with a
	// percentage only when its output stated one.
	const stage = installStage(job);
	const percent = installPercent(job);
	const progressLabel = job?.status === "waiting_for_idle" ? t("settings.harness.waitingForIdle")
		: job?.status === "verifying" ? t("settings.harness.verifying")
		: stage === "downloading" ? (percent === undefined ? t("settings.harness.progress.downloadingNow") : t("settings.harness.progress.downloadingPercent", { percent }))
		: stage === "installing" ? (percent === undefined ? t("settings.harness.installing") : t("settings.harness.progress.installingPercent", { percent }))
		: currentOperation === "update" ? t("settings.harness.updating")
		: currentOperation === "install" ? t("settings.harness.installing") : t("settings.harness.working");
	const installError = actionError ?? (jobFailed ? installFailureSummary(agentId, job, t) ?? job?.error ?? t("settings.harness.installFailed") : undefined);
	const authError = authState?.error ?? undefined;
	const rowError = actionError ?? authError ?? installError;
	const listTone: HarnessTone = !isInstalled || isUnusedBuiltIn ? (rowError ? "error" : "off")
		: rowError || (needsLogin && !cannotStart) || perplexityNotConnected ? "error" : "ok";
	const authProgress = rowAuthWorkflow?.phase === "verifying" ? t(rowAuthWorkflow.action === "logout" ? "settings.harness.checkingLogout" : "settings.harness.checkingLogin")
		: rowAuthWorkflow?.phase === "closing" ? t("settings.harness.authClosing")
		: rowAuthWorkflow && rowAuthWorkflow.phase !== "running" ? rowAuthWorkflow.reason ?? t("settings.harness.loginUnknown")
		: t(rowAuthWorkflow?.action === "logout" ? "settings.harness.logoutInProgress" : rowAuthWorkflow?.action === "connect" ? "settings.harness.perplexityConnecting" : "settings.harness.loginInProgress");
	// Why a harness is not installed (or cannot be), without repeating the error alert.
	const installNote = isInstalled || installationPending ? undefined
		: job?.status === "interrupted" ? t("settings.harness.interrupted")
		: installMethod && availableMethodsLabel ? t("settings.harness.availableWith", { method: availableMethodsLabel }) : plan?.reason ?? t("settings.harness.manualRequired");
	const statusLabel = isInstalled ? rowError ?? (authBusy ? authProgress : cannotStart?.label ?? authSummary)
		: installationPending ? t("settings.harness.installationUnknown")
		: job?.status === "interrupted" ? t("settings.harness.interrupted")
		: rowError ?? installNote;
	const versionText = currentVersion ? versionLabel(currentVersion) : t("settings.harness.versionUnavailable");
	const versionUnverified = Boolean(advisoryQuery?.isError || job?.status === "verifying" || (currentOperation === "update" && (busy || failed)));
	const canRelogin = Boolean(authPlan?.available && authPlan.action !== "instructions" && (authStatus === "authorized" || authStatus === "configured"));
	return {
		cannotStart,
		installError, authError,
		agentId, plan, job, isInstalled, isBuiltIn, isUnusedBuiltIn, availableMethods, installMethod, methodId, maintenanceMethod, canUpdate, manualOnly, updateReason,
		advisoryQuery, advisory, updateUnknown, updateAvailable, currentVersion, busy, failed, jobFailed, currentOperation, readinessAgent,
		authPlan, authState, authStatus, authSummary, authTone, renewsOnRun, loginUnconfirmed, perplexityNotConnected, perplexityFolderMissing, canConnect, unverifiedProvider, accountDescription, perplexityUsage, rowAuthWorkflow, authBusy, needsLogin, showSetup, isSetupAction, isDocumentationAction, canRelogin,
		showUpdate, hasDiagnostics, installWarning, rowError, versionText, versionUnverified, updatedAt: input.updatedAt, progressLabel, installationPending, installNote, listTone, statusLabel,
	};
}

export function reportsAuthDiagnostic(agent: { authentication: { diagnostics?: { code: string }[] } } | undefined, code: string): boolean {
	return Boolean(agent?.authentication.diagnostics?.some((step) => step.code === code));
}

export type HarnessDetails = ReturnType<typeof describeHarness>;

function operationTimedOut(job: InstallJob | undefined): boolean {
	return job?.failureCause === "timeout" && /^(install|reinstall|update) timed out after /.test(job.error ?? "");
}

function startCheckTimedOut(job: InstallJob): boolean {
	return job.failureCause === "timeout" && /^(run \S+ version probe:|\S+ binary identity check) timed out after /.test(job.error ?? "");
}

function hasUpdateOutcome(job: InstallJob | undefined): boolean {
	return /^The update (finished, but|command failed, and) /.test(job?.error ?? "");
}

export function isFailedUpdate(job: InstallJob | undefined): boolean {
	return job?.status === "failed" && (hasUpdateOutcome(job) || /^update timed out after /.test(job.error ?? ""));
}

export function asksForInstallCheck(job: InstallJob | undefined): boolean {
	return /check the installation again|choose Verify again/.test(job?.error ?? "");
}

function hasUnexplainedExit(job: InstallJob | undefined): boolean {
	return /^(exit status (\d+|0x[0-9a-f]+)|The install command failed\.)$/.test(job?.error?.trim() ?? "");
}

export function isRetryableFailure(job: InstallJob | undefined): boolean {
	if (job?.status !== "failed") return false;
	return operationTimedOut(job) || isFailedUpdate(job) || /^Installer download failed after /.test(job.error ?? "")
		|| job.failureCause === "disk_full"
		|| (hasUnexplainedExit(job) && job.method === "npm" && (job.failureCause === "network" || job.failureCause === "permission_denied"));
}

function installFailureSummary(agentId: AgentId, job: InstallJob | undefined, t: TFunction): string | undefined {
	if (!job) return undefined;
	if (operationTimedOut(job)) return t("settings.harness.installFailure.timeout");
	if (startCheckTimedOut(job)) return t("settings.harness.installFailure.slowStart", { agent: agentLabel(agentId) });
	if (job.failureCause === "disk_full" && !hasUpdateOutcome(job)) return t("settings.harness.installFailure.diskFull");
	if (!hasUnexplainedExit(job)) return undefined;
	switch (job.failureCause) {
		case "network": return t(job.method === "npm" ? "settings.harness.installFailure.network" : "settings.harness.installFailure.download");
		case "permission_denied": return job.method === "npm" ? t("settings.harness.installFailure.permissionDenied") : undefined;
		default: return undefined;
	}
}

export type InstallStage = "downloading" | "installing" | "verifying" | "done";

/** The step a running job is on. The daemon reads download and install from the
 * installer's own output, so a job that has not reported progress yet is on no
 * step; it reports verification itself. */
export function installStage(job?: Pick<InstallJob, "status" | "progress">): InstallStage | undefined {
	if (job?.status === "verifying") return "verifying";
	if (job?.status === "installing" || job?.status === "running") return job.progress?.phase;
	return undefined;
}

/** An install or update is running its command or verifying, not waiting for idle sessions. */
export function showsInstallProgress(job?: Pick<InstallJob, "status">): boolean {
	return job?.status === "installing" || job?.status === "running" || job?.status === "verifying";
}

/** The percentage the installer's output stated while its command runs. A bar
 * with no named phase (a script printing only "45%") still fills; the label
 * then stays generic. */
export function installPercent(job?: Pick<InstallJob, "status" | "progress">): number | undefined {
	const percent = job?.progress?.percent;
	return (job?.status === "installing" || job?.status === "running") && typeof percent === "number" ? Math.max(0, Math.min(100, Math.round(percent))) : undefined;
}


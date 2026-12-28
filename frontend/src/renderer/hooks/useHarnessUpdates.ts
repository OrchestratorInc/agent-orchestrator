import { apiErrorException } from "../lib/api-error-exception";
import { queryOptions, useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { appI18n } from "../i18n";
import { AGENT_OPTIONS, agentLabel, type AgentId } from "../lib/agent-options";
import { apiErrorCode, apiErrorDetails, apiErrorMessage } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { clientForSessionHost } from "../lib/host-clients";
import { LOCAL_HOST } from "../lib/hosts";
import { savedRemoteHosts, type SavedRemoteHost } from "../lib/saved-remote-hosts";
import type { AgentAuthPlan } from "./useAgentAuth";
import type { AgentReadiness } from "./useAgentReadinessQuery";

export type AgentUpdateAdvisory = components["schemas"]["AgentUpdateAdvisory"];
export type UpdateWhileRunningLevel = components["schemas"]["AgentUpdateInUse"]["level"];
export type InstallJob = components["schemas"]["InstallJob"];
export const installerQueryKey = ["agent-installers"] as const;
export const installJobsQueryKey = ["agent-install-jobs"] as const;
export const installerQueryKeyForHost = (hostId?: string) => hostId ? [...installerQueryKey, hostId] as const : installerQueryKey;
export const installJobsQueryKeyForHost = (hostId?: string) => hostId ? [...installJobsQueryKey, hostId] as const : installJobsQueryKey;
export const updateAdvisoryQueryKey = (agentId: AgentId, hostId?: string) => ["agent-update-advisory", hostId ?? LOCAL_HOST, agentId] as const;
const INSTALL_JOB_POLL_MS = 1_000;
// A job another machine starts here (a synced update) emits no event, so an
// idle window still looks every so often and shows it as updating.
const INSTALL_JOB_IDLE_POLL_MS = 10_000;

export async function fetchInstallers(hostId?: string): Promise<components["schemas"]["AgentInstallPlan"][]> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/agents/installers");
	if (error || !data) throw apiErrorException(error, appI18n.t("settings.harness.loadFailed"));
	return data.agents;
}

export async function fetchInstallJobs(hostId?: string): Promise<InstallJob[]> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/agents/install-jobs");
	if (error || !data) throw apiErrorException(error, appI18n.t("settings.harness.loadFailed"));
	return data.jobs;
}

export function installersQueryOptions(hostId?: string) {
	return queryOptions({ queryKey: installerQueryKeyForHost(hostId), queryFn: () => fetchInstallers(hostId), staleTime: 60_000 });
}

/** One jobs query per host, shared by the notice and the Harness page; it polls fast while a job runs and slowly otherwise. */
export function installJobsQueryOptions(hostId?: string) {
	return queryOptions({
		queryKey: installJobsQueryKeyForHost(hostId),
		queryFn: () => fetchInstallJobs(hostId),
		retry: false,
		// Idle polling stays local, so an update another machine synced here still shows.
		refetchInterval: (query) => query.state.data?.some(isActiveInstallJob) ? INSTALL_JOB_POLL_MS : !hostId || hostId === LOCAL_HOST ? INSTALL_JOB_IDLE_POLL_MS : false,
	});
}

export function isActiveInstallJob(job?: Pick<InstallJob, "status">): boolean {
	return job?.status === "running" || job?.status === "waiting_for_idle" || job?.status === "installing" || job?.status === "verifying";
}

/** An update queued until the harness's sessions are idle. */
export function isWaitingForIdleJob(job?: Pick<InstallJob, "status">): boolean {
	return job?.status === "waiting_for_idle";
}

/** How long a waiting update reads as normal before it names what it waits for. */
export const IDLE_WAIT_DETAIL_MS = 5 * 60_000;

/** Cancels an update still waiting for idle sessions; sessions are left untouched. */
export async function cancelHarnessUpdate(agentId: AgentId, hostId?: string): Promise<InstallJob> {
	const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/agents/{agent}/install/cancel", { params: { path: { agent: agentId } } });
	if (error || !data) throw apiErrorException(error, appI18n.t("settings.harness.cancelUpdateFailed"));
	return data;
}

export function isFailedInstallJob(job?: Pick<InstallJob, "status">): boolean {
	return job?.status === "failed" || job?.status === "unsupported" || job?.status === "interrupted";
}

export function upsertInstallJob(current: InstallJob[] | undefined, next: InstallJob): InstallJob[] {
	return [...(current ?? []).filter((job) => job.target !== next.target), next];
}

export function installedAgentIds(readiness?: AgentReadiness): Set<AgentId> {
	return new Set((readiness?.agents ?? []).filter((agent) => agent.installation.state === "installed").map((agent) => agent.id as AgentId));
}

/** A harness that must sign in before AO updates it or loads its models. */
export function needsHarnessLogin(plan: Pick<AgentAuthPlan, "action"> | undefined, authState: string | undefined): boolean {
	return Boolean(plan && plan.action !== "instructions" && authState === "unauthorized");
}

export function hasDefinitiveUpdateStatus(advisory?: AgentUpdateAdvisory): boolean {
	return advisory?.status === "current" || advisory?.status === "ahead_of_latest" || hasConfirmedHarnessUpdate(advisory);
}

export function hasConfirmedHarnessUpdate(advisory?: AgentUpdateAdvisory): boolean {
	return advisory?.status === "behind_latest" && Boolean(advisory.currentVersion?.trim())
		&& Boolean(advisory.latestVersion?.trim()) && advisory.currentVersion?.trim() !== advisory.latestVersion?.trim();
}

// The daemon checks harnesses on its own schedule and serves cached results,
// so polling only reads that cache; it never starts a CLI probe by itself.
export function updateAdvisoryRefreshInterval(hasError = false): number {
	return hasError ? 5 * 60_000 : 15 * 60_000;
}

export function useHarnessUpdates(installed: ReadonlySet<AgentId>, hostId?: string, enabled = true) {
	const queryClient = useQueryClient();
	const queries = useQueries({ queries: AGENT_OPTIONS.map((agentId) => queryOptions({
		queryKey: updateAdvisoryQueryKey(agentId, hostId),
		queryFn: async () => syncInstallerMethods(queryClient, await fetchUpdateAdvisory(agentId, hostId), hostId),
		enabled: enabled && installed.has(agentId),
		staleTime: (query) => updateAdvisoryRefreshInterval(query.state.status === "error"),
		refetchInterval: (query) => updateAdvisoryRefreshInterval(query.state.status === "error"),
		// Keep the update badge current while the window is hidden or minimized.
		refetchIntervalInBackground: true,
		retry: false,
	})) });
	return new Map(AGENT_OPTIONS.map((agentId, index) => [agentId, queries[index]] as const));
}

/**
 * An advisory can confirm a package owner the daemon derived after the
 * installers list was loaded (e.g. a Homebrew formula outside the fixed
 * methods). Reload the methods then, so Update doesn't depend on which
 * request finished first.
 */
function syncInstallerMethods(queryClient: QueryClient, advisory: AgentUpdateAdvisory, hostId?: string): AgentUpdateAdvisory {
	const methodId = maintenanceMethodId(advisory);
	if (!methodId || !hasConfirmedHarnessUpdate(advisory)) return advisory;
	const plans = queryClient.getQueryData<components["schemas"]["AgentInstallPlan"][]>(installerQueryKeyForHost(hostId));
	const method = plans?.find((plan) => plan.agentId === advisory.agentId)?.methods.find((candidate) => candidate.id === methodId);
	if (!method?.available || !method.updateAvailable) void queryClient.invalidateQueries({ queryKey: installerQueryKeyForHost(hostId), exact: true });
	return advisory;
}

export async function fetchUpdateAdvisory(agentId: AgentId, hostId?: string, refresh = false): Promise<AgentUpdateAdvisory> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/agents/{agent}/update-advisory", { params: { path: { agent: agentId }, ...(refresh ? { query: { refresh: true } } : {}) } });
	if (error || !data) throw apiErrorException(error, appI18n.t("settings.harness.updateCheckUnavailable"));
	return data;
}

/**
 * Sessions that keep an update from starting: they must end first
 * (update-while-running is off), or one is still starting.
 */
export type HarnessInUse = {
	count: number;
	sessionIds: string[];
	level: UpdateWhileRunningLevel;
	starting: boolean;
};

/**
 * No job and no error: the click-time check found nothing left to install.
 * advisory is that check's result once an install was requested, so a failed
 * update names the release it actually tried.
 */
export type HarnessUpdateStart = { job?: InstallJob; error?: string; advisory?: AgentUpdateAdvisory; inUse?: HarnessInUse; /** An install request went out, whatever came back. */ sent?: boolean };

/**
 * The sessions an update must wait for, when the advisory says it cannot run
 * alongside them. Otherwise an update installs while sessions
 * run, and they restart on the new release once idle; or the daemon waits for
 * them to be idle, stops them, updates and resumes them.
 */
export function advisoryInUse(advisory?: Pick<AgentUpdateAdvisory, "inUse">): HarnessInUse | undefined {
	const inUse = advisory?.inUse;
	if (!inUse || inUse.liveSessions <= 0 || inUse.level !== "blocked") return undefined;
	return { count: inUse.liveSessions, sessionIds: inUse.sessionIds ?? [], level: inUse.level, starting: false };
}

/** Reads a 409 HARNESS_ACTIVE into the sessions it names. */
export function harnessInUseFromError(error: unknown): HarnessInUse | undefined {
	// An older daemon refuses without details; its message is shown as before.
	const details = apiErrorDetails(error);
	if (apiErrorCode(error) !== "HARNESS_ACTIVE" || !details) return undefined;
	const ids = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
	const sessionIds = [...new Set([...ids(details.sessionIds), ...ids(details.reviewerSessionIds)])];
	return {
		count: typeof details.count === "number" ? details.count : sessionIds.length,
		sessionIds,
		level: "blocked",
		starting: details.starting === true,
	};
}

/**
 * Starts an update the user saw, shared by the notice and the Harness page.
 * The advisory is re-checked at click time, and its latest release is
 * installed through the method the user saw: a release published since the
 * card was last checked is the update they asked for, not a reason to stop.
 * The started job lands in the shared jobs query.
 */
export function useStartHarnessUpdate(hostId?: string) {
	const queryClient = useQueryClient();
	const { t } = useTranslation();
	return useCallback(async ({ agentId, methodId, canStart }: {
		agentId: AgentId;
		methodId: string;
		/** Checked after the click-time probe, e.g. so an unmounted page starts nothing. */
		canStart?: () => boolean;
	}): Promise<HarnessUpdateStart> => {
		let sent = false;
		try {
			const key = updateAdvisoryQueryKey(agentId, hostId);
			await queryClient.cancelQueries({ queryKey: key });
			const fresh = syncInstallerMethods(queryClient, await fetchUpdateAdvisory(agentId, hostId, true), hostId);
			queryClient.setQueryData(key, fresh);
			// No longer behind: the refreshed advisory already shows why.
			if (!hasConfirmedHarnessUpdate(fresh) || canStart?.() === false) return {};
			if (maintenanceMethodId(fresh) !== methodId) return { error: t("settings.harness.updateMethodChanged", { agent: agentLabel(agentId) }) };
			sent = true;
			const { data, error } = await trackInstallRequest(clientForSessionHost(hostId).POST("/api/v1/agents/{agent}/install", {
				params: { path: { agent: agentId } },
				body: { method: methodId, operation: "update", expectedVersion: fresh.latestVersion },
			}));
			const inUse = harnessInUseFromError(error);
			if (inUse) return { inUse, advisory: fresh, sent };
			if (error || !data) return { error: apiErrorMessage(error, t("settings.harness.updateFailed")), advisory: fresh, sent };
			// A jobs list fetched before this start must not land over it.
			await queryClient.cancelQueries({ queryKey: installJobsQueryKeyForHost(hostId), exact: true });
			queryClient.setQueryData<InstallJob[]>(installJobsQueryKeyForHost(hostId), (current) => upsertInstallJob(current, data));
			return { job: data, advisory: fresh, sent };
		} catch (error) {
			return { error: error instanceof Error ? error.message : t("settings.harness.updateFailed"), sent };
		}
	}, [hostId, queryClient, t]);
}

/**
 * Starts the update an agent needs before Chat can run, through the same
 * flow as the notice. noUpdate: this computer cannot update it here (no newer
 * release seen, or no method Orchestrator maintains), so the Agents page should explain.
 */
export function useUpdateAgentForChat(hostId?: string) {
	const queryClient = useQueryClient();
	const startHarnessUpdate = useStartHarnessUpdate(hostId);
	return useCallback(async (agentId: AgentId): Promise<HarnessUpdateStart & { noUpdate?: boolean }> => {
		let advisory = queryClient.getQueryData<AgentUpdateAdvisory>(updateAdvisoryQueryKey(agentId, hostId));
		try {
			if (!hasConfirmedHarnessUpdate(advisory)) advisory = await fetchUpdateAdvisory(agentId, hostId, true);
		} catch {
			return { noUpdate: true };
		}
		const methodId = maintenanceMethodId(advisory);
		if (!methodId || !hasConfirmedHarnessUpdate(advisory)) return { noUpdate: true };
		const result = await startHarnessUpdate({ agentId, methodId });
		return !result.job && !result.error && !result.inUse ? { ...result, noUpdate: true } : result;
	}, [hostId, queryClient, startHarnessUpdate]);
}

const pendingInstallRequests = new Set<symbol>();

/** Marks an install request as in flight until it settles, before its job reaches the shared list. */
export async function trackInstallRequest<T>(request: Promise<T>): Promise<T> {
	const token = Symbol("install-request");
	pendingInstallRequests.add(token);
	try {
		return await request;
	} finally {
		pendingInstallRequests.delete(token);
	}
}

export function installRequestPending(): boolean {
	return pendingInstallRequests.size > 0;
}

export type HarnessSyncSkipReason = "offline" | "not_installed" | "current" | "unconfirmed" | "active" | "busy" | "failed" | "timeout";

/** How long one host may take to answer before it is reported on its own. */
export const HARNESS_SYNC_HOST_TIMEOUT_MS = 30_000;

export type HarnessSyncResult = { hostId: string; label: string } & (
	| { outcome: "started"; version: string }
	| { outcome: "skipped"; reason: HarnessSyncSkipReason; detail?: string }
);

function syncLogLine(agentId: AgentId, result: HarnessSyncResult): string {
	const host = `${result.label} (${result.hostId})`;
	if (result.outcome === "started") return `harness sync: ${agentId} on ${host}: started update to ${result.version}`;
	return `harness sync: ${agentId} on ${host}: skipped (${result.reason}${result.detail ? `: ${result.detail}` : ""})`;
}

async function syncHarnessUpdateToHost(queryClient: QueryClient, agentId: AgentId, host: SavedRemoteHost): Promise<HarnessSyncResult> {
	const base = { hostId: host.hostId, label: host.label };
	if (host.status !== "connected") return { ...base, outcome: "skipped", reason: "offline" };
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<HarnessSyncResult>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			// The update may have started there anyway, so read that host's jobs again.
			void queryClient.invalidateQueries({ queryKey: installJobsQueryKeyForHost(host.hostId) });
			resolve({ ...base, outcome: "skipped", reason: "timeout" });
		}, HARNESS_SYNC_HOST_TIMEOUT_MS);
	});
	try {
		return await Promise.race([requestHarnessUpdateOnHost(queryClient, agentId, host, base, controller.signal), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

async function requestHarnessUpdateOnHost(queryClient: QueryClient, agentId: AgentId, host: SavedRemoteHost, base: { hostId: string; label: string }, signal: AbortSignal): Promise<HarnessSyncResult> {
	let response;
	try {
		response = await clientForSessionHost(host.hostId).GET("/api/v1/agents/{agent}/update-advisory", { params: { path: { agent: agentId }, query: { refresh: true } }, signal });
	} catch (error) {
		if (signal.aborted) return { ...base, outcome: "skipped", reason: "timeout" };
		return { ...base, outcome: "skipped", reason: "offline", detail: error instanceof Error ? error.message : String(error) };
	}
	if (signal.aborted) return { ...base, outcome: "skipped", reason: "timeout" };
	// The host answered, so an error here (such as an older AO without this check) is not "offline".
	if (response.error || !response.data) return { ...base, outcome: "skipped", reason: "failed", detail: apiErrorMessage(response.error, appI18n.t("settings.harness.updateCheckUnavailable")) };
	const advisory = response.data;
	queryClient.setQueryData(updateAdvisoryQueryKey(agentId, host.hostId), advisory);
	if (!advisory.binaryPath && !advisory.currentVersion?.trim()) return { ...base, outcome: "skipped", reason: "not_installed" };
	if (advisory.status === "current" || advisory.status === "ahead_of_latest") return { ...base, outcome: "skipped", reason: "current" };
	const methodId = maintenanceMethodId(advisory);
	if (!methodId || !hasConfirmedHarnessUpdate(advisory)) return { ...base, outcome: "skipped", reason: "unconfirmed", ...(advisory.reason ? { detail: advisory.reason } : {}) };
	try {
		const { data, error } = await clientForSessionHost(host.hostId).POST("/api/v1/agents/{agent}/install", {
			params: { path: { agent: agentId } },
			body: { method: methodId, operation: "update", expectedVersion: advisory.latestVersion },
			signal,
		});
		if (signal.aborted) return { ...base, outcome: "skipped", reason: "timeout" };
		if (apiErrorCode(error) === "INSTALL_ACTIVE") return { ...base, outcome: "skipped", reason: "active" };
		if (harnessInUseFromError(error)) return { ...base, outcome: "skipped", reason: "busy" };
		if (error || !data) return { ...base, outcome: "skipped", reason: "failed", detail: apiErrorMessage(error, appI18n.t("settings.harness.updateFailed")) };
		if (isFailedInstallJob(data)) return { ...base, outcome: "skipped", reason: "failed", detail: data.error || appI18n.t("settings.harness.updateFailed") };
		queryClient.setQueryData<InstallJob[]>(installJobsQueryKeyForHost(host.hostId), (current) => upsertInstallJob(current, data));
		return { ...base, outcome: "started", version: advisory.latestVersion ?? "" };
	} catch (error) {
		return { ...base, outcome: "skipped", reason: "failed", detail: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Starts the same harness's update on each saved remote host that is connected
 * and has it installed and behind, through that host's own update method, and
 * says for every host what happened. AO Cloud is not a saved host and is never
 * changed here.
 */
export async function syncHarnessUpdateToHosts(queryClient: QueryClient, agentId: AgentId, hosts: readonly SavedRemoteHost[] = savedRemoteHosts()): Promise<HarnessSyncResult[]> {
	const results = await Promise.all(hosts.filter((host) => host.hostId !== LOCAL_HOST).map((host) => syncHarnessUpdateToHost(queryClient, agentId, host)));
	for (const result of results) void aoBridge.remotes.logHarnessSync(syncLogLine(agentId, result)).catch(() => undefined);
	return results;
}

export function maintenanceMethodId(advisory?: AgentUpdateAdvisory): string {
	if (advisory?.reason === "ownership_unconfirmed") return "";
	return advisory?.maintenanceMethod
		?? (advisory?.source && advisory.source !== "official-release" ? advisory.source : "");
}

export function versionLabel(version: string): string {
	return !/^\d{4}[.-]\d{2}[.-]\d{2}/.test(version) && /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version) ? `v${version}` : version;
}

export function harnessUpdateNoticeKey(agentId: AgentId, latestVersion: string, hostId = LOCAL_HOST): string {
	return JSON.stringify([hostId, agentId, latestVersion]);
}

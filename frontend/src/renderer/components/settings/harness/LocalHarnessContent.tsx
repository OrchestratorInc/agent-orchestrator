import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleArrowUp, LoaderCircle, TriangleAlert } from "@/components/app-icons";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../../api/schema";
import { agentAccountProviderFor, agentAccountsQueryKeyFor, fetchAgentAccounts, followsSavedAccount, refreshAgentAccounts } from "../../../hooks/useAgentAccounts";
import { apiErrorCode } from "../../../lib/api-client";
import { useAncestorsUntilFlag } from "../../../hooks/useElementFlag";
import { agentAuthPlansQueryKeyForHost, probeAgentAuth, useAgentAuthPlans, useStartAgentAuth, type AgentAuthAction } from "../../../hooks/useAgentAuth";
import { agentModelsQueryOptions, invalidateAgentModelCatalogs, refreshAgentModels } from "../../../hooks/useAgentModelsQuery";
import {
	agentReadinessQueryKeyForHost,
	cacheAgentReadiness,
	ensureAgentReadiness,
	useAgentReadinessQuery,
	type AgentReadiness,
} from "../../../hooks/useAgentReadinessQuery";
import {
	advisoryInUse,
	installedAgentIds,
	installerQueryKeyForHost,
	installersQueryOptions,
	installJobsQueryKeyForHost,
	installJobsQueryOptions,
	isActiveInstallJob,
	isFailedInstallJob,
	maintenanceMethodId,
	needsHarnessLogin,
	updateAdvisoryQueryKey,
	upsertInstallJob,
	useHarnessUpdates,
	trackInstallRequest,
	useStartHarnessUpdate,
	versionLabel,
	type AgentUpdateAdvisory,
	type HarnessInUse,
	type InstallJob,
} from "../../../hooks/useHarnessUpdates";
import { useRefreshAfterEndpointChange } from "../../../hooks/useAgentEndpoint";
import { fetchProviderKeys, providerKeysQueryKey, removeProviderKey, useInvalidateProviderKeys, useProviderKeys, type ProviderKey } from "../../../hooks/useProviderKeys";
import { shellTerminalsQueryKeyForHost, type ShellTerminal } from "../../../hooks/useShellTerminals";
import { useSettings, useUpdateAgentOrder } from "../../../hooks/useSettings";
import { AgentCheckError } from "../../../lib/agent-check-error";
import { agentLoginKey, isAgentLoginPending, pendingAgentLogins, subscribeAgentLogins } from "../../../lib/agent-login-lifecycle";
import { agentLabel, AGENT_OPTIONS, otherOpenCode, type AgentId } from "../../../lib/agent-options";
import { agentOrderRank, compareByAgentOrder, isUnusedBuiltInAgent, listedAgentId, moveAgentOrder, unknownAgentReadiness, withOneOpenCode } from "../../../lib/agent-select-options";
import { apiErrorMessage } from "../../../lib/api-client";
import { captureRendererEvent } from "../../../lib/telemetry";
import { aoBridge } from "../../../lib/bridge";
import { clientForSessionHost, labelForHost } from "../../../lib/host-clients";
import { LOCAL_HOST } from "../../../lib/hosts";
import { useUiStore, type HarnessDiagnosticsRequest } from "../../../stores/ui-store";
import { cn } from "../../../lib/utils";
import { AgentAvatar } from "../../AgentAvatar";
import { ConfirmDialog } from "../../ConfirmDialog";
import { Button } from "../../ui/button";
import { Pressable } from "../../ui/pressable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { describeHarness, reportsAuthDiagnostic, supportsUpdate, type AgentAuthState, type AgentOperation, type HarnessDetails, type OperationAttempt } from "./describe-harness";
import { HarnessAccountTab } from "./HarnessAccountTab";
import { HarnessAbilitiesTab } from "./HarnessAbilitiesTab";
import { HarnessPluginsTab } from "./HarnessPluginsTab";
import { HarnessLoginPanel } from "./HarnessLoginPanel";
import { HarnessSavedKeys } from "./HarnessSavedKeys";
import { closeAuthTerminal, type AuthTerminalWorkflow } from "./HarnessAuthTerminalPanel";
import { diagnosticsText, healthText, machineText, updateDiagnosticsText } from "./harness-diagnostics";
import { HarnessHealthTab } from "./HarnessHealthTab";
import { HarnessConnectorsPanel } from "./HarnessConnectorsPanel";
import { FOCUS_HIGHLIGHT_MS, HARNESS_TAB_CLASS, HARNESS_TABS_CLASS, HarnessStatusDot, useWideLayout, type HarnessDetailTab } from "./harness-ui";
import { HarnessModelsPanel, MULTI_PROVIDER_HARNESSES } from "./HarnessModelsPanel";
import { StandaloneDefaultSettings } from "./DefaultModelSettings";
import { HarnessSessionsDialog } from "./HarnessSessionsDialog";
import { IMPORTABLE_AGENTS } from "../../../lib/session-import-agents";
import { SessionImportPanel } from "./SessionImportPanel";

const AUTH_TERMINAL_LIFETIME_MS = 15 * 60_000;
// The first check right after a login terminal exits can fail transiently (the
// daemon's own readiness retry succeeds seconds later), so a login is re-checked
// a few times before the panel reports it did not take.
const AUTH_VERIFY_ATTEMPTS = 4;
const AUTH_VERIFY_RETRY_MS = 1_500;
// Harnesses whose auth probe reports stored credentials as "configured", never "authorized".
const LOCALLY_CONFIRMED_AUTH_AGENTS = new Set(["mimo-code", "minimax-code", "freebuff"]);

function authWorkflowSucceeded(workflow: AuthTerminalWorkflow, status: string | undefined): boolean {
	if (workflow.action === "logout") return status === "unauthorized";
	return status === "authorized" || (status === "configured" && (workflow.action === "setup" || LOCALLY_CONFIRMED_AUTH_AGENTS.has(workflow.agentId) || workflow.agentId === "claude-code"));
}

type AgentAuthStates = Partial<Record<AgentId, AgentAuthState>>;
type AgentAuthProbeResult = Awaited<ReturnType<typeof probeAgentAuth>>;
const AUTH_STATE_RANK = {
	authorized: 0,
	not_applicable: 0,
	unauthorized: 1,
	configured: 2,
	unknown: 2,
} as const;
const INSTALL_STATE_RANK = {
	installed: 0,
	unknown: 1,
	not_installed: 2,
} as const;

export function LocalHarnessContent({ focusAgentId, hostId, search, onDetailChange, startLogin = false, showDiagnostics }: { focusAgentId?: string; hostId?: string; search: string; startLogin?: boolean; showDiagnostics?: HarnessDiagnosticsRequest; onDetailChange?: (open: boolean) => void }) {
	const { i18n, t } = useTranslation();
	const queryClient = useQueryClient();
	const developerMode = useUiStore((state) => state.developerMode);
	const client = clientForSessionHost(hostId);
	const readinessKey = useMemo(() => agentReadinessQueryKeyForHost(hostId), [hostId]);
	const installerKey = useMemo(() => installerQueryKeyForHost(hostId), [hostId]);
	const jobsKey = useMemo(() => installJobsQueryKeyForHost(hostId), [hostId]);
	const authPlansKey = useMemo(() => agentAuthPlansQueryKeyForHost(hostId), [hostId]);
	const shellKey = useMemo(() => shellTerminalsQueryKeyForHost(hostId), [hostId]);
	const { settings } = useSettings(hostId);
	const agentOrder = settings?.agentOrder ?? [];
	const updateAgentOrder = useUpdateAgentOrder(hostId);
	const agents = useAgentReadinessQuery(true, hostId);
	const installers = useQuery(installersQueryOptions(hostId));
	const jobs = useQuery(installJobsQueryOptions(hostId));
	const startHarnessUpdate = useStartHarnessUpdate(hostId);
	const authPlans = useAgentAuthPlans(hostId);
	const startAgentAuth = useStartAgentAuth(hostId);
	const startAgentLogout = useStartAgentAuth(hostId, "logout");
	const startAgentConnect = useStartAgentAuth(hostId, "connect");
	const [logoutRequest, setLogoutRequest] = useState<AgentId | null>(null);
	const [connectRequest, setConnectRequest] = useState<AgentId | null>(null);
	// An update that cannot run alongside open sessions lists the ones it waits for.
	const [inUseSessions, setInUseSessions] = useState<{ agentId: AgentId; inUse: HarnessInUse } | null>(null);
	const [authStates, setAuthStates] = useState<AgentAuthStates>({});
	const [checkingAuth, setCheckingAuth] = useState<AgentId[]>([]);
	// Harnesses whose install or update just succeeded and whose readiness is
	// still being checked again: their job reads as verifying until it answers.
	const [confirmingInstalls, setConfirmingInstalls] = useState<AgentId[]>([]);
	const [authCheckErrors, setAuthCheckErrors] = useState<Partial<Record<AgentId, string>>>({});
	const [actionErrors, setActionErrors] = useState<Partial<Record<AgentId, string>>>({});
	const [selectedMethods, setSelectedMethods] = useState<Partial<Record<AgentId, string>>>({});
	const [expandedDiagnostics, setExpandedDiagnostics] = useState<Partial<Record<AgentId, boolean>>>({});
	const [copiedAgent, setCopiedAgent] = useState<AgentId | null>(null);
	const [authWorkflow, setAuthWorkflow] = useState<AuthTerminalWorkflow | null>(null);
	const [uiLoginAgent, setUiLoginAgent] = useState<AgentId | null>(null);
	const pendingUILogins = useSyncExternalStore(subscribeAgentLogins, pendingAgentLogins);
	const uiLoginAgentRef = useRef<AgentId | null>(null);
	// The harness whose verified sign-in just closed its login panel; its
	// Account tab announces it and takes focus back.
	const [signedInAgent, setSignedInAgent] = useState<AgentId | null>(null);
	// The harness whose override key was removed from AO but could not be
	// withdrawn from this device's environment.
	const [keyWithdrawWarning, setKeyWithdrawWarning] = useState<AgentId | null>(null);
	const refreshEndpoint = useRefreshAfterEndpointChange(hostId);
	const closeUILogin = (signedIn = false) => {
		setSignedInAgent(signedIn ? uiLoginAgentRef.current : null);
		uiLoginAgentRef.current = null;
		setUiLoginAgent(null);
	};
	const authWorkflowRef = useRef<AuthTerminalWorkflow | null>(null);
	const authStartPendingRef = useRef(false);
	const mountedRef = useRef(true);
	authWorkflowRef.current = authWorkflow;
	const activeInstallJobs = useRef(new Set<AgentId>());
	// Post-job readiness confirmations still running, per harness.
	const pendingConfirmations = useRef(new Map<AgentId, number>());
	const expandedFailures = useRef(new Map<AgentId, string>());
	const pendingActions = useRef(new Set<AgentId>());
	const authChecksInFlight = useRef(new Map<AgentId, Promise<AgentAuthProbeResult | undefined>>());
	const [pendingAgentIds, setPendingAgentIds] = useState<Set<AgentId>>(new Set());
	const detailRef = useRef<HTMLDivElement>(null);
	const focusHandledRef = useRef(false);
	const focusPrimaryActionRef = useRef(false);
	const focusDiagnosticsRef = useRef(false);
	// The failure a notice shortcut reported, kept for the update diagnostics until
	// a later attempt supersedes it: one started here, or a new job in the shared query.
	const [noticeError, setNoticeError] = useState<{ agentId: AgentId; error: string; jobStartedAt?: string } | null>(null);
	const currentNoticeError = (agentId: AgentId) => noticeError?.agentId === agentId
		&& (jobMap.get(agentId)?.startedAt ?? undefined) === noticeError.jobStartedAt ? noticeError.error : undefined;
	const highlightTimerRef = useRef<number | null>(null);
	const [highlightedAgentId, setHighlightedAgentId] = useState<AgentId | null>(null);
	// The list opens one harness at a time; its page has Account, Models and Health tabs.
	const [selectedAgentId, setSelectedAgentId] = useState<AgentId | null>(null);
	const [detailTab, setDetailTab] = useState<HarnessDetailTab>("account");
	const selectedAgentRef = useRef<AgentId | null>(null);
	selectedAgentRef.current = selectedAgentId;
	// Opening a page refreshes its models once readiness says it is installed.
	const modelsRefreshPending = useRef<AgentId | null>(null);
	const openDetail = (agentId: AgentId, tab: HarnessDetailTab = "account") => {
		if (uiLoginAgentRef.current && (uiLoginAgentRef.current !== agentId || tab !== "account")) closeUILogin();
		setSignedInAgent(null);
		selectedAgentRef.current = agentId;
		setSelectedAgentId(agentId);
		setDetailTab(tab);
		modelsRefreshPending.current = agentId;
	};
	const closeDetail = () => {
		closeUILogin();
		selectedAgentRef.current = null;
		setSelectedAgentId(null);
	};
	// Errors and login terminals for a harness live on its Account tab. Show
	// them unless the user is looking at a different harness.
	const revealAgent = (agentId: AgentId) => {
		if (selectedAgentRef.current !== null && selectedAgentRef.current !== agentId) return;
		openDetail(agentId);
	};
	// Operation identity is local to jobs started here; restored jobs use neutral copy.
	const [operationAttempts, setOperationAttempts] = useState<Partial<Record<AgentId, OperationAttempt>>>({});
	// The API has no durable update history. Only record verified updates we
	// actually observed here; a restored job/check timestamp is not an update date.
	const [lastUpdatedAt, setLastUpdatedAt] = useState<Partial<Record<AgentId, string>>>({});

	const plans = useMemo(() => new Map(installers.data?.map((plan) => [plan.agentId, plan]) ?? []), [installers.data]);
	const jobMap = useMemo(() => new Map(jobs.data?.map((job) => [job.target, job]) ?? []), [jobs.data]);
	const agentAuthPlans = useMemo(() => new Map(authPlans.data?.map((plan) => [plan.agentId, plan]) ?? []), [authPlans.data]);
	const readinessAgents = useMemo(() => new Map(agents.data?.agents.map((agent) => [agent.id, agent]) ?? []), [agents.data]);
	const installed = useMemo(() => installedAgentIds(agents.data), [agents.data]);
	// Saved provider keys, fetched only while a panel that offers one is open,
	// or while a harness that is not installed is open: its saved keys can
	// only be removed from its page.
	const providerKeys = useProviderKeys(hostId, Boolean(uiLoginAgent && agentAuthPlans.get(uiLoginAgent)?.methods?.some((method) => method.id.startsWith("env_") || method.id === "gemini_api_key"))
		|| Boolean(selectedAgentId && agents.data && !agents.error && !installed.has(selectedAgentId)));
	const invalidateProviderKeys = useInvalidateProviderKeys(hostId);
	const refreshModelsOnOpen = (agentId: AgentId) => {
		if (!installed.has(agentId) || (needsAuthentication(agentId) && !MULTI_PROVIDER_HARNESSES.has(agentId))) return;
		const options = agentModelsQueryOptions(agentId, "", hostId, true);
		// Read the persisted cache first, then refresh without replacing the
		// visible list with a loading state. Concurrent opens share one request.
		void queryClient.fetchQuery({
			queryKey: ["agent-model-revalidation", hostId ?? LOCAL_HOST, agentId, "settings-open"],
			staleTime: 0,
			retry: false,
			queryFn: async () => {
				await queryClient.prefetchQuery(options);
				const catalog = await refreshAgentModels(agentId, "", hostId, true);
				if (catalog) queryClient.setQueryData(options.queryKey, catalog);
				return true;
			},
		}).catch((error: unknown) => {
			queryClient.setQueryData<components["schemas"]["AgentModelsResponse"]>(options.queryKey, (cached) => cached ? {
				...cached,
				refreshError: error instanceof Error ? error.message : t("settings.harness.models.loadFailed"),
			} : cached);
		});
	};
	useEffect(() => {
		const agentId = modelsRefreshPending.current;
		if (!agentId || agentId !== selectedAgentId || !installed.has(agentId)) return;
		modelsRefreshPending.current = null;
		refreshModelsOnOpen(agentId);
	});
	// The page uses the initial installed snapshot immediately, like Install
	// and Login. A full-catalog background refresh must not delay its first
	// version lookup. The app-wide notification has its own readiness gate.
	const advisoryMap = useHarnessUpdates(installed, hostId);
	const operationMethodId = (agentId: AgentId): string => {
		const advisory = queryClient.getQueryData<AgentUpdateAdvisory>(updateAdvisoryQueryKey(agentId, hostId));
		return maintenanceMethodId(advisory);
	};
	const needsAuthentication = (agentId: AgentId): boolean => needsHarnessLogin(agentAuthPlans.get(agentId), readinessAgents.get(agentId)?.authentication.state);
	const normalizedSearch = search.trim().toLowerCase();
	const focused = AGENT_OPTIONS.find((agentId) => agentId === focusAgentId) ?? null;
	const targetAgentId = focused && !installed.has(focused) ? listedAgentId(focused, agents.data?.agents) as AgentId : focused;
	const listed = new Set(withOneOpenCode(AGENT_OPTIONS.map((agentId) => readinessAgents.get(agentId) ?? unknownAgentReadiness(agentId, agentLabel(agentId)))).map((agent) => agent.id));
	const shownAgentIds = AGENT_OPTIONS.filter((agentId) => agentId === targetAgentId || (listed.has(agentId) && agentId !== otherOpenCode(targetAgentId ?? "")));
	const orderRank = agentOrderRank(agentOrder, shownAgentIds);
	const byReadiness = (left: AgentId, right: AgentId) => {
		const leftAgent = readinessAgents.get(left);
		const rightAgent = readinessAgents.get(right);
		const unusedOrder = Number(isUnusedBuiltInAgent(leftAgent)) - Number(isUnusedBuiltInAgent(rightAgent));
		if (unusedOrder !== 0) return unusedOrder;
		const authOrder = AUTH_STATE_RANK[leftAgent?.authentication.state ?? "unknown"]
			- AUTH_STATE_RANK[rightAgent?.authentication.state ?? "unknown"];
		if (authOrder !== 0) return authOrder;
		return INSTALL_STATE_RANK[leftAgent?.installation.state ?? "unknown"]
			- INSTALL_STATE_RANK[rightAgent?.installation.state ?? "unknown"];
	};
	const byAgentOrder = (left: AgentId, right: AgentId) =>
		compareByAgentOrder(left, right, orderRank) || byReadiness(left, right);
	const rows = shownAgentIds
		.filter((agentId) => agentId === targetAgentId || agentId === authWorkflow?.agentId || agentLabel(agentId).toLowerCase().includes(normalizedSearch))
		.sort(byAgentOrder);
	const orderedAgentIds = [...shownAgentIds].sort(byAgentOrder);
	const moveAgent = (agentId: AgentId, direction: -1 | 1) => {
		void updateAgentOrder.update(moveAgentOrder(agentOrder, orderedAgentIds, agentId, direction)).catch(() => undefined);
	};
	const updateAuthState = useCallback((agentId: AgentId, patch: Partial<AgentAuthState>) => {
		setAuthStates((current) => ({
			...current,
			[agentId]: { pending: false, error: null, ...current[agentId], ...patch },
		}));
	}, []);
	const checkAuthRef = useRef<(agentId: AgentId) => Promise<unknown>>(async () => undefined);
	const refreshInstalledAgent = useCallback((agentId: AgentId, { confirmsJob = false }: { confirmsJob?: boolean } = {}) => {
		setActionErrors((current) => ({ ...current, [agentId]: undefined }));
		if (confirmsJob) {
			pendingConfirmations.current.set(agentId, (pendingConfirmations.current.get(agentId) ?? 0) + 1);
			setConfirmingInstalls((current) => current.includes(agentId) ? current : [...current, agentId]);
		}
		void checkAuthRef.current(agentId).then((confirmed) => {
			if (!confirmsJob) return;
			// Checks for one harness queue behind each other: only the last to
			// settle, holding the newest readiness, ends Verifying.
			const remaining = (pendingConfirmations.current.get(agentId) ?? 1) - 1;
			if (remaining > 0) {
				pendingConfirmations.current.set(agentId, remaining);
				return;
			}
			pendingConfirmations.current.delete(agentId);
			setConfirmingInstalls((current) => current.filter((id) => id !== agentId));
			// A failed readiness refresh confirms nothing: no Done, and the row
			// reports the check so it can be run again. A job that succeeded but
			// still reads not installed says why, beside the retry.
			const installation = queryClient.getQueryData<AgentReadiness>(readinessKey)?.agents.find((agent) => agent.id === agentId)?.installation;
			const error = confirmed === undefined ? t("settings.harness.health.checkFailed")
				: installation?.state === "not_installed" ? installation.reason || t("settings.harness.verifyFailed", { agent: agentLabel(agentId) })
				: undefined;
			if (error) setActionErrors((current) => ({ ...current, [agentId]: error }));
		}).finally(async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: updateAdvisoryQueryKey(agentId, hostId) }),
				queryClient.invalidateQueries({ queryKey: installerKey }),
				queryClient.invalidateQueries({ queryKey: authPlansKey }),
				invalidateAgentModelCatalogs(queryClient, agentId, hostId),
			]);
		});
	}, [authPlansKey, hostId, installerKey, queryClient, readinessKey, t]);

	useEffect(() => {
		let active = true;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		const invalidateHarnessQueries = () => Promise.all([
			queryClient.invalidateQueries({ queryKey: readinessKey }),
			queryClient.invalidateQueries({ queryKey: installerKey }),
			queryClient.invalidateQueries({ queryKey: jobsKey }),
			queryClient.invalidateQueries({ queryKey: authPlansKey }),
		]);
		// Page-open refresh stays silent, but a failed refresh must not leave
		// stale or unknown readiness in place: fall back to ensure, and re-fetch
		// the readiness snapshot if that fails too.
		const recoverReadiness = async () => {
			try {
				const readiness = await ensureAgentReadiness([], "display", hostId);
				if (active) cacheAgentReadiness(queryClient, readiness, hostId);
				return true;
			} catch {
				if (active) await queryClient.invalidateQueries({ queryKey: readinessKey });
				return false;
			}
		};
		const refresh = async () => {
			let complete = false;
			try {
				const { error } = await client.POST("/api/v1/agents/refresh");
				if (!active) return;
				complete = error ? await recoverReadiness() : true;
				if (complete) await invalidateHarnessQueries();
			} catch {
				if (active) complete = await recoverReadiness();
			}
			if (!active) return;
			if (complete) {
				// Revalidate after readiness without clearing the previous result.
				void queryClient.invalidateQueries({ queryKey: ["agent-update-advisory", hostId ?? LOCAL_HOST] });
			} else retryTimer = setTimeout(() => void refresh(), 30_000);
		};
		void refresh();
		return () => { active = false; clearTimeout(retryTimer); };
	}, [authPlansKey, client, hostId, installerKey, jobsKey, queryClient, readinessKey]);
	useEffect(() => {
		if (focusHandledRef.current || !targetAgentId) return;
		if (agents.isPending || installers.isPending || jobs.isPending || authPlans.isPending) return;
		focusHandledRef.current = true;
		// A failed update notice lands here: open the update diagnostics under
		// the Account tab's update row, ready to copy. They show that attempt's
		// job; a failure with no job of its own, or one whose job has since been
		// replaced, shows the error the notice showed instead.
		const targetJob = jobMap.get(targetAgentId);
		const jobMatches = Boolean(showDiagnostics?.jobStartedAt && targetJob?.startedAt === showDiagnostics.jobStartedAt && describe(targetAgentId).hasDiagnostics);
		if (showDiagnostics?.error && !jobMatches) setNoticeError({ agentId: targetAgentId, error: showDiagnostics.error, jobStartedAt: targetJob?.startedAt ?? undefined });
		if (jobMatches || showDiagnostics?.error) {
			focusDiagnosticsRef.current = true;
			setExpandedDiagnostics((current) => ({ ...current, [targetAgentId]: true }));
		} else {
			focusPrimaryActionRef.current = true;
		}
		openDetail(targetAgentId);
		setHighlightedAgentId(targetAgentId);
		highlightTimerRef.current = window.setTimeout(() => setHighlightedAgentId(null), FOCUS_HIGHLIGHT_MS);
	}, [agents.isPending, authPlans.isPending, installers.isPending, jobs.isPending, showDiagnostics, targetAgentId]);

	useEffect(() => {
		if (!focusPrimaryActionRef.current || !selectedAgentId) return;
		const detail = detailRef.current;
		if (!detail) return;
		focusPrimaryActionRef.current = false;
		// No scrollIntoView: the open page always fills the dialog, whose body does not
		// scroll, and scrolling it anyway shifts the page up with no way back.
		const primaryAction = detail.querySelector<HTMLElement>("[data-harness-primary-action]:not(:disabled)");
		(primaryAction ?? detail.querySelector<HTMLElement>("[role=tab][data-state=active]"))?.focus({ preventScroll: true });
	}, [selectedAgentId]);

	// Keyed on the expansion too: a wide layout may already show this harness,
	// so opening it again does not change the selection.
	useEffect(() => {
		if (!focusDiagnosticsRef.current) return;
		const diagnostics = detailRef.current?.querySelector<HTMLElement>("[data-harness-diagnostics]");
		if (!diagnostics) return;
		focusDiagnosticsRef.current = false;
		diagnostics.querySelector<HTMLElement>("[data-harness-copy-diagnostics]")?.focus({ preventScroll: true });
		// Scroll only the tab's own scroller, for the same reason as above.
		const scroller = diagnostics.closest<HTMLElement>("[role=tabpanel]");
		if (!scroller) return;
		const reveal = () => { scroller.scrollTop += diagnostics.getBoundingClientRect().top - scroller.getBoundingClientRect().top; };
		reveal();
		// The page can still switch to the side-by-side layout after this runs,
		// which resizes the scroller and resets its position; keep revealing briefly.
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(reveal);
		observer.observe(scroller);
		const stop = window.setTimeout(() => observer.disconnect(), 1_000);
		return () => { window.clearTimeout(stop); observer.disconnect(); };
	}, [expandedDiagnostics, selectedAgentId]);

	// Wide layouts keep the list beside the open harness; narrow ones swap between them.
	const layoutRef = useRef<HTMLDivElement>(null);
	const split = useWideLayout(layoutRef);
	useEffect(() => {
		if (!split || selectedAgentRef.current !== null || rows.length === 0) return;
		openDetail(rows[0]);
	});
	useEffect(() => {
		onDetailChange?.(selectedAgentId !== null && !split);
	}, [onDetailChange, selectedAgentId, split]);
	useEffect(() => () => onDetailChange?.(false), [onDetailChange]);

	useEffect(() => () => {
		if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
	}, []);

	const cliLoginOnOwnRow = useCallback((agentId: AgentId) => !hostId && agentAccountProviderFor(agentId) !== null
		&& followsSavedAccount(queryClient.getQueryData<AgentReadiness>(readinessKey)?.agents.find((agent) => agent.id === agentId)), [hostId, queryClient, readinessKey]);

	// A "Log in" shortcut elsewhere (the task composer's model error) lands here
	// and starts the same login flow the row's own button would, exactly once.
	const startAuthRef = useRef<(agentId: AgentId) => Promise<boolean>>(async () => false);
	const autoLoginHandledRef = useRef(false);
	useEffect(() => {
		if (!startLogin || autoLoginHandledRef.current || !targetAgentId) return;
		if (agents.isPending || authPlans.isPending) return;
		autoLoginHandledRef.current = true;
		const plan = agentAuthPlans.get(targetAgentId);
		if (!plan || !plan.available || plan.action === "instructions") return;
		// New tasks start on a saved account: the CLI's own login would not fix
		// them, so the page opens on the accounts list instead.
		if (cliLoginOnOwnRow(targetAgentId)) return;
		void startAuthRef.current(targetAgentId);
	}, [agentAuthPlans, agents.isPending, authPlans.isPending, cliLoginOnOwnRow, startLogin, targetAgentId]);

	useEffect(() => {
		for (const job of jobs.data ?? []) {
			const agentId = job.target as AgentId;
			if (isActiveInstallJob(job)) {
				activeInstallJobs.current.add(agentId);
				continue;
			}
			const completedWhileMounted = activeInstallJobs.current.delete(agentId);
			if (job.status !== "succeeded" || !completedWhileMounted) continue;
			refreshInstalledAgent(agentId, { confirmsJob: true });
		}
	}, [jobs.data, refreshInstalledAgent]);

	useEffect(() => {
		for (const job of jobs.data ?? []) {
			const agentId = job.target as AgentId;
			const attempt = operationAttempts[agentId];
			if (!attempt?.startedAt || attempt.startedAt !== job.startedAt) continue;
			if (isActiveInstallJob(job)) expandedFailures.current.delete(agentId);
			if (isFailedInstallJob(job) && expandedFailures.current.get(agentId) !== attempt.startedAt) {
				expandedFailures.current.set(agentId, attempt.startedAt);
				if (!authWorkflowRef.current || authWorkflowRef.current.agentId === agentId) revealAgent(agentId);
			}
			if (job.status !== "succeeded") continue;
			if (attempt.operation === "update") {
				if (job.finishedAt && Number.isFinite(Date.parse(job.finishedAt))) {
					setLastUpdatedAt((current) => current[agentId] === job.finishedAt ? current : { ...current, [agentId]: job.finishedAt! });
				}
			} else {
				setLastUpdatedAt((current) => current[agentId] === undefined ? current : { ...current, [agentId]: undefined });
			}
		}
	}, [jobs.data, operationAttempts]);

	// Collapse a failed install's diagnostics once the harness becomes installed.
	// A harness that was already installed keeps them open: its failure was an update.
	const observedInstalled = useRef<Set<AgentId> | null>(null);
	useEffect(() => {
		if (!agents.data) return;
		const previous = observedInstalled.current;
		observedInstalled.current = installed;
		if (!previous) return;
		setExpandedDiagnostics((current) => {
			let changed = false;
			const next = { ...current };
			for (const agentId of installed) {
				if (!previous.has(agentId) && next[agentId]) {
					delete next[agentId];
					changed = true;
				}
			}
			return changed ? next : current;
		});
	}, [agents.data, installed]);

	const updateJob = (job: InstallJob) => {
		setActionErrors((current) => ({ ...current, [job.target as AgentId]: undefined }));
		queryClient.setQueryData<InstallJob[]>(jobsKey, (current) => upsertInstallJob(current, job));
	};

	const beginAction = (agentId: AgentId): boolean => {
		if (pendingActions.current.has(agentId)) return false;
		pendingActions.current.add(agentId);
		setPendingAgentIds(new Set(pendingActions.current));
		setNoticeError((current) => current?.agentId === agentId ? null : current);
		return true;
	};

	const endAction = (agentId: AgentId) => {
		pendingActions.current.delete(agentId);
		setPendingAgentIds(new Set(pendingActions.current));
	};

	const authWorkflowBlocks = (agentId: AgentId) => authWorkflowRef.current?.agentId === agentId && authWorkflowRef.current.phase !== "finished";

	const startAgentOperation = async (agentId: AgentId, method: string, operation: AgentOperation): Promise<boolean> => {
		if (isActiveInstallJob(queryClient.getQueryData<InstallJob[]>(jobsKey)?.find((job) => job.target === agentId))
			|| uiLoginAgentRef.current === agentId || isAgentLoginPending(agentId, hostId)
			|| authWorkflowBlocks(agentId) || authStartPendingRef.current) return false;
		if (operation === "update" && (!installed.has(agentId)
			|| operationMethodId(agentId) !== method
			|| !supportsUpdate(plans.get(agentId)?.methods.find((candidate) => candidate.id === method)))) return false;
		if (operation === "update" && (needsAuthentication(agentId) || authPlans.isPending || authPlans.isError)) return false;
		if (!beginAction(agentId)) return false;
		if (operation === "install") void captureRendererEvent("ao.agents.install_clicked", { agent: agentId });
		setOperationAttempts((current) => ({ ...current, [agentId]: { operation } }));
		setActionErrors((current) => ({ ...current, [agentId]: undefined }));
		const fail = (message: string) => {
			setActionErrors((current) => ({ ...current, [agentId]: message }));
			revealAgent(agentId);
			return false;
		};
		try {
			let data: InstallJob;
			if (operation === "update") {
				const result = await startHarnessUpdate({
					agentId,
					methodId: method,
					canStart: () => mountedRef.current && uiLoginAgentRef.current !== agentId && !isAgentLoginPending(agentId, hostId),
				});
				// Sessions are not a failure to retry: show what to end.
				if (result.inUse) {
					setInUseSessions({ agentId, inUse: result.inUse });
					return false;
				}
				if (result.error) return fail(result.error);
				if (!result.job) return false;
				data = result.job;
			} else {
				const response = await trackInstallRequest(client.POST("/api/v1/agents/{agent}/install", {
					params: { path: { agent: agentId } },
					body: { method, operation },
				}));
				if (response.error || !response.data) return fail(apiErrorMessage(response.error, t("settings.harness.startFailed")));
				data = response.data;
			}
			setOperationAttempts((current) => ({ ...current, [agentId]: { operation, startedAt: data.startedAt } }));
			updateJob(data);
			if (data.status === "succeeded") refreshInstalledAgent(agentId, { confirmsJob: true });
			return true;
		} catch (error) {
			return fail(error instanceof Error ? error.message : t("settings.harness.startFailed"));
		} finally {
			endAction(agentId);
		}
	};

	const requestUpdate = (agentId: AgentId) => {
		if (!installed.has(agentId) || pendingActions.current.has(agentId) || isActiveInstallJob(jobMap.get(agentId))
			|| uiLoginAgentRef.current === agentId || isAgentLoginPending(agentId, hostId)
			|| authWorkflowBlocks(agentId) || authStartPendingRef.current) return;
		const methods = plans.get(agentId)?.methods ?? [];
		const method = operationMethodId(agentId);
		if (!method || !supportsUpdate(methods.find((candidate) => candidate.id === method))) return;
		setActionErrors((current) => ({ ...current, [agentId]: undefined }));
		const inUse = advisoryInUse(queryClient.getQueryData<AgentUpdateAdvisory>(updateAdvisoryQueryKey(agentId, hostId)));
		if (inUse) { setInUseSessions({ agentId, inUse }); return; }
		void startAgentOperation(agentId, method, "update");
	};

	const verifyInstall = async (agentId: AgentId) => {
		if (!beginAction(agentId)) return;
		setActionErrors((current) => ({ ...current, [agentId]: undefined }));
		try {
			const { data, error } = await client.POST("/api/v1/agents/{agent}/verify", {
				params: { path: { agent: agentId } },
			});
			if (error || !data) {
				setActionErrors((current) => ({ ...current, [agentId]: apiErrorMessage(error, t("settings.harness.verifyFailed", { agent: agentLabel(agentId) })) }));
				return;
			}
			updateJob(data);
			if (data.status === "succeeded") refreshInstalledAgent(agentId, { confirmsJob: true });
		} finally {
			endAction(agentId);
		}
	};

	/** Diagnostics plus the machine they were taken on. */
	const copyDiagnostics = async (agentId: AgentId, job: InstallJob | undefined) => {
		const machine = await machineText(queryClient, hostId ? client : undefined);
		// A notice failure the job does not describe replaces the job's own diagnostics.
		const noticeFailure = currentNoticeError(agentId);
		const failure = noticeFailure ? updateDiagnosticsText(agentId, noticeFailure) : job ? diagnosticsText(agentId, job) : "";
		await copyText(agentId, [failure, healthReport(describe(agentId)), machine].filter(Boolean).join("\n\n"));
	};

	const copyText = async (agentId: AgentId, text: string) => {
		await aoBridge.clipboard.writeText(text);
		setCopiedAgent(agentId);
		window.setTimeout(() => setCopiedAgent((current) => (current === agentId ? null : current)), 1_500);
	};

	const startAuth = async (agentId: AgentId, action: AgentAuthAction = "login", terminal = false): Promise<boolean> => {
		if (authWorkflowRef.current || uiLoginAgentRef.current || isAgentLoginPending(agentId, hostId) || authStartPendingRef.current || pendingActions.current.has(agentId) || isActiveInstallJob(jobMap.get(agentId))) return false;
		if (action === "logout" && !agentAuthPlans.get(agentId)?.logoutCommand) return false;
		const authPlan = agentAuthPlans.get(agentId);
		// Any new login or logout ends the last sign-in's announcement.
		setSignedInAgent(null);
		setKeyWithdrawWarning(null);
		// Any plan with inline methods opens the Account login panel; a plan
		// without methods falls back to its terminal or documentation flow.
		if (action === "login" && !terminal && authPlan?.methods?.length) {
			uiLoginAgentRef.current = agentId;
			setUiLoginAgent(agentId);
			return true;
		}
		authStartPendingRef.current = true;
		updateAuthState(agentId, { pending: true, error: null });
		try {
			const plan = agentAuthPlans.get(agentId);
			if (action === "login" && plan?.launchMode === "documentation") {
				await aoBridge.app.openExternal(plan.documentationUrl);
				return true;
			}
			const result = await { login: startAgentAuth, logout: startAgentLogout, connect: startAgentConnect }[action].mutateAsync(agentId);
			if (!mountedRef.current) {
				await closeAuthTerminal(result.terminal.handleId, hostId);
				queryClient.setQueryData<ShellTerminal[]>(shellKey, (current) => current?.filter((terminal) => terminal.handleId !== result.terminal.handleId));
				void queryClient.invalidateQueries({ queryKey: shellKey });
				return false;
			}
			const workflow: AuthTerminalWorkflow = {
				agentId,
				action: result.action,
				terminal: result.terminal,
				guidance: result.guidance ?? "",
				terminalInput: result.terminalInput,
				phase: "running",
				startedAt: Date.now(),
			};
			authWorkflowRef.current = workflow;
			setAuthWorkflow(workflow);
			revealAgent(agentId);
			void queryClient.invalidateQueries({ queryKey: shellKey });
			return true;
		} catch (error) {
			if (mountedRef.current) updateAuthState(agentId, { error: error instanceof Error ? error.message : t("settings.harness.authFailed") });
			return false;
		} finally {
			authStartPendingRef.current = false;
			if (mountedRef.current) updateAuthState(agentId, { pending: false });
		}
	};

	startAuthRef.current = startAuth;

	const checkAuth = useCallback(async (
		agentId: AgentId,
		{ fresh = false }: { fresh?: boolean } = {},
	): Promise<AgentAuthProbeResult | undefined> => {
		const existing = authChecksInFlight.current.get(agentId);
		if (existing && !fresh) return existing;
		setCheckingAuth((current) => current.includes(agentId) ? current : [...current, agentId]);
		const check = (async () => {
			if (existing) await existing;
			try {
				const result = await probeAgentAuth(agentId, hostId);
				// The probe also makes the daemon rediscover this agent's model
				// catalogs; drop the renderer's copies so a stale login error in
				// an open composer or picker clears without a manual refresh.
				void invalidateAgentModelCatalogs(queryClient, agentId, hostId);
				const readiness = await ensureAgentReadiness([agentId], "display", hostId);
				cacheAgentReadiness(queryClient, readiness, hostId);
				setAuthCheckErrors((current) => ({ ...current, [agentId]: undefined }));
				return result;
			} catch (error) {
				const reason = error instanceof AgentCheckError ? error.message : "Authentication verification request could not complete. Check the selected host connection and try again.";
				setAuthCheckErrors((current) => ({ ...current, [agentId]: `${new Date().toISOString()} · ${reason}` }));
				return undefined;
			}
		})();
		authChecksInFlight.current.set(agentId, check);
		const finishCheck = () => {
			if (authChecksInFlight.current.get(agentId) === check) {
				authChecksInFlight.current.delete(agentId);
				setCheckingAuth((current) => current.filter((id) => id !== agentId));
			}
		};
		void check.then(finishCheck, finishCheck);
		return check;
	}, [hostId, queryClient]);

	checkAuthRef.current = (agentId) => checkAuth(agentId, { fresh: true });

	// Reads the accounts again, so the CLI login's row shows a sign-in that just
	// changed, and returns whether the CLI is logged in by any method, an API
	// key included.
	const refreshCliLogin = useCallback(async (agentId: AgentId): Promise<boolean | undefined> => {
		const provider = agentAccountProviderFor(agentId);
		if (agentId === "grok") void refreshAgentAccounts(queryClient, hostId).catch(() => undefined);
		if (!provider) return undefined;
		const accounts = await refreshAgentAccounts(queryClient, hostId).catch(() => undefined);
		if (!accounts) return undefined;
		return accounts.find((account) => account.provider === provider && account.device)?.loggedIn;
	}, [hostId, queryClient]);

	// The computer's own login for this agent, as the saved-accounts list names it:
	// a chat waiting on another account is not fixed by the CLI's login.
	const cliAccountId = useCallback(async (agentId: AgentId): Promise<string | undefined> => {
		const provider = hostId ? null : agentAccountProviderFor(agentId);
		if (!provider) return undefined;
		const accounts = queryClient.getQueryData<Awaited<ReturnType<typeof fetchAgentAccounts>>>(agentAccountsQueryKeyFor())
			?? await fetchAgentAccounts().catch(() => undefined);
		return accounts?.find((account) => account.provider === provider && account.device)?.id;
	}, [hostId, queryClient]);

	const verifyAuthWorkflow = useCallback(async (workflow: AuthTerminalWorkflow, attempts: number, options: { clearedKeyName?: string; reasonOverride?: string } = {}) => {
		if (!mountedRef.current) return;
		authWorkflowRef.current = { ...workflow, phase: "verifying", reason: undefined, overrideKey: undefined };
		setAuthWorkflow(authWorkflowRef.current);
		if (workflow.action === "connect") {
			let connected = false;
			for (let attempt = 0; attempt < AUTH_VERIFY_ATTEMPTS && !connected; attempt++) {
				if (attempt) await new Promise((resolve) => window.setTimeout(resolve, AUTH_VERIFY_RETRY_MS));
				if (authWorkflowRef.current?.terminal.handleId !== workflow.terminal.handleId) return;
				const checked = await checkAuth(workflow.agentId, { fresh: true });
				const readiness = queryClient.getQueryData<AgentReadiness>(readinessKey);
				const agent = readiness?.agents.find((candidate) => candidate.id === workflow.agentId);
				connected = checked?.agent?.authStatus === "authorized" && agent?.authentication.freshness === "fresh" && reportsAuthDiagnostic(agent, "perplexity_connected");
			}
			setAuthWorkflow((current) => current?.terminal.handleId === workflow.terminal.handleId ? {
				...current, phase: "finished", reason: t(connected ? "settings.harness.perplexityConnectDone" : "settings.harness.perplexityConnectUnconfirmed"),
			} : current);
			return;
		}
		const signingIn = workflow.action !== "logout";
		const ownRow = cliLoginOnOwnRow(workflow.agentId);
		let cliLoggedIn: boolean | undefined;
		const completed = async (candidate: AgentAuthProbeResult | undefined) => {
			if (ownRow) {
				cliLoggedIn = await refreshCliLogin(workflow.agentId);
				return cliLoggedIn === signingIn;
			}
			return authWorkflowSucceeded(workflow, candidate?.agent?.authStatus);
		};
		let result = await checkAuth(workflow.agentId, { fresh: true });
		let done = await completed(result);
		for (let attempt = 1; attempt < attempts && !done; attempt++) {
			await new Promise((resolve) => window.setTimeout(resolve, AUTH_VERIFY_RETRY_MS));
			if (authWorkflowRef.current?.terminal.handleId !== workflow.terminal.handleId) return;
			result = await checkAuth(workflow.agentId, { fresh: true });
			done = await completed(result);
		}
		if (authWorkflowRef.current?.terminal.handleId !== workflow.terminal.handleId) return;
		const signedOut = ownRow ? cliLoggedIn === false : result?.agent?.authStatus === "unauthorized";
		if (done) {
			if (!ownRow) void refreshCliLogin(workflow.agentId);
			try {
				await closeAuthTerminal(workflow.terminal.handleId, hostId);
			} catch (error) {
				setAuthWorkflow((current) => current?.terminal.handleId === workflow.terminal.handleId ? { ...current, phase: "cleanup_failed", reason: error instanceof Error ? error.message : t("settings.harness.authFailed") } : current);
				return;
			}
			authWorkflowRef.current = null;
			setAuthWorkflow(null);
			void queryClient.invalidateQueries({ queryKey: shellKey });
			// A chat turn that sent the user here to log in gets them back.
			if (signingIn) useUiStore.getState().completeLoginReturn(workflow.agentId, hostId, await cliAccountId(workflow.agentId));
			return;
		}
		const clearedKeyName = options.clearedKeyName;
		const authAccount = queryClient.getQueryData<AgentReadiness>(readinessKey)?.agents
			.find((agent) => agent.id === workflow.agentId)?.authentication.account;
		const activeEnvKey = authAccount?.sourceKind === "environment" ? authAccount.source?.trim() : undefined;
		let storedKey: ProviderKey | undefined;
		if (signingIn && result?.agent?.authStatus === "configured" && activeEnvKey) {
			const keys = await queryClient.fetchQuery({
				queryKey: providerKeysQueryKey(hostId),
				queryFn: () => fetchProviderKeys(hostId),
				staleTime: 0,
			}).catch(() => undefined);
			if (authWorkflowRef.current?.terminal.handleId !== workflow.terminal.handleId) return;
			// Only offer one-click removal when the probe evidenced this exact
			// environment variable, AO holds a revision-bound copy, and no other
			// harness shares it.
			storedKey = keys?.find((key) =>
				key.configured
				&& Boolean(key.revision)
				&& key.name === activeEnvKey
				&& key.agents.length === 1
				&& key.agents[0] === workflow.agentId,
			);
		}
		const overrideKey = storedKey?.revision
			? { name: storedKey.name, clearable: true, revision: storedKey.revision }
			: clearedKeyName && result?.agent?.authStatus === "configured" && activeEnvKey === clearedKeyName
				? { name: clearedKeyName, clearable: false }
				: undefined;
		setAuthWorkflow((current) => current?.terminal.handleId === workflow.terminal.handleId ? {
			...current,
			phase: signedOut ? "unauthorized" : "unverified",
			overrideKey,
			reason: !signingIn ? t("settings.harness.logoutUnverified")
				: signedOut ? t("settings.harness.notLoggedIn")
					: options.reasonOverride ? options.reasonOverride
						: overrideKey ? t(overrideKey.clearable ? "settings.harness.overrideKeyStored" : "settings.harness.overrideKeyEnv", { name: overrideKey.name })
							: t("settings.harness.loginUnknown"),
		} : current);
	}, [checkAuth, cliAccountId, cliLoginOnOwnRow, hostId, queryClient, readinessKey, refreshCliLogin, shellKey, t]);
	const finishAuth = useCallback(async (workflow: AuthTerminalWorkflow) => {
		if (authWorkflowRef.current?.terminal.handleId !== workflow.terminal.handleId || authWorkflowRef.current.phase !== "running") return;
		await verifyAuthWorkflow(workflow, AUTH_VERIFY_ATTEMPTS);
	}, [verifyAuthWorkflow]);

	const clearOverrideAndRecheck = useCallback(async (workflow: AuthTerminalWorkflow) => {
		const key = workflow.overrideKey;
		if (!mountedRef.current || !key?.clearable || !key.revision || authWorkflowRef.current?.terminal.handleId !== workflow.terminal.handleId) return;
		try {
			const result = await removeProviderKey(key.name, hostId, key.revision);
			if (!mountedRef.current) return;
			// Shown outside the terminal panel, so it stays even when the recheck
			// succeeds and closes the panel.
			if (result.withdrawFailed) setKeyWithdrawWarning(workflow.agentId);
			await invalidateProviderKeys();
			if (!mountedRef.current) return;
			const current = authWorkflowRef.current;
			if (current?.terminal.handleId !== workflow.terminal.handleId || current.phase !== "unverified") return;
			await verifyAuthWorkflow(workflow, 1, { clearedKeyName: key.name });
		} catch (error) {
			if (!mountedRef.current) return;
			if (apiErrorCode(error) === "PROVIDER_KEY_CHANGED") {
				await invalidateProviderKeys();
				if (!mountedRef.current) return;
				const current = authWorkflowRef.current;
				if (current?.terminal.handleId !== workflow.terminal.handleId || current.phase !== "unverified") return;
				await verifyAuthWorkflow(workflow, 1, {
					reasonOverride: error instanceof Error ? error.message : undefined,
				});
				return;
			}
			setAuthWorkflow((current) => current?.terminal.handleId === workflow.terminal.handleId ? {
				...current,
				reason: error instanceof Error ? error.message : t("settings.harness.authFailed"),
			} : current);
		}
	}, [hostId, invalidateProviderKeys, t, verifyAuthWorkflow]);

	const closeAuth = useCallback(async (workflow: AuthTerminalWorkflow): Promise<boolean> => {
		if (authWorkflowRef.current?.terminal.handleId !== workflow.terminal.handleId) return false;
		setAuthWorkflow((current) => current?.terminal.handleId === workflow.terminal.handleId ? { ...current, phase: "closing", reason: undefined } : current);
		try {
			await closeAuthTerminal(workflow.terminal.handleId, hostId);
			void queryClient.invalidateQueries({ queryKey: shellKey });
			await checkAuth(workflow.agentId, { fresh: true });
			if (authWorkflowRef.current?.terminal.handleId === workflow.terminal.handleId) {
				authWorkflowRef.current = null;
				setAuthWorkflow(null);
			}
			return true;
		} catch (error) {
			setAuthWorkflow((current) => current?.terminal.handleId === workflow.terminal.handleId ? { ...current, phase: "cleanup_failed", reason: error instanceof Error ? error.message : t("settings.harness.authFailed") } : current);
			return false;
		}
	}, [checkAuth, hostId, queryClient, shellKey, t]);

	// A login the panel could not confirm may still have taken: the daemon keeps
	// re-checking readiness. Once the harness reads as logged in, close the panel
	// instead of leaving a stale "signed out" terminal on screen.
	useEffect(() => {
		if (!authWorkflow || (authWorkflow.phase !== "unauthorized" && authWorkflow.phase !== "unverified")) return;
		if (cliLoginOnOwnRow(authWorkflow.agentId)) return;
		if (authWorkflowSucceeded(authWorkflow, readinessAgents.get(authWorkflow.agentId)?.authentication.state)) void closeAuth(authWorkflow);
	}, [authWorkflow, readinessAgents, closeAuth, cliLoginOnOwnRow]);

	useEffect(() => {
		if (!authWorkflow || authWorkflow.phase !== "running") return;
		const handleId = authWorkflow.terminal.handleId;
		const remaining = Math.max(0, AUTH_TERMINAL_LIFETIME_MS - (Date.now() - authWorkflow.startedAt));
		const timeout = window.setTimeout(async () => {
			if (authWorkflowRef.current?.terminal.handleId !== handleId) return;
			setAuthWorkflow((current) => current?.terminal.handleId === handleId ? { ...current, phase: "closing", reason: undefined } : current);
			try {
				await closeAuthTerminal(handleId, hostId);
				setAuthWorkflow((current) => current?.terminal.handleId === handleId ? { ...current, phase: "timed_out", reason: t("settings.harness.authTimedOut") } : current);
				void queryClient.invalidateQueries({ queryKey: shellKey });
				await checkAuth(authWorkflow.agentId, { fresh: true });
			} catch (error) {
				setAuthWorkflow((current) => current?.terminal.handleId === handleId ? { ...current, phase: "cleanup_failed", reason: error instanceof Error ? error.message : t("settings.harness.authFailed") } : current);
			}
		}, remaining);
		return () => window.clearTimeout(timeout);
	}, [authWorkflow, checkAuth, hostId, queryClient, shellKey, t]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			const workflow = authWorkflowRef.current;
			// Clearing ownership stops any in-flight recheck from acting after unmount.
			authWorkflowRef.current = null;
			if (workflow) void closeAuthTerminal(workflow.terminal.handleId, hostId).catch(() => undefined);
		};
	}, [hostId]);

	// A job that succeeded stays verifying until readiness answers again, so
	// Done never sits beside an installation state from before the install.
	const displayedJob = (agentId: AgentId): InstallJob | undefined => {
		const job = jobMap.get(agentId);
		return job?.status === "succeeded" && confirmingInstalls.includes(agentId) ? { ...job, status: "verifying" } : job;
	};
	const describe = (agentId: AgentId) => describeHarness({
		agentId,
		t,
		language: i18n.resolvedLanguage ?? "en",
		plan: plans.get(agentId),
		job: displayedJob(agentId),
		installed: installed.has(agentId),
		selectedMethodId: selectedMethods[agentId],
		advisoryQuery: advisoryMap.get(agentId),
		pending: pendingAgentIds.has(agentId),
		actionError: actionErrors[agentId],
		attempt: operationAttempts[agentId],
		readinessAgent: readinessAgents.get(agentId),
		readinessPending: agents.isPending,
		readinessFailed: Boolean(agents.error),
		authPlan: agentAuthPlans.get(agentId),
		authPlansPending: authPlans.isPending,
		authPlansFailed: authPlans.isError,
		authState: { error: authStates[agentId]?.error ?? null, pending: Boolean(authStates[agentId]?.pending || uiLoginAgent === agentId || pendingUILogins.has(agentLoginKey(agentId, hostId))) },
		authWorkflow: authWorkflow?.agentId === agentId ? authWorkflow : null,
		authCheckFailed: Boolean(authCheckErrors[agentId]),
		updatedAt: lastUpdatedAt[agentId],
	});
	const healthReport = (details: HarnessDetails) => healthText(details, { hostId, authCheckError: authCheckErrors[details.agentId], t });

	const accountTab = (details: HarnessDetails) => {
		const { agentId, rowAuthWorkflow } = details;
		const authPlan = agentAuthPlans.get(agentId);
		const documentationOnly = authPlan?.launchMode === "documentation";
		// Signing the computer's own login in (again) offers the custom base URL
		// too, as adding an account does: it is the harness's, not an account's.
		const customEndpoint = details.isInstalled ? authPlan?.customEndpoint : undefined;
		return <HarnessAccountTab
			details={details}
			hostId={hostId}
			loginPanel={uiLoginAgent === agentId ? <HarnessLoginPanel
				key={agentId}
				agentId={agentId}
				methods={authPlan?.methods ?? []}
				hostId={hostId}
				providerKeys={providerKeys.data}
				providerKeysError={providerKeys.isError ? providerKeys.error.message : undefined}
				onRetryProviderKeys={() => void providerKeys.refetch()}
				onProviderKeysChanged={() => void invalidateProviderKeys()}
				onClose={closeUILogin}
				onTerminal={documentationOnly ? undefined : async () => { closeUILogin(); await startAuth(agentId, "login", true); }}
				documentationUrl={documentationOnly && authPlan?.documentationUrl ? authPlan.documentationUrl : undefined}
				endpoint={customEndpoint ? {
					status: customEndpoint,
					onChanged: async () => {
						// A save that lands after the user opened another harness's sign-in leaves that one open.
						if (uiLoginAgentRef.current === agentId) closeUILogin();
						await refreshEndpoint(agentId);
					},
				} : undefined}
				onVerify={async (methodId) => {
					if (methodId.startsWith("env_")) {
						// A saved key proves local configuration, never provider acceptance.
						await checkAuth(agentId, { fresh: true }).catch(() => undefined);
						return "configured";
					}
					for (let attempt = 0; attempt < AUTH_VERIFY_ATTEMPTS; attempt++) {
						if (attempt) await new Promise((resolve) => window.setTimeout(resolve, AUTH_VERIFY_RETRY_MS));
						if (!mountedRef.current || uiLoginAgentRef.current !== agentId) return false;
						const result = await checkAuth(agentId, { fresh: true });
						const cliLoggedIn = await refreshCliLogin(agentId);
						if (cliLoginOnOwnRow(agentId) ? cliLoggedIn === true : result?.agent?.authStatus === "authorized") {
							// A chat turn that sent the user here to log in gets them back.
							useUiStore.getState().completeLoginReturn(agentId, hostId, await cliAccountId(agentId));
							return true;
						}
						// A saved key, or a native sign-in whose harness can only report
						// its own credentials as present (Gemini, Hermes, MiMo Code),
						// counts as configured, never as verified.
						if (agentAuthPlans.get(agentId)?.methods?.some((method) => method.id === methodId && (method.secret || method.id === "native")) && result?.agent?.authStatus === "configured") return "configured";
					}
					return false;
				}}
			/> : undefined}
			savedKeys={!details.isInstalled && !details.installationPending ? <HarnessSavedKeys
				key={agentId}
				agentId={agentId}
				hostId={hostId}
				providerKeys={providerKeys.data}
				onProviderKeysChanged={() => void invalidateProviderKeys()}
			/> : undefined}
			authWorkflowActive={Boolean(authWorkflow) || uiLoginAgent !== null}
			signedIn={signedInAgent === agentId}
			keyWarning={keyWithdrawWarning === agentId ? t("settings.apiKeys.removedWithdrawFailed") : undefined}
			copied={copiedAgent === agentId}
			diagnosticsExpanded={expandedDiagnostics[agentId] === true}
			onToggleDiagnostics={() => setExpandedDiagnostics((current) => ({ ...current, [agentId]: !current[agentId] }))}
			updateError={currentNoticeError(agentId)}
			onCopyDiagnostics={(job) => void copyDiagnostics(agentId, job)}
			onInstall={(methodId) => void startAgentOperation(agentId, methodId, "install")}
			onSelectMethod={(methodId) => setSelectedMethods((current) => ({ ...current, [agentId]: methodId }))}
			onCopyCommand={(command) => void copyText(agentId, command)}
			onUpdate={() => requestUpdate(agentId)}
			onViewSessions={(waiting) => setInUseSessions({ agentId, inUse: waiting })}
			onLogin={() => void startAuth(agentId)}
			onConnect={() => setConnectRequest(agentId)}
			onLogout={() => setLogoutRequest(agentId)}
			onVerify={() => void verifyInstall(agentId)}
			onCloseAuth={() => { if (rowAuthWorkflow) void closeAuth(rowAuthWorkflow); }}
			onRetryAuth={() => {
				if (!rowAuthWorkflow) return;
				void closeAuth(rowAuthWorkflow).then((closed) => {
					if (!closed) return;
					if (rowAuthWorkflow.action === "logout") setLogoutRequest(agentId); else if (rowAuthWorkflow.action === "connect") setConnectRequest(agentId); else void startAuth(agentId);
				});
			}}
			onClearOverrideAndRecheck={rowAuthWorkflow ? () => clearOverrideAndRecheck(rowAuthWorkflow) : undefined}
			onRecheckAuth={rowAuthWorkflow ? () => verifyAuthWorkflow(rowAuthWorkflow, 1, rowAuthWorkflow.overrideKey && !rowAuthWorkflow.overrideKey.clearable ? { clearedKeyName: rowAuthWorkflow.overrideKey.name } : undefined) : undefined}
			onTerminalState={(state) => {
				if (rowAuthWorkflow && state === "exited" && authWorkflowRef.current?.phase === "running") void finishAuth(rowAuthWorkflow);
			}}
		/>;
	};

	const selectedDetails = selectedAgentId ? describe(selectedAgentId) : null;
	// Import reads this computer's chat files, so other hosts have no Import tab.
	const importable = !hostId && selectedDetails !== null && IMPORTABLE_AGENTS.has(selectedDetails.agentId);
	// Abilities are settings of this computer's Claude Code chats, so other hosts have no Abilities tab.
	const hasAbilities = !hostId && selectedDetails?.agentId === "claude-code";
	// Codex plugins are managed through this computer's own Codex install.
	const hasPlugins = !hostId && selectedDetails?.agentId === "codex" && Boolean(selectedDetails?.isInstalled);
	const hasOwnServers = developerMode && Boolean(selectedDetails?.isInstalled) &&(selectedDetails?.agentId === "claude-code" || selectedDetails?.agentId === "codex");
	const detailsOpen = Boolean(selectedDetails);
	// The list and the open page each scroll on their own, so the layout always
	// fills the Settings body and the body itself never scrolls. Its scrolling is
	// switched off in styles.css, but overflow: hidden keeps any earlier offset and
	// still yields to focus or scrollIntoView, so hold the body at the top.
	useLayoutEffect(() => {
		const body = layoutRef.current?.closest<HTMLElement>(".settings-thin-scrollbar");
		if (!body) return;
		const toTop = () => { if (body.scrollTop !== 0) body.scrollTop = 0; };
		toTop();
		body.addEventListener("scroll", toTop);
		return () => body.removeEventListener("scroll", toTop);
	}, []);

	useAncestorsUntilFlag(layoutRef, ".settings-thin-scrollbar", "data-harness-detail-ancestor", true);

	const orderedIndex = selectedDetails ? orderedAgentIds.indexOf(selectedDetails.agentId) : -1;

	return (
		<>
			{installers.error || authPlans.error || agents.error || jobs.error ? (
				<div className="flex items-center gap-2 rounded-md border border-error/30 bg-error/10 px-3 py-2 text-xs text-error">
					<TriangleAlert className="size-icon-md" aria-hidden="true" />
					{jobs.error instanceof Error ? jobs.error.message : t("settings.harness.loadFailed")}
				</div>
			) : null}

			{/* The split layout always has an agent open beside the list, so it keeps this card too. */}
			{split || !selectedDetails ? <StandaloneDefaultSettings hostId={hostId} /> : null}
			<div ref={layoutRef} data-harness-detail="" className={cn("relative flex w-full min-w-0 max-w-full min-h-0 flex-1 flex-col overflow-hidden", split && "grid-rows-[minmax(0,1fr)]", split && "grid grid-cols-[minmax(14rem,16rem)_minmax(0,1fr)] items-stretch overflow-clip rounded-xl border border-border bg-(--color-bg-primary)")}>
				{split || !selectedDetails ? (
					<div className={cn("flex w-full flex-col", split
						? "relative h-full min-h-0 max-h-full harness-list-scrollbar divide-y divide-border overflow-y-auto overscroll-contain bg-(--color-bg-secondary)"
						: "relative min-h-0 flex-1 harness-list-scrollbar divide-y divide-border overflow-y-auto overscroll-contain rounded-lg border border-border")}>
						{rows.map((agentId) => {
							const details = describe(agentId);
							const localUpdate = details.isInstalled && details.updateAvailable;
							const selected = split && selectedAgentId === agentId;
							const statusId = `harness-list-status-${agentId}`;
							return <Pressable key={agentId}
								aria-label={t("settings.harness.openDetails", { agent: agentLabel(agentId) })}
								// The status mark is visual only; its words reach screen readers here.
								aria-describedby={statusId}
								aria-current={selected ? "true" : undefined}
								className={cn(
									"flex w-full items-center gap-3",
									split ? "min-h-11 shrink-0 px-3" : "min-h-12 shrink-0 px-3",
									selected
										? (split ? "bg-(--color-bg-tertiary) font-medium" : "bg-accent font-medium")
										: "hover:bg-(--color-interactive-hover)",
								)}
								data-agent={agentId}
								onClick={() => openDetail(agentId)}
							>
								{/* sr-only is absolutely positioned: the list is `relative` so these stay inside its scroll box instead of stretching the app shell. */}
								<span id={statusId} className="sr-only">{details.statusLabel}</span>
								{/* Harnesses not installed, or built in and never set up, stay in place but recede. */}
								<AgentAvatar className={cn("shrink-0", split ? "size-5" : "size-6", !details.isInstalled ? "opacity-45 grayscale" : details.isUnusedBuiltIn && "grayscale")} decorative provider={agentId} />
								<span className={cn("min-w-0 flex-1 truncate text-sm", (details.isInstalled && !details.isUnusedBuiltIn) || selected ? "text-settings-label" : "text-settings-muted")}>{agentLabel(agentId)}</span>
								{/* One status slot: progress replaces the update icon while an install, update or login runs. */}
								{details.busy ? <span role="status" className="flex size-4 shrink-0 items-center justify-center"><LoaderCircle className="size-icon-md animate-spin text-settings-muted" aria-hidden="true" /><span className="sr-only">{details.progressLabel}</span></span>
									: details.authBusy ? <LoaderCircle className="size-icon-md shrink-0 animate-spin text-settings-muted" aria-hidden="true" />
									: details.perplexityNotConnected ? <HarnessStatusDot tone="error" />
									: localUpdate ? <CircleArrowUp
										className="size-icon-md shrink-0 text-settings-muted"
										aria-label={t("settings.harness.versionAvailable", { version: versionLabel(details.advisory!.latestVersion!) })}
										role="img"
									/>
									: details.listTone === "error" ? <HarnessStatusDot tone="error" /> : null}
								{split ? null : <ChevronRight className="size-icon-md shrink-0 text-settings-muted" aria-hidden="true" />}
							</Pressable>;
						})}
						{rows.length === 0 ? <p className="px-3 py-6 text-center text-sm text-settings-muted">{t("settings.harness.noResults")}</p> : null}
					</div>
				) : null}
				{selectedDetails ? (
					<div
						className={cn("flex w-full min-w-0 flex-col gap-4", detailsOpen && "min-h-0 flex-1 overflow-hidden", split && "p-5")}
						data-agent={selectedDetails.agentId}
						data-focus-highlighted={highlightedAgentId === selectedDetails.agentId ? "" : undefined}
						ref={detailRef}
					>
						{split ? null : <div className="shrink-0">
							<Button type="button" size="sm" variant="quiet" className="-ml-2 gap-1 px-2" onClick={closeDetail}>
								<ChevronLeft aria-hidden="true" />{t("settings.harness.allHarnesses")}
							</Button>
						</div>}
						<div
							className={cn("-mx-2 flex shrink-0 items-center gap-3 rounded-lg px-2 py-1 transition-[background-color,box-shadow] duration-moderate", highlightedAgentId === selectedDetails.agentId && "bg-accent-weak ring-2 ring-inset ring-accent")}
						>
							<AgentAvatar className="size-7 shrink-0" decorative provider={selectedDetails.agentId} />
							{/* Pane title: one step above row labels (15px), below the page heading. */}
							<span className="min-w-0 flex-1 text-subtitle font-semibold leading-6 text-settings-label" id={`harness-agent-${selectedDetails.agentId}`}>{agentLabel(selectedDetails.agentId)}</span>
						</div>
						<div className="flex shrink-0 flex-wrap items-center gap-1 px-2">
							<span className="text-caption text-passive">{t("settings.harness.agentOrder")}</span>
							<Button type="button" size="icon-sm" variant="ghost" aria-label={t("settings.harness.moveAgentUp", { agent: agentLabel(selectedDetails.agentId) })} disabled={orderedIndex <= 0 || updateAgentOrder.saving} onClick={() => moveAgent(selectedDetails.agentId, -1)}><ChevronUp aria-hidden="true" /></Button>
							<Button type="button" size="icon-sm" variant="ghost" aria-label={t("settings.harness.moveAgentDown", { agent: agentLabel(selectedDetails.agentId) })} disabled={orderedIndex < 0 || orderedIndex >= orderedAgentIds.length - 1 || updateAgentOrder.saving} onClick={() => moveAgent(selectedDetails.agentId, 1)}><ChevronDown aria-hidden="true" /></Button>
							{orderRank.get(selectedDetails.agentId) === 0 ? <span className="text-caption text-passive">{t("settings.harness.defaultAgent")}</span> : null}
							{agentOrder.length > 0 ? <Button type="button" size="sm" variant="quiet" disabled={updateAgentOrder.saving} onClick={() => { void updateAgentOrder.update([]).catch(() => undefined); }}>{t("settings.harness.resetAgentOrder")}</Button> : null}
							{updateAgentOrder.error ? <span className="text-caption text-error" role="alert">{updateAgentOrder.error}</span> : null}
						</div>
						<Tabs className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" value={(detailTab === "import" && !importable) || (detailTab === "connectors" && !hasOwnServers) || (detailTab === "abilities" && !hasAbilities) || (detailTab === "plugins" && !hasPlugins) ? "account" : detailTab} onValueChange={(value) => { if (value !== "account") closeUILogin(); setDetailTab(value as HarnessDetailTab); }}>
							<TabsList className={HARNESS_TABS_CLASS} aria-label={t("settings.harness.detailTabs", { agent: agentLabel(selectedDetails.agentId) })}>
								<TabsTrigger className={HARNESS_TAB_CLASS} value="account">{t("settings.harness.tabAccount")}</TabsTrigger>
								<TabsTrigger className={HARNESS_TAB_CLASS} value="models">{t("settings.harness.tabModels")}</TabsTrigger>
								<TabsTrigger className={HARNESS_TAB_CLASS} value="health">{t("settings.harness.tabHealth")}</TabsTrigger>
								{hasAbilities ? <TabsTrigger className={HARNESS_TAB_CLASS} value="abilities">{t("settings.harness.tabAbilities")}</TabsTrigger> : null}
								{hasPlugins ? <TabsTrigger className={HARNESS_TAB_CLASS} value="plugins">{t("settings.harness.tabPlugins")}</TabsTrigger> : null}
								{hasOwnServers ? <TabsTrigger className={HARNESS_TAB_CLASS} value="connectors">{t("settings.harness.tabConnectors")}</TabsTrigger> : null}
								{importable ? <TabsTrigger className={HARNESS_TAB_CLASS} value="import">{t("settings.harness.tabImport")}</TabsTrigger> : null}
							</TabsList>
							<TabsContent value="account" className="settings-thin-scrollbar min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain pt-4">{accountTab(selectedDetails)}</TabsContent>
							<TabsContent value="models" className="min-h-0 min-w-0 overflow-hidden pt-4 data-[state=active]:flex data-[state=active]:flex-col">
								<HarnessModelsPanel
									agentId={selectedDetails.agentId}
									hostId={hostId}
									installed={selectedDetails.isInstalled}
									needsLogin={needsAuthentication(selectedDetails.agentId)}
									onOpenAccount={() => setDetailTab("account")}
									customEndpoint={selectedDetails.isInstalled ? agentAuthPlans.get(selectedDetails.agentId)?.customEndpoint : undefined}
								/>
							</TabsContent>
							<TabsContent value="health" className="settings-thin-scrollbar min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain pt-4">
								<HarnessHealthTab
									details={selectedDetails}
									checking={checkingAuth.includes(selectedDetails.agentId) || agents.isFetching || Boolean(selectedDetails.advisoryQuery?.isFetching)}
									authCheckFailed={Boolean(authCheckErrors[selectedDetails.agentId])}
									updateError={currentNoticeError(selectedDetails.agentId)}
									copied={copiedAgent === selectedDetails.agentId}
									onCheckAgain={() => refreshInstalledAgent(selectedDetails.agentId)}
									onCopyReport={() => void (async () => {
										const machine = await machineText(queryClient, hostId ? client : undefined);
										const noticeFailure = currentNoticeError(selectedDetails.agentId);
										const updateError = noticeFailure ? `Update error: ${noticeFailure}` : "";
										await copyText(selectedDetails.agentId, [updateError, healthReport(selectedDetails), machine].filter(Boolean).join("\n\n"));
									})()}
								/>
							</TabsContent>
							{hasAbilities ? <TabsContent value="abilities" className="settings-thin-scrollbar min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain pt-4">
								<HarnessAbilitiesTab />
							</TabsContent> : null}
							{hasPlugins ? <TabsContent value="plugins" className="settings-thin-scrollbar min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain pt-4">
								<HarnessPluginsTab />
							</TabsContent> : null}
							{hasOwnServers ? <TabsContent value="connectors" className="settings-thin-scrollbar min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain pt-4">
								<HarnessConnectorsPanel agentId={selectedDetails.agentId} hostId={hostId} />
							</TabsContent> : null}
							{importable ? <TabsContent value="import" className="min-h-0 min-w-0 overflow-hidden pt-4 data-[state=active]:flex data-[state=active]:flex-col">
								<SessionImportPanel harness={selectedDetails.agentId} />
							</TabsContent> : null}
						</Tabs>
					</div>
				) : null}
			</div>

			<ConfirmDialog
				open={logoutRequest !== null}
				title={t("settings.harness.logoutConfirmTitle", { agent: logoutRequest ? agentLabel(logoutRequest) : "" })}
				description={t("settings.harness.logoutConfirmDescription", { host: hostId ? labelForHost(hostId) ?? hostId : t("settings.harness.thisComputer") })}
				confirmLabel={t("settings.harness.logout")}
				destructive
				busy={logoutRequest ? authStates[logoutRequest]?.pending : false}
				confirmDisabled={!logoutRequest || !agentAuthPlans.get(logoutRequest)?.available || !agentAuthPlans.get(logoutRequest)?.logoutCommand || Boolean(authWorkflow) || (logoutRequest ? pendingAgentIds.has(logoutRequest) || isActiveInstallJob(jobMap.get(logoutRequest)) : false)}
				error={logoutRequest ? authStates[logoutRequest]?.error : null}
				onConfirm={() => { if (logoutRequest) void startAuth(logoutRequest, "logout").then((started) => { if (started) setLogoutRequest(null); }); }}
				onOpenChange={(open) => { if (!open && !authStartPendingRef.current) setLogoutRequest(null); }}
			/>
			<ConfirmDialog
				open={connectRequest !== null}
				title={hostId ? t("settings.harness.perplexityConnectTitleRemote", { host: labelForHost(hostId) ?? hostId }) : t("settings.harness.perplexityConnectTitle")}
				description={<div className="space-y-2">
					<p>{hostId ? t("settings.harness.perplexityConnectAccessRemote", { host: labelForHost(hostId) ?? hostId }) : t("settings.harness.perplexityConnectAccess")}</p>
					<p>{t("settings.harness.perplexityConnectBackground")}</p>
				</div>}
				confirmLabel={t("settings.harness.perplexityConnect")}
				initialFocus="cancel"
				busy={connectRequest ? authStates[connectRequest]?.pending : false}
				confirmDisabled={!connectRequest || Boolean(authWorkflow) || pendingAgentIds.has(connectRequest) || isActiveInstallJob(jobMap.get(connectRequest))}
				error={connectRequest ? authStates[connectRequest]?.error : null}
				onConfirm={() => { if (connectRequest) void startAuth(connectRequest, "connect").then((started) => { if (started) setConnectRequest(null); }); }}
				onOpenChange={(open) => { if (!open && !authStartPendingRef.current) setConnectRequest(null); }}
			/>
			<HarnessSessionsDialog
				agentId={inUseSessions?.agentId ?? null}
				inUse={inUseSessions?.inUse}
				hostId={hostId}
				onOpenChange={(open) => { if (!open) setInUseSessions(null); }}
			/>
		</>
	);
}

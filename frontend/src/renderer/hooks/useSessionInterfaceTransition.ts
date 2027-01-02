import {
	type QueryClient,
	useMutation,
	useMutationState,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { components } from "../../api/schema";
import { interfaceTransitionPollDelay } from "../../../../packages/shared/session/interface-transition-poll";
import { apiErrorCode, apiErrorMessage, hasTrustedApiBaseUrl } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { CloudCpAuthError, type CloudCpInterfaceTransition } from "../lib/cloud-cp";
import { conversationQueryKey } from "./useConversation";
import { useCloudCp } from "./useCloudCp";
import { cloudSessionsQueryKey, workspaceQueryKeyForHost } from "./useWorkspaceQuery";
import { withMoveStateText } from "../lib/cloud-move-state";

export type SessionInterfaceTransition = components["schemas"]["SessionInterfaceTransition"];
export type SessionInterfaceTransitionStatus =
	components["schemas"]["SessionInterfaceTransitionStatusResponse"] & { endedAccountMove?: SessionInterfaceTransition };
export type SessionInterfaceTransitionPolicy = "drain" | "interrupt";
export type SessionInterfaceTransitionHistoryPolicy = "strict" | "provider_history";
export type SessionInterfaceMode = "chat" | "tui";

type StartInterfaceTransitionInput = {
	targetMode: SessionInterfaceMode;
	policy: SessionInterfaceTransitionPolicy;
	historyPolicy?: SessionInterfaceTransitionHistoryPolicy;
	model?: string;
	reasoningEffort?: string;
};

type InterfaceTransitionMutationTarget = {
	targetSessionId: string;
	targetHostId?: string;
	targetCloudOrgId?: string;
};

export type SessionInterfaceContext = string | { orgId: string } | null;

function mutationContext(target: InterfaceTransitionMutationTarget): SessionInterfaceContext {
	return target.targetCloudOrgId ? { orgId: target.targetCloudOrgId } : target.targetHostId ?? null;
}

/**
 * A transition's start. targetHarness, Cloud only, also switches the session's
 * agent (an agent switch); the local daemon switches agents through its own
 * provider switch instead.
 */
export type StartInterfaceTransitionRequest = StartInterfaceTransitionInput & { targetHarness?: string };

type StartInterfaceTransitionMutationInput = StartInterfaceTransitionRequest & InterfaceTransitionMutationTarget;

type AcknowledgeInterfaceTransitionNoticeMutationInput =
	InterfaceTransitionMutationTarget & {
		transitionId: string;
	};

const startInterfaceTransitionMutationKey = ["start-session-interface-transition"] as const;
const cancelInterfaceTransitionMutationKey = ["cancel-session-interface-transition"] as const;
const acknowledgeInterfaceTransitionNoticeMutationKey = [
	"acknowledge-session-interface-transition-notice",
] as const;

type InterfaceTransitionMutationState<TInput> = {
	error: unknown;
	input?: TInput;
	status: "error" | "idle" | "pending" | "success";
	submittedAt: number;
};

// Cloud and the local daemon deliberately expose the same state-machine
// vocabulary. Keep this conversion at the control-plane boundary rather than
// dropping the Cloud transition: without it, the first status refetch after a
// successful POST erased the optimistic active state, re-enabled the action,
// and let a second click race the still-running handoff.
function toSessionInterfaceTransition(
	transition: CloudCpInterfaceTransition | undefined,
): SessionInterfaceTransition | undefined {
	return transition as SessionInterfaceTransition | undefined;
}

function useInterfaceTransitionMutations<TInput>(mutationKey: readonly unknown[]) {
	return useMutationState<InterfaceTransitionMutationState<TInput>>({
		filters: { mutationKey },
		select: (mutation) => ({
			error: mutation.state.error,
			input: mutation.state.variables as TInput | undefined,
			status: mutation.state.status,
			submittedAt: mutation.state.submittedAt,
		}),
	});
}

function summarizeInterfaceTransitionMutations<
	TInput extends InterfaceTransitionMutationTarget,
>(mutations: InterfaceTransitionMutationState<TInput>[], sessionId: string | undefined, hostId?: string, cloudOrgId?: string) {
	let latest: InterfaceTransitionMutationState<TInput> | undefined;
	let pending: InterfaceTransitionMutationState<TInput> | undefined;
	for (const mutation of mutations) {
		const input = mutation.input;
		if (!input || input.targetSessionId !== sessionId || input.targetHostId !== hostId || input.targetCloudOrgId !== cloudOrgId) continue;
		if (!latest || mutation.submittedAt >= latest.submittedAt) latest = mutation;
		if (
			mutation.status === "pending" &&
			(!pending || mutation.submittedAt >= pending.submittedAt)
		) {
			pending = mutation;
		}
	}
	const errored = !pending && latest?.status === "error" ? latest : undefined;
	return {
		error: errored ? apiErrorMessage(errored.error) : undefined,
		errorAt: errored?.submittedAt,
		isPending: Boolean(pending),
		pendingInput: pending?.input,
	};
}

function clearInterfaceTransitionMutationState(
	queryClient: QueryClient,
	mutationKey: readonly unknown[],
	sessionId: string | undefined,
	hostId?: string,
	cloudOrgId?: string,
) {
	if (!sessionId) return;
	const mutationCache = queryClient.getMutationCache();
	for (const mutation of mutationCache.findAll({ mutationKey })) {
		const input = mutation.state.variables as InterfaceTransitionMutationTarget | undefined;
		if (input?.targetSessionId === sessionId && input.targetHostId === hostId && input.targetCloudOrgId === cloudOrgId && mutation.state.status !== "pending") {
			mutationCache.remove(mutation);
		}
	}
}

const activePhases = new Set<SessionInterfaceTransition["phase"]>([
	"requested",
	"preflighting",
	"draining",
	"source_stopping",
	"source_stopped",
	"target_starting",
	"activating",
]);

const cancellablePhases = new Set<SessionInterfaceTransition["phase"]>([
	"requested",
	"preflighting",
	"draining",
]);

const liveTransitionPoll = 250;
// Cloud keeps the switch until a worker confirms a controller is ready.
// Recovery can wait for a sandbox to start, so check less often.
const cloudRecoveryPoll = 5_000;

// A missing or not-yet-current native identity is transient while the
// terminal's session-start hook is arriving, and a missing workspace clears
// once Retry start sets it up. Only those readiness states are rechecked.
const readinessReasonCodes = new Set([
	"NATIVE_SESSION_MISSING",
	"NATIVE_SESSION_UNVERIFIED",
	"WORKSPACE_UNAVAILABLE",
]);

type InterfaceTransitionPollQuery = {
	state: {
		data?: SessionInterfaceTransitionStatus;
		dataUpdateCount: number;
		dataUpdatedAt: number;
		error: unknown;
		errorUpdateCount: number;
	};
};

// Budgets are keyed on the Query, not held in a hook ref: every mounted
// observer of a key runs its own refetchInterval timer, and one count per
// key is what keeps a second observer from refilling the first one's budget.
const pollBudgets = new WeakMap<
	InterfaceTransitionPollQuery,
	{ dataUpdatedAt: number; failureBase: number; readinessKey: string; readinessBase: number }
>();

function sessionGone(error: unknown): boolean {
	if (apiErrorCode(error) === "SESSION_NOT_FOUND") return true;
	const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
	return status === 404 || status === 410;
}

/**
 * The status poll cadence, on the schedule mobile uses (see
 * packages/shared/session/interface-transition-poll.ts): a live handoff polls
 * until it settles, failures back off 1/2/4/8s and stop after five when no
 * handoff is live, and a readiness recheck stops after ten answers per state.
 * Any data that lands (a poll, a manual recheck, or an accepted start)
 * clears the failure count, and a new phase or reason opens a fresh readiness
 * window, so a newly started transition never inherits a spent budget.
 */
export function interfaceTransitionRefetchInterval(
	query: InterfaceTransitionPollQuery,
	cloud = false,
	workspaceMode?: SessionInterfaceMode,
): number | false {
	const { state } = query;
	const status = state.data;
	const readinessKey = `${status?.transition?.phase ?? ""}|${status?.reasonCode ?? ""}`;
	let budget = pollBudgets.get(query);
	if (!budget) {
		budget = { dataUpdatedAt: state.dataUpdatedAt, failureBase: state.dataUpdateCount > 0 ? state.errorUpdateCount : 0, readinessKey, readinessBase: state.dataUpdateCount };
		pollBudgets.set(query, budget);
	}
	if (budget.dataUpdatedAt !== state.dataUpdatedAt) {
		budget.dataUpdatedAt = state.dataUpdatedAt;
		budget.failureBase = state.errorUpdateCount;
	}
	if (budget.readinessKey !== readinessKey) {
		budget.readinessKey = readinessKey;
		budget.readinessBase = state.dataUpdateCount;
	}
	const consecutiveFailures = state.errorUpdateCount - budget.failureBase;
	// Sign-in-required failures cannot recover through timer retries.
	if (state.error instanceof CloudCpAuthError) return false;
	// A second client can switch back before the workspace ever sees the
	// destination. Revalidate the inferred completion until that view catches up.
	const recovering = cloud && (status?.transition?.phase === "recovery_required" ||
		(status?.transition?.phase === "completed" && workspaceMode !== undefined && workspaceMode !== status.transition.targetMode));
	const delay = interfaceTransitionPollDelay({
		blocked: interfaceTransitionNeedsRestart(status?.transition),
		live: recovering || interfaceTransitionIsActive(status?.transition),
		livePollMs: recovering ? cloudRecoveryPoll : liveTransitionPoll,
		readinessPending: Boolean(status?.reasonCode && readinessReasonCodes.has(status.reasonCode)),
		readinessAttempts: state.dataUpdateCount - budget.readinessBase,
		consecutiveFailures,
		sessionGone: consecutiveFailures > 0 && sessionGone(state.error),
	});
	return delay ?? false;
}

export function interfaceTransitionIsActive(transition?: SessionInterfaceTransition): boolean {
	return Boolean(transition && activePhases.has(transition.phase));
}

export function interfaceTransitionIsCancellable(transition?: SessionInterfaceTransition): boolean {
	return Boolean(transition && cancellablePhases.has(transition.phase));
}

export function interfaceTransitionNeedsRestart(transition?: SessionInterfaceTransition): boolean {
	// The daemon retains the active fence until target shutdown is proven;
	// this is an actionable recovery state, not ongoing progress.
	return Boolean(
		transition &&
			interfaceTransitionIsActive(transition) &&
			transition.errorCode === "TARGET_STOP_UNCONFIRMED",
	);
}

export function interfaceTransitionHasUnacknowledgedNotice(
	transition?: SessionInterfaceTransition,
): boolean {
	return Boolean(
		interfaceTransitionNeedsRestart(transition) ||
			(transition &&
				!transition.noticeAcknowledgedAt &&
				(transition.phase === "failed" || transition.phase === "recovery_required")),
	);
}

export const cloudTransitionQueryKey = ["session-interface-transition", "cloud"] as const;

export function sessionInterfaceTransitionQueryKey(sessionId: string, context?: SessionInterfaceContext, identity?: { baseUrl: string; userId: string }) {
	if (typeof context === "string") return ["session-interface-transition", context, sessionId] as const;
	if (context) return [...cloudTransitionQueryKey, context.orgId, sessionId, identity?.baseUrl, identity?.userId] as const;
	return ["session-interface-transition", sessionId] as const;
}

// A start response can arrive after several switches have already completed.
// Remember their IDs only for the lifetime of this account's session query.
const retiredTransitions = new WeakMap<InterfaceTransitionPollQuery, Set<string>>();

export function acceptSessionTransition(
	queryClient: QueryClient,
	queryKey: ReturnType<typeof sessionInterfaceTransitionQueryKey>,
	transition: SessionInterfaceTransition | CloudCpInterfaceTransition,
	previousId?: string,
	signal?: AbortSignal,
): "preserve" | "refresh" | "reconcile" {
	const query = queryClient.getQueryCache().find<SessionInterfaceTransitionStatus>({ queryKey, exact: true });
	if (!query || retiredTransitions.get(query)?.has(transition.id)) return "preserve";
	const { state } = query;
	const current = state.data?.transition ?? state.data?.endedAccountMove;
	if (current?.id === transition.id) return interfaceTransitionIsActive(state.data?.transition) ? "refresh" : "preserve";
	if (current && current.id !== previousId) return interfaceTransitionIsActive(state.data?.transition) ? "preserve" : "reconcile";
	if (signal?.aborted) return "refresh";
	void queryClient.cancelQueries({ queryKey, exact: true });
	queryClient.setQueryData<SessionInterfaceTransitionStatus>(queryKey, {
		supported: true, targetMode: transition.targetMode, transition: transition as SessionInterfaceTransition,
	});
	return "refresh";
}

function useSessionInterfaceTransitionStatusQuery(
	sessionId: string | undefined,
	cloudCp: ReturnType<typeof useCloudCp>,
	context?: SessionInterfaceContext,
	hasSessionContext = false,
	workspaceMode?: SessionInterfaceMode,
) {
	const queryClient = useQueryClient();
	const hostId = typeof context === "string" ? context : undefined;
	const cloud = context && typeof context === "object" ? context : undefined;
	const isCloud = Boolean(cloud && cloudCp.ready);
	const isLocal = context === null || !hasSessionContext;
	return useQuery({
		queryKey: sessionInterfaceTransitionQueryKey(sessionId ?? "", context, cloudCp),
		enabled: Boolean(sessionId && (hostId || isCloud || (isLocal && hasTrustedApiBaseUrl()))),
		queryFn: async ({ signal }) => {
			if (isCloud && cloud) {
				const [sessionResponse, transitionStatus] = await Promise.all([
					cloudCp.client.getSession(cloud.orgId, sessionId as string, { signal }),
					cloudCp.client.getInterfaceTransition(cloud.orgId, sessionId as string, { signal }),
				]);
				const previous = queryClient.getQueryData<SessionInterfaceTransitionStatus>(
					sessionInterfaceTransitionQueryKey(sessionId as string, context, cloudCp),
				);
				const previousTransition = previous?.transition;
				const wasPending = interfaceTransitionIsActive(previousTransition) || previousTransition?.phase === "recovery_required";
				// Status offers the opposite of the committed mode. Equal modes mean
				// the parallel reads straddled a switch. Keep polling until they agree
				// before inferring completion or cancellation from a missing row.
				if (!transitionStatus.transition && previous && previousTransition?.sourceMode && !previousTransition.targetAccountId &&
					(wasPending || previousTransition.phase === "completed") &&
					previousTransition.sourceMode !== previousTransition.targetMode &&
					transitionStatus.targetMode === sessionResponse.session.interfaceMode) return previous;
				const endedAccountMove = transitionStatus.transition ? undefined
					: previousTransition?.targetAccountId && wasPending
						? previousTransition : previous?.endedAccountMove;
				// Cloud omits completed transitions from status. Keep the handoff
				// visible until the workspace session list reflects its target mode;
				// otherwise the old surface flashes after the loader disappears.
				const completedTransition = !transitionStatus.transition && previousTransition && !previousTransition.targetAccountId &&
					(wasPending || previousTransition.phase === "completed") &&
					sessionResponse.session.interfaceMode === previousTransition.targetMode
					? { ...previousTransition, phase: "completed" as const }
					: undefined;
				if (completedTransition && previousTransition?.phase === "completed" &&
					workspaceMode && workspaceMode !== completedTransition.targetMode && !signal.aborted) {
					// The first workspace refresh missed the switch. Retry just this
					// session and its list without cancelling a slower read in flight.
					const scope = [cloudCp.baseUrl, cloud.orgId];
					void queryClient.invalidateQueries({ queryKey: [...cloudSessionsQueryKey, ...scope] }, { cancelRefetch: false });
					void queryClient.invalidateQueries({ queryKey: ["cloud-session", ...scope, sessionId] }, { cancelRefetch: false });
				}
				return {
					supported: transitionStatus.supported,
					targetMode: transitionStatus.targetMode,
					reasonCode: transitionStatus.reasonCode,
					reason: transitionStatus.reason,
					transition: toSessionInterfaceTransition(transitionStatus.transition) ?? completedTransition,
					endedAccountMove,
					currentMode: sessionResponse.session.interfaceMode,
				} as SessionInterfaceTransitionStatus & { currentMode?: SessionInterfaceMode };
			}
			const { data, error } = await clientForSessionHost(hostId).GET(
				"/api/v1/sessions/{sessionId}/interface-transition",
				{ params: { path: { sessionId: sessionId as string } }, signal },
			);
			if (error) throw error;
			return data as SessionInterfaceTransitionStatus;
		},
		refetchInterval: (query) => interfaceTransitionRefetchInterval(query, isCloud, workspaceMode),
		// The poll schedule owns retries; a per-fetch retry would double every
		// attempt the failure budget counts.
		retry: false,
	});
}

export function useSessionInterfaceTransitionStatus(sessionId: string | undefined, context?: SessionInterfaceContext) {
	const cloudCp = useCloudCp(Boolean(context && typeof context === "object"), { bindAccount: true });
	const query = useSessionInterfaceTransitionStatusQuery(sessionId, cloudCp, context, context !== undefined);
	return {
		queryKey: sessionInterfaceTransitionQueryKey(sessionId ?? "", context, cloudCp),
		status: query.data,
		transition: query.data?.transition,
		isLoading: query.isLoading,
		statusError: query.error ? apiErrorMessage(query.error) : undefined,
	};
}

/**
 * One bounded durable row drives every client. Polling is intentionally only
 * eager while a handoff is active; idle sessions do not create background
 * traffic and the existing session CDC stream still refreshes the committed
 * mode in the workspace model.
 */
export function useSessionInterfaceTransition(
	sessionId: string | undefined,
	// undefined: session row is still resolving; null: resolved local session.
	// This prevents unresolved Cloud tabs from probing the local daemon.
	context?: SessionInterfaceContext,
	workspaceMode?: SessionInterfaceMode,
) {
	const queryClient = useQueryClient();
	const hostId = typeof context === "string" ? context : undefined;
	const cloud = context && typeof context === "object" ? context : undefined;
	const cloudOrgId = cloud?.orgId;
	const cloudCp = useCloudCp(Boolean(cloud), { bindAccount: true });
	// Keep the two-argument call site backwards-compatible for local sessions.
	// SessionView deliberately passes `undefined` while a tab is unresolved, so
	// distinguish an omitted context from that explicit unresolved value.
	const hasSessionContext = arguments.length >= 2;
	const isCloud = Boolean(cloud);
	const refreshAttempt = useRef<{ key: string } | null>(null);
	const [settledKey, setSettledKey] = useState("");
	const query = useSessionInterfaceTransitionStatusQuery(
		sessionId,
		cloudCp,
		context,
		hasSessionContext,
		workspaceMode,
	);

	const start = useMutation({
		mutationKey: startInterfaceTransitionMutationKey,
		onMutate: (variables) => {
			const queryKey = sessionInterfaceTransitionQueryKey(variables.targetSessionId, mutationContext(variables), cloudCp);
			const status = queryClient.getQueryData<SessionInterfaceTransitionStatus>(queryKey);
			return { queryKey, previousId: status?.transition?.id ?? status?.endedAccountMove?.id };
		},
		mutationFn: async ({
			targetSessionId,
			targetHostId,
			targetCloudOrgId,
			targetHarness,
			...input
		}: StartInterfaceTransitionMutationInput) => {
			if (targetCloudOrgId) {
				const response = await cloudCp.client.startInterfaceTransition(
					targetCloudOrgId,
					targetSessionId,
					{
						targetMode: input.targetMode, policy: input.policy,
						...(input.model ? { model: input.model } : {}),
						...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
						...(targetHarness ? { targetHarness } : {}),
					},
				).catch((error: unknown) => {
					// A session whose work is moving does not switch (SESSION_MOVING).
					throw withMoveStateText(error);
				});
				return {
					transition: toSessionInterfaceTransition(response.transition),
				};
			}
			const { data, error } = await clientForSessionHost(targetHostId).POST(
				"/api/v1/sessions/{sessionId}/interface-transition",
				{
					params: { path: { sessionId: targetSessionId } },
					body: input,
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: async (response, variables, started) => {
			if (!started) return;
			const { queryKey, previousId } = started;
			if (response?.transition && acceptSessionTransition(queryClient, queryKey, response.transition, previousId) === "preserve") return;
			const refreshes = [
				queryClient.invalidateQueries({ queryKey }),
			];
			if (variables.targetCloudOrgId) {
				// Cloud's session projection owns interfaceMode. Refetch it as soon
				// as POST accepts the handoff rather than leaving the source TUI
				// mounted until the ordinary five-second Cloud polling interval.
				refreshes.push(
					queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey }),
					queryClient.invalidateQueries({ queryKey: ["cloud-session"] }),
				);
			}
			return Promise.all(refreshes).catch(() => undefined);
		},
	});

	const transition = query.data?.transition;
	const statusKey = sessionInterfaceTransitionQueryKey(sessionId ?? "", context, cloudCp);
	const cancelKey = [...cancelInterfaceTransitionMutationKey, ...statusKey, transition?.id ?? null];
	const cancel = useMutation({
		mutationKey: cancelKey,
		mutationFn: async ({ targetSessionId, targetHostId, targetCloudOrgId }: InterfaceTransitionMutationTarget & {
			queryKey: typeof statusKey;
			transitionId?: string;
		}) => {
			if (targetCloudOrgId) {
				return cloudCp.client.cancelInterfaceTransition(targetCloudOrgId, targetSessionId);
			}
			const { error, response } = await clientForSessionHost(targetHostId).DELETE(
				"/api/v1/sessions/{sessionId}/interface-transition",
				{ params: { path: { sessionId: targetSessionId } } },
			);
			if (error) throw response?.status === 409 ? { ...error, status: 409 } : error;
			return undefined;
		},
		onSettled: async (_data, error, { queryKey, transitionId }) => {
			const conflict = error && typeof error === "object" && "status" in error && error.status === 409;
			if (error && !conflict && apiErrorCode(error) !== "INTERFACE_TRANSITION_NOT_FOUND") return;
			const current = queryClient.getQueryData<SessionInterfaceTransitionStatus>(queryKey)?.transition;
			if (current?.id !== transitionId || (current && !interfaceTransitionIsActive(current))) return;
			await queryClient.invalidateQueries({ queryKey });
		},
	});

	const acknowledgeNotice = useMutation({
		mutationKey: acknowledgeInterfaceTransitionNoticeMutationKey,
		mutationFn: async ({
			targetSessionId,
			targetHostId,
			targetCloudOrgId,
			transitionId,
		}: AcknowledgeInterfaceTransitionNoticeMutationInput) => {
			if (targetCloudOrgId) {
				return cloudCp.client.acknowledgeInterfaceTransitionNotice(
					targetCloudOrgId,
					targetSessionId,
					transitionId,
				);
			}
			const { data, error } = await clientForSessionHost(targetHostId).PUT(
				"/api/v1/sessions/{sessionId}/interface-transition/{transitionId}/notice-acknowledgement",
				{
					params: {
						path: { sessionId: targetSessionId, transitionId },
					},
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: (response, variables) => {
			if (!response || variables.targetCloudOrgId) return;
			const localResponse = response as unknown as { transition: SessionInterfaceTransition };
			queryClient.setQueryData<SessionInterfaceTransitionStatus>(
				sessionInterfaceTransitionQueryKey(variables.targetSessionId, mutationContext(variables), cloudCp),
				(current) =>
					current?.transition?.id === localResponse.transition.id
						? { ...current, transition: localResponse.transition }
						: current,
			);
		},
		onSettled: (_data, _error, variables) => {
			void queryClient.invalidateQueries({
				queryKey: sessionInterfaceTransitionQueryKey(variables.targetSessionId, mutationContext(variables), cloudCp),
			});
		},
	});
	const startState = summarizeInterfaceTransitionMutations(
		useInterfaceTransitionMutations<StartInterfaceTransitionMutationInput>(
			startInterfaceTransitionMutationKey,
		),
		sessionId,
		hostId,
		cloudOrgId,
	);
	const cancelState = summarizeInterfaceTransitionMutations(
		useInterfaceTransitionMutations<InterfaceTransitionMutationTarget>(
			cancelKey,
		),
		sessionId,
		hostId,
		cloudOrgId,
	);
	const acknowledgeNoticeState = summarizeInterfaceTransitionMutations(
		useInterfaceTransitionMutations<AcknowledgeInterfaceTransitionNoticeMutationInput>(
			acknowledgeInterfaceTransitionNoticeMutationKey,
		),
		sessionId,
		hostId,
		cloudOrgId,
	);

	const transitionActive = interfaceTransitionIsActive(transition) || (isCloud && transition?.phase === "recovery_required");
	const transitionID = transition?.id ?? query.data?.endedAccountMove?.id;
	const transitionKey =
		sessionId && transitionID ? JSON.stringify([...statusKey, transitionID]) : "";
	// A completed handoff is not visually settled until the queries invalidated by
	// it have returned. In particular, switching TUI -> Chat necessarily has a
	// small interval after mode=chat commits and before the Chat controller is in
	// the registry. A snapshot fetched in that interval truthfully says "stopped",
	// but rendering it as a controller failure is a lie: the transition worker is
	// still starting the target. Keep that state distinct through the final refetch.
	const settling = Boolean(transitionKey && !transitionActive && settledKey !== transitionKey);
	const movesAccount = Boolean(transition?.targetAccountId);
	useEffect(() => {
		if (!sessionId || !transitionKey || transitionActive || refreshAttempt.current?.key === transitionKey) return;
		const attempt = { key: transitionKey };
		refreshAttempt.current = attempt;
		setSettledKey("");
		const refreshes = isCloud ? [
			queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey }),
			queryClient.invalidateQueries({ queryKey: ["cloud-session"] }),
		] : [
			queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId, hostId) }),
		];
		if (!isCloud) {
			const sessionList = queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
			// An account move keeps the mode, so only the chat has to catch up.
			if (!movesAccount) refreshes.push(sessionList);
		}
		void Promise.allSettled(refreshes).then(() => {
			if (refreshAttempt.current === attempt) setSettledKey(transitionKey);
		});
	}, [isCloud, movesAccount, queryClient, sessionId, hostId, transitionActive, transitionKey]);
	// The workspace might miss the destination entirely. Block a delayed
	// start response as soon as the switch ends, even before the row catches up.
	useEffect(() => {
		if (!isCloud || !transition || !["completed", "failed", "cancelled"].includes(transition.phase)) return;
		const cached = queryClient.getQueryCache().find<SessionInterfaceTransitionStatus>({ queryKey: statusKey, exact: true });
		if (cached?.state.data?.transition !== transition) return;
		const retired = retiredTransitions.get(cached) ?? new Set<string>();
		retired.add(transition.id);
		retiredTransitions.set(cached, retired);
		// Keep an inferred completion visible until the workspace shows it.
		if (settling || transition.phase !== "completed" || transition.targetMode !== workspaceMode) return;
		queryClient.setQueryData<SessionInterfaceTransitionStatus>(statusKey, { ...cached.state.data, transition: undefined });
	}, [isCloud, queryClient, settling, statusKey, transition, workspaceMode]);
	// A local start refusal records a durable-free error. If any client then opens
	// a real transition, that newer durable row supersedes the stale refusal: the
	// switch is running or done, so the "could not switch" notice must not linger.
	const transitionCreatedAt = transition ? Date.parse(transition.createdAt) : NaN;
	const startErrorSuperseded = Boolean(
		startState.errorAt !== undefined &&
			Number.isFinite(transitionCreatedAt) &&
			transitionCreatedAt > startState.errorAt,
	);
	useEffect(() => {
		if (!startErrorSuperseded) return;
		clearInterfaceTransitionMutationState(
			queryClient,
			startInterfaceTransitionMutationKey,
			sessionId,
			hostId,
			cloudOrgId,
		);
	}, [queryClient, sessionId, hostId, cloudOrgId, startErrorSuperseded]);

	const refreshStatus = useCallback(
		async (): Promise<SessionInterfaceTransitionStatus | undefined> => {
			const refreshed = await query.refetch();
			if (refreshed.error) throw refreshed.error;
			return refreshed.data;
		},
		[query.refetch],
	);

	return {
		status: query.data,
		transition,
		refreshStatus,
		settling,
		isLoading: query.isLoading,
		statusError: query.error ? apiErrorMessage(query.error) : undefined,
		start: (input: StartInterfaceTransitionRequest) => {
			if (!sessionId) return Promise.reject(new Error("No session is selected."));
			return start.mutateAsync({ ...input, targetSessionId: sessionId, targetHostId: hostId, targetCloudOrgId: cloudOrgId });
		},
		starting: startState.isPending,
		startingPolicy: startState.pendingInput?.policy,
		startingTarget: startState.pendingInput?.targetMode,
		startError: startErrorSuperseded ? undefined : startState.error,
		resetStartError: () => {
			clearInterfaceTransitionMutationState(
				queryClient,
				startInterfaceTransitionMutationKey,
				sessionId,
				hostId,
				cloudOrgId,
			);
		},
		cancel: () => {
			if (!sessionId) return Promise.reject(new Error("No session is selected."));
			return cancel.mutateAsync({
				targetSessionId: sessionId, targetHostId: hostId, targetCloudOrgId: cloudOrgId,
				queryKey: statusKey, transitionId: transition?.id,
			});
		},
		cancelling: cancelState.isPending,
		cancelError: transition && !interfaceTransitionIsCancellable(transition) ? undefined : cancelState.error,
		acknowledgeNotice: (transitionId: string) => {
			if (!sessionId) return Promise.reject(new Error("No session is selected."));
			return acknowledgeNotice.mutateAsync({ targetSessionId: sessionId, targetHostId: hostId, targetCloudOrgId: cloudOrgId, transitionId });
		},
		acknowledgingNotice: acknowledgeNoticeState.isPending,
		acknowledgeNoticeError: acknowledgeNoticeState.error,
	};
}

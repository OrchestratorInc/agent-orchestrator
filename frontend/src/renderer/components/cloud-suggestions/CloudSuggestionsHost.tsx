import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { useCloudBilling } from "../../hooks/useCloudBilling";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useStayAwake } from "../../hooks/useStayAwake";
import { workspaceQueryOptions } from "../../hooks/useWorkspaceQuery";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { aoBridge } from "../../lib/bridge";
import { useFreeCloud, usePublicFreeCloud } from "../../lib/cloud-free";
import { useCloudSession } from "../../lib/cloud-session";
import { cloudSuggestionsConfigFor } from "../../lib/cloud-suggestions/config";
import { agentRequestsQueryKey, fetchAgentRequests, reportRequestOutcome, reportState } from "../../lib/cloud-suggestions/daemon";
import { emitHeldWorkers, emitSuggestionEvent } from "../../lib/cloud-suggestions/emit";
import { evaluateSuggestions } from "../../lib/cloud-suggestions/engine";
import { createFitnessReader, type FitnessReader } from "../../lib/cloud-suggestions/fitness";
import { instanceKey, suggestionSessionIds, type GateId } from "../../lib/cloud-suggestions/gates";
import { historyScope, USER_ENABLED_KEY, historyStorageKey, loadUserEnabled } from "../../lib/cloud-suggestions/history";
import { openMoveFlow } from "../../lib/cloud-suggestions/hooks";
import { buildStateReport } from "../../lib/cloud-suggestions/report";
import { AGENT_REQUESTED } from "../../lib/cloud-suggestions/rules/agent-requested";
import type { BatteryReading, SignalEnvironment } from "../../lib/cloud-suggestions/signals/environment";
import { readSignals, type SignalCache } from "../../lib/cloud-suggestions/signals/registry";
import { useCloudSuggestionsStore } from "../../lib/cloud-suggestions/store";
import { isMacPlatform } from "../../lib/platform";
import { useUiStore } from "../../stores/ui-store";
import { CLOUD_PROJECT_KIND, sessionIsActive, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../../types/workspace";
import { MoveSessionsDialog } from "./MoveSessionsDialog";

/** How often the engine re-reads this Mac and re-evaluates. */
const CYCLE_MS = 10_000;
/** How often an unchanged state is reported again, inside the daemon's freshness window. */
const REPORT_EVERY_MS = 30_000;
/** Agent requests are polled this often while local sessions run, else rarely. */
const REQUEST_POLL_MS = 5_000;
const REQUEST_IDLE_POLL_MS = 30_000;
/** A move started from a suggestion counts as accepted once its sessions show as moved within this window. */
const PENDING_MOVE_TTL_MS = 10 * 60_000;
/** Sign-in started from a suggestion continues into the move within this window. */
const SIGN_IN_TTL_MS = 5 * 60_000;
/**
 * Back in the app without a session this long after it regained focus, the
 * browser sign-in was left: Accept is offered again. Long enough for a sign-in
 * that just finished (its deep link focuses the app) to deliver its session.
 */
const SIGN_IN_ABANDONED_AFTER_FOCUS_MS = 8_000;

/**
 * Gates that refuse an agent's request for good (until something the user
 * changes): the agent hears "blocked". Waiting ones (mid-turn, no workers yet,
 * outranked) keep the request until it shows or expires. Cloud being
 * unavailable, a remote host in view and an unknown GitHub remote can each be
 * passing (settings, the offering or a project's details still loading, a page
 * left open), so they wait: a request that never clears them expires. So do
 * workers not checked yet (fitness_unknown); workers that need this computer
 * (local_dependency) are refused.
 */
const FINAL_GATES = new Set<GateId | string>(["user_switch_off", "snoozed", "session_cap", "in_cloud", "local_dependency"]);

type BatteryManagerLike = { level: number; charging: boolean };

async function readBattery(): Promise<BatteryReading | undefined> {
	const getBattery = (navigator as Navigator & { getBattery?: () => Promise<BatteryManagerLike> }).getBattery;
	if (typeof getBattery !== "function") return undefined;
	const battery = await getBattery.call(navigator);
	return { level: battery.level, charging: battery.charging };
}

async function readSystemLoad() {
	return aoBridge.systemLoad?.read();
}

/**
 * Local projects with a running session: the only ones whose remote a
 * suggestion needs. An orchestrator alone counts, since `ao cloud advise`
 * answers before its workers start.
 */
function activeLocalProjects(workspaces: readonly WorkspaceSummary[] | undefined): WorkspaceSummary[] {
	return (workspaces ?? []).filter(
		(workspace) => workspace.kind !== CLOUD_PROJECT_KIND && !workspace.hostId && workspace.sessions.some((session) => sessionIsActive(session) && !session.cloud),
	);
}

/**
 * Runs the cloud suggestion engine for the whole app: reads the signals,
 * evaluates rules and gates, keeps the store current, reports state for
 * `ao cloud advise`, answers agent requests, and continues accepted
 * suggestions through sign-in and the move. Mounted once by the shell.
 */
export const CloudSuggestionsHost = memo(function CloudSuggestionsHost() {
	const queryClient = useQueryClient();
	const { cloudEnabled } = useCloudGate();
	const { status } = useCloudSession();
	const signedIn = status === "authenticated";
	const { baseUrl, userId } = useCloudCp(cloudEnabled);
	const offering = useCloudOffering(cloudEnabled && signedIn);
	const billing = useCloudBilling();
	const freeCloud = useFreeCloud(offering.org?.id);
	const publicFree = usePublicFreeCloud();
	const pendingMove = useCloudSuggestionsStore((state) => state.pendingMove);
	// Subscribe only to active local project ids and a timestamp-free session
	// signature so per-second heartbeat ticks do not re-render the host, while
	// any session start/stop/status/move change still re-evaluates promptly.
	const workspaceSummaryQuery = useQuery({
		...workspaceQueryOptions,
		notifyOnChangeProps: ["data"],
		select: useCallback(
			(workspaces: WorkspaceSummary[]) => {
				const activeProjectIds = activeLocalProjects(workspaces).map((project) => project.id);
				let sessionSignature = "";
				for (const workspace of workspaces) {
					if (workspace.kind === CLOUD_PROJECT_KIND || workspace.hostId) continue;
					sessionSignature += `${workspace.id}\u0001`;
					for (const session of workspace.sessions) {
						sessionSignature += `${session.id}:${session.status}:${session.activity?.state ?? ""}:${session.isTerminated ? 1 : 0}:${session.movedTo ? 1 : 0}:${session.cloud ? 1 : 0}:${session.needsResume ? 1 : 0}:${session.moveStarted ? 1 : 0},`;
					}
					sessionSignature += "\u0002";
				}
				return { activeProjectIds, sessionSignature };
			},
			[],
		),
	});
	const activeProjectIds = workspaceSummaryQuery.data?.activeProjectIds ?? EMPTY_ACTIVE_PROJECT_IDS;
	const sessionSignature = workspaceSummaryQuery.data?.sessionSignature ?? "";
	const stayAwake = useStayAwake(isMacPlatform());
	const moveTarget = useUiStore((state) => state.moveSessionTarget);
	const batchMove = useCloudSuggestionsStore((state) => state.batchMove);
	const userEnabled = useCloudSuggestionsStore((state) => state.userEnabled);
	const history = useCloudSuggestionsStore((state) => state.history);
	const params = useParams({ strict: false }) as { hostId?: string };

	// History is per signed-in account.
	const scope = historyScope(baseUrl, signedIn ? userId : "");
	useEffect(() => {
		useCloudSuggestionsStore.getState().setScope(scope);
	}, [scope]);

	// Another window (a side chat) saved a snooze or an answer.
	useEffect(() => {
		const onStorage = (event: StorageEvent) => {
			const store = useCloudSuggestionsStore.getState();
			if (event.key === historyStorageKey(store.scope)) store.reloadHistory();
			if (event.key === USER_ENABLED_KEY) useCloudSuggestionsStore.setState({ userEnabled: loadUserEnabled() });
		};
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, []);

	const projectDetails = useQueries({
		queries: activeProjectIds.map((projectId) => ({
			// Shares the project details cache the rest of the app reads.
			queryKey: ["project", projectId],
			// Standalone chats are a UI-only group with no daemon project row:
			// the daemon rejects its id, and it has no repository to look up.
			enabled: projectId !== STANDALONE_WORKSPACE_ID,
			staleTime: 30_000,
			queryFn: async () => {
				const { data, error } = await apiClient.GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
				if (error) throw apiErrorException(error);
				if (data?.status !== "ok") return undefined;
				return data.project;
			},
		})),
	});
	const projectRepos: Record<string, string> = {};
	activeProjectIds.forEach((projectId, index) => {
		if (projectId === STANDALONE_WORKSPACE_ID) {
			projectRepos[projectId] = "";
			return;
		}
		const query = projectDetails[index];
		if (!query || query.isPending) return;
		const repo = (query.data as { repo?: unknown } | undefined)?.repo;
		projectRepos[projectId] = typeof repo === "string" ? repo : "";
	});

	const anyLocalRunning = activeProjectIds.length > 0;
	// Cloud off, or suggestions switched off: nothing can show, so this Mac is
	// not read (on macOS each read runs vm_stat and sysctl); the gates still
	// answer agents and advise from the rest.
	const idle = !cloudEnabled || !userEnabled;
	const requests = useQuery({
		queryKey: agentRequestsQueryKey,
		queryFn: fetchAgentRequests,
		refetchInterval: anyLocalRunning && !idle ? REQUEST_POLL_MS : REQUEST_IDLE_POLL_MS,
		retry: false,
		staleTime: 0,
	});

	const movingSessionIds = useMemo(() => {
		const ids = new Set<string>();
		if (moveTarget) ids.add(moveTarget.id);
		for (const id of batchMove?.sessionIds ?? []) ids.add(id);
		return ids;
	}, [moveTarget, batchMove]);

	// Nor while the server has suggestions off, or no local session runs that a
	// suggestion could be about: the reading then only feeds advise, which
	// answers blocked or not applicable without it.
	const readsLoad = !idle && anyLocalRunning && cloudSuggestionsConfigFor(offering.org?.offering, signedIn).enabled;
	// What each worker needs from this computer, read by the cycle below in one
	// batch when something could show; unread, no worker passes the gate.
	const fitness = useRef<FitnessReader>(undefined);
	fitness.current ??= createFitnessReader();
	const env: SignalEnvironment = {
		...(readsLoad ? { readSystemLoad, readBattery, readFitness: fitness.current } : {}),
		workspaces: queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryOptions.queryKey),
		projectRepos,
		movingSessionIds,
		lidClosedKeepAwake: isMacPlatform() ? stayAwake.lidOn : false,
		cloud: {
			cloudEnabled,
			signedIn,
			orgId: offering.org?.id,
			offering: offering.org?.offering,
			billing: billing.data,
			freeCloud,
			...(signedIn || !publicFree.offer ? {} : { publicFreeCloud: publicFree.offer }),
		},
		userEnabled,
		remoteHostInView: Boolean(params.hostId),
		agentRequests: requests.data ?? [],
		history,
	};
	const envRef = useRef(env);
	envRef.current = env;

	const cache = useRef<SignalCache>(new Map());
	const lastReport = useRef<{ json: string; at: number }>({ json: "", at: 0 });
	const running = useRef(false);
	const again = useRef(false);

	const evaluate = useCallback(async (): Promise<boolean> => {
		const now = Date.now();
		const started = useCloudSuggestionsStore.getState();
		// The history as the store holds it now, not as this component last rendered it.
		const signals = await readSignals(
			{ ...envRef.current, workspaces: queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryOptions.queryKey), history: started.history },
			{ now, cache: cache.current },
		);
		// The signals read the history as it was. An answer (Dismiss, Accept), a
		// card marked shown or another account signing in while they were read
		// changed it: publishing now would bring back a card just answered, or
		// carry one account's cards into another's. Evaluate again instead.
		const store = useCloudSuggestionsStore.getState();
		if (store.history !== started.history || store.scope !== started.scope) return false;
		const evaluation = evaluateSuggestions({ now, signals, appShown: store.appShown });
		store.publish({ visible: evaluation.visible, signals, now });

		// Tell agents whose requests can never show why, once.
		const handled = new Set(store.history.handledRequests);
		const refused = evaluation.decisions.filter(
			(decision) => decision.ruleId === AGENT_REQUESTED && decision.requestId && decision.blockedBy && FINAL_GATES.has(decision.blockedBy) && !handled.has(decision.requestId) &&
				// A card already on screen is the person's to answer (accepting it opens
				// a move, which takes its sessions out of the suggestion), unless every
				// session it named is in Cloud already: nothing is left to answer. A
				// session moving now may still stay here if the move is cancelled.
				(!decision.open || decision.blockedBy === "in_cloud") && !decision.moving,
		);
		if (refused.length > 0) {
			const requestIds = new Set(refused.map((decision) => decision.requestId as string));
			// Its card is closed with it, so it does not wait out its time in the record.
			for (const open of Object.values(store.history.open)) {
				if (open.suggestion.requestId && requestIds.has(open.suggestion.requestId)) store.answer(open.suggestion, "dismissed", now, 0);
			}
			useCloudSuggestionsStore.getState().markRequestsHandled([...requestIds]);
			for (const decision of refused) {
				void reportRequestOutcome(decision.requestId as string, "blocked", decision.blockedBy);
				emitHeldWorkers(decision.ruleId, decision.held, signals, "refused");
			}
		}

		const report = buildStateReport(signals, evaluation.config, now, evaluation.visible, store.appShown);
		const json = JSON.stringify(report);
		if (json !== lastReport.current.json || now - lastReport.current.at > REPORT_EVERY_MS) {
			lastReport.current = { json, at: now };
			void reportState(report);
		}
		return true;
	}, []);

	// One evaluation at a time; a change that lands during one runs another
	// right after it, so nothing waits for the next tick.
	const cycle = useCallback(async () => {
		if (running.current) {
			again.current = true;
			return;
		}
		running.current = true;
		try {
			do {
				again.current = false;
				// A failed evaluation leaves the last suggestions up; the next tick retries.
				// One whose history changed under it runs again on the new history.
				if (!(await evaluate().catch(() => true))) again.current = true;
			} while (again.current);
		} finally {
			running.current = false;
		}
	}, [evaluate]);

	useEffect(() => {
		void cycle();
		const timer = window.setInterval(() => void cycle(), CYCLE_MS);
		return () => window.clearInterval(timer);
	}, [cycle]);

	// Re-evaluate soon after anything the rules read changes.
	const envKey = [
		activeProjectIds.join(","),
		sessionSignature,
		Object.entries(projectRepos).join(";"),
		[...movingSessionIds].join(","),
		env.lidClosedKeepAwake,
		cloudEnabled,
		signedIn,
		offering.org?.id,
		billing.dataUpdatedAt,
		JSON.stringify(freeCloud),
		JSON.stringify(publicFree.offer),
		userEnabled,
		params.hostId,
		requests.dataUpdatedAt,
		history,
	];
	useEffect(() => {
		const timer = window.setTimeout(() => void cycle(), 250);
		return () => window.clearTimeout(timer);
	}, envKey);

	// A suggestion accepted while signed out continues into the move once sign-in lands.
	const signingIn = useCloudSuggestionsStore((state) => state.signingIn);
	const signedInRef = useRef(signedIn);
	signedInRef.current = signedIn;
	// A sign-in nobody finishes must not hold Accept: it ends when its window
	// runs out, and when the person comes back to the app and no session
	// follows.
	useEffect(() => {
		if (!signingIn || signedIn) return;
		const clear = () => {
			const current = useCloudSuggestionsStore.getState().signingIn;
			if (current?.key === signingIn.key && current.startedAt === signingIn.startedAt && !signedInRef.current) {
				useCloudSuggestionsStore.getState().setSigningIn(undefined);
			}
		};
		const expiry = window.setTimeout(clear, Math.max(0, signingIn.startedAt + SIGN_IN_TTL_MS - Date.now()));
		let afterFocus: number | undefined;
		const onFocus = () => {
			window.clearTimeout(afterFocus);
			afterFocus = window.setTimeout(clear, SIGN_IN_ABANDONED_AFTER_FOCUS_MS);
		};
		// Back to the browser (a second factor, an email to confirm): the sign-in
		// goes on, so only staying in the app counts as leaving it.
		const onBlur = () => window.clearTimeout(afterFocus);
		window.addEventListener("focus", onFocus);
		window.addEventListener("blur", onBlur);
		return () => {
			window.clearTimeout(expiry);
			window.clearTimeout(afterFocus);
			window.removeEventListener("focus", onFocus);
			window.removeEventListener("blur", onBlur);
		};
	}, [signedIn, signingIn]);
	useEffect(() => {
		if (!signingIn) return;
		if (Date.now() - signingIn.startedAt > SIGN_IN_TTL_MS) {
			useCloudSuggestionsStore.getState().setSigningIn(undefined);
			return;
		}
		if (!signedIn) return;
		const store = useCloudSuggestionsStore.getState();
		const suggestion =
			store.visible.find((candidate) => instanceKey(candidate) === signingIn.key) ?? store.history.open[signingIn.key]?.suggestion ?? signingIn.suggestion;
		store.setSigningIn(undefined);
		const ids = suggestion ? suggestionSessionIds(suggestion) : signingIn.sessionIds;
		if (ids) openMoveFlow(queryClient, ids, signingIn.surface, suggestion);
	}, [signedIn, signingIn, queryClient]);

	// A single-session move opened from a suggestion counts as accepted once the
	// session shows as moved; a cancelled or failed move leaves the suggestion up.
	useEffect(() => {
		if (!pendingMove) return;
		const checkMoved = () => {
			const store = useCloudSuggestionsStore.getState();
			if (store.pendingMove !== pendingMove) return;
			const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryOptions.queryKey);
			const moved = new Set(
				(workspaces ?? []).flatMap((workspace) => workspace.sessions).filter((session) => session.movedTo || session.cloud).map((session) => session.id),
			);
			const done = pendingMove.sessionIds.filter((id) => moved.has(id));
			if (done.length > 0) {
				const review = new Set(pendingMove.suggestion.reviewSessionIds ?? []);
				emitSuggestionEvent("accepted", pendingMove.suggestion, pendingMove.surface, store.signals, {
					result: done.length === pendingMove.sessionIds.length ? "moved" : "partial",
					warnTicked: done.filter((id) => review.has(id)).length,
				});
				store.answer(pendingMove.suggestion, "accepted", Date.now(), 0);
				store.setPendingMove(undefined);
				return;
			}
			if (Date.now() - pendingMove.startedAt > PENDING_MOVE_TTL_MS) store.setPendingMove(undefined);
		};
		checkMoved();
		return queryClient.getQueryCache().subscribe((event) => {
			if (event.query.queryKey[0] === workspaceQueryOptions.queryKey[0]) checkMoved();
		});
	}, [pendingMove, queryClient]);

	return <MoveSessionsDialog />;
});

const EMPTY_ACTIVE_PROJECT_IDS: string[] = [];

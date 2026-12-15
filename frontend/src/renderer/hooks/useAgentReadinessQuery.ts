import { apiErrorException } from "../lib/api-error-exception";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { AgentCheckError } from "../lib/agent-check-error";
import { defaultProjectAgents, hasInstalledAgent, preferredAgentNeedsChecks, type ProjectAgentDefaults } from "../lib/agent-select-options";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { clientForHost } from "../lib/host-clients";
import { readProjectDefaults, withChosenAgents } from "../lib/project-defaults";

export type AgentReadiness = components["schemas"]["AgentReadinessResponse"];
export type AgentReadinessSnapshot = components["schemas"]["AgentReadinessSnapshot"];
export type AgentReadinessPurpose = components["schemas"]["EnsureAgentReadinessRequest"]["purpose"];

export const agentReadinessQueryKey = ["agent-readiness"] as const;
export const agentReadinessQueryKeyForHost = (hostId?: string) => hostId ? ["agent-readiness", hostId] as const : agentReadinessQueryKey;

async function fetchAgentReadiness(hostId?: string): Promise<AgentReadiness> {
	const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/agents/readiness");
	if (error) throw apiErrorException(error);
	return data as AgentReadiness;
}

export async function ensureAgentReadiness(
	agentIds: string[] = [],
	purpose: AgentReadinessPurpose = "display",
	hostId?: string,
): Promise<AgentReadiness> {
	const { data, error, response } = await (hostId ? clientForHost(hostId) : apiClient).POST("/api/v1/agents/readiness/ensure", {
		body: { agentIds, purpose },
	});
	if (error || !data) throw new AgentCheckError("Readiness refresh", error, response?.status);
	return data as AgentReadiness;
}

/**
 * Re-checks only the agents among agentIds whose binary or sign-in file changed
 * since their last check. Looking runs no process on the daemon.
 */
export async function ensureChangedAgentReadiness(
	agentIds: string[],
	purpose: AgentReadinessPurpose = "display",
	hostId?: string,
): Promise<AgentReadiness> {
	const { data, error, response } = await (hostId ? clientForHost(hostId) : apiClient).POST("/api/v1/agents/readiness/ensure", {
		body: { agentIds, purpose, onlyIfChanged: true },
	});
	if (error || !data) throw new AgentCheckError("Readiness refresh", error, response?.status);
	return data as AgentReadiness;
}

export function mergeAgentReadiness(
	current: AgentReadiness | undefined,
	next: AgentReadiness,
): AgentReadiness {
	if (!current || next.agents.length === 0) return next;
	const byID = new Map(current.agents.map((agent) => [agent.id, agent]));
	for (const agent of next.agents) byID.set(agent.id, agent);
	return { agents: [...byID.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

export function cacheAgentReadiness(queryClient: QueryClient, next: AgentReadiness, hostId?: string): void {
	queryClient.setQueryData<AgentReadiness>(agentReadinessQueryKeyForHost(hostId), (current) =>
		mergeAgentReadiness(current, next),
	);
}

export const agentReadinessQueryOptions = {
	queryKey: agentReadinessQueryKey,
	queryFn: fetchAgentReadiness,
	retry: 1,
	// Freshness belongs to the daemon coordinator. React Query only retains the
	// latest display copy and must never decide whether native work is required.
	staleTime: Number.POSITIVE_INFINITY,
	// Keep the last daemon snapshot for the lifetime of the renderer so returning
	// to Harness settings can paint immediately while its silent refresh runs.
	gcTime: Number.POSITIVE_INFINITY,
};

// Bounds the readiness wait so creating or starting a project never hangs on
// a daemon that accepted the request and stopped answering.
const PROJECT_AGENT_DEFAULTS_DEADLINE_MS = 5000;

// A launch can seed the renderer cache with a single agent. Selection needs the full host snapshot.
async function readProjectAgentSnapshot(queryClient: QueryClient, hostId?: string): Promise<AgentReadinessSnapshot[] | null> {
	let agents: AgentReadinessSnapshot[];
	try {
		agents = (await queryClient.fetchQuery({
			...agentReadinessQueryOptions,
			staleTime: 0,
			queryKey: agentReadinessQueryKeyForHost(hostId),
			queryFn: () => fetchAgentReadiness(hostId),
		})).agents;
	} catch {
		return null;
	}
	const noInstalled = !hasInstalledAgent(agents);
	const checkAll = preferredAgentNeedsChecks(agents) || noInstalled;
	const chosen = hostId ? null : readProjectDefaults();
	const checkOpenCode = [chosen?.workerAgent, chosen?.orchestratorAgent, defaultProjectAgents(agents).workerAgent].includes("opencode-v2")
		&& agents.some((agent) => agent.id === "opencode-v2" && agent.installation.state === "installed");
	if (checkAll || checkOpenCode) {
		try {
			// When the daemon already checked agents and cached them as not_installed or
			// unauthorized, display ensure returns that cache for 5 min. Force a refresh
			// so an agent installed or signed in moments ago is picked up immediately.
			const hasCachedFailure = noInstalled && agents.some(
				(agent) =>
					agent.installation.state === "not_installed" ||
					(agent.installation.state === "installed" && agent.authentication.state === "unauthorized"),
			);
			if (hasCachedFailure) {
				const { error } = await (hostId ? clientForHost(hostId) : apiClient).POST("/api/v1/agents/refresh");
				if (!error) {
					const refreshed = await fetchAgentReadiness(hostId);
					cacheAgentReadiness(queryClient, refreshed, hostId);
					agents = refreshed.agents;
				}
			} else {
				const ids = checkAll ? agents.map((agent) => agent.id) : ["opencode-v2"];
				const checked = await ensureAgentReadiness(ids, "display", hostId);
				cacheAgentReadiness(queryClient, checked, hostId);
				agents = mergeAgentReadiness({ agents }, checked).agents;
			}
		} catch {
			// Rank what we have.
		}
	}
	return agents;
}

// How long to wait for the daemon's current snapshot once the checks have
// outlasted PROJECT_AGENT_DEFAULTS_DEADLINE_MS.
const LATEST_AGENT_SNAPSHOT_MS = 2000;

function withinMs<T>(work: Promise<T>, ms: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), ms);
	});
	return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

async function readProjectAgentSnapshotWithDeadline(queryClient: QueryClient, hostId?: string): Promise<AgentReadinessSnapshot[] | null> {
	const checked = await withinMs(readProjectAgentSnapshot(queryClient, hostId), PROJECT_AGENT_DEFAULTS_DEADLINE_MS);
	if (checked) return checked;
	// The checks outlasted the limit, or the first read failed. The daemon keeps
	// checking and records each agent as it finishes, so rank what it knows now
	// rather than nothing (which would fall back to Claude Code even on a machine
	// that only has Codex).
	const latest = await withinMs(fetchAgentReadiness(hostId).then((readiness) => readiness.agents, () => null), LATEST_AGENT_SNAPSHOT_MS);
	return latest ?? queryClient.getQueryData<AgentReadiness>(agentReadinessQueryKeyForHost(hostId))?.agents ?? null;
}

/**
 * The agents a new project starts on. When readiness can't be loaded in time
 * it ranks nothing, so the project falls back to AO's default agent.
 */
export async function loadProjectAgentDefaults(queryClient: QueryClient, hostId?: string): Promise<ProjectAgentDefaults> {
	const agents = (await readProjectAgentSnapshotWithDeadline(queryClient, hostId)) ?? [];
	const ranked = defaultProjectAgents(agents);
	// The orchestrator and worker agents picked during onboarding are this
	// machine's; a remote host ranks its own.
	return hostId ? ranked : withChosenAgents(ranked, agents, readProjectDefaults());
}

export function useAgentReadinessQuery(enabled = true, hostId?: string) {
	return useQuery({
		...agentReadinessQueryOptions,
		queryKey: agentReadinessQueryKeyForHost(hostId),
		queryFn: () => fetchAgentReadiness(hostId),
		enabled,
	});
}

export function useEnsureAgentReadiness({
	agentIds = [],
	enabled = true,
	purpose = "display",
	hostId,
	retryOnError = false,
}: {
	agentIds?: string[];
	enabled?: boolean;
	purpose?: AgentReadinessPurpose;
	hostId?: string;
	retryOnError?: boolean;
} = {}): boolean {
	const queryClient = useQueryClient();
	const agentIDsKey = [...new Set(agentIds.filter(Boolean))].sort().join("\u0000");
	const normalizedIDs = useMemo(
		() => (agentIDsKey === "" ? [] : agentIDsKey.split("\u0000")),
		[agentIDsKey],
	);
	// A completion belongs to this exact request, never a previous host or
	// enabled period. Cached installation data alone cannot open this gate.
	const request = useMemo(() => ({}), [enabled, hostId, normalizedIDs, purpose, queryClient, retryOnError]);
	const [completedRequest, setCompletedRequest] = useState<object | null>(null);

	useEffect(() => {
		if (!enabled) return;
		let active = true;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		setCompletedRequest(null);
		const ensure = () => void ensureAgentReadiness(normalizedIDs, purpose, hostId)
			.then((next) => {
				if (!active) return;
				cacheAgentReadiness(queryClient, next, hostId);
				setCompletedRequest(request);
			})
			.catch(() => {
				// Keep cached display data, but never report a failed check as done.
				if (active && retryOnError) retryTimer = setTimeout(ensure, 30_000);
			});
		ensure();
		return () => {
			active = false;
			clearTimeout(retryTimer);
		};
	}, [enabled, hostId, normalizedIDs, purpose, queryClient, request, retryOnError]);
	return enabled && completedRequest === request;
}

/**
 * Keeps agent checks fresh while a create-project flow is open and returns the
 * loader for the agents a new project starts on.
 */
export function useProjectAgentDefaults(enabled: boolean, hostId?: string): () => Promise<ProjectAgentDefaults> {
	const queryClient = useQueryClient();
	useAgentReadinessQuery(enabled, hostId);
	useEnsureAgentReadiness({ enabled, hostId });
	return useCallback(() => loadProjectAgentDefaults(queryClient, hostId), [queryClient, hostId]);
}

/**
 * The agents a return to the app re-checks: every agent with sessions, every
 * agent not confirmed installed (the presence check runs no process), and every
 * installed agent whose last sign-in check did not pass, since the user may have
 * just fixed it in a terminal. An installed agent that is unused and signed in
 * is re-checked once its last sign-in check is an hour old, so a sign-out or an
 * uninstall outside AO still shows without a picker; until then, and for an
 * agent never checked, it waits for a picker or a launch to ask, so focus never
 * sets off a check of every agent on the machine. The daemon's display TTL
 * decides which of these actually run.
 */
// A check that did not finish keeps the last known state (authorized, say) but
// records why, so focus still re-checks it.
const AUTH_CHECK_FAILURE_CODES = new Set(["auth_check_inconclusive", "auth_check_timeout", "auth_check_failed"]);

/** How old an unused, signed-in agent's last sign-in check must be before a focus re-checks it. */
export const SIGNED_IN_FOCUS_RECHECK_MS = 60 * 60 * 1000;

export function focusReadinessIds(agents: AgentReadinessSnapshot[], now = Date.now()): string[] {
	return agents
		.filter((agent) =>
			agent.usageCount > 0 ||
			agent.installation.state !== "installed" ||
			((agent.authentication.checkedAt != null || agent.authentication.attemptedAt != null) &&
				(agent.authentication.state === "unauthorized" ||
					agent.authentication.state === "unknown" ||
					AUTH_CHECK_FAILURE_CODES.has(agent.authentication.reasonCode) ||
					signInCheckOlderThan(agent, now, SIGNED_IN_FOCUS_RECHECK_MS))),
		)
		.map((agent) => agent.id);
}

/**
 * The installed, unused, signed-in agents a focus leaves out: a return to the
 * app asks the daemon to re-check them only if their binary or sign-in file
 * changed, so an uninstall or a sign-out outside AO shows on the next focus
 * without running every agent's CLI.
 */
export function focusChangeCheckIds(agents: AgentReadinessSnapshot[], focusIds: string[]): string[] {
	const asked = new Set(focusIds);
	return agents
		.filter((agent) =>
			!asked.has(agent.id) &&
			agent.usageCount === 0 &&
			agent.installation.state === "installed" &&
			(agent.authentication.state === "authorized" || agent.authentication.state === "configured"),
		)
		.map((agent) => agent.id);
}

function signInCheckOlderThan(agent: AgentReadinessSnapshot, now: number, age: number): boolean {
	const last = Date.parse(agent.authentication.checkedAt ?? agent.authentication.attemptedAt ?? "");
	return Number.isFinite(last) && now - last >= age;
}

/**
 * A fresh readiness snapshot (fetching it runs no checks), so the agents a
 * return to the app re-checks reflect sessions started since the cache filled.
 */
export function loadAgentReadinessSnapshot(queryClient: QueryClient, hostId?: string): Promise<AgentReadiness> {
	return queryClient.fetchQuery({
		...agentReadinessQueryOptions,
		staleTime: 0,
		queryKey: agentReadinessQueryKeyForHost(hostId),
		queryFn: () => fetchAgentReadiness(hostId),
	});
}

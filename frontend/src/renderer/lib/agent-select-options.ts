import { SESSION_UNAVAILABLE_AGENTS, canStartSessions } from "../../../../packages/shared/session/session-unavailable-agents";
import { agentLabel, otherOpenCode } from "./agent-options";
import { defaultReviewerHarness } from "./reviewer-harnesses";

export type AgentInfo = {
	authentication: {
		state: "authorized" | "unauthorized" | "unknown" | "not_applicable" | "configured";
		freshness: "fresh" | "stale" | "checking";
	};
	effectiveReadiness: "ready" | "not_ready" | "unknown";
	builtIn?: boolean;
	id: string;
	installation: {
		state: "installed" | "not_installed" | "unknown";
		freshness: "fresh" | "stale" | "checking";
	};
	label: string;
	lastUsedAt?: string | null;
	usageCount: number;
};

export const DEFAULT_AGENT_PRIORITY = ["claude-code", "codex", "cursor", "opencode-v2", "opencode", "aider"] as const;
export const DEFAULT_AGENT_PRIORITY_RANK = new Map<string, number>(
	DEFAULT_AGENT_PRIORITY.map((agent, index) => [agent, index]),
);

export function agentOrderRank(agentOrder: readonly string[] | undefined, shownIds?: readonly string[]): Map<string, number> {
	const shown = shownIds ? new Set(shownIds) : undefined;
	const rank = new Map<string, number>();
	for (const id of agentOrder ?? []) {
		// One OpenCode entry is listed; a saved order naming its hidden sibling
		// keeps its place for the listed one. The first occurrence wins.
		const other = otherOpenCode(id);
		const canonical = other && shown?.has(other) && !shown.has(id) ? other : id;
		if (!rank.has(canonical)) rank.set(canonical, rank.size);
	}
	return rank;
}

/** Listed agents first in the user's order; unlisted agents compare equal here and fall through to the caller's own order. Zero for two unlisted. */
export function compareByAgentOrder(leftId: string, rightId: string, orderRank: Map<string, number>): number {
	const left = orderRank.get(leftId);
	const right = orderRank.get(rightId);
	if (left === undefined) return right === undefined ? 0 : 1;
	return right === undefined ? -1 : left - right;
}

export function sortedByAgentOrder<T extends { id: string }>(items: readonly T[], agentOrder: readonly string[] | undefined): T[] {
	if (!agentOrder?.length) return [...items];
	const orderRank = agentOrderRank(agentOrder, items.map((item) => item.id));
	return [...items].sort((left, right) => compareByAgentOrder(left.id, right.id, orderRank));
}

/**
 * The saved order after moving one agent one displayed step. Only listed
 * agents are pinned: an unlisted agent crossing the listed block joins the
 * order next to the neighbour it passed. When neither agent is listed yet,
 * the displayed prefix through the pair is pinned in its displayed order,
 * with the pair swapped, so the move swaps in place instead of sorting above
 * every unsaved agent. Agents below keep their automatic order, and ids the
 * display does not show keep their saved places. A saved id naming the
 * OpenCode entry the display hides stands for the listed one, and either
 * spelling takes one place.
 */
export function moveAgentOrder(
	savedOrder: readonly string[],
	displayedIds: readonly string[],
	agentId: string,
	direction: -1 | 1,
): string[] {
	const displayed = new Set(displayedIds);
	const saved: string[] = [];
	for (const id of savedOrder) {
		const other = otherOpenCode(id);
		const canonical = other && displayed.has(other) && !displayed.has(id) ? other : id;
		if (!saved.includes(canonical)) saved.push(canonical);
	}
	const displayedIndex = displayedIds.indexOf(agentId);
	const neighborIndex = displayedIndex + direction;
	const neighborId = displayedIndex >= 0 ? displayedIds[neighborIndex] : undefined;
	if (neighborId === undefined) return saved;
	const pair = direction < 0 ? [agentId, neighborId] : [neighborId, agentId];
	const savedIndex = saved.indexOf(agentId);
	const neighborSavedIndex = saved.indexOf(neighborId);
	if (neighborSavedIndex >= 0) {
		const without = saved.filter((id) => id !== agentId);
		const at = without.indexOf(neighborId) + (direction < 0 ? 0 : 1);
		without.splice(at, 0, agentId);
		return without;
	}
	if (savedIndex >= 0) {
		const without = saved.filter((id) => id !== agentId);
		without.splice(savedIndex, 0, ...pair);
		return without;
	}
	// Neither agent is listed yet. Listing only the pair would sort it ahead of
	// every unsaved agent above it, so pin the displayed prefix through the
	// pair as well; the swapped pair stays in place and the rest below keeps
	// its automatic order.
	const result = [...saved];
	for (const id of [...displayedIds.slice(0, Math.min(displayedIndex, neighborIndex)), ...pair]) {
		if (!result.includes(id)) result.push(id);
	}
	return result;
}

export type AgentStatusTone = "success" | "warning" | "muted";

export type RankedAgentOption = AgentInfo & {
	disabled: boolean;
	priorityRank: number;
	rank: number;
	status: string;
	statusTone: AgentStatusTone;
};

export function unknownAgentReadiness(id: string, label: string): AgentInfo {
	return {
		id,
		label,
		installation: {
			state: "unknown",
			freshness: "stale",
		},
		authentication: {
			state: "unknown",
			freshness: "stale",
		},
		effectiveReadiness: "unknown",
		usageCount: 0,
		lastUsedAt: null,
	};
}

export function withOneOpenCode<T extends AgentInfo>(agents: readonly T[]): T[] {
	const rank = (id: string) => ["not_installed", "unknown", "installed"].indexOf(agents.find((agent) => agent.id === id)?.installation.state ?? "");
	const hidden = rank("opencode") > rank("opencode-v2") ? "opencode-v2" : "opencode";
	return agents.filter((agent) => agent.id !== hidden)
		.map((agent) => otherOpenCode(agent.id) ? { ...agent, label: agentLabel(agent.id) } : agent);
}

export function listedAgentId(id: string, agents: readonly AgentInfo[] | undefined): string {
	const other = otherOpenCode(id);
	if (!agents || !other) return id;
	const state = (agentId: string) => agents.find((agent) => agent.id === agentId)?.installation.state ?? "not_installed";
	const moves = state(id) === "not_installed" || (id === "opencode" && state(other) === "installed");
	return moves && withOneOpenCode(agents).some((agent) => agent.id === other) ? other : id;
}

export function agentLabelCompare(a: AgentInfo, b: AgentInfo): number {
	return a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
}

export function agentUsageCompare(a: AgentInfo, b: AgentInfo): number {
	const byFrequency = (b.usageCount ?? 0) - (a.usageCount ?? 0);
	if (byFrequency !== 0) return byFrequency;
	const byRecency = (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? "");
	if (byRecency !== 0) return byRecency;
	return 0;
}

export type ProjectAgentDefaults = {
	workerAgent: string;
	orchestratorAgent: string;
	reviewerAgent: string;
};

// The daemon's own default agent, used when no agent could be checked at all.
const FALLBACK_PROJECT_AGENT = DEFAULT_AGENT_PRIORITY[0];

export function isConfirmedAgent(agent: Pick<AgentInfo, "installation" | "authentication">): boolean {
	return agent.installation.state === "installed" &&
		["authorized", "not_applicable", "configured"].includes(agent.authentication.state);
}

// How much AO knows about an agent: confirmed installed and signed in, found
// installed with sign-in not checked yet, or not checked at all.
function readinessTier(agent: AgentInfo): number {
	if (isConfirmedAgent(agent)) return 2;
	return agent.installation.state === "installed" ? 1 : 0;
}

/**
 * The agents a new project can start on, most preferred first. Agents AO found
 * installed and signed in come first, then agents it found installed but whose
 * sign-in it has not checked, then agents it has not checked at all, so an
 * agent that may not be installed never beats one that is. Within each group,
 * AO's integration priority decides. A saved agent order leads, in its own
 * order. Missing or signed-out agents
 * are left out. "configured" counts as signed in: AO cannot verify most
 * credentials, and that is not a reason to pass over an agent.
 */
export function preferredAgentList(agents: readonly AgentInfo[], agentOrder?: readonly string[]): string[] {
	const priority = (agent: AgentInfo) => DEFAULT_AGENT_PRIORITY_RANK.get(agent.id) ?? Number.MAX_SAFE_INTEGER;
	const orderRank = agentOrderRank(agentOrder, agents.map((agent) => agent.id));
	return agents
		.filter(isLaunchableAgent)
		.sort(
			(a, b) =>
				compareByAgentOrder(a.id, b.id, orderRank) ||
				readinessTier(b) - readinessTier(a) ||
				priority(a) - priority(b) ||
				agentLabelCompare(a, b),
		)
		.map((agent) => agent.id);
}

/**
 * Whether checks AO has not finished could still change the pick: the agent AO
 * prefers most among the usable ones is not confirmed yet. A snapshot taken
 * before the daemon's first checks reads "not checked" for every agent, and
 * ranking it would start the project on Claude Code even when only Codex is
 * installed.
 */
export function preferredAgentNeedsChecks(agents: readonly AgentInfo[]): boolean {
	const priority = (agent: AgentInfo) => DEFAULT_AGENT_PRIORITY_RANK.get(agent.id) ?? Number.MAX_SAFE_INTEGER;
	const first = agents
		.filter(isLaunchableAgent)
		.sort((a, b) => priority(a) - priority(b) || agentLabelCompare(a, b))[0];
	return first !== undefined && !isConfirmedAgent(first);
}

/**
 * A new project starts the worker and orchestrator on the most preferred agent;
 * project settings can change each one. Only the unattended-safe reviewers can
 * review by default (other reviewers need an explicit choice, and an older
 * remote host may not know them), so the reviewer is the most preferred of
 * those this machine has, and Claude Code, the daemon's own fallback, when it
 * has none.
 */
export function defaultProjectAgents(agents: readonly AgentInfo[], agentOrder?: readonly string[]): ProjectAgentDefaults {
	const ranked = preferredAgentList(agents, agentOrder);
	const top = ranked[0] ?? FALLBACK_PROJECT_AGENT;
	return {
		workerAgent: top,
		orchestratorAgent: top,
		reviewerAgent: ranked.find((id) => defaultReviewerHarness(id) === id) ?? defaultReviewerHarness(top),
	};
}

function agentStatus(agent: AgentInfo): Pick<RankedAgentOption, "status" | "statusTone"> {
	const unavailable = SESSION_UNAVAILABLE_AGENTS.get(agent.id);
	if (unavailable) {
		return { status: unavailable, statusTone: "muted" };
	}
	if (agent.installation.state === "not_installed") {
		return { status: "Needs install", statusTone: "muted" };
	}
	if (agent.authentication.state === "unauthorized") {
		return { status: "Needs auth", statusTone: "warning" };
	}
	if (agent.installation.state === "unknown") {
		return { status: "Install unknown", statusTone: "warning" };
	}
	if (agent.authentication.state === "unknown") {
		// Inconclusive checks belong on Agent Harnesses, not in agent pickers.
		return { status: "", statusTone: "muted" };
	}
	// Keep credential verification details on Agent Harnesses. A configured
	// credential stays neutral rather than inheriting the known-good tone.
	if (agent.authentication.state === "configured") {
		return { status: "", statusTone: "muted" };
	}
	// Known-good agents stay selectable even while stale or checking; freshness
	// is informative coordinator state, not a reason for the renderer to block.
	return { status: "", statusTone: "success" };
}

/** Cached known-good agents remain usable while the daemon refreshes them. */
export function isReadyAgent(agent: AgentInfo): boolean {
	return canStartSessions(agent.id) && agent.installation.state === "installed" &&
		(agent.authentication.state === "authorized" || agent.authentication.state === "not_applicable");
}

/** Compiled into Orchestrator, so the user never installed it. */
export function isBuiltInAgent(agent: Pick<AgentInfo, "builtIn"> | undefined): boolean {
	return agent?.builtIn === true;
}

/** A built-in agent the user has not given a provider: present, but nothing they set up. */
export function isUnusedBuiltInAgent(agent: Pick<AgentInfo, "builtIn" | "authentication"> | undefined): boolean {
	return isBuiltInAgent(agent) && agent?.authentication.state === "unauthorized";
}

/** Unknown readiness is not a rejection; only definite failures block launch. */
export function isLaunchableAgent(agent: AgentInfo): boolean {
	return canStartSessions(agent.id) && agent.installation.state !== "not_installed" && agent.authentication.state !== "unauthorized";
}

/**
 * Whether AO has found a launchable agent installed. A pick saved to an
 * existing project needs one: with every agent unchecked the ranking always
 * starts with Claude Code, installed or not.
 */
export function hasInstalledAgent(agents: readonly AgentInfo[]): boolean {
	return agents.some((agent) => isLaunchableAgent(agent) && agent.installation.state === "installed");
}

export function buildRankedAgentOptions({
	agents,
	priorityRank,
	agentOrder,
	fallbackAgents,
	filter,
}: {
	agents?: AgentInfo[];
	priorityRank: Map<string, number>;
	agentOrder?: readonly string[];
	fallbackAgents: AgentInfo[];
	filter?: (agent: AgentInfo) => boolean;
}): RankedAgentOption[] {
	const listed = withOneOpenCode(agents ?? fallbackAgents);
	const orderRank = agentOrderRank(agentOrder, listed.map((agent) => agent.id));
	return listed
		.filter((agent) => (filter ? filter(agent) : true))
		.map((agent) => {
			const isInstallationUnknown = agent.installation.state === "unknown";
			// Configured ranks with unknown, not below it: a credential AO could
			// not validate is still more evidence than no observation at all,
			// and neither is a reason to make the agent unselectable.
			const isAuthUnknown =
				agent.authentication.state === "unknown" || agent.authentication.state === "configured";
			const isAuthorized =
				agent.authentication.state === "authorized" || agent.authentication.state === "not_applicable";
			const isDefinitelyUnavailable = !canStartSessions(agent.id) ||
				agent.installation.state === "not_installed" || agent.authentication.state === "unauthorized";
			const isSelectable = !isDefinitelyUnavailable;
			const rank = !canStartSessions(agent.id)
				? 3
				: isAuthorized && agent.installation.state === "installed"
					? 0
					: !isDefinitelyUnavailable && (isInstallationUnknown || isAuthUnknown)
						? 1
						: agent.installation.state === "installed"
							? 2
							: 3;
			return {
				...agent,
				disabled: !isSelectable,
				priorityRank: priorityRank.get(agent.id) ?? Number.MAX_SAFE_INTEGER,
				rank,
				...agentStatus(agent),
			};
		})
		.sort(
			(a, b) =>
				compareByAgentOrder(a.id, b.id, orderRank) ||
				a.rank - b.rank ||
				agentUsageCompare(a, b) ||
				a.priorityRank - b.priorityRank ||
				agentLabelCompare(a, b),
		);
}

/** Installed, with a sign-in that works, is not needed, or has credentials not yet verified. */
export function startsLocally(agent: AgentInfo): boolean {
	return agent.installation.state === "installed" && (isReadyAgent(agent) || agent.authentication.state === "configured");
}

export type ComposerAgentChoice = { id: string; label: string; unavailable?: string };

/**
 * The agents the composer's picker offers, ranked as in New Task. Chat agents and installed agents
 * that are signed out are still offered dimmed with the reason, so the picker opens their setup.
 */
export function composerAgentChoices({ agents, cloud, hostId, launchableLocalDefault, chatAgents, agentOrder, fallbackAgents, reasons }: {
	agents: readonly AgentInfo[] | undefined;
	cloud: boolean;
	hostId?: string;
	launchableLocalDefault?: string;
	chatAgents: readonly string[];
	agentOrder?: readonly string[];
	fallbackAgents: readonly AgentInfo[];
	reasons: { notInstalled: string; notSignedIn: string; needsSetup: string };
}): ComposerAgentChoice[] {
	const ranked = buildRankedAgentOptions({
		agents: agents ? [...agents] : undefined,
		priorityRank: DEFAULT_AGENT_PRIORITY_RANK,
		agentOrder: cloud ? undefined : agentOrder,
		fallbackAgents: [...fallbackAgents],
	});
	if (!agents) return ranked.map(({ id, label }) => ({ id, label }));
	const runs = hostId ? isLaunchableAgent : startsLocally;
	const offeredForSetup = (agent: AgentInfo) => !cloud && (chatAgents.includes(agent.id) || agent.authentication.state === "unauthorized");
	return ranked.flatMap((agent) => {
		if (agent.id === launchableLocalDefault || runs(agent)) return [{ id: agent.id, label: agent.label }];
		if (!offeredForSetup(agent)) return [];
		const unavailable = agent.installation.state === "not_installed" ? reasons.notInstalled
			: agent.authentication.state === "unauthorized" ? reasons.notSignedIn
			: reasons.needsSetup;
		return [{ id: agent.id, label: agent.label, unavailable }];
	});
}

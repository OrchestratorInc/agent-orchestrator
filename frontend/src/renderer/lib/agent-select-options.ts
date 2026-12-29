import { SESSION_UNAVAILABLE_AGENTS, canStartSessions } from "../../../../packages/shared/session/session-unavailable-agents";
import { agentLabel, otherOpenCode } from "./agent-options";
import { defaultReviewerHarness } from "./reviewer-harnesses";

export type AgentInfo = {
	authentication: {
		state: "authorized" | "unauthorized" | "unknown" | "not_applicable" | "configured";
		freshness: "fresh" | "stale" | "checking";
		reasonCode?: string;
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
 * AO's integration priority decides. Missing or signed-out agents
 * are left out. "configured" counts as signed in: AO cannot verify most
 * credentials, and that is not a reason to pass over an agent.
 */
export function preferredAgentList(agents: readonly AgentInfo[]): string[] {
	const priority = (agent: AgentInfo) => DEFAULT_AGENT_PRIORITY_RANK.get(agent.id) ?? Number.MAX_SAFE_INTEGER;
	return agents
		.filter(isLaunchableAgent)
		.sort(
			(a, b) =>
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
export function defaultProjectAgents(agents: readonly AgentInfo[]): ProjectAgentDefaults {
	const ranked = preferredAgentList(agents);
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

/** Installed and not known to be signed out; the daemon checks an unknown sign-in at launch. */
export function isInstalledLaunchableAgent(agent: AgentInfo): boolean {
	return agent.installation.state === "installed" && isLaunchableAgent(agent);
}

/**
 * Whether AO has found a launchable agent installed. A pick saved to an
 * existing project needs one: with every agent unchecked the ranking always
 * starts with Claude Code, installed or not.
 */
export function hasInstalledAgent(agents: readonly AgentInfo[]): boolean {
	return agents.some(isInstalledLaunchableAgent);
}

export function buildRankedAgentOptions({
	agents,
	priorityRank,
	fallbackAgents,
	filter,
}: {
	agents?: AgentInfo[];
	priorityRank: Map<string, number>;
	fallbackAgents: AgentInfo[];
	filter?: (agent: AgentInfo) => boolean;
}): RankedAgentOption[] {
	return withOneOpenCode(agents ?? fallbackAgents)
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
				a.rank - b.rank ||
				agentUsageCompare(a, b) ||
				a.priorityRank - b.priorityRank ||
				agentLabelCompare(a, b),
		);
}

/** Installed, with a sign-in that works, is not needed, or has credentials not yet verified. */
export function startsLocally(agent: AgentInfo): boolean {
	return canStartSessions(agent.id) && agent.installation.state === "installed" && (isReadyAgent(agent) || agent.authentication.state === "configured");
}

/** OpenCode 2 with no provider connected: its free models still run, but its sign-in never reads as confirmed. */
export function runsFreeModelsOnly(agent: AgentInfo): boolean {
	return agent.id === "opencode-v2" && agent.installation.state === "installed" &&
		agent.authentication.state === "unknown" && agent.authentication.reasonCode === "auth_no_connections";
}

export type ComposerAgentChoice = { id: string; label: string; unavailable?: string };

/**
 * The agents the composer's picker offers, ranked as in New Task. Chat agents and installed agents
 * that are signed out are still offered dimmed with the reason, so the picker opens their setup. An
 * installed agent that cannot start sessions is listed with that reason, with no setup to open.
 */
export function composerAgentChoices({ agents, cloud, standalone, hostId, chatAgents, fallbackAgents, reasons }: {
	agents: readonly AgentInfo[] | undefined;
	cloud: boolean;
	standalone?: boolean;
	hostId?: string;
	chatAgents: readonly string[];
	fallbackAgents: readonly AgentInfo[];
	reasons: { notInstalled: string; notSignedIn: string; needsSetup: string; cannotStart: string };
}): ComposerAgentChoice[] {
	const ranked = buildRankedAgentOptions({ agents: agents ? [...agents] : undefined, priorityRank: DEFAULT_AGENT_PRIORITY_RANK, fallbackAgents: [...fallbackAgents] });
	if (!agents) return ranked.filter(({ id }) => canStartSessions(id)).map(({ id, label }) => ({ id, label }));
	const runs = hostId ? isLaunchableAgent : standalone ? isInstalledLaunchableAgent : startsLocally;
	const offeredForSetup = (agent: AgentInfo) => !cloud && (chatAgents.includes(agent.id) || agent.authentication.state === "unauthorized");
	return ranked.flatMap((agent) => {
		if (runs(agent)) return [{ id: agent.id, label: agent.label }];
		if (!canStartSessions(agent.id)) {
			return !cloud && agent.installation.state === "installed" ? [{ id: agent.id, label: agent.label, unavailable: reasons.cannotStart }] : [];
		}
		if (!offeredForSetup(agent)) return [];
		const unavailable = agent.installation.state === "not_installed" ? reasons.notInstalled
			: agent.authentication.state === "unauthorized" ? reasons.notSignedIn
			: reasons.needsSetup;
		return [{ id: agent.id, label: agent.label, unavailable }];
	});
}

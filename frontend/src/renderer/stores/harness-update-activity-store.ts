import { create } from "zustand";
import { isActiveInstallJob, isFailedInstallJob, type InstallJob } from "../hooks/useHarnessUpdates";
import { AGENT_OPTIONS, type AgentId } from "../lib/agent-options";

/** How long a finished update reads as done in the sidebar before the strip clears. */
export const HARNESS_UPDATE_DONE_MS = 4_000;

/** How a harness job this launch watched run ended. */
export type HarnessUpdateOutcome = {
	agentId: AgentId;
	status: "succeeded" | "failed";
	job: InstallJob;
	/** Order of arrival, newest highest. */
	seq: number;
};

type HarnessUpdateActivityState = {
	/** Harness jobs seen running, so only a run that ended while the app watched reports an outcome. */
	running: ReadonlySet<AgentId>;
	outcomes: Partial<Record<AgentId, HarnessUpdateOutcome>>;
	/** Feeds the shared install-jobs list; safe to call from every reader. */
	observe: (jobs: readonly InstallJob[] | undefined) => void;
	/** The person has seen this outcome (opened it, or a new run replaced it). */
	clear: (agentId: AgentId) => void;
};

const AGENTS = new Set<string>(AGENT_OPTIONS);
const isAgentJob = (job: InstallJob): job is InstallJob & { target: AgentId } => AGENTS.has(job.target);

let seq = 0;

export const useHarnessUpdateActivityStore = create<HarnessUpdateActivityState>((set, get) => ({
	running: new Set(),
	outcomes: {},
	observe: (jobs) => {
		if (!jobs) return;
		const { running, outcomes } = get();
		let nextRunning: Set<AgentId> | undefined;
		let nextOutcomes: Partial<Record<AgentId, HarnessUpdateOutcome>> | undefined;
		for (const job of jobs) {
			if (!isAgentJob(job)) continue;
			const agentId = job.target;
			if (isActiveInstallJob(job)) {
				if (!running.has(agentId)) (nextRunning ??= new Set(running)).add(agentId);
				// A new run replaces whatever the last one left behind.
				if (outcomes[agentId]) delete (nextOutcomes ??= { ...outcomes })[agentId];
				continue;
			}
			if (!running.has(agentId)) continue;
			(nextRunning ??= new Set(running)).delete(agentId);
			const status = job.status === "succeeded" ? "succeeded" : isFailedInstallJob(job) ? "failed" : undefined;
			if (!status) continue;
			const outcome: HarnessUpdateOutcome = { agentId, status, job, seq: ++seq };
			(nextOutcomes ??= { ...outcomes })[agentId] = outcome;
			if (status === "succeeded") {
				window.setTimeout(() => {
					// Only this outcome: a later run's result stays.
					if (get().outcomes[agentId] === outcome) get().clear(agentId);
				}, HARNESS_UPDATE_DONE_MS);
			}
		}
		if (nextRunning || nextOutcomes) set({ running: nextRunning ?? running, outcomes: nextOutcomes ?? outcomes });
	},
	clear: (agentId) => {
		const { outcomes } = get();
		if (!outcomes[agentId]) return;
		const next = { ...outcomes };
		delete next[agentId];
		set({ outcomes: next });
	},
}));

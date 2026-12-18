import { create } from "zustand";
import { isActiveInstallJob, isFailedInstallJob, type InstallJob } from "../hooks/useHarnessUpdates";
import { AGENT_OPTIONS, type AgentId } from "../lib/agent-options";

export const HARNESS_UPDATE_DONE_MS = 4_000;

export type HarnessUpdateOutcome = {
	agentId: AgentId;
	status: "succeeded" | "failed";
	job: InstallJob;
	seq: number;
};

type HarnessUpdateActivityState = {
	/** Agents seen with an active job, keyed to that job's start time. */
	running: ReadonlyMap<AgentId, string | undefined>;
	outcomes: Partial<Record<AgentId, HarnessUpdateOutcome>>;
	observe: (jobs: readonly InstallJob[] | undefined) => void;
	clear: (agentId: AgentId) => void;
};

const AGENTS = new Set<string>(AGENT_OPTIONS);
const isAgentJob = (job: InstallJob): job is InstallJob & { target: AgentId } => AGENTS.has(job.target);

let seq = 0;

export const useHarnessUpdateActivityStore = create<HarnessUpdateActivityState>((set, get) => ({
	running: new Map(),
	outcomes: {},
	observe: (jobs) => {
		if (!jobs) return;
		const { running, outcomes } = get();
		let nextRunning: Map<AgentId, string | undefined> | undefined;
		let nextOutcomes: Partial<Record<AgentId, HarnessUpdateOutcome>> | undefined;
		for (const job of jobs) {
			if (!isAgentJob(job)) continue;
			const agentId = job.target;
			const startedAt = job.startedAt ?? undefined;
			if (isActiveInstallJob(job)) {
				if (!running.has(agentId) || running.get(agentId) !== startedAt) (nextRunning ??= new Map(running)).set(agentId, startedAt);
				if (outcomes[agentId]) delete (nextOutcomes ??= { ...outcomes })[agentId];
				continue;
			}
			if (!running.has(agentId)) continue;
			const watched = running.get(agentId);
			(nextRunning ??= new Map(running)).delete(agentId);
			// After a daemon restart the list can hold an older run's result, not the one watched.
			if (watched && startedAt && watched !== startedAt) continue;
			const status = job.status === "succeeded" ? "succeeded" : isFailedInstallJob(job) ? "failed" : undefined;
			if (!status) continue;
			const outcome: HarnessUpdateOutcome = { agentId, status, job, seq: ++seq };
			(nextOutcomes ??= { ...outcomes })[agentId] = outcome;
			if (status === "succeeded") {
				window.setTimeout(() => {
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

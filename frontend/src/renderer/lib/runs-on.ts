import { create } from "zustand";
import type { CloudCpBillingSummary } from "./cloud-cp";
import { PLAN_REFUSAL_CODES } from "./cloud-cp/client";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../types/workspace";
import { paymentProblem, planUsageBanner, plansApply, runningSlots } from "./plan-usage";

/** Where new work runs: Auto (""), the orchestrator's computer, Cloud, or a remote host by its id. */
export type RunsOn = string;
export const RUNS_ON_AUTO = "";
export const RUNS_ON_COMPUTER = "computer";
export const RUNS_ON_CLOUD = "cloud";

/**
 * What the person picked for the task being written, by orchestrator, and the
 * code Cloud refused its start with until the picker has asked what to do. A
 * pick switches the page to that place's project, which mounts a new page, and
 * a send takes the picker away while the task starts, so both are kept here
 * until no New session page is open.
 */
export const useRunsOnPick = create<{ key: string; picked?: RunsOn; refused?: string }>(() => ({ key: "" }));
let openPages = 0;

/** Held by the page for as long as it is open. */
export function holdRunsOnPick(): () => void {
	openPages += 1;
	return () => {
		openPages -= 1;
		setTimeout(() => {
			if (openPages === 0) useRunsOnPick.setState({ key: "" }, true);
		}, 0);
	};
}

/**
 * Why Cloud can't take one more worker now, or undefined when it can. Unknown
 * counts as room: the control plane has the last word when the worker starts.
 */
export function cloudFull(summary: CloudCpBillingSummary | undefined): "plan" | "payment" | "slots" | "hours" | undefined {
	if (!summary || !plansApply(summary)) return undefined;
	if (!summary.entitled && !(summary.freeCloud?.eligible && summary.freeCloud.minutesLeft > 0)) return paymentProblem(summary) ? "payment" : "plan";
	const banner = planUsageBanner(summary);
	if (!banner) return slotRefusal(summary, "worker") ? "slots" : undefined;
	return banner.kind === "slotsFull" ? "slots" : banner.kind === "payment" ? "payment" : "hours";
}

/**
 * The code Cloud refuses a start of this kind with while no session ends, by
 * the plan's own numbers: the slots it keeps for orchestrators are not a
 * worker's. Undefined when there is room, or nothing says.
 */
export function slotRefusal(summary: CloudCpBillingSummary | undefined, kind: "worker" | "orchestrator"): string | undefined {
	if (!summary?.entitled || !plansApply(summary)) return undefined;
	const { limits, usage } = summary;
	if (!limits || !usage) return undefined;
	if (limits.maxActiveSandboxes > 0 && usage.activeOrchestrators + usage.activeWorkers >= limits.maxActiveSandboxes) return "SESSION_LIMIT_REACHED";
	if (kind === "orchestrator" && limits.orchestratorSlots > 0) return usage.runningOrchestrators >= limits.orchestratorSlots ? "ORCHESTRATOR_SLOTS_FULL" : undefined;
	const running = usage.runningWorkers + (kind === "orchestrator" ? usage.runningOrchestrators : 0);
	return running >= runningSlots(limits) - limits.orchestratorSlots ? "WORKER_SLOTS_FULL" : undefined;
}

/** The same, from the code Cloud refused a start with. */
export function fullFromRefusal(code: string | undefined): ReturnType<typeof cloudFull> {
	if (!code || !PLAN_REFUSAL_CODES.has(code)) return undefined;
	if (code === "PLAN_REQUIRED" || code === "FREE_CLOUD_USED") return "plan";
	return code.endsWith("_SLOTS_FULL") || code === "SESSION_LIMIT_REACHED" ? "slots" : "hours";
}

/** What a New session page asks its picker before a send. */
export type RunsOnGate = {
	/** Auto with both this computer and Cloud full asks first; false is "wait". */
	before: () => Promise<boolean>;
};

/** The place a project stands for. */
export function placeOf(project: Pick<WorkspaceSummary, "kind" | "hostId">): RunsOn {
	return project.hostId ?? (project.kind === CLOUD_PROJECT_KIND ? RUNS_ON_CLOUD : RUNS_ON_COMPUTER);
}

export type AutoChoice = {
	place: typeof RUNS_ON_COMPUTER | typeof RUNS_ON_CLOUD;
	/** Why it is not the usual place. */
	why?: "busy" | "cloudFull";
	/** The computer is busy and Cloud has no room: the person decides. */
	ask?: boolean;
};

/**
 * Auto: beside the orchestrator, except that a busy computer hands the work to
 * Cloud when Cloud can take it, and a full Cloud hands it to the computer.
 * Remote hosts are only ever picked or named.
 */
export function autoChoice({ home, onComputer, inCloud, busy, full }: {
	/** Where the orchestrator runs. */
	home: RunsOn;
	/** The project has a place on this computer. */
	onComputer: boolean;
	/** The project has a place in Cloud. */
	inCloud: boolean;
	/** This computer is short of memory or runs on battery. */
	busy: boolean;
	/** Cloud can't take one more worker. */
	full: boolean;
}): AutoChoice {
	if (!onComputer) return { place: RUNS_ON_CLOUD, ...(full ? { ask: true } : {}) };
	if (home === RUNS_ON_CLOUD && inCloud) {
		if (!full) return { place: RUNS_ON_CLOUD };
		return { place: RUNS_ON_COMPUTER, why: "cloudFull", ...(busy ? { ask: true } : {}) };
	}
	if (!busy || !inCloud) return { place: RUNS_ON_COMPUTER };
	return full ? { place: RUNS_ON_COMPUTER, why: "cloudFull", ask: true } : { place: RUNS_ON_CLOUD, why: "busy" };
}

/**
 * How many workers Cloud has room for beside an orchestrator that starts there
 * too, or undefined when nothing limits them here: no plan applies, or the
 * numbers are not known.
 */
export function workerRoomBesideOrchestrator(summary: CloudCpBillingSummary | undefined): number | undefined {
	if (!summary || !plansApply(summary)) return undefined;
	const { limits, usage } = summary;
	if (!limits || !usage) return undefined;
	// Without slots of its own it takes one of the workers'.
	const running = runningSlots(limits) - Math.max(1, limits.orchestratorSlots) - usage.runningWorkers;
	const total = limits.maxActiveSandboxes > 0 ? limits.maxActiveSandboxes - 1 - usage.activeOrchestrators - usage.activeWorkers : running;
	return Math.max(0, Math.min(running, total));
}

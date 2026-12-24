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
 * What the person picked for the task being written, by orchestrator. A pick
 * switches the page to that place's project, which mounts a new picker, so it
 * is kept here until no New session page is open.
 */
export const useRunsOnPick = create<{ key: string; picked?: RunsOn }>(() => ({ key: "" }));
let openPickers = 0;

export function holdRunsOnPick(): () => void {
	openPickers += 1;
	return () => {
		openPickers -= 1;
		setTimeout(() => {
			if (openPickers === 0) useRunsOnPick.setState({ key: "", picked: undefined }, true);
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
	if (!banner) return undefined;
	return banner.kind === "slotsFull" ? "slots" : banner.kind === "payment" ? "payment" : "hours";
}

/** The same, from the code Cloud refused a start with. */
export function fullFromRefusal(code: string | undefined): ReturnType<typeof cloudFull> {
	if (!code || !PLAN_REFUSAL_CODES.has(code)) return undefined;
	if (code === "PLAN_REQUIRED" || code === "FREE_CLOUD_USED") return "plan";
	return code.endsWith("_SLOTS_FULL") || code === "SESSION_LIMIT_REACHED" ? "slots" : "hours";
}

/** What a New session page asks its picker around a send. */
export type RunsOnGate = {
	/** Auto with both this computer and Cloud full asks first; false is "wait". */
	before: () => Promise<boolean>;
	/** Cloud refused the start: when its plan is why, the person is offered this computer. */
	refused: (code: string | undefined) => void;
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
 * How many more sessions Cloud can run now, or undefined when nothing limits
 * them here: no plan applies, or the numbers are not known.
 */
export function cloudRoom(summary: CloudCpBillingSummary | undefined): number | undefined {
	if (!summary || !plansApply(summary)) return undefined;
	const { limits, usage } = summary;
	if (!limits || !usage) return undefined;
	const running = runningSlots(limits) - usage.runningOrchestrators - usage.runningWorkers;
	const total = limits.maxActiveSandboxes > 0 ? limits.maxActiveSandboxes - usage.activeOrchestrators - usage.activeWorkers : running;
	return Math.max(0, Math.min(running, total));
}

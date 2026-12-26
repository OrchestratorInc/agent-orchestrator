// What the app last read of the Cloud plan, sent to the daemon with the state
// report so `ao budget` can show it to someone who never ran `ao login`. It
// reads nothing itself.

import type { components } from "../../../api/schema";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../../types/workspace";
import type { CloudCpBillingSummary } from "../cloud-cp/types";

export type CloudBillingReport = components["schemas"]["BudgetCloudBilling"];

export function cloudBillingReport(input: {
	signedIn: boolean;
	/** The organization has plans; undefined while that is not known. */
	selfServeBilling: boolean | undefined;
	billing: CloudCpBillingSummary | undefined;
	/** When billing was read, in ms. */
	readAt: number;
	now: number;
	/** The control plane's ID for the person. */
	me: string | undefined;
	workspaces: readonly WorkspaceSummary[] | undefined;
}): CloudBillingReport | undefined {
	const { signedIn, selfServeBilling, billing, readAt, now, me } = input;
	if (!signedIn || selfServeBilling === undefined) return undefined;
	let report: CloudBillingReport;
	if (!selfServeBilling) {
		// An organization without plans: the app never reads a summary for it.
		report = { readAt: new Date(now).toISOString(), summary: { enabled: false } };
	} else if (billing && readAt > 0) {
		const { enabled, exempt, billingMode, plan, entitled, usage, credits, freeCloud } = billing;
		report = { readAt: new Date(readAt).toISOString(), summary: { enabled, exempt, billingMode, plan, entitled, usage, credits, freeCloud } };
	} else {
		return undefined;
	}
	const projects = (input.workspaces ?? []).filter((workspace) => workspace.kind === CLOUD_PROJECT_KIND);
	if (!me || projects.length === 0) return report;
	report.machinesRead = true;
	report.machines = projects
		.flatMap((project) => project.sessions)
		.filter((session) => session.kind === "worker" && !session.isTerminated && session.activity?.state === "idle" &&
			session.cloud?.createdByUserId === me && session.cloud.observedState === "running" && Number.isFinite(Date.parse(session.updatedAt)))
		.map((session) => ({ sessionId: session.id, title: session.title.slice(0, 200), harness: session.provider, idleSince: new Date(session.updatedAt).toISOString() }));
	return report;
}

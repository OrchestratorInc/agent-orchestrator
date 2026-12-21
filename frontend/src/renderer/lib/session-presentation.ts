import {
	attentionZone,
	attentionZoneOrder,
	boardAttentionZoneOrder,
	boardKanbanColumnOrder,
	getAgentActivityView as getPortableAgentActivityView,
	getAttentionZoneView as getPortableAttentionZoneView,
	getAttentionZoneViewForZone as getPortableAttentionZoneViewForZone,
	getKanbanColumnView as getPortableKanbanColumnView,
	getSessionStatusView as getPortableSessionStatusView,
	getSessionTimelinePillView as getPortableSessionTimelinePillView,
	isAgentActivityWorking,
	isSessionIdle,
	type AgentActivityView,
	type AttentionZone,
	type AttentionZoneView,
	type KanbanColumn,
	type KanbanColumnView,
	type ProductUITranslator,
	type SessionStatusView,
	type SessionTimelinePillStatus,
	type SessionTimelinePillView,
} from "@aoagents/product-ui";
import type { TFunction } from "i18next";
import { appI18n, type MessageKey } from "../i18n";
import { toKanbanColumn, type SessionActivity, type SessionStatus, type SessionUsageLimit } from "../types/workspace";

function translator(t: TFunction): ProductUITranslator {
	return (key, values) => t(key as MessageKey, values);
}

export function getAgentActivityView(
	activity?: SessionActivity | null,
	t: TFunction = appI18n.t,
): AgentActivityView {
	return getPortableAgentActivityView(activity, translator(t));
}

export function getSessionStatusView(
	status: SessionStatus,
	t: TFunction = appI18n.t,
): SessionStatusView {
	return getPortableSessionStatusView(status, translator(t));
}

export function getAttentionZoneView(
	status: SessionStatus,
	t: TFunction = appI18n.t,
): AttentionZoneView {
	return getPortableAttentionZoneView(status, translator(t));
}

export function getAttentionZoneViewForZone(
	zone: AttentionZone,
	t: TFunction = appI18n.t,
): AttentionZoneView {
	return getPortableAttentionZoneViewForZone(zone, translator(t));
}

export type SessionStatusDotView = {
	className: string;
	breathe: boolean;
	/** The agent is waiting on the user; the sidebar swaps the dot for a question mark. */
	needsInput?: true;
};

// The session dot carries two independent signals. Colour matches the card on
// the board: the lane the session sits in (building, validating, in review,
// ready; a merged PR is purple), which survives a running agent — `status` is
// activity-first, so it collapses to `working` the moment an agent wakes and
// would otherwise take every pull request tone with it. A session that needs
// the user overrides the lane with the card's needs-attention tone. Finished
// sessions (archive lane) go grey.
//
// Motion stays on raw agent activity, except once the PR is done for good
// (merged or closed): the card drops its loader there, so the dot holds still
// even if the agent keeps running.
export function getSessionStatusDotView(
	session: {
		activity?: SessionActivity | null;
		displayStatus?: string;
		kanbanColumn?: KanbanColumn;
		scmStatus?: SessionStatus;
		status: SessionStatus;
		usageLimit?: SessionUsageLimit | null;
	},
	t: TFunction = appI18n.t,
): SessionStatusDotView {
	const breathe = isAgentActivityWorking(session.activity);
	const sectionStatus: SessionStatus = session.scmStatus ?? session.status;
	const dot = (className: string): SessionStatusDotView => ({ className, breathe });

	if (session.displayStatus === "Closed without merge") {
		return { className: getSessionStatusView("exited", t).dotClassName, breathe: false };
	}
	if (sectionStatus === "exited") return dot("bg-passive");
	if (sessionNeedsInput(session)) return { ...dot("bg-status-needs-you"), needsInput: true };
	if (!breathe && session.usageLimit) return dot("bg-warning");
	if (sessionNeedsYou(session)) return dot("bg-status-needs-you");

	const column = toKanbanColumn(session.kanbanColumn, sectionStatus);
	// The card paints a merged PR purple inside the Ready lane; the dot follows.
	const merged = session.displayStatus ? session.displayStatus === "Merged" : sectionStatus === "merged";
	if (column === "ready" && merged) {
		return { className: getSessionStatusView("merged", t).dotClassName, breathe: false };
	}
	return dot(getKanbanColumnView(column, t).dotClassName);
}

/**
 * The things a sidebar row may flag, in order of how much they ask of the
 * user. Everything else (working aside, which has its own spinner) is quiet, so
 * the few icons that appear stand out:
 *  - "input", amber question mark: the agent stopped to ask you something
 *    (a question, a decision or a permission prompt)
 *  - "attention", red: something went wrong that you have to fix (CI failing,
 *    merge conflicts or changes requested)
 *  - "ready", green: a PR you can merge
 *  - "review", amber alert: a person's review is next (same amber as "input";
 *    the shape tells them apart)
 *  - "merged", purple and dimmed: a PR that has landed, nothing left to do
 */
export type SessionRowMarker = "input" | "limit" | "attention" | "ready" | "review" | "merged";

/**
 * What a sidebar row says about its session, if anything, from the daemon's
 * display status (with a fallback to the status for an older daemon). Idle,
 * exited, draft, AO's active review and closed sessions get no marker: they need
 * nothing from the user, and the hover card has the detail.
 */
export function getSessionRowMarker(session: {
	activity?: SessionActivity | null;
	displayStatus?: string;
	kanbanColumn?: KanbanColumn;
	provisionState?: string;
	scmStatus?: SessionStatus;
	status: SessionStatus;
	usageLimit?: SessionUsageLimit | null;
}): SessionRowMarker | null {
	const sectionStatus: SessionStatus = session.scmStatus ?? session.status;
	const display = session.displayStatus;
	if (display === "Terminated" || sectionStatus === "terminated" || display === "Closed without merge") return null;

	if (sessionNeedsInput(session)) return "input";
	if (session.usageLimit && !isSessionRowWorking(session)) return "limit";
	if (display === "CI failing" || display === "Merge conflicts" || display === "Changes requested") return "attention";
	if (!display && (session.status === "ci_failed" || session.status === "changes_requested")) {
		return "attention";
	}

	switch (toKanbanColumn(session.kanbanColumn, sectionStatus)) {
		case "needs_review":
			// The review lane is the person's turn, short of the red states above.
			// A draft is still the author's, and a PR waiting on its stack parent
			// is waiting on another PR, so both stay quiet.
			if (display === "Waiting on base PR") return null;
			return (display ? display === "Draft" : sectionStatus === "draft") ? null : "review";
		case "validating":
			// AO's own review loop needs nothing from the user unless it failed.
			return display === "Review failed" ? "review" : null;
		case "ready":
			if (display ? display === "Merged" : sectionStatus === "merged") return "merged";
			return (display ? display === "Mergeable" || display === "Approved" : sectionStatus === "mergeable" || sectionStatus === "approved")
				? "ready"
				: null;
		default:
			return null;
	}
}

/**
 * A sidebar row spins while its agent works, from the moment it is set up.
 * Working wins over any PR state: the agent may already be on its next PR, and
 * the hover card has the PR detail.
 */
export function isSessionRowWorking(session: {
	activity?: SessionActivity | null;
	displayStatus?: string;
	provisionState?: string;
}): boolean {
	if (session.displayStatus === "Terminated") return false;
	return session.provisionState === "provisioning" || isAgentActivityWorking(session.activity);
}

export type SessionRowIndicator = "working" | "fixing_ci" | SessionRowMarker;

export function isSessionRowWorkingIndicator(indicator: SessionRowIndicator | null): indicator is "working" | "fixing_ci" {
	return indicator === "working" || indicator === "fixing_ci";
}

/**
 * The icon that leads a sidebar row: the working spinner while the agent works
 * (tinted validating-pink while fixing CI failures), then what the user has to
 * act on (input, CI, review), then the PR state. Null leaves the quiet dot.
 */
export function getSessionRowIndicator(
	session: Parameters<typeof getSessionRowMarker>[0] & Parameters<typeof isSessionRowWorking>[0],
): SessionRowIndicator | null {
	if (isSessionRowWorking(session)) {
		return session.displayStatus === "Fixing CI failures" ? "fixing_ci" : "working";
	}
	return getSessionRowMarker(session);
}

export function formatSessionUsageLimit(
	usageLimit: SessionUsageLimit,
	t: TFunction = appI18n.t,
	language: string = appI18n.language,
	options?: { compact?: boolean; now?: number },
): string {
	const now = options?.now ?? Date.now();
	const compact = options?.compact === true;
	const parsed = usageLimit.resetsAt ? Date.parse(usageLimit.resetsAt) : NaN;
	let resetLabel = usageLimit.resetText?.trim() || "";
	if (Number.isFinite(parsed)) {
		const resetDate = new Date(parsed);
		const nowDate = new Date(now);
		const sameDay =
			resetDate.getFullYear() === nowDate.getFullYear() &&
			resetDate.getMonth() === nowDate.getMonth() &&
			resetDate.getDate() === nowDate.getDate();
		resetLabel = new Intl.DateTimeFormat(
			language,
			sameDay
				? { hour: "numeric", minute: "2-digit" }
				: compact
					? { weekday: "short", hour: "numeric", minute: "2-digit" }
					: { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
		).format(resetDate);
	} else if (compact) {
		const wallClock = /^\d{4}-\d{2}-\d{2}\s+(\d{2}:\d{2})(?::\d{2})?$/.exec(resetLabel);
		if (wallClock) resetLabel = wallClock[1];
	}
	if (!resetLabel) return usageLimit.reason;
	if (compact) {
		const key = usageLimit.reason.includes("429") ? "shell.usageLimitCompact429" : "shell.usageLimitCompact";
		return t(key, { time: resetLabel });
	}
	return t("shell.usageLimitWithReset", { reason: usageLimit.reason, time: resetLabel });
}

// The agent has stopped and is waiting on the user (a question or a decision).
export function sessionNeedsInput(session: {
	activity?: SessionActivity | null;
	displayStatus?: string;
	status: SessionStatus;
}): boolean {
	return (
		session.status === "needs_input" ||
		session.activity?.state === "waiting_input" ||
		session.activity?.state === "blocked" ||
		session.displayStatus === "Blocked" ||
		session.displayStatus === "Needs input"
	);
}

// Mirrors the board card's needs-attention check; waiting on input is handled
// before this by sessionNeedsInput.
function sessionNeedsYou(session: {
	displayStatus?: string;
	status: SessionStatus;
}): boolean {
	switch (session.displayStatus) {
		case "CI failing":
		case "Merge conflicts":
		case "Changes requested":
			return true;
		case undefined:
			// A daemon too old to send `displayStatus`: the card falls back to the zone.
			return attentionZone(session.status) === "action";
		default:
			return false;
	}
}

export function getKanbanColumnView(
	column: KanbanColumn,
	t: TFunction = appI18n.t,
): KanbanColumnView {
	return getPortableKanbanColumnView(column, translator(t));
}

export function getSessionTimelinePillView(
	status: SessionTimelinePillStatus,
	t: TFunction = appI18n.t,
): SessionTimelinePillView {
	return getPortableSessionTimelinePillView(status, translator(t));
}

/** Live labels for the current locale (getters re-resolve on each access). */
export const attentionZoneLabel: Record<AttentionZone, string> = {
	get merge() {
		return getAttentionZoneViewForZone("merge").label;
	},
	get action() {
		return getAttentionZoneViewForZone("action").label;
	},
	get pending() {
		return getAttentionZoneViewForZone("pending").label;
	},
	get working() {
		return getAttentionZoneViewForZone("working").label;
	},
	get done() {
		return getAttentionZoneViewForZone("done").label;
	},
};

export {
	attentionZone,
	attentionZoneOrder,
	boardAttentionZoneOrder,
	boardKanbanColumnOrder,
	isAgentActivityWorking,
	isSessionIdle,
};
export type {
	AgentActivityView,
	AttentionZone,
	AttentionZoneView,
	KanbanColumnView,
	SessionStatusView,
	SessionTimelinePillStatus,
	SessionTimelinePillView,
};
